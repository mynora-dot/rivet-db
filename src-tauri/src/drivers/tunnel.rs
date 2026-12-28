use crate::api::connection::{ProxyConfig, ProxyKind, SshAuthMethod, SshConfig};
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::security::audit::redact_log_message;
use crate::security::keyring::SecretBytes;
use std::net::IpAddr;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// Holds live local loopback forwarders (`ProxyTunnel` and/or OpenSSH `ssh -L` process).
/// Dropping or explicitly shutting down tears down child processes, listeners, and temp files.
pub struct ActiveTunnel {
    local_port: u16,
    proxy_shutdown: Option<watch::Sender<bool>>,
    ssh_child: Option<Arc<Mutex<Child>>>,
    temp_files: Vec<PathBuf>,
}

impl ActiveTunnel {
    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.proxy_shutdown.take() {
            let _ = tx.send(true);
        }
        if let Some(child_arc) = self.ssh_child.take() {
            if let Ok(mut child) = child_arc.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        for path in self.temp_files.drain(..) {
            zero_and_remove_file(&path);
        }
    }
}

impl Drop for ActiveTunnel {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn zero_and_remove_file(path: &PathBuf) {
    if let Ok(meta) = std::fs::metadata(path) {
        let len = meta.len().min(64 * 1024) as usize;
        if len > 0 {
            let _ = std::fs::write(path, vec![0u8; len]);
        }
    }
    let _ = std::fs::remove_file(path);
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = u32::from(input[i]);
        let b1 = if i + 1 < input.len() {
            u32::from(input[i + 1])
        } else {
            0
        };
        let b2 = if i + 2 < input.len() {
            u32::from(input[i + 2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < input.len() {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

fn scrub_tunnel_err(raw: &str, secret: Option<&str>) -> String {
    let mut s = redact_log_message(&redact_connection_error(raw));
    if let Some(sec) = secret {
        if !sec.is_empty() {
            s = s.replace(sec, "[REDACTED]");
        }
    }
    s
}

/// Opens a single outbound TCP stream routed through an HTTP CONNECT or SOCKS5 proxy.
async fn connect_via_proxy(
    proxy: &ProxyConfig,
    proxy_password: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, DriverError> {
    let proxy_host = proxy
        .host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| DriverError::ProxyFailed("proxy host is required".into()))?;
    let proxy_addr = format!("{proxy_host}:{}", proxy.port);

    let mut stream = tokio::time::timeout(Duration::from_secs(8), TcpStream::connect(&proxy_addr))
        .await
        .map_err(|_| DriverError::ProxyFailed(format!("proxy connection timed out: {proxy_addr}")))?
        .map_err(|e| {
            DriverError::ProxyFailed(format!(
                "failed to connect to proxy {proxy_addr}: {}",
                scrub_tunnel_err(&e.to_string(), proxy_password)
            ))
        })?;

    match proxy.kind {
        ProxyKind::Http => {
            http_connect_handshake(
                &mut stream,
                proxy.username.as_deref(),
                proxy_password,
                target_host,
                target_port,
            )
            .await?;
        }
        ProxyKind::Socks5 => {
            socks5_connect_handshake(
                &mut stream,
                proxy.username.as_deref(),
                proxy_password,
                target_host,
                target_port,
            )
            .await?;
        }
    }
    Ok(stream)
}

async fn http_connect_handshake(
    stream: &mut TcpStream,
    username: Option<&str>,
    password: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> Result<(), DriverError> {
    let authority = if target_host.contains(':') && !target_host.starts_with('[') {
        format!("[{target_host}]:{target_port}")
    } else {
        format!("{target_host}:{target_port}")
    };
    let mut req = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some(user) = username.filter(|u| !u.is_empty()) {
        let pwd = password.unwrap_or("");
        let token = base64_encode(format!("{user}:{pwd}").as_bytes());
        req.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    req.push_str("\r\n");

    stream.write_all(req.as_bytes()).await.map_err(|e| {
        DriverError::ProxyFailed(format!(
            "HTTP proxy write failed: {}",
            scrub_tunnel_err(&e.to_string(), password)
        ))
    })?;

    let mut resp = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    tokio::time::timeout(Duration::from_secs(8), async {
        while resp.len() < 8192 {
            let n = stream.read(&mut byte).await.map_err(|e| {
                DriverError::ProxyFailed(format!(
                    "HTTP proxy read failed: {}",
                    scrub_tunnel_err(&e.to_string(), password)
                ))
            })?;
            if n == 0 {
                return Err(DriverError::ProxyFailed(
                    "HTTP proxy closed connection during CONNECT handshake".into(),
                ));
            }
            resp.push(byte[0]);
            if resp.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| DriverError::ProxyFailed("HTTP proxy CONNECT handshake timed out".into()))??;

    let text = String::from_utf8_lossy(&resp);
    let status_line = text.lines().next().unwrap_or("");
    let code_str = status_line.split_whitespace().nth(1).unwrap_or("");
    if code_str == "200" {
        Ok(())
    } else if code_str == "407" {
        Err(DriverError::ProxyFailed(
            "HTTP proxy authentication required (407 Proxy Authentication Required)".into(),
        ))
    } else {
        Err(DriverError::ProxyFailed(format!(
            "HTTP proxy CONNECT rejected: {}",
            scrub_tunnel_err(status_line, password)
        )))
    }
}

async fn socks5_connect_handshake(
    stream: &mut TcpStream,
    username: Option<&str>,
    password: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> Result<(), DriverError> {
    let use_auth = username.is_some_and(|u| !u.is_empty());
    let greeting: &[u8] = if use_auth {
        &[0x05, 0x02, 0x00, 0x02]
    } else {
        &[0x05, 0x01, 0x00]
    };
    stream.write_all(greeting).await.map_err(|e| {
        DriverError::ProxyFailed(format!(
            "SOCKS5 greeting failed: {}",
            scrub_tunnel_err(&e.to_string(), password)
        ))
    })?;

    let mut choice = [0u8; 2];
    tokio::time::timeout(Duration::from_secs(8), stream.read_exact(&mut choice))
        .await
        .map_err(|_| DriverError::ProxyFailed("SOCKS5 greeting timed out".into()))?
        .map_err(|e| {
            DriverError::ProxyFailed(format!(
                "SOCKS5 greeting read failed: {}",
                scrub_tunnel_err(&e.to_string(), password)
            ))
        })?;

    if choice[0] != 0x05 {
        return Err(DriverError::ProxyFailed(
            "invalid SOCKS5 server response version".into(),
        ));
    }

    match choice[1] {
        0x00 => {}
        0x02 => {
            let user = username.unwrap_or("").as_bytes();
            let pwd = password.unwrap_or("").as_bytes();
            if user.len() > 255 || pwd.len() > 255 {
                return Err(DriverError::ProxyFailed(
                    "SOCKS5 username/credential exceeds 255 bytes".into(),
                ));
            }
            let mut auth = Vec::with_capacity(3 + user.len() + pwd.len());
            auth.push(0x01);
            auth.push(user.len() as u8);
            auth.extend_from_slice(user);
            auth.push(pwd.len() as u8);
            auth.extend_from_slice(pwd);
            stream.write_all(&auth).await.map_err(|e| {
                DriverError::ProxyFailed(format!(
                    "SOCKS5 auth write failed: {}",
                    scrub_tunnel_err(&e.to_string(), password)
                ))
            })?;
            let mut auth_resp = [0u8; 2];
            stream.read_exact(&mut auth_resp).await.map_err(|e| {
                DriverError::ProxyFailed(format!(
                    "SOCKS5 auth response failed: {}",
                    scrub_tunnel_err(&e.to_string(), password)
                ))
            })?;
            if auth_resp[1] != 0x00 {
                return Err(DriverError::ProxyFailed(
                    "SOCKS5 proxy authentication rejected".into(),
                ));
            }
        }
        0xff => {
            return Err(DriverError::ProxyFailed(
                "SOCKS5 proxy has no acceptable authentication method".into(),
            ));
        }
        other => {
            return Err(DriverError::ProxyFailed(format!(
                "SOCKS5 proxy selected unsupported auth method 0x{other:02x}"
            )));
        }
    }

    let mut req = Vec::with_capacity(7 + target_host.len());
    req.extend_from_slice(&[0x05, 0x01, 0x00]); // VER, CONNECT, RSV
    if let Ok(ip) = target_host.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => {
                req.push(0x01);
                req.extend_from_slice(&v4.octets());
            }
            IpAddr::V6(v6) => {
                req.push(0x04);
                req.extend_from_slice(&v6.octets());
            }
        }
    } else {
        let host_bytes = target_host.as_bytes();
        if host_bytes.len() > 255 {
            return Err(DriverError::ProxyFailed(
                "SOCKS5 target host exceeds 255 bytes".into(),
            ));
        }
        req.push(0x03);
        req.push(host_bytes.len() as u8);
        req.extend_from_slice(host_bytes);
    }
    req.extend_from_slice(&target_port.to_be_bytes());

    stream.write_all(&req).await.map_err(|e| {
        DriverError::ProxyFailed(format!(
            "SOCKS5 CONNECT write failed: {}",
            scrub_tunnel_err(&e.to_string(), password)
        ))
    })?;

    let mut hdr = [0u8; 4];
    tokio::time::timeout(Duration::from_secs(8), stream.read_exact(&mut hdr))
        .await
        .map_err(|_| DriverError::ProxyFailed("SOCKS5 CONNECT response timed out".into()))?
        .map_err(|e| {
            DriverError::ProxyFailed(format!(
                "SOCKS5 CONNECT read failed: {}",
                scrub_tunnel_err(&e.to_string(), password)
            ))
        })?;
    if hdr[0] != 0x05 || hdr[1] != 0x00 {
        return Err(DriverError::ProxyFailed(format!(
            "SOCKS5 CONNECT failed with reply code 0x{:02x}",
            hdr[1]
        )));
    }
    // Drain bound address bytes
    let skip_len = match hdr[3] {
        0x01 => 4 + 2,
        0x04 => 16 + 2,
        0x03 => {
            let mut l = [0u8; 1];
            stream.read_exact(&mut l).await.map_err(|e| {
                DriverError::ProxyFailed(format!("SOCKS5 bound domain len failed: {e}"))
            })?;
            usize::from(l[0]) + 2
        }
        _ => 0,
    };
    if skip_len > 0 {
        let mut discard = vec![0u8; skip_len];
        let _ = stream.read_exact(&mut discard).await;
    }
    Ok(())
}

/// Establishes a real local loopback TCP forwarder that tunnels every accepted connection
/// through the configured HTTP CONNECT or SOCKS5 proxy. Performs a preflight handshake first.
pub async fn establish_proxy_tunnel(
    proxy: &ProxyConfig,
    proxy_password: Option<&SecretBytes>,
    target_host: &str,
    target_port: u16,
) -> Result<ActiveTunnel, DriverError> {
    let pwd_str = proxy_password
        .and_then(|s| std::str::from_utf8(s.as_bytes()).ok())
        .map(str::to_string);

    // Preflight handshake verifies proxy reachability & auth before exposing local port
    let probe = connect_via_proxy(proxy, pwd_str.as_deref(), target_host, target_port).await?;
    drop(probe);

    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| {
        DriverError::ProxyFailed(format!("failed to bind local proxy forwarder: {e}"))
    })?;
    let local_port = listener
        .local_addr()
        .map_err(|e| DriverError::ProxyFailed(format!("failed to read local proxy port: {e}")))?
        .port();

    let (tx, mut rx) = watch::channel(false);
    let proxy_clone = proxy.clone();
    let target_host_owned = target_host.to_string();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() || *rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((mut inbound, _)) = accept_res else {
                        break;
                    };
                    let p = proxy_clone.clone();
                    let pwd = pwd_str.clone();
                    let th = target_host_owned.clone();
                    tokio::spawn(async move {
                        if let Ok(mut outbound) = connect_via_proxy(&p, pwd.as_deref(), &th, target_port).await {
                            let _ = copy_bidirectional(&mut inbound, &mut outbound).await;
                        }
                    });
                }
            }
        }
    });

    Ok(ActiveTunnel {
        local_port,
        proxy_shutdown: Some(tx),
        ssh_child: None,
        temp_files: Vec::new(),
    })
}

fn find_free_loopback_port() -> Result<u16, DriverError> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| DriverError::SshTunnelFailed(format!("failed to allocate local port: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| DriverError::SshTunnelFailed(format!("failed to read allocated port: {e}")))?
        .port();
    drop(listener);
    Ok(port)
}

fn write_askpass_helper() -> Result<PathBuf, DriverError> {
    let id = uuid::Uuid::new_v4();
    #[cfg(windows)]
    {
        let path = std::env::temp_dir().join(format!("rivet-askpass-{id}.cmd"));
        // Zero secret on disk: reads strictly from child-process env `RIVET_SSH_SECRET`
        let script = "@echo off\r\necho %RIVET_SSH_SECRET%\r\n";
        std::fs::write(&path, script).map_err(|e| {
            DriverError::SshTunnelFailed(format!("failed to create SSH askpass helper: {e}"))
        })?;
        Ok(path)
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("rivet-askpass-{id}.sh"));
        let script = "#!/bin/sh\nprintf '%s\\n' \"$RIVET_SSH_SECRET\"\n";
        std::fs::write(&path, script).map_err(|e| {
            DriverError::SshTunnelFailed(format!("failed to create SSH askpass helper: {e}"))
        })?;
        let mut perms = std::fs::metadata(&path)
            .map_err(|e| DriverError::SshTunnelFailed(e.to_string()))?
            .permissions();
        perms.set_mode(0o700);
        std::fs::set_permissions(&path, perms)
            .map_err(|e| DriverError::SshTunnelFailed(e.to_string()))?;
        Ok(path)
    }
}

fn write_temp_pem(pem: &SecretBytes) -> Result<PathBuf, DriverError> {
    let id = uuid::Uuid::new_v4();
    let path = std::env::temp_dir().join(format!("rivet-ssh-key-{id}.pem"));
    std::fs::write(&path, pem.as_bytes()).map_err(|e| {
        DriverError::SshTunnelFailed(format!("failed to write temporary SSH key file: {e}"))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&path, perms);
        }
    }
    Ok(path)
}

/// Establishes a real OpenSSH local port-forwarding tunnel (`ssh -N -L ...`).
/// Supports optional proxy chaining when both `proxy` and `ssh` are enabled.
#[allow(clippy::too_many_arguments)]
pub async fn establish_tunnel(
    ssh: &SshConfig,
    proxy: &ProxyConfig,
    ssh_password: Option<&SecretBytes>,
    ssh_private_key_pem: Option<&SecretBytes>,
    ssh_passphrase: Option<&SecretBytes>,
    proxy_password: Option<&SecretBytes>,
    target_host: &str,
    target_port: u16,
) -> Result<Option<ActiveTunnel>, DriverError> {
    if !ssh.enabled && !proxy.enabled {
        return Ok(None);
    }

    if !ssh.enabled && proxy.enabled {
        let pt = establish_proxy_tunnel(proxy, proxy_password, target_host, target_port).await?;
        return Ok(Some(pt));
    }

    // Check OpenSSH binary availability
    let ssh_check = Command::new("ssh")
        .arg("-V")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if ssh_check.is_err() {
        return Err(DriverError::SshTunnelFailed(
            "OpenSSH client ('ssh') not found in PATH".into(),
        ));
    }

    let ssh_host_raw = ssh
        .host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| DriverError::SshTunnelFailed("SSH host is required".into()))?;
    let ssh_user = ssh
        .username
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| DriverError::SshTunnelFailed("SSH username is required".into()))?;

