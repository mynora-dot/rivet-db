use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::commands::mutation::quote_ident_for_engine;
use crate::drivers::{EngineKind, SchemaSnapshot, TableMeta};
use crate::security::audit::redact_log_message;
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardError, SqlGuardRequest,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

pub const AI_API_KEY_CREDENTIAL_ID: &str = "default";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AiProvider {
    LocalOffline,
    Ollama,
    OpenAiCompatible,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigView {
    pub enabled: bool,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    /// Enforced default: ONLY schema metadata (tables/columns/PK/FK) may enter prompts; ZERO row data.
    pub schema_only: bool,
    pub has_api_key: bool,
    pub credential_ref: Option<String>,
}

impl Default for AiConfigView {
    fn default() -> Self {
        Self {
            enabled: true,
            provider: AiProvider::LocalOffline,
            endpoint_url: "http://127.0.0.1:11434".to_string(),
            model: "qwen2.5-coder:7b".to_string(),
            schema_only: true,
            has_api_key: false,
            credential_ref: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigSaveRequest {
    pub enabled: bool,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    /// Optional raw API key — stored ONLY in OS Keyring (`keyring://ai-api-key/default`), never in meta DB or frontend storage.
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAuditSummary {
    pub provider: AiProvider,
    pub endpoint_host: String,
    pub schema_only: bool,
    pub included_tables: Vec<String>,
    pub total_columns: usize,
    pub redacted_user_input: bool,
    pub prompt_preview: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AiSqlGuardVerdict {
    ReadOnlySafe,
    WriteRequiresUnlock,
    DangerousBlocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGenerateSqlResponse {
    pub generated_sql: String,
    pub explanation: String,
    pub guard_verdict: AiSqlGuardVerdict,
    pub guard_warnings: Vec<String>,
    pub prompt_audit: PromptAuditSummary,
    pub provider_used: AiProvider,
}

/// Thread-safe runtime store for AI settings (holds ZERO raw API keys in memory or disk;
/// API keys live strictly in OS Keyring via `CredentialStore`).
pub struct AiConfigStore {
    inner: Mutex<AiConfigView>,
}

impl Default for AiConfigStore {
    fn default() -> Self {
        Self::new()
    }
}

impl AiConfigStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(AiConfigView::default()),
        }
    }

    pub fn get_view(&self, credentials: &dyn CredentialStore) -> AiConfigView {
        let mut view = self.inner.lock().unwrap().clone();
        let cref = CredentialRef::new(CredentialKind::AiApiKey, AI_API_KEY_CREDENTIAL_ID).ok();
        let has_key = cref
            .as_ref()
            .and_then(|r| credentials.get(CredentialKind::AiApiKey, r).ok())
            .is_some();
        view.has_api_key = has_key;
        view.credential_ref = if has_key { cref.map(|r| r.0) } else { None };
        view.schema_only = true;
        view
    }

    pub fn save_config(
        &self,
        credentials: &dyn CredentialStore,
        req: AiConfigSaveRequest,
    ) -> Result<AiConfigView, ApiError> {
        let endpoint = req.endpoint_url.trim().to_string();
        let model = req.model.trim().to_string();
        if model.is_empty() || model.len() > 128 {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "AI model name must be 1..=128 characters",
            ));
        }

        let _host = validate_ai_endpoint(req.provider, &endpoint)?;

        let cref = CredentialRef::new(CredentialKind::AiApiKey, AI_API_KEY_CREDENTIAL_ID)
            .map_err(ApiError::from)?;

        if req.clear_api_key {
            let _ = credentials.delete(CredentialKind::AiApiKey, &cref);
        } else if let Some(raw_key) = req.api_key {
            let trimmed = raw_key.trim();
            if !trimmed.is_empty() {
                credentials
                    .put(
                        CredentialKind::AiApiKey,
                        &cref,
                        SecretBytes::from_utf8(trimmed.to_string()),
                    )
                    .map_err(ApiError::from)?;
            }
        }

        {
            let mut guard = self.inner.lock().unwrap();
            guard.enabled = req.enabled;
            guard.provider = req.provider;
            guard.endpoint_url = endpoint;
            guard.model = model;
            guard.schema_only = true;
        }

        Ok(self.get_view(credentials))
    }
}

/// Enforces strict endpoint allowlisting & SSRF protection:
/// - `LocalOffline`: no network access.
/// - `Ollama`: ONLY loopback (`127.0.0.1`, `localhost`, `[::1]`).
/// - `OpenAiCompatible`: MUST use `https://` and reject link-local / cloud metadata IPs.
pub fn validate_ai_endpoint(provider: AiProvider, endpoint: &str) -> Result<String, ApiError> {
    if provider == AiProvider::LocalOffline {
        return Ok("local-offline".to_string());
    }
    let lower = endpoint.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI endpoint URL must not be empty",
        ));
    }

    let (is_https, rest) = if let Some(r) = lower.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = lower.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI endpoint URL must start with https:// (or http:// for loopback Ollama)",
        ));
    };

    let authority = rest.split('/').next().unwrap_or("");
    if authority.contains('@') {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI endpoint URL must not embed credentials in authority",
        ));
    }
    let host_only = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .map(|h| format!("{h}]"))
            .unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };

    if host_only.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI endpoint URL is missing host",
        ));
    }

    // Block cloud metadata / link-local SSRF targets
    if host_only.starts_with("169.254.")
        || host_only == "metadata.google.internal"
        || host_only == "metadata"
    {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "AI endpoint host is blocked by SSRF protection",
        ));
    }

    let is_loopback = matches!(host_only.as_str(), "127.0.0.1" | "localhost" | "[::1]");

    match provider {
        AiProvider::Ollama => {
            if !is_loopback {
                return Err(ApiError::new(
                    ErrorCode::Forbidden,
                    "Ollama endpoint is restricted to loopback hosts (127.0.0.1 / localhost / [::1])",
                ));
            }
        }
        AiProvider::OpenAiCompatible => {
            if !is_https {
                return Err(ApiError::new(
                    ErrorCode::Forbidden,
                    "Remote BYOK AI endpoint requires HTTPS (plaintext HTTP is forbidden)",
                ));
            }
        }
        AiProvider::LocalOffline => {}
    }

    Ok(host_only)
}

