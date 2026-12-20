//! GUI-independent security policy engine and SHA-256 plugin trust registry.
//!
//! Centralizes trust and execution decisions for plugin loading/reloading,
//! external program execution, PTY creation, and RPC-exposed plugin commands,
//! while recording every evaluation into a bounded in-memory audit ring buffer.

use std::collections::BTreeSet;
#[cfg(feature = "full")]
use std::collections::{BTreeMap, VecDeque};
#[cfg(feature = "full")]
use std::io;
#[cfg(feature = "full")]
use std::path::{Path, PathBuf};
#[cfg(feature = "full")]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(feature = "full")]
use serde::{Deserialize, Serialize};
#[cfg(feature = "full")]
use sha2::{Digest, Sha256};

/// Maximum number of recent [`PolicyDecision`] entries retained in memory.
#[cfg(feature = "full")]
pub const AUDIT_LOG_CAPACITY: usize = 128;

/// Allowlisted file extensions hashed for plugin directory trust verification.
/// Matches the static asset extensions served by `/__ext/plugins/<id>/...`
/// and read by [`extract_requested_permissions`].
#[cfg(feature = "full")]
pub const ALLOWED_PLUGIN_FILE_EXTENSIONS: &[&str] = &["css", "js", "json", "svg", "png", "woff2"];

/// Maximum number of allowlisted files hashed in a single plugin directory.
#[cfg(feature = "full")]
pub const MAX_PLUGIN_DIR_FILES: usize = 512;

/// Maximum total byte size hashed across all allowlisted files in a plugin directory (16 MiB).
#[cfg(feature = "full")]
pub const MAX_PLUGIN_DIR_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum directory nesting depth traversed when hashing a plugin directory.
#[cfg(feature = "full")]
pub const MAX_PLUGIN_DIR_DEPTH: usize = 16;

#[cfg(feature = "full")]
const PLUGIN_DIR_DIGEST_DOMAIN: &[u8] = b"syki-plugin-dir-v1\0";

/// Returns `true` if `path` has a file extension in [`ALLOWED_PLUGIN_FILE_EXTENSIONS`].
#[cfg(feature = "full")]
pub fn is_allowed_plugin_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    ALLOWED_PLUGIN_FILE_EXTENSIONS
        .iter()
        .any(|allowed| ext.eq_ignore_ascii_case(allowed))
}

/// Exact capability permissions recognized by the plugin permission allowlist.
/// Shared by both the runtime policy engine and `syki-cli plugin check`.
pub const ALLOWED_EXACT_PERMISSIONS: &[&str] = &[
    "llm", "decision", "voice", "meeting", "vision", "image", "semantic", "pty",
];

/// Returns `true` if `perm` is a valid, non-wildcard capability permission.
pub fn is_allowed_permission(perm: &str) -> bool {
    let trimmed = perm.trim();
    if ALLOWED_EXACT_PERMISSIONS.contains(&trimmed) {
        return true;
    }
    if let Some(prog) = trimmed.strip_prefix("shell:") {
        return !prog.is_empty()
            && prog
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    }
    false
}

/// Filters and deduplicates a permission list against [`is_allowed_permission`].
pub fn sanitize_permissions(perms: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for raw in perms {
        let trimmed = raw.trim();
        if is_allowed_permission(trimmed) && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Extracts allowlist-validated static `permissions` from a plugin directory.
/// Prefers `manifest.json` (`"permissions": [...]`) if present, falling back to
/// statically parsing `permissions: [...]` from `plugin.js` without executing JS.
pub fn extract_requested_permissions(plugin_dir: &std::path::Path) -> Vec<String> {
    let manifest_path = plugin_dir.join("manifest.json");
    if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = val.get("permissions").and_then(|v| v.as_array()) {
                let raw_perms: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                return sanitize_permissions(&raw_perms);
            }
        }
    }
    let entry_path = plugin_dir.join("plugin.js");
    if let Ok(source) = std::fs::read_to_string(&entry_path) {
        let (stripped, _syntax_errors) = lex_and_strip_js_comments(&source);
        let raw_perms = extract_permissions_literal(&stripped);
        return sanitize_permissions(&raw_perms);
    }
    Vec::new()
}

/// Returns `true` if `b` is a valid ASCII JavaScript identifier byte.
pub fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// Returns `true` if `word` is a JavaScript keyword that can immediately precede
/// a regular expression literal (e.g. `return /foo/g`).
fn is_regex_preceding_keyword(word: &str) -> bool {
    matches!(
        word,
        "return"
            | "case"
            | "throw"
            | "in"
            | "instanceof"
            | "typeof"
            | "void"
            | "delete"
            | "new"
            | "yield"
            | "await"
            | "of"
            | "else"
            | "do"
    )
}

/// Strips JS line (`//`) and block (`/* */`) comments while preserving string,
/// template, and regular expression literals and checking for basic syntax errors
/// (unclosed literals/comments, unbalanced `{}`, `()`, `[]`).
pub fn lex_and_strip_js_comments(source: &str) -> (String, Vec<String>) {
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut errors = Vec::new();
    let mut stack: Vec<(char, bool)> = Vec::new(); // (opening_delim, is_template_expr)
    let mut i = 0;
    let mut in_template = false;
    let mut prev_allows_regex = true;
    let mut prev_was_dot = false;

    while i < bytes.len() {
        if in_template {
            let b = bytes[i];
            if b == b'\\' && i + 1 < bytes.len() {
                out.push('\\');
                let next_ch = source[i + 1..].chars().next().unwrap();
                out.push(next_ch);
                i += 1 + next_ch.len_utf8();
                continue;
            }
            if b == b'`' {
                out.push('`');
                in_template = false;
                prev_allows_regex = false;
                prev_was_dot = false;
                i += 1;
                continue;
            }
            if b == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                out.push_str("${");
                stack.push(('{', true));
                in_template = false;
                prev_allows_regex = true;
                prev_was_dot = false;
                i += 2;
                continue;
            }
            let ch = source[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }

        let b = bytes[i];
        // Whitespace preserves prev_allows_regex and prev_was_dot
        if b.is_ascii_whitespace() {
            out.push(b as char);
            i += 1;
            continue;
        }
        // Line comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Block comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            if !closed {
                // Check if last byte wasn't consumed
                if i < bytes.len() && bytes[i] == b'\n' {
                    out.push('\n');
                }
                errors.push("syntax error: unclosed block comment `/*`".to_string());
                break;
            }
            out.push(' ');
            continue;
        }
        // Regular expression literal (when `/` appears in expression-start position)
        if b == b'/' && prev_allows_regex {
            let start = i;
            let mut j = i + 1;
            let mut in_char_class = false;
            let mut closed = false;
            while j < bytes.len() {
                let c = bytes[j];
                if c == b'\\' && j + 1 < bytes.len() {
                    if bytes[j + 1] == b'\n' || bytes[j + 1] == b'\r' {
                        break;
                    }
                    let next_ch = source[j + 1..].chars().next().unwrap();
                    j += 1 + next_ch.len_utf8();
                    continue;
                }
                if c == b'\n' || c == b'\r' {
                    break;
                }
                if c == b'[' {
                    in_char_class = true;
                    j += 1;
                    continue;
                }
                if c == b']' && in_char_class {
                    in_char_class = false;
                    j += 1;
                    continue;
                }
                if c == b'/' && !in_char_class {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    closed = true;
                    break;
                }
                let ch = source[j..].chars().next().unwrap();
                j += ch.len_utf8();
            }
            if closed {
                out.push_str(&source[start..j]);
                i = j;
                prev_allows_regex = false;
                prev_was_dot = false;
                continue;
            }
            errors.push("syntax error: unclosed regular expression literal `/`".to_string());
            out.push_str(&source[start..j]);
            i = j;
            prev_allows_regex = false;
            prev_was_dot = false;
            continue;
        }
        // Single or double quoted string
        if b == b'\'' || b == b'"' {
            let quote = b;
            out.push(quote as char);
            i += 1;
            let mut closed = false;
            while i < bytes.len() {
                let c = bytes[i];
                if c == b'\\' && i + 1 < bytes.len() {
                    out.push('\\');
                    let next_ch = source[i + 1..].chars().next().unwrap();
                    out.push(next_ch);
                    i += 1 + next_ch.len_utf8();
                    continue;
                }
                if c == quote {
                    out.push(quote as char);
                    i += 1;
                    closed = true;
                    break;
                }
                if c == b'\n' {
                    break;
                }
                let ch = source[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
            if !closed {
                errors.push(format!(
                    "syntax error: unclosed string literal `{}`",
                    quote as char
                ));
            }
            prev_allows_regex = false;
            prev_was_dot = false;
            continue;
        }
        // Template literal start
        if b == b'`' {
            out.push('`');
            in_template = true;
            prev_was_dot = false;
            i += 1;
            continue;
        }
        // Identifiers, keywords, and numeric literals
        if is_ident_byte(b) {
            let word_start = i;
            while i < bytes.len() && is_ident_byte(bytes[i]) {
                i += 1;
            }
            let word = &source[word_start..i];
            out.push_str(word);
            prev_allows_regex = !prev_was_dot && is_regex_preceding_keyword(word);
            prev_was_dot = false;
            continue;
        }
        // Increment / decrement operators preserve prev_allows_regex (e.g. `i++ / 2` is division)
        if (b == b'+' || b == b'-') && i + 1 < bytes.len() && bytes[i + 1] == b {
            out.push(b as char);
            out.push(b as char);
            prev_was_dot = false;
            i += 2;
            continue;
        }
        // Delimiters and operators
        match b {
            b'{' | b'(' | b'[' => {
                stack.push((b as char, false));
                out.push(b as char);
                prev_allows_regex = true;
                prev_was_dot = false;
                i += 1;
            }
            b'}' | b')' | b']' => {
                let expected = match b {
                    b'}' => '{',
                    b')' => '(',
                    b']' => '[',
                    _ => unreachable!(),
                };
                match stack.pop() {
                    Some((open, is_tmpl)) if open == expected => {
                        if is_tmpl {
                            in_template = true;
                        }
                    }
                    _ => {
                        errors.push(format!("syntax error: unexpected `{}`", b as char));
                    }
                }
                out.push(b as char);
                prev_allows_regex = b == b'}';
                prev_was_dot = false;
                i += 1;
            }
            b'.' => {
                out.push('.');
                prev_allows_regex = false;
                prev_was_dot = true;
                i += 1;
            }
            b',' | b';' | b':' | b'?' | b'=' | b'!' | b'&' | b'|' | b'^' | b'~' | b'+' | b'-'
            | b'*' | b'/' | b'%' | b'<' | b'>' => {
                out.push(b as char);
                prev_allows_regex = true;
                prev_was_dot = false;
                i += 1;
            }
            _ => {
                let ch = source[i..].chars().next().unwrap();
                out.push(ch);
                prev_allows_regex = false;
                prev_was_dot = false;
                i += ch.len_utf8();
            }
        }
    }

    if in_template {
        errors.push("syntax error: unclosed template literal `` ` ``".to_string());
    }
    if let Some((open, _)) = stack.last() {
        errors.push(format!("syntax error: unclosed delimiter `{open}`"));
    }

    (out, errors)
}