    // Optional chaining: route SSH connection through HTTP/SOCKS5 proxy first
    let mut proxy_tunnel: Option<ActiveTunnel> = None;
    let (dial_host, dial_port) = if proxy.enabled {
        let pt = establish_proxy_tunnel(proxy, proxy_password, ssh_host_raw, ssh.port).await?;
        let p = pt.local_port();
        proxy_tunnel = Some(pt);
        ("127.0.0.1".to_string(), p)
    } else {
        (ssh_host_raw.to_string(), ssh.port)
    };

    let local_port = find_free_loopback_port()?;
    let mut temp_files: Vec<PathBuf> = Vec::new();
    let mut cmd = Command::new("ssh");
    cmd.arg("-N")
        .arg("-T")
        .arg("-L")
        .arg(format!(
            "127.0.0.1:{local_port}:{target_host}:{target_port}"
        ))
        .arg("-p")
        .arg(dial_port.to_string())
        .arg("-o")
        .arg("ExitOnForwardFailure=yes")
        .arg("-o")
        .arg("ConnectTimeout=10")
        .arg("-o")
        .arg(format!("ServerAliveInterval={}", ssh.keepalive_secs.max(5)))
        .arg("-o")
        .arg(if ssh.strict_host_key {
            "StrictHostKeyChecking=yes"
        } else {
            "StrictHostKeyChecking=accept-new"
        });

