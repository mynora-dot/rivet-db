use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::api::transfer::{
    ConflictMode, CsvImportOptions, ExportFormat, ExportMaskMode, ExportRequest, ExportResult,
    ImportCell, ImportFormat, ImportRequest, ImportResult, ImportRowError,
};
use crate::drivers::{ColumnMeta, ConnectionGeneration, ConnectionLease, EngineKind};
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{MaskAction, MaskingContext, MaskingPolicy, OwnedRow};
use crate::security::sql_guard::QualifiedName;
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::paths::{AtomicTempFile, ScopedExportPath, ScopedFilePurpose};
use futures_util::{FutureExt, Stream, StreamExt};
use sqlx::{Column, Executor, Row, TypeInfo};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const EXPORT_FIRST: Duration = Duration::from_secs(60);
const EXPORT_IDLE: Duration = Duration::from_secs(30);

fn export_timeout(phase: &str) -> ApiError {
    ApiError::new(
        ErrorCode::OperationTimeout,
        "导出等待数据库响应超时，原文件未更改。",
    )
    .with_details(serde_json::json!({"phase":phase}))
}

fn cancelled_export(rows_written: usize, bytes_written: u64) -> ExportResult {
    ExportResult {
        rows_written,
        bytes_written,
        cancelled: true,
        destination_path: None,
    }
}

const MAX_CSV_FIELD_BYTES: usize = 4 * 1024 * 1024; // 4 MiB safety ceiling per field
const MAX_CSV_COLUMNS: usize = 2048;

/// Raw RFC-4180 parsed field preserving whether the token was explicitly double-quoted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawCsvField {
    pub text: String,
    pub was_quoted: bool,
}

/// True streaming RFC-4180 record parser backed by `BufReader<R>` (zero `read_to_end` buffering):
/// - Lazily strips UTF-8 BOM on first read
/// - Handles CRLF (`\r\n`) and LF (`\n`)
/// - Handles commas and embedded newlines inside quoted fields
/// - Handles escaped double-quotes (`""` -> `"`)
/// - Enforces bounded field size & column count
/// - Fails closed with `IMPORT_PARSE_FAILED` on unclosed quotes or malformed quoting.
pub struct Rfc4180CsvReader<R: Read> {
    reader: BufReader<R>,
    delimiter: u8,
    record_index: usize,
    bom_checked: bool,
    peeked: Option<u8>,
}

impl<R: Read> Rfc4180CsvReader<R> {
    pub fn from_reader(reader: R, delimiter: u8) -> Result<Self, ApiError> {
        Ok(Self {
            reader: BufReader::with_capacity(8 * 1024, reader),
            delimiter,
            record_index: 0,
            bom_checked: false,
            peeked: None,
        })
    }

    fn peek_byte(&mut self) -> Result<Option<u8>, ApiError> {
        if let Some(b) = self.peeked {
            return Ok(Some(b));
        }
        let buf = self.reader.fill_buf().map_err(|e| {
            ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("read csv failed: {e}"),
            )
        })?;
        Ok(buf.first().copied())
    }

    fn read_byte(&mut self) -> Result<Option<u8>, ApiError> {
        if let Some(b) = self.peeked.take() {
            return Ok(Some(b));
        }
        let buf = self.reader.fill_buf().map_err(|e| {
            ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("read csv failed: {e}"),
            )
        })?;
        if buf.is_empty() {
            return Ok(None);
        }
        let b = buf[0];
        self.reader.consume(1);
        Ok(Some(b))
    }

    fn strip_utf8_bom_once(&mut self) -> Result<(), ApiError> {
        if self.bom_checked {
            return Ok(());
        }
        self.bom_checked = true;
        let buf = self.reader.fill_buf().map_err(|e| {
            ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("read csv failed: {e}"),
            )
        })?;
        if buf.len() >= 3 && buf[..3] == [0xEF, 0xBB, 0xBF] {
            self.reader.consume(3);
            return Ok(());
        }
        if buf.first() == Some(&0xEF) && buf.len() < 3 {
            // Read up to 3 bytes if the underlying reader returned a tiny first chunk
            let mut prefix = [0u8; 3];
            let mut n = 0;
            while n < 3 {
                match self.read_byte()? {
                    Some(b) => {
                        prefix[n] = b;
                        n += 1;
                    }
                    None => break,
                }
            }
            if n == 3 && prefix == [0xEF, 0xBB, 0xBF] {
                return Ok(());
            }
            if n > 0 {
                // Not a valid BOM; fail closed since raw 0xEF prefix is invalid UTF-8 anyway
                return Err(ApiError::new(
                    ErrorCode::ImportParseFailed,
                    "invalid UTF-8 sequence at start of CSV stream",
                ));
            }
        }
        Ok(())
    }

    fn consume_newline(&mut self) -> Result<(), ApiError> {
        if self.peek_byte()? == Some(b'\r') {
            let _ = self.read_byte()?;
        }
        if self.peek_byte()? == Some(b'\n') {
            let _ = self.read_byte()?;
        }
        Ok(())
    }

    pub fn next_record(&mut self) -> Result<Option<Vec<RawCsvField>>, ApiError> {
        self.strip_utf8_bom_once()?;

        // Skip leading/trailing blank lines at record boundary
        loop {
            match self.peek_byte()? {
                None => return Ok(None),
                Some(b'\r') | Some(b'\n') => {
                    self.consume_newline()?;
                }
                Some(_) => break,
            }
        }

        self.record_index += 1;
        let rec_no = self.record_index;
        let mut fields = Vec::new();

        loop {
            if fields.len() >= MAX_CSV_COLUMNS {
                return Err(ApiError::new(
                    ErrorCode::ImportParseFailed,
                    format!("CSV record {rec_no} exceeds maximum column count ({MAX_CSV_COLUMNS})"),
                ));
            }

            if self.peek_byte()? == Some(b'"') {
                // Quoted field
                let _ = self.read_byte()?;
                let mut buf = Vec::new();
                let mut closed = false;
                while let Some(b) = self.read_byte()? {
                    if b == b'"' {
                        if self.peek_byte()? == Some(b'"') {
                            let _ = self.read_byte()?;
                            if buf.len() >= MAX_CSV_FIELD_BYTES {
                                return Err(ApiError::new(
                                    ErrorCode::ImportParseFailed,
                                    format!("CSV field at record {rec_no} exceeds {MAX_CSV_FIELD_BYTES} bytes"),
                                ));
                            }
                            buf.push(b'"');
                            continue;
                        }
                        closed = true;
                        break;
                    }
                    if buf.len() >= MAX_CSV_FIELD_BYTES {
                        return Err(ApiError::new(
                            ErrorCode::ImportParseFailed,
                            format!(
                                "CSV field at record {rec_no} exceeds {MAX_CSV_FIELD_BYTES} bytes"
                            ),
                        ));
                    }
                    buf.push(b);
                }
                if !closed {
                    return Err(ApiError::new(
                        ErrorCode::ImportParseFailed,
                        format!("unterminated quoted CSV field at record {rec_no}"),
                    ));
                }
                let text = String::from_utf8(buf).map_err(|_| {
                    ApiError::new(
                        ErrorCode::ImportParseFailed,
                        format!("invalid UTF-8 in quoted CSV field at record {rec_no}"),
                    )
                })?;
                fields.push(RawCsvField {
                    text,
                    was_quoted: true,
                });

                // Next byte MUST be delimiter, CR, LF, or EOF
                match self.peek_byte()? {
                    None => break,
                    Some(next) if next == self.delimiter => {
                        let _ = self.read_byte()?;
                        match self.peek_byte()? {
                            None | Some(b'\r') | Some(b'\n') => {
                                fields.push(RawCsvField {
                                    text: String::new(),
                                    was_quoted: false,
                                });
                                self.consume_newline()?;
                                break;
                            }
                            Some(_) => continue,
                        }
                    }
                    Some(b'\r') | Some(b'\n') => {
                        self.consume_newline()?;
                        break;
                    }
                    Some(_) => {
                        return Err(ApiError::new(
                            ErrorCode::ImportParseFailed,
                            format!("unexpected character after closing quote at record {rec_no}"),
                        ));
                    }
                }
            } else {
                // Unquoted field
                let mut buf = Vec::new();
                while let Some(b) = self.peek_byte()? {
                    if b == self.delimiter || b == b'\r' || b == b'\n' {
                        break;
                    }
                    if b == b'"' {
                        return Err(ApiError::new(
                            ErrorCode::ImportParseFailed,
                            format!(
                                "unexpected quote inside unquoted CSV field at record {rec_no}"
                            ),
                        ));
                    }
                    let _ = self.read_byte()?;
                    if buf.len() >= MAX_CSV_FIELD_BYTES {
                        return Err(ApiError::new(
                            ErrorCode::ImportParseFailed,
                            format!(
                                "CSV field at record {rec_no} exceeds {MAX_CSV_FIELD_BYTES} bytes"
                            ),
                        ));
                    }
                    buf.push(b);
                }
                let text = String::from_utf8(buf).map_err(|_| {
                    ApiError::new(
                        ErrorCode::ImportParseFailed,
                        format!("invalid UTF-8 in CSV record {rec_no}"),
                    )
                })?;
                fields.push(RawCsvField {
                    text,
                    was_quoted: false,
                });

                match self.peek_byte()? {
                    None => break,
                    Some(next) if next == self.delimiter => {
                        let _ = self.read_byte()?;
                        match self.peek_byte()? {
                            None | Some(b'\r') | Some(b'\n') => {
                                fields.push(RawCsvField {
                                    text: String::new(),
                                    was_quoted: false,
                                });
                                self.consume_newline()?;
                                break;
                            }
                            Some(_) => continue,
                        }
                    }
                    Some(b'\r') | Some(b'\n') => {
                        self.consume_newline()?;
                        break;
                    }
                    Some(_) => break,
                }
            }
        }

        Ok(Some(fields))
    }
}

