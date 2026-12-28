use crate::api::protocol_v1::{ApiError, ErrorCode};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

/// Resolves local application storage paths for `rivet_meta.db`.
#[derive(Debug, Clone)]
pub struct MetaPaths {
    base_dir: PathBuf,
}

impl MetaPaths {
    pub fn new(base_dir: impl Into<PathBuf>) -> Self {
        Self {
            base_dir: base_dir.into(),
        }
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn meta_db_path(&self) -> PathBuf {
        self.base_dir.join("rivet_meta.db")
    }

    pub fn ensure_parent_dir(&self) -> Result<(), std::io::Error> {
        fs::create_dir_all(&self.base_dir)
    }
}

/// Purpose tag separating staged CSV import sources from export destinations so
/// an import handle can NEVER be overwritten by `export_start` and vice versa (R4-03 / P1-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopedFilePurpose {
    ImportSource,
    ExportDestination,
}

#[derive(Debug, Clone)]
struct ScopedHandleEntry {
    path: ScopedExportPath,
    purpose: ScopedFilePurpose,
}

/// Backend-owned registry mapping opaque dialog-issued file handles to validated
/// `ScopedExportPath` values + strict purpose tags so frontend callers never pass arbitrary raw OS paths.
#[derive(Default)]
pub struct ScopedFileRegistry {
    handles: Mutex<HashMap<String, ScopedHandleEntry>>,
}

impl ScopedFileRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_under(
        &self,
        allowed_root: &Path,
        candidate: &Path,
    ) -> Result<String, ApiError> {
        self.register_for_purpose_under(
            allowed_root,
            candidate,
            ScopedFilePurpose::ExportDestination,
        )
    }

    pub fn register_for_purpose_under(
        &self,
        allowed_root: &Path,
        candidate: &Path,
        purpose: ScopedFilePurpose,
    ) -> Result<String, ApiError> {
        let scoped = ScopedExportPath::resolve_under(allowed_root, candidate)?;
        let handle = format!("scoped-file-{}", Uuid::new_v4());
        self.handles
            .lock()
            .expect("scoped file registry mutex poisoned")
            .insert(
                handle.clone(),
                ScopedHandleEntry {
                    path: scoped,
                    purpose,
                },
            );
        Ok(handle)
    }

    pub fn resolve_handle(&self, handle: &str) -> Result<ScopedExportPath, ApiError> {
        self.handles
            .lock()
            .expect("scoped file registry mutex poisoned")
            .get(handle)
            .map(|e| e.path.clone())
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ExportPathDenied,
                    "unrecognized or revoked scoped file handle",
                )
            })
    }

    pub fn resolve_handle_for(
        &self,
        handle: &str,
        expected: ScopedFilePurpose,
    ) -> Result<ScopedExportPath, ApiError> {
        let guard = self
            .handles
            .lock()
            .expect("scoped file registry mutex poisoned");
        let entry = guard.get(handle).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "unrecognized, consumed, or revoked scoped file handle",
            )
        })?;
        if entry.purpose != expected {
            return Err(ApiError::new(
                ErrorCode::ExportPathDenied,
                format!(
                    "scoped file handle purpose mismatch: expected {:?}, got {:?}",
                    expected, entry.purpose
                ),
            ));
        }
        Ok(entry.path.clone())
    }

    /// Validates handle purpose and atomically consumes it (single-use export destination guarantee).
    pub fn take_handle_for(
        &self,
        handle: &str,
        expected: ScopedFilePurpose,
    ) -> Result<ScopedExportPath, ApiError> {
        let mut guard = self
            .handles
            .lock()
            .expect("scoped file registry mutex poisoned");
        let entry = guard.get(handle).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "unrecognized, already-consumed, or revoked scoped file handle",
            )
        })?;
        if entry.purpose != expected {
            return Err(ApiError::new(
                ErrorCode::ExportPathDenied,
                format!(
                    "scoped file handle purpose mismatch: expected {:?}, got {:?}",
                    expected, entry.purpose
                ),
            ));
        }
        Ok(guard.remove(handle).expect("checked entry exists").path)
    }

    pub fn revoke(&self, handle: &str) {
        self.handles
            .lock()
            .expect("scoped file registry mutex poisoned")
            .remove(handle);
    }
}

/// Validated export destination path guaranteed to reside inside an explicitly granted dialog/scoped directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedExportPath {
    path: PathBuf,
}

impl ScopedExportPath {
    /// Resolves `relative_or_scoped` strictly inside `allowed_root`, rejecting `..` traversal,
    /// NUL bytes, or paths escaping `allowed_root` with `EXPORT_PATH_DENIED`.
    pub fn resolve_under(allowed_root: &Path, candidate: &Path) -> Result<Self, ApiError> {
        let raw_str = candidate.to_string_lossy();
        if raw_str.trim().is_empty() || raw_str.contains('\0') {
            return Err(ApiError::new(
                ErrorCode::ExportPathDenied,
                "export destination path must be non-empty and contain no NUL bytes",
            ));
        }

        for comp in candidate.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(ApiError::new(
                    ErrorCode::ExportPathDenied,
                    "export path traversal ('..') is denied",
                ));
            }
        }

        let canonical_root = fs::canonicalize(allowed_root).map_err(|e| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                format!("export root directory is inaccessible: {e}"),
            )
        })?;

        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            canonical_root.join(candidate)
        };

        let parent = joined.parent().ok_or_else(|| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "export destination missing parent directory",
            )
        })?;
        let file_name = joined.file_name().ok_or_else(|| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "export destination must specify a file name",
            )
        })?;

        let canonical_parent = fs::canonicalize(parent).map_err(|_| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "export parent directory does not exist inside allowed scope",
            )
        })?;

        if !canonical_parent.starts_with(&canonical_root) {
            return Err(ApiError::new(
                ErrorCode::ExportPathDenied,
                "export destination is outside the granted dialog/scoped filesystem root",
            ));
        }

        Ok(Self {
            path: canonical_parent.join(file_name),
        })
    }

    pub fn as_path(&self) -> &Path {
        &self.path
    }
}