/// Finds every identifier-bounded occurrence of `ident` in `source` and returns
/// the byte index immediately after any trailing ASCII whitespace following the match.
pub fn find_js_identifier_positions(source: &str, ident: &str) -> Vec<usize> {
    if ident.is_empty() {
        return Vec::new();
    }
    let bytes = source.as_bytes();
    let needle_len = ident.len();
    let mut positions = Vec::new();
    let mut start = 0;

    while let Some(rel) = source[start..].find(ident) {
        let idx = start + rel;
        let prev_ok = idx == 0 || !is_ident_byte(bytes[idx - 1]);
        let mut cursor = idx + needle_len;
        let next_ok = cursor >= bytes.len() || !is_ident_byte(bytes[cursor]);

        if prev_ok && next_ok {
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            positions.push(cursor);
        }
        start = idx + needle_len;
    }

    positions
}

/// Extracts string literal entries from static `permissions: [...]` declarations
/// in comment-stripped JavaScript source.
pub fn extract_permissions_literal(source: &str) -> Vec<String> {
    let bytes = source.as_bytes();
    let mut results = Vec::new();

    for mut cursor in find_js_identifier_positions(source, "permissions") {
        if cursor < bytes.len() && bytes[cursor] == b':' {
            cursor += 1;
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            if cursor < bytes.len() && bytes[cursor] == b'[' {
                cursor += 1;
                while cursor < bytes.len() && bytes[cursor] != b']' {
                    let b = bytes[cursor];
                    if b == b'\'' || b == b'"' {
                        let quote = b;
                        cursor += 1;
                        let str_start = cursor;
                        while cursor < bytes.len() && bytes[cursor] != quote {
                            if bytes[cursor] == b'\\' && cursor + 1 < bytes.len() {
                                cursor += 2;
                            } else {
                                cursor += 1;
                            }
                        }
                        if cursor < bytes.len() {
                            if let Ok(s) = std::str::from_utf8(&bytes[str_start..cursor]) {
                                results.push(s.to_string());
                            }
                            cursor += 1;
                        }
                    } else {
                        cursor += 1;
                    }
                }
            }
        }
    }

    results
}

/// Shell / script-host interpreters denied by default unless explicitly approved.
#[cfg(feature = "full")]
const DANGEROUS_SHELL_INTERPRETERS: &[&str] = &[
    "cmd",
    "cmd.exe",
    concat!("power", "shell"),
    concat!("power", "shell.exe"),
    "pwsh",
    "pwsh.exe",
    "wscript",
    "wscript.exe",
    "cscript",
    "cscript.exe",
    "mshta",
    "mshta.exe",
    "sh",
    "sh.exe",
    "bash",
    "bash.exe",
    "zsh",
    "zsh.exe",
    "dash",
    "dash.exe",
    "fish",
    "fish.exe",
    "wsl",
    "wsl.exe",
    "conhost",
    "conhost.exe",
    "wt",
    "wt.exe",
];

#[cfg(feature = "full")]
fn is_high_risk_permission(perm: &str) -> bool {
    let trimmed = perm.trim();
    trimmed == "pty" || trimmed.starts_with("shell:")
}

#[cfg(feature = "full")]
fn has_dangerous_exec_arg(args: &[String]) -> bool {
    args.iter().any(|arg| is_dangerous_exec_flag(arg))
}

#[cfg(feature = "full")]
fn is_dangerous_exec_flag(arg: &str) -> bool {
    let lower = arg.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }

    // cmd.exe /c, /k and attached /c<cmd>, /k<cmd>
    if lower.starts_with("/c") || lower.starts_with("/k") {
        return true;
    }

    // Single-dash inline eval flags: -c, -c<code>, -e, -e<code>.
    // Excludes `--` long flags such as `--color=always` or `--config=path`.
    if !lower.starts_with("--") && (lower.starts_with("-c") || lower.starts_with("-e")) {
        return true;
    }

    // Prefixed script-host and eval flags with `-`, `--`, or `/`,
    // matching exact flag or `=` / `:` attached value forms.
    let flag_body = lower
        .strip_prefix("--")
        .or_else(|| lower.strip_prefix('-'))
        .or_else(|| lower.strip_prefix('/'));

    if let Some(body) = flag_body {
        const DANGEROUS_FLAGS: &[&str] = &[
            "command",
            "enc",
            "encodedcommand",
            "ec",
            "en",
            "file",
            "eval",
        ];
        return DANGEROUS_FLAGS.iter().any(|flag| {
            body == *flag
                || body
                    .strip_prefix(flag)
                    .is_some_and(|rest| rest.starts_with('=') || rest.starts_with(':'))
        });
    }

    false
}

#[cfg(feature = "full")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PolicyVerdict {
    Allow,
    Deny,
    Ask,
}

#[cfg(feature = "full")]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDecision {
    pub verdict: PolicyVerdict,
    pub rule_id: String,
    pub reason: String,
    pub subject: String,
    pub timestamp_ms: u64,
}

#[cfg(feature = "full")]
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrustRegistry {
    /// plugin_id -> trusted SHA-256 hex digest
    pub plugins: BTreeMap<String, String>,
    /// plugin_id -> host-approved permission grants (defaults to empty for migrated entries)
    #[serde(default)]
    pub plugin_permissions: BTreeMap<String, Vec<String>>,
    /// plugin_id -> dev mode opt-in (allows reload without re-prompt ONLY after initial trust)
    pub dev_mode_plugins: BTreeSet<String>,
    /// approved program names (basename lowercase, e.g. "git", "python", "pandoc")
    pub allowed_programs: BTreeSet<String>,
    /// approved pty open flag
    pub allow_pty: bool,
}

#[cfg(feature = "full")]
impl TrustRegistry {
    /// Returns the sanitized granted permissions stored for `plugin_id` (or `[]` if absent).
    pub fn granted_permissions(&self, plugin_id: &str) -> Vec<String> {
        let id = plugin_id.trim();
        if id.is_empty() || !self.plugins.contains_key(id) {
            return Vec::new();
        }
        self.plugin_permissions
            .get(id)
            .map(|list| sanitize_permissions(list))
            .unwrap_or_default()
    }

