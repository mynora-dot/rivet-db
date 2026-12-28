use crate::api::connection::{PickFileKind, PickFileRequest, PickFileResponse};
use crate::api::protocol_v1::ApiError;
#[cfg(not(windows))]
use crate::api::protocol_v1::ErrorCode;
use std::path::Path;

/// Called before the webview can be used. Only static recovery guidance is shown.
pub(crate) fn retry_startup(message: &'static str) -> bool {
    eprintln!("Rivet 启动失败：{message}");
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/osascript")
            .args([
                "-e",
                r#"on run argv
                    set resultButton to button returned of (display dialog (item 1 of argv) with title "Rivet 启动失败" buttons {"退出", "重试"} default button "重试" cancel button "退出" with icon stop)
                    return resultButton
                end run"#,
                message,
            ])
            .output()
            .is_ok_and(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "重试")
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDRETRY, MB_ICONERROR, MB_RETRYCANCEL,
        };
        let body: Vec<_> = message.encode_utf16().chain([0]).collect();
        let title: Vec<_> = "Rivet 启动失败".encode_utf16().chain([0]).collect();
        // SAFETY: both buffers are NUL-terminated and live until the modal dialog closes.
        unsafe {
            MessageBoxW(
                0,
                body.as_ptr(),
                title.as_ptr(),
                MB_RETRYCANCEL | MB_ICONERROR,
            ) == IDRETRY
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        false
    }
}

fn build_response(path_str: String) -> PickFileResponse {
    let p = Path::new(&path_str);
    let exists = p.exists();
    let file_size_bytes = if exists {
        std::fs::metadata(p).ok().map(|m| m.len())
    } else {
        None
    };
    let file_name = p.file_name().and_then(|n| n.to_str()).map(str::to_string);
    PickFileResponse {
        cancelled: false,
        path: Some(path_str),
        file_name,
        file_size_bytes,
        exists,
    }
}

fn default_title(kind: PickFileKind, allow_create: bool) -> &'static str {
    match kind {
        PickFileKind::SqliteDb if allow_create => "选择或新建 SQLite 数据库文件",
        PickFileKind::SqliteDb => "选择 SQLite 数据库文件",
        PickFileKind::TlsCaCert => "选择 TLS CA 根证书",
        PickFileKind::TlsClientCert => "选择 TLS 客户端证书",
        PickFileKind::TlsClientKey => "选择 TLS 客户端私钥",
        PickFileKind::SshKeyFile => "选择 SSH 私钥文件",
    }
}

