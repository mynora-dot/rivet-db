use rivet_db_lib::ai::{AiConfigSaveRequest, AiConfigStore, AiProvider};
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::security::keyring::InMemoryCredentialStore;
use rivet_db_lib::settings::{
    validate_shiphub_app_id, validate_shiphub_server_url, AppSettingsStore, ThemePreference,
    UiDensity, UpdateChannel, DEFAULT_SHIPHUB_APP_ID, DEFAULT_SHIPHUB_SERVER_URL,
};
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::MetaStore;
use rivet_db_lib::updater::{
    build_shiphub_check_url, check_shiphub_update, compute_file_sha256, download_verified_update,
    sanitize_update_filename, UpdateCheckStatus, UpdateDownloadEvent, UpdaterRuntimeState,
};
use std::sync::Arc;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn settings_store_persists_clamps_validates_and_preserves_device_id_on_reset() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("rivet_meta.db");
    let meta = Arc::new(MetaStore::open(&db_path).unwrap());

    let store = AppSettingsStore::load_or_init(Arc::clone(&meta));
    let initial = store.get();
    assert_eq!(initial.update_server_url, DEFAULT_SHIPHUB_SERVER_URL);
    assert_eq!(initial.update_app_id, DEFAULT_SHIPHUB_APP_ID);
    assert!(initial.update_device_id.starts_with("rivet-"));
    let first_device_id = initial.update_device_id.clone();

    let mut next = initial.clone();
    next.theme = ThemePreference::Dark;
    next.density = UiDensity::Compact;
    next.editor_font_size = 99; // clamped to 20
    next.prod_unlock_default_ttl_seconds = 99999; // clamped to 900
    next.audit_retention_days = 180;
    next.update_channel = UpdateChannel::Beta;
    next.update_server_url = "https://shiphub.zabox.top/".into();

    let saved = store.save(next).expect("save normalized settings");
    assert_eq!(saved.editor_font_size, 20);
    assert_eq!(saved.prod_unlock_default_ttl_seconds, 900);
    assert_eq!(saved.audit_retention_days, 180);
    assert_eq!(saved.update_server_url, "https://shiphub.zabox.top");

    // Reopen simulates app restart
    drop(store);
    let reloaded_store = AppSettingsStore::load_or_init(Arc::clone(&meta));
    let reloaded = reloaded_store.get();
    assert_eq!(reloaded.theme, ThemePreference::Dark);
    assert_eq!(reloaded.density, UiDensity::Compact);
    assert_eq!(reloaded.update_channel, UpdateChannel::Beta);
    assert_eq!(reloaded.update_device_id, first_device_id);

    // Reset restores defaults while preserving persistent device_id
    let reset = reloaded_store.reset().unwrap();
    assert_eq!(reset.theme, ThemePreference::Light);
    assert_eq!(reset.density, UiDensity::Standard);
    assert_eq!(reset.update_device_id, first_device_id);

    // Reject plaintext HTTP remote URLs & SSRF metadata targets
    assert_eq!(
        validate_shiphub_server_url("http://shiphub.zabox.top")
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        validate_shiphub_server_url("http://169.254.169.254")
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert!(validate_shiphub_server_url("http://127.0.0.1:8080/").is_ok());
    assert!(validate_shiphub_app_id("rivet-db").is_ok());
    assert!(validate_shiphub_app_id("../evil").is_err());

    // Audit retention updates dynamically
    let audit = SqliteAuditStore::open(&db_path, 30).unwrap();
    assert_eq!(audit.retention_days(), 30);
    audit.set_retention_days(90);
    assert_eq!(audit.retention_days(), 90);
}

#[test]
fn ai_config_store_persists_non_secret_fields_and_keeps_api_key_out_of_meta_db() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("rivet_meta.db");
    let meta = Arc::new(MetaStore::open(&db_path).unwrap());
    let creds = InMemoryCredentialStore::new();

    let ai_store = AiConfigStore::new_persistent(Arc::clone(&meta));
    let saved = ai_store
        .save_config(
            &creds,
            AiConfigSaveRequest {
                enabled: true,
                provider: AiProvider::OpenAiCompatible,
                endpoint_url: "https://api.example.com/v1".into(),
                model: "gpt-4.1-mini".into(),
                api_key: Some("sk-super-secret-rivet-test-key".into()),
                clear_api_key: false,
                ..Default::default()
            },
        )
        .expect("save persistent AI config");
    assert!(saved.has_api_key);
    assert_eq!(saved.model, "gpt-4.1-mini");

    // Simulate restart with fresh AiConfigStore reading from MetaStore
    let restarted = AiConfigStore::new_persistent(Arc::clone(&meta));
    let view = restarted.get_view(&creds);
    assert_eq!(view.provider, AiProvider::OpenAiCompatible);
    assert_eq!(view.endpoint_url, "https://api.example.com/v1");
    assert_eq!(view.model, "gpt-4.1-mini");
    assert!(view.has_api_key);

    // Ensure raw API key NEVER landed in rivet_meta.db
    let raw_db = String::from_utf8_lossy(&std::fs::read(&db_path).unwrap()).into_owned();
    assert!(!raw_db.contains("sk-super-secret-rivet-test-key"));

    // Also verify MetaStore rejects secret payloads in app_settings
    assert!(meta
        .set_app_setting("bad", r#"{"api_key":"plaintext"}"#)
        .is_err());
}