    /// Returns granted permissions for `plugin_id` if `sha256_hex` matches the trusted digest.
    /// For already-trusted plugins with dev mode enabled, a hash mismatch returns only
    /// non-high-risk permissions (excluding `pty` and `shell:*`).
    pub fn granted_permissions_for_hash(&self, plugin_id: &str, sha256_hex: &str) -> Vec<String> {
        let id = plugin_id.trim();
        let actual_hash = sha256_hex.trim();
        if id.is_empty() || actual_hash.is_empty() {
            return Vec::new();
        }
        let Some(trusted_hash) = self.plugins.get(id) else {
            return Vec::new();
        };
        if trusted_hash.eq_ignore_ascii_case(actual_hash) {
            self.plugin_permissions
                .get(id)
                .map(|list| sanitize_permissions(list))
                .unwrap_or_default()
        } else if self.dev_mode_plugins.contains(id) {
            self.plugin_permissions
                .get(id)
                .map(|list| {
                    sanitize_permissions(list)
                        .into_iter()
                        .filter(|p| !is_high_risk_permission(p))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        }
    }
}

#[cfg(feature = "full")]
pub struct PolicyDecisionEngine {
    registry: TrustRegistry,
    audit_log: VecDeque<PolicyDecision>,
}

#[cfg(feature = "full")]
impl PolicyDecisionEngine {
    pub fn new(registry: TrustRegistry) -> Self {
        Self {
            registry,
            audit_log: VecDeque::with_capacity(AUDIT_LOG_CAPACITY),
        }
    }

    pub fn sha256_hex(bytes: &[u8]) -> String {
        format_sha256_digest(&Sha256::digest(bytes))
    }

    /// Computes a deterministic SHA-256 hex digest over every allowlisted file in `plugin_dir`.
    ///
    /// Recursively walks `plugin_dir`, rejects symlinks that escape `plugin_dir` or form cycles,
    /// enforces file-count, byte-size, and depth caps, normalizes relative paths to POSIX `/`
    /// separators, sorts paths lexicographically, and hashes each relative path, byte length, and
    /// file content under a versioned domain separator.
    pub fn sha256_plugin_dir(plugin_dir: &Path) -> io::Result<String> {
        Self::sha256_plugin_dir_with_limits(
            plugin_dir,
            MAX_PLUGIN_DIR_FILES,
            MAX_PLUGIN_DIR_BYTES,
            MAX_PLUGIN_DIR_DEPTH,
        )
    }

    fn sha256_plugin_dir_with_limits(
        plugin_dir: &Path,
        max_files: usize,
        max_bytes: u64,
        max_depth: usize,
    ) -> io::Result<String> {
        let root_canonical = std::fs::canonicalize(plugin_dir)?;
        if !root_canonical.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "plugin path is not a directory",
            ));
        }

        let mut visited_dirs = BTreeSet::new();
        visited_dirs.insert(root_canonical.clone());

        let mut files: Vec<(String, PathBuf)> = Vec::new();
        collect_plugin_dir_files(
            plugin_dir,
            &root_canonical,
            "",
            0,
            max_files,
            max_depth,
            &mut visited_dirs,
            &mut files,
        )?;

        files.sort_by(|a, b| a.0.cmp(&b.0));

        let mut hasher = Sha256::new();
        hasher.update(PLUGIN_DIR_DIGEST_DOMAIN);
        let mut total_bytes: u64 = 0;

