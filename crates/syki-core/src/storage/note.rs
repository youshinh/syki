//! Encoding-aware atomic note I/O (`UTF-8`, `Shift_JIS`, `EUC-JP`) with
//! optimistic concurrency signature checks (`expect_sig`).

use std::io::Read as _;
use std::path::{Path, PathBuf};

use crate::storage::{atomic, DecodedNote, StorageError};
#[cfg(feature = "full")]
use crate::storage::{LoadedNote, TextSignature};

const SNIPPET_INITIAL_BYTES: usize = 4096;
const SNIPPET_MAX_BYTES: usize = 16384;
const PREVIEW_ENCODING_SLACK_BYTES: usize = 16;

/// Strips Windows verbatim (`\\?\` / `\\?\UNC\`) prefix if present.
pub fn strip_windows_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

/// Canonicalizes `path` (falling back to `path` if it does not exist yet)
/// and strips the Windows `\\?\` verbatim prefix so all callers compare identical paths.
pub fn normalize_fs_path(path: &Path) -> PathBuf {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    strip_windows_verbatim_prefix(&abs)
}

/// Note file reader/writer with lossless Japanese encoding preservation.
pub struct NoteFileStore;

impl NoteFileStore {
    /// Strictly detects encoding (`UTF-8` with/without BOM, `UTF-16LE/BE` with BOM
    /// or BOM-less UTF-16LE heuristic, strict `Shift_JIS`, strict `EUC-JP`)
    /// and decodes raw bytes to a UTF-8 string + canonical encoding name.
    pub fn decode_bytes_strict(raw: &[u8]) -> Result<(String, String), String> {
        if raw.is_empty() {
            return Ok((String::new(), "UTF-8".to_string()));
        }
        if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            if let Ok(s) = std::str::from_utf8(&raw[3..]) {
                return Ok((s.to_string(), "UTF-8".to_string()));
            }
        }
        if raw.starts_with(&[0xFF, 0xFE]) {
            if let Some(cow) =
                encoding_rs::UTF_16LE.decode_without_bom_handling_and_without_replacement(&raw[2..])
            {
                return Ok((cow.into_owned(), "UTF-16LE".to_string()));
            }
            return Err("invalid UTF-16LE byte sequence".to_string());
        }
        if raw.starts_with(&[0xFE, 0xFF]) {
            if let Some(cow) =
                encoding_rs::UTF_16BE.decode_without_bom_handling_and_without_replacement(&raw[2..])
            {
                return Ok((cow.into_owned(), "UTF-16BE".to_string()));
            }
            return Err("invalid UTF-16BE byte sequence".to_string());
        }
        // BOM-less UTF-16LE heuristic: must run before std::str::from_utf8 because NUL is valid UTF-8.
        if raw.len() >= 2 && raw.len().is_multiple_of(2) && raw.contains(&0x00) {
            let pairs = raw.len() / 2;
            let odd_nuls = raw.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
            let even_non_nuls = raw.iter().step_by(2).filter(|&&b| b != 0).count();
            if odd_nuls * 10 > pairs * 4 && even_non_nuls * 10 >= pairs * 5 {
                if let Some(cow) =
                    encoding_rs::UTF_16LE.decode_without_bom_handling_and_without_replacement(raw)
                {
                    let s = cow.into_owned();
                    if !s.contains('\0') {
                        return Ok((s, "UTF-16LE".to_string()));
                    }
                }
            }
        }
        if let Ok(s) = std::str::from_utf8(raw) {
            return Ok((s.to_string(), "UTF-8".to_string()));
        }
        if let Some(cow) =
            encoding_rs::SHIFT_JIS.decode_without_bom_handling_and_without_replacement(raw)
        {
            return Ok((cow.into_owned(), "Shift_JIS".to_string()));
        }
        if let Some(cow) =
            encoding_rs::EUC_JP.decode_without_bom_handling_and_without_replacement(raw)
        {
            return Ok((cow.into_owned(), "EUC-JP".to_string()));
        }
        Err("failed to decode input as UTF-8, UTF-16, Shift_JIS, or EUC-JP".to_string())
    }

    /// Detects encoding (`UTF-8` with/without BOM, `UTF-16LE/BE`, strict `Shift_JIS`,
    /// strict `EUC-JP`) and decodes raw bytes to a UTF-8 string + canonical encoding name.
    /// When strict decoding fails (e.g. a Shift_JIS file containing a stray invalid byte),
    /// selects the lossy candidate with the fewest replacement characters (`U+FFFD`) instead
    /// of unconditionally mangling the entire file as lossy UTF-8.
    pub fn decode_bytes(raw: &[u8]) -> (String, String) {
        if let Ok(decoded) = Self::decode_bytes_strict(raw) {
            return decoded;
        }
        let utf8_text = String::from_utf8_lossy(raw).into_owned();
        let utf8_rep = utf8_text.chars().filter(|&c| c == '\u{FFFD}').count();

        let (sjis_cow, _) = encoding_rs::SHIFT_JIS.decode_without_bom_handling(raw);
        let sjis_rep = sjis_cow.chars().filter(|&c| c == '\u{FFFD}').count();

        let (euc_cow, _) = encoding_rs::EUC_JP.decode_without_bom_handling(raw);
        let euc_rep = euc_cow.chars().filter(|&c| c == '\u{FFFD}').count();

        if sjis_rep < utf8_rep && sjis_rep <= euc_rep {
            (sjis_cow.into_owned(), "Shift_JIS".to_string())
        } else if euc_rep < utf8_rep && euc_rep < sjis_rep {
            (euc_cow.into_owned(), "EUC-JP".to_string())
        } else {
            (utf8_text, "UTF-8".to_string())
        }
    }

    fn legacy_encoding_name(encoding: &str) -> Option<&'static str> {
        let enc = encoding.trim().to_ascii_lowercase();
        match enc.as_str() {
            "shift_jis" | "shift-jis" | "sjis" | "cp932" => Some("Shift_JIS"),
            "euc-jp" | "eucjp" => Some("EUC-JP"),
            _ => None,
        }
    }

    fn encode_str_cow<'a>(content: &'a str, encoding: &str) -> (std::borrow::Cow<'a, [u8]>, bool) {
        let enc = encoding.trim().to_ascii_lowercase();
        match enc.as_str() {
            "utf-16le" | "utf16le" => {
                let mut bytes = Vec::with_capacity(2 + content.len().saturating_mul(2));
                bytes.extend_from_slice(&[0xFF, 0xFE]);
                for unit in content.encode_utf16() {
                    bytes.extend_from_slice(&unit.to_le_bytes());
                }
                (std::borrow::Cow::Owned(bytes), true)
            }
            "utf-16be" | "utf16be" => {
                let mut bytes = Vec::with_capacity(2 + content.len().saturating_mul(2));
                bytes.extend_from_slice(&[0xFE, 0xFF]);
                for unit in content.encode_utf16() {
                    bytes.extend_from_slice(&unit.to_be_bytes());
                }
                (std::borrow::Cow::Owned(bytes), true)
            }
            "shift_jis" | "shift-jis" | "sjis" | "cp932" => {
                let (bytes, _, had_errors) = encoding_rs::SHIFT_JIS.encode(content);
                (bytes, !had_errors)
            }
            "euc-jp" | "eucjp" => {
                let (bytes, _, had_errors) = encoding_rs::EUC_JP.encode(content);
                (bytes, !had_errors)
            }
            _ => (
                std::borrow::Cow::Borrowed(content.as_bytes()),
                !content.starts_with('\u{FEFF}'),
            ),
        }
    }

    fn encode_str_for_write<'a>(
        content: &'a str,
        encoding: &str,
    ) -> Result<(std::borrow::Cow<'a, [u8]>, bool), StorageError> {
        let (bytes, lossless) = Self::encode_str_cow(content, encoding);
        if !lossless {
            if let Some(canonical) = Self::legacy_encoding_name(encoding) {
                return Err(StorageError::EncodingLossy {
                    encoding: canonical.to_string(),
                });
            }
        }
        Ok((bytes, lossless))
    }

    #[cfg(feature = "full")]
    pub fn read_note(path: &Path) -> Result<LoadedNote, StorageError> {
        let raw = std::fs::read(path)?;
        let sig = TextSignature::from_bytes(&raw);
        let (content, encoding_name) = Self::decode_bytes(&raw);
        Ok(LoadedNote {
            path: path.to_path_buf(),
            content,
            encoding_name,
            sig,
        })
    }

    /// Reads `path` and decodes its contents and canonical encoding name without
    /// computing a SHA-256 signature.
    pub fn read_note_fast(path: &Path) -> Result<DecodedNote, StorageError> {
        let raw = std::fs::read(path)?;
        let (content, encoding_name) = Self::decode_bytes(&raw);
        Ok(DecodedNote {
            path: path.to_path_buf(),
            content,
            encoding_name,
        })
    }

    /// Reads `path` and decodes its contents to UTF-8 without computing a SHA-256 signature.
    pub fn read_note_content(path: &Path) -> Result<String, StorageError> {
        let raw = std::fs::read(path)?;
        let (content, _) = Self::decode_bytes(&raw);
        Ok(content)
    }

    /// Reads a bounded prefix of `path` (at most `max_bytes` plus minimal
    /// encoding-detection slack) without computing a SHA-256 signature, decodes
    /// it with encoding auto-detection, and truncates the resulting UTF-8 string
    /// to at most `max_bytes` bytes on a valid character boundary.
    pub fn read_note_preview(path: &Path, max_bytes: usize) -> Result<String, StorageError> {
        let mut file = std::fs::File::open(path)?;
        if max_bytes == 0 {
            return Ok(String::new());
        }

        let read_limit = max_bytes.saturating_add(PREVIEW_ENCODING_SLACK_BYTES);
        let mut buf = Vec::with_capacity(read_limit.min(8192 + PREVIEW_ENCODING_SLACK_BYTES));
        let read_now = (&mut file).take(read_limit as u64).read_to_end(&mut buf)?;
        let truncated = read_now == read_limit;

        let mut text = Self::decode_prefix_bytes(&buf, truncated);
        if text.len() > max_bytes {
            let mut end = max_bytes;
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            text.truncate(end);
        }
        Ok(text)
    }

    /// Reads a bounded prefix of `path` (initially 4096 bytes, expanding up to
    /// 16384 bytes if leading lines are blank or the first non-empty line is
    /// incomplete) without computing a SHA-256 signature, and returns up to
    /// `max_chars` characters from the first non-empty trimmed line.
    pub fn read_note_snippet(path: &Path, max_chars: usize) -> Result<String, StorageError> {
        let mut file = std::fs::File::open(path)?;
        if max_chars == 0 {
            return Ok(String::new());
        }

        let mut buf = Vec::with_capacity(SNIPPET_INITIAL_BYTES);
        let mut limit = SNIPPET_INITIAL_BYTES;

        loop {
            let to_read = limit.saturating_sub(buf.len());
            let read_now = (&mut file).take(to_read as u64).read_to_end(&mut buf)?;
            let reached_eof = read_now < to_read;
            let truncated = !reached_eof;

            let text = Self::decode_prefix_bytes(&buf, truncated);
            if let Some((snippet, complete)) = extract_snippet_line(&text, max_chars) {
                if complete || reached_eof || limit >= SNIPPET_MAX_BYTES {
                    return Ok(snippet);
                }
            } else if reached_eof || limit >= SNIPPET_MAX_BYTES {
                return Ok(String::new());
            }

            limit = SNIPPET_MAX_BYTES;
        }
    }

    /// Strictly detects encoding and decodes a possibly truncated prefix of raw
    /// bytes (`UTF-8` with/without BOM, `UTF-16LE/BE` with BOM or BOM-less
    /// `UTF-16LE` heuristic, strict `Shift_JIS`, strict `EUC-JP`).
    ///
    /// When `truncated` is `true`, strips UTF-8 BOMs, aligns UTF-16 byte pairs
    /// and drops trailing unpaired high surrogates, trims up to 3 trailing
    /// incomplete UTF-8 / legacy Japanese bytes, and returns `Err` for invalid
    /// binary input without trimming a non-empty slice down to empty.
    pub fn decode_prefix_bytes_strict(
        raw: &[u8],
        truncated: bool,
    ) -> Result<(String, String), String> {
        if !truncated {
            return Self::decode_bytes_strict(raw);
        }
        if raw.is_empty() {
            return Ok((String::new(), "UTF-8".to_string()));
        }

        // UTF-8 with BOM: trim incomplete trailing UTF-8 sequence (up to 3 bytes)
        // before attempting other encodings.
        if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            let body = &raw[3..];
            match std::str::from_utf8(body) {
                Ok(s) => return Ok((s.to_string(), "UTF-8".to_string())),
                Err(e) if e.error_len().is_none() && body.len() - e.valid_up_to() <= 3 => {
                    if let Ok(s) = std::str::from_utf8(&body[..e.valid_up_to()]) {
                        return Ok((s.to_string(), "UTF-8".to_string()));
                    }
                }
                Err(_) => {}
            }
        }

        // Align UTF-16 byte pairs and drop trailing unpaired high surrogates.
        let base = align_truncated_utf16_prefix(raw);
        if base.starts_with(&[0xFF, 0xFE]) || base.starts_with(&[0xFE, 0xFF]) {
            return Self::decode_bytes_strict(base);
        }
        if base.len() >= 2 && base.len().is_multiple_of(2) && base.contains(&0x00) {
            if let Ok(decoded) = Self::decode_bytes_strict(base) {
                return Ok(decoded);
            }
        }

        // BOM-less UTF-8: check before Shift_JIS/EUC-JP so a truncated multi-byte
        // UTF-8 character at the buffer boundary is not misdetected as Shift_JIS.
        match std::str::from_utf8(base) {
            Ok(s) => return Ok((s.to_string(), "UTF-8".to_string())),
            Err(e) if e.error_len().is_none() && base.len() - e.valid_up_to() <= 3 => {
                if let Ok(s) = std::str::from_utf8(&base[..e.valid_up_to()]) {
                    return Ok((s.to_string(), "UTF-8".to_string()));
                }
            }
            Err(_) => {}
        }

        // Shift_JIS / EUC-JP: trim up to 3 trailing bytes on truncation, without
        // trimming a non-empty input down to an empty slice.
        for trim in 0..=3 {
            if base.len() > trim {
                let candidate = &base[..base.len() - trim];
                if let Ok(decoded) = Self::decode_bytes_strict(candidate) {
                    return Ok(decoded);
                }
            }
        }

        Err("failed to decode input as UTF-8, UTF-16, Shift_JIS, or EUC-JP".to_string())
    }

    fn decode_prefix_bytes(raw: &[u8], truncated: bool) -> String {
        if let Ok((text, _)) = Self::decode_prefix_bytes_strict(raw, truncated) {
            return text;
        }
        let base = if truncated {
            align_truncated_utf16_prefix(raw)
        } else {
            raw
        };
        Self::decode_bytes(base).0
    }

    #[cfg(feature = "full")]
    pub fn write_atomic(
        path: &Path,
        content: &str,
        encoding: &str,
    ) -> Result<TextSignature, StorageError> {
        let (bytes, _) = Self::encode_str_for_write(content, encoding)?;
        atomic::write_atomic_bytes(path, &bytes)?;
        Ok(TextSignature::from_bytes(&bytes))
    }

    /// Writes `content` atomically using `encoding` without computing a SHA-256 signature.
    ///
    /// Rejects lossy legacy (`Shift_JIS`, `EUC-JP`) writes with [`StorageError::EncodingLossy`]
    /// before touching disk. Returns `Ok(true)` when the encoding is lossless and `Ok(false)`
    /// when a leading UTF-8 BOM would be stripped on read.
    pub fn write_atomic_no_sig(
        path: &Path,
        content: &str,
        encoding: &str,
    ) -> Result<bool, StorageError> {
        let (bytes, lossless) = Self::encode_str_for_write(content, encoding)?;
        atomic::write_atomic_bytes(path, &bytes)?;
        Ok(lossless)
    }
}

