use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::api::transfer::{
    ConflictMode, CsvImportOptions, ImportCell, ImportFormat, ImportRequest,
};
use rivet_db_lib::commands::transfer::{
    build_import_row_sql, execute_csv_import, InMemoryImportBackend, Rfc4180CsvReader,
};
use rivet_db_lib::drivers::{ConnectionGeneration, EngineKind};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::sql_guard::QualifiedName;
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

fn issue_import_cap(store: &InMemoryCapabilityStore) -> String {
    store
        .issue(UnlockRequest {
            conn_id: "pg-prod".into(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-import".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                import: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "import settlement CSV".into(),
            ticket: "CHG-2026-303".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap()
        .token_id
}

#[test]
fn rfc4180_parser_handles_bom_crlf_quotes_commas_and_embedded_newlines() {
    // UTF-8 BOM + CRLF + quoted comma + escaped double-quote + embedded newline inside quotes
    let csv_bytes = b"\xEF\xBB\xBFid,note,coupon\r\n1,\"hello, \"\"world\"\"\",NULL\r\n2,\"line1\nline2\",\"\"\r\n";
    let mut reader = Rfc4180CsvReader::from_reader(&csv_bytes[..], b',').unwrap();

    let hdr = reader.next_record().unwrap().unwrap();
    assert_eq!(hdr[0].text, "id");
    assert_eq!(hdr[1].text, "note");
    assert_eq!(hdr[2].text, "coupon");

    let r1 = reader.next_record().unwrap().unwrap();
    assert_eq!(r1[0].text, "1");
    assert_eq!(r1[1].text, "hello, \"world\"");
    assert!(r1[1].was_quoted);
    assert_eq!(r1[2].text, "NULL");
    assert!(!r1[2].was_quoted);

    let r2 = reader.next_record().unwrap().unwrap();
    assert_eq!(r2[0].text, "2");
    assert_eq!(r2[1].text, "line1\nline2");
    assert_eq!(r2[2].text, "");
    assert!(r2[2].was_quoted);

    assert!(reader.next_record().unwrap().is_none());

    // Malformed unclosed quote fails closed with IMPORT_PARSE_FAILED
    let bad_csv = b"id,note\n1,\"unclosed\n";
    let mut bad_reader = Rfc4180CsvReader::from_reader(&bad_csv[..], b',').unwrap();
    let _ = bad_reader.next_record().unwrap();
    let err = bad_reader.next_record().unwrap_err();
    assert_eq!(err.code, ErrorCode::ImportParseFailed);
}

#[test]
fn csv_upsert_preserves_missing_columns_honors_literal_null_option_and_rolls_back_on_cancel() {
    let cap_store = InMemoryCapabilityStore::new();
    let token = issue_import_cap(&cap_store);
    let backend = InMemoryImportBackend::new();

    // Seed existing row with 4 columns (id, status, amount, coupon)
    let mut seed = BTreeMap::new();
    seed.insert("id".into(), Some("1871549203847192576".into()));
    seed.insert("status".into(), Some("PENDING".into()));
    seed.insert("amount".into(), Some("999.95".into()));
    seed.insert("coupon".into(), Some("VIP2026".into()));
    backend.seed("1871549203847192576", seed);

    let table_cols = vec![
        "id".into(),
        "status".into(),
        "amount".into(),
        "coupon".into(),
    ];

    // 1. UPSERT CSV omits `amount` column! `coupon` is literal NULL with literal_null_as_sql_null=true.
    // `amount` MUST remain "999.95" (NOT cleared to NULL!), while `coupon` explicitly becomes SQL NULL.
    let csv_upsert =
        b"id,status,coupon\n1871549203847192576,PAID,NULL\n1871549203847192577,\"\",SAVE10\n";
    let req = ImportRequest {
        task_id: None,
        conn_id: "pg-prod".into(),
        generation: 1,
        owner_id: "tab-import".into(),
        table: QualifiedName {
            schema: Some("public".into()),
            name: "orders".into(),
        },
        format: ImportFormat::Csv,
        source_handle: "scoped://import-1.csv".into(),
        conflict: ConflictMode::Upsert,
        primary_key_columns: vec!["id".into()],
        options: CsvImportOptions {
            literal_null_as_sql_null: true,
            ..Default::default()
        },
        write_capability: token.clone(),
    };

    let res = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &backend,
        &csv_upsert[..],
        &req,
        &AtomicBool::new(false),
    )
    .expect("UPSERT import should succeed");
    assert_eq!(res.updated, 1);
    assert_eq!(res.imported, 1);
    assert!(!res.cancelled);

    let updated_row = backend.get("1871549203847192576").unwrap();
    assert_eq!(updated_row.get("status").unwrap().as_deref(), Some("PAID"));
    assert_eq!(
        updated_row.get("amount").unwrap().as_deref(),
        Some("999.95"),
        "Missing column in UPSERT MUST preserve existing value!"
    );
    assert_eq!(
        updated_row.get("coupon").unwrap().as_deref(),
        None,
        "Explicit SqlNull in UPSERT clears column to NULL"
    );

    // Empty quoted string "" on new row is preserved as Some("") (NOT NULL!)
    let inserted_row = backend.get("1871549203847192577").unwrap();
    assert_eq!(inserted_row.get("status").unwrap().as_deref(), Some(""));

    // 2. When literal_null_as_sql_null = false (default), text "NULL" stays concrete Value("NULL")
    let csv_literal = b"id,status\n1871549203847192578,NULL\n";
    let mut req_literal = req.clone();
    req_literal.options.literal_null_as_sql_null = false;
    execute_csv_import(
        "main",
        EngineKind::Mysql,
        &table_cols,
        &cap_store,
        &backend,
        &csv_literal[..],
        &req_literal,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(
        backend
            .get("1871549203847192578")
            .unwrap()
            .get("status")
            .unwrap()
            .as_deref(),
        Some("NULL")
    );

    // 3. ConflictMode::Ignore skips duplicate key cleanly
    let mut req_ignore = req.clone();
    req_ignore.conflict = ConflictMode::Ignore;
    let res_ign = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &backend,
        b"id,status\n1871549203847192576,SHOULD_NOT_OVERWRITE\n".as_slice(),
        &req_ignore,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(res_ign.skipped, 1);
    assert_eq!(
        backend
            .get("1871549203847192576")
            .unwrap()
            .get("status")
            .unwrap()
            .as_deref(),
        Some("PAID")
    );

    // 4. Verify UPSERT SQL omits Missing columns cleanly on PG and MySQL
    let mut partial = BTreeMap::new();
    partial.insert("id".into(), ImportCell::Value("1".into()));
    partial.insert("status".into(), ImportCell::Value("PAID".into()));
    partial.insert("amount".into(), ImportCell::Missing);
    let (pg_sql, _) = build_import_row_sql(
        EngineKind::Postgres,
        &req.table,
        ConflictMode::Upsert,
        &req.primary_key_columns,
        &partial,
    )
    .unwrap();
    assert!(!pg_sql.contains("amount"));
    assert!(pg_sql.contains("ON CONFLICT (\"id\") DO UPDATE SET \"status\" = EXCLUDED.\"status\""));

    // 5. Cancel mid-batch rolls back current batch cleanly (zero partial rows committed)
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_backend = InMemoryImportBackend::with_cancel_trigger(1, Arc::clone(&cancel_flag));
    let res_cancel = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &cancel_backend,
        b"id,status\n100,A\n101,B\n".as_slice(),
        &req,
        &cancel_flag,
    )
    .unwrap();
    assert!(res_cancel.cancelled);
    assert_eq!(
        cancel_backend.len(),
        0,
        "cancelled batch must roll back completely without leaving partial rows"
    );
}

#[test]
fn csv_reader_is_true_streaming_rejects_duplicate_headers_and_rolls_back_cancel_on_last_row_of_batch(
) {
    use std::io::{self, Read};
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 1. CountingReader wrapping an 8 MiB CSV payload: reading header + 1st record MUST NOT read entire 8 MiB!
    struct CountingReader {
        data: Vec<u8>,
        pos: usize,
        bytes_read: Arc<AtomicUsize>,
    }
    impl Read for CountingReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let rem = self.data.len().saturating_sub(self.pos);
            let n = rem.min(buf.len());
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            self.bytes_read.fetch_add(n, Ordering::SeqCst);
            Ok(n)
        }
    }

    let mut huge_csv = Vec::with_capacity(8 * 1024 * 1024);
    huge_csv.extend_from_slice(b"id,status,note\n");
    let row_line = b"1871549203847192576,PAID,streaming-csv-line-payload-padding-0123456789\n";
    while huge_csv.len() < 8 * 1024 * 1024 {
        huge_csv.extend_from_slice(row_line);
    }

    let bytes_read = Arc::new(AtomicUsize::new(0));
    let reader = CountingReader {
        data: huge_csv,
        pos: 0,
        bytes_read: Arc::clone(&bytes_read),
    };
    let mut csv = Rfc4180CsvReader::from_reader(reader, b',').unwrap();
    let hdr = csv.next_record().unwrap().unwrap();
    assert_eq!(hdr[0].text, "id");
    let first = csv.next_record().unwrap().unwrap();
    assert_eq!(first[0].text, "1871549203847192576");

    let pulled = bytes_read.load(Ordering::SeqCst);
    assert!(
        pulled <= 64 * 1024,
        "streaming CSV reader pulled {pulled} bytes for first record (expected <= 64 KiB, not 8 MiB!)"
    );

    // 2. Duplicate headers (a,b,b) and empty headers (a,,c) MUST fail closed with IMPORT_PARSE_FAILED
    let cap_store = InMemoryCapabilityStore::new();
    let token = issue_import_cap(&cap_store);
    let backend = InMemoryImportBackend::new();
    let table_cols = vec!["a".into(), "b".into(), "c".into()];
    let req = ImportRequest {
        task_id: None,
        conn_id: "pg-prod".into(),
        generation: 1,
        owner_id: "tab-import".into(),
        table: QualifiedName {
            schema: None,
            name: "t".into(),
        },
        format: ImportFormat::Csv,
        source_handle: "scoped://dup.csv".into(),
        conflict: ConflictMode::Insert,
        primary_key_columns: vec!["a".into()],
        options: CsvImportOptions {
            batch_size: 2,
            ..Default::default()
        },
        write_capability: token,
    };

    let dup_err = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &backend,
        b"a,b,b\n1,2,3\n".as_slice(),
        &req,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(dup_err.code, ErrorCode::ImportParseFailed);

    let empty_hdr_err = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &backend,
        b"a,,c\n1,2,3\n".as_slice(),
        &req,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(empty_hdr_err.code, ErrorCode::ImportParseFailed);

    // 3. Cancel triggered on the VERY LAST ROW of a batch (2-row batch, trigger at row 2) MUST roll back!
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_last_row_backend =
        InMemoryImportBackend::with_cancel_trigger(2, Arc::clone(&cancel_flag));
    let res = execute_csv_import(
        "main",
        EngineKind::Postgres,
        &table_cols,
        &cap_store,
        &cancel_last_row_backend,
        b"a,b\n1,X\n2,Y\n".as_slice(),
        &req,
        &cancel_flag,
    )
    .unwrap();
    assert!(
        res.cancelled,
        "cancel on last row must report cancelled=true"
    );
    assert_eq!(res.imported, 0, "rolled-back batch must report imported=0");
    assert_eq!(
        cancel_last_row_backend.len(),
        0,
        "cancel on last row of batch MUST roll back instead of committing stored=2!"
    );
}