        for (rel_posix, full_path) in files {
            let meta_len = std::fs::metadata(&full_path)?.len();
            if total_bytes.saturating_add(meta_len) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("plugin directory exceeds maximum total size of {max_bytes} bytes"),
                ));
            }
            let bytes = std::fs::read(&full_path)?;
            let next_total = total_bytes.checked_add(bytes.len() as u64).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "plugin directory size overflow")
            })?;
            if next_total > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("plugin directory exceeds maximum total size of {max_bytes} bytes"),
                ));
            }
            total_bytes = next_total;

            let path_bytes = rel_posix.as_bytes();
            hasher.update((path_bytes.len() as u64).to_le_bytes());
            hasher.update(path_bytes);
            hasher.update(b"\0");
            hasher.update((bytes.len() as u64).to_le_bytes());
            hasher.update(&bytes);
            hasher.update(b"\0");
        }

        Ok(format_sha256_digest(&hasher.finalize()))
    }

    pub fn evaluate_plugin_load_digest(
        &mut self,
        plugin_id: &str,
        actual_hash: &str,
    ) -> PolicyDecision {
        let id = plugin_id.trim();
        if id.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "plugin.load.invalid_id",
                "plugin_id must not be empty",
                plugin_id,
            );
        }

        let actual_hash = actual_hash.trim();
        if actual_hash.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "plugin.load.invalid_hash",
                "plugin SHA-256 digest must not be empty",
                id,
            );
        }

        match self.registry.plugins.get(id) {
            None => self.record(
                PolicyVerdict::Ask,
                "plugin.load.untrusted",
                format!("untrusted plugin requires initial approval (sha256={actual_hash})"),
                id,
            ),
            Some(trusted_hash) if trusted_hash.eq_ignore_ascii_case(actual_hash) => self.record(
                PolicyVerdict::Allow,
                "plugin.load.trusted",
                "plugin SHA-256 matches trusted registry entry",
                id,
            ),
            Some(_) if self.registry.dev_mode_plugins.contains(id) => {
                self.strip_high_risk_permissions(id);
                self.record(
                    PolicyVerdict::Allow,
                    "plugin.load.dev_mode_hash_changed",
                    format!(
                        "initially trusted plugin changed hash under dev mode (sha256={actual_hash}); high-risk permissions revoked"
                    ),
                    id,
                )
            }
            Some(trusted_hash) => {
                let old_hash = trusted_hash.clone();
                // Invalidate previously granted permissions when the plugin SHA-256 changes.
                self.registry.plugin_permissions.remove(id);
                self.record(
                    PolicyVerdict::Ask,
                    "plugin.load.hash_mismatch",
                    format!(
                        "plugin SHA-256 changed from {old_hash} to {actual_hash}; re-approval required"
                    ),
                    id,
                )
            }
        }
    }

    pub fn evaluate_plugin_reload_digest(
        &mut self,
        plugin_id: &str,
        actual_hash: &str,
    ) -> PolicyDecision {
        let id = plugin_id.trim();
        if id.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "plugin.reload.invalid_id",
                "plugin_id must not be empty",
                plugin_id,
            );
        }

        let actual_hash = actual_hash.trim();
        if actual_hash.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "plugin.reload.invalid_hash",
                "plugin SHA-256 digest must not be empty",
                id,
            );
        }

        match self.registry.plugins.get(id) {
            None => self.record(
                PolicyVerdict::Deny,
                "plugin.reload.untrusted_denied",
                "untrusted plugins cannot be auto-enabled via plugin.reload",
                id,
            ),
            Some(trusted_hash) if trusted_hash.eq_ignore_ascii_case(actual_hash) => self.record(
                PolicyVerdict::Allow,
                "plugin.reload.trusted",
                "reloaded plugin SHA-256 matches trusted registry entry",
                id,
            ),
            Some(_) if self.registry.dev_mode_plugins.contains(id) => {
                self.strip_high_risk_permissions(id);
                self.record(
                    PolicyVerdict::Allow,
                    "plugin.reload.dev_mode_allowed",
                    format!(
                        "reloaded plugin hash changed under dev mode for initially trusted plugin (sha256={actual_hash}); high-risk permissions revoked"
                    ),
                    id,
                )
            }
            Some(trusted_hash) => {
                let old_hash = trusted_hash.clone();
                // Invalidate previously granted permissions when the reloaded plugin SHA-256 changes.
                self.registry.plugin_permissions.remove(id);
                self.record(
                    PolicyVerdict::Ask,
                    "plugin.reload.hash_changed",
                    format!(
                        "reloaded plugin SHA-256 changed from {old_hash} to {actual_hash}; re-approval required"
                    ),
                    id,
                )
            }
        }
    }

    pub fn evaluate_program_exec(&mut self, program: &str, args: &[String]) -> PolicyDecision {
        let trimmed = program.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return self.record(
                PolicyVerdict::Deny,
                "exec.invalid_program",
                "program path is empty or contains NUL byte",
                program,
            );
        }
        if args.iter().any(|arg| arg.contains('\0')) {
            return self.record(
                PolicyVerdict::Deny,
                "exec.invalid_args",
                "program arguments must not contain NUL byte",
                trimmed,
            );
        }
        if has_disallowed_windows_colon(trimmed) {
            return self.record(
                PolicyVerdict::Deny,
                "exec.invalid_program",
                "program path must not use Windows drive-relative or alternate data stream syntax",
                trimmed,
            );
        }

        let has_path_sep = trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':');
        let normalized_full = normalize_program_entry(trimmed);
        let basename_lower = extract_basename(trimmed).to_ascii_lowercase();

        if basename_lower.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "exec.invalid_program",
                "program path has no executable basename",
                trimmed,
            );
        }

        let is_dangerous_shell = DANGEROUS_SHELL_INTERPRETERS.contains(&basename_lower.as_str());

        if has_path_sep {
            if self.registry.allowed_programs.contains(&normalized_full) {
                return self.record(
                    PolicyVerdict::Allow,
                    "exec.allowed_path",
                    format!("explicitly approved executable path ({} args)", args.len()),
                    trimmed,
                );
            }
            if is_dangerous_shell {
                return self.record(
                    PolicyVerdict::Deny,
                    "exec.denied_shell",
                    format!("dangerous shell interpreter '{basename_lower}' is denied by default"),
                    trimmed,
                );
            }
            if has_dangerous_exec_arg(args) {
                return self.record(
                    PolicyVerdict::Deny,
                    "exec.denied_dangerous_args",
                    format!(
                        "unapproved executable '{basename_lower}' invoked with dangerous shell/eval argument"
                    ),
                    trimmed,
                );
            }
            return self.record(
                PolicyVerdict::Ask,
                "exec.unapproved_path",
                format!(
                    "path-qualified executable is not in allowlist ({} args)",
                    args.len()
                ),
                trimmed,
            );
        }

        if is_dangerous_shell {
            if self.registry.allowed_programs.contains(&basename_lower) {
                return self.record(
                    PolicyVerdict::Allow,
                    "exec.allowed_shell",
                    format!(
                        "explicitly approved shell interpreter '{basename_lower}' ({} args)",
                        args.len()
                    ),
                    trimmed,
                );
            }
            return self.record(
                PolicyVerdict::Deny,
                "exec.denied_shell",
                format!("dangerous shell interpreter '{basename_lower}' is denied by default"),
                trimmed,
            );
        }

        if self.is_bare_program_allowed(&basename_lower) {
            return self.record(
                PolicyVerdict::Allow,
                "exec.allowed",
                format!("program is in allowlist ({} args)", args.len()),
                trimmed,
            );
        }

        if has_dangerous_exec_arg(args) {
            return self.record(
                PolicyVerdict::Deny,
                "exec.denied_dangerous_args",
                format!(
                    "unapproved program '{basename_lower}' invoked with dangerous shell/eval argument"
                ),
                trimmed,
            );
        }

        self.record(
            PolicyVerdict::Ask,
            "exec.unapproved_program",
            format!(
                "program '{basename_lower}' is not in allowlist ({} args)",
                args.len()
            ),
            trimmed,
        )
    }

    pub fn evaluate_pty_open(&mut self) -> PolicyDecision {
        if self.registry.allow_pty {
            self.record(
                PolicyVerdict::Allow,
                "pty.open.allowed",
                "PTY creation is approved in trust registry",
                "pty",
            )
        } else {
            self.record(
                PolicyVerdict::Ask,
                "pty.open.requires_approval",
                "PTY creation requires explicit user approval",
                "pty",
            )
        }
    }

    pub fn evaluate_rpc_plugin_run(
        &mut self,
        plugin_id: &str,
        command_id: &str,
        expose_rpc: bool,
    ) -> PolicyDecision {
        let id = plugin_id.trim();
        let cmd = command_id.trim();
        let subject = format!("{id}:{cmd}");

        if !expose_rpc {
            return self.record(
                PolicyVerdict::Deny,
                "rpc.plugin_run.not_exposed",
                "plugin command does not opt in to expose_rpc",
                subject,
            );
        }

        if id.is_empty() || cmd.is_empty() {
            return self.record(
                PolicyVerdict::Deny,
                "rpc.plugin_run.invalid_target",
                "plugin_id and command_id must not be empty",
                subject,
            );
        }

        if !self.registry.plugins.contains_key(id) {
            return self.record(
                PolicyVerdict::Deny,
                "rpc.plugin_run.untrusted_plugin",
                "untrusted plugin cannot be invoked via RPC",
                subject,
            );
        }

        self.record(
            PolicyVerdict::Allow,
            "rpc.plugin_run.allowed",
            "trusted plugin command explicitly opted in to expose_rpc",
            subject,
        )
    }

    fn strip_high_risk_permissions(&mut self, plugin_id: &str) {
        if let Some(perms) = self.registry.plugin_permissions.get_mut(plugin_id) {
            perms.retain(|p| !is_high_risk_permission(p));
        }
    }

    pub fn approve_plugin_with_permissions(
        &mut self,
        plugin_id: &str,
        sha256_hex: &str,
        permissions: &[String],
    ) {
        let id = plugin_id.trim();
        let hash = sha256_hex.trim().to_ascii_lowercase();
        if id.is_empty() || hash.is_empty() {
            return;
        }
        self.registry.plugins.insert(id.to_string(), hash);
        self.registry
            .plugin_permissions
            .insert(id.to_string(), sanitize_permissions(permissions));
    }

    /// Revokes trust for a previously approved plugin, removing its trusted hash,
    /// granted permissions, and dev mode flag.
    /// Returns `true` if any trust entry was present and removed.
    pub fn revoke_plugin(&mut self, plugin_id: &str) -> bool {
        let id = plugin_id.trim();
        if id.is_empty() {
            return false;
        }
        let removed_hash = self.registry.plugins.remove(id).is_some();
        let removed_perms = self.registry.plugin_permissions.remove(id).is_some();
        let removed_dev = self.registry.dev_mode_plugins.remove(id);
        let changed = removed_hash || removed_perms || removed_dev;
        if changed {
            self.record(
                PolicyVerdict::Deny,
                "plugin.trust.revoked",
                "plugin trust revoked by user",
                id,
            );
        }
        changed
    }

    pub fn granted_permissions(&self, plugin_id: &str) -> Vec<String> {
        self.registry.granted_permissions(plugin_id)
    }

    pub fn granted_permissions_for_hash(&self, plugin_id: &str, sha256_hex: &str) -> Vec<String> {
        self.registry
            .granted_permissions_for_hash(plugin_id, sha256_hex)
    }

    pub fn approve_pty(&mut self) {
        self.registry.allow_pty = true;
    }

    /// Enables or disables dev mode for a plugin.
    /// Returns `false` if the plugin has not been initially trusted.
    pub fn set_dev_mode(&mut self, plugin_id: &str, enabled: bool) -> bool {
        let id = plugin_id.trim();
        if !self.registry.plugins.contains_key(id) {
            self.registry.dev_mode_plugins.remove(id);
            return false;
        }
        if enabled {
            self.registry.dev_mode_plugins.insert(id.to_string());
        } else {
            self.registry.dev_mode_plugins.remove(id);
        }
        true
    }

    pub fn approve_program(&mut self, program: &str) {
        let trimmed = program.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || has_disallowed_windows_colon(trimmed) {
            return;
        }
        if extract_basename(trimmed).is_empty() {
            return;
        }
        let normalized = normalize_program_entry(trimmed);
        if normalized.is_empty() {
            return;
        }
        self.registry.allowed_programs.insert(normalized);
    }

    pub fn audit_log(&self) -> Vec<PolicyDecision> {
        self.audit_log.iter().cloned().collect()
    }

    pub fn record_trust_persist_error(
        &mut self,
        subject: impl Into<String>,
        err: &str,
    ) -> PolicyDecision {
        self.record(
            PolicyVerdict::Deny,
            "trust.persist.failed",
            format!("failed to persist trust registry: {err}"),
            subject,
        )
    }

    pub fn registry(&self) -> &TrustRegistry {
        &self.registry
    }

    fn is_bare_program_allowed(&self, basename_lower: &str) -> bool {
        let normalized = normalize_program_entry(basename_lower);
        if normalized.is_empty() {
            return false;
        }
        if self.registry.allowed_programs.contains(&normalized) {
            return true;
        }
        if let Some(stem) = normalized.strip_suffix(".exe") {
            if !stem.is_empty() && self.registry.allowed_programs.contains(stem) {
                return true;
            }
        }
        false
    }

    fn record(
        &mut self,
        verdict: PolicyVerdict,
        rule_id: &str,
        reason: impl Into<String>,
        subject: impl Into<String>,
    ) -> PolicyDecision {
        let decision = PolicyDecision {
            verdict,
            rule_id: rule_id.to_string(),
            reason: reason.into(),
            subject: subject.into(),
            timestamp_ms: now_epoch_ms(),
        };
        if self.audit_log.len() >= AUDIT_LOG_CAPACITY {
            self.audit_log.pop_front();
        }
        self.audit_log.push_back(decision.clone());
        decision
    }
}

