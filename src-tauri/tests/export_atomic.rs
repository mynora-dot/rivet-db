use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::transfer::{ExportFormat, ExportMaskMode, ExportRequest};
use rivet_db_lib::commands::transfer::execute_atomic_export;
use rivet_db_lib::drivers::{ColumnMeta, EngineKind};
use rivet_db_lib::security::capability::InMemoryCapabilityStore;
use rivet_db_lib::security::masking::DefaultMaskingPolicy;
use rivet_db_lib::security::sql_guard::QualifiedName;
use std::sync::atomic::AtomicBool;
use tempfile::tempdir;

fn sample_export_data() -> (Vec<ColumnMeta>, Vec<Vec<ValueEnvelopeV2>>) {
    let cols = vec![
        ColumnMeta {
            name: "id".into(),
            data_type: "bigint".into(),
            nullable: false,
            is_primary_key: true,
        },
        ColumnMeta {
            name: "email".into(),
            data_type: "text".into(),
            nullable: false,
            is_primary_key: false,
        },
        ColumnMeta {
            name: "note".into(),
            data_type: "text".into(),
            nullable: true,
            is_primary_key: false,
        },
    ];
    let rows = vec![
        vec![
            ValueEnvelopeV2::Int64 {
                text: "1871549203847192576".into(),
                signed: true,
            },
            ValueEnvelopeV2::Text {
                text: "ops.admin@acme.cn".into(),
            },
            ValueEnvelopeV2::Text {
                text: "hello, \"csv\"".into(),
            },
        ],
        vec![
            ValueEnvelopeV2::Int64 {
                text: "1871549203847192577".into(),
                signed: true,
            },
            ValueEnvelopeV2::Text {
                text: "vip.buyer@acme.cn".into(),
            },
            ValueEnvelopeV2::Null { nullable: true },
        ],
    ];
    (cols, rows)
}