/// Opens a native OS file picker dialog and returns ONLY path metadata (never file contents).
#[cfg(windows)]
pub fn pick_native_file(request: PickFileRequest) -> Result<PickFileResponse, ApiError> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    #[repr(C)]
    #[allow(non_snake_case)]
    struct OpenFileNameW {
        lStructSize: u32,
        hwndOwner: isize,
        hInstance: isize,
        lpstrFilter: *const u16,
        lpstrCustomFilter: *mut u16,
        nMaxCustFilter: u32,
        nFilterIndex: u32,
        lpstrFile: *mut u16,
        nMaxFile: u32,
        lpstrFileTitle: *mut u16,
        nMaxFileTitle: u32,
        lpstrInitialDir: *const u16,
        lpstrTitle: *const u16,
        Flags: u32,
        nFileOffset: u16,
        nFileExtension: u16,
        lpstrDefExt: *const u16,
        lCustData: isize,
        lpfnHook: isize,
        lpTemplateName: *const u16,
        pvReserved: *mut core::ffi::c_void,
        dwReserved: u32,
        FlagsEx: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn GetSaveFileNameW(lpofn: *mut OpenFileNameW) -> i32;
    }

    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_EXPLORER: u32 = 0x0008_0000;

    fn encode_wide_null(s: &str) -> Vec<u16> {
        OsString::from(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let filter_pairs: &[(&str, &str)] = match request.kind {
        PickFileKind::SqliteDb => &[
            (
                "SQLite Database (*.db;*.sqlite;*.sqlite3;*.db3)",
                "*.db;*.sqlite;*.sqlite3;*.db3",
            ),
            ("All Files (*.*)", "*.*"),
        ],
        PickFileKind::TlsCaCert | PickFileKind::TlsClientCert => &[
            (
                "PEM / X.509 Certificate (*.pem;*.crt;*.cer)",
                "*.pem;*.crt;*.cer",
            ),
            ("All Files (*.*)", "*.*"),
        ],
        PickFileKind::TlsClientKey => &[
            ("Private Key (*.pem;*.key)", "*.pem;*.key"),
            ("All Files (*.*)", "*.*"),
        ],
        PickFileKind::SshKeyFile => &[
            ("SSH Key (*.pem;*.key;id_*)", "*.pem;*.key;id_*"),
            ("All Files (*.*)", "*.*"),
        ],
    };

    let mut filter_buf: Vec<u16> = Vec::new();
    for (label, pat) in filter_pairs {
        filter_buf.extend(OsString::from(label).encode_wide());
        filter_buf.push(0);
        filter_buf.extend(OsString::from(pat).encode_wide());
        filter_buf.push(0);
    }
    filter_buf.push(0);

    let title_str = request
        .title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_title(request.kind, request.allow_create));
    let title_wide = encode_wide_null(title_str);

    let def_ext = match request.kind {
        PickFileKind::SqliteDb if request.allow_create => Some(encode_wide_null("db")),
        _ => None,
    };

    let mut file_buf = vec![0u16; 32768];
    let use_save = request.allow_create && request.kind == PickFileKind::SqliteDb;
    let flags = if use_save {
        OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST | OFN_OVERWRITEPROMPT
    } else {
        OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST | OFN_FILEMUSTEXIST
    };

    let mut ofn = OpenFileNameW {
        lStructSize: std::mem::size_of::<OpenFileNameW>() as u32,
        hwndOwner: 0,
        hInstance: 0,
        lpstrFilter: filter_buf.as_ptr(),
        lpstrCustomFilter: std::ptr::null_mut(),
        nMaxCustFilter: 0,
        nFilterIndex: 1,
        lpstrFile: file_buf.as_mut_ptr(),
        nMaxFile: file_buf.len() as u32,
        lpstrFileTitle: std::ptr::null_mut(),
        nMaxFileTitle: 0,
        lpstrInitialDir: std::ptr::null(),
        lpstrTitle: title_wide.as_ptr(),
        Flags: flags,
        nFileOffset: 0,
        nFileExtension: 0,
        lpstrDefExt: def_ext
            .as_ref()
            .map(|v| v.as_ptr())
            .unwrap_or(std::ptr::null()),
        lCustData: 0,
        lpfnHook: 0,
        lpTemplateName: std::ptr::null(),
        pvReserved: std::ptr::null_mut(),
        dwReserved: 0,
        FlagsEx: 0,
    };

    // SAFETY: All pointers remain valid for the duration of the synchronous modal dialog call.
    let ok = unsafe {
        if use_save {
            GetSaveFileNameW(&mut ofn)
        } else {
            GetOpenFileNameW(&mut ofn)
        }
    };

    if ok == 0 {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }

    let len = file_buf
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(file_buf.len());
    let chosen = OsString::from_wide(&file_buf[..len])
        .to_string_lossy()
        .into_owned();
    if chosen.trim().is_empty() {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }
    Ok(build_response(chosen))
}

#[cfg(target_os = "macos")]
pub fn pick_native_file(request: PickFileRequest) -> Result<PickFileResponse, ApiError> {
    use std::process::Command;

    let title_str = request
        .title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_title(request.kind, request.allow_create))
        .replace('"', "\\\"");
    let script = if request.allow_create && request.kind == PickFileKind::SqliteDb {
        format!(r#"POSIX path of (choose file name with prompt "{title_str}")"#)
    } else {
        format!(r#"POSIX path of (choose file with prompt "{title_str}")"#)
    };
    let output = Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .output()
        .map_err(|e| {
            ApiError::new(
                ErrorCode::UnsupportedCapability,
                format!("failed to invoke macOS file dialog (osascript): {e}"),
            )
        })?;
    if !output.status.success() {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }
    Ok(build_response(path))
}

#[cfg(all(not(windows), not(target_os = "macos")))]
pub fn pick_native_file(request: PickFileRequest) -> Result<PickFileResponse, ApiError> {
    use std::process::Command;

    let title_str = request
        .title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_title(request.kind, request.allow_create));
    let mut cmd = Command::new("zenity");
    cmd.arg("--file-selection")
        .arg(format!("--title={title_str}"));
    if request.allow_create && request.kind == PickFileKind::SqliteDb {
        cmd.arg("--save");
    }
    let output = cmd.output().map_err(|e| {
        ApiError::new(
            ErrorCode::UnsupportedCapability,
            format!("native file picker unavailable (install zenity): {e}"),
        )
    })?;
    if !output.status.success() {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        return Ok(PickFileResponse {
            cancelled: true,
            path: None,
            file_name: None,
            file_size_bytes: None,
            exists: false,
        });
    }
    Ok(build_response(path))
}