/// Converts a parsed RFC-4180 record into a full target-schema 4-state `ImportCell` map.
/// Columns absent from `headers` become `ImportCell::Missing` (so UPSERT never overwrites them!).
pub fn map_csv_record_to_four_state(
    table_columns: &[String],
    headers: &[String],
    fields: &[RawCsvField],
    options: &CsvImportOptions,
) -> BTreeMap<String, ImportCell> {
    let header_idx: HashMap<&str, usize> = headers
        .iter()
        .enumerate()
        .map(|(i, h)| (h.as_str(), i))
        .collect();

    let mut row = BTreeMap::new();
    for col in table_columns {
        match header_idx.get(col.as_str()) {
            None => {
                row.insert(col.clone(), ImportCell::Missing);
            }
            Some(&idx) => {
                let Some(raw) = fields.get(idx) else {
                    row.insert(col.clone(), ImportCell::Missing);
                    continue;
                };
                row.insert(col.clone(), classify_csv_field(raw, options));
            }
        }
    }
    row
}

pub fn classify_csv_field(raw: &RawCsvField, options: &CsvImportOptions) -> ImportCell {
    if raw.text.is_empty() {
        return ImportCell::EmptyString(String::new());
    }
    if !raw.was_quoted {
        if options.literal_null_as_sql_null && raw.text.eq_ignore_ascii_case("NULL") {
            return ImportCell::SqlNull;
        }
        if options.null_tokens.iter().any(|t| t == &raw.text) {
            return ImportCell::SqlNull;
        }
    }
    ImportCell::Value(raw.text.clone())
}

pub(crate) fn quote_ident_for_engine(engine: EngineKind, ident: &str) -> Result<String, ApiError> {
    if ident.trim().is_empty() || ident.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "identifier must not be empty or contain NUL",
        ));
    }
    match engine {
        EngineKind::Mysql => Ok(format!("`{}`", ident.replace('`', "``"))),
        EngineKind::Postgres | EngineKind::Sqlite => {
            Ok(format!("\"{}\"", ident.replace('"', "\"\"")))
        }
    }
}

/// Generates dialect-safe `INSERT` / `UPSERT` / `IGNORE` SQL that ONLY touches non-`Missing` columns.
pub fn build_import_row_sql(
    engine: EngineKind,
    table: &QualifiedName,
    conflict: ConflictMode,
    pk_columns: &[String],
    cells: &BTreeMap<String, ImportCell>,
) -> Result<(String, Vec<Option<String>>), ApiError> {
    let table_ref = match &table.schema {
        Some(s) => format!(
            "{}.{}",
            quote_ident_for_engine(engine, s)?,
            quote_ident_for_engine(engine, &table.name)?
        ),
        None => quote_ident_for_engine(engine, &table.name)?,
    };

    let mut cols = Vec::new();
    let mut placeholders = Vec::new();
    let mut params: Vec<Option<String>> = Vec::new();
    let mut explicit_non_pk_cols = Vec::new();

    for (col, cell) in cells {
        match cell {
            ImportCell::Missing => continue,
            ImportCell::SqlNull => {
                cols.push(quote_ident_for_engine(engine, col)?);
                params.push(None);
                placeholders.push(match engine {
                    EngineKind::Postgres => format!("${}", params.len()),
                    EngineKind::Mysql | EngineKind::Sqlite => "?".to_string(),
                });
                if !pk_columns.iter().any(|pk| pk == col) {
                    explicit_non_pk_cols.push(col.clone());
                }
            }
            ImportCell::EmptyString(s) | ImportCell::Value(s) => {
                cols.push(quote_ident_for_engine(engine, col)?);
                params.push(Some(s.clone()));
                placeholders.push(match engine {
                    EngineKind::Postgres => format!("${}", params.len()),
                    EngineKind::Mysql | EngineKind::Sqlite => "?".to_string(),
                });
                if !pk_columns.iter().any(|pk| pk == col) {
                    explicit_non_pk_cols.push(col.clone());
                }
            }
        }
    }

    if cols.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "import row has no explicit columns to write",
        ));
    }

    let sql = match (engine, conflict) {
        (EngineKind::Mysql, ConflictMode::Ignore) => format!(
            "INSERT IGNORE INTO {table_ref} ({}) VALUES ({})",
            cols.join(", "),
            placeholders.join(", ")
        ),
        (EngineKind::Mysql, ConflictMode::Upsert) => {
            if explicit_non_pk_cols.is_empty() {
                format!(
                    "INSERT IGNORE INTO {table_ref} ({}) VALUES ({})",
                    cols.join(", "),
                    placeholders.join(", ")
                )
            } else {
                let updates: Vec<String> = explicit_non_pk_cols
                    .iter()
                    .map(|c| {
                        let q = quote_ident_for_engine(engine, c).unwrap();
                        format!("{q} = VALUES({q})")
                    })
                    .collect();
                format!(
                    "INSERT INTO {table_ref} ({}) VALUES ({}) ON DUPLICATE KEY UPDATE {}",
                    cols.join(", "),
                    placeholders.join(", "),
                    updates.join(", ")
                )
            }
        }
        (EngineKind::Postgres | EngineKind::Sqlite, ConflictMode::Ignore) => format!(
            "INSERT INTO {table_ref} ({}) VALUES ({}) ON CONFLICT DO NOTHING",
            cols.join(", "),
            placeholders.join(", ")
        ),
        (EngineKind::Postgres | EngineKind::Sqlite, ConflictMode::Upsert) => {
            if pk_columns.is_empty() {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    "UPSERT requires primary_key_columns",
                ));
            }
            let conflict_cols: Result<Vec<String>, ApiError> = pk_columns
                .iter()
                .map(|c| quote_ident_for_engine(engine, c))
                .collect();
            let conflict_target = conflict_cols?.join(", ");
            if explicit_non_pk_cols.is_empty() {
                format!(
                    "INSERT INTO {table_ref} ({}) VALUES ({}) ON CONFLICT ({conflict_target}) DO NOTHING",
                    cols.join(", "),
                    placeholders.join(", ")
                )
            } else {
                let updates: Vec<String> = explicit_non_pk_cols
                    .iter()
                    .map(|c| {
                        let q = quote_ident_for_engine(engine, c).unwrap();
                        format!("{q} = EXCLUDED.{q}")
                    })
                    .collect();
                format!(
                    "INSERT INTO {table_ref} ({}) VALUES ({}) ON CONFLICT ({conflict_target}) DO UPDATE SET {}",
                    cols.join(", "),
                    placeholders.join(", "),
                    updates.join(", ")
                )
            }
        }
        (_, ConflictMode::Insert) => format!(
            "INSERT INTO {table_ref} ({}) VALUES ({})",
            cols.join(", "),
            placeholders.join(", ")
        ),
    };

    Ok((sql, params))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportRowOutcome {
    Inserted,
    Updated,
    Skipped,
}

