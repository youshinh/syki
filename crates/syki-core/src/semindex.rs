//! Memory-mapped binary semantic vector index (`MDSV`) + AVX2 SIMD cosine similarity (#07).

use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use memmap2::Mmap;
use serde::{Deserialize, Serialize};

use crate::fs_walk::{
    is_dir_cache_fresh, is_path_under_root, normalize_path_key, normalize_path_key_str,
    resolved_path_key, walk_files_recursive, MetadataErrorPolicy, WalkOptions,
};
use crate::search::{SearchMatch, SearchResult};
#[cfg(test)]
use crate::storage::atomic::write_atomic_bytes;
use crate::storage::atomic::write_atomic_bytes_in_existing_dir;
use crate::storage::{NoteFileStore, ScrapStore};

const MAGIC_MDSV: &[u8; 4] = b"MDSV";
const HEADER_LEN: usize = 16; // 16-byte MDSV header
const CURRENT_POINTER_FILE: &str = "current.json";
const GENERATION_DIR_PREFIX: &str = "gen-";
const LEGACY_FLAT_FILES: [&str; 3] = ["vectors.bin", "chunks.jsonl", "manifest.json"];
const POINTER_READ_RETRY_BACKOFF_MS: [u64; 3] = [1, 2, 5];
const OPEN_RETRY_ATTEMPTS: usize = 3;
const SEMINDEX_WALK_OPTIONS: WalkOptions<'static> = WalkOptions {
    allowed_extensions: &["md"],
    on_metadata_error: MetadataErrorPolicy::SkipEntry,
};
pub const SEMANTIC_CANCELLED_ERR: &str = "cancelled";
const PROGRESS_BATCH_FILES: usize = 8;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(100);
const STREAM_WRITE_BUF_CAPACITY: usize = 64 * 1024;

#[inline]
fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(AtomicOrdering::SeqCst))
}

static GENERATION_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static INDEX_WRITER_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

fn index_writer_lock(index_dir: &Path) -> Arc<Mutex<()>> {
    let key = normalize_path_key(index_dir);
    let locks = INDEX_WRITER_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn next_generation_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let seq = GENERATION_SEQUENCE.fetch_add(1, AtomicOrdering::Relaxed);
    format!("{GENERATION_DIR_PREFIX}{nanos:032x}-{pid}-{seq}")
}

fn is_valid_generation_id(id: &str) -> bool {
    id.starts_with(GENERATION_DIR_PREFIX)
        && id.len() > GENERATION_DIR_PREFIX.len()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct CurrentPointer {
    version: u32,
    generation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveIndexLocation {
    Generation { id: String, dir: PathBuf },
    Empty,
    LegacyFlat(PathBuf),
}

/// Active on-disk semantic index snapshot location resolved from `current.json`
/// (or legacy flat files in `index_dir` when `current.json` is absent).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveIndexInfo {
    pub generation: Option<String>,
    pub dir: PathBuf,
    pub vectors_path: PathBuf,
    pub chunks_path: PathBuf,
    pub manifest_path: PathBuf,
}

fn read_pointer_bytes(path: &Path) -> Result<Option<Vec<u8>>, std::io::Error> {
    let mut attempt = 0usize;
    loop {
        match std::fs::read(path) {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err)
                if err.kind() == std::io::ErrorKind::PermissionDenied
                    && attempt < POINTER_READ_RETRY_BACKOFF_MS.len() =>
            {
                std::thread::sleep(Duration::from_millis(
                    POINTER_READ_RETRY_BACKOFF_MS[attempt],
                ));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

fn resolve_active_index_location(index_dir: &Path) -> Result<ActiveIndexLocation, String> {
    let pointer_path = index_dir.join(CURRENT_POINTER_FILE);
    let Some(raw) = read_pointer_bytes(&pointer_path)
        .map_err(|e| format!("read {CURRENT_POINTER_FILE}: {e}"))?
    else {
        return Ok(ActiveIndexLocation::LegacyFlat(index_dir.to_path_buf()));
    };
    let pointer: CurrentPointer =
        serde_json::from_slice(&raw).map_err(|e| format!("parse {CURRENT_POINTER_FILE}: {e}"))?;
    if pointer.version != 1 {
        return Err(format!(
            "unsupported {CURRENT_POINTER_FILE} version={}",
            pointer.version
        ));
    }
    match pointer.generation {
        None => Ok(ActiveIndexLocation::Empty),
        Some(id) => {
            if !is_valid_generation_id(&id) {
                return Err(format!("invalid generation id in {CURRENT_POINTER_FILE}"));
            }
            let dir = index_dir.join(&id);
            Ok(ActiveIndexLocation::Generation { id, dir })
        }
    }
}

/// Resolves the active semantic index snapshot for `index_dir`.
///
/// Returns `None` when `current.json` explicitly marks the root empty or is unreadable/corrupt.
/// Falls back to legacy flat files directly in `index_dir` when `current.json` is absent.
pub fn resolve_active_index_info(index_dir: &Path) -> Option<ActiveIndexInfo> {
    match resolve_active_index_location(index_dir).ok()? {
        ActiveIndexLocation::Generation { id, dir } => Some(ActiveIndexInfo {
            generation: Some(id),
            vectors_path: dir.join("vectors.bin"),
            chunks_path: dir.join("chunks.jsonl"),
            manifest_path: dir.join("manifest.json"),
            dir,
        }),
        ActiveIndexLocation::LegacyFlat(dir) => Some(ActiveIndexInfo {
            generation: None,
            vectors_path: dir.join("vectors.bin"),
            chunks_path: dir.join("chunks.jsonl"),
            manifest_path: dir.join("manifest.json"),
            dir,
        }),
        ActiveIndexLocation::Empty => None,
    }
}

fn publish_current_pointer(index_dir: &Path, generation: Option<&str>) -> Result<(), String> {
    let pointer = CurrentPointer {
        version: 1,
        generation: generation.map(str::to_string),
    };
    let bytes = serde_json::to_vec(&pointer).map_err(|e| e.to_string())?;
    write_atomic_bytes_in_existing_dir(&index_dir.join(CURRENT_POINTER_FILE), &bytes, false)
        .map_err(|e| e.to_string())
}

fn remove_legacy_flat_files_best_effort(index_dir: &Path) {
    for name in LEGACY_FLAT_FILES {
        let _ = std::fs::remove_file(index_dir.join(name));
    }
}

fn prune_generations_keeping(index_dir: &Path, keep_generation: Option<&str>) {
    let Ok(entries) = std::fs::read_dir(index_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !name.starts_with(GENERATION_DIR_PREFIX) {
            continue;
        }
        if keep_generation == Some(name) {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            // Ignore Windows sharing/access errors when an active reader still maps this generation.
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// Prunes unreferenced `gen-*` subdirectories in `index_dir` (and leftover legacy flat files
/// once `current.json` is active), silently ignoring deletion errors for mapped directories.
pub fn prune_unreferenced_generations(index_dir: &Path) {
    if !index_dir.is_dir() {
        return;
    }
    match resolve_active_index_location(index_dir) {
        Ok(ActiveIndexLocation::Generation { id, .. }) => {
            prune_generations_keeping(index_dir, Some(id.as_str()));
            remove_legacy_flat_files_best_effort(index_dir);
        }
        Ok(ActiveIndexLocation::Empty) => {
            prune_generations_keeping(index_dir, None);
            remove_legacy_flat_files_best_effort(index_dir);
        }
        Ok(ActiveIndexLocation::LegacyFlat(_)) => {
            // Remove orphaned gen-* dirs from interrupted writes without touching legacy flat files.
            prune_generations_keeping(index_dir, None);
        }
        Err(_) => {
            // Corrupt current.json: fail-safe and skip pruning until the next rebuild replaces it.
        }
    }
}

/// Sweeps unreferenced `gen-*` subdirectories across the default semantic index and all
/// per-workspace root index directories under `data_dir/semindex`.
pub fn prune_all_semantic_index_generations(data_dir: &Path) {
    let default_index_dir = data_dir.join("semindex");
    if !default_index_dir.is_dir() {
        return;
    }
    prune_unreferenced_generations(&default_index_dir);
    let roots_dir = default_index_dir.join("roots");
    if let Ok(entries) = std::fs::read_dir(&roots_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                prune_unreferenced_generations(&path);
            }
        }
    }
}

#[derive(Debug, Clone)]
struct SemanticFreshnessEntry {
    last_scan: Instant,
    dir_mtimes: Vec<(PathBuf, u128)>,
    #[cfg(any(test, feature = "test-helpers"))]
    scan_count: usize,
}

static SEMANTIC_FRESHNESS_CACHE: OnceLock<
    RwLock<HashMap<(String, String), SemanticFreshnessEntry>>,
> = OnceLock::new();

fn semantic_freshness_cache() -> &'static RwLock<HashMap<(String, String), SemanticFreshnessEntry>>
{
    SEMANTIC_FRESHNESS_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[cfg(any(test, feature = "test-helpers"))]
fn freshness_cache_key(root_dir: &Path, index_dir: &Path) -> (String, String) {
    let resolved_root = ScrapStore::resolve_scrap_dir(root_dir);
    (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    )
}

fn record_semantic_freshness_scan(cache_key: (String, String), dir_mtimes: Vec<(PathBuf, u128)>) {
    if let Ok(mut map) = semantic_freshness_cache().write() {
        #[cfg(any(test, feature = "test-helpers"))]
        let prev_count = map.get(&cache_key).map(|e| e.scan_count).unwrap_or(0);
        map.insert(
            cache_key,
            SemanticFreshnessEntry {
                last_scan: Instant::now(),
                dir_mtimes,
                #[cfg(any(test, feature = "test-helpers"))]
                scan_count: prev_count + 1,
            },
        );
    }
}

/// Invalidates the cached semantic freshness state for `root_dir` so the next query rescans immediately.
pub fn invalidate_semantic_freshness_cache(root_dir: &Path) {
    let Some(root_key) = resolved_path_key(root_dir) else {
        return;
    };
    if let Ok(mut map) = semantic_freshness_cache().write() {
        for ((cached_root, _), entry) in map.iter_mut() {
            if cached_root == &root_key || is_path_under_root(&root_key, cached_root) {
                entry.dir_mtimes.clear();
            }
        }
    }
}

/// Invalidates every cached semantic freshness entry whose root equals or contains `path`.
/// Used when saving a file inside an opened workspace folder so subsequent semantic queries see edits immediately.
pub fn invalidate_semantic_freshness_cache_for_path(path: &Path) {
    let Some(path_key) = resolved_path_key(path) else {
        return;
    };
    if let Ok(mut map) = semantic_freshness_cache().write() {
        for ((cached_root, _), entry) in map.iter_mut() {
            if is_path_under_root(&path_key, cached_root) {
                entry.dir_mtimes.clear();
            }
        }
    }
}

/// Clears all cached semantic freshness entries and shrinks the backing map when initialized.
/// Used on `trimMemory` and idle detach to reclaim heap memory without initializing the cache.
pub fn clear_semantic_freshness_cache() {
    if let Some(lock) = SEMANTIC_FRESHNESS_CACHE.get() {
        if let Ok(mut map) = lock.write() {
            map.clear();
            map.shrink_to_fit();
        }
    }
}

/// Returns the number of recursive directory walks performed by `sync_local_semantic_index_if_stale`
/// for `(root_dir, index_dir)`. Exposed for integration tests.
#[cfg(any(test, feature = "test-helpers"))]
#[doc(hidden)]
pub fn semantic_freshness_scan_count(root_dir: &Path, index_dir: &Path) -> usize {
    let key = freshness_cache_key(root_dir, index_dir);
    semantic_freshness_cache()
        .read()
        .ok()
        .and_then(|guard| guard.get(&key).map(|e| e.scan_count))
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticChunkMeta {
    pub file_path: String,
    pub file_name: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticStatusReport {
    pub enabled: bool,
    pub state: String,
    pub files_indexed: usize,
    pub chunks_indexed: usize,
    pub index_bytes: u64,
    pub simd_backend: &'static str,
}

/// Computes cosine similarity using AVX2 on `x86_64` when available, else scalar.
#[cfg(test)]
fn cosine_similarity_f32(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            // Safety: runtime-guarded by `is_x86_feature_detected!("avx2")`.
            return unsafe { cosine_similarity_avx2(a, b) };
        }
    }
    cosine_similarity_scalar(a, b)
}

#[cfg(test)]
pub fn cosine_similarity_scalar(a: &[f32], b: &[f32]) -> f32 {
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        dot / denom
    }
}

#[cfg(all(test, target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
unsafe fn cosine_similarity_avx2(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::x86_64::*;
    let n = a.len();
    let mut i = 0usize;
    let mut acc_dot = _mm256_setzero_ps();
    let mut acc_na = _mm256_setzero_ps();
    let mut acc_nb = _mm256_setzero_ps();

    while i + 8 <= n {
        let va = _mm256_loadu_ps(a.as_ptr().add(i));
        let vb = _mm256_loadu_ps(b.as_ptr().add(i));
        acc_dot = _mm256_add_ps(acc_dot, _mm256_mul_ps(va, vb));
        acc_na = _mm256_add_ps(acc_na, _mm256_mul_ps(va, va));
        acc_nb = _mm256_add_ps(acc_nb, _mm256_mul_ps(vb, vb));
        i += 8;
    }

    let mut buf_dot = [0.0f32; 8];
    let mut buf_na = [0.0f32; 8];
    let mut buf_nb = [0.0f32; 8];
    _mm256_storeu_ps(buf_dot.as_mut_ptr(), acc_dot);
    _mm256_storeu_ps(buf_na.as_mut_ptr(), acc_na);
    _mm256_storeu_ps(buf_nb.as_mut_ptr(), acc_nb);

    let mut dot: f32 = buf_dot.iter().sum();
    let mut na: f32 = buf_na.iter().sum();
    let mut nb: f32 = buf_nb.iter().sum();

    while i < n {
        let x = *a.get_unchecked(i);
        let y = *b.get_unchecked(i);
        dot += x * y;
        na += x * x;
        nb += y * y;
        i += 1;
    }

    let denom = na.sqrt() * nb.sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        dot / denom
    }
}

#[inline]
fn has_avx2() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("avx2")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        false
    }
}

#[inline]
fn dot_product_scalar(a: &[f32], b: &[f32]) -> f32 {
    let mut dot = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
    }
    dot
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn dot_product_avx2(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::x86_64::*;
    let n = a.len();
    let mut i = 0usize;
    let mut acc_dot = _mm256_setzero_ps();

    while i + 8 <= n {
        let va = _mm256_loadu_ps(a.as_ptr().add(i));
        let vb = _mm256_loadu_ps(b.as_ptr().add(i));
        acc_dot = _mm256_add_ps(acc_dot, _mm256_mul_ps(va, vb));
        i += 8;
    }

    let mut buf_dot = [0.0f32; 8];
    _mm256_storeu_ps(buf_dot.as_mut_ptr(), acc_dot);
    let mut dot: f32 = buf_dot.iter().sum();

    while i < n {
        let x = *a.get_unchecked(i);
        let y = *b.get_unchecked(i);
        dot += x * y;
        i += 1;
    }

    dot
}

#[derive(Debug, Clone, Copy)]
struct ScoredChunk {
    score: f32,
    idx: usize,
}

impl PartialEq for ScoredChunk {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for ScoredChunk {}

impl PartialOrd for ScoredChunk {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ScoredChunk {
    fn cmp(&self, other: &Self) -> Ordering {
        // BinaryHeap is a max-heap, so order the worst candidate first:
        // lowest score first, and on ties largest chunk index first.
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.idx.cmp(&other.idx))
    }
}

#[inline]
fn push_top_k(heap: &mut BinaryHeap<ScoredChunk>, k: usize, idx: usize, score: f32) {
    if score > 0.001 {
        let cand = ScoredChunk { score, idx };
        if heap.len() < k {
            heap.push(cand);
        } else if let Some(mut worst) = heap.peek_mut() {
            if cand < *worst {
                *worst = cand;
            }
        }
    }
}

pub fn simd_backend_name() -> &'static str {
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return "avx2";
        }
    }
    "scalar"
}

#[derive(Deserialize)]
struct JsonlChunkRow {
    #[serde(default)]
    rel: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    line: Option<usize>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Deserialize)]
struct JsonlChunkPathRow<'a> {
    #[serde(borrow, default)]
    rel: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    path: Option<Cow<'a, str>>,
    #[serde(default)]
    v: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct JsonlVPresenceCheck {
    #[serde(default)]
    v: Option<serde::de::IgnoredAny>,
}

#[derive(Serialize)]
struct JsonlChunkWriteRow<'a> {
    rel: &'a str,
    path: &'a str,
    line: usize,
    text: &'a str,
    v: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ChunkSpan {
    start: u32,
    len: u32,
}

impl ChunkSpan {
    #[inline]
    fn from_range(range: Range<usize>, max_len: usize) -> Result<Self, String> {
        if range.start > range.end || range.end > max_len {
            return Err("chunks.jsonl span out of bounds".to_string());
        }
        let start = u32::try_from(range.start)
            .map_err(|_| "chunks.jsonl exceeds u32 offset limit".to_string())?;
        let len = u32::try_from(range.end - range.start)
            .map_err(|_| "chunks.jsonl row exceeds u32 length limit".to_string())?;
        start
            .checked_add(len)
            .filter(|&end| (end as usize) <= max_len)
            .ok_or_else(|| "chunks.jsonl span exceeds u32 offset limit".to_string())?;
        Ok(Self { start, len })
    }

    #[inline]
    fn slice(self, bytes: &[u8]) -> Option<&[u8]> {
        let start = self.start as usize;
        let end = start.checked_add(self.len as usize)?;
        bytes.get(start..end)
    }
}

fn mmap_file_optional(path: &Path, label: &str) -> Result<Option<Mmap>, String> {
    let file = File::open(path).map_err(|e| format!("open {label}: {e}"))?;
    let len = file
        .metadata()
        .map_err(|e| format!("stat {label}: {e}"))?
        .len();
    if len == 0 {
        return Ok(None);
    }
    let mmap = unsafe { Mmap::map(&file).map_err(|e| format!("mmap {label}: {e}"))? };
    Ok(Some(mmap))
}

#[derive(Debug, Clone, Copy)]
struct RawRetainedChunk {
    jsonl_prefix: ChunkSpan,
    vec_idx: u32,
}

struct RawRetentionIndex {
    vectors_mmap: Mmap,
    chunks_mmap: Option<Mmap>,
    dim: usize,
    retained_by_file: HashMap<String, Vec<RawRetainedChunk>>,
}

impl RawRetentionIndex {
    #[inline]
    fn chunks_bytes(&self) -> &[u8] {
        self.chunks_mmap.as_deref().unwrap_or(&[])
    }
}

struct EmbeddedFileChunks {
    chunks: Vec<SemanticChunkMeta>,
    vectors: Vec<f32>,
}

enum OutputFileChunks<'a> {
    Retained(&'a [RawRetainedChunk]),
    Embedded(&'a EmbeddedFileChunks),
}

#[inline]
fn trim_ascii_whitespace(bytes: &[u8]) -> (usize, usize) {
    let mut start = 0usize;
    let mut end = bytes.len();
    while start < end && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    (start, end)
}

/// Zero-allocation iterator over non-empty, ASCII-whitespace-trimmed byte lines in `bytes`,
/// yielding absolute `Range<usize>` spans while preserving no-trailing-newline lines.
struct TrimmedByteLineSpans<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> TrimmedByteLineSpans<'a> {
    #[inline]
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }
}

impl Iterator for TrimmedByteLineSpans<'_> {
    type Item = Range<usize>;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        let total_len = self.bytes.len();
        while self.pos < total_len {
            let line_start = self.pos;
            let line_end = match self.bytes[self.pos..].iter().position(|&b| b == b'\n') {
                Some(rel_nl) => {
                    self.pos = line_start + rel_nl + 1;
                    line_start + rel_nl
                }
                None => {
                    self.pos = total_len;
                    total_len
                }
            };
            let raw_line = &self.bytes[line_start..line_end];
            let (t_start, t_end) = trim_ascii_whitespace(raw_line);
            if t_start == t_end {
                continue;
            }
            return Some((line_start + t_start)..(line_start + t_end));
        }
        None
    }
}

#[inline]
fn trim_ascii_end(mut bytes: &[u8]) -> &[u8] {
    while let Some(&last) = bytes.last() {
        if last.is_ascii_whitespace() {
            bytes = &bytes[..bytes.len() - 1];
        } else {
            break;
        }
    }
    bytes
}

#[inline]
fn format_usize_ascii(buf: &mut [u8; 20], mut value: usize) -> &[u8] {
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (value % 10) as u8;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    &buf[i..]
}

/// Scans a JSON string literal starting at `start` (the opening `"`).
/// Returns `(end_exclusive_after_closing_quote, has_escape)` if syntactically valid.
#[inline]
fn scan_json_string(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut has_escape = false;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((i + 1, has_escape)),
            b'\\' => {
                has_escape = true;
                i += 2;
            }
            0x00..=0x1F => return None,
            _ => i += 1,
        }
    }
    None
}

/// Fast path for locating the quoted `path` literal in the standard
/// `{"rel":"...","path":"...",...}` layout emitted by `JsonlChunkWriteRow`.
/// Returns `(path_start, path_end, has_escape)` relative to `trimmed`.
#[inline]
fn fast_locate_jsonl_path(trimmed: &[u8]) -> Option<(usize, usize, bool)> {
    if !trimmed.starts_with(b"{\"rel\":") {
        return None;
    }
    let (rel_end, _) = scan_json_string(trimmed, 7)?;
    if trimmed.get(rel_end..rel_end + 8) != Some(b",\"path\":") {
        return None;
    }
    let path_start = rel_end + 8;
    let (path_end, has_escape) = scan_json_string(trimmed, path_start)?;
    if !matches!(trimmed.get(path_end), Some(b',' | b'}')) {
        return None;
    }
    Some((path_start, path_end, has_escape))
}

#[inline]
fn decode_json_string_slice(quoted: &[u8], has_escape: bool) -> Option<Cow<'_, str>> {
    if !has_escape {
        let s = std::str::from_utf8(&quoted[1..quoted.len() - 1]).ok()?;
        Some(Cow::Borrowed(s))
    } else {
        let decoded: String = serde_json::from_slice(quoted).ok()?;
        Some(Cow::Owned(decoded))
    }
}

/// Strips a trailing `,"v":<digits>}` (if present) from a trimmed JSON object line, returning
/// `(prefix_len, had_trailing_v)` where `&trimmed[..prefix_len]` is ready for `,"v":<n>}\n`.
#[inline]
fn strip_trailing_v_prefix(trimmed: &[u8]) -> Option<(usize, bool)> {
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return None;
    }
    let inner = trim_ascii_end(&trimmed[..trimmed.len() - 1]);
    let mut end = inner.len();
    let digits_end = end;
    while end > 0 && inner[end - 1].is_ascii_digit() {
        end -= 1;
    }
    if end < digits_end {
        let before_digits = trim_ascii_end(&inner[..end]);
        if let Some(before_colon) = before_digits.strip_suffix(b":") {
            let before_colon = trim_ascii_end(before_colon);
            if let Some(before_v) = before_colon.strip_suffix(b"\"v\"") {
                let before_v = trim_ascii_end(before_v);
                if let Some(before_comma) = before_v.strip_suffix(b",") {
                    return Some((before_comma.len(), true));
                }
            }
        }
    }
    Some((inner.len(), false))
}

