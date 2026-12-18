//! Minimal inference-only Unigram + Metaspace tokenizer for the pinned
//! `youshinh/syki-filter` (`sbintuitions/modernbert-ja-130m`) `tokenizer.json`.
//!
//! Replaces the `tokenizers` crate (55 exclusive transitive dependencies) using
//! only `std` and `serde`/`serde_json`, while preserving exact token ID,
//! attention mask, and UTF-8 byte offset parity with Hugging Face `tokenizers`.

use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::str::FromStr;

const K_UNK_PENALTY: f64 = 10.0;
const NO_TOKEN: u32 = u32::MAX;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaddingParams {
    pub pad_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Encoding {
    ids: Vec<u32>,
    attention_mask: Vec<u32>,
    offsets: Vec<(usize, usize)>,
}

impl Encoding {
    pub fn get_ids(&self) -> &[u32] {
        &self.ids
    }

    pub fn get_attention_mask(&self) -> &[u32] {
        &self.attention_mask
    }

    pub fn get_offsets(&self) -> &[(usize, usize)] {
        &self.offsets
    }
}

#[derive(Debug, Clone)]
struct TrieNode {
    children_start: u32,
    children_len: u16,
    token_id: u32,
}

#[derive(Debug, Clone)]
struct ByteTrie {
    nodes: Vec<TrieNode>,
    edge_bytes: Vec<u8>,
    edge_targets: Vec<u32>,
}

impl ByteTrie {
    /// Builds a compact CSR-style byte trie from `(piece, token_id)` pairs.
    fn build(mut entries: Vec<(&[u8], u32)>) -> Self {
        entries.sort_unstable_by(|a, b| a.0.cmp(b.0));

        let mut nodes = vec![TrieNode {
            children_start: 0,
            children_len: 0,
            token_id: NO_TOKEN,
        }];
        let mut edge_bytes = Vec::new();
        let mut edge_targets = Vec::new();

        // Recursive range builder over sorted byte slices.
        fn build_node(
            entries: &[(&[u8], u32)],
            depth: usize,
            node_idx: usize,
            nodes: &mut Vec<TrieNode>,
            edge_bytes: &mut Vec<u8>,
            edge_targets: &mut Vec<u32>,
        ) {
            let mut i = 0;
            while i < entries.len() && entries[i].0.len() == depth {
                // Keep first token_id if duplicate keys were ever present.
                if nodes[node_idx].token_id == NO_TOKEN {
                    nodes[node_idx].token_id = entries[i].1;
                }
                i += 1;
            }
            if i >= entries.len() {
                return;
            }

            // Collect child byte groups at this depth.
            let mut groups: Vec<(u8, usize, usize)> = Vec::new();
            let mut start = i;
            while start < entries.len() {
                let b = entries[start].0[depth];
                let mut end = start + 1;
                while end < entries.len() && entries[end].0[depth] == b {
                    end += 1;
                }
                groups.push((b, start, end));
                start = end;
            }

            let children_start = edge_bytes.len() as u32;
            let children_len = groups.len() as u16;
            nodes[node_idx].children_start = children_start;
            nodes[node_idx].children_len = children_len;

            let first_child_node = nodes.len() as u32;
            for (offset, &(b, _, _)) in groups.iter().enumerate() {
                edge_bytes.push(b);
                edge_targets.push(first_child_node + offset as u32);
                nodes.push(TrieNode {
                    children_start: 0,
                    children_len: 0,
                    token_id: NO_TOKEN,
                });
            }

            for (offset, &(_, g_start, g_end)) in groups.iter().enumerate() {
                let child_idx = (first_child_node as usize) + offset;
                build_node(
                    &entries[g_start..g_end],
                    depth + 1,
                    child_idx,
                    nodes,
                    edge_bytes,
                    edge_targets,
                );
            }
        }

        build_node(
            &entries,
            0,
            0,
            &mut nodes,
            &mut edge_bytes,
            &mut edge_targets,
        );
        Self {
            nodes,
            edge_bytes,
            edge_targets,
        }
    }

    #[inline]
    fn find_child(&self, node_idx: usize, byte: u8) -> Option<usize> {
        let node = &self.nodes[node_idx];
        let start = node.children_start as usize;
        let len = node.children_len as usize;
        if len == 0 {
            return None;
        }
        let slice = &self.edge_bytes[start..start + len];
        let pos = if len <= 8 {
            slice.iter().position(|&b| b == byte)?
        } else {
            slice.binary_search(&byte).ok()?
        };
        Some(self.edge_targets[start + pos] as usize)
    }

    /// Invokes `f(prefix_len, token_id)` for every vocabulary prefix of `input`.
    #[inline]
    fn common_prefix_search(&self, input: &[u8], mut f: impl FnMut(usize, u32)) {
        let mut node_idx = 0usize;
        for (i, &b) in input.iter().enumerate() {
            let Some(next) = self.find_child(node_idx, b) else {
                break;
            };
            node_idx = next;
            let tid = self.nodes[node_idx].token_id;
            if tid != NO_TOKEN {
                f(i + 1, tid);
            }
        }
    }
}

#[derive(Debug, Clone)]
struct AddedTokenEntry {
    id: u32,
    content: String,
}

#[derive(Debug, Clone)]
enum PreTokenizer {
    None,
    Metaspace { replacement: char },
}

#[derive(Debug, Clone)]
enum PostProcessor {
    None,
    TemplateSingle(Vec<TemplatePiece>),
}

#[derive(Debug, Clone)]
enum TemplatePiece {
    Sequence,
    SpecialToken(Vec<u32>),
}

#[derive(Debug, Clone)]
enum Model {
    Unigram {
        scores: Vec<f64>,
        trie: ByteTrie,
        unk_id: u32,
        unk_score: f64,
        byte_fallback: bool,
        byte_token_ids: Box<[Option<u32>; 256]>,
    },
    WordLevel {
        unk_id: Option<u32>,
    },
}

#[derive(Debug, Clone)]
pub struct Tokenizer {
    padding: Option<PaddingParams>,
    added_tokens: Vec<AddedTokenEntry>,
    added_token_first_bytes: [bool; 256],
    token_to_id: HashMap<String, u32>,
    pre_tokenizer: PreTokenizer,
    post_processor: PostProcessor,
    model: Model,
}

impl Tokenizer {
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, String> {
        let raw = fs::read_to_string(path.as_ref())
            .map_err(|e| format!("Failed to read tokenizer file: {e}"))?;
        Self::from_str(&raw)
    }

    /// No-op compatibility method: inference tokenizer never truncates, so full
    /// text always enters the sliding window.
    pub fn with_truncation(&mut self, _trunc: Option<()>) -> Result<&mut Self, String> {
        Ok(self)
    }

    pub fn get_padding(&self) -> Option<&PaddingParams> {
        self.padding.as_ref()
    }

    pub fn token_to_id(&self, token: &str) -> Option<u32> {
        self.token_to_id.get(token).copied()
    }

    pub fn encode(&self, text: &str, add_special_tokens: bool) -> Result<Encoding, String> {
        let mut raw_ids: Vec<u32> = Vec::new();
        let mut raw_offsets: Vec<(usize, usize)> = Vec::new();

        if !text.is_empty() {
            self.encode_with_added_tokens(text, &mut raw_ids, &mut raw_offsets)?;
        }

        if add_special_tokens {
            if let PostProcessor::TemplateSingle(ref pieces) = self.post_processor {
                let mut ids = Vec::with_capacity(raw_ids.len() + 2);
                let mut offsets = Vec::with_capacity(raw_offsets.len() + 2);
                for piece in pieces {
                    match piece {
                        TemplatePiece::Sequence => {
                            ids.extend_from_slice(&raw_ids);
                            offsets.extend_from_slice(&raw_offsets);
                        }
                        TemplatePiece::SpecialToken(special_ids) => {
                            for &sid in special_ids {
                                ids.push(sid);
                                offsets.push((0, 0));
                            }
                        }
                    }
                }
                let attention_mask = vec![1u32; ids.len()];
                return Ok(Encoding {
                    ids,
                    attention_mask,
                    offsets,
                });
            }
        }

        let attention_mask = vec![1u32; raw_ids.len()];
        Ok(Encoding {
            ids: raw_ids,
            attention_mask,
            offsets: raw_offsets,
        })
    }

    fn encode_with_added_tokens(
        &self,
        text: &str,
        out_ids: &mut Vec<u32>,
        out_offsets: &mut Vec<(usize, usize)>,
    ) -> Result<(), String> {
        if self.added_tokens.is_empty() {
            return self.encode_segment(text, 0, out_ids, out_offsets);
        }

        // Fast check: scan for any added token occurrence (leftmost-longest).
        // Because every non-empty added token is valid UTF-8, its first byte is
        // always a UTF-8 leading byte (never a continuation byte 0x80..=0xBF),
        // so any byte hit in `added_token_first_bytes` is a valid char boundary.
        let bytes = text.as_bytes();
        let first_bytes = &self.added_token_first_bytes;
        let mut seg_start = 0usize;
        let mut pos = 0usize;
        while pos < bytes.len() {
            while pos < bytes.len() && !first_bytes[bytes[pos] as usize] {
                pos += 1;
            }
            if pos >= bytes.len() {
                break;
            }
            let mut matched: Option<&AddedTokenEntry> = None;
            for entry in &self.added_tokens {
                let eb = entry.content.as_bytes();
                if !eb.is_empty()
                    && bytes[pos..].starts_with(eb)
                    && matched.is_none_or(|m| eb.len() > m.content.len())
                {
                    matched = Some(entry);
                }
            }
            if let Some(entry) = matched {
                if pos > seg_start {
                    self.encode_segment(&text[seg_start..pos], seg_start, out_ids, out_offsets)?;
                }
                let end = pos + entry.content.len();
                out_ids.push(entry.id);
                out_offsets.push((pos, end));
                pos = end;
                seg_start = end;
            } else {
                // Advance by one UTF-8 char on a first-byte false positive.
                let ch_len = text[pos..].chars().next().map_or(1, char::len_utf8);
                pos += ch_len;
            }
        }

        if seg_start < text.len() {
            self.encode_segment(&text[seg_start..], seg_start, out_ids, out_offsets)?;
        }
        Ok(())
    }

    fn encode_segment(
        &self,
        segment: &str,
        base_offset: usize,
        out_ids: &mut Vec<u32>,
        out_offsets: &mut Vec<(usize, usize)>,
    ) -> Result<(), String> {
        if segment.is_empty() {
            return Ok(());
        }

        match &self.pre_tokenizer {
            PreTokenizer::None => {
                self.encode_normalized(segment, None, base_offset, out_ids, out_offsets)
            }
            PreTokenizer::Metaspace { replacement } => {
                let repl = *replacement;
                let repl_len = repl.len_utf8();
                let mut norm = String::with_capacity(segment.len() + 16);
                let mut norm_to_orig: Vec<usize> = Vec::with_capacity(segment.len() + 17);

                for (rel_idx, ch) in segment.char_indices() {
                    let orig_pos = base_offset + rel_idx;
                    if ch == ' ' {
                        norm.push(repl);
                        for _ in 0..repl_len {
                            norm_to_orig.push(orig_pos);
                        }
                    } else {
                        let ch_len = ch.len_utf8();
                        norm.push(ch);
                        for k in 0..ch_len {
                            norm_to_orig.push(orig_pos + k);
                        }
                    }
                }
                norm_to_orig.push(base_offset + segment.len());

                self.encode_normalized(
                    &norm,
                    Some(&norm_to_orig),
                    base_offset,
                    out_ids,
                    out_offsets,
                )
            }
        }
    }

    fn encode_normalized(
        &self,
        sentence: &str,
        norm_to_orig: Option<&[usize]>,
        base_offset: usize,
        out_ids: &mut Vec<u32>,
        out_offsets: &mut Vec<(usize, usize)>,
    ) -> Result<(), String> {
        let map_offset = |pos: usize| -> usize {
            match norm_to_orig {
                Some(map) => map[pos],
                None => base_offset + pos,
            }
        };

        match &self.model {
            Model::Unigram {
                scores,
                trie,
                unk_id,
                unk_score,
                byte_fallback,
                byte_token_ids,
            } => {
                let size = sentence.len();
                let bytes = sentence.as_bytes();

                #[derive(Clone, Copy)]
                struct BestPathNode {
                    id: u32,
                    best_path_score: f64,
                    starts_at: usize,
                }

                let mut best = vec![
                    BestPathNode {
                        id: 0,
                        best_path_score: 0.0,
                        starts_at: usize::MAX,
                    };
                    size + 1
                ];

                let mut starts_at = 0usize;
                while starts_at < size {
                    let prev_score = best[starts_at].best_path_score;
                    let mblen = sentence[starts_at..].chars().next().unwrap().len_utf8();
                    let mut has_single_node = false;

                    trie.common_prefix_search(&bytes[starts_at..], |len, tid| {
                        let key_pos = starts_at + len;
                        let cand = scores[tid as usize] + prev_score;
                        let target = &mut best[key_pos];
                        if target.starts_at == usize::MAX || cand > target.best_path_score {
                            target.best_path_score = cand;
                            target.starts_at = starts_at;
                            target.id = tid;
                        }
                        if len == mblen {
                            has_single_node = true;
                        }
                    });

                    if !has_single_node {
                        let key_pos = starts_at + mblen;
                        let cand = *unk_score + prev_score;
                        let target = &mut best[key_pos];
                        if target.starts_at == usize::MAX || cand > target.best_path_score {
                            target.best_path_score = cand;
                            target.starts_at = starts_at;
                            target.id = *unk_id;
                        }
                    }

                    starts_at += mblen;
                }

                // Backtrack and fuse adjacent UNK nodes (matches tokenizers fuse_unk=true).
                let mut pieces: Vec<(usize, usize, u32, bool)> = Vec::new();
                let mut ends_at = size;
                let mut fused_unk: Option<(usize, usize)> = None;

                while ends_at > 0 {
                    let node = best[ends_at];
                    let s = node.starts_at;
                    if s == usize::MAX {
                        return Err("Unigram Viterbi failed to find a valid path".to_string());
                    }
                    if node.id == *unk_id {
                        fused_unk = match fused_unk {
                            Some((_, fe)) => Some((s, fe)),
                            None => Some((s, ends_at)),
                        };
                    } else {
                        if let Some((fs, fe)) = fused_unk.take() {
                            pieces.push((fs, fe, *unk_id, true));
                        }
                        pieces.push((s, ends_at, node.id, false));
                    }
                    ends_at = s;
                }
                if let Some((fs, fe)) = fused_unk.take() {
                    pieces.push((fs, fe, *unk_id, true));
                }
                pieces.reverse();

                for (s, e, tid, is_unk) in pieces {
                    let orig_span = (map_offset(s), map_offset(e));
                    if is_unk {
                        // In tokenizers::models::unigram, a fused unk piece is looked up
                        // in vocab first (in case it happens to be a valid token), then
                        // decomposed via byte_fallback if enabled, otherwise unk_id.
                        if let Some(&known_id) = self.token_to_id.get(&sentence[s..e]) {
                            out_ids.push(known_id);
                            out_offsets.push(orig_span);
                            continue;
                        }
                        if *byte_fallback {
                            let piece_bytes = &bytes[s..e];
                            if piece_bytes
                                .iter()
                                .all(|&b| byte_token_ids[b as usize].is_some())
                            {
                                for &b in piece_bytes {
                                    out_ids.push(byte_token_ids[b as usize].unwrap());
                                    out_offsets.push(orig_span);
                                }
                                continue;
                            }
                        }
                        out_ids.push(*unk_id);
                        out_offsets.push(orig_span);
                    } else {
                        out_ids.push(tid);
                        out_offsets.push(orig_span);
                    }
                }
                Ok(())
            }
            Model::WordLevel { unk_id } => {
                let id = self
                    .token_to_id
                    .get(sentence)
                    .copied()
                    .or(*unk_id)
                    .ok_or_else(|| format!("Unknown WordLevel token: {sentence}"))?;
                out_ids.push(id);
                out_offsets.push((map_offset(0), map_offset(sentence.len())));
                Ok(())
            }
        }
    }
}

#[derive(Deserialize)]
struct TokenizerJson {
    #[serde(default)]
    padding: Option<PaddingJson>,
    #[serde(default)]
    added_tokens: Vec<AddedTokenJson>,
    #[serde(default)]
    pre_tokenizer: Option<PreTokenizerJson>,
    #[serde(default)]
    post_processor: Option<PostProcessorJson>,
    model: ModelJson,
}

#[derive(Deserialize)]
struct PaddingJson {
    pad_id: u32,
}

#[derive(Deserialize)]
struct AddedTokenJson {
    id: u32,
    content: String,
}

#[derive(Deserialize)]
struct PreTokenizerJson {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    replacement: Option<String>,
}

#[derive(Deserialize)]
struct PostProcessorJson {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    single: Vec<serde_json::Value>,
    #[serde(default)]
    special_tokens: HashMap<String, SpecialTokenSpec>,
}

#[derive(Deserialize)]
struct SpecialTokenSpec {
    ids: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum ModelJson {
    Unigram {
        unk_id: Option<u32>,
        vocab: Vec<(String, f64)>,
        #[serde(default)]
        byte_fallback: bool,
    },
    WordLevel {
        vocab: HashMap<String, u32>,
        #[serde(default)]
        unk_token: Option<String>,
    },
}

impl FromStr for Tokenizer {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let parsed: TokenizerJson =
            serde_json::from_str(s).map_err(|e| format!("Invalid tokenizer JSON: {e}"))?;

        let padding = parsed.padding.map(|p| PaddingParams { pad_id: p.pad_id });

        let mut added_tokens: Vec<AddedTokenEntry> = parsed
            .added_tokens
            .into_iter()
            .map(|t| AddedTokenEntry {
                id: t.id,
                content: t.content,
            })
            .collect();
        // Sort descending by length for deterministic leftmost-longest matching.
        added_tokens.sort_by_key(|a| std::cmp::Reverse(a.content.len()));
        let mut added_token_first_bytes = [false; 256];
        for entry in &added_tokens {
            if let Some(&first) = entry.content.as_bytes().first() {
                added_token_first_bytes[first as usize] = true;
            }
        }

        let pre_tokenizer = match parsed.pre_tokenizer {
            None => PreTokenizer::None,
            Some(pt) if pt.kind == "Metaspace" => {
                let repl = pt
                    .replacement
                    .as_deref()
                    .and_then(|r| r.chars().next())
                    .unwrap_or('▁');
                PreTokenizer::Metaspace { replacement: repl }
            }
            Some(pt) => {
                return Err(format!("Unsupported pre_tokenizer type: {}", pt.kind));
            }
        };

        let post_processor = match parsed.post_processor {
            None => PostProcessor::None,
            Some(pp) if pp.kind == "TemplateProcessing" => {
                let mut pieces = Vec::with_capacity(pp.single.len());
                for item in &pp.single {
                    if item.get("Sequence").is_some() {
                        pieces.push(TemplatePiece::Sequence);
                    } else if let Some(st) = item.get("SpecialToken") {
                        let key = st.get("id").and_then(|v| v.as_str()).ok_or_else(|| {
                            "Missing SpecialToken.id in post_processor".to_string()
                        })?;
                        let spec = pp.special_tokens.get(key).ok_or_else(|| {
                            format!("Unknown special_token '{key}' in post_processor")
                        })?;
                        pieces.push(TemplatePiece::SpecialToken(spec.ids.clone()));
                    }
                }
                PostProcessor::TemplateSingle(pieces)
            }
            Some(pp) => {
                return Err(format!("Unsupported post_processor type: {}", pp.kind));
            }
        };

        let mut token_to_id: HashMap<String, u32>;
        let model = match parsed.model {
            ModelJson::Unigram {
                unk_id,
                vocab,
                byte_fallback,
            } => {
                let unk_id = unk_id.ok_or_else(|| "Unigram model missing unk_id".to_string())?;
                if vocab.is_empty() {
                    return Err("Unigram model has empty vocab".to_string());
                }

                token_to_id = HashMap::with_capacity(vocab.len() + added_tokens.len());
                let mut scores = Vec::with_capacity(vocab.len());
                let mut min_score = f64::INFINITY;
                let mut byte_token_ids = [None; 256];

                for (idx, (piece, score)) in vocab.iter().enumerate() {
                    let id = idx as u32;
                    scores.push(*score);
                    if *score < min_score {
                        min_score = *score;
                    }
                    token_to_id.entry(piece.clone()).or_insert(id);

                    // Parse `<0xXX>` byte fallback tokens once at load time.
                    if piece.len() == 6 && piece.starts_with("<0x") && piece.ends_with('>') {
                        if let Ok(b) = u8::from_str_radix(&piece[3..5], 16) {
                            byte_token_ids[b as usize] = Some(id);
                        }
                    }
                }

                let trie_entries: Vec<(&[u8], u32)> = vocab
                    .iter()
                    .enumerate()
                    .filter(|(_, (piece, _))| !piece.is_empty())
                    .map(|(idx, (piece, _))| (piece.as_bytes(), idx as u32))
                    .collect();
                let trie = ByteTrie::build(trie_entries);

                Model::Unigram {
                    scores,
                    trie,
                    unk_id,
                    unk_score: min_score - K_UNK_PENALTY,
                    byte_fallback,
                    byte_token_ids: Box::new(byte_token_ids),
                }
            }
            ModelJson::WordLevel { vocab, unk_token } => {
                let unk_id = unk_token.as_deref().and_then(|u| vocab.get(u).copied());
                token_to_id = vocab;
                Model::WordLevel { unk_id }
            }
        };

        for entry in &added_tokens {
            token_to_id.entry(entry.content.clone()).or_insert(entry.id);
        }

        Ok(Self {
            padding,
            added_tokens,
            added_token_first_bytes,
            token_to_id,
            pre_tokenizer,
            post_processor,
            model,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mini_unigram_json() -> &'static str {
        r#"{
            "version": "1.0",
            "padding": null,
            "added_tokens": [
                {"id": 0, "content": "<unk>", "special": true},
                {"id": 1, "content": "<s>", "special": true},
                {"id": 2, "content": "</s>", "special": true},
                {"id": 3, "content": "<pad>", "special": true}
            ],
            "normalizer": null,
            "pre_tokenizer": {
                "type": "Metaspace",
                "replacement": "▁",
                "prepend_scheme": "never",
                "split": false
            },
            "post_processor": {
                "type": "TemplateProcessing",
                "single": [
                    {"SpecialToken": {"id": "<s>", "type_id": 0}},
                    {"Sequence": {"id": "A", "type_id": 0}},
                    {"SpecialToken": {"id": "</s>", "type_id": 0}}
                ],
                "special_tokens": {
                    "<s>": {"id": "<s>", "ids": [1], "tokens": ["<s>"]},
                    "</s>": {"id": "</s>", "ids": [2], "tokens": ["</s>"]}
                }
            },
            "model": {
                "type": "Unigram",
                "unk_id": 0,
                "byte_fallback": true,
                "vocab": [
                    ["<unk>", 0.0],
                    ["<s>", 0.0],
                    ["</s>", 0.0],
                    ["<pad>", 0.0],
                    ["<0x0A>", 0.0],
                    ["<0x0D>", 0.0],
                    ["<0xF0>", 0.0],
                    ["<0x9F>", 0.0],
                    ["<0x9A>", 0.0],
                    ["<0x80>", 0.0],
                    ["▁", -1.0],
                    ["ab", -1.0],
                    ["a", -2.0],
                    ["b", -2.0],
                    ["▁b", -0.5]
                ]
            }
        }"#
    }

    #[test]
    fn test_unigram_metaspace_special_tokens_and_byte_fallback() {
        let tok = Tokenizer::from_str(mini_unigram_json()).unwrap();
        assert_eq!(tok.token_to_id("<pad>"), Some(3));

        // Empty input with and without special tokens
        let empty_no_sp = tok.encode("", false).unwrap();
        assert!(empty_no_sp.get_ids().is_empty());
        assert!(empty_no_sp.get_offsets().is_empty());

        let empty_sp = tok.encode("", true).unwrap();
        assert_eq!(empty_sp.get_ids(), &[1, 2]);
        assert_eq!(empty_sp.get_attention_mask(), &[1, 1]);
        assert_eq!(empty_sp.get_offsets(), &[(0, 0), (0, 0)]);

        // Metaspace offset mapping across "a b" -> "a" (0..1) + "▁b" (1..3)
        let enc = tok.encode("a b", true).unwrap();
        assert_eq!(enc.get_ids(), &[1, 12, 14, 2]);
        assert_eq!(enc.get_offsets(), &[(0, 0), (0, 1), (1, 3), (0, 0)]);

        // Fused unk byte fallback: "\r\n" -> <0x0D>, <0x0A> both with offset (2, 4)
        let crlf = tok.encode("ab\r\n🚀", false).unwrap();
        assert_eq!(crlf.get_ids(), &[11, 5, 4, 6, 7, 8, 9]);
        // "\r\n🚀" are all consecutive unknowns -> fused into a single span (2, 8)
        assert_eq!(
            crlf.get_offsets(),
            &[(0, 2), (2, 8), (2, 8), (2, 8), (2, 8), (2, 8), (2, 8)]
        );
    }

    #[test]
    fn test_added_token_literal_splitting() {
        let tok = Tokenizer::from_str(mini_unigram_json()).unwrap();
        let enc = tok.encode("a<s>b", false).unwrap();
        assert_eq!(enc.get_ids(), &[12, 1, 13]);
        assert_eq!(enc.get_offsets(), &[(0, 1), (1, 4), (4, 5)]);
    }

    fn extended_added_tokens_json() -> &'static str {
        r#"{
            "version": "1.0",
            "padding": null,
            "added_tokens": [
                {"id": 0, "content": "<unk>", "special": true},
                {"id": 1, "content": "<s>", "special": true},
                {"id": 2, "content": "</s>", "special": true},
                {"id": 3, "content": "<pad>", "special": true},
                {"id": 15, "content": "<s", "special": false},
                {"id": 16, "content": "<special>", "special": true},
                {"id": 17, "content": "【秘】", "special": true}
            ],
            "normalizer": null,
            "pre_tokenizer": {
                "type": "Metaspace",
                "replacement": "▁",
                "prepend_scheme": "never",
                "split": false
            },
            "post_processor": null,
            "model": {
                "type": "Unigram",
                "unk_id": 0,
                "byte_fallback": false,
                "vocab": [
                    ["<unk>", 0.0],
                    ["<s>", 0.0],
                    ["</s>", 0.0],
                    ["<pad>", 0.0],
                    ["田中", -1.0],
                    ["太郎", -1.0],
                    ["様", -1.0],
                    ["こ", -1.0],
                    ["ん", -1.0],
                    ["<", -1.0],
                    ["a", -1.0],
                    ["b", -1.0],
                    ["▁", -1.0],
                    ["🚀", -1.0],
                    ["!", -1.0]
                ]
            }
        }"#
    }

    /// Reference brute-force added-token splitter (without first-byte table) for parity testing.
    fn encode_reference_bruteforce(tok: &Tokenizer, text: &str) -> (Vec<u32>, Vec<(usize, usize)>) {
        let bytes = text.as_bytes();
        let mut out_ids = Vec::new();
        let mut out_offsets = Vec::new();
        let mut seg_start = 0usize;
        let mut pos = 0usize;
        while pos < bytes.len() {
            let mut matched: Option<&AddedTokenEntry> = None;
            for entry in &tok.added_tokens {
                let eb = entry.content.as_bytes();
                if !eb.is_empty()
                    && bytes[pos..].starts_with(eb)
                    && matched.is_none_or(|m| eb.len() > m.content.len())
                {
                    matched = Some(entry);
                }
            }
            if let Some(entry) = matched {
                if pos > seg_start {
                    tok.encode_segment(
                        &text[seg_start..pos],
                        seg_start,
                        &mut out_ids,
                        &mut out_offsets,
                    )
                    .unwrap();
                }
                let end = pos + entry.content.len();
                out_ids.push(entry.id);
                out_offsets.push((pos, end));
                pos = end;
                seg_start = end;
            } else {
                let ch_len = text[pos..].chars().next().map_or(1, char::len_utf8);
                pos += ch_len;
            }
        }
        if seg_start < text.len() {
            tok.encode_segment(
                &text[seg_start..],
                seg_start,
                &mut out_ids,
                &mut out_offsets,
            )
            .unwrap();
        }
        (out_ids, out_offsets)
    }

    #[test]
    fn test_added_token_first_byte_filter_parity_and_utf8_boundaries() {
        let tok = Tokenizer::from_str(extended_added_tokens_json()).unwrap();

        // 1. Plain Japanese text (no added tokens, including chars sharing UTF-8 leading byte 0xE3 with "【秘】")
        let plain_ja = "田中太郎様こん";
        let enc_ja = tok.encode(plain_ja, false).unwrap();
        let (ref_ids, ref_offsets) = encode_reference_bruteforce(&tok, plain_ja);
        assert_eq!(enc_ja.get_ids(), ref_ids.as_slice());
        assert_eq!(enc_ja.get_offsets(), ref_offsets.as_slice());
        assert_eq!(enc_ja.get_ids(), &[4, 5, 6, 7, 8]);
        assert_eq!(
            enc_ja.get_offsets(),
            &[(0, 6), (6, 12), (12, 15), (15, 18), (18, 21)]
        );

        // 2. False-positive '<' characters (literal '<', partial prefix, trailing '<')
        let false_pos = "a < b <not_a_token> <";
        let enc_fp = tok.encode(false_pos, false).unwrap();
        let (ref_ids, ref_offsets) = encode_reference_bruteforce(&tok, false_pos);
        assert_eq!(enc_fp.get_ids(), ref_ids.as_slice());
        assert_eq!(enc_fp.get_offsets(), ref_offsets.as_slice());
        // Verify every offset lands on valid UTF-8 char boundaries
        for &(s, e) in enc_fp.get_offsets() {
            assert!(false_pos.is_char_boundary(s) && false_pos.is_char_boundary(e));
            assert!(s <= e && e <= false_pos.len());
        }

        // 3. Overlapping added tokens ("<s" vs "<s>" vs "<special>"): leftmost-longest wins
        let overlap = "a<s><special><s!b";
        let enc_ov = tok.encode(overlap, false).unwrap();
        let (ref_ids, ref_offsets) = encode_reference_bruteforce(&tok, overlap);
        assert_eq!(enc_ov.get_ids(), ref_ids.as_slice());
        assert_eq!(enc_ov.get_offsets(), ref_offsets.as_slice());
        assert_eq!(enc_ov.get_ids(), &[10, 1, 16, 15, 14, 11]);
        assert_eq!(
            enc_ov.get_offsets(),
            &[(0, 1), (1, 4), (4, 13), (13, 15), (15, 16), (16, 17)]
        );

        // 4. Multi-byte UTF-8 boundaries surrounding both ASCII and multi-byte added tokens
        // "こ" starts with 0xE3 (same first byte as "【秘】") and "🚀" is a 4-byte UTF-8 char
        let multibyte = "こん🚀田中<s>【秘】太郎<b🚀<";
        let enc_mb = tok.encode(multibyte, false).unwrap();
        let (ref_ids, ref_offsets) = encode_reference_bruteforce(&tok, multibyte);
        assert_eq!(enc_mb.get_ids(), ref_ids.as_slice());
        assert_eq!(enc_mb.get_offsets(), ref_offsets.as_slice());
        for &(s, e) in enc_mb.get_offsets() {
            assert!(multibyte.is_char_boundary(s) && multibyte.is_char_boundary(e));
            assert!(s <= e && e <= multibyte.len());
        }
        // Verify exact slices for the added tokens inside multibyte text
        let s_idx = enc_mb.get_ids().iter().position(|&id| id == 1).unwrap();
        let (s0, s1) = enc_mb.get_offsets()[s_idx];
        assert_eq!(&multibyte[s0..s1], "<s>");
        let hi_idx = enc_mb.get_ids().iter().position(|&id| id == 17).unwrap();
        let (h0, h1) = enc_mb.get_offsets()[hi_idx];
        assert_eq!(&multibyte[h0..h1], "【秘】");
    }

    #[test]
    fn test_invalid_tokenizer_json_fails_cleanly() {
        assert!(Tokenizer::from_str("{not valid json").is_err());
        assert!(Tokenizer::from_file("/nonexistent/path/tokenizer.json").is_err());
    }
}