#[cfg(feature = "full")]
fn format_sha256_digest(digest: &[u8]) -> String {
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[cfg(feature = "full")]
#[allow(clippy::too_many_arguments)]
fn collect_plugin_dir_files(
    dir: &Path,
    root_canonical: &Path,
    rel_prefix: &str,
    depth: usize,
    max_files: usize,
    max_depth: usize,
    visited_dirs: &mut BTreeSet<PathBuf>,
    out: &mut Vec<(String, PathBuf)>,
) -> io::Result<()> {
    if depth > max_depth {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("plugin directory exceeds maximum depth of {max_depth}"),
        ));
    }

    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let file_name = entry.file_name();
        let name = file_name.to_str().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "non-UTF-8 entry name in plugin directory",
            )
        })?;
        let normalized_name = name.replace('\\', "/");
        if normalized_name.contains('/') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid path separator in plugin directory entry name",
            ));
        }
        let rel_posix = if rel_prefix.is_empty() {
            normalized_name
        } else {
            format!("{rel_prefix}/{normalized_name}")
        };

        let meta = std::fs::symlink_metadata(&path)?;
        let ft = meta.file_type();
        let canonical = std::fs::canonicalize(&path).map_err(|e| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("unresolvable entry in plugin directory ({rel_posix}): {e}"),
            )
        })?;
        if !canonical.starts_with(root_canonical) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("entry escapes plugin directory: {rel_posix}"),
            ));
        }

        if canonical.is_dir() {
            if !visited_dirs.insert(canonical) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("directory or symlink cycle in plugin directory: {rel_posix}"),
                ));
            }
            collect_plugin_dir_files(
                &path,
                root_canonical,
                &rel_posix,
                depth + 1,
                max_files,
                max_depth,
                visited_dirs,
                out,
            )?;
        } else if (ft.is_file() || ft.is_symlink())
            && canonical.is_file()
            && is_allowed_plugin_file(&path)
        {
            if out.len() >= max_files {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("plugin directory exceeds maximum file count of {max_files}"),
                ));
            }
            out.push((rel_posix, path));
        }
    }

    Ok(())
}

#[cfg(feature = "full")]
fn has_disallowed_windows_colon(program: &str) -> bool {
    let bytes = program.as_bytes();
    let has_valid_drive_prefix = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');

    if has_valid_drive_prefix {
        // Valid `X:\...` or `X:/...` prefix: reject any additional `:` (e.g. NTFS ADS).
        program[2..].contains(':')
    } else {
        // Without a valid drive-rooted prefix, any `:` is either drive-relative
        // (`C:cmd.exe`, `C:`) or an NTFS ADS / malformed colon path (`cmd.exe:$DATA`).
        program.contains(':')
    }
}

#[cfg(feature = "full")]
fn trim_win32_trailing_dots_and_spaces(value: &str) -> &str {
    value.trim().trim_end_matches(['.', ' '])
}

#[cfg(feature = "full")]
fn normalize_program_entry(program: &str) -> String {
    trim_win32_trailing_dots_and_spaces(program).to_ascii_lowercase()
}

#[cfg(feature = "full")]
fn extract_basename(program: &str) -> &str {
    let mut raw = program.trim().rsplit(['/', '\\']).next().unwrap_or(program);
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        raw = &raw[2..];
    }
    if let Some((before_ads, _)) = raw.split_once(':') {
        raw = before_ads;
    }
    trim_win32_trailing_dots_and_spaces(raw)
}

#[cfg(feature = "full")]
fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(all(test, feature = "full"))]
mod tests {
    use super::*;

    #[test]
    fn sha256_hex_matches_known_vectors() {
        assert_eq!(
            PolicyDecisionEngine::sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            PolicyDecisionEngine::sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn untrusted_plugin_asks_on_load_and_denies_on_reload() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let code = b"console.log('hello');";
        let code_hash = PolicyDecisionEngine::sha256_hex(code);

        let load = engine.evaluate_plugin_load_digest("demo.plugin", &code_hash);
        assert_eq!(load.verdict, PolicyVerdict::Ask);

        let reload = engine.evaluate_plugin_reload_digest("demo.plugin", &code_hash);
        assert_eq!(reload.verdict, PolicyVerdict::Deny);

        // Dev mode cannot be enabled before initial trust.
        assert!(!engine.set_dev_mode("demo.plugin", true));
        assert!(engine.registry().dev_mode_plugins.is_empty());
    }

    #[test]
    fn trusted_plugin_hash_change_respects_dev_mode() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let v1 = b"export const v = 1;";
        let v2 = b"export const v = 2;";
        let v1_hash = PolicyDecisionEngine::sha256_hex(v1);
        let v2_hash = PolicyDecisionEngine::sha256_hex(v2);

        engine.approve_plugin_with_permissions("demo.plugin", &v1_hash, &[]);

        assert_eq!(
            engine
                .evaluate_plugin_load_digest("demo.plugin", &v1_hash)
                .verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine
                .evaluate_plugin_reload_digest("demo.plugin", &v1_hash)
                .verdict,
            PolicyVerdict::Allow
        );

        // Hash changed without dev mode -> Ask on both load and reload.
        assert_eq!(
            engine
                .evaluate_plugin_load_digest("demo.plugin", &v2_hash)
                .verdict,
            PolicyVerdict::Ask
        );
        assert_eq!(
            engine
                .evaluate_plugin_reload_digest("demo.plugin", &v2_hash)
                .verdict,
            PolicyVerdict::Ask
        );

        // Enable dev mode after initial trust -> Allow on hash change.
        assert!(engine.set_dev_mode("demo.plugin", true));
        assert_eq!(
            engine
                .evaluate_plugin_load_digest("demo.plugin", &v2_hash)
                .verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine
                .evaluate_plugin_reload_digest("demo.plugin", &v2_hash)
                .verdict,
            PolicyVerdict::Allow
        );

        // Disabling dev mode reverts hash-change reload to Ask.
        assert!(engine.set_dev_mode("demo.plugin", false));
        assert_eq!(
            engine
                .evaluate_plugin_reload_digest("demo.plugin", &v2_hash)
                .verdict,
            PolicyVerdict::Ask
        );
    }

    #[test]
    fn program_exec_blocks_dangerous_shells_and_unapproved_paths() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let no_args: Vec<String> = vec![];

        for shell in [
            "cmd",
            "cmd.exe",
            concat!("power", "shell"),
            concat!("power", "shell.exe"),
            concat!("POWER", "SHELL.EXE"),
            "pwsh",
            "pwsh.exe",
            "wscript",
            "cscript",
            "mshta",
            concat!(
                r"C:\Windows\System32\Windows",
                "Power",
                "Shell",
                r"\v1.0\",
                "power",
                "shell.exe"
            ),
        ] {
            let d = engine.evaluate_program_exec(shell, &no_args);
            assert_eq!(
                d.verdict,
                PolicyVerdict::Deny,
                "expected Deny for shell {shell}"
            );
        }

        // Empty / invalid program -> Deny.
        assert_eq!(
            engine.evaluate_program_exec("", &no_args).verdict,
            PolicyVerdict::Deny
        );
        assert_eq!(
            engine.evaluate_program_exec("   ", &no_args).verdict,
            PolicyVerdict::Deny
        );

        // Unknown bare program -> Ask until approved.
        assert_eq!(
            engine
                .evaluate_program_exec("git", &["status".into()])
                .verdict,
            PolicyVerdict::Ask
        );
        engine.approve_program("git");
        assert_eq!(
            engine
                .evaluate_program_exec("git", &["status".into()])
                .verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine.evaluate_program_exec("git.exe", &[]).verdict,
            PolicyVerdict::Allow
        );

        // Path-qualified executable is NOT auto-allowed by basename entry.
        assert_eq!(
            engine.evaluate_program_exec(r"C:\tmp\git.exe", &[]).verdict,
            PolicyVerdict::Ask
        );