impl RawRetentionIndex {
    /// Lightweight raw-retention reader for incremental updates:
    /// maps `vectors.bin` and `chunks.jsonl` read-only without copying them into private heap,
    /// validates the `MDSV` header and row count, and indexes only unchanged files' compact
    /// JSONL prefix spans and vector indices. Callers must drop this struct before pruning the
    /// previous generation directory so Windows can delete superseded generations cleanly.
    fn load(
        index_dir: &Path,
        expected_dim: usize,
        unchanged_keys: &HashSet<&str>,
    ) -> Result<Self, String> {
        let active_dir = match resolve_active_index_location(index_dir)? {
            ActiveIndexLocation::Generation { dir, .. } | ActiveIndexLocation::LegacyFlat(dir) => {
                dir
            }
            ActiveIndexLocation::Empty => return Err("semantic index is empty".to_string()),
        };
        let (vec_path, meta_path) = MmapVectorIndex::index_paths(&active_dir);
        let vec_file = File::open(&vec_path).map_err(|e| format!("open vectors.bin: {e}"))?;
        let vec_len = vec_file
            .metadata()
            .map_err(|e| format!("stat vectors.bin: {e}"))?
            .len();
        if vec_len < HEADER_LEN as u64 {
            return Err("truncated vectors.bin header".to_string());
        }
        let vectors_mmap =
            unsafe { Mmap::map(&vec_file).map_err(|e| format!("mmap vectors.bin: {e}"))? };
        if vectors_mmap.len() < HEADER_LEN {
            return Err("truncated vectors.bin header".to_string());
        }
        if &vectors_mmap[..4] != MAGIC_MDSV {
            return Err("invalid vectors.bin header".to_string());
        }
        let dim = u32::from_le_bytes(vectors_mmap[8..12].try_into().unwrap()) as usize;
        if dim == 0 || dim != expected_dim {
            return Err(format!("unexpected MDSV dim={dim}"));
        }
        let stride = dim.checked_mul(4).ok_or("MDSV dim overflow")?;
        let payload_bytes = vectors_mmap.len() - HEADER_LEN;
        if !payload_bytes.is_multiple_of(stride) {
            return Err("unaligned MDSV payload size".to_string());
        }
        let vec_count = payload_bytes / stride;

        let chunks_mmap = mmap_file_optional(&meta_path, "chunks.jsonl")?;
        let chunks_bytes = chunks_mmap.as_deref().unwrap_or(&[]);
        if u32::try_from(chunks_bytes.len()).is_err() {
            return Err("chunks.jsonl exceeds u32 offset limit".to_string());
        }

        let mut retained_by_file: HashMap<String, Vec<RawRetainedChunk>> =
            HashMap::with_capacity(unchanged_keys.len());
        let mut line_count = 0usize;

        // Cache the previous line's raw quoted path span so contiguous chunks from the same file
        // skip JSON unescaping and HashMap/HashSet lookups.
        let mut last_raw_path: Option<Range<usize>> = None;
        let mut current_retained_key: Option<String> = None;
        let mut current_retained_chunks: Vec<RawRetainedChunk> = Vec::new();

        let flush_current = |retained_by_file: &mut HashMap<String, Vec<RawRetainedChunk>>,
                             key: &mut Option<String>,
                             buf: &mut Vec<RawRetainedChunk>| {
            if let Some(k) = key.take() {
                if !buf.is_empty() {
                    retained_by_file.entry(k).or_default().append(buf);
                }
            }
        };

        for span in TrimmedByteLineSpans::new(chunks_bytes) {
            let trimmed = &chunks_bytes[span.clone()];
            let (prefix_len, had_trailing_v) = strip_trailing_v_prefix(trimmed)
                .ok_or_else(|| "invalid chunks.jsonl row".to_string())?;

            let vec_idx = line_count;
            line_count += 1;
            if vec_idx >= vec_count {
                return Err("chunks.jsonl row count exceeds vectors.bin".to_string());
            }
            let vec_idx_u32 = u32::try_from(vec_idx)
                .map_err(|_| "vectors.bin chunk count exceeds u32 index limit".to_string())?;

            let abs_start = span.start;
            let abs_prefix_end = abs_start + prefix_len;
            let prefix_span = ChunkSpan::from_range(abs_start..abs_prefix_end, chunks_bytes.len())?;

            if let Some((path_start, path_end, has_escape)) = fast_locate_jsonl_path(trimmed) {
                if !had_trailing_v {
                    let check: JsonlVPresenceCheck = serde_json::from_slice(trimmed)
                        .map_err(|e| format!("parse chunks.jsonl: {e}"))?;
                    if check.v.is_some() {
                        return Err("non-trailing v field in chunks.jsonl".to_string());
                    }
                }
                let abs_path_range = (abs_start + path_start)..(abs_start + path_end);
                let same_as_last = last_raw_path
                    .as_ref()
                    .map(|prev| chunks_bytes[prev.clone()] == chunks_bytes[abs_path_range.clone()])
                    .unwrap_or(false);
                if same_as_last {
                    if current_retained_key.is_some() {
                        current_retained_chunks.push(RawRetainedChunk {
                            jsonl_prefix: prefix_span,
                            vec_idx: vec_idx_u32,
                        });
                    }
                    continue;
                }

                flush_current(
                    &mut retained_by_file,
                    &mut current_retained_key,
                    &mut current_retained_chunks,
                );
                let file_path =
                    decode_json_string_slice(&trimmed[path_start..path_end], has_escape)
                        .ok_or_else(|| "invalid path string in chunks.jsonl".to_string())?;
                last_raw_path = Some(abs_path_range);
                if unchanged_keys.contains(file_path.as_ref()) {
                    current_retained_key = Some(file_path.into_owned());
                    current_retained_chunks.push(RawRetainedChunk {
                        jsonl_prefix: prefix_span,
                        vec_idx: vec_idx_u32,
                    });
                }
            } else {
                flush_current(
                    &mut retained_by_file,
                    &mut current_retained_key,
                    &mut current_retained_chunks,
                );
                last_raw_path = None;
                let row: JsonlChunkPathRow<'_> = serde_json::from_slice(trimmed)
                    .map_err(|e| format!("parse chunks.jsonl: {e}"))?;
                if !had_trailing_v && row.v.is_some() {
                    return Err("non-trailing v field in chunks.jsonl".to_string());
                }
                let file_path = row
                    .path
                    .or(row.rel)
                    .ok_or_else(|| "missing path/rel in chunks.jsonl".to_string())?;
                if unchanged_keys.contains(file_path.as_ref()) {
                    let chunk = RawRetainedChunk {
                        jsonl_prefix: prefix_span,
                        vec_idx: vec_idx_u32,
                    };
                    if let Some(entries) = retained_by_file.get_mut(file_path.as_ref()) {
                        entries.push(chunk);
                    } else {
                        retained_by_file.insert(file_path.into_owned(), vec![chunk]);
                    }
                }
            }
        }

        flush_current(
            &mut retained_by_file,
            &mut current_retained_key,
            &mut current_retained_chunks,
        );

        if line_count != vec_count {
            return Err(format!(
                "chunks.jsonl row count ({line_count}) != vectors.bin count ({vec_count})"
            ));
        }

        Ok(Self {
            vectors_mmap,
            chunks_mmap,
            dim,
            retained_by_file,
        })
    }
}

#[derive(Deserialize)]
struct ManifestSummary {
    #[serde(default)]
    embedder: String,
    #[serde(default)]
    unit_norm: bool,
    #[serde(default)]
    dim: usize,
    #[serde(default)]
    vecs: usize,
    #[serde(default)]
    metas: Option<usize>,
    #[serde(default)]
    metas_bytes: Option<u64>,
    #[serde(default)]
    files: HashMap<String, serde::de::IgnoredAny>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
struct ManifestFileEntry {
    #[serde(default)]
    size: u64,
    #[serde(default)]
    mod_ns: u128,
    #[serde(default)]
    chunks: usize,
}

#[derive(Deserialize)]
struct ManifestIncrementalFileEntry {
    size: Option<u64>,
    mod_ns: Option<u128>,
    #[serde(default)]
    chunks: usize,
}

#[derive(Deserialize)]
struct ManifestIncremental {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    embedder: String,
    #[serde(default)]
    unit_norm: bool,
    #[serde(default)]
    dim: usize,
    #[serde(default)]
    vecs: usize,
    #[serde(default)]
    metas: Option<usize>,
    #[serde(default)]
    metas_bytes: Option<u64>,
    #[serde(default)]
    files: HashMap<String, ManifestIncrementalFileEntry>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SemanticUpdateStats {
    pub files: usize,
    pub files_changed: usize,
    pub files_removed: usize,
    pub chunks: usize,
    pub embedded: usize,
    pub rebuilt: bool,
}

#[derive(Serialize)]
struct ManifestDocument<'a> {
    version: u32,
    embedder: &'a str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    unit_norm: bool,
    dim: usize,
    metas: usize,
    metas_bytes: usize,
    vecs: usize,
    files: BTreeMap<&'a str, ManifestFileEntry>,
    updated: String,
}

/// Memory-mapped binary vector index paired with memory-mapped chunk metadata JSONL.
pub struct MmapVectorIndex {
    mmap: Mmap,
    dim: usize,
    count: usize,
    unique_files: usize,
    chunks_mmap: Option<Mmap>,
    chunk_spans: Vec<ChunkSpan>,
    /// Precomputed L2 norms for non-unit-normalized or legacy indexes.
    /// `None` indicates verified unit-normalized `local-hash` vectors (norm = 1.0).
    norms: Option<Vec<f32>>,
    unique_file_keys: Vec<String>,
    chunk_file_ids: Vec<u32>,
}

struct GenerationPublishOutput<'a> {
    unit_norm: bool,
    dim: usize,
    chunk_count: usize,
    metas_bytes: usize,
    files: BTreeMap<&'a str, ManifestFileEntry>,
}

#[inline]
fn write_mdsv_header<W: Write>(out: &mut W, dim: usize) -> std::io::Result<()> {
    out.write_all(MAGIC_MDSV)?;
    out.write_all(&1u32.to_le_bytes())?; // storeVersion = 1
    out.write_all(&(dim as u32).to_le_bytes())?;
    out.write_all(&0u32.to_le_bytes())?; // reserved
    Ok(())
}

fn write_jsonl_chunk_row(
    out: &mut Vec<u8>,
    chunk: &SemanticChunkMeta,
    vec_idx: usize,
) -> Result<(), String> {
    let row = JsonlChunkWriteRow {
        rel: &chunk.file_name,
        path: &chunk.file_path,
        line: chunk.line,
        text: &chunk.text,
        v: vec_idx,
    };
    serde_json::to_writer(&mut *out, &row).map_err(|e| e.to_string())?;
    out.push(b'\n');
    Ok(())
}