pub trait ImportBatchTx {
    fn apply_row(
        &mut self,
        table: &QualifiedName,
        conflict: ConflictMode,
        pk_columns: &[String],
        row: &BTreeMap<String, ImportCell>,
    ) -> Result<ImportRowOutcome, ImportRowError>;
    fn commit(self: Box<Self>) -> Result<(), ApiError>;
    fn rollback(self: Box<Self>) -> Result<(), ApiError>;
}

pub trait ImportBackend: Send + Sync {
    fn begin_batch(&self, lease: &ConnectionLease) -> Result<Box<dyn ImportBatchTx>, ApiError>;
}

/// Executes a streaming RFC-4180 CSV import in transactional batches (always verifying `WriteCapability`).
#[allow(clippy::too_many_arguments)]
pub fn execute_csv_import<R: Read>(
    window_label: &str,
    engine: EngineKind,
    table_columns: &[String],
    capabilities: &dyn CapabilityStore,
    backend: &dyn ImportBackend,
    reader: R,
    request: &ImportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ImportResult, ApiError> {
    execute_csv_import_with_policy(
        window_label,
        true,
        engine,
        table_columns,
        capabilities,
        backend,
        reader,
        request,
        cancel_flag,
    )
}

/// Policy-aware streaming RFC-4180 CSV import:
/// - `require_capability = true` (ALL PROD and read-only connections): enforces `import` `WriteCapability`
/// - `require_capability = false` (writable DEV/STAGING connections): allows direct import while
///   retaining full RFC-4180 streaming, 4-state UPSERT, and batch-end cancel rollback.
#[allow(clippy::too_many_arguments)]
pub fn execute_csv_import_with_policy<R: Read>(
    window_label: &str,
    require_capability: bool,
    engine: EngineKind,
    table_columns: &[String],
    capabilities: &dyn CapabilityStore,
    backend: &dyn ImportBackend,
    reader: R,
    request: &ImportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ImportResult, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    if require_capability {
        capabilities
            .verify_token(
                &request.write_capability,
                &lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    import: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    if request.format != ImportFormat::Csv {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "execute_csv_import only accepts ImportFormat::Csv",
        ));
    }

    let mut csv = Rfc4180CsvReader::from_reader(reader, request.options.delimiter)?;
    let Some(header_fields) = csv.next_record()? else {
        return Err(ApiError::new(
            ErrorCode::ImportParseFailed,
            "CSV stream is empty (missing header row)",
        ));
    };
    let headers: Vec<String> = header_fields.into_iter().map(|f| f.text).collect();
    if headers.is_empty() {
        return Err(ApiError::new(
            ErrorCode::ImportParseFailed,
            "CSV header row contains no columns",
        ));
    }
    let mut seen_headers = HashSet::with_capacity(headers.len());
    for h in &headers {
        if h.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::ImportParseFailed,
                "CSV header row contains an empty column name",
            ));
        }
        if !seen_headers.insert(h.as_str()) {
            return Err(ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("CSV header row contains duplicate column '{h}'"),
            ));
        }
    }

    let batch_size = request.options.batch_size.max(1);
    let mut imported = 0usize;
    let mut updated = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut errors = Vec::new();
    let mut row_num = 1usize; // 1 = header; first data row is 2

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Ok(ImportResult {
                imported,
                updated,
                skipped,
                failed,
                cancelled: true,
                errors,
            });
        }

        let mut batch_rows = Vec::with_capacity(batch_size);
        for _ in 0..batch_size {
            match csv.next_record()? {
                Some(fields) => {
                    row_num += 1;
                    batch_rows.push((row_num, fields));
                }
                None => break,
            }
        }
        if batch_rows.is_empty() {
            break;
        }

        let mut tx = backend.begin_batch(&lease)?;
        let mut batch_inserted = 0usize;
        let mut batch_updated = 0usize;
        let mut batch_skipped = 0usize;
        let mut batch_failed = false;

        for (rno, fields) in &batch_rows {
            if cancel_flag.load(Ordering::SeqCst) {
                tx.rollback()?;
                return Ok(ImportResult {
                    imported,
                    updated,
                    skipped,
                    failed,
                    cancelled: true,
                    errors,
                });
            }
            let four_state =
                map_csv_record_to_four_state(table_columns, &headers, fields, &request.options);
            // Validate dialect SQL generation for every row
            let _ = build_import_row_sql(
                engine,
                &request.table,
                request.conflict,
                &request.primary_key_columns,
                &four_state,
            )?;

            match tx.apply_row(
                &request.table,
                request.conflict,
                &request.primary_key_columns,
                &four_state,
            ) {
                Ok(ImportRowOutcome::Inserted) => batch_inserted += 1,
                Ok(ImportRowOutcome::Updated) => batch_updated += 1,
                Ok(ImportRowOutcome::Skipped) => batch_skipped += 1,
                Err(mut row_err) => {
                    row_err.row_number = *rno;
                    errors.push(row_err);
                    failed += 1;
                    batch_failed = true;
                    break;
                }
            }
        }

        if batch_failed {
            tx.rollback()?;
            break;
        }
        // Re-check cancel flag RIGHT BEFORE commit so a cancel triggered on the
        // final row of a batch rolls back cleanly and NEVER commits a cancelled batch.
        if cancel_flag.load(Ordering::SeqCst) {
            tx.rollback()?;
            return Ok(ImportResult {
                imported,
                updated,
                skipped,
                failed,
                cancelled: true,
                errors,
            });
        }
        tx.commit()?;
        imported += batch_inserted;
        updated += batch_updated;
        skipped += batch_skipped;
    }

    Ok(ImportResult {
        imported,
        updated,
        skipped,
        failed,
        cancelled: false,
        errors,
    })
}

type StoredImportRow = BTreeMap<String, Option<String>>;

/// Pure in-memory transactional import backend for deterministic 4-state `INSERT/UPSERT/IGNORE` tests.
#[derive(Clone, Default)]
pub struct InMemoryImportBackend {
    rows: Arc<Mutex<BTreeMap<String, StoredImportRow>>>,
    cancel_after_rows: Option<(usize, Arc<AtomicBool>)>,
}

impl InMemoryImportBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_cancel_trigger(cancel_after_rows: usize, flag: Arc<AtomicBool>) -> Self {
        Self {
            rows: Arc::new(Mutex::new(BTreeMap::new())),
            cancel_after_rows: Some((cancel_after_rows, flag)),
        }
    }

    pub fn seed(&self, pk: &str, row: StoredImportRow) {
        self.rows.lock().unwrap().insert(pk.to_string(), row);
    }

    pub fn get(&self, pk: &str) -> Option<StoredImportRow> {
        self.rows.lock().unwrap().get(pk).cloned()
    }

    pub fn len(&self) -> usize {
        self.rows.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.lock().unwrap().is_empty()
    }
}

struct InMemoryImportTx {
    live: Arc<Mutex<BTreeMap<String, StoredImportRow>>>,
    staged: BTreeMap<String, StoredImportRow>,
    applied_in_tx: usize,
    cancel_trigger: Option<(usize, Arc<AtomicBool>)>,
}

impl ImportBackend for InMemoryImportBackend {
    fn begin_batch(&self, _lease: &ConnectionLease) -> Result<Box<dyn ImportBatchTx>, ApiError> {
        let staged = self.rows.lock().unwrap().clone();
        Ok(Box::new(InMemoryImportTx {
            live: Arc::clone(&self.rows),
            staged,
            applied_in_tx: 0,
            cancel_trigger: self.cancel_after_rows.clone(),
        }))
    }
}

