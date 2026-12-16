//! Memory-mapped binary semantic vector index (`MDSV`) + AVX2 SIMD cosine similarity (#07).

use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{OnceLock, RwLock};
use std::time::Instant;

use memmap2::Mmap;
use serde::{Deserialize, Serialize};

use crate::fs_walk::{
    is_dir_cache_fresh, is_path_under_root, normalize_path_key, normalize_path_key_str,
    resolved_path_key, walk_files_recursive, MetadataErrorPolicy, WalkOptions,
};
use crate::search::{SearchMatch, SearchResult};
use crate::storage::atomic::write_atomic_bytes;
use crate::storage::{NoteFileStore, ScrapStore};

const MAGIC_MDSV: &[u8; 4] = b"MDSV";
const HEADER_LEN: usize = 16; // 16-byte MDSV header
const SEMINDEX_WALK_OPTIONS: WalkOptions<'static> = WalkOptions {
    allowed_extensions: &["md"],
    on_metadata_error: MetadataErrorPolicy::SkipEntry,
};

#[derive(Debug, Clone)]
struct SemanticFreshnessEntry {
    last_scan: Instant,
    dir_mtimes: Vec<(PathBuf, u128)>,
    scan_count: usize,
}

static SEMANTIC_FRESHNESS_CACHE: OnceLock<
    RwLock<HashMap<(String, String), SemanticFreshnessEntry>>,
> = OnceLock::new();