/// Publishes a new immutable `gen-<id>` directory, writes `manifest.json`, atomically swaps
/// `current.json`, and rolls back `gen-<id>` on any error. Returns the published `gen-<id>`
/// without pruning older generations so callers holding read-only maps to the previous
/// generation can drop them before calling `prune_generations_keeping`.
fn publish_generation_unpruned<'a, F>(index_dir: &Path, write_payload: F) -> Result<String, String>
where
    F: FnOnce(&Path, &Path) -> Result<GenerationPublishOutput<'a>, String>,
{
    std::fs::create_dir_all(index_dir).map_err(|e| e.to_string())?;
    let gen_id = next_generation_id();
    let gen_dir = index_dir.join(&gen_id);
    std::fs::create_dir_all(&gen_dir).map_err(|e| e.to_string())?;

    let write_result = (|| -> Result<(), String> {
        let vec_path = gen_dir.join("vectors.bin");
        let meta_path = gen_dir.join("chunks.jsonl");
        let manifest_path = gen_dir.join("manifest.json");

        let output = write_payload(&vec_path, &meta_path)?;

        let manifest = ManifestDocument {
            version: 1,
            embedder: "local-hash",
            unit_norm: output.unit_norm,
            dim: output.dim,
            metas: output.chunk_count,
            metas_bytes: output.metas_bytes,
            vecs: output.chunk_count,
            files: output.files,
            updated: chrono::Utc::now().to_rfc3339(),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
        write_atomic_bytes_in_existing_dir(&manifest_path, &manifest_bytes, false)
            .map_err(|e| e.to_string())?;

        publish_current_pointer(index_dir, Some(&gen_id))?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = std::fs::remove_dir_all(&gen_dir);
        return Err(err);
    }

    Ok(gen_id)
}

/// Publishes a new immutable `gen-<id>` directory, writes `manifest.json`, atomically swaps
/// `current.json`, rolls back `gen-<id>` on any error, prunes older generations, and removes
/// legacy flat files. Callers must already hold `index_writer_lock(index_dir)`.
fn publish_generation<'a, F>(index_dir: &Path, write_payload: F) -> Result<(), String>
where
    F: FnOnce(&Path, &Path) -> Result<GenerationPublishOutput<'a>, String>,
{
    let gen_id = publish_generation_unpruned(index_dir, write_payload)?;
    prune_generations_keeping(index_dir, Some(&gen_id));
    remove_legacy_flat_files_best_effort(index_dir);
    Ok(())
}

impl MmapVectorIndex {
    pub fn index_paths(index_dir: &Path) -> (PathBuf, PathBuf) {
        (
            index_dir.join("vectors.bin"),
            index_dir.join("chunks.jsonl"),
        )
    }

    /// Writes `chunks` and `vectors` (`count * dim` f32s) atomically in Go v1 (`MDSV` + `chunks.jsonl` + `manifest.json`) format.
    pub fn write_atomic(
        index_dir: &Path,
        dim: usize,
        chunks: &[SemanticChunkMeta],
        vectors: &[f32],
    ) -> Result<(), String> {
        Self::write_atomic_with_file_meta(index_dir, dim, chunks, vectors, None)
    }

    fn write_atomic_with_file_meta(
        index_dir: &Path,
        dim: usize,
        chunks: &[SemanticChunkMeta],
        vectors: &[f32],
        file_meta: Option<&BTreeMap<String, ManifestFileEntry>>,
    ) -> Result<(), String> {
        if dim == 0 || vectors.len() != chunks.len() * dim {
            return Err("vector matrix dimension mismatch".to_string());
        }
        let writer_lock = index_writer_lock(index_dir);
        let _writer_guard = writer_lock.lock().unwrap_or_else(|e| e.into_inner());

        publish_generation(index_dir, |vec_path, meta_path| {
            {
                let vec_file = File::create(vec_path).map_err(|e| e.to_string())?;
                let mut vec_writer = BufWriter::with_capacity(STREAM_WRITE_BUF_CAPACITY, vec_file);
                write_mdsv_header(&mut vec_writer, dim).map_err(|e| e.to_string())?;
                for v in vectors {
                    vec_writer
                        .write_all(&v.to_le_bytes())
                        .map_err(|e| e.to_string())?;
                }
                vec_writer.flush().map_err(|e| e.to_string())?;
            }

            let mut metas_bytes = 0usize;
            let mut fallback_files: BTreeMap<&str, ManifestFileEntry> = BTreeMap::new();
            {
                let meta_file = File::create(meta_path).map_err(|e| e.to_string())?;
                let mut meta_writer =
                    BufWriter::with_capacity(STREAM_WRITE_BUF_CAPACITY, meta_file);
                let mut row_buf = Vec::new();
                for (i, c) in chunks.iter().enumerate() {
                    row_buf.clear();
                    write_jsonl_chunk_row(&mut row_buf, c, i)?;
                    meta_writer.write_all(&row_buf).map_err(|e| e.to_string())?;
                    metas_bytes += row_buf.len();
                    if file_meta.is_none() {
                        let file_key = if !c.file_path.is_empty() {
                            c.file_path.as_str()
                        } else {
                            c.file_name.as_str()
                        };
                        fallback_files
                            .entry(file_key)
                            .or_insert(ManifestFileEntry {
                                size: 0,
                                mod_ns: 0,
                                chunks: 0,
                            })
                            .chunks += 1;
                    }
                }
                meta_writer.flush().map_err(|e| e.to_string())?;
            }

            let files: BTreeMap<&str, ManifestFileEntry> = match file_meta {
                Some(entries) => entries.iter().map(|(k, &v)| (k.as_str(), v)).collect(),
                None => fallback_files,
            };

            Ok(GenerationPublishOutput {
                unit_norm: false,
                dim,
                chunk_count: chunks.len(),
                metas_bytes,
                files,
            })
        })
    }

    /// Raw-capable atomic writer that streams retained raw vector bytes directly into `vectors.bin`,
    /// streams retained JSONL rows with updated sequential `"v"` indices without re-serializing
    /// `text`, and serializes only newly embedded chunks into a new immutable `gen-<id>` directory
    /// before atomically swapping `current.json`. Returns the published generation ID without
    /// pruning older generations so callers can drop read-only maps to the previous generation first.
    fn write_atomic_raw_and_embedded(
        index_dir: &Path,
        dim: usize,
        total_chunks: usize,
        retained_source: Option<&RawRetentionIndex>,
        segments: &[OutputFileChunks<'_>],
        file_meta: &BTreeMap<String, ManifestFileEntry>,
        unit_norm: bool,
    ) -> Result<String, String> {
        if dim == 0 {
            return Err("vector matrix dimension mismatch".to_string());
        }
        let stride = dim.checked_mul(4).ok_or("MDSV dim overflow")?;

        publish_generation_unpruned(index_dir, |vec_path, meta_path| {
            // 1. Stream vectors.bin directly into the new unpublished generation directory.
            {
                let expected_bin_len = HEADER_LEN
                    .checked_add(
                        total_chunks
                            .checked_mul(stride)
                            .ok_or("MDSV payload overflow")?,
                    )
                    .ok_or("MDSV size overflow")?;
                let vec_file = File::create(vec_path).map_err(|e| e.to_string())?;
                let mut vec_writer = BufWriter::with_capacity(STREAM_WRITE_BUF_CAPACITY, vec_file);
                write_mdsv_header(&mut vec_writer, dim).map_err(|e| e.to_string())?;
                let mut vec_written = HEADER_LEN;

                for seg in segments {
                    match seg {
                        OutputFileChunks::Retained(rows) => {
                            let src = retained_source
                                .ok_or_else(|| "missing retained source".to_string())?;
                            if src.dim != dim {
                                return Err("retained vector dimension mismatch".to_string());
                            }
                            // Coalesce contiguous vector indices into bulk slice writes.
                            let mut i = 0usize;
                            while i < rows.len() {
                                let run_start = rows[i].vec_idx as usize;
                                let mut run_end = run_start + 1;
                                i += 1;
                                while i < rows.len() && rows[i].vec_idx as usize == run_end {
                                    run_end += 1;
                                    i += 1;
                                }
                                let byte_start = HEADER_LEN + run_start * stride;
                                let byte_end = HEADER_LEN + run_end * stride;
                                let slice = src.vectors_mmap.get(byte_start..byte_end).ok_or_else(
                                    || "retained vector span out of bounds".to_string(),
                                )?;
                                vec_writer.write_all(slice).map_err(|e| e.to_string())?;
                                vec_written += slice.len();
                            }
                        }
                        OutputFileChunks::Embedded(emb) => {
                            if emb.vectors.len() != emb.chunks.len() * dim {
                                return Err("vector matrix dimension mismatch".to_string());
                            }
                            for v in &emb.vectors {
                                vec_writer
                                    .write_all(&v.to_le_bytes())
                                    .map_err(|e| e.to_string())?;
                            }
                            vec_written += emb.vectors.len() * 4;
                        }
                    }
                }
                if vec_written != expected_bin_len {
                    return Err("vector matrix dimension mismatch".to_string());
                }
                vec_writer.flush().map_err(|e| e.to_string())?;
            }

            // 2. Stream chunks.jsonl directly into the new unpublished generation directory.
            let mut metas_bytes = 0usize;
            {
                let meta_file = File::create(meta_path).map_err(|e| e.to_string())?;
                let mut meta_writer =
                    BufWriter::with_capacity(STREAM_WRITE_BUF_CAPACITY, meta_file);
                let mut v_idx = 0usize;
                let mut num_buf = [0u8; 20];
                let mut row_buf = Vec::new();
                for seg in segments {
                    match seg {
                        OutputFileChunks::Retained(rows) => {
                            let src = retained_source
                                .ok_or_else(|| "missing retained source".to_string())?;
                            let src_chunks = src.chunks_bytes();
                            for row in *rows {
                                let prefix =
                                    row.jsonl_prefix.slice(src_chunks).ok_or_else(|| {
                                        "retained chunk span out of bounds".to_string()
                                    })?;
                                meta_writer.write_all(prefix).map_err(|e| e.to_string())?;
                                meta_writer
                                    .write_all(b",\"v\":")
                                    .map_err(|e| e.to_string())?;
                                let digits = format_usize_ascii(&mut num_buf, v_idx);
                                meta_writer.write_all(digits).map_err(|e| e.to_string())?;
                                meta_writer.write_all(b"}\n").map_err(|e| e.to_string())?;
                                metas_bytes += prefix.len() + 5 + digits.len() + 2;
                                v_idx += 1;
                            }
                        }
                        OutputFileChunks::Embedded(emb) => {
                            for c in &emb.chunks {
                                row_buf.clear();
                                write_jsonl_chunk_row(&mut row_buf, c, v_idx)?;
                                meta_writer.write_all(&row_buf).map_err(|e| e.to_string())?;
                                metas_bytes += row_buf.len();
                                v_idx += 1;
                            }
                        }
                    }
                }
                meta_writer.flush().map_err(|e| e.to_string())?;
            }

            // 3. Return metadata for manifest.json publishing.
            let files: BTreeMap<&str, ManifestFileEntry> =
                file_meta.iter().map(|(k, &v)| (k.as_str(), v)).collect();
            Ok(GenerationPublishOutput {
                unit_norm,
                dim,
                chunk_count: total_chunks,
                metas_bytes,
                files,
            })
        })
    }

    /// Opens an existing index (`MDSV` + `chunks.jsonl`) using OS `mmap`, resolving the active
    /// generation from `current.json` (or falling back to legacy flat files when absent).
    pub fn open_mmap(index_dir: &Path) -> Result<Self, String> {
        let mut last_err = String::new();
        for attempt in 0..OPEN_RETRY_ATTEMPTS {
            let loc = resolve_active_index_location(index_dir)?;
            let (active_dir, active_gen, require_manifest) = match loc {
                ActiveIndexLocation::Generation { id, dir } => (dir, Some(id), true),
                ActiveIndexLocation::LegacyFlat(dir) => (dir, None, false),
                ActiveIndexLocation::Empty => {
                    return Err("semantic index is empty".to_string());
                }
            };
            match Self::open_mmap_snapshot(&active_dir, require_manifest) {
                Ok(idx) => return Ok(idx),
                Err(err) => {
                    last_err = err;
                    // If a concurrent writer swapped `current.json` and pruned the old generation
                    // between pointer resolution and file open, retry against the new pointer.
                    if attempt + 1 < OPEN_RETRY_ATTEMPTS {
                        if let Ok(ActiveIndexLocation::Generation { id, .. }) =
                            resolve_active_index_location(index_dir)
                        {
                            if active_gen.as_deref() != Some(id.as_str()) {
                                continue;
                            }
                        }
                    }
                    return Err(last_err);
                }
            }
        }
        Err(last_err)
    }

    /// Opens a specific resolved snapshot directory (`gen-<id>` or legacy flat `index_dir`)
    /// using OS `mmap` and validates `MDSV` alignment, exact `chunks.jsonl` row parity, and
    /// `manifest.json` counts.
    pub fn open_mmap_snapshot(snapshot_dir: &Path, require_manifest: bool) -> Result<Self, String> {
        let (vec_path, meta_path) = Self::index_paths(snapshot_dir);
        let file = File::open(&vec_path).map_err(|e| format!("open vectors.bin: {e}"))?;
        let vec_len = file
            .metadata()
            .map_err(|e| format!("stat vectors.bin: {e}"))?
            .len();
        if vec_len < HEADER_LEN as u64 {
            return Err("truncated vectors.bin header".to_string());
        }
        let mmap = unsafe { Mmap::map(&file).map_err(|e| format!("mmap vectors.bin: {e}"))? };
        if mmap.len() < HEADER_LEN {
            return Err("truncated vectors.bin header".to_string());
        }
        if &mmap[..4] != MAGIC_MDSV {
            return Err("invalid vectors.bin header".to_string());
        }

        let dim = u32::from_le_bytes(mmap[8..12].try_into().unwrap()) as usize;
        if dim == 0 {
            return Err("invalid MDSV dim=0".to_string());
        }
        let stride = dim.checked_mul(4).ok_or("MDSV dim overflow")?;
        let payload_bytes = mmap.len() - HEADER_LEN;
        if !payload_bytes.is_multiple_of(stride) {
            return Err("unaligned MDSV payload size".to_string());
        }
        let vec_count = payload_bytes / stride;

        let manifest_path = snapshot_dir.join("manifest.json");
        let mut manifest_unit_norm = false;
        match std::fs::read(&manifest_path) {
            Ok(manifest_raw) => {
                let manifest: ManifestSummary = serde_json::from_slice(&manifest_raw)
                    .map_err(|e| format!("parse manifest.json: {e}"))?;
                if manifest.dim != 0 && manifest.dim != dim {
                    return Err(format!(
                        "manifest.json dim ({}) != vectors.bin dim ({dim})",
                        manifest.dim
                    ));
                }
                if manifest.vecs != vec_count {
                    return Err(format!(
                        "manifest.json vecs ({}) != vectors.bin count ({vec_count})",
                        manifest.vecs
                    ));
                }
                if let Some(metas) = manifest.metas {
                    if metas != vec_count {
                        return Err(format!(
                            "manifest.json metas ({metas}) != vectors.bin count ({vec_count})"
                        ));
                    }
                }
                manifest_unit_norm = manifest.embedder == "local-hash" && manifest.unit_norm;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound && !require_manifest => {}
            Err(err) => return Err(format!("read manifest.json: {err}")),
        }

        let chunks_mmap = mmap_file_optional(&meta_path, "chunks.jsonl")?;
        let chunks_bytes = chunks_mmap.as_deref().unwrap_or(&[]);
        if u32::try_from(chunks_bytes.len()).is_err() {
            return Err("chunks.jsonl exceeds u32 offset limit".to_string());
        }

        let mut chunk_spans: Vec<ChunkSpan> = Vec::with_capacity(vec_count);
        let mut key_to_id: HashMap<String, u32> = HashMap::new();
        let mut unique_file_keys: Vec<String> = Vec::new();
        let mut chunk_file_ids: Vec<u32> = Vec::with_capacity(vec_count);

        let unique_files = {
            fn register_path<'a>(
                file_path: Cow<'a, str>,
                seen_raw: &mut HashSet<Cow<'a, str>>,
                key_to_id: &mut HashMap<String, u32>,
                unique_file_keys: &mut Vec<String>,
            ) -> Result<u32, String> {
                let norm_key = normalize_path_key_str(file_path.as_ref());
                seen_raw.insert(file_path);
                let file_id = if let Some(&id) = key_to_id.get(&norm_key) {
                    id
                } else {
                    let id = u32::try_from(unique_file_keys.len())
                        .map_err(|_| "too many unique files in semantic index".to_string())?;
                    unique_file_keys.push(norm_key.clone());
                    key_to_id.insert(norm_key, id);
                    id
                };
                Ok(file_id)
            }

            let mut seen_raw: HashSet<Cow<'_, str>> = HashSet::new();
            let mut last_raw_path: Option<Range<usize>> = None;
            let mut last_file_id: u32 = 0;

            for span in TrimmedByteLineSpans::new(chunks_bytes) {
                if chunk_spans.len() >= vec_count {
                    return Err(format!(
                        "chunks.jsonl row count exceeds vectors.bin count ({vec_count})"
                    ));
                }
                let trimmed = &chunks_bytes[span.clone()];
                if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
                    return Err("parse chunks.jsonl: expected JSON object".to_string());
                }

                let abs_start = span.start;
                let compact_span = ChunkSpan::from_range(span, chunks_bytes.len())?;
                chunk_spans.push(compact_span);

                if let Some((path_start, path_end, has_escape)) = fast_locate_jsonl_path(trimmed) {
                    let abs_path_range = (abs_start + path_start)..(abs_start + path_end);
                    let same_as_last = last_raw_path.as_ref().is_some_and(|prev| {
                        chunks_bytes[prev.clone()] == chunks_bytes[abs_path_range.clone()]
                    });
                    if same_as_last {
                        chunk_file_ids.push(last_file_id);
                        continue;
                    }

                    let file_path =
                        decode_json_string_slice(&trimmed[path_start..path_end], has_escape)
                            .ok_or_else(|| "invalid path string in chunks.jsonl".to_string())?;
                    let file_id = register_path(
                        file_path,
                        &mut seen_raw,
                        &mut key_to_id,
                        &mut unique_file_keys,
                    )?;
                    last_raw_path = Some(abs_path_range);
                    last_file_id = file_id;
                    chunk_file_ids.push(file_id);
                } else {
                    last_raw_path = None;
                    let row: JsonlChunkPathRow<'_> = serde_json::from_slice(trimmed)
                        .map_err(|e| format!("parse chunks.jsonl: {e}"))?;
                    let file_path = row.path.or(row.rel).unwrap_or(Cow::Borrowed(""));
                    let file_id = register_path(
                        file_path,
                        &mut seen_raw,
                        &mut key_to_id,
                        &mut unique_file_keys,
                    )?;
                    chunk_file_ids.push(file_id);
                }
            }

            seen_raw.len()
        };

        let count = chunk_spans.len();
        if count != vec_count {
            return Err(format!(
                "chunks.jsonl row count ({count}) != vectors.bin count ({vec_count})"
            ));
        }
        unique_file_keys.shrink_to_fit();
        let mut index = Self {
            mmap,
            dim,
            count,
            unique_files,
            chunks_mmap,
            chunk_spans,
            norms: None,
            unique_file_keys,
            chunk_file_ids,
        };
        if !manifest_unit_norm {
            index.norms = Some(index.compute_norms());
        }
        Ok(index)
    }

    #[inline]
    fn chunks_bytes(&self) -> &[u8] {
        self.chunks_mmap.as_deref().unwrap_or(&[])
    }

    #[cfg(test)]
    pub(crate) fn heap_bytes_estimate(&self) -> usize {
        let spans_bytes = self.chunk_spans.capacity() * std::mem::size_of::<ChunkSpan>();
        let file_ids_bytes = self.chunk_file_ids.capacity() * std::mem::size_of::<u32>();
        let norms_bytes = self
            .norms
            .as_ref()
            .map_or(0, |n| n.capacity() * std::mem::size_of::<f32>());
        let keys_vec_bytes = self.unique_file_keys.capacity() * std::mem::size_of::<String>();
        let keys_str_bytes: usize = self.unique_file_keys.iter().map(|s| s.capacity()).sum();
        spans_bytes + file_ids_bytes + norms_bytes + keys_vec_bytes + keys_str_bytes
    }

    #[cfg(test)]
    pub(crate) fn uses_unit_norm_fast_path(&self) -> bool {
        self.norms.is_none()
    }

    fn compute_norms(&self) -> Vec<f32> {
        let mut norms = Vec::with_capacity(self.count);
        if self.count == 0 {
            return norms;
        }
        #[cfg(target_arch = "x86_64")]
        if has_avx2() {
            // Safety: runtime-guarded by `has_avx2()`.
            self.compute_norms_with(&mut norms, |v| unsafe { dot_product_avx2(v, v) });
            return norms;
        }
        self.compute_norms_with(&mut norms, |v| dot_product_scalar(v, v));
        norms
    }

    fn compute_norms_with<F>(&self, norms: &mut Vec<f32>, mut dot_self: F)
    where
        F: FnMut(&[f32]) -> f32,
    {
        if let Some(all) = self.vectors_as_slice() {
            for i in 0..self.count {
                let start = i * self.dim;
                let v = &all[start..start + self.dim];
                norms.push(dot_self(v).sqrt());
            }
        } else {
            let mut scratch = vec![0.0f32; self.dim];
            for i in 0..self.count {
                self.read_vector_into(i, &mut scratch);
                norms.push(dot_self(&scratch).sqrt());
            }
        }
    }

    pub fn dim(&self) -> usize {
        self.dim
    }

    pub fn len(&self) -> usize {
        self.count
    }

    #[cfg(test)]
    pub fn unique_files(&self) -> usize {
        self.unique_files
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn index_bytes(&self) -> u64 {
        self.mmap.len() as u64
    }

    /// Builds a `SemanticStatusReport` from precomputed in-memory counts without disk I/O.
    pub fn status_report(&self, enabled: bool, index_bytes: u64) -> SemanticStatusReport {
        SemanticStatusReport {
            enabled,
            state: "ready".to_string(),
            files_indexed: self.unique_files,
            chunks_indexed: self.count,
            index_bytes,
            simd_backend: simd_backend_name(),
        }
    }

    /// Returns a zero-copy flat `&[f32]` view over all `count * dim` vectors on little-endian
    /// targets when the mmap payload is 4-byte aligned.
    pub fn vectors_as_slice(&self) -> Option<&[f32]> {
        #[cfg(target_endian = "little")]
        {
            let total_floats = self.count.checked_mul(self.dim)?;
            let byte_len = total_floats.checked_mul(4)?;
            let end = HEADER_LEN.checked_add(byte_len)?;
            let payload = self.mmap.get(HEADER_LEN..end)?;
            // Safety: `align_to::<f32>()` validates alignment and bounds; we only return the
            // borrowed slice when both prefix and suffix are empty.
            let (prefix, floats, suffix) = unsafe { payload.align_to::<f32>() };
            if prefix.is_empty() && suffix.is_empty() && floats.len() == total_floats {
                return Some(floats);
            }
        }
        None
    }

    /// Borrows the `idx`-th vector directly from the memory map when zero-copy alignment holds.
    #[cfg(test)]
    pub fn vector_slice(&self, idx: usize) -> Option<&[f32]> {
        if idx >= self.count {
            return None;
        }
        let all = self.vectors_as_slice()?;
        let start = idx * self.dim;
        all.get(start..start + self.dim)
    }

    fn read_vector_into(&self, idx: usize, dst: &mut [f32]) {
        let start = HEADER_LEN + idx * self.dim * 4;
        let slice = &self.mmap[start..start + self.dim * 4];
        for (out, &chunk) in dst.iter_mut().zip(slice.as_chunks::<4>().0) {
            *out = f32::from_le_bytes(chunk);
        }
    }

    #[cfg(test)]
    fn vector_at(&self, idx: usize) -> Vec<f32> {
        let start = HEADER_LEN + idx * self.dim * 4;
        let slice = &self.mmap[start..start + self.dim * 4];
        slice
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&c| f32::from_le_bytes(c))
            .collect()
    }

    fn parse_chunk_meta(&self, idx: usize) -> Option<SemanticChunkMeta> {
        let span = *self.chunk_spans.get(idx)?;
        let slice = span.slice(self.chunks_bytes())?;
        let row: JsonlChunkRow = serde_json::from_slice(slice).ok()?;
        let rel = row.rel.unwrap_or_default();
        let file_path = row.path.unwrap_or_else(|| rel.clone());
        let line = row.line.unwrap_or(1);
        let text = row.text.unwrap_or_default();
        Some(SemanticChunkMeta {
            file_path,
            file_name: rel,
            line,
            text,
        })
    }

    /// Ranks all chunks against `query_vec` via zero-copy SIMD cosine similarity and returns top `limit`.
    pub fn search(&self, query_vec: &[f32], limit: usize) -> Vec<SearchResult> {
        self.search_inner(query_vec, limit, None)
    }

    /// Ranks only chunks whose normalized `file_path` appears in `allowed_normalized_files`
    /// (which must already contain keys normalized by `normalize_path_key` / `normalize_path_key_str`)
    /// and returns top `limit`.
    pub fn search_filtered_normalized(
        &self,
        query_vec: &[f32],
        limit: usize,
        allowed_normalized_files: &HashSet<String>,
    ) -> Vec<SearchResult> {
        if allowed_normalized_files.is_empty()
            || self.count == 0
            || self.dim == 0
            || query_vec.len() != self.dim
        {
            return Vec::new();
        }
        let mut allowed_mask = vec![false; self.unique_file_keys.len()];
        let mut any_allowed = false;
        for (id, key) in self.unique_file_keys.iter().enumerate() {
            if allowed_normalized_files.contains(key) {
                allowed_mask[id] = true;
                any_allowed = true;
            }
        }
        if !any_allowed {
            return Vec::new();
        }
        self.search_inner(query_vec, limit, Some(&allowed_mask))
    }

    fn search_inner(
        &self,
        query_vec: &[f32],
        limit: usize,
        allowed_mask: Option<&[bool]>,
    ) -> Vec<SearchResult> {
        if query_vec.len() != self.dim || self.count == 0 || self.dim == 0 {
            return Vec::new();
        }
        let k = limit.max(1).min(self.count);
        let mut heap: BinaryHeap<ScoredChunk> = BinaryHeap::with_capacity(k);

        let use_avx2 = has_avx2();
        let query_norm = if use_avx2 {
            #[cfg(target_arch = "x86_64")]
            {
                // Safety: runtime-guarded by `has_avx2()`.
                unsafe { dot_product_avx2(query_vec, query_vec) }.sqrt()
            }
            #[cfg(not(target_arch = "x86_64"))]
            {
                dot_product_scalar(query_vec, query_vec).sqrt()
            }
        } else {
            dot_product_scalar(query_vec, query_vec).sqrt()
        };

        if query_norm <= 1e-12 || query_norm.is_nan() {
            return Vec::new();
        }

        if use_avx2 {
            #[cfg(target_arch = "x86_64")]
            {
                // Safety: runtime-guarded by `has_avx2()`.
                self.search_with_dot(
                    query_vec,
                    query_norm,
                    k,
                    allowed_mask,
                    &mut heap,
                    |q, v| unsafe { dot_product_avx2(q, v) },
                );
            }
        } else {
            self.search_with_dot(
                query_vec,
                query_norm,
                k,
                allowed_mask,
                &mut heap,
                dot_product_scalar,
            );
        }

        let mut top = heap.into_vec();
        top.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.idx.cmp(&b.idx)));
        top.into_iter()
            .filter_map(|entry| {
                let meta = self.parse_chunk_meta(entry.idx)?;
                Some(SearchResult {
                    file_path: meta.file_path,
                    file_name: meta.file_name,
                    matches: vec![SearchMatch {
                        line: meta.line,
                        col: 1,
                        text: meta.text,
                        context: Vec::new(),
                        score: Some(entry.score as f64),
                    }],
                })
            })
            .collect()
    }

    fn search_with_dot<F>(
        &self,
        query_vec: &[f32],
        query_norm: f32,
        k: usize,
        allowed_mask: Option<&[bool]>,
        heap: &mut BinaryHeap<ScoredChunk>,
        mut dot_fn: F,
    ) where
        F: FnMut(&[f32], &[f32]) -> f32,
    {
        debug_assert_eq!(self.chunk_file_ids.len(), self.count);
        let dim = self.dim;
        match (self.norms.as_deref(), self.vectors_as_slice()) {
            (Some(norms), Some(all)) => {
                debug_assert_eq!(norms.len(), self.count);
                score_chunks::<true, _, _>(
                    &self.chunk_file_ids,
                    norms.iter().copied(),
                    query_norm,
                    k,
                    allowed_mask,
                    heap,
                    |i| {
                        let start = i * dim;
                        dot_fn(query_vec, &all[start..start + dim])
                    },
                );
            }
            (Some(norms), None) => {
                debug_assert_eq!(norms.len(), self.count);
                let mut scratch = vec![0.0f32; dim];
                score_chunks::<true, _, _>(
                    &self.chunk_file_ids,
                    norms.iter().copied(),
                    query_norm,
                    k,
                    allowed_mask,
                    heap,
                    |i| {
                        self.read_vector_into(i, &mut scratch);
                        dot_fn(query_vec, &scratch)
                    },
                );
            }
            (None, Some(all)) => {
                score_chunks::<false, _, _>(
                    &self.chunk_file_ids,
                    std::iter::repeat(1.0f32),
                    query_norm,
                    k,
                    allowed_mask,
                    heap,
                    |i| {
                        let start = i * dim;
                        dot_fn(query_vec, &all[start..start + dim])
                    },
                );
            }
            (None, None) => {
                let mut scratch = vec![0.0f32; dim];
                score_chunks::<false, _, _>(
                    &self.chunk_file_ids,
                    std::iter::repeat(1.0f32),
                    query_norm,
                    k,
                    allowed_mask,
                    heap,
                    |i| {
                        self.read_vector_into(i, &mut scratch);
                        dot_fn(query_vec, &scratch)
                    },
                );
            }
        }
    }
}

#[inline(always)]
fn score_chunks<const CHECK_DENOM: bool, N, D>(
    chunk_file_ids: &[u32],
    chunk_norms: N,
    query_norm: f32,
    k: usize,
    allowed_mask: Option<&[bool]>,
    heap: &mut BinaryHeap<ScoredChunk>,
    mut dot_at: D,
) where
    N: Iterator<Item = f32>,
    D: FnMut(usize) -> f32,
{
    for (i, (&file_id, chunk_norm)) in chunk_file_ids.iter().zip(chunk_norms).enumerate() {
        if let Some(mask) = allowed_mask {
            if !mask.get(file_id as usize).copied().unwrap_or(false) {
                continue;
            }
        }
        let denom = if CHECK_DENOM {
            let d = query_norm * chunk_norm;
            if d <= 1e-12 || d.is_nan() {
                continue;
            }
            d
        } else {
            query_norm
        };
        let score = dot_at(i) / denom;
        push_top_k(heap, k, i, score);
    }
}

fn fnv1a_128_hex(bytes: &[u8]) -> String {
    let mut hash: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    for &b in bytes {
        hash ^= b as u128;
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:032x}")
}

/// Resolves the on-disk semantic index directory for `root`.
/// Keeps `data_dir/semindex` for the default `scrap_dir` and isolates workspace folders under
/// `data_dir/semindex/roots/<root_hash>`.
pub fn root_index_dir(data_dir: &Path, default_scrap_dir: &Path, root: &Path) -> PathBuf {
    let resolved_default = ScrapStore::resolve_scrap_dir(default_scrap_dir);
    let resolved_root = ScrapStore::resolve_scrap_dir(root);
    let default_key = normalize_path_key(&resolved_default);
    let root_key = normalize_path_key(&resolved_root);
    if root_key == default_key {
        data_dir.join("semindex")
    } else {
        data_dir
            .join("semindex")
            .join("roots")
            .join(fnv1a_128_hex(root_key.as_bytes()))
    }
}

fn needs_update_for_scanned(
    scanned: &[ScannedMdFile],
    prev: Option<&ManifestIncremental>,
    index_dir: &Path,
) -> bool {
    if scanned.is_empty() {
        let has_active_or_corrupt_pointer = match resolve_active_index_location(index_dir) {
            Ok(ActiveIndexLocation::Generation { .. }) | Err(_) => true,
            Ok(ActiveIndexLocation::Empty) | Ok(ActiveIndexLocation::LegacyFlat(_)) => false,
        };
        return prev.is_some()
            || has_active_or_corrupt_pointer
            || index_dir.join("vectors.bin").exists()
            || index_dir.join("manifest.json").exists();
    }
    let Some(prev) = prev else {
        return true;
    };
    if prev.files.len() != scanned.len() {
        return true;
    }
    for file in scanned {
        match prev.files.get(&file.path_key) {
            Some(entry) if entry.size == Some(file.size) && entry.mod_ns == Some(file.mod_ns) => {}
            _ => return true,
        }
    }
    false
}

/// Fast read-only check of the 3-second semantic freshness TTL cache for `(root_dir, index_dir)`.
/// Returns `true` when the root was recently synced and all tracked directory mtimes are unchanged.
pub fn is_semantic_index_fresh_cached(root_dir: &Path, index_dir: &Path) -> bool {
    let resolved_root = ScrapStore::resolve_scrap_dir(root_dir);
    let cache_key = (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    );
    let cached_snapshot = semantic_freshness_cache().read().ok().and_then(|guard| {
        guard
            .get(&cache_key)
            .map(|entry| (entry.last_scan, entry.dir_mtimes.clone()))
    });
    matches!(
        cached_snapshot,
        Some((last_scan, ref dir_mtimes)) if is_dir_cache_fresh(last_scan, dir_mtimes)
    )
}

/// Single-pass freshness check + incremental update with a 3-second TTL cache per `(root_dir, index_dir)`.
///
/// - Within `DIR_CACHE_TTL`, if all tracked non-pruned directory modification timestamps are
///   unchanged, returns `Ok(None)` with zero recursive directory walks.
/// - Otherwise serializes writers for `index_dir` via a per-root `Mutex`, re-checks freshness,
///   performs at most one pruned directory walk (`collect_semindex_md_meta_with_dirs`),
///   reuses the scanned file list and loaded manifest, invokes `before_write` ONLY when an on-disk
///   update is actually required, and publishes a new immutable generation via atomic `current.json` swap.
#[cfg(test)]
pub fn sync_local_semantic_index_if_stale<F>(
    root_dir: &Path,
    index_dir: &Path,
    before_write: F,
) -> Result<Option<SemanticUpdateStats>, String>
where
    F: FnOnce(),
{
    sync_local_semantic_index_if_stale_with_progress(
        root_dir,
        index_dir,
        None,
        before_write,
        |_, _, _, _| {},
    )
}

/// Cancellable, progress-reporting single-pass freshness check and incremental semantic index sync.
pub fn sync_local_semantic_index_if_stale_with_progress<F, P>(
    root_dir: &Path,
    index_dir: &Path,
    cancel: Option<&AtomicBool>,
    before_write: F,
    on_progress: P,
) -> Result<Option<SemanticUpdateStats>, String>
where
    F: FnOnce(),
    P: Fn(usize, usize, usize, usize) + Sync,
{
    const DIM: usize = 64;
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }
    let resolved_root = ScrapStore::resolve_scrap_dir(root_dir);
    let cache_key = (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    );

    // Snapshot cache metadata under a brief read lock and drop the guard before touching the filesystem.
    let cached_snapshot = semantic_freshness_cache().read().ok().and_then(|guard| {
        guard
            .get(&cache_key)
            .map(|entry| (entry.last_scan, entry.dir_mtimes.clone()))
    });

    if let Some((last_scan, ref dir_mtimes)) = cached_snapshot {
        if is_dir_cache_fresh(last_scan, dir_mtimes) {
            return Ok(None);
        }
    }

    let writer_lock = index_writer_lock(index_dir);
    let _writer_guard = writer_lock.lock().unwrap_or_else(|e| e.into_inner());
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    // Re-check freshness under the writer lock in case another writer just completed a sync.
    let rechecked_snapshot = semantic_freshness_cache().read().ok().and_then(|guard| {
        guard
            .get(&cache_key)
            .map(|entry| (entry.last_scan, entry.dir_mtimes.clone()))
    });
    if let Some((last_scan, ref dir_mtimes)) = rechecked_snapshot {
        if is_dir_cache_fresh(last_scan, dir_mtimes) {
            return Ok(None);
        }
    }

    let mut scanned = Vec::new();
    let mut dir_mtimes = Vec::new();
    collect_semindex_md_meta_with_dirs(&resolved_root, &mut scanned, &mut dir_mtimes);
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    let prev_manifest = try_load_incremental_manifest(index_dir, DIM);
    if !needs_update_for_scanned(&scanned, prev_manifest.as_ref(), index_dir) {
        record_semantic_freshness_scan(cache_key, dir_mtimes);
        return Ok(None);
    }

    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }
    before_write();

    let stats = update_local_semantic_index_from_scanned(
        scanned,
        prev_manifest,
        index_dir,
        false,
        cancel,
        &on_progress,
    )?;
    record_semantic_freshness_scan(cache_key, dir_mtimes);
    Ok(Some(stats))
}