impl ImportBatchTx for InMemoryImportTx {
    fn apply_row(
        &mut self,
        _table: &QualifiedName,
        conflict: ConflictMode,
        pk_columns: &[String],
        row: &BTreeMap<String, ImportCell>,
    ) -> Result<ImportRowOutcome, ImportRowError> {
        let mut pk_parts = Vec::with_capacity(pk_columns.len());
        for pk_col in pk_columns {
            match row.get(pk_col) {
                Some(ImportCell::Value(v)) if !v.is_empty() => pk_parts.push(v.clone()),
                _ => {
                    return Err(ImportRowError {
                        row_number: 0,
                        column: Some(pk_col.clone()),
                        error_code: ErrorCode::ImportConflict,
                        message: format!("missing or empty primary key column '{pk_col}'"),
                        retryable: false,
                    });
                }
            }
        }
        let pk_key = pk_parts.join("|");

        let outcome = if let Some(existing) = self.staged.get_mut(&pk_key) {
            match conflict {
                ConflictMode::Insert => {
                    return Err(ImportRowError {
                        row_number: 0,
                        column: pk_columns.first().cloned(),
                        error_code: ErrorCode::ImportConflict,
                        message: format!("duplicate primary key '{pk_key}'"),
                        retryable: false,
                    });
                }
                ConflictMode::Ignore => ImportRowOutcome::Skipped,
                ConflictMode::Upsert => {
                    // CRITICAL INVARIANT: ONLY update explicitly provided columns; Missing stays untouched!
                    for (col, cell) in row {
                        match cell {
                            ImportCell::Missing => {}
                            ImportCell::SqlNull => {
                                existing.insert(col.clone(), None);
                            }
                            ImportCell::EmptyString(s) | ImportCell::Value(s) => {
                                existing.insert(col.clone(), Some(s.clone()));
                            }
                        }
                    }
                    ImportRowOutcome::Updated
                }
            }
        } else {
            let mut new_row = BTreeMap::new();
            for (col, cell) in row {
                match cell {
                    ImportCell::Missing | ImportCell::SqlNull => {
                        new_row.insert(col.clone(), None);
                    }
                    ImportCell::EmptyString(s) | ImportCell::Value(s) => {
                        new_row.insert(col.clone(), Some(s.clone()));
                    }
                }
            }
            self.staged.insert(pk_key, new_row);
            ImportRowOutcome::Inserted
        };

        self.applied_in_tx += 1;
        if let Some((limit, ref flag)) = self.cancel_trigger {
            if self.applied_in_tx >= limit {
                flag.store(true, Ordering::SeqCst);
            }
        }
        Ok(outcome)
    }

    fn commit(self: Box<Self>) -> Result<(), ApiError> {
        *self.live.lock().unwrap() = self.staged;
        Ok(())
    }

    fn rollback(self: Box<Self>) -> Result<(), ApiError> {
        Ok(())
    }
}

/// Executes a slice-backed export by delegating to `execute_atomic_export_stream`.
#[allow(clippy::too_many_arguments)]
pub fn execute_atomic_export(
    window_label: &str,
    engine: EngineKind,
    allowed_export_root: &Path,
    capabilities: &dyn CapabilityStore,
    masking: &dyn MaskingPolicy,
    columns: &[ColumnMeta],
    rows: &[Vec<ValueEnvelopeV2>],
    request: &ExportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ExportResult, ApiError> {
    execute_atomic_export_stream(
        window_label,
        engine,
        allowed_export_root,
        capabilities,
        masking,
        columns,
        rows.iter().cloned().map(Ok),
        request,
        cancel_flag,
    )
}

/// Executes a true row-by-row streaming CSV / JSON / SQL export through `MaskingPolicy`
/// into an atomic same-directory temporary file. Any cancellation, truncated BLOB, disk error,
/// or drop removes the temp file and leaves the existing destination completely untouched.
#[allow(clippy::too_many_arguments)]
pub fn execute_atomic_export_stream<I>(
    window_label: &str,
    engine: EngineKind,
    allowed_export_root: &Path,
    capabilities: &dyn CapabilityStore,
    masking: &dyn MaskingPolicy,
    columns: &[ColumnMeta],
    rows: I,
    request: &ExportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ExportResult, ApiError>
where
    I: IntoIterator<Item = Result<Vec<ValueEnvelopeV2>, ApiError>>,
{
    // A synchronous iterator can never return Poll::Pending. Do not start a nested runtime.
    write_export(
        window_label,
        engine,
        allowed_export_root,
        capabilities,
        masking,
        columns,
        futures_util::stream::iter(rows),
        request,
        cancel_flag,
        None,
    )
    .now_or_never()
    .expect("iterator-backed export is synchronous")
}

#[allow(clippy::too_many_arguments)]
async fn write_export(
    window_label: &str,
    engine: EngineKind,
    allowed_export_root: &Path,
    capabilities: &dyn CapabilityStore,
    masking: &dyn MaskingPolicy,
    columns: &[ColumnMeta],
    rows: impl Stream<Item = Result<Vec<ValueEnvelopeV2>, ApiError>>,
    request: &ExportRequest,
    cancel_flag: &AtomicBool,
    remote: Option<&TransferRegistration<'_>>,
) -> Result<ExportResult, ApiError> {
    // 1. Enforce dialog/scoped filesystem boundary
    let scoped_dest = ScopedExportPath::resolve_under(
        allowed_export_root,
        Path::new(&request.destination_handle),
    )?;

    // 2. Unmasked export requires explicit verified `export_unmasked` WriteCapability
    let export_unmasked_authorized = match request.mask_mode {
        ExportMaskMode::Masked => false,
        ExportMaskMode::UnmaskedAuthorized => {
            let token = request.write_capability.as_deref().ok_or_else(|| {
                ApiError::new(
                    ErrorCode::Forbidden,
                    "unmasked export requires explicit export_unmasked WriteCapability",
                )
            })?;
            let lease = ConnectionLease {
                conn_id: request.conn_id.clone(),
                generation: ConnectionGeneration(request.generation),
            };
            capabilities
                .verify_token(
                    token,
                    &lease,
                    &request.owner_id,
                    window_label,
                    CapabilityScope {
                        export_unmasked: true,
                        ..Default::default()
                    },
                )
                .map_err(ApiError::from)?;
            true
        }
    };

    let mask_ctx = MaskingContext {
        conn_id: request.conn_id.clone(),
        table_name: Some(request.table.name.clone()),
        row_key: None,
        owner_id: request.owner_id.clone(),
        action: MaskAction::Export,
        reveal_token: None,
        export_unmasked_authorized,
    };

    let mut tmp = AtomicTempFile::create(&scoped_dest)?;
    let mut bytes_written: u64 = 0;
    let mut rows_written: usize = 0;

    let mut write_chunk = |tmp: &mut AtomicTempFile, data: &[u8]| -> Result<(), ApiError> {
        tmp.write_all_bytes(data)?;
        bytes_written += data.len() as u64;
        Ok(())
    };

    // Format header
    match request.format {
        ExportFormat::Csv => {
            if request.include_utf8_bom {
                write_chunk(&mut tmp, &[0xEF, 0xBB, 0xBF])?;
            }
            let header = columns
                .iter()
                .map(|c| escape_csv_cell(&c.name))
                .collect::<Vec<_>>()
                .join(",")
                + "\r\n";
            write_chunk(&mut tmp, header.as_bytes())?;
        }
        ExportFormat::Json => {
            write_chunk(&mut tmp, b"[\n")?;
        }
        ExportFormat::Sql => {
            let banner = format!("-- Rivet Atomic SQL Export ({})\n", request.table.name);
            write_chunk(&mut tmp, banner.as_bytes())?;
        }
    }

    let table_ref = match &request.table.schema {
        Some(s) => format!(
            "{}.{}",
            quote_ident_for_engine(engine, s)?,
            quote_ident_for_engine(engine, &request.table.name)?
        ),
        None => quote_ident_for_engine(engine, &request.table.name)?,
    };
    let quoted_cols: Result<Vec<String>, ApiError> = columns
        .iter()
        .map(|c| quote_ident_for_engine(engine, &c.name))
        .collect();
    let col_list = quoted_cols?.join(", ");

    futures_util::pin_mut!(rows);
    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Ok(cancelled_export(rows_written, bytes_written));
        }
        let next = if let Some(task) = remote {
            // Most rows are already buffered. Only allocate a timer and subscribe
            // to cancellation when the pinned stream actually needs to wait.
            if let Some(ready) = rows.next().now_or_never() {
                ready
            } else {
                let (budget, phase) = if rows_written == 0 {
                    (EXPORT_FIRST, "firstRow")
                } else {
                    (EXPORT_IDLE, "idle")
                };
                tokio::select! {
                    biased;
                    _ = task.cancelled() => return Ok(cancelled_export(rows_written, bytes_written)),
                    row = tokio::time::timeout(budget, rows.next()) => row.map_err(|_| export_timeout(phase))?,
                }
            }
        } else {
            rows.next().await
        };
        let Some(row_res) = next else { break };
        let idx = rows_written;
        let raw_cells = row_res?;
        // Refuse silent BLOB truncation before writing a single byte for this row
        for cell in &raw_cells {
            ensure_lossless_export_cell(cell)?;
        }

        let owned = OwnedRow {
            columns: columns.to_vec(),
            cells: raw_cells,
        };
        let safe_row = masking.apply(&mask_ctx, owned).map_err(ApiError::from)?;
        masking
            .assert_export_safe(&mask_ctx, std::slice::from_ref(&safe_row))
            .map_err(ApiError::from)?;

        match request.format {
            ExportFormat::Csv => {
                let line = safe_row
                    .cells
                    .iter()
                    .map(|cell| encode_csv_value(cell, &request.csv_null_token))
                    .collect::<Vec<_>>()
                    .join(",")
                    + "\r\n";
                write_chunk(&mut tmp, line.as_bytes())?;
            }
            ExportFormat::Json => {
                let mut obj = serde_json::Map::with_capacity(columns.len());
                for (col, cell) in columns.iter().zip(safe_row.cells.iter()) {
                    let val = match cell {
                        ValueEnvelopeV2::Null { .. } => serde_json::Value::Null,
                        _ => serde_json::Value::String(envelope_to_plain_text(cell)),
                    };
                    obj.insert(col.name.clone(), val);
                }
                let prefix = if idx == 0 { "  " } else { ",\n  " };
                let line = format!("{prefix}{}", serde_json::Value::Object(obj));
                write_chunk(&mut tmp, line.as_bytes())?;
            }
            ExportFormat::Sql => {
                let vals = safe_row
                    .cells
                    .iter()
                    .map(|cell| envelope_to_sql_literal(engine, cell))
                    .collect::<Vec<_>>()
                    .join(", ");
                let stmt = format!("INSERT INTO {table_ref} ({col_list}) VALUES ({vals});\n");
                write_chunk(&mut tmp, stmt.as_bytes())?;
            }
        }
        rows_written += 1;
    }

    if request.format == ExportFormat::Json {
        write_chunk(&mut tmp, b"\n]\n")?;
    }

    if cancel_flag.load(Ordering::SeqCst) {
        return Ok(cancelled_export(rows_written, bytes_written));
    }

    let final_path = tmp.commit()?;
    Ok(ExportResult {
        rows_written,
        bytes_written,
        cancelled: false,
        destination_path: Some(final_path.to_string_lossy().into_owned()),
    })
}