/// Strict Schema-Only Prompt Allowlist Builder (T4-03):
/// - Accepts ONLY structural table/column/PK/FK metadata from `SchemaSnapshot` (ZERO row data, ZERO SQL literals).
/// - Redacts emails, tokens, passwords, and raw URIs from user question before prompt assembly.
pub fn build_schema_only_prompt(
    provider: AiProvider,
    endpoint_host: &str,
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    selected_tables: Option<&[String]>,
    user_question: &str,
) -> Result<(String, PromptAuditSummary), ApiError> {
    let trimmed_q = user_question.trim();
    if trimmed_q.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI prompt question must not be empty",
        ));
    }

    let clean_question = redact_log_message(trimmed_q);
    let redacted_user_input = clean_question != trimmed_q;

    let filter_set: Option<HashSet<String>> = selected_tables.and_then(|list| {
        if list.is_empty() {
            None
        } else {
            Some(list.iter().map(|s| s.to_ascii_lowercase()).collect())
        }
    });

    let allowed_tables: Vec<&TableMeta> = snapshot
        .tables
        .iter()
        .filter(|t| {
            filter_set
                .as_ref()
                .map(|set| set.contains(&t.name.to_ascii_lowercase()))
                .unwrap_or(true)
        })
        .take(32)
        .collect();

    let mut schema_lines = Vec::new();
    let mut included_tables = Vec::with_capacity(allowed_tables.len());
    let mut total_columns = 0usize;

    for tbl in &allowed_tables {
        included_tables.push(tbl.name.clone());
        total_columns += tbl.columns.len();
        let cols_desc: Vec<String> = tbl
            .columns
            .iter()
            .map(|c| {
                let pk = if c.is_primary_key { " PK" } else { "" };
                let nn = if !c.nullable { " NOT NULL" } else { "" };
                format!("{} {}{}{}", c.name, c.data_type, pk, nn)
            })
            .collect();
        let fk_desc: Vec<String> = tbl
            .foreign_keys
            .iter()
            .map(|fk| format!("FK {} -> {}({})", fk.from_column, fk.to_table, fk.to_column))
            .collect();
        if fk_desc.is_empty() {
            schema_lines.push(format!("- TABLE {} ({})", tbl.name, cols_desc.join(", ")));
        } else {
            schema_lines.push(format!(
                "- TABLE {} ({}; {})",
                tbl.name,
                cols_desc.join(", "),
                fk_desc.join(", ")
            ));
        }
    }

    let prompt = format!(
        "Dialect: {engine:?}\nPolicy: SCHEMA-ONLY (0 data rows attached). Return ONE safe read-only SELECT SQL query without markdown fences.\nSchema:\n{}\nQuestion: {}",
        if schema_lines.is_empty() {
            "- (no tables)".to_string()
        } else {
            schema_lines.join("\n")
        },
        clean_question
    );

    let audit = PromptAuditSummary {
        provider,
        endpoint_host: endpoint_host.to_string(),
        schema_only: true,
        included_tables,
        total_columns,
        redacted_user_input,
        prompt_preview: prompt.clone(),
    };

    Ok((prompt, audit))
}