#[inline]
fn fnv1a_bucket(bytes: &[u8], dim: usize) -> usize {
    let mut h = 2166136261u32;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(16777619);
    }
    (h as usize) % dim
}

#[inline]
fn fnv1a_ascii_lower_bucket(bytes: &[u8], dim: usize) -> usize {
    let mut h = 2166136261u32;
    for &b in bytes {
        h ^= b.to_ascii_lowercase() as u32;
        h = h.wrapping_mul(16777619);
    }
    (h as usize) % dim
}

#[inline]
fn hash_char_ngrams(chars: &[char], out: &mut [f32]) {
    let dim = out.len();
    if chars.len() >= 2 {
        for win in chars.windows(2) {
            let mut buf = [0u8; 12];
            let mut n = 0;
            n += win[0].encode_utf8(&mut buf[n..]).len();
            n += win[1].encode_utf8(&mut buf[n..]).len();
            out[fnv1a_bucket(&buf[..n], dim)] += 0.7;
        }
    }
    if chars.len() >= 3 {
        for win in chars.windows(3) {
            let mut buf = [0u8; 12];
            let mut n = 0;
            n += win[0].encode_utf8(&mut buf[n..]).len();
            n += win[1].encode_utf8(&mut buf[n..]).len();
            n += win[2].encode_utf8(&mut buf[n..]).len();
            out[fnv1a_bucket(&buf[..n], dim)] += 0.7;
        }
    }
}

fn embed_local_hash_with_scratch(text: &str, out: &mut [f32], chars_buf: &mut Vec<char>) {
    if out.is_empty() {
        return;
    }
    out.fill(0.0);
    let dim = out.len();
    let mut stack_chars = ['\0'; 64];
    for token in text.split_whitespace() {
        out[fnv1a_ascii_lower_bucket(token.as_bytes(), dim)] += 1.0;
        let mut count = 0usize;
        let mut overflow = false;
        for ch in token.chars().map(|c| c.to_ascii_lowercase()) {
            if count < stack_chars.len() {
                stack_chars[count] = ch;
                count += 1;
            } else {
                if !overflow {
                    chars_buf.clear();
                    chars_buf.extend_from_slice(&stack_chars);
                    overflow = true;
                }
                chars_buf.push(ch);
            }
        }
        if overflow {
            hash_char_ngrams(chars_buf, out);
        } else {
            hash_char_ngrams(&stack_chars[..count], out);
        }
    }
    let norm: f32 = out.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 1e-12 {
        for x in out.iter_mut() {
            *x /= norm;
        }
    }
}

/// Writes the deterministic local feature-hash embedding of `text` directly into `out`
/// without heap-allocating per n-gram window.
pub fn embed_local_hash_into(text: &str, out: &mut [f32]) {
    let mut chars_buf = Vec::new();
    embed_local_hash_with_scratch(text, out, &mut chars_buf);
}

/// Deterministic lightweight feature-hash embedding (64-dim) for local offline fallback & indexing.
/// Hashes both whitespace-delimited tokens and character 2-grams/3-grams so CJK/Japanese queries match.
pub fn embed_local_hash(text: &str, dim: usize) -> Vec<f32> {
    let mut vec = vec![0.0f32; dim];
    embed_local_hash_into(text, &mut vec);
    vec
}

struct ScannedMdFile {
    path: PathBuf,
    path_key: String,
    size: u64,
    mod_ns: u128,
}

fn collect_semindex_md_meta_with_dirs(
    dir: &Path,
    out: &mut Vec<ScannedMdFile>,
    dir_mtimes: &mut Vec<(PathBuf, u128)>,
) {
    let mut walked = Vec::new();
    walk_files_recursive(dir, SEMINDEX_WALK_OPTIONS, &mut walked, dir_mtimes);
    out.extend(walked.into_iter().map(|file| {
        let path_key = file.path.to_string_lossy().into_owned();
        ScannedMdFile {
            path: file.path,
            path_key,
            size: file.len,
            mod_ns: file.mtime_ns,
        }
    }));
}

fn try_load_incremental_manifest(
    index_dir: &Path,
    expected_dim: usize,
) -> Option<ManifestIncremental> {
    let active_dir = match resolve_active_index_location(index_dir).ok()? {
        ActiveIndexLocation::Generation { dir, .. } | ActiveIndexLocation::LegacyFlat(dir) => dir,
        ActiveIndexLocation::Empty => return None,
    };
    let manifest_raw = std::fs::read(active_dir.join("manifest.json")).ok()?;
    let manifest: ManifestIncremental = serde_json::from_slice(&manifest_raw).ok()?;
    if manifest.version != 1 || manifest.embedder != "local-hash" || manifest.dim != expected_dim {
        return None;
    }
    if manifest
        .files
        .values()
        .any(|entry| entry.size.is_none() || entry.mod_ns.is_none())
    {
        return None;
    }
    let vec_path = active_dir.join("vectors.bin");
    let meta_path = active_dir.join("chunks.jsonl");
    let (dim, vec_count, _) = read_vectors_header(&vec_path).ok()?;
    if dim != expected_dim || vec_count != manifest.vecs {
        return None;
    }
    let meta_len = std::fs::metadata(&meta_path).ok()?.len();
    if let Some(metas) = manifest.metas {
        if metas != manifest.vecs {
            return None;
        }
    }
    if let Some(metas_bytes) = manifest.metas_bytes {
        if metas_bytes != meta_len {
            return None;
        }
    }
    Some(manifest)
}

fn clear_index_files(index_dir: &Path) -> Result<(), String> {
    if index_dir.exists() {
        publish_current_pointer(index_dir, None)?;
        remove_legacy_flat_files_best_effort(index_dir);
        prune_generations_keeping(index_dir, None);
    }
    Ok(())
}

/// Incrementally updates (or rebuilds when `rebuild == true`) the local semantic index for all `.md`
/// files in `scrap_dir`. Reuses chunks and vectors for unchanged `(size, mod_ns)` files and skips
/// disk writes when no files changed or were removed.
#[cfg(test)]
pub fn update_local_semantic_index(
    scrap_dir: &Path,
    index_dir: &Path,
    rebuild: bool,
) -> Result<SemanticUpdateStats, String> {
    update_local_semantic_index_with_progress(scrap_dir, index_dir, rebuild, None, |_, _, _, _| {})
}

/// Incrementally updates (or rebuilds when `rebuild == true`) the local semantic index with
/// cancellation and progress reporting.
/// Checks `cancel` before and during file embedding and before generation publication so
/// cancellation preserves the previous published index generation.
pub fn update_local_semantic_index_with_progress<P>(
    scrap_dir: &Path,
    index_dir: &Path,
    rebuild: bool,
    cancel: Option<&AtomicBool>,
    on_progress: P,
) -> Result<SemanticUpdateStats, String>
where
    P: Fn(usize, usize, usize, usize) + Sync,
{
    const DIM: usize = 64;
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }
    let resolved_root = ScrapStore::resolve_scrap_dir(scrap_dir);
    let writer_lock = index_writer_lock(index_dir);
    let _writer_guard = writer_lock.lock().unwrap_or_else(|e| e.into_inner());
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    let mut scanned = Vec::new();
    let mut dir_mtimes = Vec::new();
    collect_semindex_md_meta_with_dirs(&resolved_root, &mut scanned, &mut dir_mtimes);
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    let prev_manifest = if rebuild {
        None
    } else {
        try_load_incremental_manifest(index_dir, DIM)
    };

    let stats = update_local_semantic_index_from_scanned(
        scanned,
        prev_manifest,
        index_dir,
        rebuild,
        cancel,
        &on_progress,
    )?;
    let cache_key = (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    );
    record_semantic_freshness_scan(cache_key, dir_mtimes);
    Ok(stats)
}

fn embed_scanned_md_file(
    file: &ScannedMdFile,
    dim: usize,
    embed_buf: &mut [f32],
    chars_buf: &mut Vec<char>,
) -> Option<EmbeddedFileChunks> {
    let content = NoteFileStore::read_note_content(&file.path).ok()?;
    let file_name = file
        .path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let mut chunks = Vec::new();
    let mut vectors = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        chunks.push(SemanticChunkMeta {
            file_path: file.path_key.clone(),
            file_name: file_name.clone(),
            line: idx + 1,
            text: trimmed.chars().take(200).collect(),
        });
        embed_local_hash_with_scratch(trimmed, &mut embed_buf[..dim], chars_buf);
        vectors.extend_from_slice(&embed_buf[..dim]);
    }
    Some(EmbeddedFileChunks { chunks, vectors })
}

fn update_local_semantic_index_from_scanned<P>(
    mut scanned: Vec<ScannedMdFile>,
    prev_manifest: Option<ManifestIncremental>,
    index_dir: &Path,
    rebuild: bool,
    cancel: Option<&AtomicBool>,
    on_progress: &P,
) -> Result<SemanticUpdateStats, String>
where
    P: Fn(usize, usize, usize, usize) + Sync,
{
    const DIM: usize = 64;
    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    scanned.sort_by(|a, b| a.path.cmp(&b.path));

    let mut did_full_rebuild = rebuild || prev_manifest.is_none();
    let mut files_removed = 0usize;
    let mut retained_index: Option<RawRetentionIndex> = None;
    let mut expected_retained_chunks: HashMap<String, usize> = HashMap::new();

    if let Some(ref prev) = prev_manifest {
        let mut scanned_keys: HashSet<&str> = HashSet::with_capacity(scanned.len());
        let mut unchanged_keys: HashSet<&str> = HashSet::new();
        let mut changed_count = 0usize;

        for file in &scanned {
            scanned_keys.insert(file.path_key.as_str());
            if let Some(entry) = prev.files.get(&file.path_key) {
                if entry.size == Some(file.size) && entry.mod_ns == Some(file.mod_ns) {
                    unchanged_keys.insert(file.path_key.as_str());
                    expected_retained_chunks.insert(file.path_key.clone(), entry.chunks);
                    continue;
                }
            }
            changed_count += 1;
        }

        files_removed = prev
            .files
            .keys()
            .filter(|k| !scanned_keys.contains(k.as_str()))
            .count();

        if changed_count == 0 && files_removed == 0 {
            return Ok(SemanticUpdateStats {
                files: scanned.len(),
                files_changed: 0,
                files_removed: 0,
                chunks: prev.vecs,
                embedded: 0,
                rebuilt: false,
            });
        }

        if scanned.is_empty() {
            clear_index_files(index_dir)?;
            return Ok(SemanticUpdateStats {
                files: 0,
                files_changed: 0,
                files_removed,
                chunks: 0,
                embedded: 0,
                rebuilt: false,
            });
        }

        if !unchanged_keys.is_empty() {
            match RawRetentionIndex::load(index_dir, DIM, &unchanged_keys) {
                Ok(raw_idx) => {
                    let counts_match =
                        expected_retained_chunks
                            .iter()
                            .all(|(path_key, &expected_count)| {
                                let actual = raw_idx
                                    .retained_by_file
                                    .get(path_key)
                                    .map(|rows| rows.len())
                                    .unwrap_or(0);
                                actual == expected_count
                            });
                    if counts_match {
                        retained_index = Some(raw_idx);
                    } else {
                        did_full_rebuild = true;
                        files_removed = 0;
                        expected_retained_chunks.clear();
                    }
                }
                Err(_) => {
                    did_full_rebuild = true;
                    files_removed = 0;
                    expected_retained_chunks.clear();
                }
            }
        }
    }

    // Identify which scanned files need to be read and embedded.
    let mut to_embed: Vec<usize> = Vec::new();
    for (idx, file) in scanned.iter().enumerate() {
        if did_full_rebuild || !expected_retained_chunks.contains_key(&file.path_key) {
            to_embed.push(idx);
        }
    }

    // Read and embed changed files; parallelize with std::thread::scope when >1 file changed.
    let mut embedded_slots: Vec<Option<EmbeddedFileChunks>> =
        (0..scanned.len()).map(|_| None).collect();
    let files_total = to_embed.len();
    let files_done = AtomicUsize::new(0);
    let chunks_done = AtomicUsize::new(0);
    let last_progress_emit = Mutex::new(Instant::now());
    if files_total > 0 {
        on_progress(0, files_total, 0, 0);
    }
    let maybe_emit_progress = |done: usize, chunks: usize| {
        let force = done >= files_total || done.is_multiple_of(PROGRESS_BATCH_FILES);
        let should_emit = if force {
            if let Ok(mut guard) = last_progress_emit.lock() {
                *guard = Instant::now();
            }
            true
        } else if let Ok(mut guard) = last_progress_emit.lock() {
            if guard.elapsed() >= PROGRESS_MIN_INTERVAL {
                *guard = Instant::now();
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_emit {
            on_progress(done, files_total, chunks, chunks);
        }
    };

    if to_embed.len() == 1 {
        if is_cancelled(cancel) {
            return Err(SEMANTIC_CANCELLED_ERR.to_string());
        }
        let idx = to_embed[0];
        let mut embed_buf = [0.0f32; DIM];
        let mut chars_buf = Vec::new();
        let emb = embed_scanned_md_file(&scanned[idx], DIM, &mut embed_buf, &mut chars_buf);
        let added_chunks = emb.as_ref().map(|e| e.chunks.len()).unwrap_or(0);
        embedded_slots[idx] = emb;
        let done = files_done.fetch_add(1, AtomicOrdering::Relaxed) + 1;
        let chunks = chunks_done.fetch_add(added_chunks, AtomicOrdering::Relaxed) + added_chunks;
        maybe_emit_progress(done, chunks);
    } else if to_embed.len() > 1 {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4)
            .min(to_embed.len());
        let next_idx = AtomicUsize::new(0);
        let mut results: Vec<(usize, EmbeddedFileChunks)> = Vec::with_capacity(to_embed.len());
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                handles.push(s.spawn(|| {
                    let mut local = Vec::new();
                    let mut embed_buf = [0.0f32; DIM];
                    let mut chars_buf = Vec::new();
                    loop {
                        if is_cancelled(cancel) {
                            break;
                        }
                        let work_i = next_idx.fetch_add(1, AtomicOrdering::Relaxed);
                        if work_i >= to_embed.len() {
                            break;
                        }
                        let slot_idx = to_embed[work_i];
                        let emb = embed_scanned_md_file(
                            &scanned[slot_idx],
                            DIM,
                            &mut embed_buf,
                            &mut chars_buf,
                        );
                        let added_chunks = emb.as_ref().map(|e| e.chunks.len()).unwrap_or(0);
                        if let Some(emb) = emb {
                            local.push((slot_idx, emb));
                        }
                        let done = files_done.fetch_add(1, AtomicOrdering::Relaxed) + 1;
                        let chunks = chunks_done.fetch_add(added_chunks, AtomicOrdering::Relaxed)
                            + added_chunks;
                        if !is_cancelled(cancel) {
                            maybe_emit_progress(done, chunks);
                        }
                    }
                    local
                }));
            }
            for h in handles {
                if let Ok(part) = h.join() {
                    results.extend(part);
                }
            }
        });
        if is_cancelled(cancel) {
            return Err(SEMANTIC_CANCELLED_ERR.to_string());
        }
        for (slot_idx, emb) in results {
            embedded_slots[slot_idx] = Some(emb);
        }
    }

    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }

    // Assemble output segments and manifest metadata in deterministic sorted file.path order.
    let mut segments: Vec<OutputFileChunks<'_>> = Vec::with_capacity(scanned.len());
    let mut manifest_files: BTreeMap<String, ManifestFileEntry> = BTreeMap::new();
    let mut indexed_files = 0usize;
    let mut files_changed = 0usize;
    let mut total_chunks = 0usize;
    let mut embedded = 0usize;

    for (idx, file) in scanned.iter().enumerate() {
        if !did_full_rebuild && expected_retained_chunks.contains_key(&file.path_key) {
            let rows: &[RawRetainedChunk] = retained_index
                .as_ref()
                .and_then(|raw_idx| raw_idx.retained_by_file.get(&file.path_key))
                .map(|v| v.as_slice())
                .unwrap_or(&[]);
            if !rows.is_empty() {
                segments.push(OutputFileChunks::Retained(rows));
                total_chunks += rows.len();
            }
            indexed_files += 1;
            manifest_files.insert(
                file.path_key.clone(),
                ManifestFileEntry {
                    size: file.size,
                    mod_ns: file.mod_ns,
                    chunks: rows.len(),
                },
            );
            continue;
        }

        let Some(emb) = embedded_slots[idx].as_ref() else {
            continue;
        };
        indexed_files += 1;
        files_changed += 1;
        let file_chunks = emb.chunks.len();
        if file_chunks > 0 {
            segments.push(OutputFileChunks::Embedded(emb));
            total_chunks += file_chunks;
            embedded += file_chunks;
        }
        manifest_files.insert(
            file.path_key.clone(),
            ManifestFileEntry {
                size: file.size,
                mod_ns: file.mod_ns,
                chunks: file_chunks,
            },
        );
    }

    if is_cancelled(cancel) {
        return Err(SEMANTIC_CANCELLED_ERR.to_string());
    }
    if total_chunks == 0 {
        drop(segments);
        drop(retained_index);
        clear_index_files(index_dir)?;
    } else {
        let all_unit_norm = retained_index.is_none()
            || prev_manifest
                .as_ref()
                .is_some_and(|m| m.embedder == "local-hash" && m.unit_norm);
        let published_gen = MmapVectorIndex::write_atomic_raw_and_embedded(
            index_dir,
            DIM,
            total_chunks,
            retained_index.as_ref(),
            &segments,
            &manifest_files,
            all_unit_norm,
        )?;
        // Drop all read-only memory maps to the previous generation before pruning so Windows
        // can remove superseded generation directories cleanly.
        drop(segments);
        drop(retained_index);
        prune_generations_keeping(index_dir, Some(&published_gen));
        remove_legacy_flat_files_best_effort(index_dir);
    }

    Ok(SemanticUpdateStats {
        files: indexed_files,
        files_changed,
        files_removed: if did_full_rebuild { 0 } else { files_removed },
        chunks: total_chunks,
        embedded,
        rebuilt: did_full_rebuild,
    })
}

fn read_vectors_header(vec_path: &Path) -> Result<(usize, usize, u64), String> {
    let mut file = File::open(vec_path).map_err(|e| format!("open vectors.bin: {e}"))?;
    let index_bytes = file
        .metadata()
        .map_err(|e| format!("stat vectors.bin: {e}"))?
        .len();
    if index_bytes < HEADER_LEN as u64 {
        return Err("truncated vectors.bin header".to_string());
    }
    let mut hdr = [0u8; HEADER_LEN];
    file.read_exact(&mut hdr)
        .map_err(|e| format!("read vectors.bin header: {e}"))?;
    if &hdr[..4] != MAGIC_MDSV {
        return Err("invalid vectors.bin header".to_string());
    }
    let dim = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
    if dim == 0 {
        return Err("invalid MDSV dim=0".to_string());
    }
    let payload_bytes = index_bytes - HEADER_LEN as u64;
    let stride = (dim as u64).checked_mul(4).ok_or("MDSV dim overflow")?;
    if !payload_bytes.is_multiple_of(stride) {
        return Err("unaligned MDSV payload size".to_string());
    }
    let count = (payload_bytes / stride) as usize;
    Ok((dim, count, index_bytes))
}

fn try_manifest_status(index_dir: &Path, enabled: bool) -> Option<SemanticStatusReport> {
    let active_dir = match resolve_active_index_location(index_dir).ok()? {
        ActiveIndexLocation::Generation { dir, .. } | ActiveIndexLocation::LegacyFlat(dir) => dir,
        ActiveIndexLocation::Empty => return None,
    };
    let (vec_path, meta_path) = MmapVectorIndex::index_paths(&active_dir);
    let (dim, vec_count, index_bytes) = read_vectors_header(&vec_path).ok()?;
    let meta_len = std::fs::metadata(&meta_path).ok()?.len();
    let manifest_raw = std::fs::read(active_dir.join("manifest.json")).ok()?;
    let manifest: ManifestSummary = serde_json::from_slice(&manifest_raw).ok()?;
    if manifest.vecs != vec_count {
        return None;
    }
    if manifest.dim != 0 && manifest.dim != dim {
        return None;
    }
    if let Some(metas) = manifest.metas {
        if metas != manifest.vecs {
            return None;
        }
    }
    if let Some(metas_bytes) = manifest.metas_bytes {
        if metas_bytes != meta_len {
            return None;
        }
    }
    Some(SemanticStatusReport {
        enabled,
        state: "ready".to_string(),
        files_indexed: manifest.files.len(),
        chunks_indexed: manifest.vecs,
        index_bytes,
        simd_backend: simd_backend_name(),
    })
}

/// Read-only status diff between the on-disk semantic index and `scrap_dir`.
/// Computed purely from metadata and manifest checks without re-embedding any files.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SemanticIndexDiff {
    pub exists: bool,
    pub corrupt: bool,
    pub rebuild_needed: bool,
    pub new_files: usize,
    pub changed_files: usize,
    pub removed_files: usize,
}

