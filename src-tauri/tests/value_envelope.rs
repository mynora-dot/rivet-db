use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode, FloatSpecial, ValueEnvelopeV2};
use rivet_db_lib::drivers::sqlite::{ensure_writable_envelope_v2, probe_sqlite_conn_v2};
use rivet_db_lib::drivers::value::{
    bind_decimal, compare_decimal_text, compare_envelopes_v2, decimal_sort_key, parse_decimal_text,
    parse_int64_text, parse_uint64_text,
};
use rusqlite::Connection;
use std::cmp::Ordering;

#[test]
fn decimal_38_digit_precision_scale_and_signed_zero_comparison() {
    let max_38_18 = "99999999999999999999.999999999999999999";
    let near_38_18 = "99999999999999999999.999999999999999998";
    let bound = bind_decimal(max_38_18, Some(38), Some(18)).unwrap();
    assert_eq!(bound.to_string(), max_38_18);
    assert_eq!(
        compare_decimal_text(max_38_18, near_38_18).unwrap(),
        Ordering::Greater
    );

    // Different scales & signed zero must compare equal
    assert_eq!(
        compare_decimal_text("1.2", "1.200000").unwrap(),
        Ordering::Equal
    );
    assert_eq!(compare_decimal_text("-0.00", "0").unwrap(), Ordering::Equal);
    assert_eq!(
        compare_decimal_text("-0.00", "+0.000").unwrap(),
        Ordering::Equal
    );

    // Small decimals must never truncate to 2 places
    assert_eq!(
        compare_decimal_text("0.009", "0.000").unwrap(),
        Ordering::Greater
    );
    assert_eq!(
        compare_decimal_text("-0.009", "-0.001").unwrap(),
        Ordering::Less
    );

    // Sort key stability across mixed scales and signs
    let mut inputs = ["10.5", "-0.001", "0.009", "10.50", "-100", "0", "-0.00"];
    inputs.sort_by(|a, b| {
        decimal_sort_key(a)
            .unwrap()
            .cmp(&decimal_sort_key(b).unwrap())
    });
    assert_eq!(inputs[0], "-100");
    assert_eq!(inputs[1], "-0.001");
    assert_eq!(inputs[4], "0.009");
}

#[test]
fn decimal_and_integer_bounds_map_to_canonical_error_codes() {
    // Scale exceeds column scale -> PRECISION_LOSS
    let err_scale = bind_decimal("12.345", Some(10), Some(2)).unwrap_err();
    assert_eq!(err_scale.error_code(), ErrorCode::PrecisionLoss);
    let api_err: ApiError = err_scale.into();
    assert_eq!(api_err.code, ErrorCode::PrecisionLoss);

    // Integer part exceeds NUMERIC(5,2) (max 3 integer digits) -> TYPE_RANGE
    let err_range = bind_decimal("1234.56", Some(5), Some(2)).unwrap_err();
    assert_eq!(err_range.error_code(), ErrorCode::TypeRange);

    // Malformed decimal literals -> UNSUPPORTED_VALUE
    for bad in ["", "NaN", "Infinity", "12.3.4", "1e10", "abc", "-"] {
        let e = parse_decimal_text(bad).unwrap_err();
        assert_eq!(
            e.error_code(),
            ErrorCode::UnsupportedValue,
            "expected UNSUPPORTED_VALUE for '{bad}'"
        );
    }

    // i64 & u64 exact bounds and 19-digit Snowflake ID
    assert_eq!(
        parse_int64_text("1871549203847192576").unwrap(),
        1_871_549_203_847_192_576_i64
    );
    assert_eq!(parse_int64_text("-9223372036854775808").unwrap(), i64::MIN);
    assert_eq!(
        parse_int64_text("9223372036854775808")
            .unwrap_err()
            .error_code(),
        ErrorCode::TypeRange
    );

    assert_eq!(parse_uint64_text("18446744073709551615").unwrap(), u64::MAX);
    assert_eq!(
        parse_uint64_text("-1").unwrap_err().error_code(),
        ErrorCode::TypeRange
    );
    assert_eq!(
        parse_uint64_text("18446744073709551616")
            .unwrap_err()
            .error_code(),
        ErrorCode::TypeRange
    );
}

