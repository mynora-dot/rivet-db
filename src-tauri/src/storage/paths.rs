use std::path::{Path, PathBuf};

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
        std::fs::create_dir_all(&self.base_dir)
    }
}
