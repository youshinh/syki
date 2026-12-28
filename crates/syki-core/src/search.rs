//! Parallel daily-scrap full-text search and tag/date filter extraction (#07).

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};

#[cfg(test)]
use crate::fs_walk::resolved_path_key;
use crate::fs_walk::{
    dir_mtime_ns, is_dir_cache_fresh, is_path_under_root, matches_allowed_extension,
    meta_mtime_len, walk_files_recursive, MetadataErrorPolicy, WalkOptions, WalkedFile,
};
pub use crate::fs_walk::{normalize_path_key, normalize_path_key_str};
use crate::storage::{NoteFileStore, ScrapStore};

const MAX_MATCHES_PER_FILE: usize = 20;

/// Default maximum approximate heap footprint retained by `SEARCH_CACHE` (5 MiB).
pub const DEFAULT_SEARCH_CACHE_MAX_BYTES: usize = 5 * 1024 * 1024;

const SEARCH_WALK_OPTIONS: WalkOptions<'static> = WalkOptions {
    allowed_extensions: &["md", "markdown", "txt"],
    on_metadata_error: MetadataErrorPolicy::FallbackZero,
};

#[derive(Debug, Clone)]
struct CachedFile {
    path: PathBuf,
    path_key: Arc<str>,
    file_name: String,
    stem: String,
    mtime_ns: u128,
    len: u64,
    content: String,
    tags_lower: BTreeSet<String>,
    tag_counts: Vec<(String, usize)>,
}

impl CachedFile {
    fn approx_bytes(&self) -> usize {
        let tags_lower_bytes: usize = self
            .tags_lower
            .iter()
            .map(|t| t.len() + std::mem::size_of::<String>())
            .sum();
        let tag_counts_bytes: usize = self
            .tag_counts
            .iter()
            .map(|(t, _)| t.len() + std::mem::size_of::<(String, usize)>())
            .sum();
        std::mem::size_of::<CachedFile>()
            + self.path.as_os_str().len()
            + self.path_key.len()
            + self.file_name.len()
            + self.stem.len()
            + self.content.len()
            + tags_lower_bytes
            + tag_counts_bytes
    }
}

#[derive(Debug)]
struct DirCache {
    last_scan: Instant,
    dir_mtimes: Vec<(PathBuf, u128)>,
    entries: Arc<Vec<Arc<CachedFile>>>,
    path_index: HashMap<Arc<str>, usize>,
    approx_bytes: usize,
    last_access_seq: AtomicU64,
}

impl DirCache {
    fn path_index_entry_bytes() -> usize {
        std::mem::size_of::<(Arc<str>, usize)>()
    }

    fn build_path_index(entries: &[Arc<CachedFile>]) -> HashMap<Arc<str>, usize> {
        entries
            .iter()
            .enumerate()
            .map(|(idx, f)| (Arc::clone(&f.path_key), idx))
            .collect()
    }

    fn estimate_bytes(
        root: &Path,
        dir_mtimes: &[(PathBuf, u128)],
        entries: &[Arc<CachedFile>],
    ) -> usize {
        let root_bytes = root.as_os_str().len() + std::mem::size_of::<PathBuf>();
        let mtimes_bytes: usize = dir_mtimes
            .iter()
            .map(|(p, _)| p.as_os_str().len() + std::mem::size_of::<(PathBuf, u128)>())
            .sum();
        let files_bytes: usize = entries.iter().map(|f| f.approx_bytes()).sum();
        let index_bytes = entries.len().saturating_mul(Self::path_index_entry_bytes());
        std::mem::size_of::<DirCache>() + root_bytes + mtimes_bytes + files_bytes + index_bytes
    }

    fn new(
        root: &Path,
        last_scan: Instant,
        dir_mtimes: Vec<(PathBuf, u128)>,
        entries: Arc<Vec<Arc<CachedFile>>>,
        seq: u64,
    ) -> Self {
        let path_index = Self::build_path_index(&entries);
        let approx_bytes = Self::estimate_bytes(root, &dir_mtimes, &entries);
        Self {
            last_scan,
            dir_mtimes,
            entries,
            path_index,
            approx_bytes,
            last_access_seq: AtomicU64::new(seq),
        }
    }

    fn touch(&self, seq: u64) {
        self.last_access_seq.store(seq, Ordering::Relaxed);
    }

    fn access_seq(&self) -> u64 {
        self.last_access_seq.load(Ordering::Relaxed)
    }
}

type DirCacheSnapshot = (Instant, Vec<(PathBuf, u128)>, Arc<Vec<Arc<CachedFile>>>);

struct SearchCacheStore {
    entries: HashMap<PathBuf, DirCache>,
    total_bytes: usize,
    max_bytes: usize,
    next_seq: AtomicU64,
}

impl SearchCacheStore {
    fn new(max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            max_bytes,
            next_seq: AtomicU64::new(1),
        }
    }

    fn next_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn get_snapshot(&self, resolved: &Path) -> Option<DirCacheSnapshot> {
        let dc = self.entries.get(resolved)?;
        dc.touch(self.next_seq());
        Some((dc.last_scan, dc.dir_mtimes.clone(), Arc::clone(&dc.entries)))
    }

    #[cfg(test)]
    fn remove(&mut self, resolved: &Path) -> Option<DirCache> {
        let removed = self.entries.remove(resolved)?;
        self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
        Some(removed)
    }

    fn insert(
        &mut self,
        resolved: PathBuf,
        last_scan: Instant,
        dir_mtimes: Vec<(PathBuf, u128)>,
        entries: Arc<Vec<Arc<CachedFile>>>,
    ) {
        if let Some(prev) = self.entries.remove(&resolved) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.approx_bytes);
        }
        let seq = self.next_seq();
        let dc = DirCache::new(&resolved, last_scan, dir_mtimes, entries, seq);
        if dc.approx_bytes > self.max_bytes {
            if self.entries.is_empty() {
                self.entries.shrink_to_fit();
            }
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(dc.approx_bytes);
        self.entries.insert(resolved, dc);
        self.evict_to_budget();
    }

    fn evict_to_budget(&mut self) {
        while self.total_bytes > self.max_bytes {
            let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, dc)| dc.access_seq())
                .map(|(k, _)| k.clone())
            else {
                self.total_bytes = 0;
                break;
            };
            if let Some(removed) = self.entries.remove(&lru_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }
        if self.entries.is_empty() {
            self.entries.shrink_to_fit();
        }
    }

    #[cfg(test)]
    fn set_max_bytes(&mut self, max_bytes: usize) {
        self.max_bytes = max_bytes;
        self.evict_to_budget();
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.total_bytes = 0;
    }
}

static SEARCH_CACHE: OnceLock<RwLock<SearchCacheStore>> = OnceLock::new();

fn search_cache() -> &'static RwLock<SearchCacheStore> {
    SEARCH_CACHE.get_or_init(|| RwLock::new(SearchCacheStore::new(DEFAULT_SEARCH_CACHE_MAX_BYTES)))
}

/// Drops all cached directory/file snapshots from `SEARCH_CACHE` and shrinks backing storage.
pub fn clear_search_cache() {
    if let Ok(mut store) = search_cache().write() {
        store.clear();
    }
}

/// Returns the current approximate heap byte footprint retained by `SEARCH_CACHE`.
#[cfg(test)]
pub fn search_cache_bytes() -> usize {
    search_cache().read().map(|s| s.total_bytes).unwrap_or(0)
}

/// Returns `true` if `scrap_dir` currently has a cached snapshot in `SEARCH_CACHE`.
#[cfg(any(test, feature = "test-helpers"))]
pub fn is_dir_cached_in_search_cache(scrap_dir: &Path) -> bool {
    let resolved = ScrapStore::resolve_scrap_dir(scrap_dir);
    search_cache()
        .read()
        .map(|s| s.entries.contains_key(&resolved))
        .unwrap_or(false)
}

/// Invalidates the cached directory scan TTL for `scrap_dir` so the next search picks up writes immediately.
pub fn invalidate_search_cache(scrap_dir: &Path) {
    let resolved = ScrapStore::resolve_scrap_dir(scrap_dir);
    if let Ok(mut store) = search_cache().write() {
        if let Some(dc) = store.entries.get_mut(&resolved) {
            dc.dir_mtimes.clear();
        }
    }
}

/// Invalidates every cached directory snapshot whose root equals or contains `path`.
/// Used when saving a file inside an opened workspace folder so subsequent searches see edits immediately.
#[cfg(test)]
pub fn invalidate_search_cache_for_path(path: &Path) {
    let Some(path_key) = resolved_path_key(path) else {
        return;
    };
    if let Ok(mut store) = search_cache().write() {
        for (root, dc) in store.entries.iter_mut() {
            let root_key = normalize_path_key(root);
            if is_path_under_root(&path_key, &root_key) {
                dc.dir_mtimes.clear();
            }
        }
    }
}

