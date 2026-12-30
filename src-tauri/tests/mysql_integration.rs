use rivet_db_lib::api::protocol_v1::{FloatSpecial, ValueEnvelopeV2};
use rivet_db_lib::api::schema::compute_stable_schema_hash;
use rivet_db_lib::drivers::error::DriverError;
use rivet_db_lib::drivers::mysql::{
    decode_mysql_binary_or_utf8_text, encode_mysql_blob, encode_mysql_float,
    mysql_row_value_to_envelope_v2, MysqlDriver,
};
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

    // MySQL JSON_UNQUOTE / utf8mb4_bin printable UTF-8 bytes decode as Text, while real binary stays Blob
    assert_eq!(
        decode_mysql_binary_or_utf8_text("上海".as_bytes()),
        ValueEnvelopeV2::Text {
            text: "上海".into()
        }
    );
    assert_eq!(
        decode_mysql_binary_or_utf8_text("北京\nline2".as_bytes()),
        ValueEnvelopeV2::Text {
            text: "北京\nline2".into()
        }
    );
    assert!(matches!(
        decode_mysql_binary_or_utf8_text(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        ValueEnvelopeV2::Blob { byte_len: 8, .. }
    ));
    assert!(matches!(
        decode_mysql_binary_or_utf8_text(&[0x00, 0x01, 0x02, 0x03]),
        ValueEnvelopeV2::Blob { byte_len: 4, .. }
    ));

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
        data_length_bytes: None,
        engine: None,
        update_time: None,
        comment: None,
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
async fn mysql_live_decodes_boolean_and_integer_aliases_without_losing_values() {
    use sqlx::{Connection, MySqlConnection};

    let Ok(url) = std::env::var("RIVET_TEST_MYSQL_URL") else {
        eprintln!("[SKIPPED] RIVET_TEST_MYSQL_URL is not set.");
        return;
    };
    let mut conn = MySqlConnection::connect(&url).await.unwrap();
    sqlx::query(
        "CREATE TEMPORARY TABLE rivet_integer_types (
            flag BOOLEAN, tiny TINYINT(1), u TINYINT(1) UNSIGNED, m MEDIUMINT,
            um MEDIUMINT UNSIGNED, y YEAR, bits BIT(12), missing BOOLEAN
        )",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO rivet_integer_types VALUES (TRUE, -2, 255, -8388608, 16777215, 2026, 257, NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    let row = sqlx::query("SELECT *, FALSE FROM rivet_integer_types")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    let signed = |n: i64| ValueEnvelopeV2::Int64 {
        text: n.to_string(),
        signed: true,
    };
    let unsigned = |n: u64| ValueEnvelopeV2::UInt64 {
        text: n.to_string(),
    };
    let expected = [
        signed(1),
        signed(-2),
        unsigned(255),
        signed(-8388608),
        unsigned(16777215),
        unsigned(2026),
        unsigned(257),
        ValueEnvelopeV2::Null { nullable: true },
        signed(0),
    ];
    for (idx, value) in expected.into_iter().enumerate() {
        assert_eq!(mysql_row_value_to_envelope_v2(&row, idx).unwrap(), value);
    }
}

#[tokio::test]
async fn mysql_live_console_rolls_back_bad_data_and_can_rerun_seed() {
    use futures_util::FutureExt;
    use sqlx::{Connection, Executor, MySqlConnection};

    let Ok(url) = std::env::var("RIVET_TEST_MYSQL_URL") else {
        eprintln!("[SKIPPED] RIVET_TEST_MYSQL_URL is not set.");
        return;
    };
    // Never use the caller's users/products tables. The test container grants
    // CREATE DATABASE; only a schema successfully created here is dropped.
    let mut admin = MySqlConnection::connect(&url).await.unwrap();
    let schema = format!("rivet_seed_{}", uuid::Uuid::new_v4().simple());
    let mut isolated = tauri::Url::parse(&url).unwrap();
    isolated.set_path(&schema);
    admin
        .execute(format!("CREATE DATABASE `{schema}` CHARACTER SET utf8mb4").as_str())
        .await
        .unwrap();
    let outcome = std::panic::AssertUnwindSafe(check_mysql_seed(&schema, isolated.as_str()))
        .catch_unwind()
        .await;
    admin
        .execute(format!("DROP DATABASE `{schema}`").as_str())
        .await
        .unwrap();
    if let Err(err) = outcome {
        std::panic::resume_unwind(err);
    }
}

