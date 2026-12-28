use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::commands::mutation::{
    build_optimistic_row_sql, execute_grid_commit, ArcInMemoryGridBackend, ColumnEdit,
    ConflictReason, ExpectedColumnValue, GridCommitRequest, KeyValue, RowChange,
};
use rivet_db_lib::drivers::ConnectionGeneration;
use rivet_db_lib::security::audit::InMemoryAuditSink;
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::sql_guard::QualifiedName;
use std::collections::BTreeMap;
use std::time::Duration;

fn issue_grid_cap(store: &InMemoryCapabilityStore) -> String {
    store
        .issue(UnlockRequest {
            conn_id: "prod-pg-1".into(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-orders".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                grid_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "reconcile stuck orders".into(),
            ticket: "INC-2026-4410".into(),
            reauth_token: ReauthToken::new("verified-reauth"),
        })
        .unwrap()
        .token_id
}

fn seed_order(
    backend: &ArcInMemoryGridBackend,
    tenant: &str,
    order_id: &str,
    status: &str,
    ver: &str,
) {
    let mut cols = BTreeMap::new();
    let t_val = ValueEnvelopeV2::Text {
        text: tenant.into(),
    };
    let o_val = ValueEnvelopeV2::Int64 {
        text: order_id.into(),
        signed: true,
    };
    cols.insert("tenant_id".into(), t_val.clone());
    cols.insert("order_id".into(), o_val.clone());
    cols.insert(
        "status".into(),
        ValueEnvelopeV2::Text {
            text: status.into(),
        },
    );
    cols.insert(
        "version".into(),
        ValueEnvelopeV2::Int64 {
            text: ver.into(),
            signed: true,
        },
    );
    let pk_key = format!(
        "order_id={}|tenant_id={}",
        serde_json::to_string(&o_val).unwrap(),
        serde_json::to_string(&t_val).unwrap()
    );
    backend.seed_row("public.orders", &pk_key, cols);
}

#[test]
fn concurrent_writers_never_silently_overwrite_and_atomic_rolls_back_all_on_conflict() {
    let cap_store = InMemoryCapabilityStore::new();
    let audit = InMemoryAuditSink::new();
    let backend = ArcInMemoryGridBackend::new();

    seed_order(&backend, "acme", "1871549203847192576", "PENDING", "1");
    seed_order(&backend, "acme", "1871549203847192577", "PENDING", "1");

    let token = issue_grid_cap(&cap_store);
    let pk1 = vec![
        KeyValue {
            column: "tenant_id".into(),
            value: ValueEnvelopeV2::Text {
                text: "acme".into(),
            },
        },
        KeyValue {
            column: "order_id".into(),
            value: ValueEnvelopeV2::Int64 {
                text: "1871549203847192576".into(),
                signed: true,
            },
        },
    ];
    let pk2 = vec![
        KeyValue {
            column: "tenant_id".into(),
            value: ValueEnvelopeV2::Text {
                text: "acme".into(),
            },
        },
        KeyValue {
            column: "order_id".into(),
            value: ValueEnvelopeV2::Int64 {
                text: "1871549203847192577".into(),
                signed: true,
            },
        },
    ];

    // Writer A commits order #1: status PENDING -> PAID, version 1 -> 2
    let res_a = execute_grid_commit(
        "main",
        &cap_store,
        &audit,
        &backend,
        GridCommitRequest {
            conn_id: "prod-pg-1".into(),
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            primary_key_columns: vec!["tenant_id".into(), "order_id".into()],
            changes: vec![RowChange {
                primary_key: pk1.clone(),
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "status".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "PAID".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "2".into(),
                            signed: true,
                        },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: token.clone(),
        },
    )
    .expect("writer A commit should succeed");
    assert_eq!(res_a.committed, 1);
    assert!(res_a.conflicts.is_empty());
    assert_eq!(audit.records().len(), 1);

    // Writer B attempts atomic batch modifying BOTH order #2 (clean) and order #1 (stale version 1)
    let res_b = execute_grid_commit(
        "main",
        &cap_store,
        &audit,
        &backend,
        GridCommitRequest {
            conn_id: "prod-pg-1".into(),
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            primary_key_columns: vec!["tenant_id".into(), "order_id".into()],
            changes: vec![
                RowChange {
                    primary_key: pk2.clone(),
                    version_column: None,
                    expected_version: None,
                    expected_values: vec![ExpectedColumnValue {
                        column: "status".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "PENDING".into(),
                        },
                    }],
                    edits: vec![ColumnEdit {
                        column: "status".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "CANCELLED".into(),
                        },
                    }],
                    delete: false,
                    insert: false,
                },
                RowChange {
                    primary_key: pk1.clone(),
                    version_column: Some("version".into()),
                    expected_version: Some(ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    }),
                    expected_values: vec![],
                    edits: vec![ColumnEdit {
                        column: "status".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "REFUNDED".into(),
                        },
                    }],
                    delete: false,
                    insert: false,
                },
            ],
            atomic: true,
            write_capability: token,
        },
    )
    .expect("writer B returns structured conflict rather than crashing");

    // Atomic rollback: 0 committed, 1 VersionMismatch conflict, and order #2 remains PENDING!
    assert_eq!(res_b.committed, 0);
    assert_eq!(res_b.conflicts.len(), 1);
    assert_eq!(res_b.conflicts[0].reason, ConflictReason::VersionMismatch);

    let pk2_key = format!(
        "order_id={}|tenant_id={}",
        serde_json::to_string(&pk2[1].value).unwrap(),
        serde_json::to_string(&pk2[0].value).unwrap()
    );
    assert_eq!(
        backend
            .get_row("public.orders", &pk2_key)
            .unwrap()
            .get("status"),
        Some(&ValueEnvelopeV2::Text {
            text: "PENDING".into()
        }),
        "atomic=true must roll back earlier row when a later row conflicts"
    );
}