/// Incrementally updates or inserts a single saved file in every matching cached `DirCache`
/// root and refreshes its parent directory timestamp so `is_dir_cache_fresh` stays true
/// without re-walking the directory tree.
///
/// If the file's parent directory is not yet tracked in a matching root's `dir_mtimes`
/// (e.g. newly created subdirectory) or metadata/content cannot be loaded, falls back to
/// invalidating that root so the next scan discovers the change.
pub fn upsert_search_cache_file(path: &Path, content: Option<&str>) {
    let resolved_path = ScrapStore::resolve_scrap_dir(path);
    let path_key = normalize_path_key(&resolved_path);
    if path_key.is_empty() {
        return;
    }

    // Fast path: skip all filesystem I/O when no cached root covers `path`.
    let has_matching_root = search_cache()
        .read()
        .map(|store| {
            store.entries.keys().any(|root| {
                let root_key = normalize_path_key(root);
                is_path_under_root(&path_key, &root_key)
            })
        })
        .unwrap_or(false);
    if !has_matching_root {
        return;
    }

    let parent_info = resolved_path.parent().and_then(|parent| {
        let parent_key = normalize_path_key(parent);
        if parent_key.is_empty() {
            return None;
        }
        Some((parent_key, dir_mtime_ns(parent)))
    });

    let is_searchable =
        matches_allowed_extension(&resolved_path, SEARCH_WALK_OPTIONS.allowed_extensions);
    let rebuilt_entry: Option<Arc<CachedFile>> = if is_searchable {
        let (mtime_ns, len) = std::fs::metadata(&resolved_path)
            .ok()
            .map(|meta| meta_mtime_len(&meta))
            .unwrap_or((0, 0));
        match content {
            Some(text) => Some(build_cached_file_from_content(
                resolved_path.clone(),
                mtime_ns,
                len,
                text.to_string(),
            )),
            None => build_cached_file(resolved_path.clone(), mtime_ns, len),
        }
    } else {
        None
    };

    let Ok(mut store) = search_cache().write() else {
        return;
    };

    let mut oversized_roots: Vec<PathBuf> = Vec::new();
    let mut total_bytes = store.total_bytes;
    let max_bytes = store.max_bytes;

    for (root, dc) in store.entries.iter_mut() {
        let root_key = normalize_path_key(root);
        if !is_path_under_root(&path_key, &root_key) {
            continue;
        }

        let Some((ref parent_key, parent_mtime)) = parent_info else {
            dc.dir_mtimes.clear();
            continue;
        };
        if parent_mtime == 0 {
            dc.dir_mtimes.clear();
            continue;
        }

        let Some(dir_slot) = dc
            .dir_mtimes
            .iter_mut()
            .find(|(tracked_dir, _)| normalize_path_key(tracked_dir) == *parent_key)
        else {
            // Parent subdirectory is not yet tracked (e.g. newly created subdir): fall back to invalidation.
            dc.dir_mtimes.clear();
            continue;
        };

        if is_searchable {
            let Some(ref new_entry) = rebuilt_entry else {
                dc.dir_mtimes.clear();
                continue;
            };

            dir_slot.1 = parent_mtime;
            let old_bytes = dc.approx_bytes;
            let entries = Arc::make_mut(&mut dc.entries);
            let new_bytes = if let Some(&existing_idx) = dc.path_index.get(path_key.as_str()) {
                if let Some(existing) = entries.get_mut(existing_idx) {
                    let old_entry_bytes = existing.approx_bytes();
                    *existing = Arc::clone(new_entry);
                    old_bytes
                        .saturating_sub(old_entry_bytes)
                        .saturating_add(new_entry.approx_bytes())
                } else {
                    entries.push(Arc::clone(new_entry));
                    entries.sort_by(|a, b| b.path.file_name().cmp(&a.path.file_name()));
                    dc.path_index = DirCache::build_path_index(entries);
                    DirCache::estimate_bytes(root, &dc.dir_mtimes, entries)
                }
            } else {
                entries.push(Arc::clone(new_entry));
                entries.sort_by(|a, b| b.path.file_name().cmp(&a.path.file_name()));
                dc.path_index = DirCache::build_path_index(entries);
                old_bytes
                    .saturating_add(new_entry.approx_bytes())
                    .saturating_add(DirCache::path_index_entry_bytes())
            };

            dc.approx_bytes = new_bytes;
            total_bytes = total_bytes
                .saturating_sub(old_bytes)
                .saturating_add(new_bytes);
            if new_bytes > max_bytes {
                oversized_roots.push(root.clone());
            }
        } else {
            // Non-searchable file changed parent dir mtime; refresh tracked dir mtime only.
            dir_slot.1 = parent_mtime;
        }
    }

    store.total_bytes = total_bytes;
    for root in oversized_roots {
        if let Some(removed) = store.entries.remove(&root) {
            store.total_bytes = store.total_bytes.saturating_sub(removed.approx_bytes);
        }
    }
    store.evict_to_budget();
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub line: usize,
    pub col: usize,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub context: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub file_path: String,
    pub file_name: String,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrapFilter {
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
}

impl ScrapFilter {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "null" {
            return Ok(Self::default());
        }
        serde_json::from_str::<Self>(trimmed).map_err(|e| format!("invalid filter JSON: {e}"))
    }

    pub fn is_empty(&self) -> bool {
        self.tags.is_empty() && self.from.trim().is_empty() && self.to.trim().is_empty()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagCount {
    pub tag: String,
    pub files: usize,
    pub entries: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScrapFilterOptions {
    pub tags: Vec<TagCount>,
    pub files: usize,
    pub undated: usize,
}

fn build_cached_file_from_content(
    path: PathBuf,
    mtime_ns: u128,
    len: u64,
    content: String,
) -> Arc<CachedFile> {
    let path_key: Arc<str> = Arc::from(normalize_path_key(&path));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let mut tags_lower = BTreeSet::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for line in content.lines() {
        for tag in extract_tags_from_line(line) {
            tags_lower.insert(tag.to_ascii_lowercase());
            *counts.entry(tag).or_insert(0) += 1;
        }
    }
    let tag_counts = counts.into_iter().collect();
    Arc::new(CachedFile {
        path,
        path_key,
        file_name,
        stem,
        mtime_ns,
        len,
        content,
        tags_lower,
        tag_counts,
    })
}

fn build_cached_file(path: PathBuf, mtime_ns: u128, len: u64) -> Option<Arc<CachedFile>> {
    let content = NoteFileStore::read_note_content(&path).ok()?;
    Some(build_cached_file_from_content(path, mtime_ns, len, content))
}

fn load_cached_files_parallel<F>(
    to_load: &[(usize, PathBuf, u128, u64)],
    load_one: F,
) -> Vec<(usize, Arc<CachedFile>)>
where
    F: Fn(&Path, u128, u64) -> Option<Arc<CachedFile>> + Sync,
{
    if to_load.is_empty() {
        return Vec::new();
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4)
        .min(to_load.len());
    if workers <= 1 {
        return to_load
            .iter()
            .filter_map(|(slot_idx, path, mtime_ns, len)| {
                load_one(path, *mtime_ns, *len).map(|cf| (*slot_idx, cf))
            })
            .collect();
    }

    let pool = search_worker_pool();
    let next_idx = AtomicUsize::new(0);
    let loaded_parts: Mutex<Vec<(usize, Arc<CachedFile>)>> =
        Mutex::new(Vec::with_capacity(to_load.len()));

    let work = || {
        let mut local = Vec::new();
        loop {
            let i = next_idx.fetch_add(1, Ordering::Relaxed);
            if i >= to_load.len() {
                break;
            }
            let (slot_idx, ref path, mtime_ns, len) = to_load[i];
            if let Some(cf) = load_one(path, mtime_ns, len) {
                local.push((slot_idx, cf));
            }
        }
        if !local.is_empty() {
            let mut guard = loaded_parts.lock().unwrap_or_else(|e| e.into_inner());
            guard.extend(local);
        }
    };

    pool.execute_scoped(workers, &work);
    loaded_parts.into_inner().unwrap_or_else(|e| e.into_inner())
}

fn load_cached_entries(scrap_dir: &Path) -> Arc<Vec<Arc<CachedFile>>> {
    let resolved = ScrapStore::resolve_scrap_dir(scrap_dir);

    // Snapshot cache metadata under a brief read lock and drop the guard before touching the filesystem.
    let cached_snapshot = {
        if let Ok(guard) = search_cache().read() {
            guard.get_snapshot(&resolved)
        } else {
            None
        }
    };

    // Fast path: reuse cached directory snapshot within TTL as long as the root and every tracked
    // subdirectory mtime has not changed.
    if let Some((last_scan, ref dir_mtimes, ref cached_entries)) = cached_snapshot {
        if is_dir_cache_fresh(last_scan, dir_mtimes) {
            return Arc::clone(cached_entries);
        }
    }

    let prev_by_path: HashMap<PathBuf, Arc<CachedFile>> = cached_snapshot
        .map(|(_, _, cached_entries)| {
            cached_entries
                .iter()
                .map(|e| (e.path.clone(), Arc::clone(e)))
                .collect()
        })
        .unwrap_or_default();

    let mut raw_files = Vec::new();
    let mut dir_mtimes = Vec::new();
    walk_files_recursive(
        &resolved,
        SEARCH_WALK_OPTIONS,
        &mut raw_files,
        &mut dir_mtimes,
    );
    // Newest files first (YYYY-MM-DD.md descending).
    raw_files.sort_by(|a, b| b.path.file_name().cmp(&a.path.file_name()));

    let mut to_load: Vec<(usize, PathBuf, u128, u64)> = Vec::new();
    let mut slots: Vec<Option<Arc<CachedFile>>> = vec![None; raw_files.len()];

    for (
        idx,
        WalkedFile {
            path,
            mtime_ns,
            len,
        },
    ) in raw_files.into_iter().enumerate()
    {
        if let Some(prev) = prev_by_path.get(&path) {
            if mtime_ns != 0 && prev.mtime_ns == mtime_ns && prev.len == len {
                slots[idx] = Some(Arc::clone(prev));
                continue;
            }
        }
        to_load.push((idx, path, mtime_ns, len));
    }

    if !to_load.is_empty() {
        let loaded_parts = load_cached_files_parallel(&to_load, |p, mtime_ns, len| {
            build_cached_file(p.to_path_buf(), mtime_ns, len)
        });
        for (slot_idx, cf) in loaded_parts {
            slots[slot_idx] = Some(cf);
        }
    }

    let entries = Arc::new(slots.into_iter().flatten().collect::<Vec<_>>());
    if let Ok(mut guard) = search_cache().write() {
        guard.insert(resolved, Instant::now(), dir_mtimes, Arc::clone(&entries));
    }
    entries
}

fn filter_entries<'a>(
    entries: &'a [Arc<CachedFile>],
    filter: &ScrapFilter,
) -> Cow<'a, [Arc<CachedFile>]> {
    let from = filter.from.trim();
    let to = filter.to.trim();
    if from.is_empty() && to.is_empty() {
        return Cow::Borrowed(entries);
    }
    Cow::Owned(
        entries
            .iter()
            .filter(|e| {
                if !is_date_stem(&e.stem) {
                    return false;
                }
                if !from.is_empty() && e.stem.as_str() < from {
                    return false;
                }
                if !to.is_empty() && e.stem.as_str() > to {
                    return false;
                }
                true
            })
            .cloned()
            .collect(),
    )
}

fn is_date_stem(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn is_tag_terminator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ',' | '.'
                | ';'
                | ':'
                | ')'
                | ']'
                | '"'
                | '\''
                | '、'
                | '。'
                | '，'
                | '．'
                | '；'
                | '：'
                | '！'
                | '？'
                | '（'
                | '）'
                | '［'
                | '］'
                | '｛'
                | '｝'
                | '「'
                | '」'
                | '『'
                | '』'
                | '【'
                | '】'
                | '〈'
                | '〉'
                | '《'
                | '》'
                | '〔'
                | '〕'
                | '＂'
                | '＇'
                | '”'
                | '’'
                | '｠'
                | '｣'
        )
}

fn is_tag_preceding_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '、' | '。'
                | '，'
                | '．'
                | '；'
                | '：'
                | '！'
                | '？'
                | '（'
                | '［'
                | '｛'
                | '「'
                | '『'
                | '【'
                | '〈'
                | '《'
                | '〔'
        )
}

