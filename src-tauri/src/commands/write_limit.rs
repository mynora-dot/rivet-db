//! A decision belongs to a live transaction. Never replay DML to confirm a count.
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::settings::{default_sql_write_confirm_rows, AppSettingsStore};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, Manager, State, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;

const WAIT: Duration = Duration::from_secs(30);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritePrompt {
    id: String,
    rows: String,
    limit: u64,
    manual: bool,
    timeout_secs: u64,
}

struct Pending {
    window: String,
    rows: u64,
    decision: oneshot::Sender<bool>,
}

#[derive(Default)]
pub struct WriteApprovals(Mutex<HashMap<String, Pending>>);

impl WriteApprovals {
    fn resolve(&self, window: &str, id: &str, rows: Option<&str>) -> Result<(), ApiError> {
        let expired = || ApiError::new(ErrorCode::InvalidRequest, "确认已失效，请核对事务状态");
        let mut pending = self.0.lock().unwrap();
        let item = pending
            .get(id)
            .filter(|item| item.window == window)
            .ok_or_else(expired)?;
        if rows.is_some_and(|r| r != item.rows.to_string()) {
            return Err(ApiError::new(ErrorCode::InvalidRequest, "影响行数不匹配"));
        }
        pending
            .remove(id)
            .ok_or_else(expired)?
            .decision
            .send(rows.is_some())
            .map_err(|_| expired())
    }

    pub fn cancel_window(&self, window: &str) {
        self.0.lock().unwrap().retain(|_, p| p.window != window);
    }
}

#[tauri::command]
pub fn sql_write_decide(
    window: WebviewWindow,
    approvals: State<'_, WriteApprovals>,
    id: String,
    rows: Option<String>,
) -> Result<(), ApiError> {
    approvals.resolve(window.label(), &id, rows.as_deref())
}

struct Registration<'a> {
    store: &'a WriteApprovals,
    id: String,
}
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.store.0.lock().unwrap().remove(&self.id);
    }
}

pub(super) struct WriteLimit<'a> {
    limit: u64,
    desktop: Option<(&'a WriteApprovals, &'a str, Channel<WritePrompt>)>,
}

impl Default for WriteLimit<'_> {
    fn default() -> Self {
        Self {
            limit: default_sql_write_confirm_rows(),
            desktop: None,
        }
    }
}

impl<'a> WriteLimit<'a> {
    pub(super) fn desktop(window: &'a WebviewWindow, prompt: Channel<WritePrompt>) -> Self {
        Self {
            limit: window
                .state::<Arc<AppSettingsStore>>()
                .get()
                .sql_write_confirm_rows,
            desktop: Some((
                window.state::<WriteApprovals>().inner(),
                window.label(),
                prompt,
            )),
        }
    }
    pub(super) fn exceeded(&self, rows: u64) -> bool {
        rows > self.limit
    }

    pub(super) async fn confirm(&self, rows: u64, manual: bool) -> Result<(), ApiError> {
        if !self.exceeded(rows) {
            return Ok(());
        }
        let blocked = || {
            let status = if manual {
                "未提交，请核对或回滚当前事务"
            } else {
                "事务已回滚"
            };
            ApiError::new(ErrorCode::SqlWriteBlocked,format!("影响 {rows} 行，超过 {} 行且未确认，{status}。",self.limit))
                .with_details(serde_json::json!({"rowsAffected": rows,"limit":self.limit,"rolledBack":!manual,"active":manual,"phase":"rowLimit"}))
        };
        let Some((store, window, channel)) = &self.desktop else {
            return Err(blocked());
        };
        let id = Uuid::new_v4().to_string();
        let (decision, reply) = oneshot::channel();
        store.0.lock().unwrap().insert(
            id.clone(),
            Pending {
                window: window.to_string(),
                rows,
                decision,
            },
        );
        let _registration = Registration {
            store,
            id: id.clone(),
        };
        channel
            .send(WritePrompt {
                id,
                rows: rows.to_string(),
                limit: self.limit,
                manual,
                timeout_secs: WAIT.as_secs(),
            })
            .map_err(|_| blocked())?;
        match tokio::time::timeout(WAIT, reply).await {
            Ok(Ok(true)) => Ok(()),
            _ => Err(blocked()),
        }
    }
}