#[test]
fn atomic_export_supports_csv_json_sql_with_pii_masking_and_scoped_path_enforcement() {
    let dir = tempdir().unwrap();
    let cap_store = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let (cols, rows) = sample_export_data();

    for (fmt, fname) in [
        (ExportFormat::Csv, "users.csv"),
        (ExportFormat::Json, "users.json"),
        (ExportFormat::Sql, "users.sql"),
    ] {
        let req = ExportRequest {
            task_id: None,
            conn_id: "prod-pg".into(),
            generation: 1,
            owner_id: "tab-export".into(),
            table: QualifiedName {
                schema: Some("public".into()),
                name: "users".into(),
            },
            sql: None,
            destination_handle: fname.into(),
            format: fmt,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
            include_utf8_bom: fmt == ExportFormat::Csv,
            csv_null_token: "\\N".into(),
        };
        let res = execute_atomic_export(
            "main",
            EngineKind::Postgres,
            dir.path(),
            &cap_store,
            &masking,
            &cols,
            &rows,
            &req,
            &AtomicBool::new(false),
        )
        .expect("masked export should succeed");
        assert!(!res.cancelled);
        assert_eq!(res.rows_written, 2);

        let content = std::fs::read_to_string(dir.path().join(fname)).unwrap();
        assert!(
            !content.contains("ops.admin@acme.cn"),
            "plaintext PII leaked in {fmt:?} export!"
        );
        assert!(content.contains("1871549203847192576"));
        if fmt == ExportFormat::Json {
            let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
            assert_eq!(parsed.as_array().unwrap().len(), 2);
        }
        if fmt == ExportFormat::Sql {
            assert!(content.contains("INSERT INTO \"public\".\"users\""));
            assert!(content.contains("NULL"));
        }
    }

    // Path traversal outside dialog root rejected with EXPORT_PATH_DENIED
    let bad_req = ExportRequest {
        task_id: None,
        conn_id: "prod-pg".into(),
        generation: 1,
        owner_id: "tab-export".into(),
        table: QualifiedName {
            schema: None,
            name: "users".into(),
        },
        sql: None,
        destination_handle: "../escape.csv".into(),
        format: ExportFormat::Csv,
        mask_mode: ExportMaskMode::Masked,
        write_capability: None,
        include_utf8_bom: false,
        csv_null_token: "\\N".into(),
    };
    let path_err = execute_atomic_export(
        "main",
        EngineKind::Postgres,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &rows,
        &bad_req,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(path_err.code, ErrorCode::ExportPathDenied);

    // Unmasked export without WriteCapability rejected with FORBIDDEN
    let unmasked_req = ExportRequest {
        task_id: None,
        destination_handle: "unmasked.csv".into(),
        mask_mode: ExportMaskMode::UnmaskedAuthorized,
        ..bad_req
    };
    let cap_err = execute_atomic_export(
        "main",
        EngineKind::Postgres,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &rows,
        &unmasked_req,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(cap_err.code, ErrorCode::Forbidden);
}

#[test]
fn cancelled_export_deletes_temp_file_and_preserves_existing_destination_atomically() {
    let dir = tempdir().unwrap();
    let dest = dir.path().join("existing.csv");
    std::fs::write(&dest, "ORIGINAL_UNTOUCHED_EXPORT\n").unwrap();

    let cap_store = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let (cols, rows) = sample_export_data();

    let req = ExportRequest {
        task_id: None,
        conn_id: "prod-pg".into(),
        generation: 1,
        owner_id: "tab-export".into(),
        table: QualifiedName {
            schema: None,
            name: "users".into(),
        },
        sql: None,
        destination_handle: "existing.csv".into(),
        format: ExportFormat::Csv,
        mask_mode: ExportMaskMode::Masked,
        write_capability: None,
        include_utf8_bom: false,
        csv_null_token: "\\N".into(),
    };

    let res = execute_atomic_export(
        "main",
        EngineKind::Sqlite,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &rows,
        &req,
        &AtomicBool::new(true), // cancel immediately
    )
    .expect("cancelled export returns clean result");
    assert!(res.cancelled);
    assert!(res.destination_path.is_none());

    // Existing destination file MUST remain untouched
    assert_eq!(
        std::fs::read_to_string(&dest).unwrap(),
        "ORIGINAL_UNTOUCHED_EXPORT\n"
    );

    // Zero leftover `.tmp` files in directory
    let leftover_tmps: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(
        leftover_tmps.is_empty(),
        "temp file must be removed on cancel"
    );
}

#[test]
fn atomic_replace_failure_preserves_existing_destination_without_data_loss() {
    use rivet_db_lib::storage::paths::{AtomicTempFile, ScopedExportPath};

    let dir = tempdir().unwrap();
    let dest = dir.path().join("critical.csv");
    std::fs::write(&dest, "CRITICAL_EXISTING_DATA_DO_NOT_LOSE\n").unwrap();

    let scoped = ScopedExportPath::resolve_under(dir.path(), std::path::Path::new("critical.csv"))
        .expect("scoped path valid");
    let mut tmp = AtomicTempFile::create(&scoped).expect("create temp");
    tmp.write_all_bytes(b"NEW_DATA_REPLACEMENT\n").unwrap();

    // Hold a Windows handle without FILE_SHARE_DELETE (share_mode = FILE_SHARE_READ | FILE_SHARE_WRITE)
    // on the temp file (simulating antivirus/indexer lock) so atomic replace MUST fail.
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_WRITE: u32 = 2;
        let _lock_handle = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(tmp.temp_path())
            .expect("open non-delete-sharing handle on temp file");

        let err = tmp
            .commit()
            .expect_err("commit must fail while temp file is locked");
        assert_eq!(err.code, ErrorCode::Internal);

        // Existing destination MUST STILL EXIST and remain byte-for-byte intact!
        assert!(
            dest.exists(),
            "existing destination must NEVER be deleted when atomic replace fails!"
        );
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "CRITICAL_EXISTING_DATA_DO_NOT_LOSE\n"
        );
    }

    #[cfg(not(windows))]
    {
        let final_path = tmp.commit().unwrap();
        assert_eq!(
            std::fs::read_to_string(final_path).unwrap(),
            "NEW_DATA_REPLACEMENT\n"
        );
    }
}

