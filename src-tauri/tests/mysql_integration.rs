use rivet_db_lib::api::protocol_v1::{FloatSpecial, ValueEnvelopeV2};
use rivet_db_lib::api::schema::compute_stable_schema_hash;
use rivet_db_lib::drivers::error::DriverError;
use rivet_db_lib::drivers::mysql::{encode_mysql_blob, encode_mysql_float, MysqlDriver};
use rivet_db_lib::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver,
    EngineKind, RivetDriver, TableMeta,
};

#[test]
fn mysql_driver_is_object_safe_supports_unsigned_int_and_stable_schema_hash() {
    let engine = EngineDriver::Mysql(MysqlDriver::new());
    let dyn_driver: &dyn RivetDriver = engine.as_driver();
    assert_eq!(dyn_driver.kind(), EngineKind::Mysql);

    let caps = dyn_driver.capabilities();
    assert!(caps.transactions);
    assert!(caps.read_only_session);
    assert!(caps.server_cancel);
    assert!(caps.decimal_text);
    assert!(caps.unsigned_integer);

    // Special float & blob encoding
    assert_eq!(
        encode_mysql_float(f64::NEG_INFINITY),
        ValueEnvelopeV2::Float64 {
            text: "-Infinity".into(),
            special: Some(FloatSpecial::NegativeInfinity),
            precision_unknown: false,
        }
    );
    match encode_mysql_blob(&(0u8..48u8).collect::<Vec<u8>>()) {
        ValueEnvelopeV2::Blob {
            byte_len,
            preview_hex,
            truncated,
        } => {
            assert_eq!(byte_len, 48);
            assert_eq!(preview_hex.len(), 64);
            assert!(truncated);
        }
        other => panic!("expected Blob, got {other:?}"),
    }

    // Order-independent schema hash
    let t1 = TableMeta {
        schema: Some("shop".into()),
        name: "orders".into(),
        columns: vec![ColumnMeta {
            name: "id".into(),
            data_type: "bigint unsigned".into(),
            nullable: false,
            is_primary_key: true,
        }],
        foreign_keys: vec![],
        row_count_estimate: None,
    };
    let h = compute_stable_schema_hash(EngineKind::Mysql, &[t1]);
    assert!(h.starts_with("mysql-1t-"));

    // Closed connection lease rejected cleanly
    let d = MysqlDriver::new();
    let err = d
        .validate_lease(&ConnectionLease {
            conn_id: "mysql-missing".into(),
            generation: ConnectionGeneration(1),
        })
        .unwrap_err();
    assert!(matches!(err, DriverError::ConnectionClosed(_)));
}

#[tokio::test]
async fn mysql_live_connection_and_schema_round_trip_when_url_set() {
    let Ok(mysql_url) = std::env::var("RIVET_TEST_MYSQL_URL") else {
        eprintln!(
            "[SKIPPED] RIVET_TEST_MYSQL_URL is not set; skipping live MySQL integration test."
        );
        return;
    };

    let driver = MysqlDriver::new();
    let lease = driver
        .connect(DriverConnectionConfig {
            conn_id: "mysql-live-test".into(),
            engine: EngineKind::Mysql,
            host: None,
            port: None,
            database: "mysql".into(),
            username: None,
            credential_ref: None,
            ephemeral_uri: Some(mysql_url),
            read_only: true,
                ..Default::default()
        })
        .await
        .expect("connect live MySQL");

    assert!(driver.has_separate_control_pool(&lease.conn_id));
    let ping = driver.ping(lease.clone()).await.expect("ping MySQL");
    assert!(ping.server_version.starts_with("MySQL "));

    let (cols, rows) = driver
        .execute_readonly_query(
            &lease,
            "SELECT CAST(18446744073709551615 AS UNSIGNED) AS u64_max, CAST(12345.67890123456789 AS DECIMAL(38,18)) AS dec_val",
        )
        .await
        .expect("readonly MySQL query");
    assert_eq!(cols.len(), 2);
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0][0],
        ValueEnvelopeV2::UInt64 {
            text: "18446744073709551615".into()
        }
    );

    let snap = driver
        .schema_snapshot(lease.clone())
        .await
        .expect("mysql schema snapshot");
    assert!(snap.schema_hash.starts_with("mysql-"));
    driver.disconnect(lease).await.expect("disconnect MySQL");
}
