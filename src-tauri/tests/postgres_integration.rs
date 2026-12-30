use rivet_db_lib::api::protocol_v1::{ErrorCode, FloatSpecial, ValueEnvelopeV2};
use rivet_db_lib::api::schema::compute_stable_schema_hash;
use rivet_db_lib::drivers::error::{redact_connection_error, DriverError};
use rivet_db_lib::drivers::lease::{ConnectionRegistry, GenerationReason};
use rivet_db_lib::drivers::postgres::{
    encode_pg_blob, encode_pg_float, run_pg_high_precision_round_trip, PgRoundTripRecord,
    PostgresDriver,
};
use rivet_db_lib::drivers::{
    BackendIdentity, ColumnMeta, ConnectionGeneration, ConnectionLease, DriverConnectionConfig,
    EngineDriver, EngineKind, RivetDriver, TableMeta,
};
use std::sync::Arc;

#[test]
fn postgres_driver_is_object_safe_and_redacts_secrets_from_errors() {
    let engine = EngineDriver::Postgres(PostgresDriver::new());
    let dyn_driver: &dyn RivetDriver = engine.as_driver();
    assert_eq!(dyn_driver.kind(), EngineKind::Postgres);
    let caps = dyn_driver.capabilities();
    assert!(caps.transactions);
    assert!(caps.read_only_session);
    assert!(caps.server_cancel);
    assert!(caps.decimal_text);

    // Ensure embedded URI credentials are scrubbed before surfacing errors
    let raw = "error connecting to postgres://admin:SuperSecret99@10.0.1.8:5432/prod_db: connection refused";
    let redacted = redact_connection_error(raw);
    assert!(!redacted.contains("SuperSecret99"));
    assert!(redacted.contains("postgres://admin:[REDACTED]@10.0.1.8:5432/prod_db"));

    // Verify blob helper truncates preview at 32 bytes while reporting exact byte_len
    let bytes: Vec<u8> = (0u8..64u8).collect();
    match encode_pg_blob(&bytes) {
        ValueEnvelopeV2::Blob {
            byte_len,
            preview_hex,
            truncated,
        } => {
            assert_eq!(byte_len, 64);
            assert_eq!(preview_hex.len(), 64);
            assert!(truncated);
        }
        other => panic!("expected Blob, got {other:?}"),
    }

    // Verify special float values map through FloatSpecial (never raw JS Number)
    assert_eq!(
        encode_pg_float(f64::NAN),
        ValueEnvelopeV2::Float64 {
            text: "NaN".into(),
            special: Some(FloatSpecial::NaN),
            precision_unknown: false,
        }
    );
    assert_eq!(
        encode_pg_float(f64::INFINITY),
        ValueEnvelopeV2::Float64 {
            text: "Infinity".into(),
            special: Some(FloatSpecial::PositiveInfinity),
            precision_unknown: false,
        }
    );
}