/// Mandatory Rust SQL Guard verification gate for EVERY AI-generated SQL statement.
pub fn analyze_generated_sql_with_guard(
    engine: EngineKind,
    sql: &str,
) -> (AiSqlGuardVerdict, Vec<String>) {
    let dialect = match engine {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Postgres => SqlDialect::Postgres,
        EngineKind::Mysql => SqlDialect::Mysql,
    };

    let ro_res = DefaultSqlGuard.analyze(SqlGuardRequest {
        dialect,
        sql,
        mode: SqlExecutionMode::ReadOnly,
        allow_multi_statement: false,
    });

    match ro_res {
        Ok(_) => (AiSqlGuardVerdict::ReadOnlySafe, vec![]),
        Err(SqlGuardError::WriteBlocked { reason, .. }) => {
            // Re-check under Write mode to distinguish normal write vs dangerous/multi-statement SQL
            match DefaultSqlGuard.analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::Write,
                allow_multi_statement: false,
            }) {
                Ok(analysis) => {
                    if analysis.requires_confirmation
                        || analysis.statements.iter().any(|s| s.is_dangerous)
                    {
                        (
                            AiSqlGuardVerdict::DangerousBlocked,
                            vec![
                                "Rust SQL Guard 拦截高危 AI 语句（无 WHERE 的 DELETE/UPDATE 或破坏性操作）"
                                    .to_string(),
                            ],
                        )
                    } else {
                        (
                            AiSqlGuardVerdict::WriteRequiresUnlock,
                            vec![format!(
                                "AI 生成了写操作语句（{reason}）；执行前请人工核对，PROD 环境需临时解锁。"
                            )],
                        )
                    }
                }
                Err(danger_err) => (
                    AiSqlGuardVerdict::DangerousBlocked,
                    vec![format!(
                        "Rust SQL Guard 拦截高危/多语句 AI 输出：{danger_err}"
                    )],
                ),
            }
        }
        Err(other) => (
            AiSqlGuardVerdict::DangerousBlocked,
            vec![format!("Rust SQL Guard 拦截 AI 输出：{other}")],
        ),
    }
}

