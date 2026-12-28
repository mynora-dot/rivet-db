//! A transport failure after submitting COMMIT says nothing about durability.
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::security::audit::{AuditSink, AuditStatus};
use serde_json::json;
use sqlx::{Database, TransactionManager};
use std::future::Future;
use std::ops::{Deref, DerefMut};
use std::time::Duration;
use tokio::time::timeout;

pub(super) const PRECHECK: Duration = Duration::from_secs(5);
const COMMIT: Duration = Duration::from_secs(15);

pub(super) fn unknown(phase: &str) -> ApiError {
    let message = if phase == "implicitDdl" {
        "DDL 可能已部分生效，请刷新对象结构并重新生成计划，勿重复执行。"
    } else if phase == "rollback" {
        "无法确认回滚结果，请核对目标数据，勿重复执行。"
    } else {
        "提交结果未知，数据可能已写入。请先按业务唯一键核对，勿重复执行。"
    };
    ApiError::new(ErrorCode::CommitOutcomeUnknown, message).with_details(json!({
        "phase": phase, "outcome":"unknown", "retryable":false
    }))
}

pub(super) fn with_audit(mut err: ApiError, generation: u64, ids: &[String]) -> ApiError {
    let details = err.details.get_or_insert_with(|| json!({}));
    details["generation"] = json!(generation);
    details["auditIds"] = json!(ids);
    err
}

pub(super) fn audit_failure() -> ApiError {
    ApiError::new(
        ErrorCode::AuditWriteFailed,
        "数据库已提交，审计状态更新失败。请核对审计，勿重复执行。",
    )
    .with_details(json!({"phase":"audit", "outcome":"committed", "retryable":false}))
}

pub(super) fn finish(
    sink: &dyn AuditSink,
    id: &str,
    generation: u64,
    after: &[u8],
    cancelled: bool,
) -> Result<(), ApiError> {
    let status = if cancelled {
        AuditStatus::Failed
    } else {
        AuditStatus::Committed
    };
    sink.seal_payload(after)
        .and_then(|payload| sink.update_status(id, status, Some(payload)))
        .and_then(|_| sink.flush())
        .map_err(|err| {
            if cancelled {
                err.into()
            } else {
                with_audit(audit_failure(), generation, &[id.to_owned()])
            }
        })
}

pub(super) fn failed(sink: &dyn AuditSink, id: &str, generation: u64, err: ApiError) -> ApiError {
    if err.code == ErrorCode::CommitOutcomeUnknown {
        return with_audit(err, generation, &[id.to_owned()]);
    }
    let _ = sink.update_status(id, AuditStatus::Failed, None);
    let _ = sink.flush();
    err
}

// Allow only definite server rejections. In particular 08007, 40003, connection
// loss, protocol errors and unrecognised codes are not evidence of rollback.
fn rejected(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db| db.code())
        .is_some_and(|code| {
            code.starts_with("23") || matches!(code.as_ref(), "40001" | "40P01" | "25P02" | "25006")
        })
}

pub(super) async fn commit<T>(
    op: impl Future<Output = Result<T, sqlx::Error>>,
) -> Result<(), ApiError> {
    match timeout(COMMIT, op).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(err)) if rejected(&err) => Err(ApiError::new(
            ErrorCode::InvalidSql,
            "数据库明确拒绝提交，请检查约束或事务冲突。",
        )
        .with_details(json!({"phase":"commit", "outcome":"rejected"}))),
        _ => Err(unknown("commit")),
    }
}

pub(super) async fn implicit_ddl(
    conn: &mut sqlx::pool::PoolConnection<sqlx::MySql>,
    sql: &str,
    applied: usize,
) -> Result<sqlx::mysql::MySqlQueryResult, ApiError> {
    match timeout(COMMIT, sqlx::Executor::execute(&mut **conn, sql)).await {
        Ok(Ok(done)) => Ok(done),
        Ok(Err(err))
            if applied == 0
                && err
                    .as_database_error()
                    .and_then(|e| e.code())
                    .is_some_and(|code| code.starts_with("42") || code.starts_with("23")) =>
        {
            Err(ApiError::new(
                ErrorCode::InvalidSql,
                "MySQL 拒绝执行 DDL，请检查对象、约束与权限。",
            ))
        }
        _ => {
            conn.close_on_drop();
            let mut err = unknown("implicitDdl");
            err.details.as_mut().unwrap()["confirmedStatements"] = json!(applied);
            Err(err)
        }
    }
}

// Keep the pool handle until the final reply. Dropping an ordinary owned sqlx
// Transaction would queue ROLLBACK and recycle a socket with an unread reply.
pub(super) struct RemoteTx<DB: Database> {
    conn: sqlx::pool::PoolConnection<DB>,
    finished: bool,
}
impl<DB: Database> RemoteTx<DB> {
    pub(super) async fn begin(pool: &sqlx::Pool<DB>) -> Result<Self, sqlx::Error> {
        let mut tx = Self {
            conn: pool.acquire().await?,
            finished: false,
        };
        DB::TransactionManager::begin(&mut tx.conn, None).await?;
        Ok(tx)
    }
    pub(super) async fn commit(mut self) -> Result<(), ApiError> {
        commit(DB::TransactionManager::commit(&mut self.conn)).await?;
        self.finished = true;
        Ok(())
    }
    pub(super) async fn rollback(mut self) -> Result<(), sqlx::Error> {
        timeout(COMMIT, DB::TransactionManager::rollback(&mut self.conn))
            .await
            .map_err(|_| sqlx::Error::Io(std::io::ErrorKind::TimedOut.into()))??;
        self.finished = true;
        Ok(())
    }
}
impl<DB: Database> Drop for RemoteTx<DB> {
    fn drop(&mut self) {
        if !self.finished {
            self.conn.close_on_drop();
        }
    }
}
impl<DB: Database> Deref for RemoteTx<DB> {
    type Target = DB::Connection;
    fn deref(&self) -> &Self::Target {
        &self.conn
    }
}
impl<DB: Database> DerefMut for RemoteTx<DB> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.conn
    }
}