/// Inspects `index_dir` and compares its manifest against `.md` file metadata in `scrap_dir`.
pub fn inspect_local_semantic_index_status(
    scrap_dir: &Path,
    index_dir: &Path,
) -> SemanticIndexDiff {
    const EXPECTED_DIM: usize = 64;

    let resolved_root = ScrapStore::resolve_scrap_dir(scrap_dir);
    let mut scanned = Vec::new();
    let mut dir_mtimes = Vec::new();
    if resolved_root.is_dir() {
        collect_semindex_md_meta_with_dirs(&resolved_root, &mut scanned, &mut dir_mtimes);
    }

    let active_dir = match resolve_active_index_location(index_dir) {
        Err(_) => {
            return SemanticIndexDiff {
                exists: false,
                corrupt: true,
                rebuild_needed: true,
                new_files: 0,
                changed_files: 0,
                removed_files: 0,
            };
        }
        Ok(ActiveIndexLocation::Empty) => {
            return SemanticIndexDiff {
                exists: false,
                corrupt: false,
                rebuild_needed: false,
                new_files: scanned.len(),
                changed_files: 0,
                removed_files: 0,
            };
        }
        Ok(ActiveIndexLocation::Generation { dir, .. }) => dir,
        Ok(ActiveIndexLocation::LegacyFlat(dir)) => {
            let any_exists = LEGACY_FLAT_FILES.iter().any(|name| dir.join(name).exists());
            if !any_exists {
                return SemanticIndexDiff {
                    exists: false,
                    corrupt: false,
                    rebuild_needed: false,
                    new_files: scanned.len(),
                    changed_files: 0,
                    removed_files: 0,
                };
            }
            dir
        }
    };

    let (vec_path, meta_path) = MmapVectorIndex::index_paths(&active_dir);
    let manifest_path = active_dir.join("manifest.json");
    let corrupt_diff = SemanticIndexDiff {
        exists: false,
        corrupt: true,
        rebuild_needed: true,
        new_files: 0,
        changed_files: 0,
        removed_files: 0,
    };

    let Ok((vec_dim, vec_count, _)) = read_vectors_header(&vec_path) else {
        return corrupt_diff;
    };
    let Ok(meta_len) = std::fs::metadata(&meta_path).map(|m| m.len()) else {
        return corrupt_diff;
    };
    let Ok(manifest_raw) = std::fs::read(&manifest_path) else {
        return corrupt_diff;
    };
    let Ok(manifest) = serde_json::from_slice::<ManifestIncremental>(&manifest_raw) else {
        return corrupt_diff;
    };
    if manifest.vecs != vec_count || (manifest.dim != 0 && manifest.dim != vec_dim) {
        return corrupt_diff;
    }
    if let Some(metas) = manifest.metas {
        if metas != manifest.vecs {
            return corrupt_diff;
        }
    }
    if let Some(metas_bytes) = manifest.metas_bytes {
        if metas_bytes != meta_len {
            return corrupt_diff;
        }
    }

    let rebuild_needed = manifest.version != 1
        || manifest.embedder != "local-hash"
        || manifest.dim != EXPECTED_DIM
        || manifest
            .files
            .values()
            .any(|entry| entry.size.is_none() || entry.mod_ns.is_none());

    let mut scanned_keys: HashSet<&str> = HashSet::with_capacity(scanned.len());
    let mut new_files = 0usize;
    let mut changed_files = 0usize;
    for file in &scanned {
        scanned_keys.insert(file.path_key.as_str());
        match manifest.files.get(&file.path_key) {
            None => new_files += 1,
            Some(entry) => {
                if entry.size != Some(file.size) || entry.mod_ns != Some(file.mod_ns) {
                    changed_files += 1;
                }
            }
        }
    }
    let removed_files = manifest
        .files
        .keys()
        .filter(|k| !scanned_keys.contains(k.as_str()))
        .count();

    SemanticIndexDiff {
        exists: true,
        corrupt: false,
        rebuild_needed,
        new_files,
        changed_files,
        removed_files,
    }
}

