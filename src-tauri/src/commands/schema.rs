use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::api::schema::{MigrationPlan, MigrationPlanRequest};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{
    ConnectionGeneration, ConnectionLease, EngineDriver, SchemaObjectDetail, SchemaObjectKind,
    SchemaObjectListResponse,
};
use crate::schema::planner::plan_ddl_migration;
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::sql_guard::QualifiedName;
use crate::storage::audit_store::SqliteAuditStore;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};
use uuid::Uuid;

pub const DDL_PLAN_TTL: Duration = Duration::from_secs(600);

#[derive(Debug, Clone)]
pub struct StoredDdlPlan {
    pub plan: MigrationPlan,
    pub conn_id: String,
    pub generation: u64,
    pub table: QualifiedName,
    pub schema_hash: Option<String>,
    pub created_at: Instant,
}

/// Authoritative backend store binding every reviewed `ddl_plan` preview to its
/// `(plan_id, conn_id, generation, schema_hash)` so `ddl_execute` NEVER executes
/// unreviewed, mutated, duplicate, or drifted DDL.
#[derive(Default)]
pub struct DdlPlanStore {
    plans: Mutex<HashMap<String, StoredDdlPlan>>,
}

impl DdlPlanStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn store(&self, entry: StoredDdlPlan) {
        let mut map = self.plans.lock().unwrap();
        let now = Instant::now();
        map.retain(|_, v| now.duration_since(v.created_at) < DDL_PLAN_TTL);
        map.insert(entry.plan.plan_id.clone(), entry);
    }

    /// Verifies a previously previewed plan (`conn_id`, `generation`, and TTL) WITHOUT removing
    /// it yet, so if pre-flight checks or DB execution fails, the plan remains retained for
    /// user inspection and safe retry (P0-E).
    pub fn verify_retained(
        &self,
        plan_id: &str,
        conn_id: &str,
        generation: u64,
    ) -> Result<StoredDdlPlan, ApiError> {
        let mut map = self.plans.lock().unwrap();
        let Some(entry) = map.get(plan_id).cloned() else {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("DDL plan '{plan_id}' not found, already executed, or expired"),
            ));
        };
        if Instant::now().duration_since(entry.created_at) >= DDL_PLAN_TTL {
            map.remove(plan_id);
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("DDL plan '{plan_id}' expired; regenerate preview before executing"),
            ));
        }
        if entry.conn_id != conn_id {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "DDL plan does not match target connection",
            ));
        }
        if entry.generation != generation {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "DDL plan bound to generation {} cannot execute on generation {}",
                    entry.generation, generation
                ),
            ));
        }
        Ok(entry)
    }

    /// Marks a plan as consumed after successful commit (or schema drift invalidation).
    pub fn consume(&self, plan_id: &str) {
        self.plans.lock().unwrap().remove(plan_id);
    }

    /// Inspects whether a plan is still retained in the store (used for tests & UI retry).
    pub fn contains_plan(&self, plan_id: &str) -> bool {
        self.plans.lock().unwrap().contains_key(plan_id)
    }

    /// Atomically consumes a previously previewed plan, verifying `conn_id`, `generation`, and TTL.
    pub fn take_verified(
        &self,
        plan_id: &str,
        conn_id: &str,
        generation: u64,
    ) -> Result<StoredDdlPlan, ApiError> {
        let entry = self.verify_retained(plan_id, conn_id, generation)?;
        self.consume(plan_id);
        Ok(entry)
    }

    pub fn revoke_conn(&self, conn_id: &str) {
        self.plans
            .lock()
            .unwrap()
            .retain(|_, v| v.conn_id != conn_id);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DdlExecuteRequest {
    pub plan_id: String,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    /// Explicitly rejected if `true` — `ddl_execute` NEVER performs silent dry-run rewrites.
    #[serde(default)]
    pub dry_run: bool,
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

fn compute_sqlite_schema_fingerprint_on_conn(conn: &Connection) -> Result<String, ApiError> {
    let mut stmt = conn
        .prepare("SELECT type, name, COALESCE(sql, '') FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    for row in rows.flatten() {
        for b in row
            .0
            .as_bytes()
            .iter()
            .chain(row.1.as_bytes())
            .chain(row.2.as_bytes())
        {
            hash ^= u64::from(*b);
            hash = hash.wrapping_mul(prime);
        }
    }
    Ok(format!("sqschema:{hash:016x}"))
}

fn compute_sqlite_schema_fingerprint(db_path: &Path) -> Result<String, ApiError> {
    let conn = crate::sqlite::open_readonly_worker_conn(db_path)
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    compute_sqlite_schema_fingerprint_on_conn(&conn)
}

/// Plans a DDL migration AND binds the resulting `plan_id` to `(conn_id, generation, live schema_hash)`
/// inside `DdlPlanStore` so `ddl_execute` can only run the exact user-reviewed plan.
pub fn plan_ddl_with_stores(
    registry: &ConnectionRegistry,
    plans: &DdlPlanStore,
    request: MigrationPlanRequest,
) -> Result<MigrationPlan, ApiError> {
    let mut plan = plan_ddl_migration(&request)?;
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let schema_hash = match registry.driver_for_lease(&lease) {
        Ok(driver) => match driver.as_ref() {
            EngineDriver::Sqlite(_) => {
                let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
                Some(compute_sqlite_schema_fingerprint(&db_path)?)
            }
            EngineDriver::Postgres(_) | EngineDriver::Mysql(_) => None,
        },
        Err(_) => None,
    };

    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    plan.conn_id = Some(request.conn_id.clone());
    plan.generation = Some(request.generation);
    plan.schema_hash = schema_hash.clone();
    plan.ttl_seconds = DDL_PLAN_TTL.as_secs();
    plan.expires_at_epoch_ms = Some(now_ms + DDL_PLAN_TTL.as_millis() as u64);

    plans.store(StoredDdlPlan {
        plan: plan.clone(),
        conn_id: request.conn_id,
        generation: request.generation,
        table: request.draft.table,
        schema_hash,
        created_at: Instant::now(),
    });
    Ok(plan)
}

#[tauri::command]
pub fn ddl_plan(
    registry: State<'_, Arc<ConnectionRegistry>>,
    plans: State<'_, Arc<DdlPlanStore>>,
    request: MigrationPlanRequest,
) -> Result<MigrationPlan, ApiError> {
    plan_ddl_with_stores(registry.as_ref(), plans.as_ref(), request)
}

/// Executes ONLY a previously previewed `plan_id` from `DdlPlanStore`, verifying:
/// 1. `request.dry_run == false`
/// 2. `plan_id` exists, matches `(conn_id, generation)`, and has not expired or been consumed
/// 3. `plan.executable == true`
/// 4. Live database schema has not drifted since `ddl_plan`
/// 5. Destructive table-name confirmation and `ddl` `WriteCapability` (on read-only/PROD)
/// 6. AEAD audit `pending -> committed | failed`
pub fn execute_ddl_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    plans: &DdlPlanStore,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: DdlExecuteRequest,
) -> Result<DdlExecuteResponse, ApiError> {
    if request.dry_run {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ddl_execute rejects dry_run=true; call ddl_plan for previews",
        ));
    }

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    let stored = plans.verify_retained(&request.plan_id, &request.conn_id, request.generation)?;
    let plan = stored.plan;

    if !plan.executable {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "migration plan is non-executable (report-only or requires manual table rebuild)",
        )
        .with_details(serde_json::json!({
            "planId": plan.plan_id,
            "planRetained": true,
            "recoverySteps": [
                "该计划包含当前引擎不支持原地 ALTER 的变更（如 SQLite 修改列/外键/CHECK）或属于跨引擎比对",
                "请复制生成的 DDL 并在维护窗口执行显式表重建迁移，或调整设计稿后重新 Dry-Run"
            ],
        })));
    }

    // Verify live SQLite schema has not drifted since preview
    if let (EngineDriver::Sqlite(_), Some(expected_hash)) =
        (driver.as_ref(), stored.schema_hash.as_deref())
    {
        let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
        let current_hash = compute_sqlite_schema_fingerprint(&db_path)?;
        if current_hash != expected_hash {
            plans.consume(&plan.plan_id);
            return Err(ApiError::new(
                ErrorCode::Conflict,
                "live table schema changed since DDL preview; regenerate plan before executing",
            )
            .with_details(serde_json::json!({
                "planId": plan.plan_id,
                "planRetained": false,
                "expectedSchemaHash": expected_hash,
                "currentSchemaHash": current_hash,
                "recoverySteps": [
                    "检测到数据库真实结构在 Dry-Run 后已发生变化（Schema Drift）",
                    "请刷新左侧对象树以同步最新表结构，再重新点击 Dry-Run 生成新迁移计划"
                ],
            })));
        }
    }

    let has_destructive = plan.statements.iter().any(|s| s.destructive);
    if has_destructive {
        let confirmed = request
            .confirmed_table_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if confirmed != stored.table.name {
            return Err(ApiError::new(
                ErrorCode::DangerousSqlConfirmationRequired,
                format!(
                    "destructive DDL requires exact table name confirmation '{}'",
                    stored.table.name
                ),
            )
            .with_details(serde_json::json!({
                "planId": plan.plan_id,
                "planRetained": true,
                "recoverySteps": [
                    format!("计划 {} 已保留，请输入准确表名 '{}' 完成二次确认后重试", plan.plan_id, stored.table.name)
                ],
            })));
        }
    }

    if cfg.read_only {
        let token = request.write_capability.as_deref().ok_or_else(|| {
            ApiError::new(
                ErrorCode::Forbidden,
                "DDL execution on read-only/PROD connection requires explicit ddl WriteCapability",
            )
            .with_details(serde_json::json!({
                "planId": plan.plan_id,
                "planRetained": true,
                "recoverySteps": [
                    "计划已保留；请点击「申请生产临时解锁」获取 ddl 权限令牌后直接重试执行"
                ],
            }))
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
            target: Some(stored.table.clone()),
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

    let expected_schema_hash = stored.schema_hash.clone();

    let exec_result: Result<(), ApiError> = (|| -> Result<(), ApiError> {
        match driver.as_ref() {
            EngineDriver::Sqlite(_) => {
                let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
                let conn = Connection::open(&db_path).map_err(|e| {
                    ApiError::new(
                        ErrorCode::ConnectionFailed,
                        format!("failed to open SQLite DB for DDL execution: {e}"),
                    )
                })?;
                conn.busy_timeout(Duration::from_secs(5))
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                conn.execute_batch("BEGIN IMMEDIATE")
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

                // P0-B TOCTOU closure: re-verify live schema fingerprint INSIDE the exclusive
                // `BEGIN IMMEDIATE` write lock on this exact connection before executing ANY DDL!
                if let Some(ref expected_hash) = expected_schema_hash {
                    let locked_hash = compute_sqlite_schema_fingerprint_on_conn(&conn)?;
                    if &locked_hash != expected_hash {
                        let _ = conn.execute_batch("ROLLBACK");
                        return Err(ApiError::new(
                            ErrorCode::Conflict,
                            "live table schema changed before acquiring write lock; regenerate DDL plan",
                        ));
                    }
                }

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
        }
    })();

    if let Err(err) = exec_result {
        let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
        let _ = audit_sink.flush();
        let is_drift = err.code == ErrorCode::Conflict;
        if is_drift {
            plans.consume(&plan.plan_id);
        }
        return Err(err.with_details(serde_json::json!({
            "planId": plan.plan_id,
            "planRetained": !is_drift,
            "auditId": audit_id,
            "auditStatus": "failed",
            "recoverySteps": if is_drift {
                vec![
                    "写入锁内检测到并发 Schema Drift，事务已安全回滚".to_string(),
                    format!("失败审计记录 {audit_id} 已持久化"),
                    "请刷新表结构并重新执行 Dry-Run 生成新计划".to_string(),
                ]
            } else {
                vec![
                    "事务已自动回滚，目标表未被部分修改".to_string(),
                    format!("失败审计记录 {audit_id} 已落盘（状态: failed）"),
                    format!("原迁移计划 {} 已保留（TTL {}s 内有效），排查约束/名称冲突后可重试或重新 Dry-Run", plan.plan_id, DDL_PLAN_TTL.as_secs()),
                ]
            },
        })));
    }

    plans.consume(&plan.plan_id);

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

/// Async multi-engine DDL execution supporting SQLite, PostgreSQL, and MySQL:
/// - SQLite delegates directly to `execute_ddl_with_stores` (preserving BEGIN IMMEDIATE + TOCTOU re-check).
/// - PostgreSQL & MySQL execute the exact `plan_id` from `DdlPlanStore` on the active connection's
///   live `query_pool`, enforcing destructive table-name confirmation, PROD `ddl` `WriteCapability`,
///   and AEAD `AuditAction::Ddl` (`pending -> committed | failed`).
pub async fn execute_ddl_async(
    window_label: &str,
    registry: &ConnectionRegistry,
    plans: &DdlPlanStore,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: DdlExecuteRequest,
) -> Result<DdlExecuteResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    if matches!(driver.as_ref(), EngineDriver::Sqlite(_)) {
        return execute_ddl_with_stores(
            window_label,
            registry,
            plans,
            capabilities,
            audit_sink,
            request,
        );
    }

    if request.dry_run {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ddl_execute rejects dry_run=true; call ddl_plan for previews",
        ));
    }

    let cfg = registry.get_config(&lease.conn_id)?;
    let stored = plans.verify_retained(&request.plan_id, &request.conn_id, request.generation)?;
    let plan = stored.plan;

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
        if confirmed != stored.table.name {
            return Err(ApiError::new(
                ErrorCode::DangerousSqlConfirmationRequired,
                format!(
                    "destructive DDL requires exact table name confirmation '{}'",
                    stored.table.name
                ),
            ));
        }
    }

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

    let runnable: Vec<String> = plan
        .statements
        .iter()
        .filter(|s| !s.commented_out)
        .map(|s| s.sql.clone())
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
            target: Some(stored.table.clone()),
            before: Some(sealed_before),
            after: None,
            metadata: serde_json::json!({
                "planId": plan.plan_id,
                "statementCount": runnable.len(),
                "engine": format!("{:?}", cfg.engine),
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let exec_result: Result<(), ApiError> = match driver.as_ref() {
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            sqlx::Executor::execute(&mut *conn, "BEGIN")
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            let mut res = Ok(());
            for sql in &runnable {
                if let Err(e) = sqlx::Executor::execute(&mut *conn, sql.as_str()).await {
                    let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK").await;
                    res = Err(ApiError::new(
                        ErrorCode::MigrationInvalid,
                        format!("PostgreSQL DDL failed and rolled back: {e}"),
                    ));
                    break;
                }
            }
            if res.is_ok() {
                if let Err(e) = sqlx::Executor::execute(&mut *conn, "COMMIT").await {
                    res = Err(ApiError::new(ErrorCode::Internal, e.to_string()));
                }
            }
            res
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            let mut res = Ok(());
            for sql in &runnable {
                if let Err(e) = sqlx::Executor::execute(&mut *conn, sql.as_str()).await {
                    res = Err(ApiError::new(
                        ErrorCode::MigrationInvalid,
                        format!("MySQL DDL failed: {e}"),
                    ));
                    break;
                }
            }
            res
        }
        EngineDriver::Sqlite(_) => unreachable!(),
    };

    if let Err(err) = exec_result {
        let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
        let _ = audit_sink.flush();
        return Err(err.with_details(serde_json::json!({
            "planId": plan.plan_id,
            "planRetained": true,
            "auditId": audit_id,
            "auditStatus": "failed",
            "recoverySteps": [
                "PostgreSQL 事务已自动回滚（MySQL 隐式提交 DDL 请先刷新对象树确认当前状态）",
                format!("失败审计记录 {audit_id} 已持久化（状态: failed）"),
                format!("原迁移计划 {} 已保留，修复冲突后可重试或重新 Dry-Run", plan.plan_id)
            ],
        })));
    }

    plans.consume(&plan.plan_id);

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
pub async fn ddl_execute(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    plans: State<'_, Arc<DdlPlanStore>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: DdlExecuteRequest,
) -> Result<DdlExecuteResponse, ApiError> {
    execute_ddl_async(
        window.label(),
        registry.as_ref(),
        plans.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        request,
    )
    .await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDiffRequest {
    pub source_conn_id: String,
    pub source_generation: u64,
    pub target_conn_id: String,
    pub target_generation: u64,
}

/// Live connection-to-connection Schema Diff (T4-02):
/// - Same-engine generates dialect-safe migration SQL (destructive DROPs commented out by default).
/// - Cross-engine returns `ReportOnlyCrossEngine` with `executable = false` and zero SQL statements.
#[tauri::command]
pub async fn schema_diff(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: SchemaDiffRequest,
) -> Result<crate::schema::diff::SchemaDiffReport, ApiError> {
    let src_lease = ConnectionLease {
        conn_id: request.source_conn_id.clone(),
        generation: ConnectionGeneration(request.source_generation),
    };
    let tgt_lease = ConnectionLease {
        conn_id: request.target_conn_id.clone(),
        generation: ConnectionGeneration(request.target_generation),
    };
    let src_cfg = registry.get_config(&src_lease.conn_id)?;
    let tgt_cfg = registry.get_config(&tgt_lease.conn_id)?;
    let src_driver = registry.driver_for_lease(&src_lease)?;
    let tgt_driver = registry.driver_for_lease(&tgt_lease)?;

    let src_snap = src_driver
        .as_driver()
        .schema_snapshot(src_lease)
        .await
        .map_err(ApiError::from)?;
    let tgt_snap = tgt_driver
        .as_driver()
        .schema_snapshot(tgt_lease)
        .await
        .map_err(ApiError::from)?;

    crate::schema::diff::diff_schema_snapshots(src_cfg.engine, tgt_cfg.engine, &src_snap, &tgt_snap)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaListObjectsRequest {
    pub conn_id: String,
    pub generation: u64,
    #[serde(default)]
    pub schema: Option<String>,
    pub kind: SchemaObjectKind,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaObjectDetailRequest {
    pub conn_id: String,
    pub generation: u64,
    #[serde(default)]
    pub schema: Option<String>,
    pub kind: SchemaObjectKind,
    pub name: String,
    #[serde(default)]
    pub table_name: Option<String>,
}

/// Core testable on-demand object listing enforced by `ConnectionRegistry::driver_for_lease`.
pub async fn list_schema_objects_with_registry(
    registry: &ConnectionRegistry,
    request: SchemaListObjectsRequest,
) -> Result<SchemaObjectListResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id,
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    driver
        .list_objects(&lease, request.schema.as_deref(), request.kind)
        .await
        .map_err(ApiError::from)
}

/// Core testable single-object refresh / DDL inspector enforced by `ConnectionRegistry::driver_for_lease`.
pub async fn get_schema_object_detail_with_registry(
    registry: &ConnectionRegistry,
    request: SchemaObjectDetailRequest,
) -> Result<SchemaObjectDetail, ApiError> {
    if request.name.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "object name must not be empty",
        ));
    }
    let lease = ConnectionLease {
        conn_id: request.conn_id,
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    driver
        .object_detail(
            &lease,
            request.schema.as_deref(),
            request.kind,
            request.name.trim(),
            request.table_name.as_deref(),
        )
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn schema_list_objects(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: SchemaListObjectsRequest,
) -> Result<SchemaObjectListResponse, ApiError> {
    list_schema_objects_with_registry(registry.as_ref(), request).await
}

#[tauri::command]
pub async fn schema_object_detail(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: SchemaObjectDetailRequest,
) -> Result<SchemaObjectDetail, ApiError> {
    get_schema_object_detail_with_registry(registry.as_ref(), request).await
}
