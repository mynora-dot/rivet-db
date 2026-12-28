//! Single-step the downstream relay until a separate connection sees the write.
//! No parsing of SQL, TLS or database packets and no test hooks in production.
use super::*;
use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::schema::{MigrationPlan, PlannedStatement};
use rivet_db_lib::commands::{data_sync::*, mutation::*, ops::*, query::*, schema::*};
use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
use tokio::time::timeout;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Path {
    Single,
    Script,
    Grid,
    Sync,
    Restore,
    Ddl,
    ConsoleDdl,
}

async fn visible(db: &mut Observer, table: &str, path: Path) -> i64 {
    if !matches!(path, Path::Ddl | Path::ConsoleDdl) {
        return db.count(table).await;
    }
    let sql = format!("SELECT COUNT(*) FROM information_schema.columns WHERE table_name='{table}' AND column_name='rv_added'");
    match db {
        Observer::Pg(c) => sqlx::query_scalar(&sql).fetch_one(c).await.unwrap(),
        Observer::My(c) => sqlx::query_scalar(&sql).fetch_one(c).await.unwrap(),
    }
}

fn grid_request(
    conn_id: String,
    generation: u64,
    owner_id: String,
    target: QualifiedName,
) -> GridCommitRequest {
    let id = ValueEnvelopeV2::Int64 {
        text: "1".into(),
        signed: true,
    };
    GridCommitRequest {
        conn_id,
        generation,
        owner_id,
        table: target,
        primary_key_columns: vec!["id".into()],
        atomic: true,
        write_capability: String::new(),
        changes: vec![RowChange {
            primary_key: vec![KeyValue {
                column: "id".into(),
                value: id.clone(),
            }],
            version_column: None,
            expected_version: None,
            expected_values: vec![],
            edits: vec![
                ColumnEdit {
                    column: "id".into(),
                    value: id,
                },
                ColumnEdit {
                    column: "payload".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "verified".into(),
                    },
                },
            ],
            insert: true,
            delete: false,
        }],
    }
}