#[test]
fn export_refuses_truncated_blob_and_distinguishes_csv_null_from_empty_string() {
    let dir = tempdir().unwrap();
    let cap_store = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();

    let cols = vec![
        ColumnMeta {
            name: "id".into(),
            data_type: "bigint".into(),
            nullable: false,
            is_primary_key: true,
        },
        ColumnMeta {
            name: "payload".into(),
            data_type: "bytea".into(),
            nullable: true,
            is_primary_key: false,
        },
        ColumnMeta {
            name: "note".into(),
            data_type: "text".into(),
            nullable: true,
            is_primary_key: false,
        },
    ];

    // 1. Truncated 64-byte BLOB preview (only 32 bytes present) MUST fail closed with PRECISION_LOSS
    let truncated_rows = vec![vec![
        ValueEnvelopeV2::Int64 {
            text: "1".into(),
            signed: true,
        },
        ValueEnvelopeV2::Blob {
            byte_len: 64,
            preview_hex: "aa".repeat(32),
            truncated: true,
        },
        ValueEnvelopeV2::Null { nullable: true },
    ]];

    let req_trunc = ExportRequest {
        task_id: None,
        conn_id: "pg-1".into(),
        generation: 1,
        owner_id: "tab-exp".into(),
        table: QualifiedName {
            schema: None,
            name: "blobs".into(),
        },
        sql: None,
        destination_handle: "trunc.sql".into(),
        format: ExportFormat::Sql,
        mask_mode: ExportMaskMode::Masked,
        write_capability: None,
        include_utf8_bom: false,
        csv_null_token: "\\N".into(),
    };

    let err = execute_atomic_export(
        "main",
        EngineKind::Postgres,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &truncated_rows,
        &req_trunc,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::PrecisionLoss);

    // 2. Full (non-truncated) BLOB emits dialect SQL hex literal, and CSV keeps NULL (\N) distinct from ""
    let full_rows = vec![
        vec![
            ValueEnvelopeV2::Int64 {
                text: "1".into(),
                signed: true,
            },
            ValueEnvelopeV2::Blob {
                byte_len: 4,
                preview_hex: "deadbeef".into(),
                truncated: false,
            },
            ValueEnvelopeV2::Null { nullable: true },
        ],
        vec![
            ValueEnvelopeV2::Int64 {
                text: "2".into(),
                signed: true,
            },
            ValueEnvelopeV2::Null { nullable: true },
            ValueEnvelopeV2::Text { text: "".into() },
        ],
    ];

    let req_pg_sql = ExportRequest {
        task_id: None,
        destination_handle: "full_pg.sql".into(),
        ..req_trunc.clone()
    };
    execute_atomic_export(
        "main",
        EngineKind::Postgres,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &full_rows,
        &req_pg_sql,
        &AtomicBool::new(false),
    )
    .unwrap();
    let pg_sql = std::fs::read_to_string(dir.path().join("full_pg.sql")).unwrap();
    assert!(pg_sql.contains("decode('deadbeef', 'hex')"));

    let req_sq_sql = ExportRequest {
        task_id: None,
        destination_handle: "full_sq.sql".into(),
        ..req_trunc.clone()
    };
    execute_atomic_export(
        "main",
        EngineKind::Sqlite,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &full_rows,
        &req_sq_sql,
        &AtomicBool::new(false),
    )
    .unwrap();
    let sq_sql = std::fs::read_to_string(dir.path().join("full_sq.sql")).unwrap();
    assert!(sq_sql.contains("X'deadbeef'"));

    let req_csv = ExportRequest {
        task_id: None,
        destination_handle: "distinct.csv".into(),
        format: ExportFormat::Csv,
        ..req_trunc
    };
    execute_atomic_export(
        "main",
        EngineKind::Sqlite,
        dir.path(),
        &cap_store,
        &masking,
        &cols,
        &full_rows,
        &req_csv,
        &AtomicBool::new(false),
    )
    .unwrap();
    let csv_out = std::fs::read_to_string(dir.path().join("distinct.csv")).unwrap();
    assert!(csv_out.contains("1,0xdeadbeef,\\N\r\n"));
    assert!(csv_out.contains("2,\\N,\"\"\r\n"));
}
