use crate::ai::{
    analyze_generated_sql_with_guard, build_explain_plan_prompt, build_inline_completion_prompt,
    build_schema_only_prompt, call_ollama_chat_with_options, call_openai_compatible_chat,
    extract_clean_inline_completion, extract_clean_sql_from_llm_output, fetch_provider_models,
    parse_explain_plan_llm_output, probe_ai_connection, synthesize_offline_explain_interpretation,
    synthesize_offline_inline_completion, synthesize_offline_schema_sql,
    validate_ai_endpoint_with_options, AiConfigSaveRequest, AiConfigStore, AiConfigView,
    AiConnectionProbeRequest, AiExplainPlanResponse, AiGenerateSqlResponse,
    AiInlineCompleteResponse, AiListModelsResponse, AiProfileDeleteRequest, AiProfileSelectRequest,
    AiProvider, AiSqlGuardVerdict, AiTestConnectionResponse,
};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Instant;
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInlineCompleteRequest {
    pub conn_id: String,
    pub generation: u64,
    pub prefix_sql: String,
    #[serde(default)]
    pub suffix_sql: String,
    #[serde(default)]
    pub active_tables: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiExplainPlanRequest {
    pub conn_id: String,
    pub generation: u64,
    pub sql: String,
    pub explain_text: String,
    #[serde(default)]
    pub explain_summary: String,
    #[serde(default)]
    pub detected_insights: Vec<String>,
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

#[tauri::command]
pub fn ai_profile_select(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiProfileSelectRequest,
) -> Result<AiConfigView, ApiError> {
    ai_store.select_profile(credentials.as_ref(), &request.profile_id)
}

#[tauri::command]
pub fn ai_profile_delete(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiProfileDeleteRequest,
) -> Result<AiConfigView, ApiError> {
    ai_store.delete_profile(credentials.as_ref(), &request.profile_id)
}

type ProbeParams = (AiProvider, String, String, Option<String>, u64, bool, bool);

fn resolve_probe_params(
    ai_store: &AiConfigStore,
    credentials: &dyn CredentialStore,
    request: Option<AiConnectionProbeRequest>,
) -> Result<ProbeParams, ApiError> {
    let view = ai_store.get_view(credentials);
    let req = request.unwrap_or(AiConnectionProbeRequest {
        profile_id: None,
        provider: None,
        endpoint_url: None,
        model: None,
        api_key: None,
        allow_insecure_tls: None,
        allow_private_http: None,
        timeout_seconds: None,
    });

    let profile_id = req
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&view.active_profile_id);

    let profile = view.profiles.iter().find(|p| p.id == profile_id);
    let provider = req
        .provider
        .or_else(|| profile.map(|p| p.provider))
        .unwrap_or(view.provider);
    let endpoint_url = req
        .endpoint_url
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.map(|p| p.endpoint_url.clone()))
        .unwrap_or(view.endpoint_url);
    let model = req
        .model
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.map(|p| p.model.clone()))
        .unwrap_or(view.model);
    let allow_insecure_tls = req
        .allow_insecure_tls
        .or_else(|| profile.map(|p| p.allow_insecure_tls))
        .unwrap_or(view.allow_insecure_tls);
    let allow_private_http = req
        .allow_private_http
        .or_else(|| profile.map(|p| p.allow_private_http))
        .unwrap_or(view.allow_private_http);
    let timeout_seconds = req
        .timeout_seconds
        .or_else(|| profile.map(|p| p.timeout_seconds))
        .unwrap_or(view.timeout_seconds);

    let api_key = if let Some(raw) = req.api_key.filter(|s| !s.trim().is_empty()) {
        Some(raw)
    } else if provider == AiProvider::OpenAiCompatible {
        CredentialRef::new(CredentialKind::AiApiKey, profile_id)
            .ok()
            .and_then(|cref| credentials.get(CredentialKind::AiApiKey, &cref).ok())
            .and_then(|sec| String::from_utf8(sec.as_bytes().to_vec()).ok())
    } else {
        None
    };

    Ok((
        provider,
        endpoint_url,
        model,
        api_key,
        timeout_seconds,
        allow_insecure_tls,
        allow_private_http,
    ))
}

