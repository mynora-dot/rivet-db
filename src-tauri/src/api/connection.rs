use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::EngineKind;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseUriRequest {
    pub raw_uri: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialInputKind {
    DatabasePassword,
    SshKey,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialInput {
    pub provided: bool,
    pub kind: CredentialInputKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedConnection {
    pub engine: EngineKind,
    pub username: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub use_tls: bool,
    pub credential_input: CredentialInput,
}

/// Strictly decodes a percent-encoded URI segment without ever echoing raw input in errors.
fn percent_decode_segment(input: &str, segment_name: &'static str) -> Result<String, ApiError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                ));
            }
            let hi = hex_val(bytes[i + 1]).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                )
            })?;
            let lo = hex_val(bytes[i + 2]).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                )
            })?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        ApiError::new(
            ErrorCode::InvalidUri,
            format!("invalid UTF-8 sequence in {segment_name} segment"),
        )
    })
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Parses SQLite / PostgreSQL / MySQL connection URIs safely.
/// - Decodes each segment independently and fails closed with `INVALID_URI` on malformed `%`.
/// - Supports IPv6 `[::1]:port`, Windows SQLite drive paths (`sqlite:///C:/...`, `sqlite://C:/...`), and TLS query options.
/// - NEVER echoes passwords or raw URI fragments in error messages or `ParsedConnection`.
pub fn parse_connection_uri(req: &ParseUriRequest) -> Result<ParsedConnection, ApiError> {
    let raw = req.raw_uri.trim();
    if raw.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "connection URI must not be empty",
        ));
    }

    let (scheme_raw, rest) = raw
        .split_once(':')
        .ok_or_else(|| ApiError::new(ErrorCode::InvalidUri, "missing scheme in connection URI"))?;
    let scheme = scheme_raw.to_ascii_lowercase();

    match scheme.as_str() {
        "sqlite" | "sqlite3" => parse_sqlite_uri(rest),
        "postgres" | "postgresql" => parse_network_uri(EngineKind::Postgres, 5432, false, rest),
        "mysql" => parse_network_uri(EngineKind::Mysql, 3306, false, rest),
        "mysqls" => parse_network_uri(EngineKind::Mysql, 3306, true, rest),
        _ => Err(ApiError::new(
            ErrorCode::InvalidUri,
            "unsupported URI scheme (expected sqlite, postgres, postgresql, or mysql)",
        )),
    }
}