fn extract_tags_from_line(line: &str) -> Vec<String> {
    if !line.contains('#') {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(rel_hash) = line[pos..].find('#') {
        let hash_idx = pos + rel_hash;
        let prev_ok = hash_idx == 0
            || line[..hash_idx]
                .chars()
                .next_back()
                .is_some_and(is_tag_preceding_boundary);
        let after_hash = hash_idx + 1;
        if prev_ok {
            let rest = &line[after_hash..];
            // Skip markdown headings (`# `, `## `).
            if let Some(first_ch) = rest.chars().next() {
                if first_ch != '#' && !first_ch.is_whitespace() {
                    let rel_end = rest
                        .char_indices()
                        .find(|&(_, ch)| is_tag_terminator(ch))
                        .map_or(rest.len(), |(idx, _)| idx);
                    let end = after_hash + rel_end;
                    if end > after_hash {
                        out.push(line[after_hash..end].to_string());
                    }
                    pos = end;
                    continue;
                }
            }
        }
        pos = after_hash;
    }
    out
}

fn normalize_required_tags(tags: &[String]) -> Vec<String> {
    tags.iter()
        .map(|req| req.trim_start_matches('#').to_ascii_lowercase())
        .collect()
}

fn file_matches_tags_cached(file: &CachedFile, required_tags_lower: &[String]) -> bool {
    if required_tags_lower.is_empty() {
        return true;
    }
    required_tags_lower
        .iter()
        .all(|tag| file.tags_lower.contains(tag.as_str()))
}

enum AsciiCaseMatcher<'a> {
    /// Needle contains no ASCII alphabetic bytes; exact `str::contains` / `str::find` is identical.
    Exact(&'a str),
    /// Single ASCII alphabetic byte (stored lowercase).
    SingleAscii(u8),
    /// Multi-byte needle containing at least one ASCII alphabetic byte; Boyer-Moore-Horspool search.
    HorspoolAscii {
        needle_lower: Vec<u8>,
        shift: Box<[u8; 256]>,
    },
}

impl<'a> AsciiCaseMatcher<'a> {
    fn new(needle: &'a str) -> Self {
        if !needle.bytes().any(|b| b.is_ascii_alphabetic()) {
            return Self::Exact(needle);
        }
        let bytes = needle.as_bytes();
        if bytes.len() == 1 {
            return Self::SingleAscii(bytes[0].to_ascii_lowercase());
        }
        let needle_lower: Vec<u8> = bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
        let len = needle_lower.len();
        let last = len - 1;
        let default_shift = len.min(u8::MAX as usize) as u8;
        let mut shift = Box::new([default_shift; 256]);
        for (i, &b) in needle_lower[..last].iter().enumerate() {
            let dist = (last - i).min(u8::MAX as usize) as u8;
            shift[b as usize] = dist;
            if b.is_ascii_lowercase() {
                shift[(b - 32) as usize] = dist;
            }
        }
        Self::HorspoolAscii {
            needle_lower,
            shift,
        }
    }

    #[inline]
    fn contains(&self, haystack: &str) -> bool {
        match self {
            Self::Exact(needle) => haystack.contains(needle),
            _ => self.find(haystack).is_some(),
        }
    }

    #[inline]
    fn find(&self, haystack: &str) -> Option<usize> {
        match self {
            Self::Exact(needle) => haystack.find(needle),
            Self::SingleAscii(target) => {
                let target = *target;
                haystack
                    .as_bytes()
                    .iter()
                    .position(|&b| (b | 0x20) == target)
            }
            Self::HorspoolAscii {
                needle_lower,
                shift,
            } => {
                let h = haystack.as_bytes();
                let len = needle_lower.len();
                if len > h.len() {
                    return None;
                }
                let last = len - 1;
                let last_byte = needle_lower[last];
                let last_is_alpha = last_byte.is_ascii_lowercase();
                let end = h.len() - len;
                let mut i = 0usize;
                while i <= end {
                    let c = h[i + last];
                    let last_matches = if last_is_alpha {
                        (c | 0x20) == last_byte
                    } else {
                        c == last_byte
                    };
                    if last_matches && h[i..i + last].eq_ignore_ascii_case(&needle_lower[..last]) {
                        return Some(i);
                    }
                    i += shift[c as usize] as usize;
                }
                None
            }
        }
    }
}

fn search_cached_file_compiled(
    file: &CachedFile,
    query_lower: &str,
    phrase_matcher: &AsciiCaseMatcher<'_>,
    term_matchers: &[AsciiCaseMatcher<'_>],
    required_tags_lower: &[String],
    max_matches_per_file: usize,
    include_context: bool,
) -> Option<SearchResult> {
    if !file_matches_tags_cached(file, required_tags_lower) {
        return None;
    }

    let max_matches = if max_matches_per_file == 0 {
        MAX_MATCHES_PER_FILE
    } else {
        max_matches_per_file
    };
    let mut matches = Vec::new();

    if !query_lower.is_empty() {
        let has_phrase = phrase_matcher.contains(&file.content);
        if !has_phrase
            && (term_matchers.len() <= 1
                || !term_matchers.iter().any(|m| m.contains(&file.content)))
        {
            return None;
        }

        if has_phrase {
            let mut prev_line: Option<&str> = None;
            let mut lines_iter = file.content.lines().peekable();
            let mut idx = 0usize;
            while let Some(line) = lines_iter.next() {
                if let Some(pos) = phrase_matcher.find(line) {
                    let mut context = Vec::new();
                    if include_context {
                        if let Some(prev) = prev_line {
                            context.push(prev.to_string());
                        }
                        if let Some(&next) = lines_iter.peek() {
                            context.push(next.to_string());
                        }
                    }
                    matches.push(SearchMatch {
                        line: idx + 1,
                        col: pos + 1,
                        text: line.to_string(),
                        context,
                        score: None,
                    });
                    if matches.len() >= max_matches {
                        break;
                    }
                }
                if include_context {
                    prev_line = Some(line);
                }
                idx += 1;
            }
        }
    } else if !required_tags_lower.is_empty() {
        // Filter-only browse: return first non-empty line as preview.
        if let Some((idx, line)) = file
            .content
            .lines()
            .enumerate()
            .find(|(_, l)| !l.trim().is_empty())
        {
            matches.push(SearchMatch {
                line: idx + 1,
                col: 1,
                text: line.to_string(),
                context: Vec::new(),
                score: None,
            });
        }
    }

    // Multi-term scored fallback when exact phrase yields no hit.
    if matches.is_empty() && term_matchers.len() > 1 {
        for (idx, line) in file.content.lines().enumerate() {
            let hits = term_matchers.iter().filter(|m| m.contains(line)).count();
            if hits > 0 {
                let score = (hits as f64) / (term_matchers.len() as f64);
                matches.push(SearchMatch {
                    line: idx + 1,
                    col: 1,
                    text: line.to_string(),
                    context: Vec::new(),
                    score: Some(score),
                });
                if matches.len() >= max_matches {
                    break;
                }
            }
        }
    }

    if matches.is_empty() {
        return None;
    }

    Some(SearchResult {
        file_path: file.path.to_string_lossy().into_owned(),
        file_name: file.file_name.clone(),
        matches,
    })
}

#[cfg(test)]
fn search_cached_file(
    file: &CachedFile,
    query_lower: &str,
    terms: &[String],
    required_tags_lower: &[String],
    max_matches_per_file: usize,
    include_context: bool,
) -> Option<SearchResult> {
    let phrase_matcher = AsciiCaseMatcher::new(query_lower);
    let term_matchers: Vec<AsciiCaseMatcher<'_>> = terms
        .iter()
        .map(|t| AsciiCaseMatcher::new(t.as_str()))
        .collect();
    search_cached_file_compiled(
        file,
        query_lower,
        &phrase_matcher,
        &term_matchers,
        required_tags_lower,
        max_matches_per_file,
        include_context,
    )
}

struct SearchWorkerJob {
    /// Safety: valid until `done`'s counter reaches 0; caller's `ScopeWaitGuard`
    /// blocks until all submitted jobs finish before returning or unwinding.
    run: *const (dyn Fn() + Sync),
    done: Arc<(Mutex<usize>, Condvar)>,
}

// Safety: `run` points to a `Sync` closure kept alive by the caller's `ScopeWaitGuard`
// until `done`'s counter reaches 0.
unsafe impl Send for SearchWorkerJob {}

struct WorkerQueueState {
    jobs: VecDeque<SearchWorkerJob>,
    shutdown: bool,
}

struct SearchWorkerPool {
    queue: Arc<(Mutex<WorkerQueueState>, Condvar)>,
    worker_count: usize,
    #[cfg(test)]
    active_workers: Arc<AtomicUsize>,
}

impl SearchWorkerPool {
    fn new() -> Self {
        let max_workers = std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4);
        // Caller thread also participates as 1 worker, so spawn up to (max_workers - 1)
        // background threads (minimum 1 so parallel dispatch always has a helper).
        let bg_workers = max_workers.saturating_sub(1).max(1);
        let queue: Arc<(Mutex<WorkerQueueState>, Condvar)> = Arc::new((
            Mutex::new(WorkerQueueState {
                jobs: VecDeque::new(),
                shutdown: false,
            }),
            Condvar::new(),
        ));
        #[cfg(test)]
        let active_workers = Arc::new(AtomicUsize::new(0));
        let mut spawned = 0usize;
        for idx in 0..bg_workers {
            let q = Arc::clone(&queue);
            #[cfg(test)]
            let active = Arc::clone(&active_workers);
            #[cfg(test)]
            active.fetch_add(1, Ordering::AcqRel);
            let res = std::thread::Builder::new()
                .name(format!("syki-search-{idx}"))
                .spawn(move || {
                    #[cfg(test)]
                    {
                        Self::worker_loop(q, active);
                    }
                    #[cfg(not(test))]
                    {
                        Self::worker_loop(q);
                    }
                });
            if res.is_ok() {
                spawned += 1;
            } else {
                #[cfg(test)]
                active_workers.fetch_sub(1, Ordering::AcqRel);
            }
        }
        Self {
            queue,
            worker_count: spawned,
            #[cfg(test)]
            active_workers,
        }
    }

    fn shutdown(&self) {
        let (lock, cvar) = &*self.queue;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.shutdown = true;
        cvar.notify_all();
    }

    fn worker_loop(
        queue: Arc<(Mutex<WorkerQueueState>, Condvar)>,
        #[cfg(test)] active_workers: Arc<AtomicUsize>,
    ) {
        #[cfg(test)]
        struct WorkerExitGuard {
            active_workers: Arc<AtomicUsize>,
        }
        #[cfg(test)]
        impl Drop for WorkerExitGuard {
            fn drop(&mut self) {
                self.active_workers.fetch_sub(1, Ordering::AcqRel);
            }
        }
        struct JobFinishGuard {
            done: Arc<(Mutex<usize>, Condvar)>,
        }
        impl Drop for JobFinishGuard {
            fn drop(&mut self) {
                let (lock, cvar) = &*self.done;
                let mut rem = lock.lock().unwrap_or_else(|e| e.into_inner());
                *rem = rem.saturating_sub(1);
                if *rem == 0 {
                    cvar.notify_one();
                }
            }
        }

        #[cfg(test)]
        let _exit_guard = WorkerExitGuard { active_workers };

        loop {
            let job = {
                let (lock, cvar) = &*queue;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(job) = state.jobs.pop_front() {
                        break job;
                    }
                    if state.shutdown {
                        return;
                    }
                    state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
                }
            };
            let _finish = JobFinishGuard { done: job.done };
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                // Safety: caller's `ScopeWaitGuard` keeps `job.run` alive until
                // `_finish` decrements the remaining count to 0.
                unsafe { (*job.run)() };
            }));
        }
    }

    /// Runs `task` concurrently on up to `total_workers` threads (the caller thread plus
    /// up to `total_workers - 1` pool workers), blocking until all invocations
    /// finish (even if the caller panics).
    fn execute_scoped<F: Fn() + Sync>(&self, total_workers: usize, task: &F) {
        let helper_tasks = total_workers.saturating_sub(1).min(self.worker_count);
        if helper_tasks == 0 {
            task();
            return;
        }

        struct ScopeWaitGuard {
            done: Arc<(Mutex<usize>, Condvar)>,
        }
        impl Drop for ScopeWaitGuard {
            fn drop(&mut self) {
                let (lock, cvar) = &*self.done;
                let mut rem = lock.lock().unwrap_or_else(|e| e.into_inner());
                while *rem > 0 {
                    rem = cvar.wait(rem).unwrap_or_else(|e| e.into_inner());
                }
            }
        }

        let task_dyn: &(dyn Fn() + Sync) = task;
        let run_ptr: *const (dyn Fn() + Sync) = task_dyn as *const (dyn Fn() + Sync);
        // Erase the stack lifetime on the trait object pointer; `ScopeWaitGuard`
        // guarantees all workers finish before `task` can be dropped.
        let run_static: *const (dyn Fn() + Sync + 'static) =
            unsafe { std::mem::transmute(run_ptr) };

        let _wait_guard = {
            let (lock, cvar) = &*self.queue;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            if state.shutdown {
                drop(state);
                task();
                return;
            }
            let done = Arc::new((Mutex::new(helper_tasks), Condvar::new()));
            let wait_guard = ScopeWaitGuard {
                done: Arc::clone(&done),
            };
            for _ in 0..helper_tasks {
                state.jobs.push_back(SearchWorkerJob {
                    run: run_static,
                    done: Arc::clone(&done),
                });
            }
            if helper_tasks == 1 {
                cvar.notify_one();
            } else {
                cvar.notify_all();
            }
            wait_guard
        };

        // Caller thread participates as a worker so concurrent queries never deadlock.
        task();
    }
}

impl Drop for SearchWorkerPool {
    fn drop(&mut self) {
        self.shutdown();
    }
}

static SEARCH_WORKER_POOL: OnceLock<Mutex<Option<Arc<SearchWorkerPool>>>> = OnceLock::new();

fn search_worker_pool() -> Arc<SearchWorkerPool> {
    let slot = SEARCH_WORKER_POOL.get_or_init(|| Mutex::new(None));
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref pool) = *guard {
        return Arc::clone(pool);
    }
    let pool = Arc::new(SearchWorkerPool::new());
    *guard = Some(Arc::clone(&pool));
    pool
}

/// Signals idle `syki-search-*` worker threads to exit and clears the global pool slot.
///
/// Any in-flight parallel search holding an `Arc<SearchWorkerPool>` finishes its queued
/// jobs cleanly via `ScopeWaitGuard` before those workers exit, and subsequent searches
/// lazily respawn the pool on demand.
pub fn evict_search_worker_pool() {
    let Some(slot) = SEARCH_WORKER_POOL.get() else {
        return;
    };
    let evicted = {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(pool) = evicted {
        pool.shutdown();
    }
}

/// Returns whether the global search worker pool is currently instantiated.
#[cfg(any(test, feature = "test-helpers"))]
#[doc(hidden)]
pub fn has_active_search_worker_pool() -> bool {
    SEARCH_WORKER_POOL
        .get()
        .and_then(|slot| slot.lock().ok())
        .is_some_and(|guard| guard.is_some())
}

fn search_files_parallel_bounded<F>(
    files: &[Arc<CachedFile>],
    cap: usize,
    search_one: F,
) -> Vec<SearchResult>
where
    F: Fn(&CachedFile) -> Option<SearchResult> + Sync,
{
    if files.is_empty() || cap == 0 {
        return Vec::new();
    }

    let workers = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4)
        .min(files.len());
    if workers <= 1 {
        let mut results = Vec::with_capacity(cap.min(files.len()));
        for file in files {
            if let Some(res) = search_one(file) {
                results.push(res);
                if results.len() >= cap {
                    break;
                }
            }
        }
        return results;
    }

    let pool = search_worker_pool();
    let next_idx = AtomicUsize::new(0);
    let found_count = AtomicUsize::new(0);
    let indexed_results: Mutex<Vec<(usize, SearchResult)>> =
        Mutex::new(Vec::with_capacity(cap.min(files.len())));

    let work = || {
        let mut local = Vec::new();
        loop {
            if found_count.load(Ordering::Relaxed) >= cap {
                break;
            }
            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
            if idx >= files.len() {
                break;
            }
            if let Some(res) = search_one(&files[idx]) {
                local.push((idx, res));
                found_count.fetch_add(1, Ordering::Relaxed);
            }
        }
        if !local.is_empty() {
            let mut guard = indexed_results.lock().unwrap_or_else(|e| e.into_inner());
            guard.extend(local);
        }
    };

    pool.execute_scoped(workers, &work);

    let mut collected = indexed_results
        .into_inner()
        .unwrap_or_else(|e| e.into_inner());
    collected.sort_unstable_by_key(|(idx, _)| *idx);
    collected.truncate(cap);
    collected.into_iter().map(|(_, res)| res).collect()
}

fn load_cached_entries_for_roots(roots: &[PathBuf]) -> Vec<Arc<CachedFile>> {
    let mut seen_roots = BTreeSet::new();
    let mut seen_files = BTreeSet::new();
    let mut combined = Vec::new();
    for root in roots {
        let resolved = ScrapStore::resolve_scrap_dir(root);
        let root_key = normalize_path_key(&resolved);
        if !seen_roots.insert(root_key) {
            continue;
        }
        let entries = load_cached_entries(&resolved);
        for entry in entries.iter() {
            if seen_files.insert(Arc::clone(&entry.path_key)) {
                combined.push(Arc::clone(entry));
            }
        }
    }
    combined
}