fn align_truncated_utf16_prefix(raw: &[u8]) -> &[u8] {
    if raw.starts_with(&[0xFF, 0xFE]) {
        let mut end = raw.len();
        if end > 2 && end % 2 == 1 {
            end -= 1;
        }
        if end >= 4 {
            let last = u16::from_le_bytes([raw[end - 2], raw[end - 1]]);
            if (0xD800..=0xDBFF).contains(&last) {
                end -= 2;
            }
        }
        return &raw[..end];
    }
    if raw.starts_with(&[0xFE, 0xFF]) {
        let mut end = raw.len();
        if end > 2 && end % 2 == 1 {
            end -= 1;
        }
        if end >= 4 {
            let last = u16::from_be_bytes([raw[end - 2], raw[end - 1]]);
            if (0xD800..=0xDBFF).contains(&last) {
                end -= 2;
            }
        }
        return &raw[..end];
    }
    if raw.len() >= 2 && raw.contains(&0x00) {
        let mut end = raw.len() & !1;
        let pairs = end / 2;
        if pairs > 0 {
            let odd_nuls = raw[..end]
                .iter()
                .skip(1)
                .step_by(2)
                .filter(|&&b| b == 0)
                .count();
            let even_non_nuls = raw[..end].iter().step_by(2).filter(|&&b| b != 0).count();
            if odd_nuls * 10 > pairs * 4 && even_non_nuls * 10 >= pairs * 5 {
                if end >= 2 {
                    let last = u16::from_le_bytes([raw[end - 2], raw[end - 1]]);
                    if (0xD800..=0xDBFF).contains(&last) {
                        end -= 2;
                    }
                }
                return &raw[..end];
            }
        }
    }
    raw
}