fn parse_sqlite_uri(after_colon: &str) -> Result<ParsedConnection, ApiError> {
    let (path_part, query_part) = match after_colon.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (after_colon, None),
    };

    if let Some(q) = query_part {
        validate_query_params(q)?;
    }

    // Handle sqlite:///C:/foo.db, sqlite://C:/foo.db, sqlite:///var/foo.db, sqlite:./foo.db, sqlite::memory:
    let raw_path = if let Some(stripped) = path_part.strip_prefix("///") {
        // Windows drive letter path `/C:/...` -> `C:/...`; POSIX keeps leading `/`
        if is_windows_drive_path(stripped) {
            stripped.to_string()
        } else {
            format!("/{stripped}")
        }
    } else if let Some(stripped) = path_part.strip_prefix("//") {
        if let Some(after_localhost) = stripped.strip_prefix("localhost/") {
            if is_windows_drive_path(after_localhost) {
                after_localhost.to_string()
            } else {
                format!("/{after_localhost}")
            }
        } else {
            stripped.to_string()
        }
    } else {
        path_part.to_string()
    };

    let decoded = percent_decode_segment(&raw_path, "path")?;
    let database = decoded.trim().to_string();
    if database.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "sqlite URI missing database file path",
        ));
    }

    Ok(ParsedConnection {
        engine: EngineKind::Sqlite,
        username: None,
        host: None,
        port: None,
        database,
        use_tls: false,
        credential_input: CredentialInput {
            provided: false,
            kind: CredentialInputKind::None,
        },
    })
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn parse_network_uri(
    engine: EngineKind,
    default_port: u16,
    default_tls: bool,
    after_colon: &str,
) -> Result<ParsedConnection, ApiError> {
    let after_slashes = after_colon.strip_prefix("//").ok_or_else(|| {
        ApiError::new(
            ErrorCode::InvalidUri,
            "network URI must start with scheme://",
        )
    })?;

    // Split optional query first
    let (before_query, query_opt) = match after_slashes.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (after_slashes, None),
    };

    // Split authority and database path
    let (authority, path_raw) = match before_query.split_once('/') {
        Some((auth, path)) => (auth, path),
        None => (before_query, ""),
    };

    if authority.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "missing host authority in connection URI",
        ));
    }

    // Split optional userinfo@hostport using rsplit_once so '@' inside password isn't misread if unencoded,
    // while still decoding user and password segments strictly.
    let (userinfo_opt, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };

    let mut username = None;
    let mut password_provided = false;
    if let Some(userinfo) = userinfo_opt {
        match userinfo.split_once(':') {
            Some((u_raw, p_raw)) => {
                let u = percent_decode_segment(u_raw, "username")?;
                // Validate password percent-encoding without retaining or echoing plaintext password
                let p_decoded = percent_decode_segment(p_raw, "password")?;
                password_provided = !p_decoded.is_empty();
                drop(p_decoded);
                if !u.is_empty() {
                    username = Some(u);
                }
            }
            None => {
                let u = percent_decode_segment(userinfo, "username")?;
                if !u.is_empty() {
                    username = Some(u);
                }
            }
        }
    }

    let (host, port) = parse_host_port(hostport, default_port)?;
    let database = percent_decode_segment(path_raw, "database")?;

    let mut use_tls = default_tls;
    if let Some(q) = query_opt {
        let params = validate_query_params(q)?;
        for (k, v) in params {
            let kl = k.to_ascii_lowercase();
            let vl = v.to_ascii_lowercase();
            if matches!(kl.as_str(), "sslmode" | "ssl-mode") {
                use_tls = matches!(
                    vl.as_str(),
                    "require"
                        | "required"
                        | "verify-ca"
                        | "verify-full"
                        | "verify_ca"
                        | "verify_identity"
                );
            } else if matches!(kl.as_str(), "ssl" | "tls") {
                use_tls = matches!(vl.as_str(), "1" | "true" | "required" | "require");
            }
        }
    }

    Ok(ParsedConnection {
        engine,
        username,
        host: Some(host),
        port: Some(port),
        database,
        use_tls,
        credential_input: CredentialInput {
            provided: password_provided,
            kind: if password_provided {
                CredentialInputKind::DatabasePassword
            } else {
                CredentialInputKind::None
            },
        },
    })
}

fn parse_host_port(hostport: &str, default_port: u16) -> Result<(String, u16), ApiError> {
    if hostport.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "missing host in connection URI",
        ));
    }

    // IPv6 bracketed host: [::1] or [::1]:5432
    if let Some(after_open) = hostport.strip_prefix('[') {
        let (ipv6_raw, remainder) = after_open.split_once(']').ok_or_else(|| {
            ApiError::new(
                ErrorCode::InvalidUri,
                "unterminated IPv6 host bracket in connection URI",
            )
        })?;
        if ipv6_raw.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty IPv6 host in connection URI",
            ));
        }
        let port = if remainder.is_empty() {
            default_port
        } else if let Some(port_str) = remainder.strip_prefix(':') {
            parse_port(port_str)?
        } else {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "unexpected characters after IPv6 host bracket",
            ));
        };
        return Ok((ipv6_raw.to_string(), port));
    }

    // IPv4 or hostname with optional :port
    if let Some((host_raw, port_str)) = hostport.rsplit_once(':') {
        if host_raw.contains(':') {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "unbracketed IPv6 address must be wrapped in [...]",
            ));
        }
        let host = percent_decode_segment(host_raw, "host")?;
        if host.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty host in connection URI",
            ));
        }
        let port = parse_port(port_str)?;
        Ok((host, port))
    } else {
        let host = percent_decode_segment(hostport, "host")?;
        if host.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty host in connection URI",
            ));
        }
        Ok((host, default_port))
    }
}

fn parse_port(port_str: &str) -> Result<u16, ApiError> {
    let port: u16 = port_str.parse().map_err(|_| {
        ApiError::new(
            ErrorCode::InvalidUri,
            "invalid port number in connection URI",
        )
    })?;
    if port == 0 {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "port number must be between 1 and 65535",
        ));
    }
    Ok(port)
}

fn validate_query_params(query: &str) -> Result<Vec<(String, String)>, ApiError> {
    let mut out = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let k = percent_decode_segment(k_raw, "query key")?;
        let v = percent_decode_segment(v_raw, "query value")?;
        out.push((k, v));
    }
    Ok(out)
}