pub fn semantic_status(index_dir: &Path, enabled: bool) -> SemanticStatusReport {
    if let Ok(ActiveIndexLocation::Empty) = resolve_active_index_location(index_dir) {
        return SemanticStatusReport {
            enabled,
            state: if enabled { "empty" } else { "disabled" }.to_string(),
            files_indexed: 0,
            chunks_indexed: 0,
            index_bytes: 0,
            simd_backend: simd_backend_name(),
        };
    }
    if let Some(report) = try_manifest_status(index_dir, enabled) {
        return report;
    }
    match MmapVectorIndex::open_mmap(index_dir) {
        Ok(idx) => idx.status_report(enabled, idx.index_bytes()),
        Err(_) => {
            let index_bytes = resolve_active_index_info(index_dir)
                .and_then(|info| std::fs::metadata(&info.vectors_path).ok())
                .map(|m| m.len())
                .unwrap_or(0);
            SemanticStatusReport {
                enabled,
                state: if enabled { "empty" } else { "disabled" }.to_string(),
                files_indexed: 0,
                chunks_indexed: 0,
                index_bytes,
                simd_backend: simd_backend_name(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_walk::DIR_CACHE_TTL;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-sem-{label}-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn avx2_and_scalar_cosine_similarity_agree_on_non_aligned_dims() {
        let a: Vec<f32> = (0..773).map(|i| ((i * 7) % 19) as f32 * 0.1).collect();
        let b: Vec<f32> = (0..773).map(|i| ((i * 11) % 23) as f32 * 0.1).collect();
        let simd = cosine_similarity_f32(&a, &b);
        let scalar = cosine_similarity_scalar(&a, &b);
        assert!((simd - scalar).abs() < 1e-5, "simd={simd}, scalar={scalar}");
    }

    #[test]
    fn mmap_vector_index_write_open_and_search_roundtrip() {
        let dir = temp_dir("mmap");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-11-21.md"),
            "Rust memory mapped vector search\nCoffee and croissants\n",
        )
        .unwrap();

        let stats = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(stats.files, 1);
        assert_eq!(stats.chunks, 2);

        let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        let q = embed_local_hash("vector search", idx.dim());
        let hits = idx.search(&q, 1);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].matches[0].text.contains("vector search"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn opens_and_searches_go_v1_semindex_fixture() {
        let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("evals")
            .join("fixtures")
            .join("semindex");
        let idx = MmapVectorIndex::open_mmap(&fixture_dir).expect("open Go v1 MDSV fixture");
        assert_eq!(idx.dim(), 4);
        assert_eq!(idx.len(), 3);
        assert_eq!(idx.unique_files(), 2);
        let hits = idx.search(&[1.0, 0.0, 0.0, 0.0], 1);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_name, "2026-09-17.md");
        assert!(hits[0].matches[0].text.contains("Batch upload"));

        let st = semantic_status(&fixture_dir, true);
        assert_eq!(st.state, "ready");
        assert_eq!(st.files_indexed, 2);
        assert_eq!(st.chunks_indexed, 3);
        assert_eq!(st.index_bytes, 64);
    }

    #[test]
    fn zero_copy_search_matches_vector_at_across_aligned_and_non_aligned_dims() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<MmapVectorIndex>();

        for dim in [5usize, 64, 773] {
            let dir = temp_dir(&format!("parity-{dim}"));
            let count = 12usize;
            let mut chunks = Vec::with_capacity(count);
            let mut vectors = Vec::with_capacity(count * dim);
            for i in 0..count {
                chunks.push(SemanticChunkMeta {
                    file_path: format!("/notes/file_{}.md", i % 4),
                    file_name: format!("file_{}.md", i % 4),
                    line: i + 1,
                    text: format!("chunk {i} dim {dim}"),
                });
                for d in 0..dim {
                    vectors.push((((i * 13 + d * 7) % 29) as f32 - 14.0) * 0.1);
                }
            }
            MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();

            let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
            assert_eq!(idx.unique_files(), 4);
            assert!(idx.vectors_as_slice().is_some());

            let query: Vec<f32> = (0..dim)
                .map(|d| (((d * 11) % 23) as f32 - 11.0) * 0.1)
                .collect();
            let hits = idx.search(&query, count);

            let mut expected: Vec<(usize, f32)> = (0..count)
                .map(|i| (i, cosine_similarity_f32(&query, &idx.vector_at(i))))
                .filter(|&(_, s)| s > 0.001)
                .collect();
            expected.sort_by(|a, b| b.1.total_cmp(&a.1));

            assert_eq!(hits.len(), expected.len(), "dim={dim}");
            for (hit, (exp_idx, exp_score)) in hits.iter().zip(expected.iter()) {
                assert_eq!(hit.matches[0].line, chunks[*exp_idx].line);
                let got_score = hit.matches[0].score.unwrap() as f32;
                assert!(
                    (got_score - *exp_score).abs() < 1e-6,
                    "dim={dim} got={got_score} exp={exp_score}"
                );
            }

            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn semantic_status_uses_manifest_fast_path_and_falls_back_when_inconsistent() {
        let dir = temp_dir("manifest-status");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: "/scraps/a.md".to_string(),
                file_name: "a.md".to_string(),
                line: 1,
                text: "alpha".to_string(),
            },
            SemanticChunkMeta {
                file_path: "/scraps/b.md".to_string(),
                file_name: "b.md".to_string(),
                line: 2,
                text: "beta".to_string(),
            },
        ];
        let vectors = vec![1.0, 0.0, 0.0, 1.0];
        MmapVectorIndex::write_atomic(&dir, 2, &chunks, &vectors).unwrap();

        // Fast path: manifest.json matches vectors.bin + chunks.jsonl in active generation.
        let active = resolve_active_index_info(&dir).expect("active generation");
        assert!(active.generation.is_some());
        let fast = semantic_status(&dir, true);
        assert_eq!(fast.state, "ready");
        assert_eq!(fast.files_indexed, 2);
        assert_eq!(fast.chunks_indexed, 2);
        assert_eq!(fast.index_bytes, (HEADER_LEN + vectors.len() * 4) as u64);

        // Inconsistent manifest (wrong vecs count) in active generation: rejected by open_mmap.
        std::fs::write(
            &active.manifest_path,
            r#"{"version":1,"dim":2,"vecs":999,"files":{}}"#,
        )
        .unwrap();
        let bad_manifest = semantic_status(&dir, true);
        assert_eq!(bad_manifest.state, "empty");

        // Legacy flat layout without manifest.json: falls back to open_mmap cleanly.
        let legacy_dir = temp_dir("status-legacy-no-manifest");
        std::fs::copy(&active.vectors_path, legacy_dir.join("vectors.bin")).unwrap();
        std::fs::copy(&active.chunks_path, legacy_dir.join("chunks.jsonl")).unwrap();
        let no_manifest = semantic_status(&legacy_dir, true);
        assert_eq!(no_manifest.state, "ready");
        assert_eq!(no_manifest.files_indexed, 2);
        assert_eq!(no_manifest.chunks_indexed, 2);

        let _ = std::fs::remove_dir_all(legacy_dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn embed_local_hash_matches_reference_bit_for_bit() {
        fn reference_embed(text: &str, dim: usize) -> Vec<f32> {
            let mut vec = vec![0.0f32; dim];
            let hash_bytes = |bytes: &[u8]| -> usize {
                let mut h = 2166136261u32;
                for &b in bytes {
                    h ^= b as u32;
                    h = h.wrapping_mul(16777619);
                }
                (h as usize) % dim
            };
            for token in text.split_whitespace() {
                let lower = token.to_ascii_lowercase();
                vec[hash_bytes(lower.as_bytes())] += 1.0;
                let chars: Vec<char> = lower.chars().collect();
                for w in 2..=3 {
                    if chars.len() >= w {
                        for win in chars.windows(w) {
                            let s: String = win.iter().collect();
                            vec[hash_bytes(s.as_bytes())] += 0.7;
                        }
                    }
                }
            }
            let norm: f32 = vec.iter().map(|x| x * x).sum::<f32>().sqrt();
            if norm > 1e-12 {
                for x in &mut vec {
                    *x /= norm;
                }
            }
            vec
        }

        let cases = [
            "",
            "   \t\n  ",
            "Rust AVX2 Memory-Mapped Vector Search 2026",
            "日本語のセマンティック検索と増分インデックス更新テスト",
            "中文繁體與簡體混合測試 CJK Tokenization",
            "Emoji 🚀✨🎉🔥 mixed with ASCII & 日本語 🦀",
            "a ab abc ABCD",
            "supercalifragilisticexpialidocious_abcdefghijklmnopqrstuvwxyz_0123456789_日本語トークン",
        ];

        let mut reusable = vec![999.0f32; 64];
        for case in cases {
            let expected = reference_embed(case, 64);
            let got = embed_local_hash(case, 64);
            embed_local_hash_into(case, &mut reusable);
            let max_diff = expected
                .iter()
                .zip(got.iter())
                .map(|(a, b)| (a - b).abs())
                .fold(0.0f32, f32::max);
            assert_eq!(max_diff, 0.0, "embed_local_hash mismatch for {case:?}");
            assert_eq!(got, reusable, "embed_local_hash_into mismatch for {case:?}");
        }
    }

    #[test]
    fn incremental_update_noop_edit_delete_rebuild_and_fallback() {
        let dir = temp_dir("incremental");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        let file_a = scrap_dir.join("2026-11-20.md");
        let file_b = scrap_dir.join("2026-11-21.md");
        std::fs::write(&file_a, "Rust ownership model\nBorrow checker rules\n").unwrap();
        std::fs::write(&file_b, "Tokyo ramen guide\nShoyu broth notes\n").unwrap();

        // Cold build via update_local_semantic_index(rebuild = false) falls back to full rebuild.
        let cold = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(cold.files, 2);
        assert_eq!(cold.files_changed, 2);
        assert_eq!(cold.files_removed, 0);
        assert_eq!(cold.chunks, 4);
        assert_eq!(cold.embedded, 4);
        assert!(cold.rebuilt);

        // Verify manifest records size and mod_ns for each file inside active generation.
        let active_cold = resolve_active_index_info(&idx_dir).expect("active generation");
        assert!(active_cold.generation.is_some());
        let manifest_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&active_cold.manifest_path).unwrap()).unwrap();
        let files_obj = manifest_val["files"].as_object().unwrap();
        assert_eq!(files_obj.len(), 2);
        for entry in files_obj.values() {
            assert!(entry["size"].as_u64().unwrap() > 0);
            assert!(entry["mod_ns"].as_u64().is_some() || entry["mod_ns"].is_number());
            assert_eq!(entry["chunks"].as_u64().unwrap(), 2);
        }

        // 1. No-op update skips disk rewrite completely (same generation, same files).
        let vec_mtime_before = std::fs::metadata(&active_cold.vectors_path)
            .unwrap()
            .modified()
            .unwrap();
        let manifest_raw_before = std::fs::read(&active_cold.manifest_path).unwrap();
        let pointer_raw_before = std::fs::read(idx_dir.join(CURRENT_POINTER_FILE)).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));

        let noop = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(noop.files, 2);
        assert_eq!(noop.files_changed, 0);
        assert_eq!(noop.files_removed, 0);
        assert_eq!(noop.chunks, 4);
        assert_eq!(noop.embedded, 0);
        assert!(!noop.rebuilt);
        assert_eq!(
            resolve_active_index_info(&idx_dir).unwrap().generation,
            active_cold.generation
        );
        assert_eq!(
            std::fs::metadata(&active_cold.vectors_path)
                .unwrap()
                .modified()
                .unwrap(),
            vec_mtime_before
        );
        assert_eq!(
            std::fs::read(&active_cold.manifest_path).unwrap(),
            manifest_raw_before
        );
        assert_eq!(
            std::fs::read(idx_dir.join(CURRENT_POINTER_FILE)).unwrap(),
            pointer_raw_before
        );

        // 2. Single-file edit updates only that file.
        std::fs::write(
            &file_b,
            "Tokyo ramen guide updated\nMiso broth recipe\nExtra chashu topping\n",
        )
        .unwrap();
        let edited = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(edited.files, 2);
        assert_eq!(edited.files_changed, 1);
        assert_eq!(edited.files_removed, 0);
        assert_eq!(edited.chunks, 5);
        assert_eq!(edited.embedded, 3);
        assert!(!edited.rebuilt);

        {
            let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
            assert_eq!(idx.len(), 5);
            let hits = idx.search(&embed_local_hash("Extra chashu topping", 64), 1);
            assert!(hits[0].matches[0].text.contains("Extra chashu"));
            let hits_a = idx.search(&embed_local_hash("Borrow checker rules", 64), 1);
            assert!(hits_a[0].matches[0].text.contains("Borrow checker"));
        }

        // 3. File deletion drops stale chunks.
        std::fs::remove_file(&file_b).unwrap();
        let deleted = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(deleted.files, 1);
        assert_eq!(deleted.files_changed, 0);
        assert_eq!(deleted.files_removed, 1);
        assert_eq!(deleted.chunks, 2);
        assert_eq!(deleted.embedded, 0);
        assert!(!deleted.rebuilt);

        {
            let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
            assert_eq!(idx.len(), 2);
            assert_eq!(idx.unique_files(), 1);
            let hits = idx.search(&embed_local_hash("Extra chashu topping", 64), 5);
            assert!(hits
                .iter()
                .all(|h| !h.matches[0].text.contains("Extra chashu")));
        }

        // 4. Forced rebuild re-indexes all files.
        let forced = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(forced.files, 1);
        assert_eq!(forced.files_changed, 1);
        assert_eq!(forced.files_removed, 0);
        assert_eq!(forced.chunks, 2);
        assert_eq!(forced.embedded, 2);
        assert!(forced.rebuilt);

        // 5. Manifest lacking (size, mod_ns) triggers automatic full rebuild fallback.
        let active_forced = resolve_active_index_info(&idx_dir).expect("active generation");
        let legacy_manifest = serde_json::json!({
            "version": 1,
            "embedder": "local-hash",
            "dim": 64,
            "metas": 2,
            "vecs": 2,
            "files": {
                file_a.to_string_lossy().to_string(): { "chunks": 2 }
            },
            "updated": "2026-11-21T00:00:00Z"
        });
        std::fs::write(
            &active_forced.manifest_path,
            serde_json::to_vec(&legacy_manifest).unwrap(),
        )
        .unwrap();
        let fallback = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert!(fallback.rebuilt);
        assert_eq!(fallback.files_changed, 1);
        assert_eq!(fallback.embedded, 2);

        // 6. Empty-corpus transition clears current.json atomically and prunes generation dirs.
        std::fs::remove_file(&file_a).unwrap();
        let empty = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(empty.files, 0);
        assert_eq!(empty.files_changed, 0);
        assert_eq!(empty.files_removed, 1);
        assert_eq!(empty.chunks, 0);
        assert_eq!(empty.embedded, 0);
        assert!(resolve_active_index_info(&idx_dir).is_none());
        assert!(!idx_dir.join("vectors.bin").exists());
        assert!(!idx_dir.join("chunks.jsonl").exists());
        assert!(!idx_dir.join("manifest.json").exists());
        assert_eq!(semantic_status(&idx_dir, true).state, "empty");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_filtered_scores_only_allowed_files_before_limit_and_normalizes_paths() {
        let dir = temp_dir("search-filtered");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: r"C:\Notes\blocked_best.md".to_string(),
                file_name: "blocked_best.md".to_string(),
                line: 1,
                text: "perfect match in blocked file".to_string(),
            },
            SemanticChunkMeta {
                file_path: r"C:\Notes\allowed_second.md".to_string(),
                file_name: "allowed_second.md".to_string(),
                line: 2,
                text: "good match in allowed file".to_string(),
            },
            SemanticChunkMeta {
                file_path: r"C:\Notes\allowed_third.md".to_string(),
                file_name: "allowed_third.md".to_string(),
                line: 3,
                text: "weaker match in allowed file".to_string(),
            },
        ];
        // Query is [1, 0, 0, 0]: blocked_best has score 1.0, allowed_second has ~0.8, allowed_third has ~0.5.
        let vectors = vec![
            1.0, 0.0, 0.0, 0.0, // blocked_best
            0.8, 0.6, 0.0, 0.0, // allowed_second
            0.5, 0.866, 0.0, 0.0, // allowed_third
        ];
        MmapVectorIndex::write_atomic(&dir, 4, &chunks, &vectors).unwrap();

        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        let query = [1.0, 0.0, 0.0, 0.0];

        // Unfiltered limit=1 picks blocked_best.
        let unfiltered = idx.search(&query, 1);
        assert_eq!(unfiltered.len(), 1);
        assert_eq!(unfiltered[0].file_name, "blocked_best.md");

        // Filtered with forward-slash path excludes blocked_best BEFORE applying limit=1.
        let mut allowed = HashSet::new();
        allowed.insert(normalize_path_key_str("C:/Notes/allowed_second.md"));
        allowed.insert(normalize_path_key_str("C:/Notes/allowed_third.md"));
        let filtered = idx.search_filtered_normalized(&query, 1, &allowed);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].file_name, "allowed_second.md");

        // Empty allowed set returns empty results.
        let empty: HashSet<String> = HashSet::new();
        assert!(idx.search_filtered_normalized(&query, 5, &empty).is_empty());

        // Non-matching allowed set builds an all-false mask and returns empty immediately.
        let mut unmatched = HashSet::new();
        unmatched.insert(normalize_path_key_str(r"C:\Notes\does_not_exist.md"));
        assert!(idx
            .search_filtered_normalized(&query, 5, &unmatched)
            .is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_filtered_and_normalized_parity_case_and_empty_index() {
        let dir = temp_dir("search-filtered-parity");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: r"C:\Notes\Alpha.md".to_string(),
                file_name: "Alpha.md".to_string(),
                line: 1,
                text: "alpha chunk 1".to_string(),
            },
            SemanticChunkMeta {
                file_path: r"C:\Notes\Alpha.md".to_string(),
                file_name: "Alpha.md".to_string(),
                line: 10,
                text: "alpha chunk 2".to_string(),
            },
            SemanticChunkMeta {
                file_path: r"C:\Notes\Beta.md".to_string(),
                file_name: "Beta.md".to_string(),
                line: 1,
                text: "beta chunk 1".to_string(),
            },
        ];
        let vectors = vec![
            0.9, 0.435, 0.0, 0.0, // Alpha line 1
            0.7, 0.714, 0.0, 0.0, // Alpha line 10
            1.0, 0.0, 0.0, 0.0, // Beta line 1
        ];
        MmapVectorIndex::write_atomic(&dir, 4, &chunks, &vectors).unwrap();

        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        assert_eq!(idx.unique_files(), 2);
        assert_eq!(idx.unique_file_keys.len(), 2);
        assert_eq!(idx.chunk_file_ids.len(), 3);
        assert_eq!(idx.chunk_file_ids[0], idx.chunk_file_ids[1]);
        assert_ne!(idx.chunk_file_ids[0], idx.chunk_file_ids[2]);

        let query = [1.0, 0.0, 0.0, 0.0];

        // Normalized key matching with trailing slash and forward slashes.
        let raw_allowed: HashSet<String> = ["C:/Notes/Alpha.md/".to_string()].into_iter().collect();
        let norm_allowed: HashSet<String> = raw_allowed
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();
        let via_normalized = idx.search_filtered_normalized(&query, 5, &norm_allowed);
        assert_eq!(via_normalized.len(), 2);
        assert!(via_normalized.iter().all(|r| r.file_name == "Alpha.md"));
        assert_eq!(via_normalized[0].matches[0].line, 1);
        assert_eq!(via_normalized[1].matches[0].line, 10);

        // Case sensitivity matches normalize_path_key_str: case-insensitive on Windows, case-sensitive on Unix.
        let lower_raw: HashSet<String> = ["c:/notes/alpha.md".to_string()].into_iter().collect();
        let lower_norm: HashSet<String> = lower_raw
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();
        let case_normalized = idx.search_filtered_normalized(&query, 5, &lower_norm);
        #[cfg(windows)]
        {
            assert_eq!(case_normalized.len(), 2);
        }
        #[cfg(not(windows))]
        {
            assert!(case_normalized.is_empty());
        }

        // Empty index returns empty results safely.
        let empty_dir = temp_dir("search-filtered-empty");
        MmapVectorIndex::write_atomic(&empty_dir, 4, &[], &[]).unwrap();
        let empty_idx = MmapVectorIndex::open_mmap(&empty_dir).unwrap();
        assert_eq!(empty_idx.len(), 0);
        assert!(empty_idx
            .search_filtered_normalized(&query, 5, &norm_allowed)
            .is_empty());

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(empty_dir);
    }

    #[test]
    fn root_index_dir_and_needs_update_track_per_root_indexes() {
        let dir = temp_dir("per-root-dir");
        let data_dir = dir.join("data");
        let scrap_dir = dir.join("scraps");
        let ws_a = dir.join("workspace_a");
        let ws_b = dir.join("workspace_b");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&ws_a).unwrap();
        std::fs::create_dir_all(&ws_b).unwrap();

        assert_eq!(
            root_index_dir(&data_dir, &scrap_dir, &scrap_dir),
            data_dir.join("semindex")
        );
        let idx_a = root_index_dir(&data_dir, &scrap_dir, &ws_a);
        let idx_b = root_index_dir(&data_dir, &scrap_dir, &ws_b);
        assert!(idx_a.starts_with(data_dir.join("semindex").join("roots")));
        assert!(idx_b.starts_with(data_dir.join("semindex").join("roots")));
        assert_ne!(idx_a, idx_b);

        // Empty folder needs no update until a file exists.
        assert!(sync_local_semantic_index_if_stale(&ws_a, &idx_a, || {})
            .unwrap()
            .is_none());

        let note = ws_a.join("plan.md");
        std::fs::write(&note, "Rust vector search\n").unwrap();
        invalidate_semantic_freshness_cache(&ws_a);
        assert!(sync_local_semantic_index_if_stale(&ws_a, &idx_a, || {})
            .unwrap()
            .is_some());

        invalidate_semantic_freshness_cache(&ws_a);
        assert!(sync_local_semantic_index_if_stale(&ws_a, &idx_a, || {})
            .unwrap()
            .is_none());

        // Editing the file marks the index stale again.
        std::fs::write(&note, "Rust vector search updated with more content\n").unwrap();
        invalidate_semantic_freshness_cache_for_path(&note);
        assert!(sync_local_semantic_index_if_stale(&ws_a, &idx_a, || {})
            .unwrap()
            .is_some());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_top_k_matches_cosine_parity_and_edge_limits() {
        for dim in [5usize, 64, 773] {
            let dir = temp_dir(&format!("topk-parity-{dim}"));
            let count = 32usize;
            let mut chunks = Vec::with_capacity(count);
            let mut vectors = Vec::with_capacity(count * dim);
            for i in 0..count {
                chunks.push(SemanticChunkMeta {
                    file_path: format!("/notes/f_{}.md", i % 5),
                    file_name: format!("f_{}.md", i % 5),
                    line: i + 1,
                    text: format!("chunk {i}"),
                });
                // Non-unit vectors with varying scales.
                let scale = ((i % 7) + 1) as f32 * 0.75;
                for d in 0..dim {
                    vectors.push((((i * 17 + d * 13) % 31) as f32 - 15.0) * 0.1 * scale);
                }
            }
            MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();
            let idx = MmapVectorIndex::open_mmap(&dir).unwrap();

            let query: Vec<f32> = (0..dim)
                .map(|d| (((d * 19 + 3) % 29) as f32 - 14.0) * 0.25)
                .collect();

            let mut expected: Vec<(usize, f32)> = (0..count)
                .map(|i| (i, cosine_similarity_f32(&query, &idx.vector_at(i))))
                .filter(|&(_, s)| s > 0.001)
                .collect();
            expected.sort_by(|a, b| b.1.total_cmp(&a.1));

            for limit in [0usize, 1, 5, count, usize::MAX] {
                let hits = idx.search(&query, limit);
                let exp_slice = &expected[..expected.len().min(limit.max(1))];
                assert_eq!(hits.len(), exp_slice.len(), "dim={dim} limit={limit}");
                for (hit, &(exp_idx, exp_score)) in hits.iter().zip(exp_slice.iter()) {
                    assert_eq!(hit.matches[0].line, chunks[exp_idx].line);
                    let got = hit.matches[0].score.unwrap() as f32;
                    assert_eq!(
                        got.to_bits(),
                        exp_score.to_bits(),
                        "dim={dim} limit={limit} idx={exp_idx} got={got} exp={exp_score}"
                    );
                }
            }

            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn search_tie_breaks_equal_scores_by_ascending_chunk_index() {
        let dir = temp_dir("tie-break");
        let dim = 16usize;
        let query = vec![1.0f32; dim];

        // Indices 1, 3, 4, 6 have identical unit direction as query (score == 1.0).
        // Index 0 has lower score, index 2 and 5 have mid equal scores.
        let mut chunks = Vec::new();
        let mut vectors = Vec::new();
        for i in 0..8usize {
            chunks.push(SemanticChunkMeta {
                file_path: format!("/notes/t_{i}.md"),
                file_name: format!("t_{i}.md"),
                line: i + 1,
                text: format!("tie chunk {i}"),
            });
            let mut v = vec![0.0f32; dim];
            match i {
                1 | 3 | 4 | 6 => v.fill(2.5), // identical score = 1.0
                2 | 5 => {
                    for x in v.iter_mut().take(8) {
                        *x = 1.0;
                    }
                }
                _ => {
                    v[0] = 1.0;
                }
            }
            vectors.extend_from_slice(&v);
        }

        MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();
        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();

        // Top 2 from the 4 tied 1.0 chunks must be indices 1 and 3 (lines 2 and 4).
        let top2 = idx.search(&query, 2);
        let lines2: Vec<usize> = top2.iter().map(|h| h.matches[0].line).collect();
        assert_eq!(lines2, vec![2, 4]);

        // Top 5 must be all four 1.0 chunks in ascending index order, then the first mid-tie (idx 2 -> line 3).
        let top5 = idx.search(&query, 5);
        let lines5: Vec<usize> = top5.iter().map(|h| h.matches[0].line).collect();
        assert_eq!(lines5, vec![2, 4, 5, 7, 3]);

        // Limit 0 returns 1 hit: the earliest tied chunk (idx 1 -> line 2).
        let top0 = idx.search(&query, 0);
        assert_eq!(top0.len(), 1);
        assert_eq!(top0[0].matches[0].line, 2);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_handles_zero_tiny_and_non_unit_vectors_without_nan() {
        let dir = temp_dir("zero-non-unit");
        let dim = 8usize;
        let chunks = vec![
            SemanticChunkMeta {
                file_path: "/notes/zero.md".to_string(),
                file_name: "zero.md".to_string(),
                line: 1,
                text: "zero vector".to_string(),
            },
            SemanticChunkMeta {
                file_path: "/notes/tiny.md".to_string(),
                file_name: "tiny.md".to_string(),
                line: 2,
                text: "tiny vector".to_string(),
            },
            SemanticChunkMeta {
                file_path: "/notes/small.md".to_string(),
                file_name: "small.md".to_string(),
                line: 3,
                text: "scaled 0.25".to_string(),
            },
            SemanticChunkMeta {
                file_path: "/notes/large.md".to_string(),
                file_name: "large.md".to_string(),
                line: 4,
                text: "scaled 500".to_string(),
            },
        ];
        let mut vectors = Vec::with_capacity(4 * dim);
        vectors.extend_from_slice(&[0.0f32; 8]); // zero norm
        vectors.extend_from_slice(&[1e-20f32; 8]); // tiny norm -> denom <= 1e-12
        vectors.extend_from_slice(&[0.25, 0.5, 0.75, 1.0, 0.0, 0.0, 0.0, 0.0]);
        vectors.extend_from_slice(&[500.0, 1000.0, 1500.0, 2000.0, 0.0, 0.0, 0.0, 0.0]);

        MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();
        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();

        // Zero query returns empty without NaN.
        assert!(idx.search(&[0.0f32; 8], 10).is_empty());

        // NaN query returns empty without NaN.
        let mut nan_query = [1.0f32; 8];
        nan_query[3] = f32::NAN;
        assert!(idx.search(&nan_query, 10).is_empty());

        // Non-unit query matches the two valid scaled vectors with equal cosine score (~1.0) and skips zero/tiny.
        let query = [10.0, 20.0, 30.0, 40.0, 0.0, 0.0, 0.0, 0.0];
        let hits = idx.search(&query, 10);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].matches[0].line, 3);
        assert_eq!(hits[1].matches[0].line, 4);
        for hit in &hits {
            let s = hit.matches[0].score.unwrap();
            assert!(!s.is_nan());
            assert!((s - 1.0).abs() < 1e-6, "expected ~1.0, got {s}");
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_legacy_sykisem1_and_rebuilds_in_mdsv_format() {
        let root = temp_dir("reject-legacy-sykisem1");
        let scrap_dir = root.join("scraps");
        let index_dir = root.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&index_dir).unwrap();
        std::fs::write(
            scrap_dir.join("note.md"),
            "# Legacy Recovery\nSemantic index should rebuild into MDSV.\n",
        )
        .unwrap();

        let dim = 4usize;
        let legacy_chunks = vec![SemanticChunkMeta {
            file_path: "/legacy/a.md".to_string(),
            file_name: "a.md".to_string(),
            line: 10,
            text: "legacy alpha".to_string(),
        }];
        let legacy_vectors: [f32; 4] = [0.0, 2.0, 0.0, 0.0];

        let mut bin = Vec::with_capacity(HEADER_LEN + legacy_vectors.len() * 4);
        bin.extend_from_slice(b"SYKISEM1");
        bin.extend_from_slice(&(dim as u32).to_le_bytes());
        bin.extend_from_slice(&(legacy_chunks.len() as u32).to_le_bytes());
        for v in legacy_vectors {
            bin.extend_from_slice(&v.to_le_bytes());
        }
        let vec_path = index_dir.join("vectors.bin");
        std::fs::write(&vec_path, &bin).unwrap();
        std::fs::write(
            index_dir.join("chunks.json"),
            serde_json::to_vec(&legacy_chunks).unwrap(),
        )
        .unwrap();

        let open_err = match MmapVectorIndex::open_mmap(&index_dir) {
            Ok(_) => panic!("open_mmap must reject SYKISEM1 header"),
            Err(err) => err,
        };
        assert_eq!(open_err, "invalid vectors.bin header");
        assert_eq!(
            read_vectors_header(&vec_path),
            Err("invalid vectors.bin header".to_string())
        );

        let status = semantic_status(&index_dir, true);
        assert_eq!(status.state, "empty");
        assert_eq!(status.files_indexed, 0);
        assert_eq!(status.chunks_indexed, 0);

        let stats = update_local_semantic_index(&scrap_dir, &index_dir, false)
            .expect("rebuild from legacy SYKISEM1");
        assert!(stats.rebuilt);
        assert_eq!(stats.files, 1);
        assert_eq!(stats.chunks, 2);

        let active_rebuilt = resolve_active_index_info(&index_dir).expect("active rebuilt gen");
        assert!(active_rebuilt.generation.is_some());
        let rebuilt_vec = std::fs::read(&active_rebuilt.vectors_path).unwrap();
        assert_eq!(&rebuilt_vec[..4], MAGIC_MDSV);
        assert!(active_rebuilt.chunks_path.exists());
        assert!(active_rebuilt.manifest_path.exists());

        let idx = MmapVectorIndex::open_mmap(&index_dir).expect("open rebuilt MDSV index");
        assert_eq!(idx.len(), 2);
        assert_eq!(idx.unique_files(), 1);

        let ready_status = semantic_status(&index_dir, true);
        assert_eq!(ready_status.state, "ready");
        assert_eq!(ready_status.files_indexed, 1);
        assert_eq!(ready_status.chunks_indexed, 2);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_search_50k_64d_top20 -- --ignored --nocapture"]
    fn bench_search_50k_64d_top20() {
        let dir = temp_dir("bench-50k");
        let count = 50_000usize;
        let dim = 64usize;
        let mut chunks = Vec::with_capacity(count);
        let mut vectors = vec![0.0f32; count * dim];
        let mut chars_buf = Vec::new();
        for i in 0..count {
            let text = format!(
                "note chunk {} rust memory mapped semantic search vector index topic {}",
                i,
                i % 97
            );
            embed_local_hash_with_scratch(
                &text,
                &mut vectors[i * dim..(i + 1) * dim],
                &mut chars_buf,
            );
            chunks.push(SemanticChunkMeta {
                file_path: format!("/notes/file_{}.md", i % 200),
                file_name: format!("file_{}.md", i % 200),
                line: (i % 500) + 1,
                text,
            });
        }
        MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();

        let t_open = std::time::Instant::now();
        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

        let query = embed_local_hash("rust semantic search vector index topic 42", dim);

        // Warmup
        for _ in 0..5 {
            let hits = idx.search(&query, 20);
            assert_eq!(hits.len(), 20);
        }

        let iters = 50usize;
        let mut samples_ms = Vec::with_capacity(iters);
        for _ in 0..iters {
            let t0 = std::time::Instant::now();
            let hits = idx.search(&query, 20);
            samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(hits);
        }
        samples_ms.sort_by(|a, b| a.total_cmp(b));
        let median_ms = samples_ms[iters / 2];
        let mean_ms = samples_ms.iter().sum::<f64>() / (iters as f64);
        let min_ms = samples_ms[0];
        println!(
            "bench_search_50k_64d_top20 [backend={}]: open={open_ms:.3}ms median={median_ms:.3}ms mean={mean_ms:.3}ms min={min_ms:.3}ms",
            simd_backend_name()
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual benchmark: cargo test -p syki-core --release bench_workspace_semantic_freshness_with_build_dirs -- --ignored --nocapture"]
    fn bench_workspace_semantic_freshness_with_build_dirs() {
        let dir = temp_dir("bench-ws-freshness");
        let ws_dir = dir.join("workspace");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(ws_dir.join("docs")).unwrap();

        // Real markdown notes in workspace.
        for i in 0..24 {
            std::fs::write(
                ws_dir.join("docs").join(format!("note_{i:02}.md")),
                format!("# Note {i}\nRust semantic search benchmark document {i}\n"),
            )
            .unwrap();
        }
        // Large build/dependency directories mimicking a Rust + frontend repo.
        for build_root in ["target", "dist", "build", "node_modules"] {
            for sub in 0..10 {
                let sub_dir = ws_dir.join(build_root).join(format!("pkg_{sub:02}"));
                std::fs::create_dir_all(&sub_dir).unwrap();
                for f in 0..40 {
                    let ext = if f % 20 == 0 { "md" } else { "js" };
                    std::fs::write(
                        sub_dir.join(format!("artifact_{f:02}.{ext}")),
                        "generated build artifact content\n",
                    )
                    .unwrap();
                }
            }
        }

        // Cold query (index missing).
        let t_cold = std::time::Instant::now();
        sync_local_semantic_index_if_stale(&ws_dir, &idx_dir, || {}).unwrap();
        let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

        // Warm queries (unchanged workspace within 3s TTL, 10 iterations).
        let mut warm_samples = Vec::with_capacity(10);
        for _ in 0..10 {
            let t0 = std::time::Instant::now();
            sync_local_semantic_index_if_stale(&ws_dir, &idx_dir, || {}).unwrap();
            warm_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        warm_samples.sort_by(|a, b| a.total_cmp(b));
        let warm_median_ms = warm_samples[warm_samples.len() / 2];

        // Stale query (one markdown file edited + cache invalidated as saveFile does).
        let edited_note = ws_dir.join("docs").join("note_00.md");
        std::fs::write(
            &edited_note,
            "# Note 0\nRust semantic search benchmark updated document 0\n",
        )
        .unwrap();
        invalidate_semantic_freshness_cache_for_path(&edited_note);
        let t_stale = std::time::Instant::now();
        sync_local_semantic_index_if_stale(&ws_dir, &idx_dir, || {}).unwrap();
        let stale_ms = t_stale.elapsed().as_secs_f64() * 1000.0;

        println!(
            "bench_workspace_semantic_freshness_with_build_dirs [AFTER]: cold={cold_ms:.3}ms stale={stale_ms:.3}ms warm_median={warm_median_ms:.3}ms"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn collect_semindex_md_meta_prunes_build_and_dot_dirs_and_ignores_non_md_files() {
        let dir = temp_dir("prune-meta");
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();

        std::fs::write(dir.join("root.md"), "root markdown\n").unwrap();
        std::fs::write(docs.join("UPPER.MD"), "uppercase markdown\n").unwrap();
        std::fs::write(docs.join("ignore.txt"), "plain text\n").unwrap();
        std::fs::write(docs.join("ignore.rs"), "fn main() {}\n").unwrap();
        std::fs::write(docs.join("ignore.markdown"), "not .md extension\n").unwrap();

        for skip in ["target", "dist", "build", "node_modules", ".git", ".hidden"] {
            let skip_dir = dir.join(skip).join("nested");
            std::fs::create_dir_all(&skip_dir).unwrap();
            std::fs::write(skip_dir.join("skipped.md"), "must be pruned\n").unwrap();
            std::fs::write(skip_dir.join("artifact.o"), "binary\n").unwrap();
        }

        let mut scanned = Vec::new();
        let mut dir_mtimes = Vec::new();
        collect_semindex_md_meta_with_dirs(&dir, &mut scanned, &mut dir_mtimes);

        let file_names: HashSet<String> = scanned
            .iter()
            .filter_map(|f| f.path.file_name().and_then(|n| n.to_str()))
            .map(|s| s.to_string())
            .collect();
        assert_eq!(file_names.len(), 2);
        assert!(file_names.contains("root.md"));
        assert!(file_names.contains("UPPER.MD"));

        // Only root and docs should be in tracked dir_mtimes; pruned directories must be absent.
        let tracked_dirs: HashSet<PathBuf> = dir_mtimes.into_iter().map(|(p, _)| p).collect();
        assert_eq!(tracked_dirs.len(), 2);
        assert!(tracked_dirs.contains(&dir));
        assert!(tracked_dirs.contains(&docs));

        let _ = std::fs::remove_dir_all(dir);
    }

    static FRESHNESS_CACHE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn sync_local_semantic_index_if_stale_uses_ttl_cache_invalidation_and_dir_mtime_checks() {
        let _guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("sync-ttl");
        let ws = dir.join("ws");
        let sub = ws.join("notes");
        let idx = dir.join("idx");
        std::fs::create_dir_all(&sub).unwrap();

        let note_a = sub.join("a.md");
        std::fs::write(&note_a, "initial alpha content\n").unwrap();

        // 1. Cold sync performs 1 walk and invokes before_write once.
        let mut evictions = 0usize;
        let cold = sync_local_semantic_index_if_stale(&ws, &idx, || {
            evictions += 1;
        })
        .unwrap();
        assert!(cold.is_some());
        assert_eq!(evictions, 1);
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 1);

        // 2. Warm repeat within 3s TTL performs 0 walks and 0 evictions.
        let warm = sync_local_semantic_index_if_stale(&ws, &idx, || {
            evictions += 1;
        })
        .unwrap();
        assert!(warm.is_none());
        assert_eq!(evictions, 1);
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 1);

        // 3. In-place edit + invalidate_semantic_freshness_cache_for_path triggers 1 walk & 1 eviction.
        std::fs::write(&note_a, "updated beta content with more bytes\n").unwrap();
        invalidate_semantic_freshness_cache_for_path(&note_a);
        let stale = sync_local_semantic_index_if_stale(&ws, &idx, || {
            evictions += 1;
        })
        .unwrap();
        assert!(stale.is_some());
        assert_eq!(stale.unwrap().files_changed, 1);
        assert_eq!(evictions, 2);
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 2);

        // 4. Expired TTL with unchanged files rescans once, sees no changes, and does NOT invoke before_write.
        let cache_key = freshness_cache_key(&ws, &idx);
        {
            let mut guard = semantic_freshness_cache().write().unwrap();
            let entry = guard.get_mut(&cache_key).unwrap();
            entry.last_scan = Instant::now() - DIR_CACHE_TTL - Duration::from_secs(1);
        }
        let expired_clean = sync_local_semantic_index_if_stale(&ws, &idx, || {
            evictions += 1;
        })
        .unwrap();
        assert!(expired_clean.is_none());
        assert_eq!(
            evictions, 2,
            "unchanged rescan after TTL expiry must not evict cached mmap"
        );
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 3);

        // 5. External directory change (new .md file added) is detected via dir mtime or TTL expiry.
        // Force a distinct directory mtime by creating a file after a brief pause or backdating dir_mtime.
        let note_b = sub.join("b.md");
        std::fs::write(&note_b, "external gamma note\n").unwrap();
        {
            let mut guard = semantic_freshness_cache().write().unwrap();
            let entry = guard.get_mut(&cache_key).unwrap();
            // Simulate a distinct directory mtime even on coarse filesystem timestamp granularity.
            for (_, mtime) in &mut entry.dir_mtimes {
                *mtime = mtime.saturating_sub(1);
            }
        }
        let external = sync_local_semantic_index_if_stale(&ws, &idx, || {
            evictions += 1;
        })
        .unwrap();
        assert!(external.is_some());
        assert_eq!(external.unwrap().files, 2);
        assert_eq!(evictions, 3);
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 4);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_search_filtered_50k_64d_top20 -- --ignored --nocapture"]
    fn bench_search_filtered_50k_64d_top20() {
        let dir = temp_dir("bench-filtered-50k");
        let count = 50_000usize;
        let dim = 64usize;
        let mut chunks = Vec::with_capacity(count);
        let mut vectors = vec![0.0f32; count * dim];
        let mut chars_buf = Vec::new();
        for i in 0..count {
            let text = format!(
                "note chunk {} rust memory mapped semantic search vector index topic {}",
                i,
                i % 97
            );
            embed_local_hash_with_scratch(
                &text,
                &mut vectors[i * dim..(i + 1) * dim],
                &mut chars_buf,
            );
            chunks.push(SemanticChunkMeta {
                file_path: format!(r"C:\Notes\Workspace\file_{}.md", i % 200),
                file_name: format!("file_{}.md", i % 200),
                line: (i % 500) + 1,
                text,
            });
        }
        MmapVectorIndex::write_atomic(&dir, dim, &chunks, &vectors).unwrap();

        let t_open = std::time::Instant::now();
        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

        let query = embed_local_hash("rust semantic search vector index topic 42", dim);
        let allowed_raw: HashSet<String> = (0..50)
            .map(|i| format!(r"C:\Notes\Workspace\file_{i}.md"))
            .collect();
        let allowed_norm: HashSet<String> = allowed_raw
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();

        // Warmup
        for _ in 0..5 {
            let hits_norm = idx.search_filtered_normalized(&query, 20, &allowed_norm);
            assert_eq!(hits_norm.len(), 20);
        }

        let iters = 50usize;
        let mut samples_norm_ms = Vec::with_capacity(iters);
        for _ in 0..iters {
            let t1 = std::time::Instant::now();
            let hits_norm = idx.search_filtered_normalized(&query, 20, &allowed_norm);
            samples_norm_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(hits_norm);
        }
        samples_norm_ms.sort_by(|a, b| a.total_cmp(b));
        let norm_median_ms = samples_norm_ms[iters / 2];
        let norm_mean_ms = samples_norm_ms.iter().sum::<f64>() / (iters as f64);
        let norm_min_ms = samples_norm_ms[0];
        println!(
            "bench_search_filtered_50k_64d_top20 [backend={}]: open={open_ms:.3}ms filtered_normalized(median={norm_median_ms:.3}ms mean={norm_mean_ms:.3}ms min={norm_min_ms:.3}ms)",
            simd_backend_name()
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn raw_retention_incremental_matches_clean_rebuild_across_edits_deletes_special_json_and_corruption(
    ) {
        let dir = temp_dir("raw-retention");
        let scrap_dir = dir.join("scraps");
        let inc_idx = dir.join("semindex-inc");
        let clean_idx = dir.join("semindex-clean");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        let note_special = scrap_dir.join("01_special.md");
        let note_edit_a = scrap_dir.join("02_edit_a.md");
        let note_edit_b = scrap_dir.join("03_edit_b.md");
        let note_delete = scrap_dir.join("04_delete.md");
        let note_empty = scrap_dir.join("05_empty.md");

        // Special JSON characters including quotes, backslashes, trailing ,"v":99} lookalikes, CJK, and emoji.
        let special_body = concat!(
            "He said \"hello \\\"world\\\"\" with C:\\Users\\test\\path\n",
            "Tricky suffix text ,\"v\":999} and {\"v\":123} inside text\n",
            "日本語テスト 🚀 tab\there and unicode escapes \\u0041\n",
        );
        std::fs::write(&note_special, special_body).unwrap();
        std::fs::write(&note_edit_a, "Alpha original line one\nAlpha line two\n").unwrap();
        std::fs::write(&note_edit_b, "Beta original line one\n").unwrap();
        std::fs::write(&note_delete, "To be deleted chunk\nSecond deleted line\n").unwrap();
        std::fs::write(&note_empty, "\n---\n   \n").unwrap();

        // 1. Initial cold build.
        let cold = update_local_semantic_index(&scrap_dir, &inc_idx, false).unwrap();
        assert!(cold.rebuilt);
        assert_eq!(cold.files, 5);
        assert_eq!(cold.chunks, 8);

        // 2. Multi-file parallel edit + deletion (retaining 01_special.md and 05_empty.md raw).
        std::fs::write(
            &note_edit_a,
            "Alpha updated parallel line one\nAlpha updated line two\nAlpha line three\n",
        )
        .unwrap();
        std::fs::write(
            &note_edit_b,
            "Beta updated parallel line one\nBeta added line two\n",
        )
        .unwrap();
        std::fs::remove_file(&note_delete).unwrap();

        let inc_stats = update_local_semantic_index(&scrap_dir, &inc_idx, false).unwrap();
        assert!(!inc_stats.rebuilt);
        assert_eq!(inc_stats.files, 4);
        assert_eq!(inc_stats.files_changed, 2);
        assert_eq!(inc_stats.files_removed, 1);
        assert_eq!(inc_stats.chunks, 8);
        assert_eq!(inc_stats.embedded, 5);

        // Compare incremental output byte-for-byte against a clean rebuild.
        let clean_stats = update_local_semantic_index(&scrap_dir, &clean_idx, true).unwrap();
        assert!(clean_stats.rebuilt);
        assert_eq!(clean_stats.chunks, inc_stats.chunks);

        let inc_active = resolve_active_index_info(&inc_idx).expect("inc active");
        let clean_active = resolve_active_index_info(&clean_idx).expect("clean active");
        assert_eq!(
            std::fs::read(&inc_active.vectors_path).unwrap(),
            std::fs::read(&clean_active.vectors_path).unwrap(),
            "vectors.bin from raw-retention incremental update must match clean rebuild byte-for-byte"
        );
        assert_eq!(
            std::fs::read(&inc_active.chunks_path).unwrap(),
            std::fs::read(&clean_active.chunks_path).unwrap(),
            "chunks.jsonl from raw-retention incremental update must match clean rebuild byte-for-byte"
        );

        // Verify search results and special JSON text round-trip identically.
        {
            let idx_i = MmapVectorIndex::open_mmap(&inc_idx).unwrap();
            let idx_c = MmapVectorIndex::open_mmap(&clean_idx).unwrap();
            for query_text in [
                "Tricky suffix text",
                "日本語テスト",
                "Alpha updated parallel",
                "Beta added line",
            ] {
                let q = embed_local_hash(query_text, 64);
                assert_eq!(idx_i.search(&q, 5), idx_c.search(&q, 5));
            }
            assert!((0..idx_i.len()).any(|i| idx_i
                .parse_chunk_meta(i)
                .is_some_and(|c| c.text.contains("Tricky suffix text ,\"v\":999}"))));
        }

        // 3. Repeated multi-file parallel rebuilds produce deterministic chunk order and vectors.
        let parallel_idx_2 = dir.join("semindex-parallel-2");
        update_local_semantic_index(&scrap_dir, &parallel_idx_2, true).unwrap();
        let parallel_active = resolve_active_index_info(&parallel_idx_2).expect("parallel active");
        assert_eq!(
            std::fs::read(&clean_active.vectors_path).unwrap(),
            std::fs::read(&parallel_active.vectors_path).unwrap()
        );
        assert_eq!(
            std::fs::read(&clean_active.chunks_path).unwrap(),
            std::fs::read(&parallel_active.chunks_path).unwrap()
        );

        // 4. Corrupted chunks.jsonl (same byte length so manifest metas_bytes still matches)
        // triggers automatic fallback to full rebuild.
        let orig_jsonl = std::fs::read(&inc_active.chunks_path).unwrap();
        let corrupt_jsonl = vec![b'X'; orig_jsonl.len()];
        std::fs::write(&inc_active.chunks_path, &corrupt_jsonl).unwrap();
        // Edit one file so incremental path attempts to retain the unchanged files.
        std::fs::write(&note_edit_b, "Beta after corruption recovery\n").unwrap();
        let recovered = update_local_semantic_index(&scrap_dir, &inc_idx, false).unwrap();
        assert!(
            recovered.rebuilt,
            "corrupted chunks.jsonl must trigger automatic full rebuild"
        );
        assert_eq!(recovered.files, 4);
        assert_eq!(recovered.files_changed, 4);
        assert_eq!(recovered.chunks, 7);

        {
            let idx_recovered = MmapVectorIndex::open_mmap(&inc_idx).unwrap();
            assert_eq!(idx_recovered.len(), 7);
            let hits = idx_recovered.search(&embed_local_hash("corruption recovery", 64), 1);
            assert!(hits[0].matches[0].text.contains("corruption recovery"));
        }

        // 5. Row count mismatch between chunks.jsonl and vectors.bin (with metas_bytes removed
        // from manifest) also falls back to full rebuild.
        let recovered_active = resolve_active_index_info(&inc_idx).expect("recovered active");
        let mut manifest_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&recovered_active.manifest_path).unwrap())
                .unwrap();
        manifest_val.as_object_mut().unwrap().remove("metas_bytes");
        std::fs::write(
            &recovered_active.manifest_path,
            serde_json::to_vec(&manifest_val).unwrap(),
        )
        .unwrap();
        // Truncate chunks.jsonl to 1 line while vectors.bin still has 7 vectors.
        let valid_jsonl = std::fs::read_to_string(&recovered_active.chunks_path).unwrap();
        let first_line = valid_jsonl.lines().next().unwrap();
        std::fs::write(&recovered_active.chunks_path, format!("{first_line}\n")).unwrap();
        std::fs::write(&note_edit_b, "Beta after row-count mismatch recovery\n").unwrap();

        let mismatch_recovered = update_local_semantic_index(&scrap_dir, &inc_idx, false).unwrap();
        assert!(
            mismatch_recovered.rebuilt,
            "row count mismatch must trigger automatic full rebuild"
        );
        assert_eq!(mismatch_recovered.chunks, 7);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_incremental_update_50k_64d -- --ignored --nocapture"]
    fn bench_incremental_update_50k_64d() {
        let dir = temp_dir("bench-inc-50k");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        // Create 200 markdown files x 250 lines = 50,000 chunks (64-dim).
        let num_files = 200usize;
        let lines_per_file = 250usize;
        for f in 0..num_files {
            let mut body = String::with_capacity(lines_per_file * 80);
            for l in 0..lines_per_file {
                body.push_str(&format!(
                    "note file {f} line {l} rust memory mapped semantic search vector index topic {}\n",
                    (f * lines_per_file + l) % 97
                ));
            }
            std::fs::write(scrap_dir.join(format!("note_{f:03}.md")), body).unwrap();
        }

        // Initial cold build.
        let cold = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(cold.chunks, num_files * lines_per_file);

        // Measure baseline open_mmap + copy + full re-serialize cost on the 50k index.
        let mut baseline_samples_ms = Vec::with_capacity(5);
        for iter in 0..5usize {
            let t0 = std::time::Instant::now();
            let prev_idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
            let mut chunks = Vec::with_capacity(prev_idx.len());
            let mut vectors = Vec::with_capacity(prev_idx.len() * 64);
            for i in 0..prev_idx.len() {
                chunks.push(prev_idx.parse_chunk_meta(i).unwrap());
                vectors.extend_from_slice(prev_idx.vector_slice(i).unwrap());
            }
            drop(prev_idx);
            MmapVectorIndex::write_atomic(
                &dir.join(format!("baseline-out-{iter}")),
                64,
                &chunks,
                &vectors,
            )
            .unwrap();
            baseline_samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        baseline_samples_ms.sort_by(|a, b| a.total_cmp(b));
        let baseline_median_ms = baseline_samples_ms[baseline_samples_ms.len() / 2];

        // Measure raw-retention single-file incremental update across 5 edits.
        let target_file = scrap_dir.join("note_000.md");
        let mut raw_samples_ms = Vec::with_capacity(5);
        for iter in 0..5usize {
            let mut body = String::with_capacity(lines_per_file * 84);
            for l in 0..lines_per_file {
                body.push_str(&format!(
                    "note file 0 edited iter {iter} line {l} rust memory mapped semantic search topic {}\n",
                    l % 97
                ));
            }
            std::fs::write(&target_file, body).unwrap();

            let t0 = std::time::Instant::now();
            let stats = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            assert!(!stats.rebuilt);
            assert_eq!(stats.files_changed, 1);
            assert_eq!(stats.chunks, num_files * lines_per_file);
            raw_samples_ms.push(elapsed_ms);
        }
        raw_samples_ms.sort_by(|a, b| a.total_cmp(b));
        let raw_median_ms = raw_samples_ms[raw_samples_ms.len() / 2];
        let speedup = baseline_median_ms / raw_median_ms.max(0.001);

        println!(
            "bench_incremental_update_50k_64d: baseline_open_mmap_median={baseline_median_ms:.3}ms raw_retention_median={raw_median_ms:.3}ms speedup={speedup:.2}x"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lazy_span_open_handles_go_v1_missing_path_and_default_line() {
        let dir = temp_dir("lazy-go-v1");
        let vectors = vec![
            1.0f32, 0.0, 0.0, 0.0, // row 0: Go v1 without path and without line
            0.8, 0.6, 0.0, 0.0, // row 1: same rel, explicit line
            0.0, 1.0, 0.0, 0.0, // row 2: different rel, no path
        ];
        // Write valid MDSV header + vectors via write_atomic, then overwrite chunks.jsonl with Go v1 rows.
        let placeholder: Vec<SemanticChunkMeta> = (0..3)
            .map(|i| SemanticChunkMeta {
                file_path: format!("p{i}.md"),
                file_name: format!("p{i}.md"),
                line: 1,
                text: "x".to_string(),
            })
            .collect();
        MmapVectorIndex::write_atomic(&dir, 4, &placeholder, &vectors).unwrap();

        let active = resolve_active_index_info(&dir).expect("active generation");
        let go_v1_jsonl = concat!(
            "{\"rel\":\"2026-09-17.md\",\"text\":\"missing path and line\",\"v\":0}\n",
            "{\"rel\":\"2026-09-17.md\",\"line\":12,\"text\":\"second chunk same rel\",\"v\":1}\n",
            "{\"rel\":\"2026-09-15.md\",\"line\":4,\"text\":\"other file\",\"v\":2}\n",
        );
        std::fs::write(&active.chunks_path, go_v1_jsonl).unwrap();

        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        assert_eq!(idx.len(), 3);
        assert_eq!(idx.unique_files(), 2);
        assert_eq!(idx.unique_file_keys.len(), 2);
        assert_eq!(idx.chunk_file_ids, vec![0, 0, 1]);

        let hits = idx.search(&[1.0, 0.0, 0.0, 0.0], 2);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].file_path, "2026-09-17.md");
        assert_eq!(hits[0].file_name, "2026-09-17.md");
        assert_eq!(hits[0].matches[0].line, 1);
        assert_eq!(hits[0].matches[0].text, "missing path and line");
        assert_eq!(hits[1].matches[0].line, 12);

        let allowed: HashSet<String> = [normalize_path_key_str("2026-09-15.md")]
            .into_iter()
            .collect();
        let filtered = idx.search_filtered_normalized(&[0.5, 0.866, 0.0, 0.0], 5, &allowed);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].file_path, "2026-09-15.md");
        assert_eq!(filtered[0].matches[0].text, "other file");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lazy_span_open_handles_escaped_paths_slash_variants_and_non_contiguous_files() {
        let dir = temp_dir("lazy-escaped-noncontig");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: r#"C:\Notes\dir "quoted"\alpha.md"#.to_string(),
                file_name: "alpha.md".to_string(),
                line: 1,
                text: "alpha first".to_string(),
            },
            SemanticChunkMeta {
                file_path: r#"C:\Notes\dir "quoted"\alpha.md"#.to_string(),
                file_name: "alpha.md".to_string(),
                line: 2,
                text: "alpha second contiguous".to_string(),
            },
            SemanticChunkMeta {
                file_path: r"C:\Notes\日本語\beta.md".to_string(),
                file_name: "beta.md".to_string(),
                line: 5,
                text: "beta middle".to_string(),
            },
            // Same normalized file as chunks 0-1, but using forward slashes (distinct raw path).
            SemanticChunkMeta {
                file_path: r#"C:/Notes/dir "quoted"/alpha.md"#.to_string(),
                file_name: "alpha.md".to_string(),
                line: 9,
                text: "alpha slash variant non-contiguous".to_string(),
            },
            // Non-contiguous repeat of exact raw path from chunk 2.
            SemanticChunkMeta {
                file_path: r"C:\Notes\日本語\beta.md".to_string(),
                file_name: "beta.md".to_string(),
                line: 11,
                text: "beta non-contiguous repeat".to_string(),
            },
        ];
        let vectors = vec![
            0.95, 0.31, 0.0, 0.0, // 0: alpha backslash
            0.85, 0.52, 0.0, 0.0, // 1: alpha backslash contiguous
            1.00, 0.00, 0.0, 0.0, // 2: beta
            0.75, 0.66, 0.0, 0.0, // 3: alpha forward slash
            0.60, 0.80, 0.0, 0.0, // 4: beta non-contiguous
        ];
        MmapVectorIndex::write_atomic(&dir, 4, &chunks, &vectors).unwrap();

        let idx = MmapVectorIndex::open_mmap(&dir).unwrap();
        assert_eq!(idx.len(), 5);
        // 3 distinct raw paths (alpha backslash, beta, alpha forward slash)
        // but only 2 normalized unique_file_keys.
        assert_eq!(idx.unique_files(), 3);
        assert_eq!(idx.unique_file_keys.len(), 2);
        assert_eq!(idx.chunk_file_ids, vec![0, 0, 1, 0, 1]);

        let query = [1.0, 0.0, 0.0, 0.0];
        let allowed_alpha: HashSet<String> =
            [normalize_path_key_str(r#"C:/Notes/dir "quoted"/alpha.md"#)]
                .into_iter()
                .collect();
        let alpha_hits = idx.search_filtered_normalized(&query, 10, &allowed_alpha);
        assert_eq!(alpha_hits.len(), 3);
        assert_eq!(alpha_hits[0].matches[0].text, "alpha first");
        assert_eq!(alpha_hits[1].matches[0].text, "alpha second contiguous");
        assert_eq!(
            alpha_hits[2].matches[0].text,
            "alpha slash variant non-contiguous"
        );

        let allowed_beta: HashSet<String> = [normalize_path_key_str("C:/Notes/日本語/beta.md")]
            .into_iter()
            .collect();
        let beta_hits = idx.search_filtered_normalized(&query, 10, &allowed_beta);
        assert_eq!(beta_hits.len(), 2);
        assert_eq!(beta_hits[0].matches[0].text, "beta middle");
        assert_eq!(beta_hits[1].matches[0].text, "beta non-contiguous repeat");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lazy_span_open_rejects_corrupt_jsonl_lines() {
        let dir = temp_dir("lazy-corrupt");
        let chunks = vec![SemanticChunkMeta {
            file_path: "/notes/a.md".to_string(),
            file_name: "a.md".to_string(),
            line: 1,
            text: "valid".to_string(),
        }];
        let vectors = vec![1.0, 0.0, 0.0, 0.0];
        MmapVectorIndex::write_atomic(&dir, 4, &chunks, &vectors).unwrap();

        let active = resolve_active_index_info(&dir).expect("active generation");
        for bad in [
            "not-a-json-object\n",
            "{\"rel\":\"a.md\",\"path\":\"/notes/a.md\"\n",
            "{corrupt_fallback}\n",
            "[\"array\",\"not\",\"object\"]\n",
        ] {
            std::fs::write(&active.chunks_path, bad).unwrap();
            let err = MmapVectorIndex::open_mmap(&dir)
                .err()
                .expect("corrupt chunks.jsonl must fail open_mmap");
            assert!(
                err.contains("chunks.jsonl"),
                "unexpected error for {bad:?}: {err}"
            );
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_open_mmap_and_search_50k_64d -- --ignored --nocapture"]
    fn bench_open_mmap_and_search_50k_64d() {
        let dir = temp_dir("bench-open-search-50k");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        let num_files = 200usize;
        let lines_per_file = 250usize;
        for f in 0..num_files {
            let mut body = String::with_capacity(lines_per_file * 80);
            for l in 0..lines_per_file {
                body.push_str(&format!(
                    "note file {f} line {l} rust memory mapped semantic search vector index topic {}\n",
                    (f * lines_per_file + l) % 97
                ));
            }
            std::fs::write(scrap_dir.join(format!("note_{f:03}.md")), body).unwrap();
        }

        let cold = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(cold.chunks, num_files * lines_per_file);

        let query = embed_local_hash("rust memory mapped semantic search vector index", 64);
        let mut open_samples_ms = Vec::with_capacity(5);
        let mut search_samples_ms = Vec::with_capacity(5);
        for _ in 0..5usize {
            let t0 = std::time::Instant::now();
            let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
            let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(idx.len(), num_files * lines_per_file);
            assert_eq!(idx.unique_files(), num_files);

            let t1 = std::time::Instant::now();
            let hits = idx.search(&query, 20);
            let search_ms = t1.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(hits.len(), 20);

            open_samples_ms.push(open_ms);
            search_samples_ms.push(search_ms);
        }
        open_samples_ms.sort_by(|a, b| a.total_cmp(b));
        search_samples_ms.sort_by(|a, b| a.total_cmp(b));
        let open_median_ms = open_samples_ms[open_samples_ms.len() / 2];
        let search_median_ms = search_samples_ms[search_samples_ms.len() / 2];

        println!(
            "bench_open_mmap_and_search_50k_64d: open_mmap_median={open_median_ms:.3}ms search_top20_median={search_median_ms:.3}ms"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn open_mmap_validates_alignment_row_parity_trailing_lines_and_manifest_counts() {
        let dir = temp_dir("open-mmap-strict");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: "/notes/a.md".to_string(),
                file_name: "a.md".to_string(),
                line: 1,
                text: "alpha".to_string(),
            },
            SemanticChunkMeta {
                file_path: "/notes/b.md".to_string(),
                file_name: "b.md".to_string(),
                line: 2,
                text: "beta".to_string(),
            },
        ];
        let vectors = vec![1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        MmapVectorIndex::write_atomic(&dir, 4, &chunks, &vectors).unwrap();
        let active = resolve_active_index_info(&dir).expect("active generation");
        let orig_vec = std::fs::read(&active.vectors_path).unwrap();
        let orig_chunks = std::fs::read(&active.chunks_path).unwrap();
        let orig_manifest = std::fs::read(&active.manifest_path).unwrap();

        // 1. Unaligned MDSV payload bytes -> error.
        let mut unaligned = orig_vec.clone();
        unaligned.push(0xAA);
        std::fs::write(&active.vectors_path, &unaligned).unwrap();
        let err = MmapVectorIndex::open_mmap(&dir)
            .err()
            .expect("unaligned payload must fail");
        assert!(err.contains("unaligned"), "unexpected err: {err}");
        std::fs::write(&active.vectors_path, &orig_vec).unwrap();

        // 2. Fewer chunks.jsonl rows than vec_count -> error.
        let first_line = std::str::from_utf8(&orig_chunks)
            .unwrap()
            .lines()
            .next()
            .unwrap();
        std::fs::write(&active.chunks_path, format!("{first_line}\n")).unwrap();
        let err = MmapVectorIndex::open_mmap(&dir)
            .err()
            .expect("fewer chunks rows must fail");
        assert!(err.contains("row count"), "unexpected err: {err}");

        // 3. Trailing non-blank line beyond vec_count -> error.
        let mut with_extra = orig_chunks.clone();
        with_extra.extend_from_slice(
            b"{\"rel\":\"c.md\",\"path\":\"/notes/c.md\",\"line\":3,\"text\":\"extra\",\"v\":2}\n",
        );
        std::fs::write(&active.chunks_path, &with_extra).unwrap();
        let err = MmapVectorIndex::open_mmap(&dir)
            .err()
            .expect("trailing non-blank line must fail");
        assert!(err.contains("exceeds"), "unexpected err: {err}");
        std::fs::write(&active.chunks_path, &orig_chunks).unwrap();

        // 4. manifest.json vecs mismatch -> error.
        std::fs::write(
            &active.manifest_path,
            r#"{"version":1,"dim":4,"vecs":1,"metas":2,"files":{}}"#,
        )
        .unwrap();
        let err = MmapVectorIndex::open_mmap(&dir)
            .err()
            .expect("manifest vecs mismatch must fail");
        assert!(err.contains("manifest.json vecs"), "unexpected err: {err}");

        // 5. manifest.json metas mismatch -> error.
        std::fs::write(
            &active.manifest_path,
            r#"{"version":1,"dim":4,"vecs":2,"metas":3,"files":{}}"#,
        )
        .unwrap();
        let err = MmapVectorIndex::open_mmap(&dir)
            .err()
            .expect("manifest metas mismatch must fail");
        assert!(err.contains("manifest.json metas"), "unexpected err: {err}");

        // 6. Restore valid manifest -> opens cleanly.
        std::fs::write(&active.manifest_path, &orig_manifest).unwrap();
        let ok = MmapVectorIndex::open_mmap(&dir).expect("valid index must open");
        assert_eq!(ok.len(), 2);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_flat_index_migrates_to_versioned_generation_and_prunes_orphans() {
        let dir = temp_dir("legacy-migrate-prune");
        let scrap_dir = dir.join("scraps");
        let data_dir = dir.join("data");
        let idx_dir = data_dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&idx_dir).unwrap();

        let note_a = scrap_dir.join("a.md");
        std::fs::write(&note_a, "Legacy flat alpha note\n").unwrap();

        // Build a valid index in a temp staging dir, then copy its files directly into idx_dir
        // without current.json to simulate a pre-upgrade legacy flat semindex directory.
        let staging = dir.join("staging");
        update_local_semantic_index(&scrap_dir, &staging, true).unwrap();
        let staged = resolve_active_index_info(&staging).unwrap();
        std::fs::copy(&staged.vectors_path, idx_dir.join("vectors.bin")).unwrap();
        std::fs::copy(&staged.chunks_path, idx_dir.join("chunks.jsonl")).unwrap();
        std::fs::copy(&staged.manifest_path, idx_dir.join("manifest.json")).unwrap();
        assert!(!idx_dir.join(CURRENT_POINTER_FILE).exists());

        // Legacy flat index opens and reports ready status without errors.
        let flat_info = resolve_active_index_info(&idx_dir).unwrap();
        assert!(flat_info.generation.is_none());
        let flat_idx = MmapVectorIndex::open_mmap(&idx_dir).expect("open legacy flat");
        assert_eq!(flat_idx.len(), 1);
        assert_eq!(semantic_status(&idx_dir, true).state, "ready");
        drop(flat_idx);

        // Simulate an interrupted write leaving an orphaned gen-* directory.
        let orphan_crash = idx_dir.join("gen-00000000000000000000000000000001-999-1");
        std::fs::create_dir_all(&orphan_crash).unwrap();
        std::fs::write(orphan_crash.join("vectors.bin"), b"partial").unwrap();

        // First incremental update migrates to current.json + gen-<id> and prunes orphan + flat files.
        let note_b = scrap_dir.join("b.md");
        std::fs::write(&note_b, "Migrated beta note\n").unwrap();
        let stats = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert!(!stats.rebuilt);
        assert_eq!(stats.files, 2);
        assert!(idx_dir.join(CURRENT_POINTER_FILE).exists());
        assert!(!orphan_crash.exists(), "orphaned gen dir must be pruned");
        assert!(!idx_dir.join("vectors.bin").exists());
        assert!(!idx_dir.join("chunks.jsonl").exists());
        assert!(!idx_dir.join("manifest.json").exists());

        let migrated_info = resolve_active_index_info(&idx_dir).unwrap();
        assert!(migrated_info.generation.is_some());

        // Startup sweep removes orphaned gen-* dirs under both default and workspace roots.
        let default_orphan = idx_dir.join("gen-orphan-default");
        let ws_root_dir = idx_dir.join("roots").join("deadbeef");
        let ws_orphan = ws_root_dir.join("gen-orphan-ws");
        std::fs::create_dir_all(&default_orphan).unwrap();
        std::fs::create_dir_all(&ws_orphan).unwrap();

        prune_all_semantic_index_generations(&data_dir);
        assert!(!default_orphan.exists());
        assert!(!ws_orphan.exists());
        assert!(migrated_info.dir.exists(), "active generation must remain");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_readers_and_writers_have_zero_errors_and_zero_torn_reads() {
        use std::sync::atomic::AtomicBool;

        let dir = temp_dir("concurrent-rw");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        let note_a = scrap_dir.join("a.md");
        let note_b = scrap_dir.join("b.md");
        std::fs::write(&note_a, "ver0 alpha quantum lattice\n").unwrap();
        std::fs::write(&note_b, "ver0 beta neural compass\n").unwrap();
        update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();

        let done = Arc::new(AtomicBool::new(false));
        let errors = Arc::new(Mutex::new(Vec::<String>::new()));

        std::thread::scope(|s| {
            // 2 writer threads repeatedly mutating notes and updating the same index_dir.
            for writer_id in 0..2usize {
                let scrap_dir = scrap_dir.clone();
                let idx_dir = idx_dir.clone();
                let errors = Arc::clone(&errors);
                let note_path = if writer_id == 0 {
                    note_a.clone()
                } else {
                    note_b.clone()
                };
                s.spawn(move || {
                    for iter in 1..=15usize {
                        let body = format!(
                            "w{writer_id} iter{iter} quantum lattice line one\nw{writer_id} iter{iter} neural compass line two\n"
                        );
                        if let Err(e) = write_atomic_bytes(&note_path, body.as_bytes()) {
                            errors.lock().unwrap().push(format!("write note: {e}"));
                            break;
                        }
                        if let Err(e) =
                            update_local_semantic_index(&scrap_dir, &idx_dir, iter % 5 == 0)
                        {
                            errors.lock().unwrap().push(format!("update index: {e}"));
                            break;
                        }
                    }
                });
            }

            // 3 reader threads continuously opening mmap, searching, and holding handles across swaps.
            for _ in 0..3usize {
                let idx_dir = idx_dir.clone();
                let done = Arc::clone(&done);
                let errors = Arc::clone(&errors);
                s.spawn(move || {
                    let q = embed_local_hash("quantum lattice", 64);
                    while !done.load(AtomicOrdering::Relaxed) {
                        match MmapVectorIndex::open_mmap(&idx_dir) {
                            Ok(idx) => {
                                let hits = idx.search(&q, 4);
                                if hits.is_empty() {
                                    errors
                                        .lock()
                                        .unwrap()
                                        .push("empty hits from non-empty index".to_string());
                                    break;
                                }
                                // Keep mmap handle briefly to overlap with writer swaps.
                                std::thread::yield_now();
                            }
                            Err(e) => {
                                errors
                                    .lock()
                                    .unwrap()
                                    .push(format!("open_mmap failed: {e}"));
                                break;
                            }
                        }
                    }
                });
            }

            // Let writers finish, then signal readers to stop.
            std::thread::sleep(Duration::from_millis(50));
            done.store(true, AtomicOrdering::Relaxed);
        });

        let errs = errors.lock().unwrap();
        assert!(
            errs.is_empty(),
            "concurrent readers/writers must produce zero errors: {errs:?}"
        );

        // Final prune cleans up any generation whose deletion was deferred while mapped.
        prune_unreferenced_generations(&idx_dir);
        let gen_dirs: Vec<_> = std::fs::read_dir(&idx_dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(GENERATION_DIR_PREFIX))
            })
            .collect();
        assert_eq!(gen_dirs.len(), 1, "only active generation should remain");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unit_norm_fast_path_skips_compute_norms_and_matches_explicit_cosine_scores() {
        let dir = temp_dir("unit_norm_fast_path");
        let ws = dir.join("ws");
        let idx_dir = dir.join("idx");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(
            ws.join("alpha.md"),
            "# Rust\nZero-copy memory mapped vector search\nAsynchronous semantic refresh\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("beta.md"),
            "# Notes\nMatcha espresso calibration guide\nDedicated interactive search lane\n",
        )
        .unwrap();

        update_local_semantic_index(&ws, &idx_dir, true).unwrap();
        let fast_idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        assert!(
            fast_idx.uses_unit_norm_fast_path(),
            "local-hash index built by update_local_semantic_index must enable unit-norm fast path"
        );

        let query = embed_local_hash("memory mapped vector search", fast_idx.dim());
        let fast_hits = fast_idx.search(&query, 10);
        assert!(!fast_hits.is_empty());

        // Compare against explicit compute_norms() on the exact same mmap index.
        let mut explicit_idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        explicit_idx.norms = Some(explicit_idx.compute_norms());
        assert!(!explicit_idx.uses_unit_norm_fast_path());
        let explicit_hits = explicit_idx.search(&query, 10);
        assert_eq!(fast_hits.len(), explicit_hits.len());
        for (a, b) in fast_hits.iter().zip(explicit_hits.iter()) {
            assert_eq!(a.file_name, b.file_name);
            assert_eq!(a.matches[0].line, b.matches[0].line);
            let sa = a.matches[0].score.unwrap();
            let sb = b.matches[0].score.unwrap();
            assert!(
                (sa - sb).abs() < 1e-5,
                "unit-norm fast path score {sa} diverged from explicit norm score {sb}"
            );
        }

        // Incremental update preserving unit_norm: true must keep the fast path enabled.
        std::fs::write(
            ws.join("gamma.md"),
            "# Gamma\nIncremental update unit norm verification\n",
        )
        .unwrap();
        update_local_semantic_index(&ws, &idx_dir, false).unwrap();
        let inc_idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        assert!(
            inc_idx.uses_unit_norm_fast_path(),
            "incremental local-hash update must preserve unit-norm fast path"
        );

        // Non-unit-normalized vectors via write_atomic must NOT use the unit-norm fast path.
        let raw_idx_dir = dir.join("raw_idx");
        let chunks = vec![
            SemanticChunkMeta {
                file_path: "a.md".into(),
                file_name: "a.md".into(),
                line: 1,
                text: "scaled".into(),
            },
            SemanticChunkMeta {
                file_path: "b.md".into(),
                file_name: "b.md".into(),
                line: 1,
                text: "orthogonal".into(),
            },
        ];
        // Scaled non-unit vector [3.0, 4.0] (norm 5.0) and [0.0, 2.0] (norm 2.0).
        let vectors = vec![3.0f32, 4.0, 0.0, 2.0];
        MmapVectorIndex::write_atomic(&raw_idx_dir, 2, &chunks, &vectors).unwrap();
        let raw_idx = MmapVectorIndex::open_mmap(&raw_idx_dir).unwrap();
        assert!(
            !raw_idx.uses_unit_norm_fast_path(),
            "unverified write_atomic index must fall back to explicit compute_norms"
        );
        let raw_hits = raw_idx.search(&[3.0f32, 4.0], 2);
        assert_eq!(raw_hits.len(), 2);
        assert_eq!(raw_hits[0].file_name, "a.md");
        assert!(
            (raw_hits[0].matches[0].score.unwrap() - 1.0).abs() < 1e-5,
            "explicit norms must normalize non-unit vectors to cosine 1.0"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn inspect_local_semantic_index_status_reports_deltas_and_corruption() {
        let dir = temp_dir("status-diff");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let f1 = scrap_dir.join("2026-12-01.md");
        let f2 = scrap_dir.join("2026-12-02.md");
        std::fs::write(&f1, "First note about Rust indexing\n").unwrap();
        std::fs::write(&f2, "Second note about vector search\n").unwrap();

        // Unbuilt index: not corrupt, not existing, 2 new files.
        let unbuilt = inspect_local_semantic_index_status(&scrap_dir, &idx_dir);
        assert!(!unbuilt.exists);
        assert!(!unbuilt.corrupt);
        assert!(!unbuilt.rebuild_needed);
        assert_eq!(unbuilt.new_files, 2);

        // Built index: clean up-to-date state.
        update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        let clean = inspect_local_semantic_index_status(&scrap_dir, &idx_dir);
        assert_eq!(
            clean,
            SemanticIndexDiff {
                exists: true,
                corrupt: false,
                rebuild_needed: false,
                new_files: 0,
                changed_files: 0,
                removed_files: 0,
            }
        );

        // Add f3, edit f1 (different byte length), remove f2.
        std::fs::write(scrap_dir.join("2026-12-03.md"), "Third brand new note\n").unwrap();
        std::fs::write(
            &f1,
            "First note about Rust indexing with additional modified content\n",
        )
        .unwrap();
        std::fs::remove_file(&f2).unwrap();

        let delta = inspect_local_semantic_index_status(&scrap_dir, &idx_dir);
        assert!(delta.exists);
        assert!(!delta.corrupt);
        assert!(!delta.rebuild_needed);
        assert_eq!(delta.new_files, 1);
        assert_eq!(delta.changed_files, 1);
        assert_eq!(delta.removed_files, 1);

        // Corrupt vectors.bin in active generation.
        let active = resolve_active_index_info(&idx_dir).expect("active generation");
        std::fs::write(&active.vectors_path, b"BAD!").unwrap();
        let corrupt = inspect_local_semantic_index_status(&scrap_dir, &idx_dir);
        assert!(!corrupt.exists);
        assert!(corrupt.corrupt);
        assert!(corrupt.rebuild_needed);

        // Corrupt current.json pointer.
        std::fs::write(idx_dir.join(CURRENT_POINTER_FILE), b"{broken json").unwrap();
        let corrupt_ptr = inspect_local_semantic_index_status(&scrap_dir, &idx_dir);
        assert!(!corrupt_ptr.exists);
        assert!(corrupt_ptr.corrupt);
        assert!(corrupt_ptr.rebuild_needed);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn update_local_semantic_index_cancellation_preserves_previous_generation() {
        let dir = temp_dir("cancel-gen");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(scrap_dir.join("a.md"), "Initial indexed note\n").unwrap();

        update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        let gen_before = resolve_active_index_info(&idx_dir)
            .expect("gen before")
            .generation
            .expect("generation id");

        std::fs::write(scrap_dir.join("b.md"), "Second note to cancel\n").unwrap();
        let cancel = AtomicBool::new(true);
        let err = update_local_semantic_index_with_progress(
            &scrap_dir,
            &idx_dir,
            false,
            Some(&cancel),
            |_, _, _, _| {},
        )
        .unwrap_err();
        assert_eq!(err, SEMANTIC_CANCELLED_ERR);

        let gen_after = resolve_active_index_info(&idx_dir)
            .expect("gen after")
            .generation
            .expect("generation id");
        assert_eq!(
            gen_before, gen_after,
            "cancelled update must leave previous published generation intact"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn clear_semantic_freshness_cache_evicts_and_reloads_transparently() {
        let _guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("clear-freshness");
        let ws = dir.join("ws");
        let idx = dir.join("idx");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("note.md"), "Semantic freshness cache eviction\n").unwrap();

        let first = sync_local_semantic_index_if_stale(&ws, &idx, || {}).unwrap();
        assert!(first.is_some());
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 1);

        clear_semantic_freshness_cache();
        assert_eq!(
            semantic_freshness_scan_count(&ws, &idx),
            0,
            "clear_semantic_freshness_cache must remove cached entries"
        );
        if let Some(lock) = SEMANTIC_FRESHNESS_CACHE.get() {
            let map = lock.read().unwrap();
            assert!(map.is_empty());
            assert_eq!(map.capacity(), 0);
        }

        // Subsequent sync transparently rescans and repopulates freshness metadata.
        let reloaded = sync_local_semantic_index_if_stale(&ws, &idx, || {}).unwrap();
        assert!(reloaded.is_none());
        assert_eq!(semantic_freshness_scan_count(&ws, &idx), 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn chunk_span_validates_bounds_and_u32_overflow() {
        assert_eq!(std::mem::size_of::<ChunkSpan>(), 8);
        assert_eq!(std::mem::size_of::<RawRetainedChunk>(), 12);

        let buf = b"{\"text\":\"hello\"}\n";
        let span = ChunkSpan::from_range(0..16, buf.len()).expect("valid span");
        assert_eq!(span.slice(buf), Some(&buf[..16]));
        assert_eq!(span.slice(&buf[..10]), None);

        // Reversed and out-of-bounds ranges return clean errors.
        assert!(ChunkSpan::from_range(Range { start: 5, end: 4 }, 16).is_err());
        assert!(ChunkSpan::from_range(0..17, 16).is_err());

        // u32 overflow checks on 64-bit platforms.
        if usize::BITS > 32 {
            let over_u32 = (u32::MAX as usize) + 1;
            assert!(ChunkSpan::from_range(over_u32..over_u32 + 10, over_u32 + 10).is_err());
            assert!(ChunkSpan::from_range(0..over_u32, over_u32).is_err());
            assert!(ChunkSpan::from_range(
                (u32::MAX as usize - 4)..(u32::MAX as usize + 4),
                usize::MAX
            )
            .is_err());
        }

        // Saturating/overflowing slice guard returns None without panicking.
        let bad = ChunkSpan {
            start: u32::MAX,
            len: 10,
        };
        assert_eq!(bad.slice(buf), None);
    }

    #[test]
    fn open_mmap_handles_empty_chunks_jsonl_and_zero_byte_vectors_safely() {
        let dir = temp_dir("empty-mmap");
        let idx_dir = dir.join("semindex");

        // 1. Valid 0-chunk index (16-byte MDSV header + 0-byte chunks.jsonl) opens cleanly.
        MmapVectorIndex::write_atomic(&idx_dir, 4, &[], &[]).unwrap();
        let active = resolve_active_index_info(&idx_dir).unwrap();
        assert_eq!(std::fs::metadata(&active.chunks_path).unwrap().len(), 0);
        let idx = MmapVectorIndex::open_mmap(&idx_dir).expect("empty index must open");
        assert!(idx.is_empty());
        assert!(idx.chunks_mmap.is_none());
        assert_eq!(idx.parse_chunk_meta(0), None);
        assert!(idx.search(&[1.0, 0.0, 0.0, 0.0], 5).is_empty());
        drop(idx);

        // 2. Legacy flat empty index (without current.json) also opens cleanly.
        let legacy_dir = dir.join("legacy-empty");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::copy(&active.vectors_path, legacy_dir.join("vectors.bin")).unwrap();
        std::fs::write(legacy_dir.join("chunks.jsonl"), b"").unwrap();
        let legacy_idx = MmapVectorIndex::open_mmap(&legacy_dir).expect("legacy empty must open");
        assert!(legacy_idx.is_empty());
        assert!(legacy_idx.chunks_mmap.is_none());
        drop(legacy_idx);

        // 3. Zero-byte vectors.bin returns clean truncated-header error instead of OS mmap error.
        let corrupt_dir = dir.join("zero-vec");
        std::fs::create_dir_all(&corrupt_dir).unwrap();
        std::fs::write(corrupt_dir.join("vectors.bin"), b"").unwrap();
        std::fs::write(corrupt_dir.join("chunks.jsonl"), b"").unwrap();
        let err = MmapVectorIndex::open_mmap(&corrupt_dir)
            .err()
            .expect("zero-byte vectors.bin must fail");
        assert!(err.contains("truncated vectors.bin header"), "err={err}");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn incremental_refresh_drops_previous_maps_and_prunes_superseded_generation_cleanly() {
        let dir = temp_dir("inc-prune-clean");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        let note_a = scrap_dir.join("a.md");
        let note_b = scrap_dir.join("b.md");
        std::fs::write(&note_a, "Alpha note for incremental prune test\n").unwrap();
        std::fs::write(&note_b, "Beta note retained across refresh\n").unwrap();

        update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        let gen1 = resolve_active_index_info(&idx_dir).unwrap();
        assert!(gen1.dir.exists());

        // Incremental refresh edits note_a while retaining note_b via RawRetentionIndex.
        // Because RawRetentionIndex maps are dropped before prune_generations_keeping,
        // gen1 must already be removed immediately after update_local_semantic_index returns.
        std::fs::write(
            &note_a,
            "Alpha note updated with new content for generation two\n",
        )
        .unwrap();
        let stats = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert!(!stats.rebuilt);
        assert_eq!(stats.files_changed, 1);
        let gen2 = resolve_active_index_info(&idx_dir).unwrap();
        assert_ne!(gen1.generation, gen2.generation);
        assert!(
            !gen1.dir.exists(),
            "superseded generation must be pruned cleanly after dropping RawRetentionIndex maps"
        );
        assert!(gen2.dir.exists());

        // Hold an open MmapVectorIndex on gen2 while gen3 is published, then drop and prune.
        let held_gen2 = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        std::fs::write(&note_a, "Alpha note updated for generation three\n").unwrap();
        let stats3 = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert!(!stats3.rebuilt);
        let gen3 = resolve_active_index_info(&idx_dir).unwrap();
        assert_ne!(gen2.generation, gen3.generation);
        // Existing reader on gen2 remains readable until dropped.
        let q = embed_local_hash("generation two", held_gen2.dim());
        assert!(!held_gen2.search(&q, 2).is_empty());
        drop(held_gen2);

        prune_unreferenced_generations(&idx_dir);
        assert!(!gen2.dir.exists());
        assert!(gen3.dir.exists());

        // Clearing all notes drops retained_index before clearing and leaves zero gen-* dirs.
        std::fs::write(&note_a, "").unwrap();
        std::fs::write(&note_b, "").unwrap();
        let stats_empty = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(stats_empty.chunks, 0);
        assert!(!gen3.dir.exists());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mmap_vector_index_uses_compact_spans_and_low_heap_footprint() {
        let dir = temp_dir("compact-heap");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        for f in 0..40usize {
            let mut body = String::new();
            for l in 0..25usize {
                body.push_str(&format!(
                    "file {f:02} line {l:02} memory mapped chunks jsonl compact span verification text payload\n"
                ));
            }
            std::fs::write(scrap_dir.join(format!("note_{f:02}.md")), body).unwrap();
        }

        let stats = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(stats.chunks, 1000);
        let active = resolve_active_index_info(&idx_dir).unwrap();
        let chunks_file_len = std::fs::metadata(&active.chunks_path).unwrap().len() as usize;

        let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        assert!(idx.chunks_mmap.is_some());
        assert!(idx.uses_unit_norm_fast_path());
        let heap_est = idx.heap_bytes_estimate();
        // 1000 chunks * (8B ChunkSpan + 4B file_id) + 40 file keys (~4KB) ~= 16 KB,
        // far smaller than the ~200 KB chunks.jsonl file.
        assert!(
            heap_est < chunks_file_len / 4,
            "expected compact heap estimate ({heap_est}B) < 25% of chunks.jsonl ({chunks_file_len}B)"
        );

        let q = embed_local_hash("compact span verification", idx.dim());
        let hits = idx.search(&q, 5);
        assert_eq!(hits.len(), 5);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore = "manual release benchmark: cargo test -p syki-core --release bench_400_files_heap_and_refresh_64d -- --ignored --nocapture"]
    fn bench_400_files_heap_and_refresh_64d() {
        let dir = temp_dir("bench-400f-heap-refresh");
        let scrap_dir = dir.join("scraps");
        let idx_dir = dir.join("semindex");
        std::fs::create_dir_all(&scrap_dir).unwrap();

        // Construct a 400-file, 26,801-chunk (~3.91 MiB markdown) workspace matching the target profile.
        let num_files = 400usize;
        let mut total_md_bytes = 0usize;
        for f in 0..num_files {
            let lines = if f == 0 { 68 } else { 67 }; // 68 + 399 * 67 = 26,801 chunks
            let mut body = String::with_capacity(lines * 160);
            for l in 0..lines {
                body.push_str(&format!(
                    "workspace note {f:03} line {l:02}: rust memory mapped semantic vector index streaming incremental refresh benchmark content topic {:02} padding text\n",
                    (f * 67 + l) % 97
                ));
            }
            total_md_bytes += body.len();
            std::fs::write(scrap_dir.join(format!("note_{f:03}.md")), body).unwrap();
        }

        let cold = update_local_semantic_index(&scrap_dir, &idx_dir, true).unwrap();
        assert_eq!(cold.files, 400);
        assert_eq!(cold.chunks, 26_801);

        let active = resolve_active_index_info(&idx_dir).unwrap();
        let vec_bytes = std::fs::metadata(&active.vectors_path).unwrap().len();
        let chunks_bytes = std::fs::metadata(&active.chunks_path).unwrap().len();

        let idx = MmapVectorIndex::open_mmap(&idx_dir).unwrap();
        let heap_est = idx.heap_bytes_estimate();
        assert!(
            heap_est < 512 * 1024,
            "retained private heap ({heap_est} B) must be < 0.5 MiB (524288 B)"
        );

        let query = embed_local_hash("rust memory mapped semantic vector index", 64);
        let mut search_samples_ms = Vec::with_capacity(7);
        for _ in 0..7usize {
            let t0 = std::time::Instant::now();
            let hits = idx.search(&query, 20);
            search_samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(hits.len(), 20);
        }
        search_samples_ms.sort_by(|a, b| a.total_cmp(b));
        let search_median_ms = search_samples_ms[search_samples_ms.len() / 2];
        drop(idx);

        // Measure 1-file incremental refresh latency across 5 edits.
        let target_file = scrap_dir.join("note_000.md");
        let mut refresh_samples_ms = Vec::with_capacity(5);
        for iter in 0..5usize {
            let mut body = String::with_capacity(68 * 164);
            for l in 0..68usize {
                body.push_str(&format!(
                    "workspace note 000 edited iter {iter} line {l:02}: rust memory mapped semantic vector index streaming incremental refresh topic {:02} padding\n",
                    l % 97
                ));
            }
            std::fs::write(&target_file, body).unwrap();

            let t0 = std::time::Instant::now();
            let stats = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            assert!(!stats.rebuilt);
            assert_eq!(stats.files_changed, 1);
            assert_eq!(stats.chunks, 26_801);
            refresh_samples_ms.push(elapsed_ms);
        }
        refresh_samples_ms.sort_by(|a, b| a.total_cmp(b));
        let refresh_median_ms = refresh_samples_ms[refresh_samples_ms.len() / 2];

        println!(
            "bench_400_files_heap_and_refresh_64d: md_mib={:.2} vectors_mib={:.2} chunks_mib={:.2} retained_heap_mib={:.3} ({heap_est}B) search_k20_median={search_median_ms:.3}ms refresh_1file_median={refresh_median_ms:.3}ms",
            total_md_bytes as f64 / (1024.0 * 1024.0),
            vec_bytes as f64 / (1024.0 * 1024.0),
            chunks_bytes as f64 / (1024.0 * 1024.0),
            heap_est as f64 / (1024.0 * 1024.0),
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