#[test]
fn grid_commit_rejects_incomplete_composite_pk_precision_unknown_and_audit_failure() {
    let cap_store = InMemoryCapabilityStore::new();
    let audit = InMemoryAuditSink::new();
    let backend = ArcInMemoryGridBackend::new();
    let token = issue_grid_cap(&cap_store);

    seed_order(&backend, "acme", "1", "PENDING", "1");

    // 1. Incomplete composite PK rejected -> INVALID_REQUEST
    let incomplete_pk = execute_grid_commit(
        "main",
        &cap_store,
        &audit,
        &backend,
        GridCommitRequest {
            conn_id: "prod-pg-1".into(),
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            primary_key_columns: vec!["tenant_id".into(), "order_id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "tenant_id".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "acme".into(),
                    },
                }],
                version_column: None,
                expected_version: None,
                expected_values: vec![ExpectedColumnValue {
                    column: "status".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "PENDING".into(),
                    },
                }],
                edits: vec![ColumnEdit {
                    column: "status".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "PAID".into(),
                    },
                }],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: token.clone(),
        },
    )
    .unwrap_err();
    assert_eq!(incomplete_pk.code, ErrorCode::InvalidRequest);

    // 2. precision_unknown = true value in edit rejected -> PRECISION_LOSS
    let lossy = build_optimistic_row_sql(
        &QualifiedName {
            schema: Some("public".into()),
            name: "orders".into(),
        },
        &RowChange {
            primary_key: vec![KeyValue {
                column: "id".into(),
                value: ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                },
            }],
            version_column: None,
            expected_version: None,
            expected_values: vec![ExpectedColumnValue {
                column: "amount".into(),
                value: ValueEnvelopeV2::Null { nullable: true },
            }],
            edits: vec![ColumnEdit {
                column: "amount".into(),
                value: ValueEnvelopeV2::Float64 {
                    text: "12.34".into(),
                    special: None,
                    precision_unknown: true,
                },
            }],
            delete: false,
            insert: false,
        },
    )
    .unwrap_err();
    assert_eq!(lossy.code, ErrorCode::PrecisionLoss);

    // 3. Failing AuditSink blocks write with AUDIT_WRITE_FAILED before touching DB
    audit.set_fail_writes(true);
    let audit_err = execute_grid_commit(
        "main",
        &cap_store,
        &audit,
        &backend,
        GridCommitRequest {
            conn_id: "prod-pg-1".into(),
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            primary_key_columns: vec!["tenant_id".into(), "order_id".into()],
            changes: vec![RowChange {
                primary_key: vec![
                    KeyValue {
                        column: "tenant_id".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "acme".into(),
                        },
                    },
                    KeyValue {
                        column: "order_id".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "1".into(),
                            signed: true,
                        },
                    },
                ],
                version_column: None,
                expected_version: None,
                expected_values: vec![ExpectedColumnValue {
                    column: "status".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "PENDING".into(),
                    },
                }],
                edits: vec![ColumnEdit {
                    column: "status".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "PAID".into(),
                    },
                }],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: token,
        },
    )
    .unwrap_err();
    assert_eq!(audit_err.code, ErrorCode::AuditWriteFailed);
}

