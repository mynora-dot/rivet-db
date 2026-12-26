use rivet_db_lib::ai::{
    analyze_generated_sql_with_guard, validate_ai_endpoint, AiConfigSaveRequest, AiConfigStore,
    AiProvider, AiSqlGuardVerdict,
};
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::ai::{generate_ai_sql_with_stores, AiGenerateSqlRequest};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use rivet_db_lib::security::keyring::InMemoryCredentialStore;
use rivet_db_lib::storage::meta::Environment;
use std::sync::Arc;
use tempfile::tempdir;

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
}