fn extract_snippet_line(text: &str, max_chars: usize) -> Option<(String, bool)> {
    let mut rest = text;
    while !rest.is_empty() {
        let (line, has_newline) = match rest.find('\n') {
            Some(idx) => {
                let raw_line = &rest[..idx];
                rest = &rest[idx + 1..];
                (raw_line.strip_suffix('\r').unwrap_or(raw_line), true)
            }
            None => {
                let raw_line = rest;
                rest = "";
                (raw_line, false)
            }
        };
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            let mut snippet = String::new();
            let mut count = 0;
            for ch in trimmed.chars().take(max_chars) {
                snippet.push(ch);
                count += 1;
            }
            return Some((snippet, has_newline || count >= max_chars));
        }
    }
    None
}

/// Computes the `cyrb53` UTF-16 signature matching `DiskSync.sum(text)` in `frontend/js/disk_sync.js`.
pub fn cyrb53_utf16_sig(text: &str) -> String {
    let mut len: usize = 0;
    let mut h1: u32 = 0xdead_beef;
    let mut h2: u32 = 0x41c6_ce57;
    if !text.as_bytes().contains(&b'\r') {
        for ch in text.encode_utf16() {
            len += 1;
            h1 = (h1 ^ (ch as u32)).wrapping_mul(2654435761);
            h2 = (h2 ^ (ch as u32)).wrapping_mul(1597334677);
        }
    } else {
        let mut prev_cr = false;
        for ch in text.encode_utf16() {
            let unit = if ch == b'\r' as u16 {
                prev_cr = true;
                b'\n' as u16
            } else if ch == b'\n' as u16 && prev_cr {
                prev_cr = false;
                continue;
            } else {
                prev_cr = false;
                ch
            };
            len += 1;
            h1 = (h1 ^ (unit as u32)).wrapping_mul(2654435761);
            h2 = (h2 ^ (unit as u32)).wrapping_mul(1597334677);
        }
    }
    h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2246822507) ^ (h2 ^ (h2 >> 13)).wrapping_mul(3266489909);
    h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2246822507) ^ (h1 ^ (h1 >> 13)).wrapping_mul(3266489909);
    let value: u64 = 4294967296u64 * ((2097151u32 & h2) as u64) + (h1 as u64);
    format!("{len:x}-{value:x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "full")]
    use crate::storage::fixture_path;
    use tempfile::tempdir;

    fn encode_test_bytes(content: &str, encoding: &str) -> Vec<u8> {
        NoteFileStore::encode_str_cow(content, encoding)
            .0
            .into_owned()
    }

    #[cfg(feature = "full")]
    #[test]
    fn shift_jis_fixture_decodes_cleanly_and_round_trips() {
        let src = fixture_path("scraps/shift_jis_note.md");
        let original_bytes = std::fs::read(&src).expect("read sjis fixture");
        let loaded = NoteFileStore::read_note(&src).expect("read_note sjis");

        assert_eq!(loaded.encoding_name, "Shift_JIS");
        assert!(!loaded.content.contains('\u{FFFD}'));
        assert!(loaded.content.contains("日本語メモの読み込み互換性確認"));

        let dir = tempdir().expect("tempdir");
        let out_path = dir.path().join("sjis_out.md");
        let sig = NoteFileStore::write_atomic(&out_path, &loaded.content, &loaded.encoding_name)
            .expect("write sjis");
        assert_eq!(std::fs::read(&out_path).expect("re-read"), original_bytes);
        assert_eq!(sig, loaded.sig);
    }

    #[cfg(feature = "full")]
    #[test]
    fn shift_jis_csv_tsv_and_partially_invalid_sjis_decode_without_mojibake() {
        let dir = tempdir().expect("tempdir");
        let csv_path = dir.path().join("data.csv");
        let tsv_path = dir.path().join("data.tsv");

        let csv_sjis = encode_test_bytes("名前,備考\r\n陽伸,テスト①\r\n", "Shift_JIS");
        let tsv_sjis = encode_test_bytes("項目\t値\r\n売上\t1000円\r\n", "Shift_JIS");
        std::fs::write(&csv_path, &csv_sjis).expect("write csv");
        std::fs::write(&tsv_path, &tsv_sjis).expect("write tsv");

        let loaded_csv = NoteFileStore::read_note(&csv_path).expect("read csv");
        assert_eq!(loaded_csv.encoding_name, "Shift_JIS");
        assert_eq!(loaded_csv.content, "名前,備考\r\n陽伸,テスト①\r\n");

        let loaded_tsv = NoteFileStore::read_note(&tsv_path).expect("read tsv");
        assert_eq!(loaded_tsv.encoding_name, "Shift_JIS");
        assert_eq!(loaded_tsv.content, "項目\t値\r\n売上\t1000円\r\n");

        // Shift_JIS with a single stray invalid byte (0x80) must still decode as Shift_JIS
        // rather than falling back to lossy UTF-8 and turning the whole file into U+FFFD.
        let mut noisy = encode_test_bytes("日本語テスト,", "Shift_JIS");
        noisy.push(0x80);
        noisy.extend_from_slice(&encode_test_bytes(",末尾データ", "Shift_JIS"));
        let (decoded, enc) = NoteFileStore::decode_bytes(&noisy);
        assert_eq!(enc, "Shift_JIS");
        assert!(decoded.starts_with("日本語テスト,"));
        assert!(decoded.ends_with(",末尾データ"));
    }

    #[test]
    fn utf8_bom_is_stripped_cleanly() {
        let raw = [b"\xEF\xBB\xBF".as_slice(), "こんにちは".as_bytes()].concat();
        let (text, enc) = NoteFileStore::decode_bytes(&raw);
        assert_eq!(enc, "UTF-8");
        assert_eq!(text, "こんにちは");
    }

    #[test]
    fn cyrb53_utf16_sig_matches_disk_sync_js() {
        assert_eq!(
            cyrb53_utf16_sig("hello\r\nworld"),
            cyrb53_utf16_sig("hello\nworld")
        );
        assert_eq!(cyrb53_utf16_sig("hello\n世界"), "8-5be9f81d6a121");
    }

    #[test]
    fn decode_bytes_strict_handles_utf16_cp932_and_rejects_invalid() {
        // UTF-16LE with BOM
        let mut le_bom = vec![0xFF, 0xFE];
        for u in "hello日本語".encode_utf16() {
            le_bom.extend_from_slice(&u.to_le_bytes());
        }
        let (s, enc) = NoteFileStore::decode_bytes_strict(&le_bom).unwrap();
        assert_eq!(enc, "UTF-16LE");
        assert_eq!(s, "hello日本語");
        assert!(!s.contains('\0'));

        // BOM-less UTF-16LE
        let mut le_nobom = Vec::new();
        for u in "hello".encode_utf16() {
            le_nobom.extend_from_slice(&u.to_le_bytes());
        }
        let (s, enc) = NoteFileStore::decode_bytes_strict(&le_nobom).unwrap();
        assert_eq!(enc, "UTF-16LE");
        assert_eq!(s, "hello");

        // UTF-16BE with BOM
        let mut be_bom = vec![0xFE, 0xFF];
        for u in "テスト".encode_utf16() {
            be_bom.extend_from_slice(&u.to_be_bytes());
        }
        let (s, enc) = NoteFileStore::decode_bytes_strict(&be_bom).unwrap();
        assert_eq!(enc, "UTF-16BE");
        assert_eq!(s, "テスト");

        // Invalid binary bytes
        assert!(NoteFileStore::decode_bytes_strict(&[0x80, 0xFE, 0xFF, 0xFF]).is_err());
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_and_unc() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\Users\test\a.md")),
            PathBuf::from(r"C:\Users\test\a.md")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\a.md")),
            PathBuf::from(r"\\server\share\a.md")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"C:\Users\test\a.md")),
            PathBuf::from(r"C:\Users\test\a.md")
        );
    }

    #[cfg(feature = "full")]
    fn snippet_from_full_read(path: &Path, max_chars: usize) -> String {
        NoteFileStore::read_note(path)
            .expect("read_note")
            .content
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .chars()
            .take(max_chars)
            .collect()
    }

    #[cfg(feature = "full")]
    #[test]
    fn read_note_snippet_handles_all_supported_encodings() {
        let dir = tempdir().expect("tempdir");

        // 1. UTF-8 (no BOM) with leading blank lines and >120 chars
        let utf8_path = dir.path().join("utf8.md");
        let utf8_body = format!(
            "\n  \r\n  # 日本語タイトル {}  \nsecond line\n",
            "あ".repeat(150)
        );
        std::fs::write(&utf8_path, utf8_body.as_bytes()).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf8_path, 120).unwrap(),
            snippet_from_full_read(&utf8_path, 120)
        );

        // 2. UTF-8 with BOM
        let utf8_bom_path = dir.path().join("utf8_bom.md");
        let utf8_bom_bytes = [
            b"\xEF\xBB\xBF".as_slice(),
            "\n\n  BOM付き見出しテスト  \n本文\n".as_bytes(),
        ]
        .concat();
        std::fs::write(&utf8_bom_path, &utf8_bom_bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf8_bom_path, 120).unwrap(),
            "BOM付き見出しテスト"
        );
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf8_bom_path, 120).unwrap(),
            snippet_from_full_read(&utf8_bom_path, 120)
        );

        // 3. UTF-16LE with BOM
        let utf16le_path = dir.path().join("utf16le.md");
        let mut utf16le = vec![0xFF, 0xFE];
        for u in "\r\n  UTF-16LE日本語スニペット\r\n2行目".encode_utf16() {
            utf16le.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&utf16le_path, &utf16le).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf16le_path, 120).unwrap(),
            "UTF-16LE日本語スニペット"
        );

        // 4. BOM-less UTF-16LE
        let utf16le_nobom_path = dir.path().join("utf16le_nobom.md");
        let mut utf16le_nobom = Vec::new();
        for u in "\n  hello utf16le nobom\nsecond".encode_utf16() {
            utf16le_nobom.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&utf16le_nobom_path, &utf16le_nobom).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf16le_nobom_path, 120).unwrap(),
            "hello utf16le nobom"
        );

        // 5. UTF-16BE with BOM
        let utf16be_path = dir.path().join("utf16be.md");
        let mut utf16be = vec![0xFE, 0xFF];
        for u in "\n\tUTF-16BEテスト行\n次の行".encode_utf16() {
            utf16be.extend_from_slice(&u.to_be_bytes());
        }
        std::fs::write(&utf16be_path, &utf16be).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf16be_path, 120).unwrap(),
            "UTF-16BEテスト行"
        );

        // 6. Shift_JIS
        let sjis_path = dir.path().join("sjis.md");
        let sjis_bytes = encoding_rs::SHIFT_JIS
            .encode("\r\n  シフトJISの見出し行  \r\n本文テスト\r\n")
            .0;
        std::fs::write(&sjis_path, sjis_bytes.as_ref()).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&sjis_path, 120).unwrap(),
            "シフトJISの見出し行"
        );

        // 7. EUC-JP (include kanji whose byte sequence is rejected by strict Shift_JIS)
        let euc_path = dir.path().join("eucjp.md");
        let euc_bytes = encoding_rs::EUC_JP
            .encode("\n  日本語EUC-JP見出し行  \n本文テスト\n")
            .0;
        std::fs::write(&euc_path, euc_bytes.as_ref()).unwrap();
        assert_eq!(
            NoteFileStore::read_note(&euc_path).unwrap().encoding_name,
            "EUC-JP"
        );
        assert_eq!(
            NoteFileStore::read_note_snippet(&euc_path, 120).unwrap(),
            "日本語EUC-JP見出し行"
        );
        assert_eq!(
            NoteFileStore::read_note_snippet(&euc_path, 120).unwrap(),
            snippet_from_full_read(&euc_path, 120)
        );
    }

    #[test]
    fn read_note_snippet_handles_split_multibyte_boundaries() {
        let dir = tempdir().expect("tempdir");

        // UTF-8: 3-byte char ('あ' = E3 81 82) split across the 4096-byte boundary
        // (bytes 4094..4096 hold E3 81, which would be valid Shift_JIS if misdetected).
        let utf8_split = dir.path().join("utf8_split.md");
        let mut bytes = b"first line UTF-8\n".to_vec();
        bytes.resize(4094, b'a');
        bytes.extend_from_slice("あいうえお".as_bytes());
        std::fs::write(&utf8_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf8_split, 120).unwrap(),
            "first line UTF-8"
        );

        // UTF-8 with BOM + 4-byte emoji ('😀' = F0 9F 98 80) split at 4096 bytes
        let utf8_bom_split = dir.path().join("utf8_bom_split.md");
        let mut bytes = b"\xEF\xBB\xBF\n  BOM\xE3\x83\x86\xE3\x82\xB9\xE3\x83\x88\n".to_vec();
        bytes.resize(4095, b'x');
        bytes.extend_from_slice("😀🎉".as_bytes());
        std::fs::write(&utf8_bom_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf8_bom_split, 120).unwrap(),
            "BOMテスト"
        );

        // Shift_JIS: 2-byte char split across 4096-byte boundary
        let sjis_split = dir.path().join("sjis_split.md");
        let header = encoding_rs::SHIFT_JIS
            .encode("日本語シフトJIS見出し\n")
            .0
            .into_owned();
        let mut bytes = header;
        bytes.resize(4095, b'a');
        bytes.extend_from_slice(encoding_rs::SHIFT_JIS.encode("漢字テスト").0.as_ref());
        std::fs::write(&sjis_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&sjis_split, 120).unwrap(),
            "日本語シフトJIS見出し"
        );

        // EUC-JP: 2-byte char split across 4096-byte boundary
        let euc_split = dir.path().join("euc_split.md");
        let header = encoding_rs::EUC_JP
            .encode("日本語EUC見出し\n")
            .0
            .into_owned();
        let mut bytes = header;
        bytes.resize(4095, b'a');
        bytes.extend_from_slice(encoding_rs::EUC_JP.encode("漢字テスト").0.as_ref());
        std::fs::write(&euc_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&euc_split, 120).unwrap(),
            "日本語EUC見出し"
        );

        // UTF-16LE with BOM: surrogate pair ('😀' = D83D DE00) split across 4096-byte boundary
        let utf16le_split = dir.path().join("utf16le_split.md");
        let mut bytes = vec![0xFF, 0xFE];
        for u in "UTF16見出し\n".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        while bytes.len() < 4094 {
            bytes.extend_from_slice(&(b'a' as u16).to_le_bytes());
        }
        // Bytes 4094..4096 = high surrogate 0xD83D, 4096..4098 = low surrogate 0xDE00
        for u in "😀終了".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&utf16le_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf16le_split, 120).unwrap(),
            "UTF16見出し"
        );

        // UTF-16BE with BOM: surrogate pair split across 4096-byte boundary
        let utf16be_split = dir.path().join("utf16be_split.md");
        let mut bytes = vec![0xFE, 0xFF];
        for u in "UTF16BE見出し\n".encode_utf16() {
            bytes.extend_from_slice(&u.to_be_bytes());
        }
        while bytes.len() < 4094 {
            bytes.extend_from_slice(&(b'a' as u16).to_be_bytes());
        }
        for u in "😀終了".encode_utf16() {
            bytes.extend_from_slice(&u.to_be_bytes());
        }
        std::fs::write(&utf16be_split, &bytes).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&utf16be_split, 120).unwrap(),
            "UTF16BE見出し"
        );
    }

    #[test]
    fn read_note_snippet_expands_for_blank_lines_and_caps_at_16kb() {
        let dir = tempdir().expect("tempdir");

        // 6000 bytes of leading blank lines -> expands past 4096 up to 16384 and finds line
        let expanded_path = dir.path().join("expanded.md");
        let mut content = "\n".repeat(6000);
        content.push_str("  Found after 6000 blank lines  \nmore body");
        std::fs::write(&expanded_path, content.as_bytes()).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&expanded_path, 120).unwrap(),
            "Found after 6000 blank lines"
        );

        // Leading blank lines ending right before 4096 so line is truncated mid-snippet -> expands
        let partial_line_path = dir.path().join("partial_line.md");
        let mut content = "\n".repeat(4080);
        let expected_line = "X".repeat(120);
        content.push_str(&expected_line);
        content.push_str("TRAILING\n");
        std::fs::write(&partial_line_path, content.as_bytes()).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&partial_line_path, 120).unwrap(),
            expected_line
        );

        // > 16384 bytes of leading blank lines -> returns empty string without reading unbounded data
        let capped_path = dir.path().join("capped.md");
        let mut content = "\n".repeat(20_000);
        content.push_str("Unreachable beyond 16KB\n");
        std::fs::write(&capped_path, content.as_bytes()).unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&capped_path, 120).unwrap(),
            ""
        );

        // Empty file and max_chars == 0
        let empty_path = dir.path().join("empty.md");
        std::fs::write(&empty_path, b"").unwrap();
        assert_eq!(
            NoteFileStore::read_note_snippet(&empty_path, 120).unwrap(),
            ""
        );
        assert_eq!(
            NoteFileStore::read_note_snippet(&expanded_path, 0).unwrap(),
            ""
        );

        // Missing file returns Err
        assert!(NoteFileStore::read_note_snippet(&dir.path().join("missing.md"), 120).is_err());
    }

    #[cfg(feature = "full")]
    #[test]
    fn read_note_content_matches_read_note_across_encodings() {
        let dir = tempdir().expect("tempdir");

        // 1. UTF-8 (no BOM)
        let utf8_path = dir.path().join("utf8.md");
        std::fs::write(&utf8_path, "Hello UTF-8\n日本語テスト\n").unwrap();

        // 2. UTF-8 with BOM
        let utf8_bom_path = dir.path().join("utf8_bom.md");
        let utf8_bom_bytes = [
            b"\xEF\xBB\xBF".as_slice(),
            "BOM付きUTF-8\n2行目\n".as_bytes(),
        ]
        .concat();
        std::fs::write(&utf8_bom_path, &utf8_bom_bytes).unwrap();

        // 3. UTF-16LE with BOM
        let utf16le_path = dir.path().join("utf16le.md");
        let mut utf16le = vec![0xFF, 0xFE];
        for u in "UTF-16LEテスト\r\n2行目".encode_utf16() {
            utf16le.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&utf16le_path, &utf16le).unwrap();

        // 4. UTF-16BE with BOM
        let utf16be_path = dir.path().join("utf16be.md");
        let mut utf16be = vec![0xFE, 0xFF];
        for u in "UTF-16BEテスト\n次の行".encode_utf16() {
            utf16be.extend_from_slice(&u.to_be_bytes());
        }
        std::fs::write(&utf16be_path, &utf16be).unwrap();

        // 5. Shift_JIS (both repo fixture and generated)
        let sjis_fixture = fixture_path("scraps/shift_jis_note.md");

        // 6. EUC-JP
        let euc_path = dir.path().join("eucjp.md");
        let euc_bytes = encoding_rs::EUC_JP
            .encode("日本語EUC-JP本文\n2行目テスト\n")
            .0;
        std::fs::write(&euc_path, euc_bytes.as_ref()).unwrap();

        for path in [
            utf8_path,
            utf8_bom_path,
            utf16le_path,
            utf16be_path,
            sjis_fixture,
            euc_path,
        ] {
            let expected = NoteFileStore::read_note(&path).expect("read_note").content;
            let got = NoteFileStore::read_note_content(&path).expect("read_note_content");
            assert_eq!(got, expected, "mismatch for {}", path.display());
        }

        // Missing file returns Err
        assert!(NoteFileStore::read_note_content(&dir.path().join("missing.md")).is_err());
    }

    #[test]
    fn write_atomic_no_sig_reports_lossless_and_lossy_encodings() {
        let dir = tempdir().expect("tempdir");

        let utf8_path = dir.path().join("utf8.md");
        assert!(NoteFileStore::write_atomic_no_sig(&utf8_path, "Hello 日本語\n", "UTF-8").unwrap());
        assert_eq!(
            NoteFileStore::read_note_content(&utf8_path).unwrap(),
            "Hello 日本語\n"
        );

        let bom_path = dir.path().join("bom.md");
        assert!(!NoteFileStore::write_atomic_no_sig(&bom_path, "\u{FEFF}hello", "UTF-8").unwrap());

        let sjis_ok = dir.path().join("sjis_ok.md");
        assert!(NoteFileStore::write_atomic_no_sig(&sjis_ok, "日本語テスト", "Shift_JIS").unwrap());
        assert_eq!(
            NoteFileStore::read_note_content(&sjis_ok).unwrap(),
            "日本語テスト"
        );

        let sjis_lossy = dir.path().join("sjis_lossy.md");
        let original_sjis = encode_test_bytes("元の日本語メモ", "Shift_JIS");
        std::fs::write(&sjis_lossy, &original_sjis).unwrap();
        let err = NoteFileStore::write_atomic_no_sig(&sjis_lossy, "日本語 😀", "Shift_JIS")
            .expect_err("lossy Shift_JIS write must be rejected");
        assert!(
            matches!(err, StorageError::EncodingLossy { ref encoding } if encoding == "Shift_JIS"),
            "expected EncodingLossy for Shift_JIS, got {err:?}"
        );
        assert_eq!(
            std::fs::read(&sjis_lossy).unwrap(),
            original_sjis,
            "rejected lossy Shift_JIS write must leave existing file bytes intact"
        );

        let euc_lossy = dir.path().join("euc_lossy.md");
        let original_euc = encode_test_bytes("元のEUC日本語メモ", "EUC-JP");
        std::fs::write(&euc_lossy, &original_euc).unwrap();
        let err = NoteFileStore::write_atomic_no_sig(&euc_lossy, "日本語 😀", "EUC-JP")
            .expect_err("lossy EUC-JP write must be rejected");
        assert!(
            matches!(err, StorageError::EncodingLossy { ref encoding } if encoding == "EUC-JP"),
            "expected EncodingLossy for EUC-JP, got {err:?}"
        );
        assert_eq!(
            std::fs::read(&euc_lossy).unwrap(),
            original_euc,
            "rejected lossy EUC-JP write must leave existing file bytes intact"
        );
    }

    #[cfg(feature = "full")]
    #[test]
    fn utf16le_and_utf16be_round_trip_losslessly_with_bom_and_surrogates() {
        let dir = tempdir().expect("tempdir");
        let sample = "UTF-16 日本語テスト\r\n絵文字 😀🚀 とサロゲートペア 𠮟\n最終行";

        for (enc, bom) in [
            ("UTF-16LE", [0xFFu8, 0xFEu8]),
            ("UTF-16BE", [0xFEu8, 0xFFu8]),
        ] {
            let path = dir.path().join(format!("{enc}.md"));
            let lossless = NoteFileStore::write_atomic_no_sig(&path, sample, enc)
                .expect("UTF-16 write must succeed");
            assert!(lossless, "{enc} write must be lossless");

            let raw = std::fs::read(&path).expect("read written UTF-16 bytes");
            assert!(
                raw.starts_with(&bom),
                "{enc} must start with BOM {bom:02X?}"
            );

            let loaded = NoteFileStore::read_note(&path).expect("read_note UTF-16");
            assert_eq!(loaded.encoding_name, enc);
            assert_eq!(loaded.content, sample);
            assert_eq!(cyrb53_utf16_sig(&loaded.content), cyrb53_utf16_sig(sample));
        }
    }

    #[cfg(feature = "full")]
    #[test]
    fn read_note_fast_matches_read_note_across_encodings() {
        let dir = tempdir().expect("tempdir");

        let utf8_path = dir.path().join("utf8.md");
        std::fs::write(&utf8_path, "UTF-8 日本語\n2行目\n").unwrap();

        let utf8_bom_path = dir.path().join("utf8_bom.md");
        let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
        bom_bytes.extend_from_slice("BOM付きメモ\n".as_bytes());
        std::fs::write(&utf8_bom_path, bom_bytes).unwrap();

        let utf16le_path = dir.path().join("utf16le.md");
        NoteFileStore::write_atomic_no_sig(&utf16le_path, "UTF-16LE メモ\r\n絵文字 😀", "UTF-16LE")
            .unwrap();

        let utf16be_path = dir.path().join("utf16be.md");
        NoteFileStore::write_atomic_no_sig(&utf16be_path, "UTF-16BE メモ\n絵文字 🚀", "UTF-16BE")
            .unwrap();

        let sjis_path = dir.path().join("sjis.md");
        NoteFileStore::write_atomic_no_sig(&sjis_path, "日本語Shift_JIS\r\n2行目", "Shift_JIS")
            .unwrap();

        let euc_path = dir.path().join("euc.md");
        NoteFileStore::write_atomic_no_sig(&euc_path, "日本語EUC-JP\n2行目", "EUC-JP").unwrap();

        for path in [
            utf8_path,
            utf8_bom_path,
            utf16le_path,
            utf16be_path,
            sjis_path,
            euc_path,
        ] {
            let expected = NoteFileStore::read_note(&path).expect("read_note");
            let got = NoteFileStore::read_note_fast(&path).expect("read_note_fast");
            assert_eq!(
                got.path,
                expected.path,
                "path mismatch for {}",
                path.display()
            );
            assert_eq!(
                got.content,
                expected.content,
                "content mismatch for {}",
                path.display()
            );
            assert_eq!(
                got.encoding_name,
                expected.encoding_name,
                "encoding mismatch for {}",
                path.display()
            );
        }

        assert!(NoteFileStore::read_note_fast(&dir.path().join("missing.md")).is_err());
    }

    #[test]
    fn cyrb53_utf16_sig_matches_across_lf_crlf_and_cr_inputs() {
        fn reference_cyrb53(text: &str) -> String {
            let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
            let mut len: usize = 0;
            let mut h1: u32 = 0xdead_beef;
            let mut h2: u32 = 0x41c6_ce57;
            for ch in normalized.encode_utf16() {
                len += 1;
                h1 = (h1 ^ (ch as u32)).wrapping_mul(2654435761);
                h2 = (h2 ^ (ch as u32)).wrapping_mul(1597334677);
            }
            h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2246822507)
                ^ (h2 ^ (h2 >> 13)).wrapping_mul(3266489909);
            h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2246822507)
                ^ (h1 ^ (h1 >> 13)).wrapping_mul(3266489909);
            let value: u64 = 4294967296u64 * ((2097151u32 & h2) as u64) + (h1 as u64);
            format!("{len:x}-{value:x}")
        }

        let lf = "# タイトル 😀\nline 2 𠮟\n日本語3行目\n";
        let crlf = "# タイトル 😀\r\nline 2 𠮟\r\n日本語3行目\r\n";
        let cr = "# タイトル 😀\rline 2 𠮟\r日本語3行目\r";
        let mixed = "# タイトル 😀\r\nline 2 𠮟\r日本語3行目\n";

        let expected = reference_cyrb53(lf);
        assert_eq!(cyrb53_utf16_sig(lf), expected);
        assert_eq!(cyrb53_utf16_sig(crlf), expected);
        assert_eq!(cyrb53_utf16_sig(cr), expected);
        assert_eq!(cyrb53_utf16_sig(mixed), expected);

        for edge in [
            "",
            "\n",
            "\r",
            "\r\n",
            "\r\r\n",
            "\n\r",
            "\n\r\n",
            "\r\n\n",
            "trailing\r",
            "\rleading",
            "a\r\rb\r\nc\nd",
            "😀\r\n🚀\r𠮟\n",
        ] {
            assert_eq!(
                cyrb53_utf16_sig(edge),
                reference_cyrb53(edge),
                "mismatch for edge case {edge:?}"
            );
        }
    }

    #[test]
    fn decode_prefix_bytes_strict_handles_encodings_truncation_and_errors() {
        // Empty input
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(b"", false).unwrap(),
            ("".to_string(), "UTF-8".to_string())
        );
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(b"", true).unwrap(),
            ("".to_string(), "UTF-8".to_string())
        );

        // UTF-8 with BOM (complete and truncated mid-character)
        let utf8_bom = [b"\xEF\xBB\xBF".as_slice(), "あいう".as_bytes()].concat();
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&utf8_bom, false).unwrap(),
            ("あいう".to_string(), "UTF-8".to_string())
        );
        // 3-byte BOM + "あ"(3) + first byte of "い" = 7 bytes
        let (text, enc) = NoteFileStore::decode_prefix_bytes_strict(&utf8_bom[..7], true).unwrap();
        assert_eq!(text, "あ");
        assert!(!text.starts_with('\u{FEFF}'));
        assert_eq!(enc, "UTF-8");

        // BOM-less UTF-16LE (even cap, odd cap, and split surrogate pair)
        let mut bomless_utf16le = Vec::new();
        for u in "hello😀".encode_utf16() {
            bomless_utf16le.extend_from_slice(&u.to_le_bytes());
        }
        // Even cap: "hel" (6 bytes)
        let (text, enc) =
            NoteFileStore::decode_prefix_bytes_strict(&bomless_utf16le[..6], true).unwrap();
        assert_eq!(text, "hel");
        assert!(!text.contains('\0'));
        assert_eq!(enc, "UTF-16LE");
        // Odd cap: 7 bytes -> aligns to 6 bytes ("hel")
        let (text, enc) =
            NoteFileStore::decode_prefix_bytes_strict(&bomless_utf16le[..7], true).unwrap();
        assert_eq!(text, "hel");
        assert!(!text.contains('\0'));
        assert_eq!(enc, "UTF-16LE");
        // Split surrogate pair: "hello" (10 bytes) + high surrogate (2 bytes) = 12 bytes
        let (text, enc) =
            NoteFileStore::decode_prefix_bytes_strict(&bomless_utf16le[..12], true).unwrap();
        assert_eq!(text, "hello");
        assert_eq!(enc, "UTF-16LE");
        // Split surrogate pair at odd byte cap: 13 bytes
        let (text, enc) =
            NoteFileStore::decode_prefix_bytes_strict(&bomless_utf16le[..13], true).unwrap();
        assert_eq!(text, "hello");
        assert_eq!(enc, "UTF-16LE");

        // UTF-16LE with BOM (odd cap & split surrogate pair)
        let mut utf16le_bom = vec![0xFF, 0xFE];
        for u in "AB😀".encode_utf16() {
            utf16le_bom.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&utf16le_bom[..5], true).unwrap(),
            ("A".to_string(), "UTF-16LE".to_string())
        );
        // BOM (2) + "AB" (4) + high surrogate (2) = 8 bytes
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&utf16le_bom[..8], true).unwrap(),
            ("AB".to_string(), "UTF-16LE".to_string())
        );
        // Invalid unpaired low surrogate after UTF-16LE BOM must fail strictly
        let bad_utf16le = [0xFFu8, 0xFE, 0x00, 0xDC, b'A', 0x00];
        assert!(NoteFileStore::decode_prefix_bytes_strict(&bad_utf16le, true).is_err());

        // UTF-16BE with BOM (odd cap & split surrogate pair)
        let mut utf16be_bom = vec![0xFE, 0xFF];
        for u in "AB😀".encode_utf16() {
            utf16be_bom.extend_from_slice(&u.to_be_bytes());
        }
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&utf16be_bom[..5], true).unwrap(),
            ("A".to_string(), "UTF-16BE".to_string())
        );
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&utf16be_bom[..8], true).unwrap(),
            ("AB".to_string(), "UTF-16BE".to_string())
        );
        // Invalid unpaired low surrogate after UTF-16BE BOM must fail strictly
        let bad_utf16be = [0xFEu8, 0xFF, 0xDC, 0x00, 0x00, b'A'];
        assert!(NoteFileStore::decode_prefix_bytes_strict(&bad_utf16be, true).is_err());

        // Shift_JIS truncated mid-character ("日本語" -> 6 bytes, cut at 5 bytes -> "日本")
        let sjis = encode_test_bytes("日本語", "Shift_JIS");
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&sjis[..5], true).unwrap(),
            ("日本".to_string(), "Shift_JIS".to_string())
        );

        // EUC-JP truncated mid-character ("日本語" -> 6 bytes, cut at 5 bytes -> "日本")
        let euc = encode_test_bytes("日本語", "EUC-JP");
        assert_eq!(
            NoteFileStore::decode_prefix_bytes_strict(&euc[..5], true).unwrap(),
            ("日本".to_string(), "EUC-JP".to_string())
        );

        // Invalid binary inputs (1..=4 bytes) must return Err, never trim to empty
        for bad in [
            &[0xFDu8][..],
            &[0xFDu8, 0xFE][..],
            &[0xFDu8, 0xFE, 0xFF][..],
            &[0xFDu8, 0xFE, 0xFF, 0xFF][..],
        ] {
            assert!(
                NoteFileStore::decode_prefix_bytes_strict(bad, false).is_err(),
                "non-truncated invalid bytes {bad:02X?} must fail"
            );
            assert!(
                NoteFileStore::decode_prefix_bytes_strict(bad, true).is_err(),
                "truncated invalid bytes {bad:02X?} must fail"
            );
        }
    }

    #[test]
    fn read_note_preview_bounds_large_files_and_preserves_encodings() {
        let dir = tempdir().unwrap();

        // Missing file returns Err
        assert!(NoteFileStore::read_note_preview(&dir.path().join("missing.md"), 8192).is_err());

        // Empty file and max_bytes == 0
        let empty_path = dir.path().join("empty.md");
        std::fs::write(&empty_path, b"").unwrap();
        assert_eq!(
            NoteFileStore::read_note_preview(&empty_path, 8192).unwrap(),
            ""
        );
        assert_eq!(
            NoteFileStore::read_note_preview(&empty_path, 0).unwrap(),
            ""
        );

        // Multi-megabyte UTF-8 multibyte file (> 3 MiB) capped at 8,192 bytes on char boundary
        let big_utf8_path = dir.path().join("big_utf8.md");
        let big_utf8_content = "あ".repeat(1_200_000); // 3.6 MB
        std::fs::write(&big_utf8_path, big_utf8_content.as_bytes()).unwrap();
        let preview_utf8 = NoteFileStore::read_note_preview(&big_utf8_path, 8192).unwrap();
        assert!(preview_utf8.len() <= 8192);
        assert_eq!(preview_utf8.len(), (8192 / 3) * 3);
        assert!(preview_utf8.chars().all(|c| c == 'あ'));

        // Multi-megabyte UTF-8 with BOM
        let big_bom_path = dir.path().join("big_bom.md");
        let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
        bom_bytes.extend_from_slice(&vec![b'A'; 2 * 1024 * 1024]);
        std::fs::write(&big_bom_path, &bom_bytes).unwrap();
        let preview_bom = NoteFileStore::read_note_preview(&big_bom_path, 8192).unwrap();
        assert_eq!(preview_bom.len(), 8192);
        assert!(preview_bom.bytes().all(|b| b == b'A'));

        // Large Shift_JIS file
        let big_sjis_path = dir.path().join("big_sjis.txt");
        let sjis_chunk = encode_test_bytes("日本語のテスト行\n", "Shift_JIS");
        let mut sjis_bytes = Vec::with_capacity(sjis_chunk.len() * 1000);
        for _ in 0..1000 {
            sjis_bytes.extend_from_slice(&sjis_chunk);
        }
        std::fs::write(&big_sjis_path, &sjis_bytes).unwrap();
        let preview_sjis = NoteFileStore::read_note_preview(&big_sjis_path, 8192).unwrap();
        assert!(preview_sjis.len() <= 8192);
        assert!(preview_sjis.starts_with("日本語のテスト行\n"));
        assert!(!preview_sjis.contains('\u{FFFD}'));

        // Large UTF-16LE with BOM file
        let big_u16_path = dir.path().join("big_u16.txt");
        let u16_bytes = encode_test_bytes(&"Hello World\n".repeat(1000), "UTF-16LE");
        std::fs::write(&big_u16_path, &u16_bytes).unwrap();
        let preview_u16 = NoteFileStore::read_note_preview(&big_u16_path, 8192).unwrap();
        assert!(preview_u16.len() <= 8192);
        assert!(preview_u16.starts_with("Hello World\n"));
        assert!(!preview_u16.contains('\u{FFFD}'));
    }
}