fn search_entries_parallel(
    all_entries: &[Arc<CachedFile>],
    query: &str,
    max_results: usize,
    filter: &ScrapFilter,
) -> Vec<SearchResult> {
    let files = filter_entries(all_entries, filter);
    if files.is_empty() {
        return Vec::new();
    }
    let cap = if max_results == 0 { 100 } else { max_results };
    let query_lower = query.trim().to_ascii_lowercase();
    let phrase_matcher = AsciiCaseMatcher::new(&query_lower);
    let term_matchers: Vec<AsciiCaseMatcher<'_>> = query_lower
        .split_whitespace()
        .map(AsciiCaseMatcher::new)
        .collect();
    let required_tags = normalize_required_tags(&filter.tags);

    // Small/medium corpora search faster inline without thread-spawn overhead.
    if files.len() < 128 {
        let mut results = Vec::new();
        for f in files.iter() {
            if let Some(res) = search_cached_file_compiled(
                f,
                &query_lower,
                &phrase_matcher,
                &term_matchers,
                &required_tags,
                MAX_MATCHES_PER_FILE,
                false,
            ) {
                results.push(res);
                if results.len() >= cap {
                    break;
                }
            }
        }
        return results;
    }

    search_files_parallel_bounded(&files, cap, |f| {
        search_cached_file_compiled(
            f,
            &query_lower,
            &phrase_matcher,
            &term_matchers,
            &required_tags,
            MAX_MATCHES_PER_FILE,
            false,
        )
    })
}

/// Scans `.md`/`.markdown`/`.txt` files in `scrap_dir` using an in-memory `(mtime, len)` cache.
pub fn search_scraps_parallel(
    scrap_dir: &Path,
    query: &str,
    max_results: usize,
    filter: &ScrapFilter,
) -> Vec<SearchResult> {
    let all_entries = load_cached_entries(scrap_dir);
    search_entries_parallel(&all_entries, query, max_results, filter)
}

/// Scans multiple directory roots using the shared per-root `SEARCH_CACHE`, deduplicating overlapping paths.
pub fn search_roots_parallel(
    roots: &[PathBuf],
    query: &str,
    max_results: usize,
    filter: &ScrapFilter,
) -> Vec<SearchResult> {
    if roots.is_empty() {
        return Vec::new();
    }
    if roots.len() == 1 {
        return search_scraps_parallel(&roots[0], query, max_results, filter);
    }
    let all_entries = load_cached_entries_for_roots(roots);
    search_entries_parallel(&all_entries, query, max_results, filter)
}

fn filter_options_from_entries(entries: &[Arc<CachedFile>]) -> ScrapFilterOptions {
    let mut undated = 0usize;
    let mut tag_map: HashMap<String, (usize, usize)> = HashMap::new();

    for file in entries.iter() {
        if !is_date_stem(&file.stem) {
            undated += 1;
        }
        for (tag, cnt) in &file.tag_counts {
            let entry = tag_map.entry(tag.clone()).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += *cnt;
        }
    }

    let mut tags: Vec<TagCount> = tag_map
        .into_iter()
        .map(|(tag, (files_cnt, entries))| TagCount {
            tag,
            files: files_cnt,
            entries,
        })
        .collect();
    tags.sort_by(|a, b| b.entries.cmp(&a.entries).then_with(|| a.tag.cmp(&b.tag)));
    tags.truncate(40);

    ScrapFilterOptions {
        tags,
        files: entries.len(),
        undated,
    }
}

/// Collects tag counts and file counts across `scrap_dir` for the search filter row.
pub fn scrap_filter_options(scrap_dir: &Path) -> ScrapFilterOptions {
    let entries = load_cached_entries(scrap_dir);
    filter_options_from_entries(&entries)
}

/// Collects tag counts and file counts across multiple directory roots for the search filter row.
pub fn scrap_filter_options_for_roots(roots: &[PathBuf]) -> ScrapFilterOptions {
    if roots.is_empty() {
        return ScrapFilterOptions {
            tags: Vec::new(),
            files: 0,
            undated: 0,
        };
    }
    if roots.len() == 1 {
        return scrap_filter_options(&roots[0]);
    }
    let entries = load_cached_entries_for_roots(roots);
    filter_options_from_entries(&entries)
}