pub(super) async fn exercise(engine: EngineKind, table: &str, db: &mut Observer, path: Path) {
    let (relay, client) = routed(engine).await;
    let audit = Arc::new(InMemoryAuditSink::new());
    let caps = InMemoryCapabilityStore::new();
    let policy = DefaultMaskingPolicy::new();
    let files = ScopedFileRegistry::new();
    let plans = DdlPlanStore::new();
    let generation = client.lease.generation.0;
    let conn_id = client.lease.conn_id.clone();
    let owner_id = "drill".to_string();
    let target = QualifiedName {
        name: table.to_owned(),
        schema: None,
    };
    let insert = format!("INSERT INTO {table} VALUES (1,'verified')");
    let alter = format!("ALTER TABLE {table} ADD COLUMN rv_added INT");
    let source = format!("{table}_src");
    let plan_id = Uuid::new_v4().to_string();
    if path == Path::Sync {
        db.execute(&format!(
            "CREATE TABLE {source} (id BIGINT PRIMARY KEY, payload VARCHAR(96) NOT NULL)"
        ))
        .await;
        db.execute(&format!("INSERT INTO {source} VALUES (1,'verified')"))
            .await;
    }
    let pending = audit.clone();
    relay.gate.hold(move || !pending.records().is_empty());
    let run = async {
        let write = async {
            match path {
                Path::Single | Path::Script | Path::ConsoleDdl => {
                    let (sql, mode) = match path {
                        Path::Script => (
                            format!("{insert}; UPDATE {table} SET payload='verified2' WHERE id=1;"),
                            SqlWriteMode::Script,
                        ),
                        Path::ConsoleDdl => (alter, SqlWriteMode::Single),
                        _ => (insert, SqlWriteMode::Single),
                    };
                    execute_sql_write_with_mode(
                        "main",
                        &client.registry,
                        &caps,
                        audit.as_ref(),
                        SqlExecuteWriteRequest {
                            conn_id,
                            generation,
                            owner_id,
                            sql,
                            write_capability: None,
                            confirmed_target_name: Some(table.into()),
                        },
                        mode,
                    )
                    .await?;
                }
                Path::Grid => {
                    let driver = client.registry.driver_for_lease(&client.lease)?;
                    execute_remote_grid_commit(
                        "main",
                        engine,
                        false,
                        driver.as_ref(),
                        &caps,
                        audit.as_ref(),
                        grid_request(conn_id, generation, owner_id, target),
                    )
                    .await?;
                }
                Path::Restore => {
                    let root = client.dir.path();
                    fs::write(root.join("recover.sql"), format!("{insert};")).unwrap();
                    let source_handle = files.register_for_purpose_under(
                        root,
                        "recover.sql".as_ref(),
                        ScopedFilePurpose::ImportSource,
                    )?;
                    execute_restore_with_stores(
                        "main",
                        &client.registry,
                        &caps,
                        audit.as_ref(),
                        &files,
                        &client.tasks,
                        RestoreExecuteRequest {
                            task_id: None,
                            conn_id,
                            generation,
                            owner_id,
                            source_handle,
                            write_capability: None,
                            confirmed_target_name: None,
                        },
                    )
                    .await?;
                }
                Path::Sync => {
                    let source_table = QualifiedName {
                        name: source.clone(),
                        schema: None,
                    };
                    let preview = preview_data_diff_with_stores(
                        &client.registry,
                        &policy,
                        DataDiffPreviewRequest {
                            source_conn_id: conn_id.clone(),
                            source_generation: generation,
                            source_table: source_table.clone(),
                            target_conn_id: conn_id.clone(),
                            target_generation: generation,
                            target_table: target.clone(),
                            owner_id: owner_id.clone(),
                            key_columns: vec!["id".into()],
                            column_mappings: vec![],
                            max_rows: None,
                            sample_limit: None,
                        },
                    )
                    .await?;
                    assert_eq!(preview.insert_count, 1);
                    execute_data_sync_with_stores(
                        "main",
                        &client.registry,
                        &caps,
                        &policy,
                        audit.as_ref(),
                        &client.tasks,
                        DataSyncExecuteRequest {
                            task_id: None,
                            revision: preview.revision,
                            source_conn_id: conn_id.clone(),
                            source_generation: generation,
                            source_table,
                            target_conn_id: conn_id,
                            target_generation: generation,
                            target_table: target,
                            owner_id,
                            mode: DataSyncMode::MigrateAppend,
                            key_columns: preview.key_columns,
                            column_mappings: preview.mapped_columns,
                            truncate_target_first: false,
                            mask_mode: ExportMaskMode::Masked,
                            source_write_capability: None,
                            target_write_capability: None,
                            confirmed_target_name: None,
                            max_rows: None,
                        },
                    )
                    .await?;
                }
                Path::Ddl => {
                    plans.store(StoredDdlPlan {
                        plan: MigrationPlan {
                            plan_id: plan_id.clone(),
                            source_engine: engine,
                            target_engine: engine,
                            executable: true,
                            dry_run: true,
                            conn_id: Some(conn_id.clone()),
                            generation: Some(generation),
                            schema_hash: None,
                            ttl_seconds: 600,
                            expires_at_epoch_ms: None,
                            diff_summary: vec![],
                            warnings: vec![],
                            statements: vec![PlannedStatement {
                                sql: alter,
                                destructive: false,
                                requires_confirmation: false,
                                commented_out: false,
                                lock_impact: String::new(),
                            }],
                        },
                        conn_id: conn_id.clone(),
                        generation,
                        table: target,
                        schema_hash: None,
                        created_at: Instant::now(),
                    });
                    execute_ddl_async(
                        "main",
                        &client.registry,
                        &plans,
                        &caps,
                        audit.as_ref(),
                        DdlExecuteRequest {
                            plan_id: plan_id.clone(),
                            conn_id,
                            generation,
                            owner_id,
                            dry_run: false,
                            write_capability: None,
                            confirmed_table_name: None,
                        },
                    )
                    .await?;
                }
            }
            Ok::<(), ApiError>(())
        };
        tokio::pin!(write);
        assert_eq!(visible(db, table, path).await, 0);
        let until_visible = async {
            loop {
                relay.gate.wait().await;
                if visible(db, table, path).await == 1 {
                    break;
                }
                relay.gate.pass_one();
            }
        };
        tokio::select! {
            result = &mut write => panic!("{engine:?}/{path:?} returned before fault: {result:?}"),
            result = timeout(Duration::from_secs(20),until_visible) => result.unwrap(),
        }
        // Disconnect before the held response can reach the application.
        relay.online(false).await;
        let err = timeout(Duration::from_secs(3), &mut write)
            .await
            .unwrap()
            .unwrap_err();
        relay.gate.release();
        relay.online(true).await;
        assert_eq!(err.code, ErrorCode::CommitOutcomeUnknown, "{err:?}");
        let info = err.details.unwrap();
        let implicit = engine == EngineKind::Mysql && matches!(path, Path::Ddl | Path::ConsoleDdl);
        assert_eq!(
            info["phase"],
            if implicit { "implicitDdl" } else { "commit" }
        );
        if path == Path::ConsoleDdl {
            assert_eq!(info["isDdl"], true);
        }
        assert_eq!(info["retryable"], false);
        assert_eq!(info["generation"], generation);
        assert_eq!(audit.records().len(), 1);
        assert_eq!(audit.records()[0].status, AuditStatus::Pending);
        assert_eq!(info["auditIds"][0], audit.records()[0].audit_id);
        assert!(!plans.contains_plan(&plan_id));
        assert!(client.tasks.list_active(None).is_empty());
        assert_eq!(visible(db, table, path).await, 1);
        if !matches!(path, Path::Ddl | Path::ConsoleDdl) {
            let payload = if path == Path::Script {
                "verified2"
            } else {
                "verified"
            };
            assert_eq!(
                db.count(&format!("{table} WHERE id=1 AND payload='{payload}'"))
                    .await,
                1
            );
        }
        assert_eq!(
            client
                .export("SELECT 1 AS id".into(), &Uuid::new_v4().to_string())
                .await
                .unwrap()
                .rows_written,
            1
        );
        if path == Path::Grid {
            let driver = client.registry.driver_for_lease(&client.lease).unwrap();
            let mut request = grid_request(
                client.lease.conn_id.clone(),
                generation,
                "fresh".into(),
                QualifiedName {
                    name: table.into(),
                    schema: None,
                },
            );
            // The first change is valid. The second is a duplicate. Require
            // confirmed rollback of the first before reporting an atomic conflict.
            let mut fresh = request.changes[0].clone();
            let id = ValueEnvelopeV2::Int64 {
                text: "2".into(),
                signed: true,
            };
            fresh.primary_key[0].value = id.clone();
            fresh.edits[0].value = id;
            request.changes.insert(0, fresh);
            let result = execute_remote_grid_commit(
                "main",
                engine,
                false,
                driver.as_ref(),
                &caps,
                audit.as_ref(),
                request,
            )
            .await
            .unwrap();
            assert_eq!(result.committed, 0);
            assert_eq!(result.conflicts[0].reason, ConflictReason::DuplicateKey);
            assert_eq!(audit.records()[1].status, AuditStatus::Failed);
            assert_eq!(db.count(table).await, 1);
        }
        eprintln!("DRILL {engine:?} {path:?} visible=0->1->1 audit=pending retryable=false phase={} recovered=true",info["phase"]);
    };
    use futures_util::FutureExt;
    let result = std::panic::AssertUnwindSafe(run).catch_unwind().await;
    if path == Path::Sync {
        db.execute(&format!("DROP TABLE {source}")).await;
    }
    if let Err(e) = result {
        std::panic::resume_unwind(e);
    }
}