/// Same-directory temporary file writer that flushes/syncs before atomic rename,
/// and automatically removes the partial `.tmp` file on Drop if not committed.
pub struct AtomicTempFile {
    destination: PathBuf,
    temp_path: PathBuf,
    writer: Option<BufWriter<File>>,
    committed: bool,
}

impl AtomicTempFile {
    pub fn create(destination: &ScopedExportPath) -> Result<Self, ApiError> {
        let dest = destination.as_path().to_path_buf();
        let parent = dest.parent().ok_or_else(|| {
            ApiError::new(
                ErrorCode::ExportPathDenied,
                "export destination has no parent directory",
            )
        })?;
        let temp_path = parent.join(format!(".rivet-export-{}.tmp", Uuid::new_v4()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("failed to create atomic temp file exclusively: {e}"),
                )
            })?;
        Ok(Self {
            destination: dest,
            temp_path,
            writer: Some(BufWriter::new(file)),
            committed: false,
        })
    }

    pub fn temp_path(&self) -> &Path {
        &self.temp_path
    }

    pub(crate) fn flush_for_validation(&mut self) -> Result<(), ApiError> {
        self.writer
            .as_mut()
            .ok_or_else(|| ApiError::new(ErrorCode::Internal, "writer closed"))?
            .flush()
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))
    }

    pub fn write_all_bytes(&mut self, bytes: &[u8]) -> Result<(), ApiError> {
        let w = self.writer.as_mut().ok_or_else(|| {
            ApiError::new(ErrorCode::Internal, "atomic temp writer already finalized")
        })?;
        w.write_all(bytes)
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("export write failed: {e}")))
    }

    /// Flushes buffer, syncs file to disk (`fsync`), and atomically replaces destination
    /// WITHOUT ever deleting the existing destination before replacement succeeds.
    pub fn commit(mut self) -> Result<PathBuf, ApiError> {
        if let Some(mut w) = self.writer.take() {
            w.flush().map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("export flush failed: {e}"))
            })?;
            let file = w.into_inner().map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("export flush failed: {e}"))
            })?;
            file.sync_all().map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("export fsync failed: {e}"))
            })?;
            drop(file);
        }

        atomic_replace_file(&self.temp_path, &self.destination)?;
        self.committed = true;
        Ok(self.destination.clone())
    }
}

#[cfg(windows)]
fn to_wide_null(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// Replaces `destination` with `temp_path` atomically on Windows using Win32
/// `ReplaceFileW` / `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)`.
/// Unlike `remove_file + rename`, if the replacement fails (e.g. sharing violation on
/// the temp file or destination), the original `destination` remains completely intact.
#[cfg(windows)]
fn atomic_replace_file(temp_path: &Path, destination: &Path) -> Result<(), ApiError> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        REPLACEFILE_IGNORE_MERGE_ERRORS,
    };

    let temp_wide = to_wide_null(temp_path);
    let dest_wide = to_wide_null(destination);

    if destination.exists() {
        // SAFETY: Both pointers are valid NUL-terminated UTF-16 paths; optional backup/reserved pointers are null.
        let ok = unsafe {
            ReplaceFileW(
                dest_wide.as_ptr(),
                temp_wide.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_IGNORE_MERGE_ERRORS,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_FILE_NOT_FOUND as i32) {
            return Err(ApiError::new(
                ErrorCode::Internal,
                format!("atomic ReplaceFileW failed (existing destination preserved): {err}"),
            ));
        }
    }

    // Destination does not exist (or disappeared concurrently): atomically move with write-through.
    // SAFETY: Both pointers are valid NUL-terminated UTF-16 paths.
    let ok = unsafe {
        MoveFileExW(
            temp_wide.as_ptr(),
            dest_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        let err = std::io::Error::last_os_error();
        Err(ApiError::new(
            ErrorCode::Internal,
            format!("atomic MoveFileExW failed (existing destination preserved): {err}"),
        ))
    }
}

#[cfg(not(windows))]
fn atomic_replace_file(temp_path: &Path, destination: &Path) -> Result<(), ApiError> {
    fs::rename(temp_path, destination).map_err(|e| {
        ApiError::new(
            ErrorCode::Internal,
            format!("atomic rename to export destination failed: {e}"),
        )
    })
}

impl Drop for AtomicTempFile {
    fn drop(&mut self) {
        if !self.committed {
            // Close file handle first (required on Windows before unlinking)
            let _ = self.writer.take();
            if fs::remove_file(&self.temp_path).is_err() {
                // R2-18: If another Windows process holds a non-delete handle on the temp file,
                // schedule best-effort OS cleanup so orphaned `.tmp` files do not accumulate forever.
                #[cfg(windows)]
                {
                    use windows_sys::Win32::Storage::FileSystem::{
                        MoveFileExW, MOVEFILE_DELAY_UNTIL_REBOOT,
                    };
                    let temp_wide = to_wide_null(&self.temp_path);
                    unsafe {
                        let _ = MoveFileExW(
                            temp_wide.as_ptr(),
                            std::ptr::null(),
                            MOVEFILE_DELAY_UNTIL_REBOOT,
                        );
                    }
                }
            }
        }
    }
}