fn ensure_lossless_export_cell(val: &ValueEnvelopeV2) -> Result<(), ApiError> {
    if let ValueEnvelopeV2::Blob {
        byte_len,
        preview_hex,
        truncated,
    } = val
    {
        if *truncated || (preview_hex.len() / 2) as u64 != *byte_len {
            return Err(ApiError::new(
                ErrorCode::PrecisionLoss,
                format!(
                    "refusing to export truncated BLOB ({} of {} bytes present in preview envelope)",
                    preview_hex.len() / 2,
                    byte_len
                ),
            ));
        }
    }
    Ok(())
}

fn escape_csv_cell(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

/// Encodes a cell for CSV so SQL NULL (`csv_null_token`, default `\N`) is never
/// confused with an empty string `""` (explicitly double-quoted as `""`).
fn encode_csv_value(val: &ValueEnvelopeV2, null_token: &str) -> String {
    match val {
        ValueEnvelopeV2::Null { .. } => null_token.to_string(),
        _ => {
            let text = envelope_to_plain_text(val);
            if text.is_empty() || text == null_token {
                format!("\"{}\"", text.replace('"', "\"\""))
            } else {
                escape_csv_cell(&text)
            }
        }
    }
}

fn envelope_to_plain_text(val: &ValueEnvelopeV2) -> String {
    match val {
        ValueEnvelopeV2::Null { .. } => String::new(),
        ValueEnvelopeV2::Int64 { text, .. }
        | ValueEnvelopeV2::UInt64 { text }
        | ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Float64 { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => text.clone(),
        ValueEnvelopeV2::Blob { preview_hex, .. } => format!("0x{preview_hex}"),
    }
}

pub(crate) fn envelope_to_sql_literal(engine: EngineKind, val: &ValueEnvelopeV2) -> String {
    match val {
        ValueEnvelopeV2::Null { .. } => "NULL".into(),
        ValueEnvelopeV2::Int64 { text, .. }
        | ValueEnvelopeV2::UInt64 { text }
        | ValueEnvelopeV2::Decimal { text, .. } => text.clone(),
        ValueEnvelopeV2::Blob { preview_hex, .. } => match engine {
            EngineKind::Postgres => format!("decode('{preview_hex}', 'hex')"),
            EngineKind::Sqlite | EngineKind::Mysql => format!("X'{preview_hex}'"),
        },
        other => format!("'{}'", envelope_to_plain_text(other).replace('\'', "''")),
    }
}

/// Runtime-managed sandboxed root directory for scoped import/export dialog handles.
#[derive(Debug, Clone)]
pub struct RuntimeExportRoot(pub std::path::PathBuf);

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTransferSummary {
    pub task_id: String,
    pub kind: String,
    pub conn_id: Option<String>,
    pub started_at: String,
    pub cancel_requested: bool,
}

#[derive(Debug)]
struct ActiveTransferEntry {
    kind: String,
    conn_id: Option<String>,
    started_at: String,
    flag: Arc<AtomicBool>,
    wake: Arc<Notify>,
}

/// Backend registry of active transfer/backup/restore cancellation flags (`task_id -> entry`)
/// so `transfer_cancel` and Activity Monitor genuinely observe and interrupt running tasks (R2-09 / P1).
#[derive(Default)]
pub struct TransferTaskRegistry {
    entries: Mutex<HashMap<String, ActiveTransferEntry>>,
}

pub(crate) struct TransferRegistration<'a> {
    registry: &'a TransferTaskRegistry,
    pub(crate) id: String,
    pub(crate) flag: Arc<AtomicBool>,
    wake: Arc<Notify>,
}

impl TransferRegistration<'_> {
    async fn cancelled(&self) {
        // One waiter per task. notify_one stores a permit even between the
        // atomic check and polling notified() for the first time.
        if !self.flag.load(Ordering::SeqCst) {
            self.wake.notified().await;
        }
    }
}

impl Drop for TransferRegistration<'_> {
    fn drop(&mut self) {
        self.registry.finish(&self.id);
    }
}

