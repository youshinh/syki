//! RAII temporary file guard that removes a file on drop unless disarmed.

use std::path::{Path, PathBuf};

/// RAII guard that removes a temporary file on drop unless disarmed.
#[derive(Debug)]
pub struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    pub fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_file_on_drop_when_armed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("temp.bin");
        std::fs::write(&file, b"hello").unwrap();
        assert!(file.is_file());

        {
            let guard = TempFileGuard::new(file.clone());
            assert_eq!(guard.path(), file.as_path());
        }

        assert!(
            !file.exists(),
            "armed TempFileGuard must delete file on drop"
        );
    }

    #[test]
    fn preserves_file_on_drop_when_disarmed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("kept.bin");
        std::fs::write(&file, b"keep").unwrap();

        {
            let mut guard = TempFileGuard::new(file.clone());
            guard.disarm();
            assert_eq!(guard.path(), file.as_path());
        }

        assert!(
            file.is_file(),
            "disarmed TempFileGuard must keep file on drop"
        );
    }
}