/// Deterministic offline schema-aware SQL synthesizer (zero network, 100% Schema-Only).
pub fn synthesize_offline_schema_sql(
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    selected_tables: Option<&[String]>,
    question: &str,
) -> (String, String) {
    let q_lower = question.to_ascii_lowercase();
    let filter_set: Option<HashSet<String>> = selected_tables.and_then(|list| {
        if list.is_empty() {
            None
        } else {
            Some(list.iter().map(|s| s.to_ascii_lowercase()).collect())
        }
    });

    let tables: Vec<&TableMeta> = snapshot
        .tables
        .iter()
        .filter(|t| {
            filter_set
                .as_ref()
                .map(|set| set.contains(&t.name.to_ascii_lowercase()))
                .unwrap_or(true)
        })
        .collect();

    let Some(primary_tbl) = tables
        .iter()
        .find(|t| q_lower.contains(&t.name.to_ascii_lowercase()))
        .copied()
        .or_else(|| tables.first().copied())
    else {
        return (
            "SELECT 1 AS status;".to_string(),
            "当前连接无可用表结构，返回基础健康探针查询。".to_string(),
        );
    };

    let q_tbl = quote_ident_for_engine(engine, &primary_tbl.name)
        .unwrap_or_else(|_| format!("\"{}\"", primary_tbl.name));
    let pk_col = primary_tbl
        .columns
        .iter()
        .find(|c| c.is_primary_key)
        .or_else(|| primary_tbl.columns.first())
        .map(|c| c.name.as_str())
        .unwrap_or("id");
    let q_pk = quote_ident_for_engine(engine, pk_col).unwrap_or_else(|_| format!("\"{pk_col}\""));

    // 1. Foreign-key JOIN query if user asks for join / 关联 / 联合
    if (q_lower.contains("join") || question.contains("关联") || question.contains("联合"))
        && !primary_tbl.foreign_keys.is_empty()
    {
        let fk = &primary_tbl.foreign_keys[0];
        let q_to = quote_ident_for_engine(engine, &fk.to_table)
            .unwrap_or_else(|_| format!("\"{}\"", fk.to_table));
        let q_from_col = quote_ident_for_engine(engine, &fk.from_column)
            .unwrap_or_else(|_| format!("\"{}\"", fk.from_column));
        let q_to_col = quote_ident_for_engine(engine, &fk.to_column)
            .unwrap_or_else(|_| format!("\"{}\"", fk.to_column));
        let sql = format!(
            "SELECT a.*, b.*\nFROM {q_tbl} AS a\nINNER JOIN {q_to} AS b ON a.{q_from_col} = b.{q_to_col}\nORDER BY a.{q_pk} DESC\nLIMIT 100;"
        );
        return (
            sql,
            format!(
                "已基于真实外键 {}.{} -> {}.{} 生成 Schema-Only 关联查询。",
                primary_tbl.name, fk.from_column, fk.to_table, fk.to_column
            ),
        );
    }

    // 2. Aggregation / count query
    if q_lower.contains("count")
        || q_lower.contains("sum")
        || question.contains("统计")
        || question.contains("总数")
        || question.contains("行数")
        || question.contains("汇总")
    {
        let group_col = primary_tbl
            .columns
            .iter()
            .find(|c| !c.is_primary_key && c.data_type.to_ascii_uppercase().contains("TEXT"));
        if q_lower.contains("group") || question.contains("分组") || question.contains("按") {
            if let Some(gc) = group_col {
                let q_gc = quote_ident_for_engine(engine, &gc.name)
                    .unwrap_or_else(|_| format!("\"{}\"", gc.name));
                let sql = format!(
                    "SELECT {q_gc}, COUNT(*) AS row_count\nFROM {q_tbl}\nGROUP BY {q_gc}\nORDER BY row_count DESC\nLIMIT 50;"
                );
                return (
                    sql,
                    format!(
                        "已基于表 {} 的字段 {} 生成分组统计查询。",
                        primary_tbl.name, gc.name
                    ),
                );
            }
        }

        let sql = format!(
            "SELECT COUNT(*) AS total_rows, MIN({q_pk}) AS min_pk, MAX({q_pk}) AS max_pk\nFROM {q_tbl};"
        );
        return (
            sql,
            format!("已基于表 {} 生成行数与主键范围统计查询。", primary_tbl.name),
        );
    }

    // 3. EXPLAIN plan query
    if q_lower.contains("explain") || question.contains("执行计划") || question.contains("性能")
    {
        let prefix = match engine {
            EngineKind::Sqlite => "EXPLAIN QUERY PLAN",
            EngineKind::Postgres | EngineKind::Mysql => "EXPLAIN",
        };
        let sql = format!("{prefix}\nSELECT *\nFROM {q_tbl}\nORDER BY {q_pk} ASC\nLIMIT 100;");
        return (
            sql,
            format!("已生成表 {} 的只读执行计划分析语句。", primary_tbl.name),
        );
    }

    // 4. Default schema-aware projection query
    let col_list: Vec<String> = primary_tbl
        .columns
        .iter()
        .take(8)
        .map(|c| {
            quote_ident_for_engine(engine, &c.name).unwrap_or_else(|_| format!("\"{}\"", c.name))
        })
        .collect();
    let cols_sql = if col_list.is_empty() {
        "*".to_string()
    } else {
        col_list.join(", ")
    };
    let dir =
        if q_lower.contains("latest") || question.contains("最新") || question.contains("倒序")
        {
            "DESC"
        } else {
            "ASC"
        };
    let sql = format!("SELECT {cols_sql}\nFROM {q_tbl}\nORDER BY {q_pk} {dir}\nLIMIT 100;");
    (
        sql,
        format!(
            "已根据表 {} 的 Schema-Only 结构（{} 列）生成只读查询。",
            primary_tbl.name,
            primary_tbl.columns.len()
        ),
    )
}

