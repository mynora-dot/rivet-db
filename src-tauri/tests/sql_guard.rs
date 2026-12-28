use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode};
use rivet_db_lib::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardError, SqlGuardRequest,
    StatementKind,
};

fn guard() -> DefaultSqlGuard {
    DefaultSqlGuard
}

#[test]
fn valid_readonly_select_and_cte_select_pass() {
    let g = guard();
    let res = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "WITH top_orders AS (SELECT id, total FROM orders WHERE status = 'PAID') SELECT * FROM top_orders;",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .expect("read-only CTE SELECT should pass");

    assert_eq!(res.statements.len(), 1);
    assert_eq!(res.statements[0].kind, StatementKind::Select);
    assert!(!res.statements[0].is_write);
    assert!(!res.requires_confirmation);
    assert!(res.normalized_sql_hash.starts_with("fnv1a64:"));

    // Same query with different literals produces identical normalized hash (redacted literals)
    let res2 = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "WITH top_orders AS (SELECT id, total FROM orders WHERE status = 'REFUNDED') SELECT * FROM top_orders",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .expect("second SELECT should pass");
    assert_eq!(res.normalized_sql_hash, res2.normalized_sql_hash);
}

#[test]
fn rejects_multi_statement_by_default_even_with_leading_select() {
    let g = guard();
    let err = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "SELECT 1; UPDATE orders SET status = 'SETTLED' WHERE id = 1;",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .unwrap_err();
    assert!(matches!(
        err,
        SqlGuardError::MultiStatementBlocked { count: 2 }
    ));
    let api_err: ApiError = err.into();
    assert_eq!(api_err.code, ErrorCode::MultiStatementBlocked);
}

#[test]
fn rejects_comment_unicode_whitespace_and_mysql_executable_comment_bypasses() {
    let g = guard();

    // Leading Unicode NBSP + ideographic space + block comment before UPDATE
    let err = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "\u{00A0}\u{3000}/* innocent /* nested */ comment */ UPDATE users SET role = 'admin' WHERE id = 1",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .unwrap_err();
    assert!(matches!(err, SqlGuardError::WriteBlocked { .. }));

    // MySQL # line comment hiding leading whitespace before DELETE
    let err = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Mysql,
            sql: "# SELECT 1\nDELETE FROM orders WHERE id = 1",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .unwrap_err();
    assert!(matches!(err, SqlGuardError::WriteBlocked { .. }));

    // MySQL executable conditional comment /*!50000 ... */ rejected fail-closed
    let err = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Mysql,
            sql: "SELECT 1 /*!50000 ; DELETE FROM users */",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .unwrap_err();
    assert!(matches!(err, SqlGuardError::ParseFailed(_)));
    let api_err: ApiError = err.into();
    assert_eq!(api_err.code, ErrorCode::SqlParseFailed);
}

#[test]
fn rejects_write_cte_explain_analyze_call_do_and_prepare_execute_in_readonly() {
    let g = guard();
    let blocked_cases = [
        (
            SqlDialect::Postgres,
            "WITH moved AS (DELETE FROM orders WHERE id = 1 RETURNING *) SELECT * FROM moved",
        ),
        (
            SqlDialect::Postgres,
            "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders",
        ),
        (SqlDialect::Postgres, "EXPLAIN ANALYZE SELECT * FROM orders"),
        (SqlDialect::Postgres, "CALL archive_orders(2026)"),
        (
            SqlDialect::Postgres,
            "DO $$ BEGIN DELETE FROM orders; END $$;",
        ),
        (
            SqlDialect::Postgres,
            "PREPARE p1 AS DELETE FROM orders WHERE id = $1",
        ),
        (SqlDialect::Postgres, "EXECUTE p1(42)"),
        (SqlDialect::Postgres, "COPY orders TO '/tmp/orders.csv' CSV"),
        (SqlDialect::Postgres, "SELECT pg_terminate_backend(12345)"),
        (
            SqlDialect::Postgres,
            "SELECT set_config('transaction_read_only', 'off', false)",
        ),
        (SqlDialect::Postgres, "NOTIFY orders_channel, 'payload'"),
        (SqlDialect::Sqlite, "PRAGMA journal_mode = WAL"),
    ];

    for (dialect, sql) in blocked_cases {
        let err = g
            .analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::ReadOnly,
                allow_multi_statement: false,
            })
            .expect_err(&format!("expected ReadOnly rejection for: {sql}"));
        assert!(
            matches!(err, SqlGuardError::WriteBlocked { .. }),
            "expected WriteBlocked for `{sql}`, got {err:?}"
        );
    }

    // Plain EXPLAIN SELECT (without ANALYZE) IS allowed in ReadOnly mode
    let ok_explain = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "EXPLAIN (FORMAT JSON) SELECT * FROM orders WHERE id = 1",
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .expect("plain EXPLAIN SELECT should be allowed");
    assert_eq!(ok_explain.statements[0].kind, StatementKind::Explain);
    assert!(!ok_explain.statements[0].is_write);
}