#[test]
fn interleaved_in_memory_transactions_never_lose_updates_and_sqlite_grid_backend_seals_aead_audit()
{
    use rivet_db_lib::commands::mutation::{GridTxBackend, SqliteGridTxBackend};
    use rivet_db_lib::drivers::ConnectionLease;
    use rivet_db_lib::security::audit::{open_audit_payload, EncryptedPayload};
    use rivet_db_lib::storage::audit_store::SqliteAuditStore;
    use rusqlite::Connection;
    use tempfile::tempdir;

    // 1. Interleaved overlapping transactions on ArcInMemoryGridBackend MUST NOT lose updates!
    let mem = ArcInMemoryGridBackend::new();
    seed_order(&mem, "acme", "100", "PENDING", "1");
    let lease = ConnectionLease {
        conn_id: "prod-pg-1".into(),
        generation: ConnectionGeneration(1),
    };
    let table = QualifiedName {
        schema: Some("public".into()),
        name: "orders".into(),
    };
    let pk = vec![
        KeyValue {
            column: "tenant_id".into(),
            value: ValueEnvelopeV2::Text {
                text: "acme".into(),
            },
        },
        KeyValue {
            column: "order_id".into(),
            value: ValueEnvelopeV2::Int64 {
                text: "100".into(),
                signed: true,
            },
        },
    ];
    let change_a = RowChange {
        primary_key: pk.clone(),
        version_column: Some("version".into()),
        expected_version: Some(ValueEnvelopeV2::Int64 {
            text: "1".into(),
            signed: true,
        }),
        expected_values: vec![],
        edits: vec![
            ColumnEdit {
                column: "status".into(),
                value: ValueEnvelopeV2::Text {
                    text: "PAID_BY_TX1".into(),
                },
            },
            ColumnEdit {
                column: "version".into(),
                value: ValueEnvelopeV2::Int64 {
                    text: "2".into(),
                    signed: true,
                },
            },
        ],
        delete: false,
        insert: false,
    };
    let change_b = RowChange {
        edits: vec![
            ColumnEdit {
                column: "status".into(),
                value: ValueEnvelopeV2::Text {
                    text: "CANCELLED_BY_TX2".into(),
                },
            },
            ColumnEdit {
                column: "version".into(),
                value: ValueEnvelopeV2::Int64 {
                    text: "2".into(),
                    signed: true,
                },
            },
        ],
        ..change_a.clone()
    };

    let mut tx1 = mem.begin_tx(&lease).unwrap();
    let mut tx2 = mem.begin_tx(&lease).unwrap();
    tx1.apply_row(&table, &change_a).unwrap();
    tx2.apply_row(&table, &change_b).unwrap();

    tx1.commit().expect("first overlapping tx commits");
    let err2 = tx2
        .commit()
        .expect_err("second overlapping tx MUST fail with Conflict instead of losing tx1 update");
    assert_eq!(err2.code, ErrorCode::Conflict);

    let pk_key = format!(
        "order_id={}|tenant_id={}",
        serde_json::to_string(&pk[1].value).unwrap(),
        serde_json::to_string(&pk[0].value).unwrap()
    );
    assert_eq!(
        mem.get_row("public.orders", &pk_key).unwrap().get("status"),
        Some(&ValueEnvelopeV2::Text {
            text: "PAID_BY_TX1".into()
        })
    );

    // 2. Real SqliteGridTxBackend + SqliteAuditStore end-to-end AEAD encryption & status lifecycle
    let dir = tempdir().unwrap();
    let data_db = dir.path().join("orders.db");
    let meta_db = dir.path().join("rivet_meta.db");

    {
        let conn = Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE orders (
                id INTEGER PRIMARY KEY,
                customer_email TEXT NOT NULL,
                status TEXT NOT NULL,
                version INTEGER NOT NULL
            );
            INSERT INTO orders VALUES (1871549203847192576, 'vip.secret@acme.cn', 'PENDING', 1);",
        )
        .unwrap();
    }

    let saved_conn_id = {
        use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
        let meta = MetaStore::open(&meta_db).unwrap();
        meta.insert_connection(NewConnectionRecord {
            name: "SQLite Orders".into(),
            engine: rivet_db_lib::drivers::EngineKind::Sqlite,
            environment: Environment::Prod,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: true,
        })
        .unwrap()
        .id
    };
    let cap_store = InMemoryCapabilityStore::new();
    let token = cap_store
        .issue(UnlockRequest {
            conn_id: saved_conn_id.clone(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-orders".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                grid_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "reconcile sqlite orders".into(),
            ticket: "INC-2026-4411".into(),
            reauth_token: ReauthToken::new("verified-reauth"),
        })
        .unwrap()
        .token_id;
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let sqlite_backend = SqliteGridTxBackend::new(&data_db);

    let commit_ok = execute_grid_commit(
        "main",
        &cap_store,
        &audit_store,
        &sqlite_backend,
        GridCommitRequest {
            conn_id: saved_conn_id.clone(),
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1871549203847192576".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "status".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "SETTLED_SECRET_EDIT".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "2".into(),
                            signed: true,
                        },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: token.clone(),
        },
    )
    .expect("real SQLite optimistic commit should succeed");
    assert_eq!(commit_ok.committed, 1);
    assert!(commit_ok.conflicts.is_empty());

    // Verify SQLite table actually updated
    {
        let conn = Connection::open(&data_db).unwrap();
        let (st, ver): (String, i64) = conn
            .query_row(
                "SELECT status, version FROM orders WHERE id = 1871549203847192576",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(st, "SETTLED_SECRET_EDIT");
        assert_eq!(ver, 2);
    }

    // Verify audit_records has status='committed' AND genuine RVAE0002 AEAD ciphertext (zero plaintext!)
    assert_eq!(
        audit_store
            .record_status(&commit_ok.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );
    let (before_ct, after_ct, key_ref) = audit_store
        .read_ciphertexts(&commit_ok.audit_id)
        .unwrap()
        .unwrap();
    let before_ct = before_ct.expect("before ciphertext present");
    let after_ct = after_ct.expect("after ciphertext present");
    let key_ref = key_ref.expect("key_ref present");
    assert_eq!(&before_ct[..8], b"RVAE0002");
    assert_eq!(&after_ct[..8], b"RVAE0002");

    // Raw audit DB bytes on disk MUST NOT contain plaintext edit value!
    let meta_disk = std::fs::read(&meta_db).unwrap();
    assert!(!String::from_utf8_lossy(&meta_disk).contains("SETTLED_SECRET_EDIT"));

    // Decrypting with store key recovers original JSON cleanly
    let opened = open_audit_payload(
        &EncryptedPayload {
            key_ref,
            ciphertext: after_ct,
        },
        audit_store.key_material(),
    )
    .unwrap();
    assert!(String::from_utf8_lossy(&opened).contains("SETTLED_SECRET_EDIT"));

    // Stale version conflict on real SQLite rolls back & marks audit record status='failed'
    let conflict_res = execute_grid_commit(
        "main",
        &cap_store,
        &audit_store,
        &sqlite_backend,
        GridCommitRequest {
            conn_id: saved_conn_id,
            generation: 1,
            owner_id: "tab-orders".into(),
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1871549203847192576".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![ColumnEdit {
                    column: "status".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "OVERWRITE_ATTEMPT".into(),
                    },
                }],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: token,
        },
    )
    .expect("conflict returns structured result");
    assert_eq!(conflict_res.committed, 0);
    assert_eq!(conflict_res.conflicts.len(), 1);
    assert_eq!(
        conflict_res.conflicts[0].reason,
        ConflictReason::VersionMismatch
    );
    assert_eq!(
        audit_store
            .record_status(&conflict_res.audit_id)
            .unwrap()
            .as_deref(),
        Some("failed")
    );
}

