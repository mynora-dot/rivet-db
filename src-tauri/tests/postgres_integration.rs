use rivet_db_lib::api::protocol_v1::ValueEnvelopeV2;
use rivet_db_lib::drivers::error::redact_connection_error;
use rivet_db_lib::drivers::postgres::{
    encode_pg_blob, run_pg_high_precision_round_trip, PgRoundTripRecord, PostgresDriver,
};
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind, RivetDriver};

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
    assert_eq!(read_back.amount, initial.amount);
    assert_eq!(read_back.raw_bytes, initial.raw_bytes);
    assert_eq!(read_back.trace_id, initial.trace_id);
    assert_eq!(read_back.opt_note, initial.opt_note);
    assert_eq!(
        after_update.amount,
        ValueEnvelopeV2::Decimal {
            text: updated_amt.into(),
            precision: Some(38),
            scale: Some(18),
        }
    );

    driver.disconnect(lease).await.unwrap();
}