impl TransferTaskRegistry {
    pub(crate) fn start(
        &self,
        requested: Option<&str>,
        kind: &str,
        conn_id: &str,
    ) -> Result<TransferRegistration<'_>, ApiError> {
        let id = match requested {
            Some(id) => uuid::Uuid::parse_str(id)
                .map_err(|_| ApiError::new(ErrorCode::InvalidRequest, "invalid transfer ID"))?
                .to_string(),
            None => format!("{kind}-{}", uuid::Uuid::new_v4()),
        };
        let mut entries = self.entries.lock().unwrap();
        if entries.contains_key(&id) {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                "transfer already running",
            ));
        }
        let flag = Arc::new(AtomicBool::new(false));
        let wake = Arc::new(Notify::new());
        entries.insert(
            id.clone(),
            ActiveTransferEntry {
                kind: kind.to_owned(),
                conn_id: Some(conn_id.to_owned()),
                started_at: chrono::Utc::now().to_rfc3339(),
                flag: flag.clone(),
                wake: wake.clone(),
            },
        );
        Ok(TransferRegistration {
            registry: self,
            id,
            flag,
            wake,
        })
    }

    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, task_id: impl Into<String>) -> Arc<AtomicBool> {
        let id = task_id.into();
        let kind = id.split('-').next().unwrap_or("transfer").to_string();
        self.register_with_meta(id, kind, None)
    }

    pub fn register_with_meta(
        &self,
        task_id: impl Into<String>,
        kind: impl Into<String>,
        conn_id: Option<String>,
    ) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.entries.lock().unwrap().insert(
            task_id.into(),
            ActiveTransferEntry {
                kind: kind.into(),
                conn_id,
                started_at: chrono::Utc::now().to_rfc3339(),
                flag: Arc::clone(&flag),
                wake: Arc::new(Notify::new()),
            },
        );
        flag
    }

    pub fn list_active(&self, conn_id: Option<&str>) -> Vec<ActiveTransferSummary> {
        let map = self.entries.lock().unwrap();
        let mut out = Vec::new();
        for (task_id, entry) in map.iter() {
            if let Some(cid) = conn_id {
                if entry.conn_id.as_deref() != Some(cid) {
                    continue;
                }
            }
            out.push(ActiveTransferSummary {
                task_id: task_id.clone(),
                kind: entry.kind.clone(),
                conn_id: entry.conn_id.clone(),
                started_at: entry.started_at.clone(),
                cancel_requested: entry.flag.load(Ordering::SeqCst),
            });
        }
        out
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        if let Some(entry) = self.entries.lock().unwrap().get(task_id) {
            entry.flag.store(true, Ordering::SeqCst);
            entry.wake.notify_one();
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) -> usize {
        let map = self.entries.lock().unwrap();
        for entry in map.values() {
            entry.flag.store(true, Ordering::SeqCst);
            entry.wake.notify_one();
        }
        map.len()
    }

    pub fn finish(&self, task_id: &str) {
        self.entries.lock().unwrap().remove(task_id);
    }
}

/// Real SQLite transactional import backend executing parameterized 4-state `INSERT`/`UPSERT`/`IGNORE`
/// with exact `Inserted` vs `Updated` outcome detection (R2-11).
pub struct SqliteImportBackend {
    db_path: std::path::PathBuf,
}

impl SqliteImportBackend {
    pub fn new(db_path: impl Into<std::path::PathBuf>) -> Self {
        Self {
            db_path: db_path.into(),
        }
    }
}

struct SqliteImportTx {
    conn: rusqlite::Connection,
    finished: bool,
}

impl Drop for SqliteImportTx {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }
}

impl ImportBackend for SqliteImportBackend {
    fn begin_batch(&self, _lease: &ConnectionLease) -> Result<Box<dyn ImportBatchTx>, ApiError> {
        let conn = rusqlite::Connection::open(&self.db_path).map_err(|e| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("failed to open SQLite DB for import batch: {e}"),
            )
        })?;
        conn.execute_batch("BEGIN IMMEDIATE")
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        Ok(Box::new(SqliteImportTx {
            conn,
            finished: false,
        }))
    }
}

impl ImportBatchTx for SqliteImportTx {
    fn apply_row(
        &mut self,
        table: &QualifiedName,
        conflict: ConflictMode,
        pk_columns: &[String],
        row: &BTreeMap<String, ImportCell>,
    ) -> Result<ImportRowOutcome, ImportRowError> {
        // R2-11: Check whether PK already exists before UPSERT so new rows count as Inserted, not Updated!
        let existed_before = if conflict == ConflictMode::Upsert && !pk_columns.is_empty() {
            let mut pk_preds = Vec::with_capacity(pk_columns.len());
            let mut pk_vals = Vec::with_capacity(pk_columns.len());
            let mut all_pks_present = true;
            for pk_col in pk_columns {
                match row.get(pk_col) {
                    Some(ImportCell::Value(v)) | Some(ImportCell::EmptyString(v)) => {
                        let q =
                            quote_ident_for_engine(EngineKind::Sqlite, pk_col).map_err(|e| {
                                ImportRowError {
                                    row_number: 0,
                                    column: Some(pk_col.clone()),
                                    error_code: e.code,
                                    message: e.message,
                                    retryable: false,
                                }
                            })?;
                        pk_preds.push(format!("{q} = ?"));
                        pk_vals.push(rusqlite::types::Value::Text(v.clone()));
                    }
                    _ => {
                        all_pks_present = false;
                        break;
                    }
                }
            }
            if all_pks_present {
                let table_ref = quote_ident_for_engine(EngineKind::Sqlite, &table.name)
                    .unwrap_or_else(|_| format!("\"{}\"", table.name));
                let check_sql = format!(
                    "SELECT 1 FROM {table_ref} WHERE {} LIMIT 1",
                    pk_preds.join(" AND ")
                );
                self.conn
                    .query_row(
                        &check_sql,
                        rusqlite::params_from_iter(pk_vals.iter()),
                        |_| Ok(true),
                    )
                    .unwrap_or(false)
            } else {
                false
            }
        } else {
            false
        };

        let (sql, raw_params) =
            build_import_row_sql(EngineKind::Sqlite, table, conflict, pk_columns, row).map_err(
                |e| ImportRowError {
                    row_number: 0,
                    column: None,
                    error_code: e.code,
                    message: e.message,
                    retryable: false,
                },
            )?;
        let params: Vec<rusqlite::types::Value> = raw_params
            .into_iter()
            .map(|opt| match opt {
                None => rusqlite::types::Value::Null,
                Some(s) => rusqlite::types::Value::Text(s),
            })
            .collect();
        let affected = self
            .conn
            .execute(&sql, rusqlite::params_from_iter(params.iter()))
            .map_err(|e| ImportRowError {
                row_number: 0,
                column: None,
                error_code: ErrorCode::ImportConflict,
                message: e.to_string(),
                retryable: false,
            })?;
        if affected == 0 && conflict == ConflictMode::Ignore {
            Ok(ImportRowOutcome::Skipped)
        } else if conflict == ConflictMode::Upsert && existed_before {
            Ok(ImportRowOutcome::Updated)
        } else {
            Ok(ImportRowOutcome::Inserted)
        }
    }

    fn commit(mut self: Box<Self>) -> Result<(), ApiError> {
        self.conn
            .execute_batch("COMMIT")
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        self.finished = true;
        Ok(())
    }

    fn rollback(mut self: Box<Self>) -> Result<(), ApiError> {
        self.conn
            .execute_batch("ROLLBACK")
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        self.finished = true;
        Ok(())
    }
}

/// Issues an opaque backend-owned `scoped-file-...` **ExportDestination** handle inside
/// `RuntimeExportRoot` so frontend callers never pass raw OS paths and export destinations
/// can NEVER be confused with import sources (R4-03 / P1-2).
#[tauri::command]
pub fn transfer_register_scoped_file(
    export_root: tauri::State<'_, Arc<RuntimeExportRoot>>,
    scoped_files: tauri::State<'_, Arc<crate::storage::paths::ScopedFileRegistry>>,
    relative_path: String,
) -> Result<String, ApiError> {
    std::fs::create_dir_all(&export_root.0)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    scoped_files.register_for_purpose_under(
        &export_root.0,
        Path::new(&relative_path),
        ScopedFilePurpose::ExportDestination,
    )
}

/// Stages user-selected CSV content from the frontend file picker into an isolated file under
/// `RuntimeExportRoot/staged-imports/` and returns its opaque **ImportSource** handle (R2-08 / R4-03).
#[tauri::command]
pub fn transfer_stage_import_bytes(
    export_root: tauri::State<'_, Arc<RuntimeExportRoot>>,
    scoped_files: tauri::State<'_, Arc<crate::storage::paths::ScopedFileRegistry>>,
    file_name: String,
    content: String,
) -> Result<String, ApiError> {
    let safe_name: String = file_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(64)
        .collect();
    let final_name = if safe_name.is_empty() {
        "import.csv".to_string()
    } else {
        safe_name
    };
    let stage_dir = export_root.0.join("staged-imports");
    std::fs::create_dir_all(&stage_dir)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let rel = format!("staged-imports/{}-{final_name}", uuid::Uuid::new_v4());
    let scoped = ScopedExportPath::resolve_under(&export_root.0, Path::new(&rel))?;
    let mut tmp = AtomicTempFile::create(&scoped)?;
    tmp.write_all_bytes(content.as_bytes())?;
    let _ = tmp.commit()?;
    scoped_files.register_for_purpose_under(
        &export_root.0,
        Path::new(&rel),
        ScopedFilePurpose::ImportSource,
    )
}

