//! Memory-mapped binary semantic vector index (`MDSV`) + AVX2 SIMD cosine similarity (#07).

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use memmap2::Mmap;
use serde::{Deserialize, Serialize};

use crate::search::{normalize_path_key, normalize_path_key_str, SearchMatch, SearchResult};
use crate::storage::atomic::write_atomic_bytes;
use crate::storage::{NoteFileStore, ScrapStore};

const MAGIC_MDSV: &[u8; 4] = b"MDSV";
const HEADER_LEN: usize = 16; // 16-byte MDSV header
/// Short TTL for reusing semantic index freshness state when tracked directory timestamps match.
const FRESHNESS_CACHE_TTL: Duration = Duration::from_secs(3);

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

fn freshness_cache_key(root_dir: &Path, index_dir: &Path) -> (String, String) {
    let resolved_root = ScrapStore::resolve_scrap_dir(root_dir);
    (
        normalize_path_key(&resolved_root),
        normalize_path_key(index_dir),
    )
}

/// Invalidates the cached semantic freshness state for `root_dir` so the next query rescans immediately.
pub fn invalidate_semantic_freshness_cache(root_dir: &Path) {
    let resolved = ScrapStore::resolve_scrap_dir(root_dir);
    let root_key = normalize_path_key(&resolved);
    if root_key.is_empty() {
        return;
    }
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
    let resolved = ScrapStore::resolve_scrap_dir(path);
    let path_key = normalize_path_key(&resolved);
    if path_key.is_empty() {
        return;
    }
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
pub fn cosine_similarity_f32(a: &[f32], b: &[f32]) -> f32 {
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

#[cfg(target_arch = "x86_64")]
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

#[derive(Serialize)]
struct JsonlChunkWriteRow<'a> {
    rel: &'a str,
    path: &'a str,
    line: usize,
    text: &'a str,
    v: usize,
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
    chunks: Vec<SemanticChunkMeta>,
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

        let raw =
            std::fs::read_to_string(&meta_path).map_err(|e| format!("read chunks.jsonl: {e}"))?;
        let mut chunks = Vec::with_capacity(vec_count);
        for line in raw.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            let row: JsonlChunkRow =
                serde_json::from_str(t).map_err(|e| format!("parse chunks.jsonl: {e}"))?;
            let rel = row.rel.unwrap_or_default();
            let file_path = row.path.unwrap_or_else(|| rel.clone());
            let line_num = row.line.unwrap_or(1);
            let text = row.text.unwrap_or_default();
            chunks.push(SemanticChunkMeta {
                file_path,
                file_name: rel,
                line: line_num,
                text,
            });
        }

        let count = vec_count.min(chunks.len());
        let mut seen_raw: HashSet<&str> = HashSet::new();
        let mut key_to_id: HashMap<String, u32> = HashMap::new();
        let mut unique_file_keys: Vec<String> = Vec::new();
        let mut chunk_file_ids: Vec<u32> = Vec::with_capacity(count);
        for c in &chunks[..count] {
            seen_raw.insert(c.file_path.as_str());
            let norm_key = normalize_path_key_str(&c.file_path);
            let file_id = if let Some(&id) = key_to_id.get(&norm_key) {
                id
            } else {
                let id = u32::try_from(unique_file_keys.len())
                    .map_err(|_| "too many unique files in semantic index".to_string())?;
                unique_file_keys.push(norm_key.clone());
                key_to_id.insert(norm_key, id);
                id
            };
            chunk_file_ids.push(file_id);
        }
        let unique_files = seen_raw.len();
        let mut index = Self {
            mmap,
            dim,
            count,
            unique_files,
            chunks,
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

    pub fn vector_at(&self, idx: usize) -> Vec<f32> {
        let start = HEADER_LEN + idx * self.dim * 4;
        let slice = &self.mmap[start..start + self.dim * 4];
        slice
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&c| f32::from_le_bytes(c))
            .collect()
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

    /// Ranks only chunks whose normalized `file_path` appears in `allowed_files` and returns top `limit`.
    pub fn search_filtered(
        &self,
        query_vec: &[f32],
        limit: usize,
        allowed_files: &HashSet<String>,
    ) -> Vec<SearchResult> {
        if allowed_files.is_empty()
            || self.count == 0
            || self.dim == 0
            || query_vec.len() != self.dim
        {
            return Vec::new();
        }
        let normalized: HashSet<String> = allowed_files
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();
        self.search_filtered_normalized(query_vec, limit, &normalized)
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
            .map(|entry| {
                let meta = &self.chunks[entry.idx];
                SearchResult {
                    file_path: meta.file_path.clone(),
                    file_name: meta.file_name.clone(),
                    matches: vec![SearchMatch {
                        line: meta.line,
                        col: 1,
                        text: meta.text.clone(),
                        context: Vec::new(),
                        score: Some(entry.score as f64),
                    }],
                }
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

/// Returns `true` when `index_dir` is missing, stale, or out of sync with the `.md` files
/// under `root_dir`, checking only manifest and file `(size, mod_ns)` metadata without opening
/// any memory-mapped file handles.
pub fn semantic_index_needs_update(root_dir: &Path, index_dir: &Path) -> bool {
    const DIM: usize = 64;
    let mut scanned = Vec::new();
    collect_semindex_md_meta(root_dir, &mut scanned);
    let prev = try_load_incremental_manifest(index_dir, DIM);
    needs_update_for_scanned(&scanned, prev.as_ref(), index_dir)
}

/// Single-pass freshness check + incremental update with a 3-second TTL cache per `(root_dir, index_dir)`.
///
/// - Within `FRESHNESS_CACHE_TTL`, if all tracked non-pruned directory modification timestamps are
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
        if last_scan.elapsed() < FRESHNESS_CACHE_TTL && all_dir_mtimes_unchanged(dir_mtimes) {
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
                collect_semindex_md_meta_with_dirs(&p, out, dir_mtimes);
            }
        } else if ft.is_file()
            && p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("md"))
                .unwrap_or(false)
        {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            let mod_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path_key = p.to_string_lossy().into_owned();
            out.push(ScannedMdFile {
                path: p,
                path_key,
                size,
                mod_ns,
            });
        }
    }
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
    let mut retained_by_file: HashMap<String, (Vec<SemanticChunkMeta>, Vec<f32>)> = HashMap::new();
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
            match MmapVectorIndex::open_mmap(index_dir) {
                Ok(prev_idx) if prev_idx.dim() == DIM => {
                    let mut scratch_vec = [0.0f32; DIM];
                    for i in 0..prev_idx.len() {
                        let meta = &prev_idx.chunks[i];
                        if !unchanged_keys.contains(meta.file_path.as_str()) {
                            continue;
                        }
                        let entry = retained_by_file
                            .entry(meta.file_path.clone())
                            .or_insert_with(|| (Vec::new(), Vec::new()));
                        entry.0.push(meta.clone());
                        if let Some(slice) = prev_idx.vector_slice(i) {
                            entry.1.extend_from_slice(slice);
                        } else {
                            prev_idx.read_vector_into(i, &mut scratch_vec);
                            entry.1.extend_from_slice(&scratch_vec);
                        }
                    }
                    // Drop the live mmap handle before any atomic replacement on Windows.
                    drop(prev_idx);
                }
                _ => {
                    did_full_rebuild = true;
                    files_removed = 0;
                    expected_retained_chunks.clear();
                }
            }
        }
    }

    let mut chunks = Vec::new();
    let mut vectors = Vec::new();
    let mut manifest_files: BTreeMap<String, ManifestFileEntry> = BTreeMap::new();
    let mut indexed_files = 0usize;
    let mut files_changed = 0usize;
    let mut embedded = 0usize;
    let mut embed_buf = [0.0f32; DIM];
    let mut chars_buf: Vec<char> = Vec::new();

    for file in scanned {
        if !did_full_rebuild {
            if let Some(&expected_count) = expected_retained_chunks.get(&file.path_key) {
                let retained = retained_by_file.remove(&file.path_key);
                let retained_count = retained.as_ref().map(|(c, _)| c.len()).unwrap_or(0);
                if retained_count == expected_count {
                    if let Some((mut file_chunks, mut file_vecs)) = retained {
                        chunks.append(&mut file_chunks);
                        vectors.append(&mut file_vecs);
                    }
                    indexed_files += 1;
                    manifest_files.insert(
                        file.path_key,
                        ManifestFileEntry {
                            size: file.size,
                            mod_ns: file.mod_ns,
                            chunks: retained_count,
                        },
                    );
                    continue;
                }
            }
        }

        let Ok(content) = NoteFileStore::read_note_content(&file.path) else {
            continue;
        };
        indexed_files += 1;
        files_changed += 1;
        let file_name = file
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let mut file_chunks = 0usize;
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
            embed_local_hash_with_scratch(trimmed, &mut embed_buf, &mut chars_buf);
            vectors.extend_from_slice(&embed_buf);
            file_chunks += 1;
            embedded += 1;
        }
        manifest_files.insert(
            file.path_key,
            ManifestFileEntry {
                size: file.size,
                mod_ns: file.mod_ns,
                chunks: file_chunks,
            },
        );
    }

    if chunks.is_empty() {
        clear_index_files(index_dir);
    } else {
        MmapVectorIndex::write_atomic_with_file_meta(
            index_dir,
            DIM,
            &chunks,
            &vectors,
            Some(&manifest_files),
        )?;
    }

    Ok(SemanticUpdateStats {
        files: indexed_files,
        files_changed,
        files_removed: if did_full_rebuild { 0 } else { files_removed },
        chunks: chunks.len(),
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
    use std::time::{SystemTime, UNIX_EPOCH};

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
        allowed.insert("C:/Notes/allowed_second.md".to_string());
        allowed.insert("C:/Notes/allowed_third.md".to_string());
        let filtered = idx.search_filtered(&query, 1, &allowed);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].file_name, "allowed_second.md");

        // Empty allowed set returns empty results.
        let empty: HashSet<String> = HashSet::new();
        assert!(idx.search_filtered(&query, 5, &empty).is_empty());
        assert!(idx.search_filtered_normalized(&query, 5, &empty).is_empty());

        // Non-matching allowed set builds an all-false mask and returns empty immediately.
        let mut unmatched = HashSet::new();
        unmatched.insert(normalize_path_key_str(r"C:\Notes\does_not_exist.md"));
        assert!(idx.search_filtered(&query, 5, &unmatched).is_empty());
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

        // Parity between search_filtered (raw paths) and search_filtered_normalized (pre-normalized keys).
        let raw_allowed: HashSet<String> = ["C:/Notes/Alpha.md/".to_string()].into_iter().collect();
        let norm_allowed: HashSet<String> = raw_allowed
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();
        let via_filtered = idx.search_filtered(&query, 5, &raw_allowed);
        let via_normalized = idx.search_filtered_normalized(&query, 5, &norm_allowed);
        assert_eq!(via_filtered.len(), 2);
        assert_eq!(via_filtered.len(), via_normalized.len());
        for (a, b) in via_filtered.iter().zip(via_normalized.iter()) {
            assert_eq!(a.file_path, b.file_path);
            assert_eq!(a.file_name, b.file_name);
            assert_eq!(a.matches.len(), b.matches.len());
            assert_eq!(a.matches[0].line, b.matches[0].line);
            assert_eq!(a.matches[0].score, b.matches[0].score);
        }

        // Case sensitivity matches normalize_path_key_str: case-insensitive on Windows, case-sensitive on Unix.
        let lower_raw: HashSet<String> = ["c:/notes/alpha.md".to_string()].into_iter().collect();
        let lower_norm: HashSet<String> = lower_raw
            .iter()
            .map(|p| normalize_path_key_str(p))
            .collect();
        let case_filtered = idx.search_filtered(&query, 5, &lower_raw);
        let case_normalized = idx.search_filtered_normalized(&query, 5, &lower_norm);
        #[cfg(windows)]
        {
            assert_eq!(case_filtered.len(), 2);
            assert_eq!(case_normalized.len(), 2);
        }
        #[cfg(not(windows))]
        {
            assert!(case_filtered.is_empty());
            assert!(case_normalized.is_empty());
        }

        // Empty index returns empty results safely.
        let empty_dir = temp_dir("search-filtered-empty");
        MmapVectorIndex::write_atomic(&empty_dir, 4, &[], &[]).unwrap();
        let empty_idx = MmapVectorIndex::open_mmap(&empty_dir).unwrap();
        assert_eq!(empty_idx.len(), 0);
        assert!(empty_idx
            .search_filtered(&query, 5, &raw_allowed)
            .is_empty());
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
        assert!(!semantic_index_needs_update(&ws_a, &idx_a));

        let note = ws_a.join("plan.md");
        std::fs::write(&note, "Rust vector search\n").unwrap();
        assert!(semantic_index_needs_update(&ws_a, &idx_a));

        update_local_semantic_index(&ws_a, &idx_a, false).unwrap();
        assert!(!semantic_index_needs_update(&ws_a, &idx_a));

        // Editing the file marks the index stale again.
        std::fs::write(&note, "Rust vector search updated with more content\n").unwrap();
        assert!(semantic_index_needs_update(&ws_a, &idx_a));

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
            entry.last_scan = Instant::now() - FRESHNESS_CACHE_TTL - Duration::from_secs(1);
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
            let hits = idx.search_filtered(&query, 20, &allowed_raw);
            assert_eq!(hits.len(), 20);
            let hits_norm = idx.search_filtered_normalized(&query, 20, &allowed_norm);
            assert_eq!(hits_norm.len(), 20);
        }

        let iters = 50usize;
        let mut samples_raw_ms = Vec::with_capacity(iters);
        let mut samples_norm_ms = Vec::with_capacity(iters);
        for _ in 0..iters {
            let t0 = std::time::Instant::now();
            let hits = idx.search_filtered(&query, 20, &allowed_raw);
            samples_raw_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(hits);

            let t1 = std::time::Instant::now();
            let hits_norm = idx.search_filtered_normalized(&query, 20, &allowed_norm);
            samples_norm_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(hits_norm);
        }
        samples_raw_ms.sort_by(|a, b| a.total_cmp(b));
        samples_norm_ms.sort_by(|a, b| a.total_cmp(b));
        let raw_median_ms = samples_raw_ms[iters / 2];
        let raw_mean_ms = samples_raw_ms.iter().sum::<f64>() / (iters as f64);
        let raw_min_ms = samples_raw_ms[0];
        let norm_median_ms = samples_norm_ms[iters / 2];
        let norm_mean_ms = samples_norm_ms.iter().sum::<f64>() / (iters as f64);
        let norm_min_ms = samples_norm_ms[0];
        println!(
            "bench_search_filtered_50k_64d_top20 [backend={}]: open={open_ms:.3}ms filtered(median={raw_median_ms:.3}ms mean={raw_mean_ms:.3}ms min={raw_min_ms:.3}ms) filtered_normalized(median={norm_median_ms:.3}ms mean={norm_mean_ms:.3}ms min={norm_min_ms:.3}ms)",
            simd_backend_name()
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