#[test]
fn postgres_schema_hash_is_order_independent_and_lease_enforces_generation() {
    let t_orders = TableMeta {
        schema: Some("public".into()),
        name: "orders".into(),
        columns: vec![
            ColumnMeta {
                name: "id".into(),
                data_type: "int8".into(),
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "total".into(),
                data_type: "numeric".into(),
                nullable: false,
                is_primary_key: false,
            },
        ],
        foreign_keys: vec![],
        row_count_estimate: None,
        data_length_bytes: None,
        engine: None,
        update_time: None,
        comment: None,
    };
    let t_users = TableMeta {
        schema: Some("public".into()),
        name: "users".into(),
        columns: vec![ColumnMeta {
            name: "id".into(),
            data_type: "uuid".into(),
            nullable: false,
            is_primary_key: true,
        }],
        foreign_keys: vec![],
        row_count_estimate: None,
        data_length_bytes: None,
        engine: None,
        update_time: None,
        comment: None,
    };

    let h1 = compute_stable_schema_hash(EngineKind::Postgres, &[t_orders.clone(), t_users.clone()]);
    let h2 = compute_stable_schema_hash(EngineKind::Postgres, &[t_users, t_orders]);
    assert_eq!(
        h1, h2,
        "schema_hash must be deterministic regardless of table order"
    );
    assert!(h1.starts_with("postgres-2t-"));

    // Lease & QueryLease generation mismatch returns STALE_GENERATION
    let registry = ConnectionRegistry::new();
    let driver = Arc::new(EngineDriver::Postgres(PostgresDriver::new()));
    let lease = registry
        .register(
            DriverConnectionConfig {
                conn_id: "pg-prod-1".into(),
                engine: EngineKind::Postgres,
                host: Some("db.internal".into()),
                port: Some(5432),
                database: "orders".into(),
                username: Some("ro_user".into()),
                credential_ref: Some("keyring://db-password/pg-prod-1".into()),
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            driver,
        )
        .unwrap();

    let ql = registry
        .lease_query_with_backend(
            "pg-prod-1",
            "task-pg-1",
            1,
            Some(BackendIdentity {
                server_instance: "2026-12-25T00:00:00Z".into(),
                process_id: Some(4242),
                fingerprint: "pgfp:1234567890abcdef".into(),
            }),
        )
        .expect("gen 1 query lease should succeed");
    assert_eq!(ql.connection, lease);
    assert_eq!(ql.backend.as_ref().and_then(|b| b.process_id), Some(4242));

    let next_gen = registry
        .bump_generation("pg-prod-1", GenerationReason::Reconnect)
        .unwrap();
    assert_eq!(next_gen, ConnectionGeneration(2));

    let stale = registry
        .validate_lease(&ConnectionLease {
            conn_id: "pg-prod-1".into(),
            generation: ConnectionGeneration(1),
        })
        .unwrap_err();
    assert_eq!(stale.code, ErrorCode::StaleGeneration);

    // Closed / unregistered connection lease returns ConnectionClosed on PostgresDriver
    let pg = PostgresDriver::new();
    let err = pg
        .validate_lease(&ConnectionLease {
            conn_id: "missing-pg".into(),
            generation: ConnectionGeneration(1),
        })
        .unwrap_err();
    assert!(matches!(err, DriverError::ConnectionClosed(_)));
}

#[tokio::test]
async fn postgres_high_precision_round_trip_fixture() {
    let Ok(pg_url) = std::env::var("RIVET_TEST_PG_URL") else {
        eprintln!(
            "[SKIPPED] RIVET_TEST_PG_URL is not set; skipping live PostgreSQL round-trip integration test."
        );
        return;
    };

    let driver = PostgresDriver::new();
    let lease = driver
        .connect(DriverConnectionConfig {
            conn_id: "pg-spike2-test".into(),
            engine: EngineKind::Postgres,
            host: None,
            port: None,
            database: "postgres".into(),
            username: None,
            credential_ref: None,
            ephemeral_uri: Some(pg_url),
            read_only: false,
            ..Default::default()
        })
        .await
        .expect("failed to connect to RIVET_TEST_PG_URL");

    assert!(driver.has_separate_control_pool(&lease.conn_id));
    let ping = driver.ping(lease.clone()).await.unwrap();
    assert!(ping
        .server_version
        .to_ascii_lowercase()
        .contains("postgres"));

    let pool = driver.query_pool(&lease.conn_id).unwrap();
    let initial = PgRoundTripRecord {
        id: ValueEnvelopeV2::Int64 {
            text: "1871549203847192576".into(),
            signed: true,
        },
        amount: ValueEnvelopeV2::Decimal {
            text: "99999999999999999999.999999999999999999".into(),
            precision: Some(38),
            scale: Some(18),
        },
        doc: ValueEnvelopeV2::Json {
            text: "{\"channel\":\"rustls\",\"vip\":true}".into(),
            binary: true,
        },
        raw_bytes: encode_pg_blob(&(0u8..64u8).collect::<Vec<u8>>()),
        created_at: ValueEnvelopeV2::Timestamp {
            text: "2026-12-25T00:08:00+08:00".into(),
            offset_minutes: Some(480),
        },
        trace_id: ValueEnvelopeV2::Uuid {
            text: "550e8400-e29b-41d4-a716-446655440000".into(),
        },
        opt_note: ValueEnvelopeV2::Null { nullable: true },
    };

    let updated_amt = "12345678901234567890.000000000000000001";
    let (read_back, after_update) = run_pg_high_precision_round_trip(&pool, &initial, updated_amt)
        .await
        .unwrap();

    assert_eq!(read_back.id, initial.id);
    assert_eq!(
        read_back.amount,
        ValueEnvelopeV2::Decimal {
            text: "99999999999999999999.999999999999999999".into(),
            precision: None,
            scale: Some(18),
        }
    );
    assert_eq!(read_back.raw_bytes, initial.raw_bytes);
    assert_eq!(read_back.trace_id, initial.trace_id);
    assert_eq!(read_back.opt_note, initial.opt_note);
    assert_eq!(
        after_update.amount,
        ValueEnvelopeV2::Decimal {
            text: updated_amt.into(),
            precision: None,
            scale: Some(18),
        }
    );

    driver.disconnect(lease).await.unwrap();
}
