//! Single active-file watcher resilient to both `In-Place Clear` truncation
//! and atomic temp-rename updates on Windows.

use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use crate::storage::StorageError;

#[derive(Default)]
struct WatchState {
    watched_dir: Option<PathBuf>,
    target_path: Option<PathBuf>,
    target_name_lower: Option<String>,
}

#[derive(Default)]
struct DebounceState {
    pending: Option<(PathBuf, std::time::Instant)>,
    stopped: bool,
}

type DebounceSignal = Arc<(Mutex<DebounceState>, Condvar)>;

/// Watches the active note's parent directory and notifies on matching file changes.
pub struct ActiveFileWatcher {
    watcher: Mutex<RecommendedWatcher>,
    state: Arc<Mutex<WatchState>>,
    debounce: DebounceSignal,
    #[cfg(test)]
    debounce_exited: Arc<AtomicBool>,
}

impl Drop for ActiveFileWatcher {
    fn drop(&mut self) {
        let (lock, cv) = &*self.debounce;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.pending = None;
        guard.stopped = true;
        cv.notify_all();
    }
}

impl ActiveFileWatcher {
    pub fn start(on_change: Arc<dyn Fn(PathBuf) + Send + Sync>) -> Result<Self, StorageError> {
        let state = Arc::new(Mutex::new(WatchState::default()));
        let state_cb = Arc::clone(&state);

        let debounce: DebounceSignal =
            Arc::new((Mutex::new(DebounceState::default()), Condvar::new()));
        let debounce_watcher = Arc::clone(&debounce);

        let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else {
                return;
            };
            if !matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Modify(_) | EventKind::Any
            ) {
                return;
            }

            let target = {
                let guard = state_cb.lock().unwrap_or_else(|e| e.into_inner());
                match (guard.target_path.as_ref(), guard.target_name_lower.as_ref()) {
                    (Some(path), Some(name)) => {
                        let matched = event.paths.iter().any(|p| {
                            p.file_name()
                                .and_then(|n| n.to_str())
                                .map(|n| n.to_ascii_lowercase() == *name)
                                .unwrap_or(false)
                        });
                        if matched {
                            Some(path.clone())
                        } else {
                            None
                        }
                    }
                    _ => None,
                }
            };