fn semantic_freshness_cache() -> &'static RwLock<HashMap<(String, String), SemanticFreshnessEntry>>
{
    SEMANTIC_FRESHNESS_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn freshness_cache_key(root_dir: &Path, index_dir: &Path) -> (String, String) {
    let resolved_root = ScrapStore::resolve_scrap_dir(root_dir);
    (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    )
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

/// Returns the number of recursive directory walks performed by `sync_local_semantic_index_if_stale`
/// for `(root_dir, index_dir)`. Exposed for integration tests.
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

#[derive(Debug, Clone)]
struct RawRetainedChunk {
    jsonl_prefix: Range<usize>,
    vec_idx: usize,
}

struct RawRetentionIndex {
    vectors_raw: Vec<u8>,
    chunks_raw: Vec<u8>,
    dim: usize,
    retained_by_file: HashMap<String, Vec<RawRetainedChunk>>,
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
fn push_usize_ascii(out: &mut Vec<u8>, mut value: usize) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (value % 10) as u8;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    out.extend_from_slice(&buf[i..]);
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
    /// reads `vectors.bin` and `chunks.jsonl` into owned byte buffers (closing all OS handles
    /// immediately before any atomic rename on Windows), validates the `MDSV` header and row
    /// count, and indexes only unchanged files' raw JSONL prefixes and vector indices without
    /// calling `MmapVectorIndex::open_mmap`, `compute_norms`, or `normalize_path_key_str`.
    fn load(
        index_dir: &Path,
        expected_dim: usize,
        unchanged_keys: &HashSet<&str>,
    ) -> Result<Self, String> {
        let (vec_path, meta_path) = MmapVectorIndex::index_paths(index_dir);
        let vectors_raw = std::fs::read(&vec_path).map_err(|e| format!("read vectors.bin: {e}"))?;
        if vectors_raw.len() < HEADER_LEN {
            return Err("truncated vectors.bin header".to_string());
        }
        if &vectors_raw[..4] != MAGIC_MDSV {
            return Err("invalid vectors.bin header".to_string());
        }
        let dim = u32::from_le_bytes(vectors_raw[8..12].try_into().unwrap()) as usize;
        if dim == 0 || dim != expected_dim {
            return Err(format!("unexpected MDSV dim={dim}"));
        }
        let stride = dim.checked_mul(4).ok_or("MDSV dim overflow")?;
        let payload_bytes = vectors_raw.len() - HEADER_LEN;
        if !payload_bytes.is_multiple_of(stride) {
            return Err("unaligned MDSV payload size".to_string());
        }
        let vec_count = payload_bytes / stride;

        let chunks_raw =
            std::fs::read(&meta_path).map_err(|e| format!("read chunks.jsonl: {e}"))?;

        let mut retained_by_file: HashMap<String, Vec<RawRetainedChunk>> =
            HashMap::with_capacity(unchanged_keys.len());
        let mut line_count = 0usize;
        let mut pos = 0usize;
        let total_len = chunks_raw.len();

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

        while pos < total_len {
            let line_start = pos;
            let line_end = match chunks_raw[pos..].iter().position(|&b| b == b'\n') {
                Some(rel_nl) => {
                    pos = line_start + rel_nl + 1;
                    line_start + rel_nl
                }
                None => {
                    pos = total_len;
                    total_len
                }
            };
            let raw_line = &chunks_raw[line_start..line_end];
            let (t_start, t_end) = trim_ascii_whitespace(raw_line);
            if t_start == t_end {
                continue;
            }
            let trimmed = &raw_line[t_start..t_end];
            let (prefix_len, had_trailing_v) = strip_trailing_v_prefix(trimmed)
                .ok_or_else(|| "invalid chunks.jsonl row".to_string())?;

            let vec_idx = line_count;
            line_count += 1;
            if vec_idx >= vec_count {
                return Err("chunks.jsonl row count exceeds vectors.bin".to_string());
            }

            let abs_start = line_start + t_start;
            let abs_prefix_end = abs_start + prefix_len;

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
                    .map(|prev| chunks_raw[prev.clone()] == chunks_raw[abs_path_range.clone()])
                    .unwrap_or(false);
                if same_as_last {
                    if current_retained_key.is_some() {
                        current_retained_chunks.push(RawRetainedChunk {
                            jsonl_prefix: abs_start..abs_prefix_end,
                            vec_idx,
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
                        jsonl_prefix: abs_start..abs_prefix_end,
                        vec_idx,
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
                        jsonl_prefix: abs_start..abs_prefix_end,
                        vec_idx,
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
            vectors_raw,
            chunks_raw,
            dim,
            retained_by_file,
        })
    }
}

#[derive(Deserialize)]
struct ManifestSummary {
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
    dim: usize,
    metas: usize,
    metas_bytes: usize,
    vecs: usize,
    files: BTreeMap<&'a str, ManifestFileEntry>,
    updated: String,
}

/// Memory-mapped binary vector index paired with chunk metadata JSON.
pub struct MmapVectorIndex {
    mmap: Mmap,
    dim: usize,
    count: usize,
    unique_files: usize,
    chunks_raw: Vec<u8>,
    chunk_spans: Vec<Range<usize>>,
    norms: Vec<f32>,
    unique_file_keys: Vec<String>,
    chunk_file_ids: Vec<u32>,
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
        std::fs::create_dir_all(index_dir).map_err(|e| e.to_string())?;
        let vec_path = index_dir.join("vectors.bin");
        let meta_path = index_dir.join("chunks.jsonl");
        let manifest_path = index_dir.join("manifest.json");

        let mut bin = Vec::with_capacity(HEADER_LEN + vectors.len() * 4);
        bin.extend_from_slice(MAGIC_MDSV);
        bin.extend_from_slice(&1u32.to_le_bytes()); // storeVersion = 1
        bin.extend_from_slice(&(dim as u32).to_le_bytes());
        bin.extend_from_slice(&0u32.to_le_bytes()); // reserved
        for v in vectors {
            bin.extend_from_slice(&v.to_le_bytes());
        }
        write_atomic_bytes(&vec_path, &bin).map_err(|e| e.to_string())?;

        let estimated_jsonl_bytes = chunks
            .iter()
            .map(|c| c.file_name.len() + c.file_path.len() + c.text.len() + 64)
            .sum();
        let mut jsonl = Vec::with_capacity(estimated_jsonl_bytes);
        let mut fallback_files: BTreeMap<&str, ManifestFileEntry> = BTreeMap::new();
        for (i, c) in chunks.iter().enumerate() {
            let row = JsonlChunkWriteRow {
                rel: &c.file_name,
                path: &c.file_path,
                line: c.line,
                text: &c.text,
                v: i,
            };
            serde_json::to_writer(&mut jsonl, &row).map_err(|e| e.to_string())?;
            jsonl.push(b'\n');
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
        write_atomic_bytes(&meta_path, &jsonl).map_err(|e| e.to_string())?;

        let files: BTreeMap<&str, ManifestFileEntry> = match file_meta {
            Some(entries) => entries.iter().map(|(k, &v)| (k.as_str(), v)).collect(),
            None => fallback_files,
        };

        let manifest = ManifestDocument {
            version: 1,
            embedder: "local-hash",
            dim,
            metas: chunks.len(),
            metas_bytes: jsonl.len(),
            vecs: chunks.len(),
            files,
            updated: chrono::Utc::now().to_rfc3339(),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
        write_atomic_bytes(&manifest_path, &manifest_bytes).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Raw-capable atomic writer that copies retained raw vector bytes directly into the `MDSV`
    /// buffer, emits retained JSONL rows with updated sequential `"v"` indices without
    /// re-serializing `text`, and serializes only newly embedded chunks.
    fn write_atomic_raw_and_embedded(
        index_dir: &Path,
        dim: usize,
        total_chunks: usize,
        retained_source: Option<&RawRetentionIndex>,
        segments: &[OutputFileChunks<'_>],
        file_meta: &BTreeMap<String, ManifestFileEntry>,
    ) -> Result<(), String> {
        if dim == 0 {
            return Err("vector matrix dimension mismatch".to_string());
        }
        let stride = dim.checked_mul(4).ok_or("MDSV dim overflow")?;
        std::fs::create_dir_all(index_dir).map_err(|e| e.to_string())?;
        let vec_path = index_dir.join("vectors.bin");
        let meta_path = index_dir.join("chunks.jsonl");
        let manifest_path = index_dir.join("manifest.json");

        // 1. Build and atomically write vectors.bin, then drop the buffer before allocating JSONL.
        {
            let expected_bin_len = HEADER_LEN + total_chunks * stride;
            let mut bin = Vec::with_capacity(expected_bin_len);
            bin.extend_from_slice(MAGIC_MDSV);
            bin.extend_from_slice(&1u32.to_le_bytes()); // storeVersion = 1
            bin.extend_from_slice(&(dim as u32).to_le_bytes());
            bin.extend_from_slice(&0u32.to_le_bytes()); // reserved

            for seg in segments {
                match seg {
                    OutputFileChunks::Retained(rows) => {
                        let src =
                            retained_source.ok_or_else(|| "missing retained source".to_string())?;
                        if src.dim != dim {
                            return Err("retained vector dimension mismatch".to_string());
                        }
                        // Coalesce contiguous vector indices into bulk slice copies.
                        let mut i = 0usize;
                        while i < rows.len() {
                            let run_start = rows[i].vec_idx;
                            let mut run_end = run_start + 1;
                            i += 1;
                            while i < rows.len() && rows[i].vec_idx == run_end {
                                run_end += 1;
                                i += 1;
                            }
                            let byte_start = HEADER_LEN + run_start * stride;
                            let byte_end = HEADER_LEN + run_end * stride;
                            bin.extend_from_slice(&src.vectors_raw[byte_start..byte_end]);
                        }
                    }
                    OutputFileChunks::Embedded(emb) => {
                        if emb.vectors.len() != emb.chunks.len() * dim {
                            return Err("vector matrix dimension mismatch".to_string());
                        }
                        for v in &emb.vectors {
                            bin.extend_from_slice(&v.to_le_bytes());
                        }
                    }
                }
            }
            if bin.len() != expected_bin_len {
                return Err("vector matrix dimension mismatch".to_string());
            }
            write_atomic_bytes(&vec_path, &bin).map_err(|e| e.to_string())?;
        }

        // 2. Build and atomically write chunks.jsonl.
        let estimated_jsonl_bytes: usize = segments
            .iter()
            .map(|seg| match seg {
                OutputFileChunks::Retained(rows) => rows
                    .iter()
                    .map(|r| (r.jsonl_prefix.end - r.jsonl_prefix.start) + 16)
                    .sum::<usize>(),
                OutputFileChunks::Embedded(emb) => emb
                    .chunks
                    .iter()
                    .map(|c| c.file_name.len() + c.file_path.len() + c.text.len() + 64)
                    .sum::<usize>(),
            })
            .sum();
        let mut jsonl = Vec::with_capacity(estimated_jsonl_bytes);
        let mut v_idx = 0usize;
        for seg in segments {
            match seg {
                OutputFileChunks::Retained(rows) => {
                    let src =
                        retained_source.ok_or_else(|| "missing retained source".to_string())?;
                    for row in *rows {
                        jsonl.extend_from_slice(&src.chunks_raw[row.jsonl_prefix.clone()]);
                        jsonl.extend_from_slice(b",\"v\":");
                        push_usize_ascii(&mut jsonl, v_idx);
                        jsonl.extend_from_slice(b"}\n");
                        v_idx += 1;
                    }
                }
                OutputFileChunks::Embedded(emb) => {
                    for c in &emb.chunks {
                        let row = JsonlChunkWriteRow {
                            rel: &c.file_name,
                            path: &c.file_path,
                            line: c.line,
                            text: &c.text,
                            v: v_idx,
                        };
                        serde_json::to_writer(&mut jsonl, &row).map_err(|e| e.to_string())?;
                        jsonl.push(b'\n');
                        v_idx += 1;
                    }
                }
            }
        }
        write_atomic_bytes(&meta_path, &jsonl).map_err(|e| e.to_string())?;

        // 3. Build and atomically write manifest.json.
        let files: BTreeMap<&str, ManifestFileEntry> =
            file_meta.iter().map(|(k, &v)| (k.as_str(), v)).collect();
        let manifest = ManifestDocument {
            version: 1,
            embedder: "local-hash",
            dim,
            metas: total_chunks,
            metas_bytes: jsonl.len(),
            vecs: total_chunks,
            files,
            updated: chrono::Utc::now().to_rfc3339(),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
        write_atomic_bytes(&manifest_path, &manifest_bytes).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Opens an existing index (`MDSV` + `chunks.jsonl`) using OS `mmap`.
    pub fn open_mmap(index_dir: &Path) -> Result<Self, String> {
        let (vec_path, meta_path) = Self::index_paths(index_dir);
        let file = File::open(&vec_path).map_err(|e| format!("open vectors.bin: {e}"))?;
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
        let payload_bytes = mmap.len() - HEADER_LEN;
        let vec_count = payload_bytes / (dim * 4);

        let chunks_raw =
            std::fs::read(&meta_path).map_err(|e| format!("read chunks.jsonl: {e}"))?;
        let mut chunk_spans: Vec<Range<usize>> = Vec::with_capacity(vec_count);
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

            let mut pos = 0usize;
            let total_len = chunks_raw.len();
            while pos < total_len && chunk_spans.len() < vec_count {
                let line_start = pos;
                let line_end = match chunks_raw[pos..].iter().position(|&b| b == b'\n') {
                    Some(rel_nl) => {
                        pos = line_start + rel_nl + 1;
                        line_start + rel_nl
                    }
                    None => {
                        pos = total_len;
                        total_len
                    }
                };
                let raw_line = &chunks_raw[line_start..line_end];
                let (t_start, t_end) = trim_ascii_whitespace(raw_line);
                if t_start == t_end {
                    continue;
                }
                let trimmed = &raw_line[t_start..t_end];
                if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
                    return Err("parse chunks.jsonl: expected JSON object".to_string());
                }

                let abs_start = line_start + t_start;
                let abs_end = line_start + t_end;
                chunk_spans.push(abs_start..abs_end);

                if let Some((path_start, path_end, has_escape)) = fast_locate_jsonl_path(trimmed) {
                    let abs_path_range = (abs_start + path_start)..(abs_start + path_end);
                    let same_as_last = last_raw_path.as_ref().is_some_and(|prev| {
                        chunks_raw[prev.clone()] == chunks_raw[abs_path_range.clone()]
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
        let mut index = Self {
            mmap,
            dim,
            count,
            unique_files,
            chunks_raw,
            chunk_spans,
            norms: Vec::new(),
            unique_file_keys,
            chunk_file_ids,
        };
        index.norms = index.compute_norms();
        Ok(index)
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

    pub fn unique_files(&self) -> usize {
        self.unique_files
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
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
        let span = self.chunk_spans.get(idx)?;
        let row: JsonlChunkRow = serde_json::from_slice(&self.chunks_raw[span.clone()]).ok()?;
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

        if query_norm <= 0.0 || query_norm.is_nan() {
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
        debug_assert_eq!(self.norms.len(), self.count);
        if let Some(all) = self.vectors_as_slice() {
            for (i, (&chunk_norm, &file_id)) in self
                .norms
                .iter()
                .zip(self.chunk_file_ids.iter())
                .enumerate()
            {
                if let Some(mask) = allowed_mask {
                    if !mask.get(file_id as usize).copied().unwrap_or(false) {
                        continue;
                    }
                }
                let denom = query_norm * chunk_norm;
                if denom <= 1e-12 || denom.is_nan() {
                    continue;
                }
                let start = i * self.dim;
                let v = &all[start..start + self.dim];
                let score = dot_fn(query_vec, v) / denom;
                push_top_k(heap, k, i, score);
            }
        } else {
            let mut scratch = vec![0.0f32; self.dim];
            for (i, (&chunk_norm, &file_id)) in self
                .norms
                .iter()
                .zip(self.chunk_file_ids.iter())
                .enumerate()
            {
                if let Some(mask) = allowed_mask {
                    if !mask.get(file_id as usize).copied().unwrap_or(false) {
                        continue;
                    }
                }
                let denom = query_norm * chunk_norm;
                if denom <= 1e-12 || denom.is_nan() {
                    continue;
                }
                self.read_vector_into(i, &mut scratch);
                let score = dot_fn(query_vec, &scratch) / denom;
                push_top_k(heap, k, i, score);
            }
        }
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
        return prev.is_some()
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

/// Single-pass freshness check + incremental update with a 3-second TTL cache per `(root_dir, index_dir)`.
///
/// - Within `DIR_CACHE_TTL`, if all tracked non-pruned directory modification timestamps are
///   unchanged, returns `Ok(None)` with zero recursive directory walks.
/// - Otherwise performs at most one pruned directory walk (`collect_semindex_md_meta_with_dirs`),
///   reuses the scanned file list and loaded manifest, invokes `before_write` ONLY when an on-disk
///   update is actually required (so callers can drop cached `MmapVectorIndex` handles before atomic
///   replacement on Windows), and updates the index in place.
pub fn sync_local_semantic_index_if_stale<F>(
    root_dir: &Path,
    index_dir: &Path,
    before_write: F,
) -> Result<Option<SemanticUpdateStats>, String>
where
    F: FnOnce(),
{
    const DIM: usize = 64;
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

    let mut scanned = Vec::new();
    let mut dir_mtimes = Vec::new();
    collect_semindex_md_meta_with_dirs(&resolved_root, &mut scanned, &mut dir_mtimes);

    let prev_manifest = try_load_incremental_manifest(index_dir, DIM);
    if !needs_update_for_scanned(&scanned, prev_manifest.as_ref(), index_dir) {
        if let Ok(mut map) = semantic_freshness_cache().write() {
            let prev_count = map.get(&cache_key).map(|e| e.scan_count).unwrap_or(0);
            map.insert(
                cache_key,
                SemanticFreshnessEntry {
                    last_scan: Instant::now(),
                    dir_mtimes,
                    scan_count: prev_count + 1,
                },
            );
        }
        return Ok(None);
    }

    // Evict any caller-cached mmap handles before rewriting or clearing index files on Windows.
    before_write();

    let stats = update_local_semantic_index_from_scanned(scanned, prev_manifest, index_dir, false)?;
    if let Ok(mut map) = semantic_freshness_cache().write() {
        let prev_count = map.get(&cache_key).map(|e| e.scan_count).unwrap_or(0);
        map.insert(
            cache_key,
            SemanticFreshnessEntry {
                last_scan: Instant::now(),
                dir_mtimes,
                scan_count: prev_count + 1,
            },
        );
    }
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

fn collect_semindex_md_meta(dir: &Path, out: &mut Vec<ScannedMdFile>) {
    let mut dir_mtimes = Vec::new();
    collect_semindex_md_meta_with_dirs(dir, out, &mut dir_mtimes);
}

fn try_load_incremental_manifest(
    index_dir: &Path,
    expected_dim: usize,
) -> Option<ManifestIncremental> {
    let manifest_raw = std::fs::read(index_dir.join("manifest.json")).ok()?;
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
    let vec_path = index_dir.join("vectors.bin");
    let meta_path = index_dir.join("chunks.jsonl");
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

fn clear_index_files(index_dir: &Path) {
    for name in ["vectors.bin", "chunks.jsonl", "manifest.json"] {
        let _ = std::fs::remove_file(index_dir.join(name));
    }
}

/// Incrementally updates (or rebuilds when `rebuild == true`) the local semantic index for all `.md`
/// files in `scrap_dir`. Reuses chunks and vectors for unchanged `(size, mod_ns)` files and skips
/// disk writes when no files changed or were removed.
pub fn update_local_semantic_index(
    scrap_dir: &Path,
    index_dir: &Path,
    rebuild: bool,
) -> Result<SemanticUpdateStats, String> {
    const DIM: usize = 64;

    let mut scanned = Vec::new();
    collect_semindex_md_meta(scrap_dir, &mut scanned);

    let prev_manifest = if rebuild {
        None
    } else {
        try_load_incremental_manifest(index_dir, DIM)
    };

    update_local_semantic_index_from_scanned(scanned, prev_manifest, index_dir, rebuild)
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

fn update_local_semantic_index_from_scanned(
    mut scanned: Vec<ScannedMdFile>,
    prev_manifest: Option<ManifestIncremental>,
    index_dir: &Path,
    rebuild: bool,
) -> Result<SemanticUpdateStats, String> {
    const DIM: usize = 64;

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
            clear_index_files(index_dir);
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
    if to_embed.len() == 1 {
        let idx = to_embed[0];
        let mut embed_buf = [0.0f32; DIM];
        let mut chars_buf = Vec::new();
        embedded_slots[idx] =
            embed_scanned_md_file(&scanned[idx], DIM, &mut embed_buf, &mut chars_buf);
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
                        let work_i = next_idx.fetch_add(1, AtomicOrdering::Relaxed);
                        if work_i >= to_embed.len() {
                            break;
                        }
                        let slot_idx = to_embed[work_i];
                        if let Some(emb) = embed_scanned_md_file(
                            &scanned[slot_idx],
                            DIM,
                            &mut embed_buf,
                            &mut chars_buf,
                        ) {
                            local.push((slot_idx, emb));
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
        for (slot_idx, emb) in results {
            embedded_slots[slot_idx] = Some(emb);
        }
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

    if total_chunks == 0 {
        clear_index_files(index_dir);
    } else {
        MmapVectorIndex::write_atomic_raw_and_embedded(
            index_dir,
            DIM,
            total_chunks,
            retained_index.as_ref(),
            &segments,
            &manifest_files,
        )?;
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
    let (vec_path, meta_path) = MmapVectorIndex::index_paths(index_dir);
    let (dim, vec_count, index_bytes) = read_vectors_header(&vec_path).ok()?;
    let meta_len = std::fs::metadata(&meta_path).ok()?.len();
    let manifest_raw = std::fs::read(index_dir.join("manifest.json")).ok()?;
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

pub fn semantic_status(index_dir: &Path, enabled: bool) -> SemanticStatusReport {
    if let Some(report) = try_manifest_status(index_dir, enabled) {
        return report;
    }
    let (vec_path, _) = MmapVectorIndex::index_paths(index_dir);
    let index_bytes = std::fs::metadata(&vec_path).map(|m| m.len()).unwrap_or(0);
    match MmapVectorIndex::open_mmap(index_dir) {
        Ok(idx) => idx.status_report(enabled, index_bytes),
        Err(_) => SemanticStatusReport {
            enabled,
            state: if enabled { "empty" } else { "disabled" }.to_string(),
            files_indexed: 0,
            chunks_indexed: 0,
            index_bytes,
            simd_backend: simd_backend_name(),
        },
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

        // Fast path: manifest.json matches vectors.bin + chunks.jsonl.
        let fast = semantic_status(&dir, true);
        assert_eq!(fast.state, "ready");
        assert_eq!(fast.files_indexed, 2);
        assert_eq!(fast.chunks_indexed, 2);
        assert_eq!(fast.index_bytes, (HEADER_LEN + vectors.len() * 4) as u64);

        // Inconsistent manifest (wrong vecs count): falls back to open_mmap and still returns exact counts.
        std::fs::write(
            dir.join("manifest.json"),
            r#"{"version":1,"dim":2,"vecs":999,"files":{}}"#,
        )
        .unwrap();
        let fallback = semantic_status(&dir, true);
        assert_eq!(fallback.state, "ready");
        assert_eq!(fallback.files_indexed, 2);
        assert_eq!(fallback.chunks_indexed, 2);

        // Missing manifest: falls back to open_mmap cleanly.
        std::fs::remove_file(dir.join("manifest.json")).unwrap();
        let no_manifest = semantic_status(&dir, true);
        assert_eq!(no_manifest.state, "ready");
        assert_eq!(no_manifest.files_indexed, 2);
        assert_eq!(no_manifest.chunks_indexed, 2);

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

        // Verify manifest records size and mod_ns for each file.
        let manifest_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(idx_dir.join("manifest.json")).unwrap()).unwrap();
        let files_obj = manifest_val["files"].as_object().unwrap();
        assert_eq!(files_obj.len(), 2);
        for entry in files_obj.values() {
            assert!(entry["size"].as_u64().unwrap() > 0);
            assert!(entry["mod_ns"].as_u64().is_some() || entry["mod_ns"].is_number());
            assert_eq!(entry["chunks"].as_u64().unwrap(), 2);
        }

        // 1. No-op update skips disk rewrite completely.
        let vec_mtime_before = std::fs::metadata(idx_dir.join("vectors.bin"))
            .unwrap()
            .modified()
            .unwrap();
        let manifest_raw_before = std::fs::read(idx_dir.join("manifest.json")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));

        let noop = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(noop.files, 2);
        assert_eq!(noop.files_changed, 0);
        assert_eq!(noop.files_removed, 0);
        assert_eq!(noop.chunks, 4);
        assert_eq!(noop.embedded, 0);
        assert!(!noop.rebuilt);
        assert_eq!(
            std::fs::metadata(idx_dir.join("vectors.bin"))
                .unwrap()
                .modified()
                .unwrap(),
            vec_mtime_before
        );
        assert_eq!(
            std::fs::read(idx_dir.join("manifest.json")).unwrap(),
            manifest_raw_before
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
            idx_dir.join("manifest.json"),
            serde_json::to_vec(&legacy_manifest).unwrap(),
        )
        .unwrap();
        let fallback = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert!(fallback.rebuilt);
        assert_eq!(fallback.files_changed, 1);
        assert_eq!(fallback.embedded, 2);

        // 6. Empty-corpus transition removes stale index files cleanly.
        std::fs::remove_file(&file_a).unwrap();
        let empty = update_local_semantic_index(&scrap_dir, &idx_dir, false).unwrap();
        assert_eq!(empty.files, 0);
        assert_eq!(empty.files_changed, 0);
        assert_eq!(empty.files_removed, 1);
        assert_eq!(empty.chunks, 0);
        assert_eq!(empty.embedded, 0);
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

        let rebuilt_vec = std::fs::read(&vec_path).unwrap();
        assert_eq!(&rebuilt_vec[..4], MAGIC_MDSV);
        assert!(index_dir.join("chunks.jsonl").exists());
        assert!(index_dir.join("manifest.json").exists());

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

    #[test]
    fn sync_local_semantic_index_if_stale_uses_ttl_cache_invalidation_and_dir_mtime_checks() {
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

        assert_eq!(
            std::fs::read(inc_idx.join("vectors.bin")).unwrap(),
            std::fs::read(clean_idx.join("vectors.bin")).unwrap(),
            "vectors.bin from raw-retention incremental update must match clean rebuild byte-for-byte"
        );
        assert_eq!(
            std::fs::read(inc_idx.join("chunks.jsonl")).unwrap(),
            std::fs::read(clean_idx.join("chunks.jsonl")).unwrap(),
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
        assert_eq!(
            std::fs::read(clean_idx.join("vectors.bin")).unwrap(),
            std::fs::read(parallel_idx_2.join("vectors.bin")).unwrap()
        );
        assert_eq!(
            std::fs::read(clean_idx.join("chunks.jsonl")).unwrap(),
            std::fs::read(parallel_idx_2.join("chunks.jsonl")).unwrap()
        );

        // 4. Corrupted chunks.jsonl (same byte length so manifest metas_bytes still matches)
        // triggers automatic fallback to full rebuild.
        let orig_jsonl = std::fs::read(inc_idx.join("chunks.jsonl")).unwrap();
        let corrupt_jsonl = vec![b'X'; orig_jsonl.len()];
        std::fs::write(inc_idx.join("chunks.jsonl"), &corrupt_jsonl).unwrap();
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
        let mut manifest_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(inc_idx.join("manifest.json")).unwrap()).unwrap();
        manifest_val.as_object_mut().unwrap().remove("metas_bytes");
        std::fs::write(
            inc_idx.join("manifest.json"),
            serde_json::to_vec(&manifest_val).unwrap(),
        )
        .unwrap();
        // Truncate chunks.jsonl to 1 line while vectors.bin still has 7 vectors.
        let valid_jsonl = std::fs::read_to_string(inc_idx.join("chunks.jsonl")).unwrap();
        let first_line = valid_jsonl.lines().next().unwrap();
        std::fs::write(inc_idx.join("chunks.jsonl"), format!("{first_line}\n")).unwrap();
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

        let go_v1_jsonl = concat!(
            "{\"rel\":\"2026-09-17.md\",\"text\":\"missing path and line\",\"v\":0}\n",
            "{\"rel\":\"2026-09-17.md\",\"line\":12,\"text\":\"second chunk same rel\",\"v\":1}\n",
            "{\"rel\":\"2026-09-15.md\",\"line\":4,\"text\":\"other file\",\"v\":2}\n",
        );
        std::fs::write(dir.join("chunks.jsonl"), go_v1_jsonl).unwrap();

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

        for bad in [
            "not-a-json-object\n",
            "{\"rel\":\"a.md\",\"path\":\"/notes/a.md\"\n",
            "{corrupt_fallback}\n",
            "[\"array\",\"not\",\"object\"]\n",
        ] {
            std::fs::write(dir.join("chunks.jsonl"), bad).unwrap();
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
}
