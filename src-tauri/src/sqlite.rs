use crate::api::protocol_v1::{FloatSpecial, ValueEnvelopeV2};
use crate::drivers::value::parse_decimal_text;
use crate::protocol::{ValueEnvelope, SNOWFLAKE_BASE};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use std::path::Path;

/// Deterministically creates and seeds the Spike 1 SQLite dataset if not already populated.
///
/// Columns:
/// - `id` INTEGER PRIMARY KEY (`1..=row_count`)
/// - `snowflake_id` INTEGER NOT NULL (`1_871_549_203_847_000_000 + i`, 19 digits, > 2^53 - 1)
/// - `amount_val` INTEGER NOT NULL (`i`, exact sum for 100,000 rows = 5,000,050,000)
/// - `payload` TEXT NOT NULL
pub fn ensure_spike_dataset(db_path: &Path, row_count: i64) -> Result<i64, rusqlite::Error> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut conn = Connection::open(db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         CREATE TABLE IF NOT EXISTS spike_records (
             id INTEGER PRIMARY KEY,
             snowflake_id INTEGER NOT NULL,
             amount_val INTEGER NOT NULL,
             payload TEXT NOT NULL
         );",
    )?;

    let existing: i64 = conn.query_row("SELECT COUNT(*) FROM spike_records", [], |r| r.get(0))?;
    if existing == row_count {
        return Ok(existing);
    }

    let tx = conn.transaction()?;
    tx.execute("DELETE FROM spike_records", [])?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO spike_records (id, snowflake_id, amount_val, payload) VALUES (?1, ?2, ?3, ?4)",
        )?;
        for i in 1..=row_count {
            let sf = SNOWFLAKE_BASE + i;
            let payload = format!("row-{i:06}");
            stmt.execute(rusqlite::params![i, sf, i, payload])?;
        }
    }
    tx.commit()?;
    Ok(row_count)
}

/// Opens a dedicated, strictly read-only SQLite connection meant to stay confined
/// to a single worker OS thread (respecting `rusqlite::Connection`'s `!Sync` contract).
pub fn open_readonly_worker_conn(db_path: &Path) -> Result<Connection, rusqlite::Error> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags)?;
    conn.execute_batch("PRAGMA query_only = ON;")?;
    Ok(conn)
}

pub fn value_ref_to_envelope(val: ValueRef<'_>) -> ValueEnvelope {
    match val {
        ValueRef::Null => ValueEnvelope::Null,
        ValueRef::Integer(i) => ValueEnvelope::Int64 {
            text: i.to_string(),
        },
        ValueRef::Real(f) => ValueEnvelope::Float64 {
            text: f.to_string(),
        },
        ValueRef::Text(bytes) => ValueEnvelope::Text {
            text: String::from_utf8_lossy(bytes).into_owned(),
        },
        ValueRef::Blob(bytes) => {
            let preview_len = bytes.len().min(32);
            let mut hex = String::with_capacity(preview_len * 2);
            for b in &bytes[..preview_len] {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            ValueEnvelope::Blob {
                byte_len: bytes.len(),
                preview_hex: hex,
            }
        }
    }
}

/// Converts a SQLite `ValueRef` into `ValueEnvelopeV2` while preserving storage-class fidelity.
///
/// Any value returned by SQLite with storage class `REAL` cannot prove lossless decimal/64-bit
/// integer precision (for example when SQLite silently converts an over-range NUMERIC to REAL),
/// so it is always emitted as `Float64 { precision_unknown: true, .. }`.
pub fn value_ref_to_envelope_v2(val: ValueRef<'_>, declared_type: Option<&str>) -> ValueEnvelopeV2 {
    match val {
        ValueRef::Null => ValueEnvelopeV2::Null { nullable: true },
        ValueRef::Integer(i) => ValueEnvelopeV2::Int64 {
            text: i.to_string(),
            signed: true,
        },
        ValueRef::Real(r) => {
            let (text, special) = if r.is_nan() {
                ("NaN".to_string(), Some(FloatSpecial::NaN))
            } else if r.is_infinite() {
                if r.is_sign_positive() {
                    ("Infinity".to_string(), Some(FloatSpecial::PositiveInfinity))
                } else {
                    (
                        "-Infinity".to_string(),
                        Some(FloatSpecial::NegativeInfinity),
                    )
                }
            } else {
                (r.to_string(), None)
            };
            ValueEnvelopeV2::Float64 {
                text,
                special,
                precision_unknown: true,
            }
        }
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            if let Some(decl) = declared_type {
                let upper = decl.to_ascii_uppercase();
                if (upper.contains("DEC") || upper.contains("NUM"))
                    && parse_decimal_text(&text).is_ok()
                {
                    let (precision, scale) = parse_declared_numeric_bounds(&upper);
                    return ValueEnvelopeV2::Decimal {
                        text,
                        precision,
                        scale,
                    };
                }
                if upper.contains("JSON") {
                    return ValueEnvelopeV2::Json {
                        text,
                        binary: false,
                    };
                }
                if upper.contains("UUID") {
                    return ValueEnvelopeV2::Uuid { text };
                }
                if upper.contains("TIMESTAMP") || upper.contains("DATETIME") {
                    let offset_minutes = chrono::DateTime::parse_from_rfc3339(&text)
                        .ok()
                        .map(|dt| dt.offset().local_minus_utc() / 60);
                    return ValueEnvelopeV2::Timestamp {
                        text,
                        offset_minutes,
                    };
                }
            }
            ValueEnvelopeV2::Text { text }
        }
        ValueRef::Blob(bytes) => {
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
    }
}

fn parse_declared_numeric_bounds(decl_upper: &str) -> (Option<u16>, Option<u16>) {
    let Some(start) = decl_upper.find('(') else {
        return (None, None);
    };
    let Some(end) = decl_upper[start + 1..].find(')') else {
        return (None, None);
    };
    let inner = &decl_upper[start + 1..start + 1 + end];
    let mut parts = inner.split(',').map(|s| s.trim().parse::<u16>().ok());
    let prec = parts.next().flatten();
    let scale = parts.next().flatten();
    (prec, scale)
}