            if let Some(changed_path) = target {
                let (lock, cv) = &*debounce_watcher;
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.stopped {
                    guard.pending = Some((changed_path, std::time::Instant::now()));
                    cv.notify_one();
                }
            }
        })
        .map_err(|e| StorageError::Watch(e.to_string()))?;

        let debounce_bg = Arc::clone(&debounce);
        let on_change_bg = Arc::clone(&on_change);
        #[cfg(test)]
        let debounce_exited = Arc::new(AtomicBool::new(false));
        #[cfg(test)]
        let debounce_exited_bg = Arc::clone(&debounce_exited);
        std::thread::spawn(move || {
            #[cfg(test)]
            struct ThreadExitGuard(Arc<AtomicBool>);
            #[cfg(test)]
            impl Drop for ThreadExitGuard {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Release);
                }
            }
            #[cfg(test)]
            let _exit_guard = ThreadExitGuard(debounce_exited_bg);

            let debounce_win = std::time::Duration::from_millis(35);
            let (lock, cv) = &*debounce_bg;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if guard.stopped {
                    break;
                }
                let Some((path, at)) = guard.pending.clone() else {
                    guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                    continue;
                };
                let elapsed = at.elapsed();
                if elapsed >= debounce_win {
                    guard.pending = None;
                    drop(guard);
                    on_change_bg(path);
                    guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                } else {
                    let wait_for = debounce_win - elapsed;
                    let (g, _) = cv
                        .wait_timeout(guard, wait_for)
                        .unwrap_or_else(|e| e.into_inner());
                    guard = g;
                }
            }
        });

        Ok(Self {
            watcher: Mutex::new(watcher),
            state,
            debounce,
            #[cfg(test)]
            debounce_exited,
        })
    }

    pub fn watch(&self, path: &Path) -> Result<(), StorageError> {
        let parent_raw = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent = std::fs::canonicalize(parent_raw).unwrap_or_else(|_| parent_raw.to_path_buf());
        let file_name_lower = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| StorageError::Watch("target path has no file name".into()))?
            .to_ascii_lowercase();

        let mut watcher = self.watcher.lock().expect("watcher mutex");
        let mut state = self.state.lock().expect("watch state mutex");

        if let Some(prev_dir) = state.watched_dir.take() {
            if prev_dir != parent {
                let _ = watcher.unwatch(&prev_dir);
            } else {
                state.watched_dir = Some(prev_dir);
            }
        }

        if state.watched_dir.as_ref() != Some(&parent) {
            watcher
                .watch(&parent, RecursiveMode::NonRecursive)
                .map_err(|e| StorageError::Watch(e.to_string()))?;
            state.watched_dir = Some(parent);
        }

        state.target_path = Some(path.to_path_buf());
        state.target_name_lower = Some(file_name_lower);
        Ok(())
    }

    pub fn unwatch(&self) -> Result<(), StorageError> {
        let mut watcher = self.watcher.lock().expect("watcher mutex");
        let mut state = self.state.lock().expect("watch state mutex");
        if let Some(prev_dir) = state.watched_dir.take() {
            let _ = watcher.unwatch(&prev_dir);
        }
        state.target_path = None;
        state.target_name_lower = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::NoteFileStore;
    use std::io::Write as _;
    use std::sync::mpsc;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn watcher_emits_within_500ms_on_in_place_clear_and_atomic_write_and_stops_on_unwatch() {
        let dir = tempdir().expect("tempdir");
        let note_path = dir.path().join("2026-11-21.md");
        NoteFileStore::write_atomic(&note_path, "initial body\n", "UTF-8")
            .expect("seed watched file");

        let (tx, rx) = mpsc::channel();
        let watcher = ActiveFileWatcher::start(Arc::new(move |p| {
            let _ = tx.send(p);
        }))
        .expect("start watcher");
        watcher.watch(&note_path).expect("watch file");

        // Drain any initial setup notifications before triggering In-Place Clear.
        while rx.try_recv().is_ok() {}

        {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&note_path)
                .expect("in-place truncate");
            f.write_all(b"").expect("clear");
            f.sync_all().expect("sync clear");
        }

        let got = rx
            .recv_timeout(Duration::from_millis(500))
            .expect("in-place clear event within 500ms");
        assert_eq!(got, note_path);

        while rx.try_recv().is_ok() {}
        NoteFileStore::write_atomic(&note_path, "atomic update\n", "UTF-8")
            .expect("atomic overwrite");
        let got_atomic = rx
            .recv_timeout(Duration::from_millis(500))
            .expect("atomic rename event within 500ms");
        assert_eq!(got_atomic, note_path);

        watcher.unwatch().expect("unwatch");
        while rx.try_recv().is_ok() {}
        NoteFileStore::write_atomic(&note_path, "after unwatch\n", "UTF-8")
            .expect("write after unwatch");
        assert!(
            rx.recv_timeout(Duration::from_millis(200)).is_err(),
            "no events should arrive after unwatch"
        );
    }

    #[test]
    fn dropping_watcher_exits_debounce_thread_immediately_and_stops_events() {
        let dir = tempdir().expect("tempdir");
        let note_path = dir.path().join("2026-12-17.md");
        NoteFileStore::write_atomic(&note_path, "initial\n", "UTF-8").expect("seed file");

        let (tx, rx) = mpsc::channel();
        let watcher = ActiveFileWatcher::start(Arc::new(move |p| {
            let _ = tx.send(p);
        }))
        .expect("start watcher");
        watcher.watch(&note_path).expect("watch file");
        let exited = Arc::clone(&watcher.debounce_exited);
        assert!(!exited.load(Ordering::Acquire));

        let drop_started = std::time::Instant::now();
        drop(watcher);

        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while !exited.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(
            exited.load(Ordering::Acquire),
            "debounce thread must exit when ActiveFileWatcher is dropped"
        );
        assert!(
            drop_started.elapsed() < Duration::from_millis(150),
            "Drop must wake the debounce condvar immediately rather than waiting 200ms (elapsed {:?})",
            drop_started.elapsed()
        );

        while rx.try_recv().is_ok() {}
        NoteFileStore::write_atomic(&note_path, "after drop\n", "UTF-8").expect("write after drop");
        assert!(
            rx.recv_timeout(Duration::from_millis(100)).is_err(),
            "no events should arrive after watcher is dropped"
        );
    }
}