        // Explicit approval of a path or shell allows it.
        engine.approve_program(r"C:\tmp\git.exe");
        assert_eq!(
            engine.evaluate_program_exec(r"C:\tmp\git.exe", &[]).verdict,
            PolicyVerdict::Allow
        );
        engine.approve_program("pwsh");
        assert_eq!(
            engine.evaluate_program_exec("pwsh", &[]).verdict,
            PolicyVerdict::Allow
        );
    }

    #[test]
    fn pty_open_respects_registry_flag() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        assert_eq!(engine.evaluate_pty_open().verdict, PolicyVerdict::Ask);

        let allowed_reg = TrustRegistry {
            allow_pty: true,
            ..Default::default()
        };
        let mut engine_allowed = PolicyDecisionEngine::new(allowed_reg);
        assert_eq!(
            engine_allowed.evaluate_pty_open().verdict,
            PolicyVerdict::Allow
        );
    }

    #[test]
    fn approve_pty_sets_allow_pty_and_allows_evaluate() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        assert_eq!(engine.evaluate_pty_open().verdict, PolicyVerdict::Ask);
        engine.approve_pty();
        assert!(engine.registry().allow_pty);
        assert_eq!(engine.evaluate_pty_open().verdict, PolicyVerdict::Allow);
    }

    #[test]
    fn rpc_plugin_run_denies_when_not_exposed_or_untrusted() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());

        // Not exposed -> Deny
        assert_eq!(
            engine.evaluate_rpc_plugin_run("p1", "cmd", false).verdict,
            PolicyVerdict::Deny
        );
        // Exposed but untrusted -> Deny
        assert_eq!(
            engine.evaluate_rpc_plugin_run("p1", "cmd", true).verdict,
            PolicyVerdict::Deny
        );

        // Trusted but not exposed -> still Deny
        let hash = PolicyDecisionEngine::sha256_hex(b"ok");
        engine.approve_plugin_with_permissions("p1", &hash, &[]);
        assert_eq!(
            engine.evaluate_rpc_plugin_run("p1", "cmd", false).verdict,
            PolicyVerdict::Deny
        );

        // Trusted AND exposed -> Allow
        assert_eq!(
            engine.evaluate_rpc_plugin_run("p1", "cmd", true).verdict,
            PolicyVerdict::Allow
        );
    }

    #[test]
    fn audit_log_caps_at_128_entries_as_ring_buffer() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        for i in 0..150 {
            let subject = format!("prog-{i}");
            let _ = engine.evaluate_program_exec(&subject, &[]);
        }

        let log = engine.audit_log();
        assert_eq!(log.len(), AUDIT_LOG_CAPACITY);
        assert_eq!(log.first().unwrap().subject, "prog-22");
        assert_eq!(log.last().unwrap().subject, "prog-149");
    }

    #[test]
    fn serde_json_format_matches_contract() {
        let decision = PolicyDecision {
            verdict: PolicyVerdict::Ask,
            rule_id: "exec.unapproved_program".to_string(),
            reason: "not approved".to_string(),
            subject: "pandoc".to_string(),
            timestamp_ms: 1_700_000_000_000,
        };
        let json = serde_json::to_string(&decision).unwrap();
        assert!(json.contains(r#""verdict":"ask""#));
        assert!(json.contains(r#""ruleId":"exec.unapproved_program""#));
        assert!(json.contains(r#""timestampMs":1700000000000"#));
    }

    #[test]
    fn legacy_trust_registry_migrates_with_empty_permissions() {
        let legacy_json = r#"{
            "plugins": { "legacy-plugin": "aaaaaaaaaaaaaaaa" },
            "devModePlugins": [],
            "allowedPrograms": ["git"],
            "allowPty": false
        }"#;
        let reg: TrustRegistry = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(
            reg.plugins.get("legacy-plugin").unwrap(),
            "aaaaaaaaaaaaaaaa"
        );
        assert!(reg.granted_permissions("legacy-plugin").is_empty());
        assert!(reg
            .granted_permissions_for_hash("legacy-plugin", "aaaaaaaaaaaaaaaa")
            .is_empty());
    }

    #[test]
    fn plugin_permissions_persist_filter_wildcards_and_invalidate_on_hash_change() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let v1 = b"export default { id: 'p1', init() {} };";
        let v2 = b"export default { id: 'p1', init() { /* changed */ } };";
        let v1_hash = PolicyDecisionEngine::sha256_hex(v1);
        let v2_hash = PolicyDecisionEngine::sha256_hex(v2);

        engine.approve_plugin_with_permissions(
            "p1",
            &v1_hash,
            &[
                "llm".into(),
                "*".into(),
                "shell:*".into(),
                "shell:git".into(),
                "unknown:cap".into(),
                "llm".into(),
            ],
        );

        assert_eq!(
            engine.granted_permissions_for_hash("p1", &v1_hash),
            vec!["llm".to_string(), "shell:git".to_string()]
        );
        // Round-trip through JSON preserves granted permissions.
        let serialized = serde_json::to_string(engine.registry()).unwrap();
        let restored: TrustRegistry = serde_json::from_str(&serialized).unwrap();
        assert_eq!(
            restored.granted_permissions_for_hash("p1", &v1_hash),
            vec!["llm".to_string(), "shell:git".to_string()]
        );
        // Mismatched hash never returns old grants.
        assert!(restored
            .granted_permissions_for_hash("p1", &v2_hash)
            .is_empty());

        // Evaluating load with modified bytes asks for re-approval and invalidates stored grants.
        let decision = engine.evaluate_plugin_load_digest("p1", &v2_hash);
        assert_eq!(decision.verdict, PolicyVerdict::Ask);
        assert!(engine.granted_permissions("p1").is_empty());
        assert!(engine
            .granted_permissions_for_hash("p1", &v1_hash)
            .is_empty());
    }

    fn make_temp_plugin_dir(label: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "syki_policy_test_{}_{}_{}",
            label,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp plugin dir");
        dir
    }

    #[test]
    fn lex_and_strip_js_comments_handles_comments_templates_and_unclosed_blocks() {
        let src = r#"
// permissions: ['pty']
/* permissions: ['voice'] */
const url = `https://example.com/*not-a-comment*/${foo /* inner */}//still-template`;
export default { permissions: ['llm'] };
"#;
        let (stripped, errors) = lex_and_strip_js_comments(src);
        assert!(errors.is_empty(), "unexpected errors: {errors:?}");
        assert!(!stripped.contains("'pty'"));
        assert!(!stripped.contains("'voice'"));
        assert!(stripped.contains("`https://example.com/*not-a-comment*/${foo  }//still-template`"));
        assert!(stripped.contains("permissions: ['llm']"));

        // Unclosed block comment terminates cleanly without re-scanning the final byte.
        let (unclosed_out, unclosed_errs) = lex_and_strip_js_comments("const a = 1; /* unclosed!");
        assert_eq!(unclosed_out, "const a = 1; ");
        assert!(unclosed_errs
            .iter()
            .any(|e| e.contains("unclosed block comment")));
    }

    #[test]
    fn lex_and_strip_js_comments_handles_regex_literals_and_division() {
        let src = r#"
export default {
  id: 'regex-sample',
  apiVersion: 1,
  init(raw, a, b, obj) {
    const safe = String(raw || '').replace(/```/g, '\\`\\`\\`');
    const clean = safe.replace(/[\r\n\[\]()]/g, ' ').replace(/<\/?tag[^>]*>/gi, '');
    const quotes = clean.replace(/['"`]/g, '');
    const ratio = (a + b) / 2 / obj.return;
    let i = 10;
    const half = i++ / 2;
    return /```(?:mermaid)?\r?\n([\s\S]*?)\r?\n```$/i.test(quotes) ? ratio + half : 0;
  },
};
"#;
        let (stripped, errors) = lex_and_strip_js_comments(src);
        assert!(errors.is_empty(), "unexpected errors: {errors:?}");
        assert!(stripped.contains("/```/g"));
        assert!(stripped.contains("(a + b) / 2 / obj.return"));

        let (_out, unclosed_errs) = lex_and_strip_js_comments("const r = /unclosed\nconst x = 1;");
        assert!(unclosed_errs
            .iter()
            .any(|e| e.contains("unclosed regular expression")));
    }

    #[test]
    fn extract_permissions_literal_respects_boundaries_and_quotes() {
        let src = r#"
const my_permissions: ['pty'] = [];
export default {
  permissions : [ 'llm', "shell:git", ' decision ' ]
};
"#;
        let extracted = extract_permissions_literal(src);
        assert_eq!(
            extracted,
            vec![
                "llm".to_string(),
                "shell:git".to_string(),
                " decision ".to_string(),
            ]
        );
    }

    #[test]
    fn extract_requested_permissions_handles_templates_unclosed_comments_and_trimming() {
        let dir = make_temp_plugin_dir("plugin_js");
        std::fs::write(
            dir.join("plugin.js"),
            r#"
// permissions: ['pty']
const doc = `https://example.invalid/path /* keep */`;
export default {
  id: 'demo',
  permissions: [' llm ', 'shell:git', 'shell:*', ' llm', 'unknown:cap'],
  init() { return doc; }
};
/* unclosed trailing comment
"#,
        )
        .unwrap();

        let perms = extract_requested_permissions(&dir);
        assert_eq!(perms, vec!["llm".to_string(), "shell:git".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_requested_permissions_prefers_manifest_json_over_plugin_js() {
        let dir = make_temp_plugin_dir("manifest_precedence");
        std::fs::write(
            dir.join("manifest.json"),
            r#"{ "permissions": [" voice ", "shell:pandoc", "shell:*", "voice"] }"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("plugin.js"),
            r#"export default { permissions: ['llm', 'pty'] };"#,
        )
        .unwrap();

        let perms = extract_requested_permissions(&dir);
        assert_eq!(perms, vec!["voice".to_string(), "shell:pandoc".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sha256_plugin_dir_is_deterministic_and_detects_sibling_nested_and_manifest_changes() {
        let dir = make_temp_plugin_dir("dir_hash_changes");
        std::fs::create_dir_all(dir.join("nested")).unwrap();
        let entry_src = b"import { tag } from './helper.js'; export default { id: 'demo', init() { return tag; } };";
        std::fs::write(dir.join("plugin.js"), entry_src).unwrap();
        std::fs::write(dir.join("helper.js"), b"export const tag = 'v1-approved';").unwrap();
        std::fs::write(dir.join("nested").join("util.js"), b"export const n = 1;").unwrap();
        std::fs::write(dir.join("manifest.json"), r#"{"permissions":["llm"]}"#).unwrap();
        // Non-allowlisted file should not affect the digest.
        std::fs::write(dir.join("README.md"), b"ignored doc v1").unwrap();

        let h1 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        assert_eq!(h1.len(), 64);
        // Domain-separated directory digest never collides with raw plugin.js hash.
        assert_ne!(h1, PolicyDecisionEngine::sha256_hex(entry_src));

        // Modifying non-allowlisted file leaves digest unchanged.
        std::fs::write(dir.join("README.md"), b"ignored doc v2").unwrap();
        assert_eq!(PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap(), h1);

        // Modifying sibling helper.js changes digest.
        std::fs::write(
            dir.join("helper.js"),
            b"export const tag = 'v2-modified-unverified';",
        )
        .unwrap();
        let h2 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        assert_ne!(h2, h1);

        // Modifying nested module changes digest.
        std::fs::write(dir.join("nested").join("util.js"), b"export const n = 2;").unwrap();
        let h3 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        assert_ne!(h3, h2);

        // Modifying manifest.json changes digest.
        std::fs::write(
            dir.join("manifest.json"),
            r#"{"permissions":["llm","pty"]}"#,
        )
        .unwrap();
        let h4 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        assert_ne!(h4, h3);

        // Adding an asset (.css) changes digest.
        std::fs::write(dir.join("style.css"), b".x { color: red; }").unwrap();
        let h5 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        assert_ne!(h5, h4);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sha256_plugin_dir_enforces_file_count_byte_and_depth_limits() {
        let dir = make_temp_plugin_dir("dir_hash_limits");
        std::fs::write(dir.join("plugin.js"), b"export default {};").unwrap();
        std::fs::write(dir.join("a.js"), b"12345").unwrap();
        std::fs::write(dir.join("b.js"), b"67890").unwrap();

        // File count cap
        let err_files = PolicyDecisionEngine::sha256_plugin_dir_with_limits(&dir, 2, 1024, 4)
            .expect_err("expected file count error");
        assert_eq!(err_files.kind(), io::ErrorKind::InvalidData);

        // Total byte cap
        let err_bytes = PolicyDecisionEngine::sha256_plugin_dir_with_limits(&dir, 10, 10, 4)
            .expect_err("expected byte cap error");
        assert_eq!(err_bytes.kind(), io::ErrorKind::InvalidData);

        // Depth cap
        let deep = dir.join("d1").join("d2").join("d3");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("deep.js"), b"export const x = 1;").unwrap();
        let err_depth = PolicyDecisionEngine::sha256_plugin_dir_with_limits(&dir, 10, 1024, 2)
            .expect_err("expected depth cap error");
        assert_eq!(err_depth.kind(), io::ErrorKind::InvalidData);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sha256_plugin_dir_rejects_escaping_symlinks() {
        let dir = make_temp_plugin_dir("dir_hash_symlink");
        let outside = make_temp_plugin_dir("dir_hash_outside");
        let secret = outside.join("secret.js");
        std::fs::write(&secret, b"export const secret = 42;").unwrap();
        std::fs::write(dir.join("plugin.js"), b"export default {};").unwrap();

        let link_path = dir.join("escape.js");
        #[cfg(unix)]
        let link_res = std::os::unix::fs::symlink(&secret, &link_path);
        #[cfg(windows)]
        let link_res = std::os::windows::fs::symlink_file(&secret, &link_path);

        if link_res.is_ok() {
            let err = PolicyDecisionEngine::sha256_plugin_dir(&dir)
                .expect_err("escaping symlink must be rejected");
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        }

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn evaluate_plugin_digest_handles_invalid_hash_and_dev_mode() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        assert_eq!(
            engine.evaluate_plugin_load_digest("demo", "").verdict,
            PolicyVerdict::Deny
        );
        assert_eq!(
            engine.evaluate_plugin_reload_digest("demo", "   ").verdict,
            PolicyVerdict::Deny
        );

        let dir = make_temp_plugin_dir("digest_eval");
        std::fs::write(dir.join("plugin.js"), b"export default { id: 'demo' };").unwrap();
        std::fs::write(dir.join("helper.js"), b"export const v = 1;").unwrap();
        let h1 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();

        engine.approve_plugin_with_permissions("demo", &h1, &["llm".into()]);
        assert_eq!(
            engine.evaluate_plugin_load_digest("demo", &h1).verdict,
            PolicyVerdict::Allow
        );

        std::fs::write(dir.join("helper.js"), b"export const v = 2;").unwrap();
        let h2 = PolicyDecisionEngine::sha256_plugin_dir(&dir).unwrap();
        let d_load = engine.evaluate_plugin_load_digest("demo", &h2);
        assert_eq!(d_load.verdict, PolicyVerdict::Ask);
        assert_eq!(d_load.rule_id, "plugin.load.hash_mismatch");
        assert!(engine.granted_permissions("demo").is_empty());

        let d_reload = engine.evaluate_plugin_reload_digest("demo", &h2);
        assert_eq!(d_reload.verdict, PolicyVerdict::Ask);
        assert_eq!(d_reload.rule_id, "plugin.reload.hash_changed");

        assert!(engine.set_dev_mode("demo", true));
        assert_eq!(
            engine.evaluate_plugin_load_digest("demo", &h2).verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine.evaluate_plugin_reload_digest("demo", &h2).verdict,
            PolicyVerdict::Allow
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn posix_shells_and_dangerous_args_are_denied() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        for shell in ["sh", "bash", "zsh", "dash", "fish", "/bin/bash"] {
            let d = engine.evaluate_program_exec(shell, &["-c".into(), "id".into()]);
            assert_eq!(d.verdict, PolicyVerdict::Deny, "expected Deny for {shell}");
        }

        let nul_arg = engine.evaluate_program_exec("git", &["status\0".into()]);
        assert_eq!(nul_arg.verdict, PolicyVerdict::Deny);
        assert_eq!(nul_arg.rule_id, "exec.invalid_args");

        let dangerous_arg =
            engine.evaluate_program_exec("python", &["-c".into(), "print(1)".into()]);
        assert_eq!(dangerous_arg.verdict, PolicyVerdict::Deny);
        assert_eq!(dangerous_arg.rule_id, "exec.denied_dangerous_args");

        engine.approve_program("git");
        let approved_git =
            engine.evaluate_program_exec("git", &["-c".into(), "core.autocrlf=false".into()]);
        assert_eq!(approved_git.verdict, PolicyVerdict::Allow);
    }

    #[test]
    fn trailing_dots_omitted_hosts_and_expanded_exec_flags_are_denied() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());

        let ps_dot = concat!("power", "shell.exe.");
        let cases: &[(&str, &[&str])] = &[
            ("cmd.exe.", &["/k", "echo inert"]),
            ("cmd.exe.", &["/cecho inert"]),
            ("cmd.exe . ", &["/kecho inert"]),
            (r"C:\Windows\System32\cmd.exe.", &["/k", "echo inert"]),
            (ps_dot, &["-Command", "Write-Output inert"]),
            ("wsl", &["--exec", "echo", "inert"]),
            ("wsl.exe", &["--exec", "echo", "inert"]),
            ("wsl.exe.", &["echo", "inert"]),
            ("conhost", &["--headless", "echo", "inert"]),
            ("conhost.exe", &["--headless", "echo", "inert"]),
            ("wt", &["new-tab"]),
            ("wt.exe", &["new-tab"]),
            ("node", &["--eval=1+1"]),
            ("node", &["-e1+1"]),
            ("python", &["-cprint(1)"]),
            ("custom-tool", &["/k", "echo inert"]),
            ("custom-tool", &["/cecho inert"]),
            ("custom-tool", &["/kecho inert"]),
            ("custom-tool", &["-Command", "Write-Output 1"]),
            ("custom-tool", &["--command", "Write-Output 1"]),
            ("custom-tool", &["/command", "Write-Output 1"]),
            ("custom-tool", &["-ec", "QQ=="]),
            ("custom-tool", &["--ec", "QQ=="]),
            ("custom-tool", &["/ec", "QQ=="]),
            ("custom-tool", &["-en", "QQ=="]),
            ("custom-tool", &["--en", "QQ=="]),
            ("custom-tool", &["/en", "QQ=="]),
            ("custom-tool", &["-file", "script.ps1"]),
            ("custom-tool", &["--file=script.ps1"]),
            ("custom-tool", &["/file:script.ps1"]),
        ];

        for (program, raw_args) in cases {
            let args: Vec<String> = raw_args.iter().map(|s| s.to_string()).collect();
            let decision = engine.evaluate_program_exec(program, &args);
            assert_eq!(
                decision.verdict,
                PolicyVerdict::Deny,
                "expected Deny for program={program:?} args={raw_args:?}, got {decision:?}"
            );
        }

        // Dot/space-only names must be rejected as invalid programs.
        for invalid in ["...", " . . ", r"C:\Windows\System32\..."] {
            let decision = engine.evaluate_program_exec(invalid, &[]);
            assert_eq!(decision.verdict, PolicyVerdict::Deny);
            assert_eq!(decision.rule_id, "exec.invalid_program");
        }

        // Unrelated long flags must not trigger false-positive Deny on benign unapproved programs.
        for (program, raw_args) in [
            ("rg", &["--color=always", "pattern"][..]),
            ("mytool", &["--config=path/to/cfg"][..]),
            ("mytool", &["--encoding=utf-8"][..]),
            ("mytool", &["--filename=report.txt"][..]),
            ("git", &["status"][..]),
        ] {
            let args: Vec<String> = raw_args.iter().map(|s| s.to_string()).collect();
            let decision = engine.evaluate_program_exec(program, &args);
            assert_eq!(
                decision.verdict,
                PolicyVerdict::Ask,
                "expected Ask for benign unapproved program={program:?} args={raw_args:?}"
            );
        }

        // Trailing-dot normalization in approve_program prevents duplicate allowlist entries
        // and matches trailing-dot invocations cleanly while rejecting dot-only approvals.
        engine.approve_program("...");
        engine.approve_program(r"C:\tmp\...");
        engine.approve_program("git.");
        engine.approve_program("git");
        assert_eq!(engine.registry().allowed_programs.len(), 1);
        assert!(engine.registry().allowed_programs.contains("git"));
        assert_eq!(
            engine
                .evaluate_program_exec("git", &["-c".into(), "core.autocrlf=false".into()])
                .verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine.evaluate_program_exec("git.exe.", &[]).verdict,
            PolicyVerdict::Allow
        );
    }

    #[test]
    fn windows_drive_relative_and_ads_paths_are_denied_and_not_approvable() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());

        let ps_drive_rel = concat!("C:", "power", "shell.exe");
        let denied_cases: &[(&str, &[&str])] = &[
            ("C:cmd.exe", &[]),
            (ps_drive_rel, &[]),
            ("C:wsl.exe", &["--exec", "echo", "inert"]),
            ("C:wscript.exe", &["script.vbs"]),
            ("cmd.exe:$DATA", &[]),
            (r"C:\Windows\System32\cmd.exe:$DATA", &[]),
            ("C:", &[]),
            ("C:.", &[]),
            ("C:git.exe", &["status"]),
            ("git.exe:$DATA", &[]),
            (r"C:\Tools\git.exe:$DATA", &[]),
            (r"C:\dir:ads\git.exe", &[]),
        ];

        for (program, raw_args) in denied_cases {
            let args: Vec<String> = raw_args.iter().map(|s| s.to_string()).collect();
            let decision = engine.evaluate_program_exec(program, &args);
            assert_eq!(
                decision.verdict,
                PolicyVerdict::Deny,
                "expected Deny for program={program:?} args={raw_args:?}, got {decision:?}"
            );
            assert_eq!(
                decision.rule_id, "exec.invalid_program",
                "expected exec.invalid_program for program={program:?}"
            );

            // approve_program must also refuse to persist drive-relative or ADS entries.
            engine.approve_program(program);
            assert!(
                engine.registry().allowed_programs.is_empty(),
                "approve_program must reject {program:?}"
            );
        }

        // extract_basename strips leading drive prefixes and trailing ADS suffixes
        // before trimming Win32 trailing dots and spaces.
        assert_eq!(extract_basename("C:cmd.exe"), "cmd.exe");
        assert_eq!(
            extract_basename(ps_drive_rel),
            concat!("power", "shell.exe")
        );
        assert_eq!(extract_basename("cmd.exe:$DATA"), "cmd.exe");
        assert_eq!(
            extract_basename(r"C:\Windows\System32\cmd.exe:$DATA"),
            "cmd.exe"
        );
        assert_eq!(extract_basename("cmd.exe . :$DATA"), "cmd.exe");
        assert_eq!(extract_basename("C:"), "");
        assert_eq!(extract_basename("C:."), "");

        // Standard bare names and drive-rooted paths keep their normal Ask/Allow behavior.
        for normal in [
            "git",
            "rg",
            "findstr",
            r"C:\Tools\git.exe",
            "C:/Tools/git.exe",
        ] {
            assert_eq!(
                engine.evaluate_program_exec(normal, &[]).verdict,
                PolicyVerdict::Ask,
                "expected Ask for normal unapproved program {normal:?}"
            );
        }

        engine.approve_program(r"C:\Tools\git.exe");
        engine.approve_program("C:/Tools/git.exe");
        assert_eq!(
            engine
                .evaluate_program_exec(r"C:\Tools\git.exe", &[])
                .verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(
            engine
                .evaluate_program_exec("C:/Tools/git.exe", &[])
                .verdict,
            PolicyVerdict::Allow
        );
    }

    #[test]
    fn dev_mode_hash_change_revokes_high_risk_permissions() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let h1 = PolicyDecisionEngine::sha256_hex(b"v1");
        let h2 = PolicyDecisionEngine::sha256_hex(b"v2");
        engine.approve_plugin_with_permissions(
            "demo.plugin",
            &h1,
            &["llm".into(), "pty".into(), "shell:git".into()],
        );
        assert!(engine.set_dev_mode("demo.plugin", true));

        let reload = engine.evaluate_plugin_reload_digest("demo.plugin", &h2);
        assert_eq!(reload.verdict, PolicyVerdict::Allow);
        let remaining = engine.registry().granted_permissions("demo.plugin");
        assert_eq!(remaining, vec!["llm".to_string()]);
    }

    #[test]
    fn granted_permissions_for_hash_strips_high_risk_on_dev_mode_mismatch() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let h1 = PolicyDecisionEngine::sha256_hex(b"v1");
        let h2 = PolicyDecisionEngine::sha256_hex(b"v2");
        engine.approve_plugin_with_permissions(
            "demo",
            &h1,
            &["llm".into(), "pty".into(), "shell:git".into()],
        );
        assert!(engine.set_dev_mode("demo", true));

        // Unmodified dev-mode plugin with matching hash retains all approved permissions.
        assert_eq!(
            engine.registry().granted_permissions_for_hash("demo", &h1),
            vec![
                "llm".to_string(),
                "pty".to_string(),
                "shell:git".to_string(),
            ]
        );

        // Modified dev-mode plugin (hash mismatch) strips high-risk permissions while keeping low-risk ones.
        let mismatched = engine.registry().granted_permissions_for_hash("demo", &h2);
        assert!(!mismatched
            .iter()
            .any(|p| p == "pty" || p.starts_with("shell:")));
        assert_eq!(mismatched, vec!["llm".to_string()]);

        // Empty hash never grants permissions even in dev mode.
        assert!(engine
            .registry()
            .granted_permissions_for_hash("demo", "   ")
            .is_empty());

        // Non-dev-mode plugin still receives no permissions on hash mismatch.
        assert!(engine.set_dev_mode("demo", false));
        assert!(engine
            .registry()
            .granted_permissions_for_hash("demo", &h2)
            .is_empty());
    }

    #[test]
    fn revoke_plugin_clears_hash_permissions_and_dev_mode() {
        let mut engine = PolicyDecisionEngine::new(TrustRegistry::default());
        let h1 = PolicyDecisionEngine::sha256_hex(b"plugin-v1");
        assert!(!engine.revoke_plugin(""));
        assert!(!engine.revoke_plugin("unknown"));

        engine.approve_plugin_with_permissions("p1", &h1, &["llm".into(), "semantic".into()]);
        assert!(engine.set_dev_mode("p1", true));
        assert_eq!(
            engine.evaluate_plugin_load_digest("p1", &h1).verdict,
            PolicyVerdict::Allow
        );
        assert_eq!(engine.granted_permissions("p1"), vec!["llm", "semantic"]);
        assert!(engine.registry().dev_mode_plugins.contains("p1"));

        assert!(engine.revoke_plugin("p1"));
        assert!(!engine.revoke_plugin("p1"));
        assert!(!engine.registry().plugins.contains_key("p1"));
        assert!(engine.granted_permissions("p1").is_empty());
        assert!(!engine.registry().dev_mode_plugins.contains("p1"));
        assert_eq!(
            engine.evaluate_plugin_load_digest("p1", &h1).verdict,
            PolicyVerdict::Ask
        );
    }

    #[test]
    fn find_js_identifier_positions_respects_boundaries_and_whitespace() {
        let src = "my_init: 1, init2: 2, init  \t: () => {}, init (a) {}, $init: 3, init";
        let positions = find_js_identifier_positions(src, "init");
        let bytes = src.as_bytes();
        let next_bytes: Vec<Option<u8>> =
            positions.iter().map(|&p| bytes.get(p).copied()).collect();
        assert_eq!(next_bytes, vec![Some(b':'), Some(b'('), None]);
        assert!(find_js_identifier_positions(src, "").is_empty());
    }
}