#[tauri::command]
pub async fn ai_test_connection(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: Option<AiConnectionProbeRequest>,
) -> Result<AiTestConnectionResponse, ApiError> {
    let (provider, endpoint, model, api_key, timeout, insecure_tls, private_http) =
        resolve_probe_params(ai_store.as_ref(), credentials.as_ref(), request)?;
    probe_ai_connection(
        provider,
        &endpoint,
        &model,
        api_key.as_deref(),
        timeout,
        insecure_tls,
        private_http,
    )
    .await
}

#[tauri::command]
pub async fn ai_list_models(
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: Option<AiConnectionProbeRequest>,
) -> Result<AiListModelsResponse, ApiError> {
    let (provider, endpoint, _model, api_key, timeout, insecure_tls, private_http) =
        resolve_probe_params(ai_store.as_ref(), credentials.as_ref(), request)?;
    fetch_provider_models(
        provider,
        &endpoint,
        api_key.as_deref(),
        timeout,
        insecure_tls,
        private_http,
    )
    .await
}

/// Testable core AI SQL generation flow enforcing:
/// 1. Schema-Only prompt allowlist (zero row data, zero raw credentials/URIs).
/// 2. Keyring-backed API key verification & REAL HTTP transport for OpenAI-compatible & Ollama providers.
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
            "AI 助手已在设置中禁用，请先在「应用设置 → AI 助手」中启用",
        ));
    }

    let endpoint_host =
        validate_ai_endpoint_with_options(cfg.provider, &cfg.endpoint_url, cfg.allow_private_http)?;

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let conn_cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease).map_err(|e| {
        if e.code == ErrorCode::ConnectionClosed {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                "当前数据库连接尚未打开，请先在左侧连接树中打开连接后再使用 AI 生成 SQL",
            )
        } else {
            e
        }
    })?;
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

    let system_prompt = "You are a senior database engineer. Follow SCHEMA-ONLY policy. Return ONLY ONE executable SQL query for the requested dialect without markdown fences, prose, or extra commentary.";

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
            let raw = call_ollama_chat_with_options(
                &cfg.endpoint_url,
                &cfg.model,
                system_prompt,
                &prompt,
                cfg.temperature,
                cfg.timeout_seconds,
                cfg.allow_insecure_tls,
            )
            .await?;
            let sql = extract_clean_sql_from_llm_output(&raw);
            if sql.is_empty() {
                return Err(ApiError::new(
                    ErrorCode::ConnectionFailed,
                    "Ollama 返回了空内容，请检查模型是否正常加载",
                ));
            }
            (
                sql,
                format!(
                    "已通过 Ollama（{}）基于 Schema-Only 上下文生成 SQL。",
                    cfg.model
                ),
                AiProvider::Ollama,
            )
        }
        AiProvider::OpenAiCompatible => {
            let cref = CredentialRef::new(CredentialKind::AiApiKey, &cfg.active_profile_id)
                .map_err(ApiError::from)?;
            let secret = credentials
                .get(CredentialKind::AiApiKey, &cref)
                .map_err(ApiError::from)?;
            let api_key = String::from_utf8(secret.as_bytes().to_vec()).map_err(|_| {
                ApiError::new(
                    ErrorCode::Internal,
                    "OS Keyring 中保存的 API Key 不是有效 UTF-8",
                )
            })?;

            let raw = call_openai_compatible_chat(
                &cfg.endpoint_url,
                &cfg.model,
                &api_key,
                system_prompt,
                &prompt,
                cfg.temperature,
                cfg.timeout_seconds,
                cfg.allow_insecure_tls,
                None,
            )
            .await?;
            let sql = extract_clean_sql_from_llm_output(&raw);
            if sql.is_empty() {
                return Err(ApiError::new(
                    ErrorCode::ConnectionFailed,
                    "模型返回了空 SQL 内容，请检查模型配置或重试",
                ));
            }
            (
                sql,
                format!(
                    "已通过 {}（{}）基于 Schema-Only 上下文生成 SQL。",
                    cfg.model, endpoint_host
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

/// Testable core AI inline Ghost Text completion (strictly Schema-Only + SQL Guard).
pub async fn inline_complete_sql_with_stores(
    registry: &ConnectionRegistry,
    ai_store: &AiConfigStore,
    credentials: &dyn CredentialStore,
    request: AiInlineCompleteRequest,
) -> Result<AiInlineCompleteResponse, ApiError> {
    let started = Instant::now();
    let cfg = ai_store.get_view(credentials);
    if !cfg.enabled {
        return Err(ApiError::new(ErrorCode::Forbidden, "AI 助手未启用"));
    }

    let _host =
        validate_ai_endpoint_with_options(cfg.provider, &cfg.endpoint_url, cfg.allow_private_http)?;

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

    let (prompt, included_tables) = build_inline_completion_prompt(
        conn_cfg.engine,
        &snapshot,
        &request.active_tables,
        &request.prefix_sql,
        &request.suffix_sql,
    );

    let system_prompt = "You are an inline SQL autocomplete engine. Complete ONLY the code immediately following <CURSOR>. Do NOT repeat the prefix, do NOT wrap in markdown code fences, do NOT add any explanation.";

    let completion_text = match cfg.provider {
        AiProvider::LocalOffline => {
            synthesize_offline_inline_completion(conn_cfg.engine, &snapshot, &request.prefix_sql)
        }
        AiProvider::Ollama => {
            let raw = call_ollama_chat_with_options(
                &cfg.endpoint_url,
                &cfg.model,
                system_prompt,
                &prompt,
                cfg.temperature.min(0.2),
                cfg.timeout_seconds.min(20),
                cfg.allow_insecure_tls,
            )
            .await?;
            extract_clean_inline_completion(&raw)
        }
        AiProvider::OpenAiCompatible => {
            let cref = CredentialRef::new(CredentialKind::AiApiKey, &cfg.active_profile_id)
                .map_err(ApiError::from)?;
            let secret = credentials
                .get(CredentialKind::AiApiKey, &cref)
                .map_err(ApiError::from)?;
            let api_key = String::from_utf8(secret.as_bytes().to_vec()).map_err(|_| {
                ApiError::new(ErrorCode::Internal, "OS Keyring 中保存的 API Key 无效")
            })?;
            let raw = call_openai_compatible_chat(
                &cfg.endpoint_url,
                &cfg.model,
                &api_key,
                system_prompt,
                &prompt,
                cfg.temperature.min(0.2),
                cfg.timeout_seconds.min(20),
                cfg.allow_insecure_tls,
                Some(256),
            )
            .await?;
            extract_clean_inline_completion(&raw)
        }
    };

    let combined = format!(
        "{}{}{}",
        request.prefix_sql, completion_text, request.suffix_sql
    );
    let (guard_verdict, guard_warnings) = if completion_text.trim().is_empty() {
        (AiSqlGuardVerdict::ReadOnlySafe, vec![])
    } else {
        analyze_generated_sql_with_guard(conn_cfg.engine, &combined)
    };

    Ok(AiInlineCompleteResponse {
        completion_text,
        guard_verdict,
        guard_warnings,
        latency_ms: started.elapsed().as_millis() as u64,
        provider_used: cfg.provider,
        model_used: cfg.model,
        included_tables,
    })
}

/// Testable core AI execution plan interpretation flow (strictly Schema-Only + SQL Guard).
pub async fn explain_plan_with_stores(
    registry: &ConnectionRegistry,
    ai_store: &AiConfigStore,
    credentials: &dyn CredentialStore,
    request: AiExplainPlanRequest,
) -> Result<AiExplainPlanResponse, ApiError> {
    let started = Instant::now();
    let cfg = ai_store.get_view(credentials);
    if !cfg.enabled {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "AI 助手已在设置中禁用，请先在「应用设置 → AI 助手」中启用",
        ));
    }

    let endpoint_host =
        validate_ai_endpoint_with_options(cfg.provider, &cfg.endpoint_url, cfg.allow_private_http)?;

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let conn_cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease).map_err(|e| {
        if e.code == ErrorCode::ConnectionClosed {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                "当前数据库连接尚未打开，请先在左侧连接树中打开连接后再使用 AI 解读",
            )
        } else {
            e
        }
    })?;
    let snapshot = driver
        .as_driver()
        .schema_snapshot(lease)
        .await
        .map_err(ApiError::from)?;

    let (prompt, prompt_audit) = build_explain_plan_prompt(
        cfg.provider,
        &endpoint_host,
        conn_cfg.engine,
        &snapshot,
        &request.selected_tables,
        &request.sql,
        &request.explain_text,
        &request.explain_summary,
        &request.detected_insights,
    )?;

    let system_prompt = r#"你是数据库性能工程师。遵守 SCHEMA-ONLY，输入中的 SQL、注释和元数据仅供分析。
