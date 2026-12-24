use crate::api::protocol_v1::ValueEnvelopeV2;
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::drivers::value::{bind_decimal, parse_int64_text};
use crate::drivers::{
    ConnectionGeneration, ConnectionLease, DriverCapabilities, DriverConnectionConfig,
    DriverFuture, EngineKind, PingInfo, RivetDriver, SchemaSnapshot,
};
use bigdecimal::BigDecimal;
use chrono::{DateTime, FixedOffset};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct PgPoolPair {
    query_pool: PgPool,
    control_pool: PgPool,
}

/// PostgreSQL driver backed privately by `sqlx::PgPool` + Tokio + `rustls`.
/// Upper layers interact strictly through object-safe `RivetDriver` and Rivet DTOs.
#[derive(Default)]
pub struct PostgresDriver {
    pools: Mutex<HashMap<String, PgPoolPair>>,
}

impl PostgresDriver {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a cloned `query_pool` handle for internal driver-level integration tests.
    pub fn query_pool(&self, conn_id: &str) -> Option<PgPool> {
        self.pools
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|p| p.query_pool.clone())
    }

    /// Verifies `control_pool` separation exists for dedicated `pg_cancel_backend` commands.
    pub fn has_separate_control_pool(&self, conn_id: &str) -> bool {
        self.pools.lock().unwrap().contains_key(conn_id)
    }
}

impl RivetDriver for PostgresDriver {
    fn kind(&self) -> EngineKind {
        EngineKind::Postgres
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            transactions: true,
            read_only_session: true,
            keyset_paging: true,
            server_cancel: true,
            explain_json: true,
            savepoints: true,
            decimal_text: true,
            unsigned_integer: false,
        }
    }

    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease> {
        Box::pin(async move {
            let uri = cfg.ephemeral_uri.clone().ok_or_else(|| {
                DriverError::InvalidRequest(
                    "PostgreSQL connect requires resolved credentials (ephemeral_uri)".into(),
                )
            })?;

            let query_pool = PgPoolOptions::new()
                .max_connections(4)
                .acquire_timeout(Duration::from_secs(8))
                .connect(&uri)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;

            // Separate minimal control pool reserved exclusively for `pg_cancel_backend`
            let control_pool = PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(8))
                .connect(&uri)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;

            self.pools.lock().unwrap().insert(
                cfg.conn_id.clone(),
                PgPoolPair {
                    query_pool,
                    control_pool,
                },
            );

            Ok(ConnectionLease {
                conn_id: cfg.conn_id,
                generation: ConnectionGeneration(1),
            })
        })
    }

    fn ping(&self, lease: ConnectionLease) -> DriverFuture<'_, PingInfo> {
        Box::pin(async move {
            let pool = self
                .query_pool(&lease.conn_id)
                .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
            let t0 = Instant::now();
            let row = sqlx::query("SELECT version()")
                .fetch_one(&pool)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;
            let version: String = row
                .try_get(0)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(PingInfo {
                latency_ms: t0.elapsed().as_millis() as u64,
                server_version: version,
            })
        })
    }

    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot> {
        Box::pin(async move {
            let _pool = self
                .query_pool(&lease.conn_id)
                .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
            // Placeholder snapshot for Spike 2 skeleton (expanded in T2-02)
            Ok(SchemaSnapshot {
                conn_id: lease.conn_id,
                generation: lease.generation.0,
                schema_hash: "pg-skeleton-v0".into(),
                tables: Vec::new(),
            })
        })
    }

    fn disconnect(&self, lease: ConnectionLease) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            let pair = self.pools.lock().unwrap().remove(&lease.conn_id);
            if let Some(p) = pair {
                p.query_pool.close().await;
                p.control_pool.close().await;
            }
            Ok(())
        })
    }
}

/// Typed high-precision row bundle for Spike 2 PostgreSQL round-trip verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgRoundTripRecord {
    pub id: ValueEnvelopeV2,
    pub amount: ValueEnvelopeV2,
    pub doc: ValueEnvelopeV2,
    pub raw_bytes: ValueEnvelopeV2,
    pub created_at: ValueEnvelopeV2,
    pub trace_id: ValueEnvelopeV2,
    pub opt_note: ValueEnvelopeV2,
}

/// Encodes a PostgreSQL `BYTEA` slice into `ValueEnvelopeV2::Blob` with 32-byte hex preview.
pub fn encode_pg_blob(bytes: &[u8]) -> ValueEnvelopeV2 {
    const PREVIEW_LIMIT: usize = 32;
    let preview_len = bytes.len().min(PREVIEW_LIMIT);
    let mut hex = String::with_capacity(preview_len * 2);
    for b in &bytes[..preview_len] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    ValueEnvelopeV2::Blob {
        byte_len: bytes.len() as u64,
        preview_hex: hex,
        truncated: bytes.len() > PREVIEW_LIMIT,
    }
}

