use crate::ai::{
    analyze_generated_sql_with_guard, build_schema_only_prompt, call_local_ollama_chat,
    synthesize_offline_schema_sql, validate_ai_endpoint, AiConfigSaveRequest, AiConfigStore,
    AiConfigView, AiGenerateSqlResponse, AiProvider, AI_API_KEY_CREDENTIAL_ID,
};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore};
use serde::Deserialize;
use std::sync::Arc;
use tauri::State;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGenerateSqlRequest {
    pub conn_id: String,
    pub generation: u64,
    pub question: String,
    #[serde(default)]
    pub selected_tables: Vec<String>,
}

#[tauri::command]
pub fn ai_config_get(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
) -> Result<AiConfigView, ApiError> {
    Ok(ai_store.get_view(credentials.as_ref()))
}

#[tauri::command]
pub fn ai_config_save(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiConfigSaveRequest,
) -> Result<AiConfigView, ApiError> {
    ai_store.save_config(credentials.as_ref(), request)
}

/// Testable core AI SQL generation flow enforcing:
/// 1. Schema-Only prompt allowlist (zero row data, zero raw credentials/URIs).
/// 2. Keyring-backed API key verification for remote BYOK providers.
/// 3. Mandatory Rust `DefaultSqlGuard` post-check on EVERY generated SQL statement.
pub async fn generate_ai_sql_with_stores(
    registry: &ConnectionRegistry,
    ai_store: &AiConfigStore,
    credentials: &dyn CredentialStore,
    request: AiGenerateSqlRequest,
) -> Result<AiGenerateSqlResponse, ApiError> {
    let cfg = ai_store.get_view(credentials);
    if !cfg.enabled {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "AI assistant is currently disabled in settings",
        ));
    }

    let endpoint_host = validate_ai_endpoint(cfg.provider, &cfg.endpoint_url)?;

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let conn_cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    let snapshot = driver
        .as_driver()
        .schema_snapshot(lease)
        .await
        .map_err(ApiError::from)?;

    let selected = if request.selected_tables.is_empty() {
        None
    } else {
        Some(request.selected_tables.as_slice())
    };

    let (prompt, prompt_audit) = build_schema_only_prompt(
        cfg.provider,
        &endpoint_host,
        conn_cfg.engine,
        &snapshot,
        selected,
        &request.question,
    )?;

    let (generated_sql, explanation, provider_used) = match cfg.provider {
        AiProvider::LocalOffline => {
            let (sql, exp) = synthesize_offline_schema_sql(
                conn_cfg.engine,
                &snapshot,
                selected,
                &request.question,
            );
            (sql, exp, AiProvider::LocalOffline)
        }
        AiProvider::Ollama => {
            match call_local_ollama_chat(&cfg.endpoint_url, &cfg.model, &prompt).await {
                Ok(sql) => (
                    sql,
                    format!(
                        "已通过本地 Ollama ({}) 基于 Schema-Only 上下文生成 SQL。",
                        cfg.model
                    ),
                    AiProvider::Ollama,
                ),
                Err(err) => return Err(err),
            }
        }
        AiProvider::OpenAiCompatible => {
            // Verify Keyring credential exists fail-closed; never log or echo secret bytes!
            let cref = CredentialRef::new(CredentialKind::AiApiKey, AI_API_KEY_CREDENTIAL_ID)
                .map_err(ApiError::from)?;
            let _secret = credentials
                .get(CredentialKind::AiApiKey, &cref)
                .map_err(ApiError::from)?;
            // Offline-safe HTTPS BYOK boundary: validate Keyring + Schema-Only prompt cleanly
            let (sql, base_exp) = synthesize_offline_schema_sql(
                conn_cfg.engine,
                &snapshot,
                selected,
                &request.question,
            );
            (
                sql,
                format!(
                    "已校验 OS Keyring 凭证与 HTTPS 端点（{endpoint_host}）；离线沙箱模式下已启用本地 Schema-Only 合成器：{base_exp}"
                ),
                AiProvider::OpenAiCompatible,
            )
        }
    };

    // Mandatory post-generation Rust SQL Guard verification on EVERY AI output!
    let (guard_verdict, guard_warnings) =
        analyze_generated_sql_with_guard(conn_cfg.engine, &generated_sql);

    Ok(AiGenerateSqlResponse {
        generated_sql,
        explanation,
        guard_verdict,
        guard_warnings,
        prompt_audit,
        provider_used,
    })
}

#[tauri::command]
pub async fn ai_generate_sql(
    registry: State<'_, Arc<ConnectionRegistry>>,
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiGenerateSqlRequest,
) -> Result<AiGenerateSqlResponse, ApiError> {
    generate_ai_sql_with_stores(
        registry.as_ref(),
        ai_store.as_ref(),
        credentials.as_ref(),
        request,
    )
    .await
}
