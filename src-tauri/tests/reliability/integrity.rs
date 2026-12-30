//! Exercise the actual editor transformations, guard and write commands, then observe committed data.
use super::*;
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::{query::*, transaction::*};
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::security::{audit::InMemoryAuditSink, sql_guard::SqlDiagnosticSeverity};

#[derive(serde::Deserialize)]
struct Case {
    verb: String,
    name: String,
    sql: Option<String>,
}

enum Db<'a> {
    Remote(&'a mut Observer),
    Local(rusqlite::Connection),
}
impl Db<'_> {
    async fn execute(&mut self, sql: &str) {
        match self {
            Self::Remote(db) => {
                db.execute(sql).await;
            }
            Self::Local(c) => c.execute_batch(sql).unwrap(),
        }
    }
    async fn count(&mut self, table: &str, predicate: &str) -> i64 {
        let from = format!("{table} WHERE {predicate}");
        match self {
            Self::Remote(db) => db.count(&from).await,
            Self::Local(c) => c
                .query_row(&format!("SELECT COUNT(*) FROM {from}"), [], |r| r.get(0))
                .unwrap(),
        }
    }
}

async fn check(
    engine: &str,
    table: &str,
    registry: &ConnectionRegistry,
    lease: &ConnectionLease,
    mut db: Db<'_>,
) {
    let generated = std::process::Command::new("node")
        .args([
            "--experimental-strip-types",
            "../scripts/sql-write-cases.mjs",
            engine,
            table,
        ])
        .output()
        .unwrap();
    assert!(
        generated.status.success(),
        "{}",
        String::from_utf8_lossy(&generated.stderr)
    );
    let caps = InMemoryCapabilityStore::new();
    let audit = InMemoryAuditSink::new();
    let write = |sql: String, mode| {
        execute_sql_write_with_mode(
            "main",
            registry,
            &caps,
            &audit,
            SqlExecuteWriteRequest {
                conn_id: lease.conn_id.clone(),
                generation: lease.generation.0,
                owner_id: "tab".into(),
                sql,
                write_capability: None,
                confirmed_target_name: None,
            },
            mode,
        )
    };
    let mut seen = std::collections::HashSet::new();
    for line in generated
        .stdout
        .split(|&b| b == b'\n')
        .filter(|l| !l.is_empty())
    {
        let Case { verb, name, sql } = serde_json::from_slice(line).unwrap();
        assert!(seen.insert(format!("{verb}_{name}")));
        db.execute(&format!("DELETE FROM {table} WHERE id>0")).await;
        db.execute(&format!(
            "INSERT INTO {table} VALUES (1,'old'),(2,'other'),(3,'old')"
        ))
        .await;
        let expected = match name.as_str() {
            "selection" | "history" => {
                assert!(sql.is_none());
                0
            }
            _ => {
                let sql = sql.unwrap();
                let analysis = analyze_sql_with_registry(
                    registry,
                    &SqlAnalyzeRequest {
                        conn_id: lease.conn_id.clone(),
                        generation: lease.generation.0,
                        sql: sql.clone(),
                    },
                )
                .unwrap();
                assert!(
                    !analysis
                        .diagnostics
                        .iter()
                        .any(|d| d.severity == SqlDiagnosticSeverity::Error),
                    "{name}"
                );
                assert_eq!(analysis.statements.len(), 1, "{name}");
                let no_where = name == "subquery_missing";
                assert_eq!(analysis.requires_confirmation, no_where, "{name}");
                let result = write(sql, SqlWriteMode::Single).await;
                if no_where {
                    assert_eq!(
                        result.unwrap_err().code,
                        ErrorCode::DangerousSqlConfirmationRequired
                    );
                    0
                } else {
                    assert_eq!(result.unwrap().rows_affected, 1, "{name}");
                    1
                }
            }
        };
        assert_eq!(
            db.count(table, "id IN (1,3) AND payload='old'").await,
            2,
            "{name}"
        );
        let changed = 1 - db.count(table, "id=2 AND payload='other'").await;
        assert_eq!(changed, expected, "{name}");
        if expected == 1 {
            let remaining = db.count(table, "id=2 AND payload='new'").await;
            assert_eq!(remaining, i64::from(verb == "UPDATE"), "{name}");
        }
        eprintln!("DRILL integrity {engine} {verb}_{name} changed={changed} others_unchanged=2");
    }
    assert_eq!(seen.len(), if engine == "mysql" { 34 } else { 28 });

    // Two statements under the threshold each; the combined change must roll back in full.
    db.execute(&format!("DELETE FROM {table} WHERE id>0")).await;
    let values = (1..=101)
        .map(|i| format!("({i},'old')"))
        .collect::<Vec<_>>()
        .join(",");
    db.execute(&format!("INSERT INTO {table} VALUES {values}"))
        .await;
    let first = format!("UPDATE {table} SET payload='new' WHERE id<=100");
    let last = format!("DELETE FROM {table} WHERE id=101");
    let err = write(format!("{first};{last}"), SqlWriteMode::Script)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::SqlWriteBlocked);
    assert_eq!(err.details.unwrap()["rolledBack"], true);
    assert_eq!(db.count(table, "payload='old'").await, 101);
    let tx = SqlTransactionManager::new();
    let session = || SqlTxBaseRequest {
        conn_id: lease.conn_id.clone(),
        generation: lease.generation.0,
        owner_id: "tab".into(),
        write_capability: None,
    };
    let sink = Arc::new(InMemoryAuditSink::new());
    let policy = DefaultMaskingPolicy::new();
    let exec = |sql| {
        tx.exec_in_tx(
            "main",
            registry,
            &caps,
            &policy,
            sink.clone(),
            SqlTxExecRequest {
                conn_id: lease.conn_id.clone(),
                generation: lease.generation.0,
                owner_id: "tab".into(),
                sql,
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
    };
    tx.begin("main", registry, &caps, session()).await.unwrap();
    exec(first).await.unwrap();
    tx.savepoint(
        registry,
        SqlTxSavepointRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            owner_id: "tab".into(),
            name: "safe".into(),
            action: SavepointAction::Create,
        },
    )
    .await
    .unwrap();
    exec(last).await.unwrap();
    let err = tx.commit(registry, session()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::SqlWriteBlocked);
    assert_eq!(err.details.unwrap()["active"], true);
    assert_eq!(db.count(table, "payload='old'").await, 101);
    tx.rollback(SqlTxRollbackRequest {
        conn_id: lease.conn_id.clone(),
        generation: lease.generation.0,
        owner_id: "tab".into(),
        savepoint: Some("safe".into()),
    })
    .await
    .unwrap();
    tx.commit(registry, session()).await.unwrap();
    assert_eq!(db.count(table, "id<=100 AND payload='new'").await, 100);
    assert_eq!(db.count(table, "id=101 AND payload='old'").await, 1);
    if engine == "mysql" {
        db.execute(&format!("ALTER TABLE {table} ENGINE=MyISAM"))
            .await;
        let err = write(
            format!("DELETE FROM {table} WHERE id=101"),
            SqlWriteMode::Single,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::SqlWriteBlocked);
        assert_eq!(db.count(table, "id=101 AND payload='old'").await, 1);
        eprintln!("DRILL integrity mysql non_transactional_blocked=true");
    }
    eprintln!("DRILL integrity {engine} script_rollback=101 manual_block=101 savepoint_commit=100");
}

