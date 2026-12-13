//! Parallel daily-scrap full-text search and tag/date filter extraction (#07).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::storage::{NoteFileStore, ScrapStore};

/// Short TTL for reusing cached directory snapshots when tracked directory timestamps match.
const CACHE_TTL: Duration = Duration::from_secs(3);

#[derive(Debug, Clone)]
struct CachedFile {
    path: PathBuf,
    file_name: String,
    stem: String,
    mtime_ns: u128,
    len: u64,
    content: String,
    content_lower: String,
    tags_lower: BTreeSet<String>,
    tag_counts: Vec<(String, usize)>,
}

#[derive(Debug, Clone)]
struct DirCache {
    last_scan: Instant,
    dir_mtimes: Vec<(PathBuf, u128)>,
    entries: Arc<Vec<Arc<CachedFile>>>,
}

static SEARCH_CACHE: OnceLock<RwLock<HashMap<PathBuf, DirCache>>> = OnceLock::new();

fn search_cache() -> &'static RwLock<HashMap<PathBuf, DirCache>> {
    SEARCH_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn normalize_path_key_str(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    #[cfg(windows)]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

pub fn normalize_path_key(path: &Path) -> String {
    normalize_path_key_str(&path.to_string_lossy())
}

fn is_path_under_root(path_key: &str, root_key: &str) -> bool {
    if root_key.is_empty() || path_key.is_empty() {
        return false;
    }
    if path_key == root_key {
        return true;
    }
    path_key
        .strip_prefix(root_key)
        .map(|rest| rest.starts_with('/'))
        .unwrap_or(false)
}

/// Invalidates the cached directory scan TTL for `scrap_dir` so the next search picks up writes immediately.
pub fn invalidate_search_cache(scrap_dir: &Path) {
    let resolved = ScrapStore::resolve_scrap_dir(scrap_dir);
    if let Ok(mut map) = search_cache().write() {
        if let Some(dc) = map.get_mut(&resolved) {
            dc.dir_mtimes.clear();
        }
    }
}

/// Invalidates every cached directory snapshot whose root equals or contains `path`.
/// Used when saving a file inside an opened workspace folder so subsequent searches see edits immediately.
pub fn invalidate_search_cache_for_path(path: &Path) {
    let resolved = ScrapStore::resolve_scrap_dir(path);
    let path_key = normalize_path_key(&resolved);
    if path_key.is_empty() {
        return;
    }
    if let Ok(mut map) = search_cache().write() {
        for (root, dc) in map.iter_mut() {
            let root_key = normalize_path_key(root);
            if is_path_under_root(&path_key, &root_key) {
                dc.dir_mtimes.clear();
            }
        }
    }
}

fn dir_mtime_ns(dir: &Path) -> u128 {
    std::fs::metadata(dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn all_dir_mtimes_unchanged(dir_mtimes: &[(PathBuf, u128)]) -> bool {
    !dir_mtimes.is_empty()
        && dir_mtimes
            .iter()
            .all(|(p, prev)| *prev != 0 && dir_mtime_ns(p) == *prev)
}

fn meta_mtime_len(meta: &std::fs::Metadata) -> (u128, u64) {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (mtime_ns, meta.len())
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

fn collect_md_meta_recursive(
    dir: &Path,
    out: &mut Vec<(PathBuf, u128, u64)>,
    dir_mtimes: &mut Vec<(PathBuf, u128)>,
) {
    dir_mtimes.push((dir.to_path_buf(), dir_mtime_ns(dir)));
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let p = entry.path();
        if ft.is_dir() {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !name.starts_with('.')
                && !matches!(name, "node_modules" | "target" | "dist" | "build")
            {
                collect_md_meta_recursive(&p, out, dir_mtimes);
            }
        } else if ft.is_file()
            && p.extension()
                .and_then(|e| e.to_str())
                .map(|e| {
                    e.eq_ignore_ascii_case("md")
                        || e.eq_ignore_ascii_case("markdown")
                        || e.eq_ignore_ascii_case("txt")
                })
                .unwrap_or(false)
        {
            let (mtime_ns, len) = entry
                .metadata()
                .map(|m| meta_mtime_len(&m))
                .unwrap_or((0, 0));
            out.push((p, mtime_ns, len));
        }
    }
}

fn build_cached_file(path: PathBuf, mtime_ns: u128, len: u64) -> Option<Arc<CachedFile>> {
    let content = NoteFileStore::read_note_content(&path).ok()?;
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
    let content_lower = content.to_ascii_lowercase();
    let mut tags_lower = BTreeSet::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for line in content.lines() {
        for tag in extract_tags_from_line(line) {
            tags_lower.insert(tag.to_ascii_lowercase());
            *counts.entry(tag).or_insert(0) += 1;
        }
    }
    let tag_counts = counts.into_iter().collect();
    Some(Arc::new(CachedFile {
        path,
        file_name,
        stem,
        mtime_ns,
        len,
        content,
        content_lower,
        tags_lower,
        tag_counts,
    }))
}

fn load_cached_entries(scrap_dir: &Path) -> Arc<Vec<Arc<CachedFile>>> {
    let resolved = ScrapStore::resolve_scrap_dir(scrap_dir);

    // Snapshot cache metadata under a brief read lock and drop the guard before touching the filesystem.
    let cached_snapshot = {
        if let Ok(guard) = search_cache().read() {
            guard
                .get(&resolved)
                .map(|dc| (dc.last_scan, dc.dir_mtimes.clone(), Arc::clone(&dc.entries)))
        } else {
            None
        }
    };

    // Fast path: reuse cached directory snapshot within TTL as long as the root and every tracked
    // subdirectory mtime has not changed.
    if let Some((last_scan, ref dir_mtimes, ref cached_entries)) = cached_snapshot {
        if last_scan.elapsed() < CACHE_TTL && all_dir_mtimes_unchanged(dir_mtimes) {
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
    collect_md_meta_recursive(&resolved, &mut raw_files, &mut dir_mtimes);
    // Newest files first (YYYY-MM-DD.md descending).
    raw_files.sort_by(|a, b| b.0.file_name().cmp(&a.0.file_name()));

    let mut to_load: Vec<(usize, PathBuf, u128, u64)> = Vec::new();
    let mut slots: Vec<Option<Arc<CachedFile>>> = vec![None; raw_files.len()];

    for (idx, (path, mtime_ns, len)) in raw_files.into_iter().enumerate() {
        if let Some(prev) = prev_by_path.get(&path) {
            if mtime_ns != 0 && prev.mtime_ns == mtime_ns && prev.len == len {
                slots[idx] = Some(Arc::clone(prev));
                continue;
            }
        }
        to_load.push((idx, path, mtime_ns, len));
    }

    if !to_load.is_empty() {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4)
            .min(to_load.len());
        let next_idx = AtomicUsize::new(0);
        let mut loaded_parts: Vec<(usize, Arc<CachedFile>)> = Vec::new();
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                handles.push(s.spawn(|| {
                    let mut local = Vec::new();
                    loop {
                        let i = next_idx.fetch_add(1, Ordering::Relaxed);
                        if i >= to_load.len() {
                            break;
                        }
                        let (slot_idx, ref p, mtime_ns, len) = to_load[i];
                        if let Some(cf) = build_cached_file(p.clone(), mtime_ns, len) {
                            local.push((slot_idx, cf));
                        }
                    }
                    local
                }));
            }
            for h in handles {
                if let Ok(part) = h.join() {
                    loaded_parts.extend(part);
                }
            }
        });
        for (slot_idx, cf) in loaded_parts {
            slots[slot_idx] = Some(cf);
        }
    }

    let entries = Arc::new(slots.into_iter().flatten().collect::<Vec<_>>());
    if let Ok(mut guard) = search_cache().write() {
        guard.insert(
            resolved,
            DirCache {
                last_scan: Instant::now(),
                dir_mtimes,
                entries: Arc::clone(&entries),
            },
        );
    }
    entries
}

fn filter_entries(entries: &[Arc<CachedFile>], filter: &ScrapFilter) -> Vec<Arc<CachedFile>> {
    let from = filter.from.trim();
    let to = filter.to.trim();
    entries
        .iter()
        .filter(|e| {
            if from.is_empty() && to.is_empty() {
                return true;
            }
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
        .collect()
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
                .is_some_and(char::is_whitespace);
        let after_hash = hash_idx + 1;
        if prev_ok {
            let rest = &line[after_hash..];
            // Skip markdown headings (`# `, `## `).
            if let Some(first_ch) = rest.chars().next() {
                if first_ch != '#' && !first_ch.is_whitespace() {
                    let rel_end = rest
                        .char_indices()
                        .find(|&(_, ch)| {
                            ch.is_whitespace()
                                || matches!(ch, ',' | '.' | ';' | ':' | ')' | ']' | '"' | '\'')
                        })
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

fn file_matches_tags_cached(file: &CachedFile, required_tags: &[String]) -> bool {
    if required_tags.is_empty() {
        return true;
    }
    required_tags.iter().all(|req| {
        file.tags_lower
            .contains(&req.trim_start_matches('#').to_ascii_lowercase())
    })
}

fn search_cached_file(
    file: &CachedFile,
    query_lower: &str,
    terms: &[String],
    required_tags: &[String],
) -> Option<SearchResult> {
    if !file_matches_tags_cached(file, required_tags) {
        return None;
    }

    let mut matches = Vec::new();

    if !query_lower.is_empty() {
        let has_phrase = file.content_lower.contains(query_lower);
        if !has_phrase
            && (terms.len() <= 1
                || !terms
                    .iter()
                    .any(|t| file.content_lower.contains(t.as_str())))
        {
            return None;
        }

        if has_phrase {
            let mut prev_line: Option<&str> = None;
            let mut lines_iter = file.content.lines().peekable();
            let mut lower_iter = file.content_lower.lines();
            let mut idx = 0usize;
            while let (Some(line), Some(lower)) = (lines_iter.next(), lower_iter.next()) {
                if let Some(pos) = lower.find(query_lower) {
                    let mut context = Vec::new();
                    if let Some(prev) = prev_line {
                        context.push(prev.to_string());
                    }
                    if let Some(&next) = lines_iter.peek() {
                        context.push(next.to_string());
                    }
                    matches.push(SearchMatch {
                        line: idx + 1,
                        col: pos + 1,
                        text: line.to_string(),
                        context,
                        score: None,
                    });
                }
                prev_line = Some(line);
                idx += 1;
            }
        }
    } else if !required_tags.is_empty() {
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
    if matches.is_empty() && terms.len() > 1 {
        for (idx, (line, lower)) in file
            .content
            .lines()
            .zip(file.content_lower.lines())
            .enumerate()
        {
            let hits = terms.iter().filter(|t| lower.contains(t.as_str())).count();
            if hits > 0 {
                let score = (hits as f64) / (terms.len() as f64);
                matches.push(SearchMatch {
                    line: idx + 1,
                    col: 1,
                    text: line.to_string(),
                    context: Vec::new(),
                    score: Some(score),
                });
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
    let mut results = Vec::with_capacity(cap.min(files.len()));
    let mut batch_start = 0usize;
    let mut batch_size = (cap.saturating_mul(2)).clamp(32, 64);

    while batch_start < files.len() && results.len() < cap {
        let batch_end = (batch_start + batch_size).min(files.len());
        let batch = &files[batch_start..batch_end];
        let batch_workers = workers.min(batch.len());
        let chunk_size = batch.len().div_ceil(batch_workers);

        let search_one_ref = &search_one;
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(batch_workers);
            for chunk in batch.chunks(chunk_size) {
                handles.push(s.spawn(move || {
                    let mut local = Vec::new();
                    for f in chunk {
                        if let Some(res) = search_one_ref(f) {
                            local.push(res);
                        }
                    }
                    local
                }));
            }
            for h in handles {
                if let Ok(part) = h.join() {
                    for res in part {
                        results.push(res);
                        if results.len() >= cap {
                            break;
                        }
                    }
                }
                if results.len() >= cap {
                    break;
                }
            }
        });

        batch_start = batch_end;
        batch_size = (batch_size * 4).min(512);
    }

    results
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
            let file_key = normalize_path_key(&entry.path);
            if seen_files.insert(file_key) {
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
    let terms: Vec<String> = query_lower.split_whitespace().map(str::to_string).collect();

    // Small/medium corpora search faster inline without thread-spawn overhead.
    if files.len() < 128 {
        let mut results = Vec::new();
        for f in &files {
            if let Some(res) = search_cached_file(f, &query_lower, &terms, &filter.tags) {
                results.push(res);
                if results.len() >= cap {
                    break;
                }
            }
        }
        return results;
    }

    search_files_parallel_bounded(&files, cap, |f| {
        search_cached_file(f, &query_lower, &terms, &filter.tags)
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
    let entries: Vec<Arc<CachedFile>> = if roots.len() == 1 {
        load_cached_entries(&roots[0]).as_ref().clone()
    } else {
        load_cached_entries_for_roots(roots)
    };
    filter_entries(&entries, filter)
        .into_iter()
        .filter(|file| file_matches_tags_cached(file, &filter.tags))
        .map(|file| normalize_path_key(&file.path))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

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
            if let Some(res) = search_cached_file(f, &query_lower, &terms, &[]) {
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
            search_cached_file(f, &query_lower, &terms, &[])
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
        let alpha_res = search_cached_file(&file, "alpha", &["alpha".into()], &[]).unwrap();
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

        // Single-line file has no context lines.
        let single_path = dir.join("2026-12-02.md");
        std::fs::write(&single_path, "Solo Target").unwrap();
        let single_meta = std::fs::metadata(&single_path).unwrap();
        let (sm, sl) = meta_mtime_len(&single_meta);
        let single_file = build_cached_file(single_path, sm, sl).expect("single");
        let single_res =
            search_cached_file(&single_file, "target", &["target".into()], &[]).unwrap();
        assert_eq!(single_res.matches.len(), 1);
        assert_eq!(single_res.matches[0].line, 1);
        assert_eq!(single_res.matches[0].col, 6);
        assert!(single_res.matches[0].context.is_empty());

        // Filter-only preview returns first non-empty line.
        let preview = search_cached_file(&file, "", &[], &["dev".into()]).unwrap();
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
        )
        .unwrap();
        assert_eq!(fallback.matches.len(), 2);
        assert_eq!(fallback.matches[0].line, 3);
        assert_eq!(fallback.matches[0].col, 1);
        assert!((fallback.matches[0].score.unwrap() - (1.0 / 3.0)).abs() < 1e-9);
        assert_eq!(fallback.matches[1].line, 5);
        assert!((fallback.matches[1].score.unwrap() - (2.0 / 3.0)).abs() < 1e-9);

        // Non-matching query returns None.
        assert!(search_cached_file(&file, "nonexistent", &["nonexistent".into()], &[]).is_none());
        assert!(search_cached_file(
            &file,
            "absent one two",
            &["absent".into(), "one".into(), "two".into()],
            &[]
        )
        .is_none());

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
        let sjis = NoteFileStore::encode_str("## [10:00] #sjis\nシフトジス検索\n", "Shift_JIS");
        std::fs::write(dir.join("2026-12-03.md"), sjis).unwrap();

        // EUC-JP
        let eucjp = NoteFileStore::encode_str("## [11:00] #eucjp\nイーユーシー検索\n", "EUC-JP");
        std::fs::write(dir.join("2026-12-04.md"), eucjp).unwrap();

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
}