macro_rules! run_case {
    ($name:ident, $path:ident) => {
        #[tokio::test]
        #[ignore = "requires both isolated live databases"]
        async fn $name() {
            for engine in [EngineKind::Postgres, EngineKind::Mysql] {
                with_table(engine, Scenario::Write(Path::$path)).await;
            }
        }
    };
}
run_case!(single, Single);
run_case!(script, Script);
run_case!(grid, Grid);
run_case!(sync, Sync);
run_case!(restore, Restore);
run_case!(ddl, Ddl);
run_case!(console_ddl, ConsoleDdl);

#[tokio::test]
#[ignore = "live SQL: distinguish not sent, rejected and committed despite audit failure"]
async fn explicit_outcomes() {
    for engine in [EngineKind::Postgres, EngineKind::Mysql] {
        with_table(engine, Scenario::Explicit).await;
    }
}

pub(super) async fn explicit(engine: EngineKind, table: &str, db: &mut Observer) {
    use rivet_db_lib::commands::transaction::*;
    let (relay, client) = routed(engine).await;
    let manager = SqlTransactionManager::new();
    let caps = InMemoryCapabilityStore::new();
    let policy = DefaultMaskingPolicy::new();
    let audit = Arc::new(InMemoryAuditSink::new());
    let base = SqlTxBaseRequest {
        conn_id: client.lease.conn_id.clone(),
        generation: client.lease.generation.0,
        owner_id: "explicit".into(),
        write_capability: None,
    };
    let begin = || manager.begin("main", &client.registry, &caps, base.clone());
    let commit = || manager.commit(&client.registry, base.clone());
    let insert = |id| {
        manager.exec_in_tx(
            "main",
            &client.registry,
            &caps,
            &policy,
            audit.clone(),
            SqlTxExecRequest {
                conn_id: base.conn_id.clone(),
                generation: base.generation,
                owner_id: base.owner_id.clone(),
                sql: format!("INSERT INTO {table} VALUES ({id},'unique')"),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
    };
    if engine == EngineKind::Postgres {
        db.execute(&format!(
            "ALTER TABLE {table} ADD UNIQUE(payload) DEFERRABLE INITIALLY DEFERRED"
        ))
        .await;
        begin().await.unwrap();
        insert(1).await.unwrap();
        relay.gate.hold(|| true);
        let err = timeout(Duration::from_secs(6), commit())
            .await
            .unwrap()
            .unwrap_err();
        relay.gate.release();
        assert_eq!(err.details.unwrap()["outcome"], "notSent");
        assert!(manager.list_active_transactions(None).is_empty());
        assert_eq!(db.count(table).await, 0);
        assert_eq!(audit.records()[0].status, AuditStatus::Pending);
        begin().await.unwrap();
        insert(1).await.unwrap();
        assert!(insert(1).await.is_err());
        assert_eq!(commit().await.unwrap_err().details.unwrap()["active"], true);
        manager
            .rollback(SqlTxRollbackRequest {
                conn_id: base.conn_id.clone(),
                generation: base.generation,
                owner_id: base.owner_id.clone(),
                savepoint: None,
            })
            .await
            .unwrap();
        assert_eq!(audit.records()[1].status, AuditStatus::Compensated);
        begin().await.unwrap();
        insert(1).await.unwrap();
        insert(2).await.unwrap();
        let err = commit().await.unwrap_err();
        assert_eq!(err.details.unwrap()["outcome"], "rejected");
        assert!(audit.records()[3..]
            .iter()
            .all(|r| r.status == AuditStatus::Failed));
        assert_eq!(db.count(table).await, 0);
        eprintln!(
            "DRILL PG precheck notSent, aborted rollback, deferred constraint rejected: 0 rows"
        );
    }
    begin().await.unwrap();
    let id = insert(1).await.unwrap().audit_id.unwrap();
    audit.set_fail_writes(true);
    let err = commit().await.unwrap_err();
    assert_eq!(err.code, ErrorCode::AuditWriteFailed);
    let info = err.details.unwrap();
    assert_eq!(info["outcome"], "committed");
    assert_eq!(info["auditIds"][0], id);
    assert_eq!(info["retryable"], false);
    assert_eq!(db.count(table).await, 1);
    assert_eq!(audit.records().last().unwrap().status, AuditStatus::Pending);
    assert!(manager.list_active_transactions(None).is_empty());
    eprintln!("DRILL {engine:?} outcome=committed audit_write_failed rows=1");
}
