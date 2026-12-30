use rivet_db_lib::ai::{
    analyze_generated_sql_with_guard, extract_clean_sql_from_llm_output, fetch_provider_models,
    probe_ai_connection, validate_ai_endpoint, AiConfigSaveRequest, AiConfigStore, AiProvider,
    AiSqlGuardVerdict,
};
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::ai::{
    generate_ai_sql_with_stores, inline_complete_sql_with_stores, AiGenerateSqlRequest,
    AiInlineCompleteRequest,
};
use rivet_db_lib::commands::query::{execute_sql_write_with_stores, SqlExecuteWriteRequest};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use rivet_db_lib::security::audit::InMemoryAuditSink;
use rivet_db_lib::security::capability::InMemoryCapabilityStore;
use rivet_db_lib::security::keyring::InMemoryCredentialStore;
use rivet_db_lib::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardError, SqlGuardRequest,
};
use rivet_db_lib::storage::meta::Environment;
use std::sync::Arc;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn ai_index_suggestions_are_reviewable_but_still_require_ddl_access() {
    let mysql = "CREATE INDEX idx_orders_user_id_created_at ON orders (user_id, created_at DESC);";
    for (engine, sql) in [
        (EngineKind::Mysql, mysql),
        (EngineKind::Mysql, "/* plan */ ALTER TABLE `shop`.`orders` ADD INDEX `by_user` (`user_id`, `created_at` DESC);"),
        (EngineKind::Mysql, "ALTER TABLE orders ADD UNIQUE KEY by_number (order_no)"),
        (EngineKind::Postgres, "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS by_number ON public.orders (order_no)"),
        (EngineKind::Sqlite, "create index if not exists \"orders;by_date\" on [orders] (user_id ASC, created_at DESC); -- note"),
    ] {
        let (verdict, warnings) = analyze_generated_sql_with_guard(engine, sql);
        assert_eq!(verdict, AiSqlGuardVerdict::WriteRequiresUnlock, "{sql}");
        assert!(warnings.iter().any(|w| w.contains("索引")), "{sql}");
    }

    for mode in [SqlExecutionMode::ReadOnly, SqlExecutionMode::Write] {
        let result = DefaultSqlGuard.analyze(SqlGuardRequest {
            dialect: SqlDialect::Mysql,
            sql: mysql,
            mode,
            allow_multi_statement: false,
        });
        assert!(matches!(result, Err(SqlGuardError::WriteBlocked { .. })));
    }
}

#[test]
fn ai_rejects_non_index_ddl_mixed_actions_and_incomplete_suggestions() {
    for sql in [
        "DROP INDEX by_user ON orders",
        "TRUNCATE TABLE orders",
        "ALTER TABLE orders DROP COLUMN remark",
        "ALTER TABLE orders ADD INDEX by_user (user_id), DROP COLUMN remark",
        "CREATE INDEX by_user ON orders (user_id); DELETE FROM orders",
        "CREATE INDEX by_user ON orders (user_id) /*!80000 INVISIBLE */",
        "CREATE INDEX by_user ON orders ()",
        "CREATE INDEX by_user ON orders (user_id",
        "CREATE INDEX by_user ON orders (user_id) unexpected",
        "CREATE OR REPLACE VIEW v AS SELECT * FROM orders",
        "CREATE USER reader",
        "GRANT ALL ON orders TO reader",
        "UPDATE orders SET status = 'cancelled'",
    ] {
        let (verdict, warnings) = analyze_generated_sql_with_guard(EngineKind::Mysql, sql);
        assert_eq!(verdict, AiSqlGuardVerdict::DangerousBlocked, "{sql}");
        assert!(!warnings.is_empty(), "{sql}");
    }
}