#[test]
fn r2_01_stale_pk_never_modifies_multiple_rows_and_r2_02_two_threads_auto_advance_version() {
    use rivet_db_lib::commands::mutation::SqliteGridTxBackend;
    use rivet_db_lib::storage::audit_store::SqliteAuditStore;
    use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
    use rusqlite::Connection;
    use std::sync::{Arc, Barrier};
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("r2_grid.db");
    let meta_db = dir.path().join("r2_meta.db");

    {
        let conn = Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE pairs (
                a INTEGER NOT NULL,
                b INTEGER NOT NULL,
                val TEXT NOT NULL,
                version INTEGER NOT NULL,
                PRIMARY KEY (a, b)
            );
            INSERT INTO pairs VALUES (1, 1, 'before', 1);
            INSERT INTO pairs VALUES (1, 2, 'before', 1);
            CREATE TABLE items (
                id INTEGER PRIMARY KEY,
                status TEXT NOT NULL,
                version INTEGER NOT NULL
            );
            INSERT INTO items VALUES (1, 'PENDING', 1);",
        )
        .unwrap();
    }

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved_id = meta
        .ensure_connection_with_id(
            "r2-sqlite",
            NewConnectionRecord {
                name: "R2 Grid".into(),
                engine: rivet_db_lib::drivers::EngineKind::Sqlite,
                environment: Environment::Prod,
                group_name: None,
                default_schema: None,
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: true,
            },
        )
        .unwrap()
        .id;

    let cap_store = Arc::new(InMemoryCapabilityStore::new());
    let token = cap_store
        .issue(UnlockRequest {
            conn_id: saved_id.clone(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-r2".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                grid_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "r2 concurrency test".into(),
            ticket: "CHG-2026-R2".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap()
        .token_id;
    let audit_store = Arc::new(SqliteAuditStore::open(&meta_db, 30).unwrap());
    let backend = Arc::new(SqliteGridTxBackend::new(&data_db));

    // R2-01: Stale single-column PK on composite-PK table (a, b) with atomic=false MUST fail and modify 0 rows!
    let stale_err = execute_grid_commit(
        "main",
        cap_store.as_ref(),
        audit_store.as_ref(),
        backend.as_ref(),
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-r2".into(),
            table: QualifiedName {
                schema: None,
                name: "pairs".into(),
            },
            primary_key_columns: vec!["a".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "a".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![ColumnEdit {
                    column: "val".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "after".into(),
                    },
                }],
                delete: false,
                insert: false,
            }],
            atomic: false,
            write_capability: token.clone(),
        },
    )
    .unwrap_err();
    assert_eq!(stale_err.code, ErrorCode::Conflict);

    // Confirm BOTH rows in `pairs` remain untouched ('before')!
    {
        let conn = Connection::open(&data_db).unwrap();
        let mut stmt = conn
            .prepare("SELECT a, b, val FROM pairs ORDER BY a, b")
            .unwrap();
        let rows: Vec<(i64, i64, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            rows,
            vec![(1, 1, "before".into()), (1, 2, "before".into())],
            "stale PK MUST NOT modify any row!"
        );
    }

    // R2-02: Two concurrent threads starting at version=1 WITHOUT explicit version edit!
    // Exactly 1 thread commits (advancing version 1 -> 2 atomically) and the other gets VersionMismatch!
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for worker_idx in 0..2 {
        let cap_ref = Arc::clone(&cap_store);
        let audit_ref = Arc::clone(&audit_store);
        let backend_ref = Arc::clone(&backend);
        let barrier_ref = Arc::clone(&barrier);
        let cid = saved_id.clone();
        let tok = token.clone();
        handles.push(std::thread::spawn(move || {
            barrier_ref.wait();
            execute_grid_commit(
                "main",
                cap_ref.as_ref(),
                audit_ref.as_ref(),
                backend_ref.as_ref(),
                GridCommitRequest {
                    conn_id: cid,
                    generation: 1,
                    owner_id: "tab-r2".into(),
                    table: QualifiedName {
                        schema: None,
                        name: "items".into(),
                    },
                    primary_key_columns: vec!["id".into()],
                    changes: vec![RowChange {
                        primary_key: vec![KeyValue {
                            column: "id".into(),
                            value: ValueEnvelopeV2::Int64 {
                                text: "1".into(),
                                signed: true,
                            },
                        }],
                        version_column: Some("version".into()),
                        expected_version: Some(ValueEnvelopeV2::Int64 {
                            text: "1".into(),
                            signed: true,
                        }),
                        expected_values: vec![],
                        edits: vec![ColumnEdit {
                            column: "status".into(),
                            value: ValueEnvelopeV2::Text {
                                text: format!("WRITER_{worker_idx}"),
                            },
                        }],
                        delete: false,
                        insert: false,
                    }],
                    atomic: true,
                    write_capability: tok,
                },
            )
            .expect("concurrent commit returns structured CommitResult")
        }));
    }

    let r1 = handles.remove(0).join().unwrap();
    let r2 = handles.remove(0).join().unwrap();
    assert_eq!(
        r1.committed + r2.committed,
        1,
        "exactly 1 concurrent writer may succeed (no lost update!)"
    );
    assert_eq!(
        r1.conflicts.len() + r2.conflicts.len(),
        1,
        "second concurrent writer MUST observe VersionMismatch conflict"
    );

    let conn = Connection::open(&data_db).unwrap();
    let final_ver: i64 = conn
        .query_row("SELECT version FROM items WHERE id = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        final_ver, 2,
        "backend MUST automatically increment integer version_column to 2"
    );
}