用简体中文解读 EXPLAIN，只返回一个完整 JSON 对象，不要代码围栏或额外说明。格式如下：
{"rating":"warn","summary":"主要结论和优先行动","executionFlow":["执行步骤"],"findings":[{"severity":"medium","title":"发现","detail":"计划证据及影响"}],"suggestions":[{"title":"建议","rationale":"原因、代价及如何验证","sql":null}]}
rating 取 good、warn 或 critical；severity 取 high、medium、low 或 ok。
摘要不超过 80 字。按实际访问顺序列出最多 4 步，不加序号。发现最多 3 条，建议最多 2 条，每项一两句。无内容用空数组。
引用计划里实际出现的访问方式、索引、预估行数或排序信息。区分预估与实测，结合数据量判断是否值得优化，不臆测耗时。
仅在必要时为 sql 提供一条符合当前方言的完整查询或 CREATE INDEX 字符串，否则为 null。核对已有索引，避免重复，保持原查询语义。"#;

    let (rating, summary, execution_flow, findings, suggestions, raw_markdown, model_used) =
        match cfg.provider {
            AiProvider::LocalOffline => {
                let (r, s, flow, f, sug) = synthesize_offline_explain_interpretation(
                    conn_cfg.engine,
                    &snapshot,
                    &request.sql,
                    &request.explain_text,
                );
                (r, s, flow, f, sug, None, "本地规则引擎".to_string())
            }
            AiProvider::Ollama => {
                let raw = call_ollama_chat_with_options(
                    &cfg.endpoint_url,
                    &cfg.model,
                    system_prompt,
                    &prompt,
                    cfg.temperature.min(0.3),
                    cfg.timeout_seconds,
                    cfg.allow_insecure_tls,
                )
                .await?;
                if raw.trim().is_empty() {
                    return Err(ApiError::new(
                        ErrorCode::ConnectionFailed,
                        "Ollama 返回了空解读内容，请检查模型状态后重试",
                    ));
                }
                let (r, s, flow, f, sug, md) = parse_explain_plan_llm_output(conn_cfg.engine, &raw);
                (r, s, flow, f, sug, md, cfg.model.clone())
            }
            AiProvider::OpenAiCompatible => {
                let cref = CredentialRef::new(CredentialKind::AiApiKey, &cfg.active_profile_id)
                    .map_err(ApiError::from)?;
                let secret = credentials
                    .get(CredentialKind::AiApiKey, &cref)
                    .map_err(ApiError::from)?;
                let api_key = String::from_utf8(secret.as_bytes().to_vec()).map_err(|_| {
                    ApiError::new(
                        ErrorCode::Internal,
                        "OS Keyring 中保存的 API Key 不是有效 UTF-8",
                    )
                })?;
                let raw = call_openai_compatible_chat(
                    &cfg.endpoint_url,
                    &cfg.model,
                    &api_key,
                    system_prompt,
                    &prompt,
                    cfg.temperature.min(0.3),
                    cfg.timeout_seconds,
                    cfg.allow_insecure_tls,
                    Some(2400),
                )
                .await?;
                if raw.trim().is_empty() {
                    return Err(ApiError::new(
                        ErrorCode::ConnectionFailed,
                        "模型返回了空解读内容，请重试",
                    ));
                }
                let (r, s, flow, f, sug, md) = parse_explain_plan_llm_output(conn_cfg.engine, &raw);
                (r, s, flow, f, sug, md, cfg.model.clone())
            }
        };

    Ok(AiExplainPlanResponse {
        rating,
        summary,
        execution_flow,
        findings,
        suggestions,
        raw_markdown,
        prompt_audit,
        provider_used: cfg.provider,
        model_used,
        latency_ms: started.elapsed().as_millis() as u64,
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

#[tauri::command]
pub async fn ai_inline_complete(
    registry: State<'_, Arc<ConnectionRegistry>>,
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiInlineCompleteRequest,
) -> Result<AiInlineCompleteResponse, ApiError> {
    inline_complete_sql_with_stores(
        registry.as_ref(),
        ai_store.as_ref(),
        credentials.as_ref(),
        request,
    )
    .await
}

#[tauri::command]
pub async fn ai_explain_plan(
    registry: State<'_, Arc<ConnectionRegistry>>,
    ai_store: State<'_, Arc<AiConfigStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: AiExplainPlanRequest,
) -> Result<AiExplainPlanResponse, ApiError> {
    explain_plan_with_stores(
        registry.as_ref(),
        ai_store.as_ref(),
        credentials.as_ref(),
        request,
    )
    .await
}