/// Flips the backend `AtomicBool` cancel flag for an active transfer task (or all active transfers) (R2-09).
#[tauri::command]
pub fn transfer_cancel(
    transfers: tauri::State<'_, Arc<TransferTaskRegistry>>,
    task_id: Option<String>,
) -> Result<bool, ApiError> {
    let id = task_id
        .ok_or_else(|| ApiError::new(ErrorCode::InvalidRequest, "请选择要取消的传输任务"))?;
    Ok(transfers.cancel(&id))
}

/// Testable CSV import runner that wraps `execute_csv_import_with_policy` in full AEAD audit
/// lifecycle (`Pending` -> `Committed` / `Failed`), distinguishing committed, cancelled, partial,
/// and failed outcomes (Round 4 P1-1).
#[allow(clippy::too_many_arguments)]
pub fn execute_csv_import_with_audit<R: Read>(
    window_label: &str,
    require_capability: bool,
    engine: EngineKind,
    table_columns: &[String],
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    backend: &dyn ImportBackend,
    reader: R,
    request: &ImportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ImportResult, ApiError> {
    // 1. Enforce capability FIRST so unauthorized PROD requests return FORBIDDEN before audit
    if require_capability {
        let lease = ConnectionLease {
            conn_id: request.conn_id.clone(),
            generation: ConnectionGeneration(request.generation),
        };
        capabilities
            .verify_token(
                &request.write_capability,
                &lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    import: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    // 2. Append AEAD-sealed `Pending` audit intent before touching target DB
    let audit_id = uuid::Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&serde_json::json!({
        "table": request.table,
        "format": request.format,
        "conflict": request.conflict,
        "primaryKeyColumns": request.primary_key_columns,
        "batchSize": request.options.batch_size,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;

    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::Import,
            request_hash,
            target: Some(request.table.clone()),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "conflict": request.conflict,
                "format": request.format,
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    // 3. Execute CSV import (capability already verified above when required)
    let res = execute_csv_import_with_policy(
        window_label,
        require_capability,
        engine,
        table_columns,
        capabilities,
        backend,
        reader,
        request,
        cancel_flag,
    );

    // 4. Finalize audit record to terminal state (never leave `pending`)
    match &res {
        Ok(ok) => {
            let outcome = if ok.cancelled {
                "cancelled"
            } else if ok.failed > 0 && (ok.imported > 0 || ok.updated > 0) {
                "partial"
            } else if ok.failed > 0 {
                "failed"
            } else {
                "committed"
            };
            let final_status = if outcome == "committed" {
                AuditStatus::Committed
            } else {
                AuditStatus::Failed
            };
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "outcome": outcome,
                "imported": ok.imported,
                "updated": ok.updated,
                "skipped": ok.skipped,
                "failed": ok.failed,
                "cancelled": ok.cancelled,
            }))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            let after_sealed = audit_sink
                .seal_payload(&after_bytes)
                .map_err(ApiError::from)?;
            audit_sink
                .update_status(&audit_id, final_status, Some(after_sealed))
                .map_err(ApiError::from)?;
            audit_sink.flush().map_err(ApiError::from)?;
        }
        Err(err) => {
            let err_bytes = serde_json::to_vec(&serde_json::json!({
                "outcome": "failed",
                "errorCode": err.code,
            }))
            .unwrap_or_default();
            let after_sealed = audit_sink.seal_payload(&err_bytes).ok();
            let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, after_sealed);
            let _ = audit_sink.flush();
        }
    }

    res
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn import_start(
    window: tauri::WebviewWindow,
    registry: tauri::State<'_, Arc<crate::drivers::lease::ConnectionRegistry>>,
    capabilities: tauri::State<'_, Arc<dyn CapabilityStore>>,
    audit_store: tauri::State<'_, Arc<SqliteAuditStore>>,
    scoped_files: tauri::State<'_, Arc<crate::storage::paths::ScopedFileRegistry>>,
    transfers: tauri::State<'_, Arc<TransferTaskRegistry>>,
    request: ImportRequest,
) -> Result<ImportResult, ApiError> {
    let window_label = window.label().to_string();
    let scoped_src =
        scoped_files.resolve_handle_for(&request.source_handle, ScopedFilePurpose::ImportSource)?;
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;

    let cap_store = Arc::clone(capabilities.inner());
    let audit_arc = Arc::clone(audit_store.inner());
    let transfers_arc = Arc::clone(transfers.inner());
    let registration =
        transfers_arc.start(request.task_id.as_deref(), "import", &request.conn_id)?;
    let cancel_flag = registration.flag.clone();

    let join_res = tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(&db_path)
            .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
        let pragma = format!(
            "PRAGMA table_info(\"{}\")",
            request.table.name.replace('"', "\"\"")
        );
        let mut stmt = conn
            .prepare(&pragma)
            .map_err(|e| ApiError::new(ErrorCode::InvalidRequest, e.to_string()))?;
        let table_cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        drop(conn);

        if table_cols.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("target table '{}' not found", request.table.name),
            ));
        }

        let file = std::fs::File::open(scoped_src.as_path()).map_err(|e| {
            ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("failed to open scoped import file: {e}"),
            )
        })?;
        let backend = SqliteImportBackend::new(db_path);
        execute_csv_import_with_audit(
            &window_label,
            cfg.read_only,
            EngineKind::Sqlite,
            &table_cols,
            cap_store.as_ref(),
            audit_arc.as_ref(),
            &backend,
            file,
            &request,
            &cancel_flag,
        )
    })
    .await;

    join_res
        .map_err(|e| ApiError::new(ErrorCode::Internal, format!("import worker panicked: {e}")))?
}