/// Returns the set of normalized file path keys under `roots` that match `filter`
/// (both date-range and tag rules), using the shared in-memory `SEARCH_CACHE`.
pub fn filtered_file_paths_for_roots(roots: &[PathBuf], filter: &ScrapFilter) -> HashSet<String> {
    if roots.is_empty() {
        return HashSet::new();
    }
    let required_tags = normalize_required_tags(&filter.tags);
    let single_root;
    let multi_root;
    let entries: &[Arc<CachedFile>] = if roots.len() == 1 {
        single_root = load_cached_entries(&roots[0]);
        single_root.as_slice()
    } else {
        multi_root = load_cached_entries_for_roots(roots);
        multi_root.as_slice()
    };
    filter_entries(entries, filter)
        .iter()
        .filter(|file| file_matches_tags_cached(file, &required_tags))
        .map(|file| file.path_key.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_walk::meta_mtime_len;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-search-{label}-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn parallel_search_respects_date_and_tag_filters_and_newest_order() {
        let dir = temp_dir("parallel");
        std::fs::write(
            dir.join("2026-10-01.md"),
            "## [09:00] #work\nRust compiler notes\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("2026-10-03.md"),
            "## [10:00] #work\nRust SIMD search\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("2026-10-04.md"),
            "## [11:00] #life\nRust gardening\n",
        )
        .unwrap();

        let all = search_scraps_parallel(&dir, "rust", 10, &ScrapFilter::default());
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].file_name, "2026-10-04.md");

        let filtered = search_scraps_parallel(
            &dir,
            "rust",
            10,
            &ScrapFilter {
                tags: vec!["work".into()],
                from: "2026-10-02".into(),
                to: "2026-10-05".into(),
            },
        );
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].file_name, "2026-10-03.md");

        let opts = scrap_filter_options(&dir);
        assert_eq!(opts.files, 3);
        assert_eq!(opts.undated, 0);
        assert!(opts.tags.iter().any(|t| t.tag == "work" && t.files == 2));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn cache_picks_up_scrap_append_and_subdir_changes_immediately() {
        let dir = temp_dir("cache_live");
        std::fs::write(
            dir.join("2026-11-01.md"),
            "## [09:00] #init\ninitial line\n",
        )
        .unwrap();
        let r0 = search_scraps_parallel(&dir, "initial", 10, &ScrapFilter::default());
        assert_eq!(r0.len(), 1);

        // Append via ScrapStore::append_entry must invalidate cache immediately.
        let now = chrono::Local::now();
        ScrapStore::append_entry(&dir, "## [10:00] #fresh\nunique_appended_token\n", now).unwrap();
        let r1 = search_scraps_parallel(&dir, "unique_appended_token", 10, &ScrapFilter::default());
        assert_eq!(r1.len(), 1);

        // Subdirectory creation + file add + file delete must be reflected.
        // Wait past Windows filesystem mtime tick (~15.6ms) so directory mtimes advance deterministically.
        std::thread::sleep(Duration::from_millis(30));
        let sub = dir.join("nested");
        std::fs::create_dir_all(&sub).unwrap();
        let sub_file = sub.join("note.md");
        std::fs::write(&sub_file, "# Nested\nsubdir_secret_word\n").unwrap();
        let r2 = search_scraps_parallel(&dir, "subdir_secret_word", 10, &ScrapFilter::default());
        assert_eq!(r2.len(), 1);

        std::thread::sleep(Duration::from_millis(30));
        std::fs::remove_file(&sub_file).unwrap();
        let r3 = search_scraps_parallel(&dir, "subdir_secret_word", 10, &ScrapFilter::default());
        assert_eq!(r3.len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_parallel_search_matches_sequential_order_and_stops_early() {
        let dir = temp_dir("bounded_parallel");
        let total = 220usize;
        for i in 0..total {
            let name = format!("2026-01-{:03}.md", i);
            let body = if i % 3 == 0 {
                format!("## [09:00] #work\nline before\nMatching Needle {i}\nline after\n")
            } else {
                format!("## [09:00] #work\nunrelated note {i}\n")
            };
            std::fs::write(dir.join(name), body).unwrap();
        }

        let cap = 7;
        let query = "matching needle";
        let query_lower = query.to_ascii_lowercase();
        let terms: Vec<String> = query_lower.split_whitespace().map(str::to_string).collect();

        let entries = load_cached_entries(&dir);
        assert_eq!(entries.len(), total);

        let mut expected = Vec::new();
        for f in entries.iter() {
            if let Some(res) =
                search_cached_file(f, &query_lower, &terms, &[], MAX_MATCHES_PER_FILE, false)
            {
                expected.push(res);
                if expected.len() >= cap {
                    break;
                }
            }
        }

        let parallel_results = search_scraps_parallel(&dir, query, cap, &ScrapFilter::default());
        assert_eq!(parallel_results, expected);
        assert_eq!(parallel_results.len(), cap);

        let inspected = AtomicUsize::new(0);
        let bounded = search_files_parallel_bounded(&entries, cap, |f| {
            inspected.fetch_add(1, Ordering::Relaxed);
            search_cached_file(f, &query_lower, &terms, &[], MAX_MATCHES_PER_FILE, false)
        });
        assert_eq!(bounded, expected);
        assert!(
            inspected.load(Ordering::Relaxed) < entries.len(),
            "expected bounded parallel search to inspect fewer than {} files, inspected {}",
            entries.len(),
            inspected.load(Ordering::Relaxed)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_cached_file_preserves_matches_context_preview_and_fallback_scores() {
        let dir = temp_dir("lazy_lines");
        let path = dir.join("2026-12-01.md");
        std::fs::write(
            &path,
            "\n\nFirst Alpha Line #dev\nMiddle Beta Target line\nLast Gamma Alpha\n",
        )
        .unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let (mtime_ns, len) = meta_mtime_len(&meta);
        let file = build_cached_file(path.clone(), mtime_ns, len).expect("cached file");

        // Exact phrase match on first/last/middle lines with exact context and 1-based col.
        let alpha_res = search_cached_file(
            &file,
            "alpha",
            &["alpha".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            true,
        )
        .unwrap();
        assert_eq!(alpha_res.matches.len(), 2);
        assert_eq!(alpha_res.matches[0].line, 3);
        assert_eq!(alpha_res.matches[0].col, 7);
        assert_eq!(alpha_res.matches[0].text, "First Alpha Line #dev");
        assert_eq!(
            alpha_res.matches[0].context,
            vec!["", "Middle Beta Target line"]
        );
        assert_eq!(alpha_res.matches[0].score, None);

        assert_eq!(alpha_res.matches[1].line, 5);
        assert_eq!(alpha_res.matches[1].col, 12);
        assert_eq!(alpha_res.matches[1].text, "Last Gamma Alpha");
        assert_eq!(
            alpha_res.matches[1].context,
            vec!["Middle Beta Target line"]
        );

        // When include_context is false, matches remain identical but context is omitted.
        let alpha_no_ctx = search_cached_file(
            &file,
            "alpha",
            &["alpha".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .unwrap();
        assert_eq!(alpha_no_ctx.matches.len(), 2);
        assert_eq!(alpha_no_ctx.matches[0].line, 3);
        assert_eq!(alpha_no_ctx.matches[0].col, 7);
        assert_eq!(alpha_no_ctx.matches[0].text, "First Alpha Line #dev");
        assert!(alpha_no_ctx.matches[0].context.is_empty());
        assert_eq!(alpha_no_ctx.matches[1].line, 5);
        assert_eq!(alpha_no_ctx.matches[1].col, 12);
        assert!(alpha_no_ctx.matches[1].context.is_empty());
        let json = serde_json::to_string(&alpha_no_ctx).unwrap();
        assert!(
            !json.contains("\"context\""),
            "expected empty context to be skipped during JSON serialization: {json}"
        );

        // Single-line file has no context lines.
        let single_path = dir.join("2026-12-02.md");
        std::fs::write(&single_path, "Solo Target").unwrap();
        let single_meta = std::fs::metadata(&single_path).unwrap();
        let (sm, sl) = meta_mtime_len(&single_meta);
        let single_file = build_cached_file(single_path, sm, sl).expect("single");
        let single_res = search_cached_file(
            &single_file,
            "target",
            &["target".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            true,
        )
        .unwrap();
        assert_eq!(single_res.matches.len(), 1);
        assert_eq!(single_res.matches[0].line, 1);
        assert_eq!(single_res.matches[0].col, 6);
        assert!(single_res.matches[0].context.is_empty());

        // Filter-only preview returns first non-empty line.
        let preview =
            search_cached_file(&file, "", &[], &["dev".into()], MAX_MATCHES_PER_FILE, false)
                .unwrap();
        assert_eq!(preview.matches.len(), 1);
        assert_eq!(preview.matches[0].line, 3);
        assert_eq!(preview.matches[0].col, 1);
        assert_eq!(preview.matches[0].text, "First Alpha Line #dev");
        assert!(preview.matches[0].context.is_empty());

        // Multi-term fallback when exact phrase doesn't match.
        let fallback = search_cached_file(
            &file,
            "gamma alpha missing",
            &["gamma".into(), "alpha".into(), "missing".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .unwrap();
        assert_eq!(fallback.matches.len(), 2);
        assert_eq!(fallback.matches[0].line, 3);
        assert_eq!(fallback.matches[0].col, 1);
        assert!((fallback.matches[0].score.unwrap() - (1.0 / 3.0)).abs() < 1e-9);
        assert_eq!(fallback.matches[1].line, 5);
        assert!((fallback.matches[1].score.unwrap() - (2.0 / 3.0)).abs() < 1e-9);

        // Non-matching query returns None.
        assert!(search_cached_file(
            &file,
            "nonexistent",
            &["nonexistent".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .is_none());
        assert!(search_cached_file(
            &file,
            "absent one two",
            &["absent".into(), "one".into(), "two".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_cached_file_caps_matches_for_exact_phrase_and_multi_term_queries() {
        let dir = temp_dir("match_cap");
        let path = dir.join("2026-12-05.md");
        let mut body = String::new();
        for i in 1..=60 {
            body.push_str(&format!("line {i} alpha beta #Dev\n"));
        }
        std::fs::write(&path, &body).unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let (mtime_ns, len) = meta_mtime_len(&meta);
        let file = build_cached_file(path, mtime_ns, len).expect("cached file");

        // Exact phrase query capped at MAX_MATCHES_PER_FILE.
        let phrase = search_cached_file(
            &file,
            "alpha",
            &["alpha".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .unwrap();
        assert_eq!(phrase.matches.len(), MAX_MATCHES_PER_FILE);
        assert_eq!(phrase.matches[0].line, 1);
        assert_eq!(
            phrase.matches[MAX_MATCHES_PER_FILE - 1].line,
            MAX_MATCHES_PER_FILE
        );
        assert!(phrase.matches.iter().all(|m| m.context.is_empty()));

        // Multi-term fallback query capped at MAX_MATCHES_PER_FILE.
        let fallback = search_cached_file(
            &file,
            "alpha missing_term",
            &["alpha".into(), "missing_term".into()],
            &[],
            MAX_MATCHES_PER_FILE,
            false,
        )
        .unwrap();
        assert_eq!(fallback.matches.len(), MAX_MATCHES_PER_FILE);
        assert_eq!(fallback.matches[0].line, 1);
        assert_eq!(
            fallback.matches[MAX_MATCHES_PER_FILE - 1].line,
            MAX_MATCHES_PER_FILE
        );

        // max_matches_per_file == 0 falls back safely to MAX_MATCHES_PER_FILE.
        let zero_cap =
            search_cached_file(&file, "alpha", &["alpha".into()], &[], 0, false).unwrap();
        assert_eq!(zero_cap.matches.len(), MAX_MATCHES_PER_FILE);

        // search_scraps_parallel enforces MAX_MATCHES_PER_FILE, omits context, and normalizes tags.
        let via_parallel = search_scraps_parallel(
            &dir,
            "alpha",
            10,
            &ScrapFilter {
                tags: vec!["#DEV".into()],
                from: String::new(),
                to: String::new(),
            },
        );
        assert_eq!(via_parallel.len(), 1);
        assert_eq!(via_parallel[0].matches.len(), MAX_MATCHES_PER_FILE);
        assert!(via_parallel[0].matches.iter().all(|m| m.context.is_empty()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_parallel_search_reuses_single_worker_scope_on_sparse_corpus() {
        let dir = temp_dir("single_scope_sparse");
        let total = 600usize;
        for i in 0..total {
            let name = format!("2026-02-{:03}.md", i);
            let body = if i % 97 == 0 {
                format!("## [09:00] #sparse\nsparse_needle_hit {i}\n")
            } else {
                format!("## [09:00] #sparse\nfiller body {i}\n")
            };
            std::fs::write(dir.join(name), body).unwrap();
        }

        let entries = load_cached_entries(&dir);
        assert_eq!(entries.len(), total);
        let cap = 20;
        let query_lower = "sparse_needle_hit";
        let terms = vec![query_lower.to_string()];

        let expected: Vec<SearchResult> = entries
            .iter()
            .filter_map(|f| {
                search_cached_file(f, query_lower, &terms, &[], MAX_MATCHES_PER_FILE, false)
            })
            .take(cap)
            .collect();

        let seen_threads = std::sync::Mutex::new(HashSet::new());
        let actual = search_files_parallel_bounded(&entries, cap, |f| {
            if let Ok(mut guard) = seen_threads.lock() {
                guard.insert(std::thread::current().id());
            }
            search_cached_file(f, query_lower, &terms, &[], MAX_MATCHES_PER_FILE, false)
        });

        assert_eq!(actual, expected);
        let max_workers = std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4)
            .min(entries.len());
        let unique_threads = seen_threads.lock().unwrap().len();
        assert!(
            unique_threads >= 1 && unique_threads <= max_workers,
            "expected at most {max_workers} unique worker threads in a single scope, observed {unique_threads}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn filter_entries_borrows_unfiltered_slice_and_tag_normalization_matches() {
        let dir = temp_dir("cow_and_tags");
        let path = dir.join("2026-12-06.md");
        std::fs::write(&path, "## [09:00] #Work #Rust\nhello cow\n").unwrap();
        let entries = load_cached_entries(&dir);

        let unfiltered = filter_entries(&entries, &ScrapFilter::default());
        assert!(matches!(unfiltered, Cow::Borrowed(_)));

        let dated = filter_entries(
            &entries,
            &ScrapFilter {
                tags: Vec::new(),
                from: "2026-12-01".into(),
                to: "2026-12-31".into(),
            },
        );
        assert!(matches!(dated, Cow::Owned(_)));
        assert_eq!(dated.len(), 1);

        let single_root_paths = filtered_file_paths_for_roots(
            std::slice::from_ref(&dir),
            &ScrapFilter {
                tags: vec!["#WORK".into(), "rust".into()],
                from: String::new(),
                to: String::new(),
            },
        );
        assert_eq!(single_root_paths.len(), 1);
        assert!(single_root_paths.contains(&normalize_path_key(&path)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_cached_entries_reuses_cache_within_ttl_and_rescans_after_invalidate() {
        let dir = temp_dir("ttl_reuse");
        std::fs::write(
            dir.join("2026-12-03.md"),
            "## [09:00] #fast\nhello local ssd\n",
        )
        .unwrap();

        let first = load_cached_entries(&dir);
        let second = load_cached_entries(&dir);
        assert!(
            Arc::ptr_eq(&first, &second),
            "expected second load within TTL on fast local drive to reuse cached Arc snapshot"
        );

        invalidate_search_cache(&dir);
        let third = load_cached_entries(&dir);
        assert!(
            !Arc::ptr_eq(&second, &third),
            "expected load after invalidate_search_cache to rescan and produce a fresh snapshot"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn multi_root_search_includes_md_markdown_txt_skips_build_dirs_and_deduplicates() {
        let vault = temp_dir("multi_vault");
        let scraps = temp_dir("multi_scraps");

        let proj = vault.join("projects");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(
            proj.join("roadmap.md"),
            "# Roadmap #vault\nshared_keyword in md\n",
        )
        .unwrap();
        std::fs::write(
            proj.join("notes.markdown"),
            "shared_keyword in markdown #spec\n",
        )
        .unwrap();
        std::fs::write(proj.join("plain.txt"), "shared_keyword in txt\n").unwrap();
        std::fs::write(proj.join("ignored.rs"), "shared_keyword in rust source\n").unwrap();

        for skip in ["target", "dist", "build", "node_modules", ".hidden"] {
            let skip_dir = vault.join(skip);
            std::fs::create_dir_all(&skip_dir).unwrap();
            std::fs::write(
                skip_dir.join("skip.md"),
                "shared_keyword should be skipped\n",
            )
            .unwrap();
        }

        std::fs::write(
            scraps.join("2026-12-10.md"),
            "## [09:00] #daily\nshared_keyword in scrap\n",
        )
        .unwrap();

        let roots = vec![vault.clone(), scraps.clone(), vault.clone()];
        let results = search_roots_parallel(&roots, "shared_keyword", 50, &ScrapFilter::default());
        assert_eq!(results.len(), 4);
        let names: BTreeSet<String> = results.iter().map(|r| r.file_name.clone()).collect();
        assert!(names.contains("roadmap.md"));
        assert!(names.contains("notes.markdown"));
        assert!(names.contains("plain.txt"));
        assert!(names.contains("2026-12-10.md"));
        assert!(!names.contains("ignored.rs"));
        assert!(!names.contains("skip.md"));

        let opts = scrap_filter_options_for_roots(&roots);
        assert_eq!(opts.files, 4);
        assert_eq!(opts.undated, 3);
        assert!(opts.tags.iter().any(|t| t.tag == "vault" && t.files == 1));
        assert!(opts.tags.iter().any(|t| t.tag == "daily" && t.files == 1));

        let _ = std::fs::remove_dir_all(vault);
        let _ = std::fs::remove_dir_all(scraps);
    }

    #[test]
    fn invalidate_search_cache_for_path_refreshes_nested_workspace_edits() {
        let vault = temp_dir("invalidate_nested");
        let nested = vault.join("projects");
        std::fs::create_dir_all(&nested).unwrap();
        let file_path = nested.join("roadmap.md");
        std::fs::write(&file_path, "# Roadmap\nbefore_edit_token\n").unwrap();

        let r0 = search_roots_parallel(
            std::slice::from_ref(&vault),
            "after_edit_token",
            10,
            &ScrapFilter::default(),
        );
        assert_eq!(r0.len(), 0);

        std::fs::write(&file_path, "# Roadmap\nafter_edit_token\n").unwrap();
        invalidate_search_cache_for_path(&file_path);

        let r1 = search_roots_parallel(
            std::slice::from_ref(&vault),
            "after_edit_token",
            10,
            &ScrapFilter::default(),
        );
        assert_eq!(r1.len(), 1);
        assert_eq!(r1[0].file_name, "roadmap.md");

        let _ = std::fs::remove_dir_all(vault);
    }

    #[test]
    fn filtered_file_paths_for_roots_applies_date_and_tag_filters() {
        let vault = temp_dir("filtered_paths_vault");
        let scraps = temp_dir("filtered_paths_scraps");

        let p_vault_tagged = vault.join("2026-12-08.md");
        let p_vault_undated = vault.join("roadmap.md");
        let p_scrap_in_range = scraps.join("2026-12-10.md");
        let p_scrap_old = scraps.join("2026-11-01.md");

        std::fs::write(&p_vault_tagged, "# Note #rust\nworkspace tagged note\n").unwrap();
        std::fs::write(
            &p_vault_undated,
            "# Roadmap #rust\nundated workspace note\n",
        )
        .unwrap();
        std::fs::write(&p_scrap_in_range, "## [09:00] #rust\nrecent scrap note\n").unwrap();
        std::fs::write(&p_scrap_old, "## [09:00] #rust\nold scrap note\n").unwrap();

        let roots = vec![vault.clone(), scraps.clone()];

        // Tag-only filter includes undated and dated files with #rust.
        let tag_filter = ScrapFilter {
            tags: vec!["rust".to_string()],
            from: String::new(),
            to: String::new(),
        };
        let by_tag = filtered_file_paths_for_roots(&roots, &tag_filter);
        assert_eq!(by_tag.len(), 4);
        assert!(by_tag.contains(&normalize_path_key(&p_vault_undated)));

        // Date + tag filter excludes undated and out-of-range files.
        let date_tag_filter = ScrapFilter {
            tags: vec!["rust".to_string()],
            from: "2026-12-01".to_string(),
            to: "2026-12-31".to_string(),
        };
        let by_date_tag = filtered_file_paths_for_roots(&roots, &date_tag_filter);
        assert_eq!(by_date_tag.len(), 2);
        assert!(by_date_tag.contains(&normalize_path_key(&p_vault_tagged)));
        assert!(by_date_tag.contains(&normalize_path_key(&p_scrap_in_range)));
        assert!(!by_date_tag.contains(&normalize_path_key(&p_vault_undated)));
        assert!(!by_date_tag.contains(&normalize_path_key(&p_scrap_old)));

        // Non-existent tag yields empty set.
        let empty_filter = ScrapFilter {
            tags: vec!["nonexistent".to_string()],
            from: String::new(),
            to: String::new(),
        };
        assert!(filtered_file_paths_for_roots(&roots, &empty_filter).is_empty());

        let _ = std::fs::remove_dir_all(vault);
        let _ = std::fs::remove_dir_all(scraps);
    }

    #[test]
    fn extract_tags_handles_tag_free_lines_and_markdown_headings() {
        assert!(extract_tags_from_line("").is_empty());
        assert!(extract_tags_from_line("plain text without any hashtags 123 日本語").is_empty());
        assert!(extract_tags_from_line("# Heading 1").is_empty());
        assert!(extract_tags_from_line("## Heading 2").is_empty());
        assert!(extract_tags_from_line("### Heading 3").is_empty());
        assert!(extract_tags_from_line("##notatag").is_empty());
        assert!(extract_tags_from_line("#").is_empty());
        assert!(extract_tags_from_line("   #   ").is_empty());
        assert_eq!(extract_tags_from_line("## [09:00] #work"), vec!["work"]);
        assert_eq!(extract_tags_from_line("# Roadmap #vault"), vec!["vault"]);
    }

    #[test]
    fn extract_tags_handles_frontmatter_inline_punctuation_and_embedded_hashes() {
        assert_eq!(
            extract_tags_from_line("tags: #work, #rust, #notes."),
            vec!["work", "rust", "notes"]
        );
        assert_eq!(
            extract_tags_from_line("#a, #b. #c; #d: #e) #f] #g\" #h'"),
            vec!["a", "b", "c", "d", "e", "f", "g", "h"]
        );
        assert!(
            extract_tags_from_line("(#not_prev_ws) [#also_not] \"#quoted\" '#single'").is_empty()
        );
        assert!(extract_tags_from_line("foo#bar https://example.com#anchor").is_empty());
        assert!(extract_tags_from_line("#, #. #; #: #) #] #\" #'").is_empty());
        assert_eq!(
            extract_tags_from_line("#,#not_extracted #, #extracted"),
            vec!["extracted"]
        );
        assert_eq!(extract_tags_from_line("#a#b #c#d#e"), vec!["a#b", "c#d#e"]);
        assert_eq!(
            extract_tags_from_line("#start_of_line\t#after_tab"),
            vec!["start_of_line", "after_tab"]
        );
    }

    #[test]
    fn extract_tags_handles_unicode_and_cjk_boundaries() {
        assert!(extract_tags_from_line("日本語#notatag").is_empty());
        assert_eq!(
            extract_tags_from_line("日本語\u{3000}#fullwidth_space"),
            vec!["fullwidth_space"]
        );
        assert_eq!(
            extract_tags_from_line("#日本語 #タグ, #テスト\u{3000}#次"),
            vec!["日本語", "タグ", "テスト", "次"]
        );
        assert_eq!(
            extract_tags_from_line("😀#emoji_no_space 😀 #emoji_tag"),
            vec!["emoji_tag"]
        );
        assert_eq!(extract_tags_from_line("#日本語#複合"), vec!["日本語#複合"]);
    }

    #[test]
    fn extract_tags_handles_cjk_punctuation_boundaries() {
        assert_eq!(
            extract_tags_from_line("#設計、#実装。"),
            vec!["設計", "実装"]
        );
        assert_eq!(
            extract_tags_from_line("#設計、 #実装。"),
            vec!["設計", "実装"]
        );
        assert_eq!(extract_tags_from_line("詳細は #仕様）"), vec!["仕様"]);
        assert_eq!(extract_tags_from_line("参照 #重要」"), vec!["重要"]);
        assert_eq!(
            extract_tags_from_line("対象 #一覧】 #確認！"),
            vec!["一覧", "確認"]
        );
        assert_eq!(extract_tags_from_line("（#仕様）"), vec!["仕様"]);
        assert_eq!(extract_tags_from_line("「#重要」"), vec!["重要"]);
        assert!(extract_tags_from_line("#、 #。").is_empty());
        assert_eq!(
            extract_tags_from_line("#デザイン・設計。"),
            vec!["デザイン・設計"]
        );
    }

    #[test]
    fn scrap_filter_options_and_filtered_paths_handle_cjk_punctuation_tags() {
        let dir = temp_dir("cjk_punct_tags");
        let p1 = dir.join("2026-12-10.md");
        let p2 = dir.join("2026-12-11.md");

        std::fs::write(&p1, "メモ: #設計、#実装。\n（#仕様）と「#重要」\n").unwrap();
        std::fs::write(&p2, "対象 #一覧】 #確認！\n bare #、 #。\n").unwrap();

        let opts = scrap_filter_options(&dir);
        let tag_map: std::collections::HashMap<String, (usize, usize)> = opts
            .tags
            .iter()
            .map(|t| (t.tag.clone(), (t.files, t.entries)))
            .collect();

        for expected in ["設計", "実装", "仕様", "重要", "一覧", "確認"] {
            assert_eq!(
                tag_map.get(expected),
                Some(&(1, 1)),
                "expected clean tag `{expected}` with (1 file, 1 entry)"
            );
        }
        assert_eq!(tag_map.len(), 6);

        let roots = vec![dir.clone()];
        for (tag, expected_path) in [
            ("設計", &p1),
            ("実装", &p1),
            ("仕様", &p1),
            ("重要", &p1),
            ("一覧", &p2),
            ("確認", &p2),
        ] {
            let filter = ScrapFilter {
                tags: vec![tag.to_string()],
                from: String::new(),
                to: String::new(),
            };
            let matched = filtered_file_paths_for_roots(&roots, &filter);
            assert_eq!(matched.len(), 1, "expected 1 match for tag `{tag}`");
            assert!(matched.contains(&normalize_path_key(expected_path)));
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn build_cached_file_decodes_multiple_encodings_and_extracts_tags() {
        let dir = temp_dir("multi_encoding");

        // UTF-8 with BOM
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice("## [09:00] #bom\nhello bom\n".as_bytes());
        std::fs::write(dir.join("2026-12-01.md"), utf8_bom).unwrap();

        // UTF-16LE with BOM
        let mut utf16_le = vec![0xFF, 0xFE];
        for unit in "#utf16le\n日本語テスト\n".encode_utf16() {
            utf16_le.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(dir.join("2026-12-02.md"), utf16_le).unwrap();

        // Shift_JIS
        NoteFileStore::write_atomic_no_sig(
            &dir.join("2026-12-03.md"),
            "## [10:00] #sjis\nシフトジス検索\n",
            "Shift_JIS",
        )
        .unwrap();

        // EUC-JP
        NoteFileStore::write_atomic_no_sig(
            &dir.join("2026-12-04.md"),
            "## [11:00] #eucjp\nイーユーシー検索\n",
            "EUC-JP",
        )
        .unwrap();

        // Invalid UTF-8 bytes (lossy UTF-8 fallback)
        std::fs::write(dir.join("2026-12-05.md"), b"#lossy \x80\xFF fallback\n").unwrap();

        let opts = scrap_filter_options(&dir);
        assert_eq!(opts.files, 5);
        for expected_tag in ["bom", "utf16le", "sjis", "eucjp", "lossy"] {
            assert!(
                opts.tags
                    .iter()
                    .any(|t| t.tag == expected_tag && t.files == 1),
                "expected tag #{expected_tag} to be extracted"
            );
        }

        let sjis_hits = search_scraps_parallel(&dir, "シフトジス", 10, &ScrapFilter::default());
        assert_eq!(sjis_hits.len(), 1);
        assert_eq!(sjis_hits[0].file_name, "2026-12-03.md");

        let eucjp_hits = search_scraps_parallel(&dir, "イーユーシー", 10, &ScrapFilter::default());
        assert_eq!(eucjp_hits.len(), 1);
        assert_eq!(eucjp_hits[0].file_name, "2026-12-04.md");

        let utf16_hits = search_scraps_parallel(&dir, "日本語テスト", 10, &ScrapFilter::default());
        assert_eq!(utf16_hits.len(), 1);
        assert_eq!(utf16_hits[0].file_name, "2026-12-02.md");

        let lossy_hits = search_scraps_parallel(&dir, "fallback", 10, &ScrapFilter::default());
        assert_eq!(lossy_hits.len(), 1);
        assert_eq!(lossy_hits[0].file_name, "2026-12-05.md");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_cold_load_cached_entries_and_extract_tags -- --ignored --nocapture"]
    fn bench_cold_load_cached_entries_and_extract_tags() {
        let dir = temp_dir("bench_search");
        let file_count = 300usize;
        let mut body = String::with_capacity(8192);
        body.push_str("---\ntags: #work, #rust\n---\n");
        body.push_str("# Daily Scrap Note\n\n");
        for line_idx in 0..140 {
            if line_idx % 12 == 0 {
                body.push_str("## [09:30] #daily #dev 日本語メモ\u{3000}#検索\n");
            } else if line_idx % 12 == 5 {
                body.push_str("See https://example.com#section and foo#bar for details.\n");
            } else {
                body.push_str(
                    "Regular markdown prose line with English words and 日本語テキスト without tags.\n",
                );
            }
        }
        for i in 0..file_count {
            std::fs::write(dir.join(format!("2026-01-{:03}.md", i)), &body).unwrap();
        }

        let resolved = ScrapStore::resolve_scrap_dir(&dir);
        let rounds = 5usize;
        let mut cold_total = Duration::ZERO;
        for _ in 0..rounds {
            if let Ok(mut guard) = search_cache().write() {
                guard.remove(&resolved);
            }
            let start = Instant::now();
            let entries = load_cached_entries(&dir);
            cold_total += start.elapsed();
            assert_eq!(entries.len(), file_count);
        }

        let sample_lines: Vec<&str> = body.lines().collect();
        let tag_start = Instant::now();
        let mut tag_count = 0usize;
        for _ in 0..400 {
            for &line in &sample_lines {
                tag_count += std::hint::black_box(extract_tags_from_line(line)).len();
            }
        }
        let tag_elapsed = tag_start.elapsed();

        println!(
            "BENCH cold_load_cached_entries ({file_count} files x {rounds} rounds): avg={:.2}ms total={:.2}ms",
            cold_total.as_secs_f64() * 1000.0 / (rounds as f64),
            cold_total.as_secs_f64() * 1000.0
        );
        println!(
            "BENCH extract_tags_from_line ({} lines, {} tags): {:.2}ms",
            sample_lines.len() * 400,
            tag_count,
            tag_elapsed.as_secs_f64() * 1000.0
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_search_short_query_and_tag_filter -- --ignored --nocapture"]
    fn bench_search_short_query_and_tag_filter() {
        let dir = temp_dir("bench_short_query");
        let file_count = 600usize;
        let mut dense_body = String::with_capacity(16384);
        dense_body.push_str("---\ntags: #Work, #Rust, #Notes\n---\n");
        for line_idx in 0..200 {
            dense_body.push_str(&format!(
                "Line {line_idx:03}: regular markdown note with alpha and beta terms for search.\n"
            ));
        }
        let mut sparse_body = String::with_capacity(8192);
        sparse_body.push_str("---\ntags: #Archive\n---\n");
        for line_idx in 0..120 {
            sparse_body.push_str(&format!(
                "Line {line_idx:03}: quiet journal entry without the target keyword.\n"
            ));
        }
        for i in 0..file_count {
            let body = if i % 4 == 0 {
                &dense_body
            } else {
                &sparse_body
            };
            std::fs::write(dir.join(format!("2026-01-{:03}.md", i)), body).unwrap();
        }

        // Warm cache.
        let entries = load_cached_entries(&dir);
        assert_eq!(entries.len(), file_count);

        let rounds = 40usize;
        let short_start = Instant::now();
        let mut last_short = Vec::new();
        for _ in 0..rounds {
            last_short = std::hint::black_box(search_scraps_parallel(
                &dir,
                "a",
                100,
                &ScrapFilter::default(),
            ));
        }
        let short_elapsed = short_start.elapsed();
        let short_json_bytes = serde_json::to_vec(&last_short).unwrap().len();
        let short_matches: usize = last_short.iter().map(|r| r.matches.len()).sum();

        let tag_filter = ScrapFilter {
            tags: vec!["#Work".into(), "#RUST".into()],
            from: String::new(),
            to: String::new(),
        };
        let tag_start = Instant::now();
        let mut last_tagged = Vec::new();
        for _ in 0..rounds {
            last_tagged =
                std::hint::black_box(search_scraps_parallel(&dir, "alpha", 100, &tag_filter));
        }
        let tag_elapsed = tag_start.elapsed();
        let tag_json_bytes = serde_json::to_vec(&last_tagged).unwrap().len();

        let paths_start = Instant::now();
        let mut path_count = 0usize;
        for _ in 0..rounds {
            path_count = std::hint::black_box(filtered_file_paths_for_roots(
                std::slice::from_ref(&dir),
                &tag_filter,
            ))
            .len();
        }
        let paths_elapsed = paths_start.elapsed();

        println!(
            "BENCH short_query 'a' ({file_count} files x {rounds} rounds): avg={:.2}ms files={} matches={} json_bytes={short_json_bytes}",
            short_elapsed.as_secs_f64() * 1000.0 / (rounds as f64),
            last_short.len(),
            short_matches
        );
        println!(
            "BENCH tag_query 'alpha' + #Work/#RUST ({file_count} files x {rounds} rounds): avg={:.2}ms files={} json_bytes={tag_json_bytes}",
            tag_elapsed.as_secs_f64() * 1000.0 / (rounds as f64),
            last_tagged.len()
        );
        println!(
            "BENCH filtered_file_paths_for_roots ({file_count} files x {rounds} rounds): avg={:.2}ms paths={path_count}",
            paths_elapsed.as_secs_f64() * 1000.0 / (rounds as f64)
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    static SEARCH_WORKER_POOL_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn reusable_search_worker_pool_reuses_threads_and_preserves_determinism() {
        let _pool_guard = SEARCH_WORKER_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("reusable_pool");
        let file_count = 160usize;
        for i in 0..file_count {
            let body = if i % 3 == 0 {
                format!("# Note {i:03}\nReusable pool target token alpha_{i:03}\n")
            } else {
                format!("# Note {i:03}\nOrdinary markdown body {i:03}\n")
            };
            std::fs::write(dir.join(format!("2026-03-{i:03}.md")), body).unwrap();
        }

        let entries = load_cached_entries(&dir);
        assert_eq!(entries.len(), file_count);

        // Warm the lazily initialized worker pool once, then verify subsequent parallel
        // searches reuse the exact same OS thread IDs (zero new thread spawns).
        let _ = search_files_parallel_bounded(&entries, 200, |f| {
            search_cached_file(
                f,
                "reusable pool target",
                &["reusable".into()],
                &[],
                5,
                false,
            )
        });

        let pool_ids_run1: Mutex<HashSet<std::thread::ThreadId>> = Mutex::new(HashSet::new());
        let res1 = search_files_parallel_bounded(&entries, 40, |f| {
            pool_ids_run1
                .lock()
                .unwrap()
                .insert(std::thread::current().id());
            search_cached_file(
                f,
                "reusable pool target",
                &["reusable".into()],
                &[],
                5,
                false,
            )
        });

        let pool_ids_run2: Mutex<HashSet<std::thread::ThreadId>> = Mutex::new(HashSet::new());
        let res2 = search_files_parallel_bounded(&entries, 40, |f| {
            pool_ids_run2
                .lock()
                .unwrap()
                .insert(std::thread::current().id());
            search_cached_file(
                f,
                "reusable pool target",
                &["reusable".into()],
                &[],
                5,
                false,
            )
        });

        let caller_id = std::thread::current().id();
        let ids1 = pool_ids_run1.into_inner().unwrap();
        let ids2 = pool_ids_run2.into_inner().unwrap();
        let max_expected_threads = search_worker_pool().worker_count + 1;
        assert!(
            ids1.len() <= max_expected_threads && ids2.len() <= max_expected_threads,
            "worker thread count must stay bounded ({} / {} <= {max_expected_threads})",
            ids1.len(),
            ids2.len()
        );
        // Any worker thread participating in run2 must be either the caller or a previously
        // created pool worker (bounded set across repeated runs).
        let mut union_ids: HashSet<std::thread::ThreadId> = ids1.union(&ids2).copied().collect();
        union_ids.insert(caller_id);
        assert!(
            union_ids.len() <= max_expected_threads,
            "repeated parallel queries must reuse persistent worker threads without spawning new OS threads (saw {} unique threads, max {max_expected_threads})",
            union_ids.len()
        );

        // Results must be identical and deterministically ordered across runs and vs sequential.
        let expected: Vec<String> = entries
            .iter()
            .filter_map(|f| {
                search_cached_file(
                    f,
                    "reusable pool target",
                    &["reusable".into()],
                    &[],
                    5,
                    false,
                )
            })
            .take(40)
            .map(|r| r.file_name)
            .collect();
        let got1: Vec<String> = res1.iter().map(|r| r.file_name.clone()).collect();
        let got2: Vec<String> = res2.iter().map(|r| r.file_name.clone()).collect();
        assert_eq!(got1, expected);
        assert_eq!(got2, expected);

        let _ = std::fs::remove_dir_all(dir);
    }

    fn make_synthetic_cached_file(dir: &Path, name: &str, payload_len: usize) -> Arc<CachedFile> {
        let path = dir.join(name);
        let path_key: Arc<str> = Arc::from(normalize_path_key(&path));
        let content = "A".repeat(payload_len);
        Arc::new(CachedFile {
            path,
            path_key,
            file_name: name.to_string(),
            stem: name.trim_end_matches(".md").to_string(),
            mtime_ns: 1,
            len: payload_len as u64,
            content,
            tags_lower: BTreeSet::new(),
            tag_counts: Vec::new(),
        })
    }

    #[test]
    fn search_cache_store_enforces_lru_byte_budget_and_oversized_cap() {
        let dir_a = PathBuf::from("/virtual/a");
        let dir_b = PathBuf::from("/virtual/b");
        let dir_c = PathBuf::from("/virtual/c");
        let dir_huge = PathBuf::from("/virtual/huge");

        let entries_a = Arc::new(vec![make_synthetic_cached_file(&dir_a, "a.md", 1024)]);
        let entries_b = Arc::new(vec![make_synthetic_cached_file(&dir_b, "b.md", 1024)]);
        let entries_c = Arc::new(vec![make_synthetic_cached_file(&dir_c, "c.md", 1024)]);
        let entries_huge = Arc::new(vec![make_synthetic_cached_file(&dir_huge, "huge.md", 8192)]);

        let single_size = DirCache::estimate_bytes(&dir_a, &[], &entries_a);
        // Budget fits 2 directories, not 3.
        let budget = single_size * 2 + 128;
        let mut store = SearchCacheStore::new(budget);

        store.insert(dir_a.clone(), Instant::now(), Vec::new(), entries_a);
        store.insert(dir_b.clone(), Instant::now(), Vec::new(), entries_b);
        assert_eq!(store.entries.len(), 2);
        assert!(store.total_bytes <= store.max_bytes);

        // Touch dir_a so dir_b becomes the least-recently-used snapshot.
        assert!(store.get_snapshot(&dir_a).is_some());

        // Inserting dir_c must evict dir_b while retaining dir_a and dir_c.
        store.insert(dir_c.clone(), Instant::now(), Vec::new(), entries_c);
        assert_eq!(store.entries.len(), 2);
        assert!(store.entries.contains_key(&dir_a));
        assert!(!store.entries.contains_key(&dir_b));
        assert!(store.entries.contains_key(&dir_c));
        assert!(store.total_bytes <= store.max_bytes);

        // Oversized single directory must not be retained and must not exceed max_bytes.
        store.insert(dir_huge.clone(), Instant::now(), Vec::new(), entries_huge);
        assert!(!store.entries.contains_key(&dir_huge));
        assert!(store.total_bytes <= store.max_bytes);

        // Shrinking the budget evicts oldest remaining entry (dir_a) to fit.
        store.set_max_bytes(single_size + 64);
        assert_eq!(store.entries.len(), 1);
        assert!(store.entries.contains_key(&dir_c));
        assert!(store.total_bytes <= store.max_bytes);

        // Clearing resets entries and total_bytes to 0.
        store.clear();
        assert!(store.entries.is_empty());
        assert_eq!(store.total_bytes, 0);
    }

    #[test]
    fn clear_search_cache_evicts_and_reloads_transparently() {
        let dir = temp_dir("clear_cache");
        std::fs::write(
            dir.join("2026-12-01.md"),
            "## [09:00] #mem\nBounded LRU search cache token\n",
        )
        .unwrap();

        let first = search_scraps_parallel(&dir, "Bounded LRU", 10, &ScrapFilter::default());
        assert_eq!(first.len(), 1);
        assert!(
            is_dir_cached_in_search_cache(&dir),
            "search must populate SEARCH_CACHE for dir"
        );
        assert!(
            search_cache_bytes() > 0,
            "search must populate SEARCH_CACHE byte accounting"
        );

        clear_search_cache();
        assert!(
            !is_dir_cached_in_search_cache(&dir),
            "clear_search_cache must evict cached dir snapshot"
        );

        let reloaded = search_scraps_parallel(&dir, "Bounded LRU", 10, &ScrapFilter::default());
        assert_eq!(reloaded, first);
        assert!(is_dir_cached_in_search_cache(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn evict_search_worker_pool_shuts_down_idle_workers_and_respawns_lazily() {
        let _pool_guard = SEARCH_WORKER_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("evict_worker_pool");
        for i in 0..32usize {
            std::fs::write(
                dir.join(format!("2026-04-{i:02}.md")),
                format!("# Note {i}\nWorker pool eviction needle_{i}\n"),
            )
            .unwrap();
        }

        let entries = load_cached_entries(&dir);
        let first = search_files_parallel_bounded(&entries, 32, |f| {
            search_cached_file(
                f,
                "worker pool eviction",
                &["eviction".into()],
                &[],
                5,
                false,
            )
        });
        assert_eq!(first.len(), 32);
        assert!(has_active_search_worker_pool());

        let old_pool = search_worker_pool();
        let active_counter = Arc::clone(&old_pool.active_workers);
        assert!(active_counter.load(Ordering::Acquire) > 0);
        drop(old_pool);

        evict_search_worker_pool();
        assert!(!has_active_search_worker_pool());

        let deadline = Instant::now() + std::time::Duration::from_secs(2);
        while active_counter.load(Ordering::Acquire) > 0 && Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(
            active_counter.load(Ordering::Acquire),
            0,
            "evicted search worker threads must exit promptly"
        );

        // Subsequent parallel search transparently respawns workers and returns identical results.
        let reloaded = search_files_parallel_bounded(&entries, 32, |f| {
            search_cached_file(
                f,
                "worker pool eviction",
                &["eviction".into()],
                &[],
                5,
                false,
            )
        });
        assert_eq!(reloaded, first);
        assert!(has_active_search_worker_pool());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn evict_search_worker_pool_lets_in_flight_jobs_finish_cleanly() {
        let pool = Arc::new(SearchWorkerPool::new());
        let active_counter = Arc::clone(&pool.active_workers);
        let started = Arc::new((Mutex::new(0usize), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let completed = Arc::new(AtomicUsize::new(0));

        let pool_worker = Arc::clone(&pool);
        let started_w = Arc::clone(&started);
        let release_w = Arc::clone(&release);
        let completed_w = Arc::clone(&completed);

        let caller = std::thread::spawn(move || {
            let work = || {
                {
                    let (lock, cvar) = &*started_w;
                    let mut n = lock.lock().unwrap();
                    *n += 1;
                    cvar.notify_all();
                }
                {
                    let (lock, cvar) = &*release_w;
                    let mut go = lock.lock().unwrap();
                    while !*go {
                        go = cvar.wait(go).unwrap();
                    }
                }
                completed_w.fetch_add(1, Ordering::AcqRel);
            };
            pool_worker.execute_scoped(2, &work);
        });

        // Wait until at least one job is actively running before triggering shutdown.
        {
            let (lock, cvar) = &*started;
            let mut n = lock.lock().unwrap();
            while *n == 0 {
                n = cvar.wait(n).unwrap();
            }
        }

        // Shutdown while in-flight, then release jobs and verify ScopeWaitGuard completes.
        pool.shutdown();
        {
            let (lock, cvar) = &*release;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        caller
            .join()
            .expect("in-flight parallel search must finish cleanly");
        assert_eq!(completed.load(Ordering::Acquire), 2);
        drop(pool);

        let deadline = Instant::now() + std::time::Duration::from_secs(2);
        while active_counter.load(Ordering::Acquire) > 0 && Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(
            active_counter.load(Ordering::Acquire),
            0,
            "workers must exit after draining in-flight jobs"
        );
    }

    #[test]
    fn upsert_search_cache_file_updates_existing_and_new_entries_while_keeping_cache_fresh() {
        let vault = temp_dir("upsert_existing");
        let sub = vault.join("notes");
        std::fs::create_dir_all(&sub).unwrap();
        let existing_path = sub.join("2026-12-10.md");
        std::fs::write(&existing_path, "## [09:00] #before\nold_body_token\n").unwrap();

        // Populate SEARCH_CACHE for vault.
        let initial = load_cached_entries(&vault);
        assert_eq!(initial.len(), 1);
        assert!(initial[0].tags_lower.contains("before"));

        // Atomically overwrite existing note and upsert into SEARCH_CACHE.
        let updated_content = "## [10:00] #after\nnew_body_token\n";
        crate::storage::atomic::write_atomic_bytes(&existing_path, updated_content.as_bytes())
            .unwrap();
        upsert_search_cache_file(&existing_path, Some(updated_content));

        // Cache snapshot must stay fresh (no directory walk) and contain updated content/tags/metadata.
        let resolved = ScrapStore::resolve_scrap_dir(&vault);
        let (last_scan, dir_mtimes, snap_after_update) = search_cache()
            .read()
            .unwrap()
            .get_snapshot(&resolved)
            .expect("cached root must remain present");
        assert!(
            is_dir_cache_fresh(last_scan, &dir_mtimes),
            "upsert_search_cache_file must keep is_dir_cache_fresh true for unchanged directories"
        );
        let loaded_after_update = load_cached_entries(&vault);
        assert!(
            Arc::ptr_eq(&snap_after_update, &loaded_after_update),
            "load_cached_entries must hit the fresh cache directly after upsert"
        );
        assert_eq!(loaded_after_update.len(), 1);
        assert_eq!(loaded_after_update[0].content, updated_content);
        assert!(loaded_after_update[0].tags_lower.contains("after"));
        assert!(!loaded_after_update[0].tags_lower.contains("before"));
        assert_eq!(loaded_after_update[0].len, updated_content.len() as u64);

        let hits = search_roots_parallel(
            std::slice::from_ref(&vault),
            "new_body_token",
            10,
            &ScrapFilter::default(),
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_name, "2026-12-10.md");

        // Creating a new note in an already-tracked subdirectory inserts it in sorted order without invalidating.
        let new_file_path = sub.join("2026-12-11.md");
        let new_file_content = "## [11:00] #brandnew\nfresh_note_token\n";
        crate::storage::atomic::write_atomic_bytes(&new_file_path, new_file_content.as_bytes())
            .unwrap();
        upsert_search_cache_file(&new_file_path, Some(new_file_content));

        let (last_scan2, dir_mtimes2, snap_after_insert) = search_cache()
            .read()
            .unwrap()
            .get_snapshot(&resolved)
            .expect("cached root must remain present after insert");
        assert!(is_dir_cache_fresh(last_scan2, &dir_mtimes2));
        let loaded_after_insert = load_cached_entries(&vault);
        assert!(Arc::ptr_eq(&snap_after_insert, &loaded_after_insert));
        assert_eq!(loaded_after_insert.len(), 2);
        assert_eq!(loaded_after_insert[0].file_name, "2026-12-11.md");
        assert_eq!(loaded_after_insert[1].file_name, "2026-12-10.md");

        // Creating a note inside an untracked subdirectory falls back to invalidating that root.
        let untracked_sub = vault.join("brand_new_subdir");
        std::fs::create_dir_all(&untracked_sub).unwrap();
        let untracked_file = untracked_sub.join("2026-12-12.md");
        let untracked_content = "## [12:00] #subdir\nuntracked_subdir_token\n";
        std::fs::write(&untracked_file, untracked_content).unwrap();
        upsert_search_cache_file(&untracked_file, Some(untracked_content));

        let (last_scan3, dir_mtimes3, _) = search_cache()
            .read()
            .unwrap()
            .get_snapshot(&resolved)
            .expect("cached root entry still exists until rescan");
        assert!(
            !is_dir_cache_fresh(last_scan3, &dir_mtimes3),
            "saving into an untracked subdirectory must invalidate the root so it is discovered"
        );
        let hits_subdir = search_roots_parallel(
            std::slice::from_ref(&vault),
            "untracked_subdir_token",
            10,
            &ScrapFilter::default(),
        );
        assert_eq!(hits_subdir.len(), 1);
        assert_eq!(hits_subdir[0].file_name, "2026-12-12.md");

        let _ = std::fs::remove_dir_all(vault);
    }

    #[test]
    fn load_cached_entries_reuses_search_worker_pool_without_spawning_threads() {
        let _pool_guard = SEARCH_WORKER_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("reload_pool_reuse");
        let mut to_load = Vec::new();
        for i in 0..48usize {
            let file_path = dir.join(format!("note-{i:03}.md"));
            let body = format!("## [09:00] #pool\nreload pool payload {i}\n");
            std::fs::write(&file_path, &body).unwrap();
            let meta = std::fs::metadata(&file_path).unwrap();
            let (mtime_ns, len) = meta_mtime_len(&meta);
            to_load.push((i, file_path, mtime_ns, len));
        }

        let ids_run1: Mutex<HashSet<std::thread::ThreadId>> = Mutex::new(HashSet::new());
        let loaded1 = load_cached_files_parallel(&to_load, |path, mtime_ns, len| {
            ids_run1.lock().unwrap().insert(std::thread::current().id());
            build_cached_file(path.to_path_buf(), mtime_ns, len)
        });
        let ids_run2: Mutex<HashSet<std::thread::ThreadId>> = Mutex::new(HashSet::new());
        let loaded2 = load_cached_files_parallel(&to_load, |path, mtime_ns, len| {
            ids_run2.lock().unwrap().insert(std::thread::current().id());
            build_cached_file(path.to_path_buf(), mtime_ns, len)
        });

        assert_eq!(loaded1.len(), to_load.len());
        assert_eq!(loaded2.len(), to_load.len());

        let caller_id = std::thread::current().id();
        let ids1 = ids_run1.into_inner().unwrap();
        let ids2 = ids_run2.into_inner().unwrap();
        let max_expected_threads = search_worker_pool().worker_count + 1;
        let mut union_ids: HashSet<std::thread::ThreadId> = ids1.union(&ids2).copied().collect();
        union_ids.insert(caller_id);
        assert!(
            union_ids.len() <= max_expected_threads,
            "repeated multi-file reloads must reuse SEARCH_WORKER_POOL threads without spawning new OS threads (saw {} unique threads, max {max_expected_threads})",
            union_ids.len()
        );

        // End-to-end load_cached_entries reload produces all 48 files in descending filename order.
        invalidate_search_cache(&dir);
        let reloaded = load_cached_entries(&dir);
        assert_eq!(reloaded.len(), 48);
        assert_eq!(reloaded[0].file_name, "note-047.md");
        assert_eq!(reloaded[47].file_name, "note-000.md");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ascii_case_matcher_matches_lowercase_reference_across_ascii_cjk_and_edge_cases() {
        let long_needle = format!("{}EndMarker", "aB".repeat(150)); // > 255 bytes
        let long_haystack = format!("prefix {} suffix", long_needle.to_ascii_uppercase());

        // Verify exact fast path is selected when no ASCII alphabetic bytes are present.
        assert!(matches!(
            AsciiCaseMatcher::new(""),
            AsciiCaseMatcher::Exact("")
        ));
        assert!(matches!(
            AsciiCaseMatcher::new("日本語テスト"),
            AsciiCaseMatcher::Exact("日本語テスト")
        ));
        assert!(matches!(
            AsciiCaseMatcher::new("2026-12-20 09:30"),
            AsciiCaseMatcher::Exact("2026-12-20 09:30")
        ));
        assert!(matches!(
            AsciiCaseMatcher::new("a"),
            AsciiCaseMatcher::SingleAscii(b'a')
        ));
        assert!(matches!(
            AsciiCaseMatcher::new("rust"),
            AsciiCaseMatcher::HorspoolAscii { .. }
        ));

        let haystacks = [
            "",
            "a",
            "A",
            "First Alpha Line #dev",
            "日本語Rust検索エンジンとASCII混在テキスト",
            "xxAbAabA",
            "2026-12-20 09:30 #タグ",
            long_haystack.as_str(),
        ];
        let needles = [
            "",
            "a",
            "z",
            "alpha",
            "ALPHA",
            "aba",
            "#dev",
            "日本語rust",
            "rust検索",
            "日本語テスト",
            "2026-12-20",
            "ascii混在",
            "nonexistent_longer_than_short_haystacks_0123456789",
            long_needle.as_str(),
        ];

        for &haystack in &haystacks {
            let haystack_lower = haystack.to_ascii_lowercase();
            for &needle in &needles {
                let needle_lower = needle.to_ascii_lowercase();
                let matcher = AsciiCaseMatcher::new(&needle_lower);
                assert_eq!(
                    matcher.find(haystack),
                    haystack_lower.find(&needle_lower),
                    "find mismatch for needle={needle:?} in haystack={haystack:?}"
                );
                assert_eq!(
                    matcher.contains(haystack),
                    haystack_lower.contains(&needle_lower),
                    "contains mismatch for needle={needle:?} in haystack={haystack:?}"
                );
            }
        }
    }

    #[test]
    fn medium_workspace_3_42_mib_fits_in_default_search_cache_budget() {
        let dir = temp_dir("medium_3_42_mib");
        // Build ~3.42 MiB of markdown across 400 files (~8,965 bytes each).
        let file_count = 400usize;
        let mut filler = String::with_capacity(9000);
        filler.push_str("## [09:00] #daily #rust\n");
        for line_idx in 0..103 {
            filler.push_str(&format!(
                "Line {line_idx:03}: Medium workspace markdown note with English prose and 日本語テキスト.\n"
            ));
        }
        let mut raw_bytes = 0usize;
        for i in 0..file_count {
            let mut body = filler.clone();
            if i == 17 {
                body.push_str("MixedCase TargetPhrase and 日本語クエリ hit here\n");
            }
            raw_bytes += body.len();
            std::fs::write(dir.join(format!("2026-05-{i:03}.md")), body).unwrap();
        }
        assert!(
            (3_500_000..=3_700_000).contains(&raw_bytes),
            "expected ~3.42 MiB fixture, got {raw_bytes} bytes"
        );

        let hits = search_scraps_parallel(&dir, "targetphrase", 10, &ScrapFilter::default());
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_name, "2026-05-017.md");
        assert_eq!(hits[0].matches.len(), 1);
        assert_eq!(hits[0].matches[0].line, 105);
        assert_eq!(hits[0].matches[0].col, 11);

        // CJK query returns exact UTF-8 byte-offset column.
        let cjk_hits = search_scraps_parallel(&dir, "日本語クエリ", 10, &ScrapFilter::default());
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].matches[0].line, 105);
        assert_eq!(
            cjk_hits[0].matches[0].col,
            "MixedCase TargetPhrase and ".len() + 1
        );

        // Workspace must remain cached within the 5 MiB DEFAULT_SEARCH_CACHE_MAX_BYTES cap.
        let resolved = ScrapStore::resolve_scrap_dir(&dir);
        let dir_approx_bytes = search_cache()
            .read()
            .unwrap()
            .entries
            .get(&resolved)
            .map(|dc| dc.approx_bytes);
        let dir_approx_bytes = dir_approx_bytes
            .expect("3.42 MiB workspace must stay cached in SEARCH_CACHE under 5 MiB budget");
        assert!(is_dir_cached_in_search_cache(&dir));
        assert!(
            dir_approx_bytes <= DEFAULT_SEARCH_CACHE_MAX_BYTES,
            "cached 3.42 MiB workspace ({dir_approx_bytes} B) must fit within {DEFAULT_SEARCH_CACHE_MAX_BYTES} B"
        );
        // Without content_lower, footprint is ~1x raw content + metadata (well under 1.25x raw),
        // roughly 45-50% smaller than the ~2x raw baseline.
        assert!(
            dir_approx_bytes < raw_bytes + (raw_bytes / 4),
            "expected ~45-50% reduction vs duplicated content_lower (raw={raw_bytes}, cached={dir_approx_bytes})"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn upsert_search_cache_file_maintains_path_index_and_exact_byte_delta() {
        let vault = temp_dir("upsert_index_delta");
        let p1 = vault.join("2026-12-01.md");
        let p2 = vault.join("2026-12-02.md");
        std::fs::write(&p1, "## [09:00] #a\nfirst note\n").unwrap();
        std::fs::write(&p2, "## [10:00] #b\nsecond note\n").unwrap();

        let _ = load_cached_entries(&vault);
        let resolved = ScrapStore::resolve_scrap_dir(&vault);

        let assert_invariants = |label: &str| {
            let store = search_cache().read().unwrap();
            let dc = store
                .entries
                .get(&resolved)
                .unwrap_or_else(|| panic!("{label}: cached root missing"));
            let expected_bytes = DirCache::estimate_bytes(&resolved, &dc.dir_mtimes, &dc.entries);
            assert_eq!(
                dc.approx_bytes, expected_bytes,
                "{label}: incremental approx_bytes must exactly match DirCache::estimate_bytes"
            );
            assert_eq!(
                dc.path_index.len(),
                dc.entries.len(),
                "{label}: path_index length must match entries length"
            );
            for (idx, entry) in dc.entries.iter().enumerate() {
                assert_eq!(
                    dc.path_index.get(entry.path_key.as_ref()).copied(),
                    Some(idx),
                    "{label}: path_index must map {} to {idx}",
                    entry.path_key
                );
            }
            let sum_all: usize = store.entries.values().map(|d| d.approx_bytes).sum();
            assert_eq!(
                store.total_bytes, sum_all,
                "{label}: store.total_bytes must equal sum of cached dir approx_bytes"
            );
        };

        assert_invariants("initial");

        // Grow an existing file.
        let grown = format!("## [09:00] #a #expanded\n{}\n", "Rust ".repeat(400));
        crate::storage::atomic::write_atomic_bytes(&p1, grown.as_bytes()).unwrap();
        upsert_search_cache_file(&p1, Some(&grown));
        assert_invariants("after grow");

        // Shrink that same file.
        let shrunk = "## [09:00] #tiny\nok\n";
        crate::storage::atomic::write_atomic_bytes(&p1, shrunk.as_bytes()).unwrap();
        upsert_search_cache_file(&p1, Some(shrunk));
        assert_invariants("after shrink");

        // Insert a new file (forces sort + path_index rebuild) and then update it in place.
        let p3 = vault.join("2026-12-03.md");
        let p3_v1 = "## [11:00] #c\nthird note v1\n";
        crate::storage::atomic::write_atomic_bytes(&p3, p3_v1.as_bytes()).unwrap();
        upsert_search_cache_file(&p3, Some(p3_v1));
        assert_invariants("after insert");

        let p3_v2 = "## [11:30] #c #updated\nthird note v2 updated\n";
        crate::storage::atomic::write_atomic_bytes(&p3, p3_v2.as_bytes()).unwrap();
        upsert_search_cache_file(&p3, Some(p3_v2));
        assert_invariants("after update inserted");

        let _ = std::fs::remove_dir_all(vault);
    }
}