    let mut env_secret: Option<String> = None;

    match ssh.auth_method {
        SshAuthMethod::Agent => {
            cmd.arg("-o").arg("BatchMode=yes");
        }
        SshAuthMethod::KeyFile => {
            let key_path = ssh
                .key_file_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    DriverError::SshTunnelFailed("SSH key file path is required".into())
                })?;
            cmd.arg("-i").arg(key_path);
            cmd.arg("-o").arg("IdentitiesOnly=yes");
            if let Some(pp) = ssh_passphrase
                .and_then(|s| std::str::from_utf8(s.as_bytes()).ok())
                .filter(|s| !s.is_empty())
            {
                let helper = write_askpass_helper()?;
                cmd.env("SSH_ASKPASS", &helper)
                    .env("SSH_ASKPASS_REQUIRE", "force")
                    .env("DISPLAY", "rivet:0")
                    .env("RIVET_SSH_SECRET", pp);
                env_secret = Some(pp.to_string());
                temp_files.push(helper);
            } else {
                cmd.arg("-o").arg("BatchMode=yes");
            }
        }
        SshAuthMethod::KeyringPem => {
            let pem = ssh_private_key_pem.ok_or_else(|| {
                DriverError::SshTunnelFailed("SSH private key is missing from OS Keyring".into())
            })?;
            let key_tmp = write_temp_pem(pem)?;
            cmd.arg("-i").arg(&key_tmp);
            cmd.arg("-o").arg("IdentitiesOnly=yes");
            temp_files.push(key_tmp);
            if let Some(pp) = ssh_passphrase
                .and_then(|s| std::str::from_utf8(s.as_bytes()).ok())
                .filter(|s| !s.is_empty())
            {
                let helper = write_askpass_helper()?;
                cmd.env("SSH_ASKPASS", &helper)
                    .env("SSH_ASKPASS_REQUIRE", "force")
                    .env("DISPLAY", "rivet:0")
                    .env("RIVET_SSH_SECRET", pp);
                env_secret = Some(pp.to_string());
                temp_files.push(helper);
            } else {
                cmd.arg("-o").arg("BatchMode=yes");
            }
        }
        SshAuthMethod::UserPass => {
            let pwd = ssh_password
                .and_then(|s| std::str::from_utf8(s.as_bytes()).ok())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    DriverError::SshTunnelFailed("SSH password is missing from OS Keyring".into())
                })?;
            let helper = write_askpass_helper()?;
            cmd.arg("-o")
                .arg("PreferredAuthentications=password,keyboard-interactive");
            cmd.arg("-o").arg("NumberOfPasswordPrompts=1");
            cmd.env("SSH_ASKPASS", &helper)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", "rivet:0")
                .env("RIVET_SSH_SECRET", pwd);
            env_secret = Some(pwd.to_string());
            temp_files.push(helper);
        }
    }

    cmd.arg(format!("{ssh_user}@{dial_host}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        for f in &temp_files {
            zero_and_remove_file(f);
        }
        DriverError::SshTunnelFailed(format!(
            "failed to spawn SSH tunnel process: {}",
            scrub_tunnel_err(&e.to_string(), env_secret.as_deref())
        ))
    })?;

    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let mut stderr_buf = String::new();
            if let Some(mut se) = child.stderr.take() {
                use std::io::Read;
                let _ = se.read_to_string(&mut stderr_buf);
            }
            for f in &temp_files {
                zero_and_remove_file(f);
            }
            drop(proxy_tunnel);
            let msg = if stderr_buf.trim().is_empty() {
                format!("ssh exited with status {status}")
            } else {
                scrub_tunnel_err(stderr_buf.trim(), env_secret.as_deref())
            };
            return Err(DriverError::SshTunnelFailed(msg));
        }

        if tokio::net::TcpStream::connect(("127.0.0.1", local_port))
            .await
            .is_ok()
        {
            break;
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            for f in &temp_files {
                zero_and_remove_file(f);
            }
            drop(proxy_tunnel);
            return Err(DriverError::SshTunnelFailed(
                "SSH tunnel timed out waiting for local forwarding port".into(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    Ok(Some(ActiveTunnel {
        local_port,
        proxy_shutdown: proxy_tunnel.and_then(|mut t| t.proxy_shutdown.take()),
        ssh_child: Some(Arc::new(Mutex::new(child))),
        temp_files,
    }))
}