#[test]
fn envelope_comparator_handles_nulls_nan_infinity_and_cross_numeric_types() {
    let null_a = ValueEnvelopeV2::Null { nullable: true };
    let null_b = ValueEnvelopeV2::Null { nullable: false };
    let zero = ValueEnvelopeV2::Int64 {
        text: "0".into(),
        signed: true,
    };

    // Double NULL must be Equal (never Less!)
    assert_eq!(
        compare_envelopes_v2(&null_a, &null_b).unwrap(),
        Ordering::Equal
    );
    assert_eq!(
        compare_envelopes_v2(&null_a, &zero).unwrap(),
        Ordering::Less
    );
    assert_eq!(
        compare_envelopes_v2(&zero, &null_a).unwrap(),
        Ordering::Greater
    );

    // Cross-numeric comparison: u64::MAX > i64::MAX > decimal
    let u64_max = ValueEnvelopeV2::UInt64 {
        text: u64::MAX.to_string(),
    };
    let i64_max = ValueEnvelopeV2::Int64 {
        text: i64::MAX.to_string(),
        signed: true,
    };
    let dec = ValueEnvelopeV2::Decimal {
        text: "9223372036854775807.5".into(),
        precision: Some(38),
        scale: Some(1),
    };
    assert_eq!(
        compare_envelopes_v2(&u64_max, &dec).unwrap(),
        Ordering::Greater
    );
    assert_eq!(
        compare_envelopes_v2(&dec, &i64_max).unwrap(),
        Ordering::Greater
    );

    // Float special ordering: -Inf < finite < +Inf < NaN, NaN == NaN
    let neg_inf = ValueEnvelopeV2::Float64 {
        text: "-Infinity".into(),
        special: Some(FloatSpecial::NegativeInfinity),
        precision_unknown: false,
    };
    let pos_inf = ValueEnvelopeV2::Float64 {
        text: "Infinity".into(),
        special: Some(FloatSpecial::PositiveInfinity),
        precision_unknown: false,
    };
    let nan = ValueEnvelopeV2::Float64 {
        text: "NaN".into(),
        special: Some(FloatSpecial::NaN),
        precision_unknown: false,
    };
    assert_eq!(
        compare_envelopes_v2(&neg_inf, &zero).unwrap(),
        Ordering::Less
    );
    assert_eq!(
        compare_envelopes_v2(&zero, &pos_inf).unwrap(),
        Ordering::Less
    );
    assert_eq!(
        compare_envelopes_v2(&pos_inf, &nan).unwrap(),
        Ordering::Less
    );
    assert_eq!(compare_envelopes_v2(&nan, &nan).unwrap(), Ordering::Equal);
}

#[test]
fn sqlite_v2_probe_marks_real_precision_unknown_and_preserves_exact_types() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE probe_types (
            id BIGINT PRIMARY KEY,
            degraded_num NUMERIC(38,18),
            exact_dec_text TEXT,
            note TEXT,
            raw_blob BLOB,
            empty_col TEXT
        );",
    )
    .unwrap();

    // Note: SQLite NUMERIC affinity silently degrades even bound decimal strings into REAL!
    let blob_48: Vec<u8> = (0u8..48u8).collect();
    conn.execute(
        "INSERT INTO probe_types (id, degraded_num, exact_dec_text, note, raw_blob, empty_col)
         VALUES (?1, ?2, ?3, 'hello', ?4, NULL)",
        rusqlite::params![
            1_871_549_203_847_192_576_i64,
            "99999999999999999999.999999999999999999",
            "99999999999999999999.999999999999999999",
            blob_48
        ],
    )
    .unwrap();

    let rows = probe_sqlite_conn_v2(
        &conn,
        "SELECT id, degraded_num, exact_dec_text, note, raw_blob, empty_col FROM probe_types",
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    let r = &rows[0];

    // 1. 19-digit Snowflake ID stays exact Int64
    assert_eq!(r[0].storage_class, "INTEGER");
    assert_eq!(
        r[0].envelope,
        ValueEnvelopeV2::Int64 {
            text: "1871549203847192576".into(),
            signed: true
        }
    );

    // 2. Bound decimal string into NUMERIC(38,18) is degraded by SQLite to REAL -> MUST flag precision_unknown=true
    assert_eq!(r[1].storage_class, "REAL");
    match &r[1].envelope {
        ValueEnvelopeV2::Float64 {
            precision_unknown, ..
        } => assert!(
            *precision_unknown,
            "SQLite REAL must set precision_unknown=true"
        ),
        other => panic!("expected Float64 with precision_unknown=true, got {other:?}"),
    }
    let write_err = ensure_writable_envelope_v2(&r[1].envelope).unwrap_err();
    assert_eq!(write_err.error_code(), ErrorCode::PrecisionLoss);

    // 3. Controlled TEXT affinity fixture preserves all 38 decimal digits losslessly
    assert_eq!(r[2].storage_class, "TEXT");
    assert_eq!(
        r[2].envelope,
        ValueEnvelopeV2::Text {
            text: "99999999999999999999.999999999999999999".into(),
        }
    );
    assert!(ensure_writable_envelope_v2(&r[2].envelope).is_ok());

    // 4. Text, BLOB (truncated preview + exact byte_len), and NULL
    assert_eq!(
        r[3].envelope,
        ValueEnvelopeV2::Text {
            text: "hello".into()
        }
    );
    match &r[4].envelope {
        ValueEnvelopeV2::Blob {
            byte_len,
            preview_hex,
            truncated,
        } => {
            assert_eq!(*byte_len, 48);
            assert_eq!(preview_hex.len(), 64);
            assert!(*truncated);
        }
        other => panic!("expected Blob, got {other:?}"),
    }
    assert_eq!(r[5].envelope, ValueEnvelopeV2::Null { nullable: true });
}