/// Minimal zero-dependency loopback HTTP/1.1 client for local Ollama (`/api/chat`).
pub async fn call_local_ollama_chat(
    endpoint_url: &str,
    model: &str,
    prompt: &str,
) -> Result<String, ApiError> {
    let rest = endpoint_url.trim().strip_prefix("http://").ok_or_else(|| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            "local Ollama transport requires http://127.0.0.1:<port>",
        )
    })?;
    let authority = rest.split('/').next().unwrap_or("127.0.0.1:11434");
    let addr = if authority.contains(':') {
        authority.to_string()
    } else {
        format!("{authority}:11434")
    };

    let payload = serde_json::json!({
        "model": model,
        "stream": false,
        "messages": [
            {
                "role": "system",
                "content": "You are a SQL assistant. Output ONLY one raw SQL query without markdown fences."
            },
            {
                "role": "user",
                "content": prompt
            }
        ]
    });
    let body = serde_json::to_string(&payload)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

    let req_bytes = format!(
        "POST /api/chat HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );

    let mut stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(&addr))
        .await
        .map_err(|_| ApiError::new(ErrorCode::ConnectionFailed, "Ollama connection timed out"))?
        .map_err(|e| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("无法连接本地 Ollama ({addr}): {e}"),
            )
        })?;

    tokio::time::timeout(Duration::from_secs(12), async {
        stream.write_all(req_bytes.as_bytes()).await?;
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await?;
        Ok::<Vec<u8>, std::io::Error>(resp)
    })
    .await
    .map_err(|_| ApiError::new(ErrorCode::ConnectionFailed, "Ollama response timed out"))?
    .map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("Ollama I/O error: {e}"),
        )
    })
    .and_then(|raw| {
        let text = String::from_utf8_lossy(&raw);
        let (_, json_body) = text.split_once("\r\n\r\n").ok_or_else(|| {
            ApiError::new(ErrorCode::Internal, "malformed HTTP response from Ollama")
        })?;
        let parsed: serde_json::Value = serde_json::from_str(json_body.trim())
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("invalid Ollama JSON: {e}")))?;
        let content = parsed
            .pointer("/message/content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                ApiError::new(ErrorCode::Internal, "Ollama returned empty SQL content")
            })?;
        Ok(strip_markdown_fences(content))
    })
}

fn strip_markdown_fences(s: &str) -> String {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest.split_once('\n').map(|(_, body)| body).unwrap_or(rest);
        after_lang.trim_end_matches("```").trim().to_string()
    } else {
        trimmed.to_string()
    }
}
