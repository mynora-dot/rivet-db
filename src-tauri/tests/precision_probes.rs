use rivet_db_lib::api::protocol_v1::ValueEnvelopeV2;
use rivet_db_lib::drivers::postgres::decode_pg_json_lossless;
use rivet_db_lib::drivers::sqlite::probe_sqlite_conn_v2;
use rusqlite::Connection;

#[test]
fn json_arbitrary_precision_preserves_38_digit_decimal_and_19_digit_snowflake_id() {
    let raw =
        r#"{"amount":12345678901234567890.123456789012345678,"snowflake":1871549203847192903}"#;
    let env = decode_pg_json_lossless(raw, true).expect("lossless JSON decode");
    match env {
        ValueEnvelopeV2::Json { text, binary } => {
            assert!(binary);
            assert!(
                text.contains("12345678901234567890.123456789012345678"),
                "38-digit decimal in JSON MUST NOT degrade to f64, got: {text}"
            );
            assert!(
                text.contains("1871549203847192903"),
                "19-digit integer ID in JSON MUST NOT degrade to f64, got: {text}"
            );
        }
        other => panic!("expected ValueEnvelopeV2::Json, got {other:?}"),
    }
}

#[test]
fn sqlite_declared_types_never_leak_across_different_tables_with_same_column_name() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE a (v JSON);
         CREATE TABLE b (v TEXT);
         INSERT INTO a VALUES ('{\"k\":1}');
         INSERT INTO b VALUES ('plain-text-not-json');",
    )
    .unwrap();

    // Querying table `b` MUST classify `v` as Text, NEVER contaminated by `a.v JSON`!
    let rows_b = probe_sqlite_conn_v2(&conn, "SELECT v FROM b").unwrap();
    assert_eq!(rows_b.len(), 1);
    assert_eq!(rows_b[0][0].declared_type.as_deref(), Some("TEXT"));
    assert_eq!(
        rows_b[0][0].envelope,
        ValueEnvelopeV2::Text {
            text: "plain-text-not-json".into()
        }
    );

    // Querying table `a` still preserves its own JSON declared type
    let rows_a = probe_sqlite_conn_v2(&conn, "SELECT v FROM a").unwrap();
    assert_eq!(rows_a.len(), 1);
    assert_eq!(rows_a[0][0].declared_type.as_deref(), Some("JSON"));
    assert_eq!(
        rows_a[0][0].envelope,
        ValueEnvelopeV2::Json {
            text: "{\"k\":1}".into(),
            binary: false
        }
    );

    // R2-13: Comma-separated join (`FROM a, b`) MUST mark conflicting column `v` ambiguous
    // so `b.v` is NOT polluted as `ValueEnvelopeV2::Json`!
    let rows_comma = probe_sqlite_conn_v2(&conn, "SELECT a.v, b.v FROM a, b").unwrap();
    assert_eq!(rows_comma.len(), 1);
    assert_eq!(rows_comma[0][1].declared_type, None);
    assert_eq!(
        rows_comma[0][1].envelope,
        ValueEnvelopeV2::Text {
            text: "plain-text-not-json".into()
        }
    );
}
