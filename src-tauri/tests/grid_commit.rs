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
            }],
            atomic: true,
            write_capability: token,
        },
    )
    .unwrap_err();
    assert_eq!(audit_err.code, ErrorCode::AuditWriteFailed);
}