async fn check_mysql_seed(schema: &str, url: &str) {
    use rivet_db_lib::commands::query::{
        execute_sql_write_with_mode, SqlExecuteWriteRequest, SqlWriteMode,
    };
    use rivet_db_lib::drivers::lease::ConnectionRegistry;
    use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
    use rivet_db_lib::security::capability::InMemoryCapabilityStore;
    use sqlx::Executor;
    use std::sync::Arc;

    let cfg = DriverConnectionConfig {
        conn_id: "mysql-seed".into(),
        engine: EngineKind::Mysql,
        database: schema.into(),
        ephemeral_uri: Some(url.into()),
        read_only: false,
        ..Default::default()
    };
    let driver = MysqlDriver::new();
    let lease = driver.connect(cfg.clone()).await.unwrap();
    let pool = driver.query_pool(&lease.conn_id).unwrap();
    let actual: String = sqlx::query_scalar("SELECT DATABASE()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(actual, schema);
    pool.execute(
        "CREATE TABLE users (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50) UNIQUE,
            email VARCHAR(100), balance DECIMAL(12,2), is_vip BOOLEAN DEFAULT FALSE, profile JSON)
            ENGINE=InnoDB AUTO_INCREMENT=31;
         CREATE TABLE products (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, sku VARCHAR(32) UNIQUE,
            name VARCHAR(150), price DECIMAL(10,2), stock INT, is_active BOOLEAN, description TEXT)
            ENGINE=InnoDB AUTO_INCREMENT=61;
         CREATE TABLE orders (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, order_no VARCHAR(32) UNIQUE,
            user_id BIGINT UNSIGNED NOT NULL, total_amount DECIMAL(12,2),
            status ENUM('pending','paid','shipped','completed','cancelled'), remark VARCHAR(255),
            FOREIGN KEY (user_id) REFERENCES users(id)) ENGINE=InnoDB AUTO_INCREMENT=11;
         CREATE TABLE order_items (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            order_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NOT NULL,
            quantity INT UNSIGNED, unit_price DECIMAL(10,2),
            FOREIGN KEY (order_id) REFERENCES orders(id), FOREIGN KEY (product_id) REFERENCES products(id))
            ENGINE=InnoDB AUTO_INCREMENT=7;",
    )
    .await
    .unwrap();

    let registry = ConnectionRegistry::new();
    let caps = InMemoryCapabilityStore::new();
    let audit = InMemoryAuditSink::new();
    let driver = Arc::new(EngineDriver::Mysql(driver));
    registry.register(cfg, Arc::clone(&driver)).unwrap();
    let run = |sql: &str, mode| {
        execute_sql_write_with_mode(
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
        )
    };
    let bad_json = run(
        r#"INSERT INTO users (username,profile) VALUES ('o''reilly','{"note":"测试\"双引号\""}')"#,
        SqlWriteMode::Single,
    )
    .await
    .unwrap_err();
    assert!(bad_json.message.contains("3140") && bad_json.message.contains("JSON_OBJECT"));
    let bad_fk = run(
        "INSERT INTO users(username) VALUES ('temporary');\n\
         INSERT INTO orders(order_no,user_id) VALUES ('bad',1);",
        SqlWriteMode::Script,
    )
    .await
    .unwrap_err();
    assert!(bad_fk.message.contains("1452") && bad_fk.message.contains("第 2 条语句"));
    let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(users, 0);
    assert_eq!(audit.records()[1].status, AuditStatus::Failed);

    let seed = include_str!("../../scripts/mysql-ecommerce-seed.sql");
    let parts = rivet_db_lib::security::sql_guard::analyze_sql_for_console(
        rivet_db_lib::security::sql_guard::SqlDialect::Mysql,
        seed,
        false,
    );
    assert!(parts.can_execute_multi_write, "{:?}", parts.diagnostics);
    assert_eq!(parts.statements.len(), 4);
    // Simulate the already imported products, with IDs unrelated to their SKU.
    let products = run(&parts.statements[1].sql, SqlWriteMode::Single)
        .await
        .unwrap();
    assert_eq!(products.rows_affected, 5);
    assert_eq!(
        run(seed, SqlWriteMode::Script).await.unwrap().rows_affected,
        16
    );
    assert_eq!(
        run(seed, SqlWriteMode::Script).await.unwrap().rows_affected,
        0
    );
    let profile: serde_json::Value =
        sqlx::query_scalar("SELECT profile FROM users WHERE username = 'o''reilly'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(profile["note"], "测试单引号与\"双引号\"转义");
    let counts: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM products),
                (SELECT COUNT(*) FROM orders), (SELECT COUNT(*) FROM order_items)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (5, 5, 5, 6));
    let joined: (String, String, String) = sqlx::query_as(
        "SELECT u.username, p.sku, o.status FROM order_items i
         JOIN orders o ON o.id = i.order_id
         JOIN users u ON u.id = o.user_id
         JOIN products p ON p.id = i.product_id
         WHERE o.order_no = 'ORD202612270003'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        joined,
        ("o'reilly".into(), "SKU-1001".into(), "shipped".into())
    );
    let EngineDriver::Mysql(mysql) = driver.as_ref() else {
        unreachable!()
    };
    let (_, rows) = mysql
        .execute_readonly_query(&lease, "SELECT * FROM products ORDER BY sku")
        .await
        .unwrap();
    assert_eq!(rows.len(), 5);
    assert_eq!(
        rows[2][5],
        ValueEnvelopeV2::Int64 {
            text: "0".into(),
            signed: true
        }
    );
    mysql.disconnect(lease).await.unwrap();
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
