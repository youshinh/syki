//! RAII temporary file guard that removes a file on drop unless disarmed.

use std::path::{Path, PathBuf};

/// RAII guard that removes a temporary file (and optional enclosing directory)
/// on drop unless disarmed.
#[derive(Debug)]
pub struct TempFileGuard {
    path: PathBuf,
    cleanup_dir: Option<PathBuf>,
    armed: bool,
}

impl TempFileGuard {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            cleanup_dir: None,
            armed: true,
        }
    }

    pub fn with_cleanup_dir(path: PathBuf, cleanup_dir: PathBuf) -> Self {
        Self {
            path,
            cleanup_dir: Some(cleanup_dir),
            armed: true,
        }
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
            if let Some(dir) = &self.cleanup_dir {
                let _ = std::fs::remove_dir_all(dir);
            }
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

    #[test]
    fn with_cleanup_dir_removes_file_and_directory_on_drop_when_armed() {
        let root = tempfile::tempdir().unwrap();
        let work_dir = root.path().join("isolated-run");
        std::fs::create_dir(&work_dir).unwrap();
        let file = work_dir.join("out.wav");
        std::fs::write(&file, b"wav").unwrap();

        {
            let guard = TempFileGuard::with_cleanup_dir(file.clone(), work_dir.clone());
            assert_eq!(guard.path(), file.as_path());
        }

        assert!(!file.exists(), "armed guard must delete file");
        assert!(!work_dir.exists(), "armed guard must delete cleanup dir");
    }

    #[test]
    fn with_cleanup_dir_preserves_file_and_directory_when_disarmed() {
        let root = tempfile::tempdir().unwrap();
        let work_dir = root.path().join("kept-run");
        std::fs::create_dir(&work_dir).unwrap();
        let file = work_dir.join("out.wav");
        std::fs::write(&file, b"wav").unwrap();

        {
            let mut guard = TempFileGuard::with_cleanup_dir(file.clone(), work_dir.clone());
            guard.disarm();
        }

        assert!(file.is_file(), "disarmed guard must preserve file");
        assert!(work_dir.is_dir(), "disarmed guard must preserve dir");
    }
}
