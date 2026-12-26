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

/// Idempotently seeds realistic e-commerce sample tables (`users`, `products`, `orders`, `order_items`)
/// alongside `spike_records` for the desktop out-of-box experience (ER diagram, FK icons,
/// 19-digit Snowflake IDs, JSON payloads, NULL badges, PII masking, and versioned optimistic edits).
/// Never modifies `spike_records` or affects isolated Spike 1 unit/integration test databases.
pub fn ensure_sample_ecommerce_tables(db_path: &Path) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path)?;
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS users (
             id INTEGER PRIMARY KEY,
             username TEXT NOT NULL,
             email TEXT NOT NULL,
             phone TEXT,
             tier TEXT NOT NULL DEFAULT 'STANDARD',
             balance TEXT NOT NULL DEFAULT '0.00',
             active INTEGER NOT NULL DEFAULT 1,
             created_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS products (
             id INTEGER PRIMARY KEY,
             sku TEXT NOT NULL,
             name TEXT NOT NULL,
             category TEXT NOT NULL,
             price TEXT NOT NULL,
             stock INTEGER NOT NULL DEFAULT 0,
             specs TEXT
         );
         CREATE TABLE IF NOT EXISTS orders (
             id INTEGER PRIMARY KEY,
             snowflake_id INTEGER NOT NULL,
             order_no TEXT NOT NULL,
             user_id INTEGER NOT NULL REFERENCES users(id),
             total_amount TEXT NOT NULL,
             status TEXT NOT NULL,
             coupon_code TEXT,
             metadata TEXT,
             version INTEGER NOT NULL DEFAULT 1,
             created_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS order_items (
             id INTEGER PRIMARY KEY,
             order_id INTEGER NOT NULL REFERENCES orders(id),
             product_id INTEGER NOT NULL REFERENCES products(id),
             qty INTEGER NOT NULL,
             unit_price TEXT NOT NULL
         );",
    )?;

    let user_count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    if user_count == 0 {
        conn.execute_batch(
            "INSERT INTO users (id, username, email, phone, tier, balance, active, created_at) VALUES
             (101, 'lin_chen', 'lin.chen@acme.dev', '13800138001', 'VIP', '12840.50', 1, '2026-09-12 09:20:00'),
             (102, 'maya_wu', 'maya.wu@studio.io', '13911223344', 'PRO', '4920.00', 1, '2026-10-03 14:05:11'),
             (103, 'ethan_zhou', 'ethan.zhou@cloud.cn', NULL, 'STANDARD', '320.80', 1, '2026-11-18 18:42:30'),
             (104, 'claire_xu', 'claire.xu@rivet.dev', '13699887766', 'VIP', '29100.00', 1, '2026-12-01 08:15:44'),
             (105, 'david_sun', 'david.sun@ops.net', '13755664433', 'STANDARD', '0.00', 0, '2026-12-19 21:00:05');

             INSERT INTO products (id, sku, name, category, price, stock, specs) VALUES
             (201, 'RV-KB-01', 'Rivet Mechanical 75% Keyboard', 'Hardware', '899.00', 42, '{\"switch\":\"tactile\",\"layout\":\"ANSI\",\"wireless\":true}'),
             (202, 'RV-MN-04', 'UltraSharp 27 4K Studio Display', 'Display', '3499.00', 18, '{\"panel\":\"IPS Black\",\"ppi\":163,\"usbC\":\"96W\"}'),
             (203, 'RV-DK-09', 'Thunderbolt 4 Pro Dock', 'Accessory', '1299.00', 65, '{\"ports\":11,\"ethernet\":\"2.5GbE\"}'),
             (204, 'RV-CH-02', 'Ergonomic Mesh Task Chair', 'Workspace', '2199.00', 9, '{\"lumbar\":\"dynamic\",\"warrantyYears\":5}');

             INSERT INTO orders (id, snowflake_id, order_no, user_id, total_amount, status, coupon_code, metadata, version, created_at) VALUES
             (1, 1871549203847192576, 'ORD-2026-1001', 101, '4398.00', 'PAID', 'WELCOME10', '{\"channel\":\"macos\",\"region\":\"cn-shanghai\",\"express\":true}', 1, '2026-12-20 10:12:04'),
             (2, 1871549203847192577, 'ORD-2026-1002', 102, '1299.00', 'SHIPPED', NULL, '{\"channel\":\"windows\",\"carrier\":\"SF-Express\"}', 1, '2026-12-21 15:44:19'),
             (3, 1871549203847192578, 'ORD-2026-1003', 104, '5698.00', 'SETTLED', 'VIP2026', '{\"channel\":\"macos\",\"invoice\":true,\"priority\":\"high\"}', 2, '2026-12-22 09:03:52'),
             (4, 1871549203847192579, 'ORD-2026-1004', 103, '899.00', 'PENDING', NULL, '{\"channel\":\"web\",\"retryCount\":0}', 1, '2026-12-23 19:27:10'),
             (5, 1871549203847192580, 'ORD-2026-1005', 101, '2199.00', 'PAID', 'WINTER50', '{\"channel\":\"macos\",\"giftWrap\":false}', 1, '2026-12-24 11:51:33'),
             (6, 1871549203847192581, 'ORD-2026-1006', 105, '899.00', 'REFUNDED', NULL, '{\"reason\":\"duplicate_order\",\"refundedBy\":\"ops\"}', 1, '2026-12-25 16:08:21');

             INSERT INTO order_items (id, order_id, product_id, qty, unit_price) VALUES
             (1, 1, 201, 1, '899.00'),
             (2, 1, 202, 1, '3499.00'),
             (3, 2, 203, 1, '1299.00'),
             (4, 3, 202, 1, '3499.00'),
             (5, 3, 204, 1, '2199.00'),
             (6, 4, 201, 1, '899.00'),
             (7, 5, 204, 1, '2199.00'),
             (8, 6, 201, 1, '899.00');",
        )?;
    }

    // Idempotently seed sample indexes, view, and trigger for Object Explorer v2 (P0-B)
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_orders_user_status ON orders(user_id, status);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
         CREATE VIEW IF NOT EXISTS v_vip_orders AS
         SELECT o.id, o.order_no, u.username, o.total_amount, o.status, o.created_at
         FROM orders o
         JOIN users u ON u.id = o.user_id
         WHERE u.tier = 'VIP';
         CREATE TRIGGER IF NOT EXISTS trg_orders_bump_version
         AFTER UPDATE OF status, total_amount ON orders
         FOR EACH ROW
         WHEN NEW.version = OLD.version
         BEGIN
             UPDATE orders SET version = OLD.version + 1 WHERE id = NEW.id;
         END;",
    )?;
    Ok(())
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
