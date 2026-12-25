use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::api::schema::{MigrationPlan, MigrationPlanRequest};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease, EngineDriver};
use crate::schema::planner::plan_ddl_migration;
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::storage::audit_store::SqliteAuditStore;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DdlExecuteRequest {
    pub plan_request: MigrationPlanRequest,
    pub owner_id: String,
    #[serde(default)]
    pub write_capability: Option<String>,
    #[serde(default)]
    pub confirmed_table_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DdlExecuteResponse {
    pub audit_id: String,
    pub plan_id: String,
    pub executed_statements: usize,
}

#[tauri::command]
pub fn ddl_plan(request: MigrationPlanRequest) -> Result<MigrationPlan, ApiError> {
    plan_ddl_migration(&request)
}

/// Executes a validated DDL migration plan inside a transaction with AEAD audit logging,
/// enforcing `plan.executable == true`, destructive table-name confirmation, and `ddl` WriteCapability.
pub fn execute_ddl_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: DdlExecuteRequest,
) -> Result<DdlExecuteResponse, ApiError> {
    let mut plan_req = request.plan_request.clone();
    plan_req.dry_run = false;
    let plan = plan_ddl_migration(&plan_req)?;

    if !plan.executable {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "migration plan is non-executable (report-only or requires manual table rebuild)",
        ));
    }

    let has_destructive = plan.statements.iter().any(|s| s.destructive);
    if has_destructive {
        let confirmed = request
            .confirmed_table_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if confirmed != plan_req.draft.table.name {
            return Err(ApiError::new(
                ErrorCode::DangerousSqlConfirmationRequired,
                format!(
                    "destructive DDL requires exact table name confirmation '{}'",
                    plan_req.draft.table.name
                ),
            ));
        }
    }

    let lease = ConnectionLease {
        conn_id: plan_req.conn_id.clone(),
        generation: ConnectionGeneration(plan_req.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    if cfg.read_only {
        let token = request.write_capability.as_deref().ok_or_else(|| {
            ApiError::new(
                ErrorCode::Forbidden,
                "DDL execution on read-only/PROD connection requires explicit ddl WriteCapability",
            )
        })?;
        capabilities
            .verify_token(
                token,
                &lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    ddl: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    let runnable: Vec<&str> = plan
        .statements
        .iter()
        .filter(|s| !s.commented_out)
        .map(|s| s.sql.as_str())
        .collect();
    if runnable.is_empty() {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "migration plan contains zero runnable statements",
        ));
    }

    let audit_id = Uuid::new_v4().to_string();
    let payload_bytes = serde_json::to_vec(&runnable)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let sealed_before = audit_sink
        .seal_payload(&payload_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::Ddl,
            request_hash: hash_audit_field(&runnable.join("\n")),
            target: Some(plan_req.draft.table.clone()),
            before: Some(sealed_before),
            after: None,
            metadata: serde_json::json!({
                "planId": plan.plan_id,
                "statementCount": runnable.len(),
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let exec_result: Result<(), ApiError> = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let conn = Connection::open(&db_path).map_err(|e| {
                ApiError::new(
                    ErrorCode::ConnectionFailed,
                    format!("failed to open SQLite DB for DDL execution: {e}"),
                )
            })?;
            conn.execute_batch("BEGIN IMMEDIATE")
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            for sql in &runnable {
                if let Err(e) = conn.execute_batch(sql) {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(ApiError::new(
                        ErrorCode::MigrationInvalid,
                        format!("DDL execution failed and rolled back: {e}"),
                    ));
                }
            }
            conn.execute_batch("COMMIT")
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            Ok(())
        }
        EngineDriver::Postgres(_) | EngineDriver::Mysql(_) => Err(ApiError::new(
            ErrorCode::UnsupportedCapability,
            "direct DDL execution over remote PG/MySQL pools requires an explicit live session",
        )),
    };

    if let Err(err) = exec_result {
        let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
        return Err(err);
    }

    let after_bytes = serde_json::to_vec(&serde_json::json!({
        "executedStatements": runnable.len(),
        "planId": plan.plan_id,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let sealed_after = audit_sink
        .seal_payload(&after_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .update_status(&audit_id, AuditStatus::Committed, Some(sealed_after))
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    Ok(DdlExecuteResponse {
        audit_id,
        plan_id: plan.plan_id,
        executed_statements: runnable.len(),
    })
}

#[tauri::command]
pub fn ddl_execute(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: DdlExecuteRequest,
) -> Result<DdlExecuteResponse, ApiError> {
    execute_ddl_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        request,
    )
}