#[test]
fn p0_a_rejects_text_version_bypass_and_allows_dev_writable_commit() {
    use rivet_db_lib::commands::mutation::{execute_grid_commit_with_policy, SqliteGridTxBackend};
    use rivet_db_lib::storage::audit_store::SqliteAuditStore;
    use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
    use rusqlite::Connection;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("p0a_grid.db");
    let meta_db = dir.path().join("p0a_meta.db");

    {
        let conn = Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                version INTEGER NOT NULL
            );
            INSERT INTO users VALUES (1, 'Initial', 1);",
        )
        .unwrap();
    }

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved_id = meta
        .ensure_connection_with_id(
            "p0a-dev-sqlite",
            NewConnectionRecord {
                name: "P0-A DEV".into(),
                engine: rivet_db_lib::drivers::EngineKind::Sqlite,
                environment: Environment::Dev,
                group_name: None,
                default_schema: None,
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: false,
            },
        )
        .unwrap()
        .id;

    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let backend = SqliteGridTxBackend::new(&data_db);

    // P0-A: Explicit Text("1") on integer version_column MUST be rejected (cannot exploit SQLite INTEGER affinity to hold version at 1)
    let text_bypass_err = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-dev".into(),
            table: QualifiedName {
                schema: None,
                name: "users".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "name".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "Alice".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Text { text: "1".into() },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .unwrap_err();
    assert_eq!(text_bypass_err.code, ErrorCode::InvalidRequest);

    // Also reject non-advancing integer version edit (1 -> 1)
    let non_advance_err = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-dev".into(),
            table: QualifiedName {
                schema: None,
                name: "users".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "name".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "Alice".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "1".into(),
                            signed: true,
                        },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .unwrap_err();
    assert_eq!(non_advance_err.code, ErrorCode::InvalidRequest);

    // Confirm row untouched after rejected attempts
    {
        let conn = Connection::open(&data_db).unwrap();
        let (name, ver): (String, i64) = conn
            .query_row("SELECT name, version FROM users WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(name, "Initial");
        assert_eq!(ver, 1);
    }

    // DEV writable connection (require_capability = false) succeeds WITHOUT capability token,
    // automatically advances version 1 -> 2, and writes committed AEAD audit record!
    let dev_ok = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-dev".into(),
            table: QualifiedName {
                schema: None,
                name: "users".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![ColumnEdit {
                    column: "name".into(),
                    value: ValueEnvelopeV2::Text {
                        text: "Alice".into(),
                    },
                }],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .expect("DEV writable commit without capability token should succeed");
    assert_eq!(dev_ok.committed, 1);
    assert_eq!(
        audit_store
            .record_status(&dev_ok.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // Second writer with stale expected_version=1 MUST conflict (no lost update!)
    let second = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id,
            generation: 1,
            owner_id: "tab-dev".into(),
            table: QualifiedName {
                schema: None,
                name: "users".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![ColumnEdit {
                    column: "name".into(),
                    value: ValueEnvelopeV2::Text { text: "Bob".into() },
                }],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .expect("stale second writer returns structured conflict");
    assert_eq!(second.committed, 0);
    assert_eq!(second.conflicts.len(), 1);
}

#[test]
fn r4_01_rejects_duplicate_case_insensitive_edits_and_text_expected_version_on_int_column() {
    use rivet_db_lib::commands::mutation::{execute_grid_commit_with_policy, SqliteGridTxBackend};
    use rivet_db_lib::storage::audit_store::SqliteAuditStore;
    use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
    use rusqlite::Connection;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("r4_01.db");
    let meta_db = dir.path().join("r4_01_meta.db");

    {
        let conn = Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE docs (
                id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                version INTEGER NOT NULL
            );
            INSERT INTO docs VALUES (1, 'Orig', 1);
            CREATE TABLE untyped_ver (
                id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                version
            );
            INSERT INTO untyped_ver VALUES (1, 'Orig', 1);",
        )
        .unwrap();
    }

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved_id = meta
        .ensure_connection_with_id(
            "r4-01-dev",
            NewConnectionRecord {
                name: "R4-01 DEV".into(),
                engine: rivet_db_lib::drivers::EngineKind::Sqlite,
                environment: Environment::Dev,
                group_name: None,
                default_schema: None,
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: false,
            },
        )
        .unwrap()
        .id;

    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let backend = SqliteGridTxBackend::new(&data_db);

    // 1. Round 4 Probe 1: Duplicate case-insensitive edits `version=2` AND `VERSION=1` MUST be rejected!
    let dup_err = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "docs".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "title".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "Hijack".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "2".into(),
                            signed: true,
                        },
                    },
                    ColumnEdit {
                        column: "VERSION".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "1".into(),
                            signed: true,
                        },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .unwrap_err();
    assert_eq!(dup_err.code, ErrorCode::InvalidRequest);

    // 2. Round 4 Probe 2: `expected_version = Text("1")` + edit `Text("01")` on INTEGER column MUST be rejected!
    let text_ver_err = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id.clone(),
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "docs".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Text { text: "1".into() }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "title".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "HijackText01".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Text { text: "01".into() },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .unwrap_err();
    assert_eq!(text_ver_err.code, ErrorCode::InvalidRequest);

    // 3. Even on a typeless SQLite column storing Integer(1), `expected_version = Text("1")` MUST be rejected!
    let untyped_err = execute_grid_commit_with_policy(
        "main",
        false,
        &cap_store,
        &audit_store,
        &backend,
        GridCommitRequest {
            conn_id: saved_id,
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "untyped_ver".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1".into(),
                        signed: true,
                    },
                }],
                version_column: Some("version".into()),
                expected_version: Some(ValueEnvelopeV2::Text { text: "1".into() }),
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "title".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "HijackUntyped".into(),
                        },
                    },
                    ColumnEdit {
                        column: "version".into(),
                        value: ValueEnvelopeV2::Text { text: "01".into() },
                    },
                ],
                delete: false,
                insert: false,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .unwrap_err();
    assert_eq!(untyped_err.code, ErrorCode::InvalidRequest);

    // Verify DB rows remained 100% untouched
    let conn = Connection::open(&data_db).unwrap();
    let (title, ver): (String, i64) = conn
        .query_row("SELECT title, version FROM docs WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(title, "Orig");
    assert_eq!(ver, 1);
}