/// Executes a true row-by-row streaming SQLite export (R2-10 & P0-05 & P0-C):
/// - Supports both table export (`SELECT * FROM <table>`) and arbitrary read-only SQL query export (`request.sql`)
/// - Validates SQL via `DefaultSqlGuard` (`ReadOnly`, single statement)
/// - Streams rows directly from `rusqlite::Rows` without materializing a 2D `Vec`
/// - Preserves full column headers even for 0-row empty tables
/// - Supports real cancellation via `TransferTaskRegistry`
pub fn stream_sqlite_export_to_atomic_file(
    window_label: &str,
    db_path: &Path,
    export_root: &Path,
    capabilities: &dyn CapabilityStore,
    masking: &dyn MaskingPolicy,
    request: &ExportRequest,
    cancel_flag: &AtomicBool,
) -> Result<ExportResult, ApiError> {
    use crate::security::sql_guard::{
        DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
    };

    let sql = match request
        .sql
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom_sql) => custom_sql.to_string(),
        None => format!(
            "SELECT * FROM {}",
            quote_ident_for_engine(EngineKind::Sqlite, &request.table.name)?
        ),
    };
    DefaultSqlGuard
        .analyze(SqlGuardRequest {
            dialect: SqlDialect::Sqlite,
            sql: &sql,
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .map_err(ApiError::from)?;

    let conn = crate::sqlite::open_readonly_worker_conn(db_path)
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    let decl_by_col = crate::drivers::sqlite::collect_sqlite_declared_types_for_sql(&conn, &sql);
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| ApiError::new(ErrorCode::InvalidRequest, e.to_string()))?;
    let col_count = stmt.column_count();
    let columns: Vec<ColumnMeta> = (0..col_count)
        .map(|idx| {
            let name = stmt.column_name(idx).unwrap_or("col").to_string();
            let decl = decl_by_col.get(&name).cloned();
            ColumnMeta {
                name,
                data_type: decl.unwrap_or_else(|| "TEXT".into()),
                nullable: true,
                is_primary_key: false,
            }
        })
        .collect();
    let col_decls: Vec<Option<String>> = columns
        .iter()
        .map(|c| decl_by_col.get(&c.name).cloned())
        .collect();

    let rows = stmt
        .query([])
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

    struct SqliteStreamingRowIter<'stmt, 'decls> {
        rows: rusqlite::Rows<'stmt>,
        col_decls: &'decls [Option<String>],
    }

    impl Iterator for SqliteStreamingRowIter<'_, '_> {
        type Item = Result<Vec<ValueEnvelopeV2>, ApiError>;

        fn next(&mut self) -> Option<Self::Item> {
            match self.rows.next() {
                Ok(Some(row)) => {
                    let mut cells = Vec::with_capacity(self.col_decls.len());
                    for (idx, decl) in self.col_decls.iter().enumerate() {
                        match row.get_ref(idx) {
                            Ok(vr) => cells
                                .push(crate::sqlite::value_ref_to_envelope_v2(vr, decl.as_deref())),
                            Err(e) => {
                                return Some(Err(ApiError::new(
                                    ErrorCode::Internal,
                                    e.to_string(),
                                )));
                            }
                        }
                    }
                    Some(Ok(cells))
                }
                Ok(None) => None,
                Err(e) => Some(Err(ApiError::new(ErrorCode::Internal, e.to_string()))),
            }
        }
    }

    let iter = SqliteStreamingRowIter {
        rows,
        col_decls: &col_decls,
    };

    execute_atomic_export_stream(
        window_label,
        EngineKind::Sqlite,
        export_root,
        capabilities,
        masking,
        &columns,
        iter,
        request,
        cancel_flag,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_start(
    window: tauri::WebviewWindow,
    registry: tauri::State<'_, Arc<crate::drivers::lease::ConnectionRegistry>>,
    capabilities: tauri::State<'_, Arc<dyn CapabilityStore>>,
    masking: tauri::State<'_, Arc<crate::security::masking::DefaultMaskingPolicy>>,
    scoped_files: tauri::State<'_, Arc<crate::storage::paths::ScopedFileRegistry>>,
    export_root: tauri::State<'_, Arc<RuntimeExportRoot>>,
    transfers: tauri::State<'_, Arc<TransferTaskRegistry>>,
    request: ExportRequest,
) -> Result<ExportResult, ApiError> {
    export_with_stores(
        window.label().to_owned(),
        registry.as_ref(),
        Arc::clone(capabilities.inner()),
        Arc::clone(masking.inner()),
        scoped_files.as_ref(),
        export_root.0.clone(),
        transfers.as_ref(),
        request,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn export_with_stores(
    window_label: String,
    registry: &crate::drivers::lease::ConnectionRegistry,
    cap_store: Arc<dyn CapabilityStore>,
    mask_policy: Arc<crate::security::masking::DefaultMaskingPolicy>,
    scoped_files: &crate::storage::paths::ScopedFileRegistry,
    root_path: std::path::PathBuf,
    transfers: &TransferTaskRegistry,
    request: ExportRequest,
) -> Result<ExportResult, ApiError> {
    use crate::drivers::EngineDriver;
    use crate::security::sql_guard::{
        DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
    };

    // Validate ExportDestination purpose AND consume handle atomically (single-use guarantee, R4-03 / P1-2)
    let scoped_dest = scoped_files.take_handle_for(
        &request.destination_handle,
        ScopedFilePurpose::ExportDestination,
    )?;
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;

    let mut resolved_req = request;
    resolved_req.destination_handle = scoped_dest.as_path().to_string_lossy().into_owned();

    let registration = transfers.start(
        resolved_req.task_id.as_deref(),
        "export",
        &resolved_req.conn_id,
    )?;
    let cancel_flag = registration.flag.clone();

    match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let cancel_c = Arc::clone(&cancel_flag);
            tokio::task::spawn_blocking(move || {
                stream_sqlite_export_to_atomic_file(
                    &window_label,
                    &db_path,
                    &root_path,
                    cap_store.as_ref(),
                    mask_policy.as_ref(),
                    &resolved_req,
                    &cancel_c,
                )
            })
            .await
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("export worker panicked: {e}"))
            })?
        }
        remote => {
            let (engine, dialect) = match remote {
                EngineDriver::Postgres(_) => (EngineKind::Postgres, SqlDialect::Postgres),
                EngineDriver::Mysql(_) => (EngineKind::Mysql, SqlDialect::Mysql),
                _ => unreachable!(),
            };
            let sql = match resolved_req
                .sql
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(s) => s.to_owned(),
                None => {
                    let table = quote_ident_for_engine(engine, &resolved_req.table.name)?;
                    match &resolved_req.table.schema {
                        Some(schema) => format!(
                            "SELECT * FROM {}.{table}",
                            quote_ident_for_engine(engine, schema)?
                        ),
                        None => format!("SELECT * FROM {table}"),
                    }
                }
            };
            DefaultSqlGuard
                .analyze(SqlGuardRequest {
                    dialect,
                    sql: &sql,
                    mode: SqlExecutionMode::ReadOnly,
                    allow_multi_statement: false,
                })
                .map_err(ApiError::from)?;
            // Describe and stream on the same connection. No result-sized intermediate vectors,
            // and even a zero-row CSV has column headings.
            macro_rules! stream_remote {
                ($driver:expr, $decode:path) => {{
                    let pool = $driver.query_pool(&lease.conn_id).ok_or_else(|| {
                        ApiError::new(ErrorCode::ConnectionClosed, "export connection closed")
                    })?;
                    let mut conn = tokio::select! {
                        biased;
                        _ = registration.cancelled() => return Ok(cancelled_export(0, 0)),
                        acquired = pool.acquire() => acquired.map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?,
                    };
                    let result = async {
                        let description = tokio::select! {
                            biased;
                            _ = registration.cancelled() => return Ok(cancelled_export(0, 0)),
                            description = tokio::time::timeout(EXPORT_FIRST, (&mut *conn).describe(&sql)) => description
                                .map_err(|_| export_timeout("describe"))?
                                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?,
                        };
                        let columns: Vec<_> = description
                            .columns()
                            .iter()
                            .map(|c| ColumnMeta {
                                name: c.name().to_owned(),
                                data_type: c.type_info().name().to_owned(),
                                nullable: true,
                                is_primary_key: false,
                            })
                            .collect();
                        let rows = sqlx::query(&sql).fetch(&mut *conn).map(|result| {
                            let row = result
                                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                            (0..row.columns().len())
                                .map(|i| $decode(&row, i).map_err(ApiError::from))
                                .collect()
                        });
                        write_export(
                            &window_label,
                            engine,
                            &root_path,
                            cap_store.as_ref(),
                            mask_policy.as_ref(),
                            &columns,
                            rows,
                            &resolved_req,
                            &cancel_flag,
                            Some(&registration),
                        ).await
                    }.await;
                    // No unread results may re-enter the pool. Detach synchronously
                    // so an unresponsive peer cannot hold a pool permit on close.
                    if !matches!(&result, Ok(done) if !done.cancelled) {
                        drop(conn.detach());
                    }
                    result
                }};
            }
            match remote {
                EngineDriver::Postgres(pg) => {
                    stream_remote!(pg, crate::drivers::postgres::pg_row_value_to_envelope_v2)
                }
                EngineDriver::Mysql(my) => {
                    stream_remote!(my, crate::drivers::mysql::mysql_row_value_to_envelope_v2)
                }
                _ => unreachable!(),
            }
        }
    }
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    #[test]
    fn concurrent_transfers_cancel_independently_and_unregister_on_drop() {
        let registry = TransferTaskRegistry::new();
        let id = uuid::Uuid::new_v4().to_string();
        let first = registry.start(Some(&id), "backup", "a").unwrap();
        let second = registry.start(None, "export", "b").unwrap();
        assert!(registry.start(Some(&id), "restore", "c").is_err());
        assert!(registry.cancel(&id));
        assert!(first.flag.load(Ordering::SeqCst));
        assert!(!second.flag.load(Ordering::SeqCst));
        drop(first);
        assert!(!registry.cancel(&id));
        assert_eq!(registry.list_active(None).len(), 1);
        drop(second);
        assert!(registry.list_active(None).is_empty());
    }
}