pub(super) async fn remote(engine: EngineKind, table: &str, db: &mut Observer) {
    let client = Client::connect(engine, database_url(engine)).await;
    let name = if engine == EngineKind::Mysql {
        "mysql"
    } else {
        "postgres"
    };
    check(name, table, &client.registry, &client.lease, Db::Remote(db)).await;
}

#[tokio::test]
#[ignore = "live PostgreSQL + Node 22.6 or newer"]
async fn postgres() {
    with_table(EngineKind::Postgres, Scenario::Integrity).await;
}
#[tokio::test]
#[ignore = "live MySQL + Node 22.6 or newer"]
async fn mysql() {
    with_table(EngineKind::Mysql, Scenario::Integrity).await;
}
#[tokio::test]
#[ignore = "requires Node 22.6 or newer for the editor transformations"]
async fn sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("check.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    let table = format!("rv_drill_{}", Uuid::new_v4().simple());
    db.execute(
        &format!("CREATE TABLE {table}(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)"),
        [],
    )
    .unwrap();
    let registry = ConnectionRegistry::new();
    let driver = SqliteDriver::new();
    driver.register_local_path("dev", path.clone());
    let lease = registry
        .register(
            DriverConnectionConfig {
                conn_id: "dev".into(),
                engine: EngineKind::Sqlite,
                database: path.to_string_lossy().into_owned(),
                read_only: false,
                ..Default::default()
            },
            Arc::new(EngineDriver::Sqlite(driver)),
        )
        .unwrap();
    check("sqlite", &table, &registry, &lease, Db::Local(db)).await;
}