#[test]
fn updater_url_and_filename_sanitization_guardrails() {
    let url = build_shiphub_check_url(
        "https://shiphub.zabox.top/",
        "rivet-db",
        "windows",
        "x64",
        UpdateChannel::Stable,
        "0.1.0-dev",
        "rivet-dev-123",
    )
    .unwrap();
    assert_eq!(
        url.as_str(),
        "https://shiphub.zabox.top/api/v1/apps/rivet-db/updates/latest?platform=windows&arch=x64&channel=stable&current_version=0.1.0-dev&device_id=rivet-dev-123"
    );

    assert_eq!(
        sanitize_update_filename("rivet-0.2.0-windows-x64.exe").unwrap(),
        "rivet-0.2.0-windows-x64.exe"
    );
    assert!(sanitize_update_filename("../evil.exe").is_err());
    assert!(sanitize_update_filename("sub/file.exe").is_err());
}

async fn spawn_mock_shiphub(body_bytes: Vec<u8>, sha256_hex: String) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let base_clone = base_url.clone();

    tokio::spawn(async move {
        for _ in 0..8 {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 2048];
            let Ok(n) = socket.read(&mut buf).await else {
                continue;
            };
            let req = String::from_utf8_lossy(&buf[..n]);
            let first_line = req.lines().next().unwrap_or("");
            let path = first_line.split_whitespace().nth(1).unwrap_or("/");

            if path.starts_with("/api/v1/apps/missing-app/updates/latest") {
                let json = r#"{"code":40401,"message":"resource not found","data":null,"request_id":"req_404"}"#;
                let resp = format!(
                    "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    json.len(),
                    json
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            } else if path.starts_with("/api/v1/apps/rivet-db/updates/latest") {
                let dl_url = format!("{base_clone}/api/v1/dl/mocktoken");
                let json = serde_json::json!({
                    "code": 0,
                    "message": "ok",
                    "request_id": "req_ok_1",
                    "data": {
                        "app_id": "rivet-db",
                        "has_update": true,
                        "force_update": true,
                        "min_supported_version": "0.1.5",
                        "latest_version": "0.2.0",
                        "tag_name": "v0.2.0",
                        "channel": "stable",
                        "published_at": "2026-12-27T07:00:00Z",
                        "changelog": "- 新增设置页\n- 接入 ShipHub 更新",
                        "asset": {
                            "file_name": "rivet-0.2.0-windows-x64.exe",
                            "platform": "windows",
                            "arch": "x64",
                            "size_bytes": body_bytes.len(),
                            "sha256": sha256_hex,
                            "storage": "local",
                            "download_url": dl_url,
                            "expires_at": "2026-12-27T07:30:00Z"
                        }
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    json.len(),
                    json
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            } else if path.starts_with("/api/v1/dl/mocktoken") {
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body_bytes.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body_bytes).await;
            }
        }
    });

    base_url
}

#[tokio::test]
async fn shiphub_check_and_verified_download_roundtrip() {
    let dir = tempdir().unwrap();
    let payload = b"rivet-installer-mock-binary-payload-v0.2.0".to_vec();
    let tmp_file = dir.path().join("seed.bin");
    std::fs::write(&tmp_file, &payload).unwrap();
    let expected_sha = compute_file_sha256(&tmp_file).unwrap();

    let base_url = spawn_mock_shiphub(payload.clone(), expected_sha.clone()).await;

    // 1. 404 returns NotConfigured cleanly
    let not_cfg = check_shiphub_update(
        &base_url,
        "missing-app",
        UpdateChannel::Stable,
        "0.1.0-dev",
        "rivet-dev-1",
    )
    .await
    .unwrap();
    assert_eq!(not_cfg.status, UpdateCheckStatus::NotConfigured);
    assert!(!not_cfg.has_update);

    // 2. 200 parses updateAvailable + forceUpdate + asset
    let check = check_shiphub_update(
        &base_url,
        "rivet-db",
        UpdateChannel::Stable,
        "0.1.0-dev",
        "rivet-dev-1",
    )
    .await
    .unwrap();
    assert_eq!(check.status, UpdateCheckStatus::UpdateAvailable);
    assert!(check.has_update);
    assert!(check.force_update);
    assert_eq!(check.latest_version.as_deref(), Some("0.2.0"));
    let asset = check.asset.expect("asset present");

    // 3. Verified download succeeds, writes file, and registers opaque download_id
    let runtime = UpdaterRuntimeState::new(dir.path().join("updates"));
    let mut events = Vec::new();
    let dl = download_verified_update(
        &runtime,
        &asset.download_url,
        &asset.file_name,
        &asset.sha256,
        asset.size_bytes,
        |ev| events.push(ev),
    )
    .await
    .unwrap();
    assert!(!dl.reused_cache);
    assert_eq!(dl.sha256, expected_sha);
    assert!(events
        .iter()
        .any(|e| matches!(e, UpdateDownloadEvent::Completed { .. })));

    let verified_path = runtime.resolve_verified(&dl.download_id).unwrap();
    assert_eq!(std::fs::read(&verified_path).unwrap(), payload);

    // 4. Second download with same SHA reuses local verified cache
    let dl2 = download_verified_update(
        &runtime,
        &asset.download_url,
        &asset.file_name,
        &asset.sha256,
        asset.size_bytes,
        |_| {},
    )
    .await
    .unwrap();
    assert!(dl2.reused_cache);

    // 5. Mismatched SHA-256 fails closed with Forbidden
    let bad_sha = "0".repeat(64);
    let err = download_verified_update(
        &runtime,
        &asset.download_url,
        "tampered.exe",
        &bad_sha,
        asset.size_bytes,
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::Forbidden);
    assert!(!dir.path().join("updates").join("tampered.exe").exists());
}