#[test]
fn multi_statement_script_analyzes_each_statement_independently_for_dangerous_rules() {
    let g = guard();
    // Statement #1 has NO WHERE; Statement #2 HAS WHERE.
    // Statement #1 must still be flagged as dangerous independently!
    let res = g
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Postgres,
            sql: "DELETE FROM public.orders; SELECT * FROM public.orders WHERE id = 1;",
            mode: SqlExecutionMode::Write,
            allow_multi_statement: true,
        })
        .expect("write mode with allow_multi_statement should return per-statement analysis");

    assert_eq!(res.statements.len(), 2);
    assert!(res.statements[0].is_dangerous);
    assert!(!res.statements[0].has_where);
    assert_eq!(
        res.statements[0].target_objects[0].schema.as_deref(),
        Some("public")
    );
    assert_eq!(res.statements[0].target_objects[0].name, "orders");

    assert!(!res.statements[1].is_dangerous);
    assert!(res.statements[1].has_where);
    assert!(res.requires_confirmation);
}

#[test]
fn fail_closed_on_malformed_or_unknown_sql() {
    let g = guard();
    let malformed = [
        (SqlDialect::Postgres, "SELECT 'unterminated"),
        (SqlDialect::Postgres, "SELECT /* unclosed comment 1"),
        (SqlDialect::Postgres, "DO $$ BEGIN SELECT 1; END"),
        (SqlDialect::Postgres, "SELECT (1 + 2"),
        (SqlDialect::Postgres, "FOOBAR_CUSTOM_CMD something"),
        (SqlDialect::Postgres, "DELETE FROM"),
        (SqlDialect::Postgres, "UPDATE"),
    ];

    for (dialect, sql) in malformed {
        let err = g
            .analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::Ddl,
                allow_multi_statement: false,
            })
            .expect_err(&format!("expected fail-closed parse error for: {sql}"));
        assert!(
            matches!(err, SqlGuardError::ParseFailed(_)),
            "expected ParseFailed for `{sql}`, got {err:?}"
        );
    }
}

#[test]
fn drop_object_variants_extract_exact_target_name_and_require_confirmation() {
    let g = guard();
    let cases = [
        (
            SqlDialect::Postgres,
            "DROP MATERIALIZED VIEW IF EXISTS analytics.mv_sales;",
            Some("analytics"),
            "mv_sales",
        ),
        (
            SqlDialect::Postgres,
            "DROP VIEW public.v_vip_orders;",
            Some("public"),
            "v_vip_orders",
        ),
        (
            SqlDialect::Mysql,
            "DROP INDEX `idx_orders_user` ON `orders`;",
            None,
            "idx_orders_user",
        ),
        (
            SqlDialect::Sqlite,
            "DROP TRIGGER \"trg_orders_bump_version\";",
            None,
            "trg_orders_bump_version",
        ),
        (
            SqlDialect::Postgres,
            "DROP FUNCTION public.calc_total(integer);",
            Some("public"),
            "calc_total",
        ),
        (
            SqlDialect::Mysql,
            "DROP PROCEDURE IF EXISTS `sp_cleanup`;",
            None,
            "sp_cleanup",
        ),
    ];
    for (dialect, sql, expected_schema, expected_name) in cases {
        let res = g
            .analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::Ddl,
                allow_multi_statement: false,
            })
            .unwrap_or_else(|e| panic!("expected valid DDL DROP for `{sql}`, got {e:?}"));
        assert!(
            res.requires_confirmation,
            "DROP must require confirmation: {sql}"
        );
        assert!(res.statements[0].is_ddl);
        assert!(res.statements[0].is_dangerous);
        let tgt = res.target_objects.first().expect("target extracted");
        assert_eq!(
            tgt.schema.as_deref(),
            expected_schema,
            "schema mismatch for {sql}"
        );
        assert_eq!(tgt.name, expected_name, "name mismatch for {sql}");
    }
}