// A row-count veto is meaningful only for rollback-capable tables. Check on the
// actual write connection so DATABASE() and permissions match the statement.
pub(super) async fn check_mysql_table(
    conn: &mut sqlx::MySqlConnection,
    kind: crate::security::sql_guard::StatementKind,
    table: Option<&crate::security::sql_guard::QualifiedName>,
) -> Result<(), ApiError> {
    use crate::security::sql_guard::StatementKind::{Delete, Insert, Update};
    if !matches!(kind, Insert | Update | Delete) {
        return Ok(());
    }
    let blocked = || {
        ApiError::new(
            ErrorCode::SqlWriteBlocked,
            "无法确认目标为 InnoDB 事务表，已在写入前停止。请检查表名、存储引擎和访问权限。",
        )
    };
    let table = table.ok_or_else(blocked)?;
    let engine = sqlx::query_scalar::<_, Option<String>>(
        "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?",
    ).bind(table.schema.as_deref()).bind(&table.name)
      .fetch_optional(conn).await.map_err(|_|blocked())?.flatten();
    if engine.is_some_and(|e| e.eq_ignore_ascii_case("InnoDB")) {
        Ok(())
    } else {
        Err(blocked())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::query::{execute_with_limit, SqlExecuteWriteRequest, SqlWriteMode};
    use crate::drivers::{
        lease::ConnectionRegistry, sqlite::SqliteDriver, DriverConnectionConfig, EngineDriver,
        EngineKind,
    };
    use crate::security::{
        audit::{AuditStatus, InMemoryAuditSink},
        capability::InMemoryCapabilityStore,
    };
    use tauri::ipc::InvokeResponseBody;

    #[tokio::test]
    async fn counts_and_confirms_the_open_transaction_without_replaying() {
        exercise(false).await;
    }

    #[tokio::test]
    #[ignore = "waits for the full desktop row confirmation timeout"]
    async fn late_confirmation_cannot_commit() {
        exercise(true).await;
    }

    async fn exercise(expire: bool) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rows.db");
        let observer = rusqlite::Connection::open(&path).unwrap();
        observer.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY, hits INTEGER); INSERT INTO t VALUES(1,0),(2,0),(3,0);").unwrap();
        let sum = || {
            observer
                .query_row("SELECT sum(hits) FROM t", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        let registry = ConnectionRegistry::new();
        let driver = SqliteDriver::new();
        driver.register_local_path("dev", path.clone());
        let lease = registry
            .register(
                DriverConnectionConfig {
                    engine: EngineKind::Sqlite,
                    conn_id: "dev".into(),
                    database: path.to_string_lossy().into_owned(),
                    read_only: false,
                    ..Default::default()
                },
                Arc::new(EngineDriver::Sqlite(driver)),
            )
            .unwrap();
        let caps = InMemoryCapabilityStore::new();
        let audit = InMemoryAuditSink::new();
        let store = WriteApprovals::default();
        for (idx, mode) in [
            SqlWriteMode::Single,
            SqlWriteMode::Script,
            SqlWriteMode::Script,
        ]
        .into_iter()
        .enumerate()
        {
            let sql = if mode == SqlWriteMode::Single {
                "UPDATE t SET hits=hits+1 WHERE id>0"
            } else {
                "UPDATE t SET hits=hits+1 WHERE id<3; UPDATE t SET hits=hits+1 WHERE id=3"
            };
            let (send, mut recv) = tokio::sync::mpsc::unbounded_channel();
            let channel = Channel::new(move |body| {
                let InvokeResponseBody::Json(text) = body else {
                    panic!("missing confirmation")
                };
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                send.send(value).unwrap();
                Ok(())
            });
            let limit = WriteLimit {
                limit: 2,
                desktop: Some((&store, "main", channel)),
            };
            let write = execute_with_limit(
                "main",
                &registry,
                &caps,
                &audit,
                SqlExecuteWriteRequest {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    owner_id: "tab".into(),
                    sql: sql.into(),
                    write_capability: None,
                    confirmed_target_name: None,
                },
                mode,
                limit,
            );
            let decision = async {
                let prompt = recv.recv().await.unwrap();
                assert_eq!(prompt["rows"], "3");
                assert_eq!(sum(), 0);
                let id = prompt["id"].as_str().unwrap();
                assert!(store.resolve("wrong", id, Some("3")).is_err());
                assert!(store.resolve("main", id, Some("2")).is_err());
                if expire {
                    tokio::time::sleep(WAIT + Duration::from_millis(200)).await;
                } else if idx == 0 {
                    store.cancel_window("main");
                } else {
                    store
                        .resolve("main", id, (idx == 2).then_some("3"))
                        .unwrap();
                }
                assert!(store.resolve("main", id, Some("3")).is_err());
            };
            let (result, ()) = tokio::join!(write, decision);
            if idx == 2 {
                assert_eq!(result.unwrap().rows_affected, 3);
                assert_eq!(sum(), 3);
                assert_eq!(audit.records()[idx].status, AuditStatus::Committed);
            } else {
                assert_eq!(result.unwrap_err().code, ErrorCode::SqlWriteBlocked);
                assert_eq!(sum(), 0);
                assert_eq!(audit.records()[idx].status, AuditStatus::Failed);
            }
            assert!(store.0.lock().unwrap().is_empty());
            if expire {
                break;
            }
        }
    }
}