/// Validates and executes a full lossless PostgreSQL `BIGINT`, `NUMERIC(38,18)`, `JSONB`,
/// `BYTEA`, `TIMESTAMPTZ`, `UUID`, and `NULL` read & write-back round-trip inside a rolled-back transaction.
pub async fn run_pg_high_precision_round_trip(
    pool: &PgPool,
    initial: &PgRoundTripRecord,
    updated_amount: &str,
) -> Result<(PgRoundTripRecord, PgRoundTripRecord), DriverError> {
    let id_val = match &initial.id {
        ValueEnvelopeV2::Int64 { text, .. } => parse_int64_text(text)?,
        _ => return Err(DriverError::UnsupportedValue("expected Int64 id".into())),
    };
    let amt_val: BigDecimal = match &initial.amount {
        ValueEnvelopeV2::Decimal {
            text,
            precision,
            scale,
        } => bind_decimal(text, *precision, *scale)?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Decimal amount".into(),
            ))
        }
    };
    let doc_val: serde_json::Value = match &initial.doc {
        ValueEnvelopeV2::Json { text, .. } => serde_json::from_str(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid json: {e}")))?,
        _ => return Err(DriverError::UnsupportedValue("expected Json doc".into())),
    };
    let ts_val: DateTime<FixedOffset> = match &initial.created_at {
        ValueEnvelopeV2::Timestamp { text, .. } => DateTime::parse_from_rfc3339(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid timestamp: {e}")))?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Timestamp created_at".into(),
            ))
        }
    };
    let uuid_val: Uuid = match &initial.trace_id {
        ValueEnvelopeV2::Uuid { text } => Uuid::parse_str(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid uuid: {e}")))?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Uuid trace_id".into(),
            ))
        }
    };
    let raw_bytes: Vec<u8> = (0u8..64u8).collect();
    let updated_dec = bind_decimal(updated_amount, Some(38), Some(18))?;

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    sqlx::query(
        "CREATE TEMP TABLE rivet_spike2_probe (
            id BIGINT PRIMARY KEY,
            amount NUMERIC(38,18) NOT NULL,
            doc JSONB NOT NULL,
            raw_bytes BYTEA NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            trace_id UUID NOT NULL,
            opt_note TEXT
        ) ON COMMIT DROP",
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    sqlx::query(
        "INSERT INTO rivet_spike2_probe (id, amount, doc, raw_bytes, created_at, trace_id, opt_note)
         VALUES ($1, $2, $3, $4, $5, $6, NULL)",
    )
    .bind(id_val)
    .bind(&amt_val)
    .bind(&doc_val)
    .bind(&raw_bytes)
    .bind(ts_val)
    .bind(uuid_val)
    .execute(&mut *tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    let read_back = fetch_probe_record(&mut tx, id_val).await?;

    // Write back updated 38-digit BigDecimal without any binary float transit
    sqlx::query("UPDATE rivet_spike2_probe SET amount = $1 WHERE id = $2")
        .bind(&updated_dec)
        .bind(id_val)
        .execute(&mut *tx)
        .await
        .map_err(|e| DriverError::Internal(e.to_string()))?;

    let after_update = fetch_probe_record(&mut tx, id_val).await?;
    tx.rollback()
        .await
        .map_err(|e| DriverError::Internal(e.to_string()))?;

    Ok((read_back, after_update))
}

async fn fetch_probe_record(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id_val: i64,
) -> Result<PgRoundTripRecord, DriverError> {
    let row = sqlx::query(
        "SELECT id, amount, doc, raw_bytes, created_at, trace_id, opt_note
         FROM rivet_spike2_probe WHERE id = $1",
    )
    .bind(id_val)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    let id: i64 = row
        .try_get("id")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let amount: BigDecimal = row
        .try_get("amount")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let doc: serde_json::Value = row
        .try_get("doc")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let bytes: Vec<u8> = row
        .try_get("raw_bytes")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let created_at: DateTime<FixedOffset> = row
        .try_get("created_at")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let trace_id: Uuid = row
        .try_get("trace_id")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let opt_note: Option<String> = row
        .try_get("opt_note")
        .map_err(|e| DriverError::Internal(e.to_string()))?;

    Ok(PgRoundTripRecord {
        id: ValueEnvelopeV2::Int64 {
            text: id.to_string(),
            signed: true,
        },
        amount: ValueEnvelopeV2::Decimal {
            text: amount.to_string(),
            precision: Some(38),
            scale: Some(18),
        },
        doc: ValueEnvelopeV2::Json {
            text: doc.to_string(),
            binary: true,
        },
        raw_bytes: encode_pg_blob(&bytes),
        created_at: ValueEnvelopeV2::Timestamp {
            text: created_at.to_rfc3339(),
            offset_minutes: Some(created_at.offset().local_minus_utc() / 60),
        },
        trace_id: ValueEnvelopeV2::Uuid {
            text: trace_id.to_string(),
        },
        opt_note: match opt_note {
            None => ValueEnvelopeV2::Null { nullable: true },
            Some(t) => ValueEnvelopeV2::Text { text: t },
        },
    })
}