#[tokio::test]
async fn t4_03_ai_enforces_schema_only_keyring_endpoint_ssrf_and_sql_guard() {
    // 1. Endpoint allowlist & SSRF protection
    assert_eq!(
        validate_ai_endpoint(
            AiProvider::OpenAiCompatible,
            "http://api.openai.com/v1/chat/completions"
        )
        .unwrap_err()
        .code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        validate_ai_endpoint(
            AiProvider::OpenAiCompatible,
            "https://169.254.169.254/latest/meta-data"
        )
        .unwrap_err()
        .code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        validate_ai_endpoint(AiProvider::Ollama, "http://192.168.1.50:11434")
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        validate_ai_endpoint(AiProvider::Ollama, "http://127.0.0.1:11434").unwrap(),
        "127.0.0.1"
    );
    assert_eq!(
        validate_ai_endpoint(
            AiProvider::OpenAiCompatible,
            "https://api.openai.com/v1/chat/completions"
        )
        .unwrap(),
        "api.openai.com"
    );

    // 2. Real SQLite DB with sensitive row data that MUST NEVER enter the AI prompt!
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("ai_privacy.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
             CREATE TABLE orders (
                 id INTEGER PRIMARY KEY,
                 user_id INTEGER NOT NULL REFERENCES users(id),
                 secret_token TEXT NOT NULL
             );
             INSERT INTO users VALUES (1, 'vip.secret@acme.cn');
             INSERT INTO orders VALUES (10, 1, 'sk-live-secret999');",
        )
        .unwrap();
    }

    let registry = ConnectionRegistry::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-ai", db_path.clone());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-ai".into(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: db_path.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    let ai_store = AiConfigStore::new();
    let creds = InMemoryCredentialStore::new();

    // 3. Schema-Only prompt allowlist + redaction of accidentally pasted email in question
    let resp = generate_ai_sql_with_stores(
        &registry,
        &ai_store,
        &creds,
        AiGenerateSqlRequest {
            conn_id: "sq-ai".into(),
            generation: 1,
            question: "关联查询 orders 和 users，不要查 ops.admin@acme.cn".into(),
            selected_tables: vec![],
        },
    )
    .await
    .expect("offline Schema-Only AI generation should succeed");

    assert!(resp.prompt_audit.schema_only);
    assert!(resp.prompt_audit.redacted_user_input);
    assert_eq!(resp.guard_verdict, AiSqlGuardVerdict::ReadOnlySafe);
    assert!(resp.generated_sql.contains("INNER JOIN"));
    // Zero row values & zero raw email in prompt preview!
    assert!(!resp
        .prompt_audit
        .prompt_preview
        .contains("vip.secret@acme.cn"));
    assert!(!resp
        .prompt_audit
        .prompt_preview
        .contains("sk-live-secret999"));
    assert!(!resp
        .prompt_audit
        .prompt_preview
        .contains("ops.admin@acme.cn"));

    // 4. BYOK without Keyring key fails closed with CREDENTIAL_NOT_FOUND
    ai_store
        .save_config(
            &creds,
            AiConfigSaveRequest {
                enabled: true,
                provider: AiProvider::OpenAiCompatible,
                endpoint_url: "https://api.openai.com/v1/chat/completions".into(),
                model: "gpt-4.1-mini".into(),
                api_key: None,
                clear_api_key: false,
                ..Default::default()
            },
        )
        .unwrap();
    let missing_key_err = generate_ai_sql_with_stores(
        &registry,
        &ai_store,
        &creds,
        AiGenerateSqlRequest {
            conn_id: "sq-ai".into(),
            generation: 1,
            question: "count orders".into(),
            selected_tables: vec![],
        },
    )
    .await
    .unwrap_err();
    assert_eq!(missing_key_err.code, ErrorCode::CredentialNotFound);

    // Save API key strictly in Keyring -> view exposes only keyring:// ref, never raw key!
    let saved_view = ai_store
        .save_config(
            &creds,
            AiConfigSaveRequest {
                enabled: true,
                provider: AiProvider::OpenAiCompatible,
                endpoint_url: "https://api.openai.com/v1/chat/completions".into(),
                model: "gpt-4.1-mini".into(),
                api_key: Some("sk-test-byok-key-12345".into()),
                clear_api_key: false,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(saved_view.has_api_key);
    assert_eq!(
        saved_view.credential_ref.as_deref(),
        Some("keyring://ai-api-key/default")
    );
    let view_json = serde_json::to_string(&saved_view).unwrap();
    assert!(!view_json.contains("sk-test-byok-key-12345"));

    // 5. Mandatory post-generation SQL Guard classification
    let (v_ro, _) = analyze_generated_sql_with_guard(
        EngineKind::Sqlite,
        "SELECT id FROM orders ORDER BY id DESC LIMIT 10;",
    );
    assert_eq!(v_ro, AiSqlGuardVerdict::ReadOnlySafe);

    let (v_wr, _) = analyze_generated_sql_with_guard(
        EngineKind::Sqlite,
        "UPDATE orders SET user_id = 2 WHERE id = 10;",
    );
    assert_eq!(v_wr, AiSqlGuardVerdict::WriteRequiresUnlock);

    let (v_multi, _) =
        analyze_generated_sql_with_guard(EngineKind::Sqlite, "SELECT 1; DROP TABLE orders;");
    assert_eq!(v_multi, AiSqlGuardVerdict::DangerousBlocked);

    let (v_del, _) = analyze_generated_sql_with_guard(EngineKind::Sqlite, "DELETE FROM orders;");
    assert_eq!(v_del, AiSqlGuardVerdict::DangerousBlocked);

    // A reviewable suggestion grants no execution rights on this protected connection.
    let index_sql = "CREATE INDEX by_user ON orders(user_id)";
    let (verdict, _) = analyze_generated_sql_with_guard(EngineKind::Sqlite, index_sql);
    assert_eq!(verdict, AiSqlGuardVerdict::WriteRequiresUnlock);
    let denied = execute_sql_write_with_stores(
        "main",
        &registry,
        &InMemoryCapabilityStore::new(),
        &InMemoryAuditSink::new(),
        SqlExecuteWriteRequest {
            conn_id: "sq-ai".into(),
            generation: 1,
            owner_id: "tab".into(),
            sql: index_sql.into(),
            write_capability: None,
            confirmed_target_name: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, ErrorCode::Forbidden);
    let db = rusqlite::Connection::open(&db_path).unwrap();
    let mut check = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'by_user'")
        .unwrap();
    assert!(!check.exists([]).unwrap());
}

#[tokio::test]
async fn real_openai_compatible_http_models_probe_generate_inline_and_profiles() {
    assert_eq!(
        extract_clean_sql_from_llm_output(
            "<think>reasoning about orders</think>\n```sql\nSELECT id FROM orders LIMIT 10;\n```"
        ),
        "SELECT id FROM orders LIMIT 10;"
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let endpoint_v1 = format!("http://127.0.0.1:{}/v1", addr.port());

    tokio::spawn(async move {
        for _ in 0..6 {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 8192];
            let Ok(n) = socket.read(&mut buf).await else {
                continue;
            };
            let req = String::from_utf8_lossy(&buf[..n]);
            let first = req.lines().next().unwrap_or("");
            let has_auth = req
                .to_ascii_lowercase()
                .contains("authorization: bearer sk-real-test-token");

            if !has_auth {
                let body = r#"{"error":"unauthorized"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                continue;
            }

            if first.starts_with("GET /v1/models") {
                let body = serde_json::json!({
                    "object": "list",
                    "data": [
                        { "id": "qwen4-35b" },
                        { "id": "deepseek-chat" }
                    ]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            } else if first.starts_with("POST /v1/chat/completions") {
                let content = if req.contains("<CURSOR>") {
                    "<think>complete where</think> WHERE o.user_id = 1 LIMIT 50;"
                } else {
                    "<think>plan sql</think>\n```sql\nSELECT o.id, u.email FROM orders o JOIN users u ON u.id = o.user_id LIMIT 20;\n```"
                };
                let body = serde_json::json!({
                    "id": "chatcmpl-1",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": content }
                    }]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        }
    });

    // Setup SQLite fixture
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("ai_http.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
             CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id));",
        )
        .unwrap();
    }
    let registry = ConnectionRegistry::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-http", db_path.clone());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-http".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Dev,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    let ai_store = AiConfigStore::new();
    let creds = InMemoryCredentialStore::new();

    // 1. Fetch models + test connection
    let models = fetch_provider_models(
        AiProvider::OpenAiCompatible,
        &endpoint_v1,
        Some("sk-real-test-token"),
        15,
        false,
        true,
    )
    .await
    .unwrap();
    assert_eq!(models.models, vec!["deepseek-chat", "qwen4-35b"]);

    let probe = probe_ai_connection(
        AiProvider::OpenAiCompatible,
        &endpoint_v1,
        "qwen4-35b",
        Some("sk-real-test-token"),
        15,
        false,
        true,
    )
    .await
    .unwrap();
    assert!(probe.ok);
    assert!(probe.message.contains("qwen4-35b"));

    // 2. Save new named profile & run real chat completion + inline completion
    let saved = ai_store
        .save_config(
            &creds,
            AiConfigSaveRequest {
                enabled: true,
                provider: AiProvider::OpenAiCompatible,
                endpoint_url: endpoint_v1.clone(),
                model: "qwen4-35b".into(),
                api_key: Some("sk-real-test-token".into()),
                profile_id: Some("qwen-selfhosted".into()),
                profile_name: Some("自建 Qwen4-35B".into()),
                allow_private_http: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(saved.active_profile_id, "qwen-selfhosted");
    assert_eq!(saved.profiles.len(), 2);

    let gen = generate_ai_sql_with_stores(
        &registry,
        &ai_store,
        &creds,
        AiGenerateSqlRequest {
            conn_id: "sq-http".into(),
            generation: 1,
            question: "关联订单和用户".into(),
            selected_tables: vec![],
        },
    )
    .await
    .unwrap();
    assert_eq!(
        gen.generated_sql,
        "SELECT o.id, u.email FROM orders o JOIN users u ON u.id = o.user_id LIMIT 20;"
    );
    assert_eq!(gen.guard_verdict, AiSqlGuardVerdict::ReadOnlySafe);

    let inline = inline_complete_sql_with_stores(
        &registry,
        &ai_store,
        &creds,
        AiInlineCompleteRequest {
            conn_id: "sq-http".into(),
            generation: 1,
            prefix_sql: "SELECT o.id FROM orders o".into(),
            suffix_sql: "".into(),
            active_tables: vec!["orders".into()],
        },
    )
    .await
    .unwrap();
    assert_eq!(inline.completion_text, " WHERE o.user_id = 1 LIMIT 50;");
    assert_eq!(inline.guard_verdict, AiSqlGuardVerdict::ReadOnlySafe);

    // 3. Switch back and delete secondary profile cleanly
    let switched = ai_store.select_profile(&creds, "default").unwrap();
    assert_eq!(switched.active_profile_id, "default");
    let after_del = ai_store.delete_profile(&creds, "qwen-selfhosted").unwrap();
    assert_eq!(after_del.profiles.len(), 1);
}
