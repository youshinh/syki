use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use lzma_rust2::{LzmaOptions, LzmaWriter};

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("json") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn should_minify_standalone_js(url_path: &str) -> bool {
    let lower = url_path.to_ascii_lowercase();
    (lower.ends_with(".js") || lower.ends_with(".mjs"))
        && !lower.ends_with(".min.js")
        && !lower.ends_with(".min.mjs")
        && !lower.starts_with("/vendor/")
}

fn extract_attr_href_or_src(line: &str, attr: &str) -> Option<String> {
    let needle = format!("{attr}=\"");
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    let raw = &rest[..end];
    Some(raw.split('?').next().unwrap_or(raw).to_string())
}

fn minify_css(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut in_comment = false;
    for raw_line in src.lines() {
        let mut s = raw_line;
        loop {
            if in_comment {
                if let Some(end) = s.find("*/") {
                    s = &s[end + 2..];
                    in_comment = false;
                } else {
                    s = "";
                    break;
                }
            } else if let Some(start) = s.find("/*") {
                out.push_str(s[..start].trim());
                if let Some(end) = s[start + 2..].find("*/") {
                    s = &s[start + 2 + end + 2..];
                } else {
                    in_comment = true;
                    s = "";
                    break;
                }
            } else {
                break;
            }
        }
        let t = s.trim();
        if !t.is_empty() {
            out.push_str(t);
            out.push('\n');
        }
    }
    out
}

fn is_js_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_js_ident_part(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_regex_preceding_keyword(ident: &str) -> bool {
    matches!(
        ident,
        "return"
            | "case"
            | "throw"
            | "in"
            | "of"
            | "instanceof"
            | "typeof"
            | "void"
            | "delete"
            | "new"
            | "yield"
            | "await"
            | "else"
            | "do"
            | "export"
            | "default"
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PrevToken {
    RegexAllowed,
    ExprEnd,
}

fn needs_space_between(prev: u8, next: u8, prev_was_number: bool) -> bool {
    if is_js_ident_part(prev) && is_js_ident_part(next) {
        return true;
    }
    if prev_was_number && next == b'.' {
        return true;
    }
    matches!(
        (prev, next),
        (b'+', b'+') | (b'-', b'-') | (b'/', b'/') | (b'/', b'*') | (b'<', b'!') | (b'-', b'>')
    )
}

fn can_drop_newline_after(last_byte: Option<u8>, last_was_inc_dec: bool) -> bool {
    if last_was_inc_dec {
        return false;
    }
    matches!(
        last_byte,
        None | Some(
            b'{' | b'('
                | b'['
                | b','
                | b';'
                | b':'
                | b'?'
                | b'='
                | b'&'
                | b'|'
                | b'^'
                | b'!'
                | b'~'
                | b'<'
                | b'>'
                | b'*'
                | b'%'
                | b'.'
        )
    )
}

fn minify_js_safe(src: &str) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = Vec::with_capacity(len);
    let mut i = 0usize;
    let mut prev_token = PrevToken::RegexAllowed;
    let mut prev_was_number = false;
    let mut prev_was_inc_dec = false;
    let mut pending_ws = false;
    let mut pending_nl = false;
    let mut template_braces: Vec<usize> = Vec::new();
    let mut in_template = false;

    let emit_sep = |out: &mut Vec<u8>,
                    next_byte: u8,
                    pending_ws: &mut bool,
                    pending_nl: &mut bool,
                    prev_was_number: bool,
                    prev_was_inc_dec: bool| {
        let last = out.last().copied();
        if *pending_nl {
            if !can_drop_newline_after(last, prev_was_inc_dec)
                && !matches!(next_byte, b';' | b',' | b')' | b']' | b'}')
            {
                out.push(b'\n');
            } else if let Some(p) = last {
                if needs_space_between(p, next_byte, prev_was_number) {
                    out.push(b' ');
                }
            }
        } else if *pending_ws {
            if let Some(p) = last {
                if needs_space_between(p, next_byte, prev_was_number) {
                    out.push(b' ');
                }
            }
        }
        *pending_ws = false;
        *pending_nl = false;
    };

    while i < len {
        if in_template {
            let b = bytes[i];
            if b == b'\\' && i + 1 < len {
                out.push(b);
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            if b == b'`' {
                out.push(b'`');
                i += 1;
                in_template = false;
                prev_token = PrevToken::ExprEnd;
                prev_was_number = false;
                prev_was_inc_dec = false;
                continue;
            }
            if b == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                out.push(b'$');
                out.push(b'{');
                i += 2;
                in_template = false;
                template_braces.push(0);
                prev_token = PrevToken::RegexAllowed;
                prev_was_number = false;
                prev_was_inc_dec = false;
                continue;
            }
            out.push(b);
            i += 1;
            continue;
        }

        let b = bytes[i];

        // Whitespace
        if matches!(b, b' ' | b'\t' | b'\x0b' | b'\x0c') {
            pending_ws = true;
            i += 1;
            continue;
        }
        if b == b'\n' || b == b'\r' {
            pending_nl = true;
            i += 1;
            continue;
        }

        // Single-line comment
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            pending_nl = true;
            continue;
        }

        // Block comment
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            let mut saw_nl = false;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    saw_nl = true;
                }
                i += 1;
            }
            i = (i + 2).min(len);
            if saw_nl {
                pending_nl = true;
            } else {
                pending_ws = true;
            }
            continue;
        }

        // String literal
        if b == b'\'' || b == b'"' {
            emit_sep(
                &mut out,
                b,
                &mut pending_ws,
                &mut pending_nl,
                prev_was_number,
                prev_was_inc_dec,
            );
            let quote = b;
            out.push(quote);
            i += 1;
            while i < len {
                let c = bytes[i];
                if c == b'\\' && i + 1 < len {
                    out.push(c);
                    out.push(bytes[i + 1]);
                    i += 2;
                    continue;
                }
                out.push(c);
                i += 1;
                if c == quote {
                    break;
                }
            }
            prev_token = PrevToken::ExprEnd;
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        // Template literal start
        if b == b'`' {
            emit_sep(
                &mut out,
                b'`',
                &mut pending_ws,
                &mut pending_nl,
                prev_was_number,
                prev_was_inc_dec,
            );
            out.push(b'`');
            i += 1;
            in_template = true;
            continue;
        }

        // Regex literal
        if b == b'/' && prev_token == PrevToken::RegexAllowed {
            emit_sep(
                &mut out,
                b'/',
                &mut pending_ws,
                &mut pending_nl,
                prev_was_number,
                prev_was_inc_dec,
            );
            out.push(b'/');
            i += 1;
            let mut in_class = false;
            while i < len {
                let c = bytes[i];
                if c == b'\\' && i + 1 < len {
                    out.push(c);
                    out.push(bytes[i + 1]);
                    i += 2;
                    continue;
                }
                if c == b'[' {
                    in_class = true;
                } else if c == b']' {
                    in_class = false;
                } else if c == b'/' && !in_class {
                    out.push(b'/');
                    i += 1;
                    break;
                } else if c == b'\n' || c == b'\r' {
                    break;
                }
                out.push(c);
                i += 1;
            }
            while i < len && bytes[i].is_ascii_alphabetic() {
                out.push(bytes[i]);
                i += 1;
            }
            prev_token = PrevToken::ExprEnd;
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        // Identifier / keyword
        if is_js_ident_start(b) {
            emit_sep(
                &mut out,
                b,
                &mut pending_ws,
                &mut pending_nl,
                prev_was_number,
                prev_was_inc_dec,
            );
            let start = i;
            i += 1;
            while i < len && is_js_ident_part(bytes[i]) {
                i += 1;
            }
            let slice = &bytes[start..i];
            out.extend_from_slice(slice);
            let ident = std::str::from_utf8(slice).unwrap_or("");
            prev_token = if is_regex_preceding_keyword(ident) {
                PrevToken::RegexAllowed
            } else {
                PrevToken::ExprEnd
            };
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        // Numeric literal
        if b.is_ascii_digit() || (b == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()) {
            emit_sep(
                &mut out,
                b,
                &mut pending_ws,
                &mut pending_nl,
                prev_was_number,
                prev_was_inc_dec,
            );
            let start = i;
            i += 1;
            while i < len {
                let c = bytes[i];
                if c.is_ascii_alphanumeric() || c == b'.' || c == b'_' {
                    if matches!(c, b'e' | b'E')
                        && i + 1 < len
                        && matches!(bytes[i + 1], b'+' | b'-')
                    {
                        i += 2;
                        continue;
                    }
                    i += 1;
                } else {
                    break;
                }
            }
            out.extend_from_slice(&bytes[start..i]);
            prev_token = PrevToken::ExprEnd;
            prev_was_number = true;
            prev_was_inc_dec = false;
            continue;
        }

        // Punctuators / operators
        emit_sep(
            &mut out,
            b,
            &mut pending_ws,
            &mut pending_nl,
            prev_was_number,
            prev_was_inc_dec,
        );

        if b == b'{' {
            if let Some(depth) = template_braces.last_mut() {
                *depth += 1;
            }
            out.push(b'{');
            i += 1;
            prev_token = PrevToken::RegexAllowed;
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        if b == b'}' {
            out.push(b'}');
            i += 1;
            if let Some(depth) = template_braces.last_mut() {
                if *depth == 0 {
                    template_braces.pop();
                    in_template = true;
                    continue;
                } else {
                    *depth -= 1;
                }
            }
            prev_token = PrevToken::RegexAllowed;
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        // ++ or --
        if (b == b'+' || b == b'-') && i + 1 < len && bytes[i + 1] == b {
            out.push(b);
            out.push(b);
            i += 2;
            prev_token = PrevToken::ExprEnd;
            prev_was_number = false;
            prev_was_inc_dec = true;
            continue;
        }

        // =>
        if b == b'=' && i + 1 < len && bytes[i + 1] == b'>' {
            out.push(b'=');
            out.push(b'>');
            i += 2;
            prev_token = PrevToken::RegexAllowed;
            prev_was_number = false;
            prev_was_inc_dec = false;
            continue;
        }

        out.push(b);
        i += 1;
        prev_token = match b {
            b')' | b']' => PrevToken::ExprEnd,
            _ => PrevToken::RegexAllowed,
        };
        prev_was_number = false;
        prev_was_inc_dec = false;
    }

    let minified = String::from_utf8(out).unwrap_or_else(|_| src.to_string());
    if minified.contains("</script>") {
        minified.replace("</script>", "<\\/script>")
    } else {
        minified
    }
}

// Scripts in <body> that must execute synchronously in-place before first paint (not deferred).
const SYNC_BODY_BOOT_JS: &[&str] = &["js/boot_look.js"];

const DEFERRED_BOOT_CSS: &[&str] = &["css/panels.css", "css/modals.css"];

struct BundledAssets {
    index_html: Vec<u8>,
    boot_bundle_js: Vec<u8>,
    deferred_css: Vec<u8>,
    inlined_urls: HashSet<String>,
}

fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

const ASSET_MANIFEST_FILE: &str = "asset_manifest.json";

fn clean_abs_path(path: &Path) -> String {
    let abs = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let abs_str = abs.to_string_lossy();
    abs_str
        .strip_prefix(r"\\?\")
        .unwrap_or(&abs_str)
        .to_string()
}

fn parse_json_string(bytes: &[u8], idx: &mut usize) -> Result<String, String> {
    if bytes.get(*idx) != Some(&b'"') {
        return Err(format!("expected '\"' at byte {}", *idx));
    }
    *idx += 1;
    let mut out = String::new();
    while *idx < bytes.len() {
        let b = bytes[*idx];
        *idx += 1;
        match b {
            b'"' => return Ok(out),
            b'\\' => {
                if *idx >= bytes.len() {
                    return Err("unterminated escape sequence in JSON string".to_string());
                }
                let esc = bytes[*idx];
                *idx += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    other => {
                        return Err(format!(
                            "unsupported JSON string escape '\\{}'",
                            other as char
                        ));
                    }
                }
            }
            c if c < 0x20 => {
                return Err(format!("unescaped control byte 0x{c:02x} in JSON string"));
            }
            c => out.push(c as char),
        }
    }
    Err("unterminated JSON string".to_string())
}

fn skip_ws(bytes: &[u8], idx: &mut usize) {
    while *idx < bytes.len() && matches!(bytes[*idx], b' ' | b'\t' | b'\r' | b'\n') {
        *idx += 1;
    }
}

fn validate_manifest_asset_path(rel: &str) -> Result<(), String> {
    if rel.is_empty() {
        return Err("manifest asset path must not be empty".to_string());
    }
    if rel.starts_with('/') || rel.contains('\\') || rel.contains('"') {
        return Err(format!("invalid manifest asset path: {rel:?}"));
    }
    if rel
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(format!("invalid path segment in manifest asset: {rel:?}"));
    }
    if rel.ends_with("_test.js") {
        return Err(format!("test file must not be listed in manifest: {rel:?}"));
    }
    Ok(())
}

fn parse_asset_manifest(src: &str) -> Result<Vec<String>, String> {
    let bytes = src.as_bytes();
    let mut idx = 0usize;
    skip_ws(bytes, &mut idx);
    if bytes.get(idx) != Some(&b'{') {
        return Err("manifest root must be a JSON object".to_string());
    }
    idx += 1;

    let mut version: Option<u32> = None;
    let mut assets: Option<Vec<String>> = None;

    loop {
        skip_ws(bytes, &mut idx);
        if bytes.get(idx) == Some(&b'}') {
            idx += 1;
            break;
        }
        let key = parse_json_string(bytes, &mut idx)?;
        skip_ws(bytes, &mut idx);
        if bytes.get(idx) != Some(&b':') {
            return Err(format!("expected ':' after key {key:?}"));
        }
        idx += 1;
        skip_ws(bytes, &mut idx);

        match key.as_str() {
            "version" => {
                let start = idx;
                while idx < bytes.len() && bytes[idx].is_ascii_digit() {
                    idx += 1;
                }
                if idx == start {
                    return Err("manifest 'version' must be an unsigned integer".to_string());
                }
                let raw = std::str::from_utf8(&bytes[start..idx]).map_err(|e| e.to_string())?;
                version = Some(raw.parse::<u32>().map_err(|e| e.to_string())?);
            }
            "assets" => {
                if bytes.get(idx) != Some(&b'[') {
                    return Err("manifest 'assets' must be a JSON array".to_string());
                }
                idx += 1;
                let mut list = Vec::new();
                let mut seen = HashSet::new();
                loop {
                    skip_ws(bytes, &mut idx);
                    if bytes.get(idx) == Some(&b']') {
                        idx += 1;
                        break;
                    }
                    let rel = parse_json_string(bytes, &mut idx)?;
                    validate_manifest_asset_path(&rel)?;
                    if !seen.insert(rel.clone()) {
                        return Err(format!("duplicate asset in manifest: {rel:?}"));
                    }
                    list.push(rel);
                    skip_ws(bytes, &mut idx);
                    match bytes.get(idx) {
                        Some(&b',') => idx += 1,
                        Some(&b']') => {
                            idx += 1;
                            break;
                        }
                        _ => {
                            return Err("expected ',' or ']' in manifest 'assets' array".to_string())
                        }
                    }
                }
                assets = Some(list);
            }
            other => {
                return Err(format!("unexpected top-level key in manifest: {other:?}"));
            }
        }

        skip_ws(bytes, &mut idx);
        match bytes.get(idx) {
            Some(&b',') => idx += 1,
            Some(&b'}') => {
                idx += 1;
                break;
            }
            _ => return Err("expected ',' or '}' in manifest object".to_string()),
        }
    }

    skip_ws(bytes, &mut idx);
    if idx != bytes.len() {
        return Err(format!("trailing content in manifest at byte {idx}"));
    }
    match version {
        Some(1) => {}
        Some(v) => return Err(format!("unsupported manifest version: {v} (expected 1)")),
        None => return Err("manifest missing required 'version' field".to_string()),
    }
    assets.ok_or_else(|| "manifest missing required 'assets' field".to_string())
}

fn build_bundled_assets(frontend_root: &Path) -> BundledAssets {
    let index_path = frontend_root.join("index.html");
    println!("cargo:rerun-if-changed={}", index_path.display());
    let raw_html = fs::read_to_string(&index_path).unwrap_or_else(|err| {
        panic!("failed to read {}: {err}", index_path.display());
    });

    let mut bundled_css = String::with_capacity(64 * 1024);
    let mut deferred_css = String::with_capacity(32 * 1024);
    let mut boot_head_js = String::with_capacity(8 * 1024);
    let mut boot_body_sync_js = String::with_capacity(2 * 1024);
    let mut bundled_js = String::with_capacity(1024 * 1024);
    let mut out_html = String::with_capacity(raw_html.len());
    let mut css_slot_inserted = false;
    let mut js_slot_inserted = false;
    let mut in_head = true;
    let mut inlined_urls = HashSet::new();

    for line in raw_html.lines() {
        let trimmed = line.trim();
        if trimmed.contains("</head>") {
            in_head = false;
        }
        if trimmed.starts_with("<link ") && trimmed.contains("rel=\"stylesheet\"") {
            if let Some(rel) = extract_attr_href_or_src(trimmed, "href") {
                if rel.starts_with("css/") {
                    let asset_path = frontend_root.join(&rel);
                    println!("cargo:rerun-if-changed={}", asset_path.display());
                    let css = fs::read_to_string(&asset_path).unwrap_or_else(|err| {
                        panic!(
                            "frontend/index.html references missing stylesheet {rel} ({}): {err}",
                            asset_path.display()
                        );
                    });
                    inlined_urls.insert(format!("/{rel}"));
                    if trimmed.contains("media=\"print\"") {
                        deferred_css.push_str("@media print {\n");
                        deferred_css.push_str(&minify_css(&css));
                        deferred_css.push_str("}\n");
                        continue;
                    }
                    if DEFERRED_BOOT_CSS.contains(&rel.as_str()) {
                        deferred_css.push_str(&minify_css(&css));
                        continue;
                    }
                    bundled_css.push_str(&minify_css(&css));
                    if !css_slot_inserted {
                        out_html.push_str("  <!--SYKI_BUNDLED_CSS-->\n");
                        css_slot_inserted = true;
                    }
                    continue;
                }
            }
        }

        if trimmed.starts_with("<script src=\"js/") && trimmed.ends_with("</script>") {
            if let Some(rel) = extract_attr_href_or_src(trimmed, "src") {
                let asset_path = frontend_root.join(&rel);
                println!("cargo:rerun-if-changed={}", asset_path.display());
                let js = fs::read_to_string(&asset_path).unwrap_or_else(|err| {
                    panic!(
                        "frontend/index.html references missing script {rel} ({}): {err}",
                        asset_path.display()
                    );
                });
                if in_head {
                    // Fold <head> scripts into the top of /__boot_bundle.js so HTML parsing
                    // never stalls on synchronous WebResourceRequested COM round-trips under strict CSP.
                    inlined_urls.insert(format!("/{rel}"));
                    boot_head_js.push_str(&minify_js_safe(&js));
                    boot_head_js.push_str(";\n");
                    continue;
                }
                if SYNC_BODY_BOOT_JS.contains(&rel.as_str()) {
                    inlined_urls.insert(format!("/{rel}"));
                    boot_body_sync_js.push_str(&minify_js_safe(&js));
                    boot_body_sync_js.push_str(";\n");
                    continue;
                }
                inlined_urls.insert(format!("/{rel}"));
                bundled_js.push_str(&minify_js_safe(&js));
                bundled_js.push_str(";\n");
                if !js_slot_inserted {
                    out_html.push_str("  <!--SYKI_BUNDLED_JS-->\n");
                    js_slot_inserted = true;
                }
                continue;
            }
        }

        let trimmed = line.trim();
        if trimmed.is_empty()
            || (trimmed.starts_with("<!--")
                && trimmed.ends_with("-->")
                && !trimmed.starts_with("<!--SYKI_BUNDLED_"))
        {
            continue;
        }
        out_html.push_str(trimmed);
        out_html.push('\n');
    }

    let deferred_css_hint = if deferred_css.is_empty() {
        ""
    } else {
        "window.__bootDeferredCSS=\"/__boot_deferred.css\";\n"
    };
    let boot_bundle_js =
        format!("{deferred_css_hint}{boot_head_js}{boot_body_sync_js}{bundled_js}");
    let bundle_hash = fnv1a_hex(boot_bundle_js.as_bytes());
    let style_tag = format!(
        "<style>{}</style>\n",
        bundled_css.replace("</style>", "<\\/style>")
    );
    let script_tag = format!(
        "<meta charset=\"UTF-8\">\n<link rel=\"preload\" as=\"script\" fetchpriority=\"high\" href=\"/__boot_bundle.js?v={bundle_hash}\">\n<script defer fetchpriority=\"high\" src=\"/__boot_bundle.js?v={bundle_hash}\"></script>\n"
    );
    let final_html = out_html
        .replace("<meta charset=\"UTF-8\">\n", &script_tag)
        .replace(
            "<link rel=\"icon\" type=\"image/png\" href=\"app.png\">\n",
            "",
        )
        .replace("<link rel=\"shortcut icon\" href=\"app.png\">\n", "")
        .replace("  <!--SYKI_BUNDLED_CSS-->\n", &style_tag)
        .replace("  <!--SYKI_BUNDLED_JS-->\n", "");
    BundledAssets {
        index_html: final_html.into_bytes(),
        boot_bundle_js: boot_bundle_js.into_bytes(),
        deferred_css: deferred_css.into_bytes(),
        inlined_urls,
    }
}

fn collect_manifest_assets(
    frontend_root: &Path,
    inlined_urls: &HashSet<String>,
) -> Vec<(String, &'static str, String)> {
    let manifest_path = frontend_root.join(ASSET_MANIFEST_FILE);
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    let manifest_src = fs::read_to_string(&manifest_path).unwrap_or_else(|err| {
        panic!(
            "failed to read frontend/{ASSET_MANIFEST_FILE} ({}): {err}",
            manifest_path.display()
        );
    });
    let manifest_assets = parse_asset_manifest(&manifest_src).unwrap_or_else(|err| {
        panic!("invalid frontend/{ASSET_MANIFEST_FILE}: {err}");
    });

    let mut out = Vec::with_capacity(manifest_assets.len());
    let mut seen_urls = HashSet::new();

    for rel in manifest_assets {
        let url_path = format!("/{rel}");
        if inlined_urls.contains(&url_path) {
            panic!(
                "frontend/{ASSET_MANIFEST_FILE} lists already-inlined asset {rel:?}; remove it from the manifest"
            );
        }
        let path = frontend_root.join(&rel);
        if !path.is_file() {
            panic!(
                "frontend/{ASSET_MANIFEST_FILE} references missing asset: {rel} (expected at {})",
                path.display()
            );
        }
        println!("cargo:rerun-if-changed={}", path.display());
        if seen_urls.insert(url_path.clone()) {
            out.push((url_path, mime_for_path(&path), clean_abs_path(&path)));
        }
    }

    out
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let raw_frontend = manifest_dir.join("../../frontend");
    let frontend_root = fs::canonicalize(&raw_frontend).unwrap_or(raw_frontend);

    let bundled = build_bundled_assets(&frontend_root);
    let mut entries = collect_manifest_assets(&frontend_root, &bundled.inlined_urls);
    entries.push((
        "/index.html".to_string(),
        "text/html; charset=utf-8",
        String::new(),
    ));
    if !bundled.boot_bundle_js.is_empty() {
        entries.push((
            "/__boot_bundle.js".to_string(),
            "application/javascript; charset=utf-8",
            String::new(),
        ));
    }
    if !bundled.deferred_css.is_empty() {
        entries.push((
            "/__boot_deferred.css".to_string(),
            "text/css; charset=utf-8",
            String::new(),
        ));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let compressed_dir = out_dir.join("lzma_assets");
    fs::create_dir_all(&compressed_dir).expect("create lzma_assets dir");

    let dest = out_dir.join("embedded_assets.rs");
    let mut file = fs::File::create(&dest).expect("create embedded_assets.rs");

    writeln!(
        file,
        "static EMBEDDED_ASSETS: &[(&str, &str, bool, &[u8])] = &["
    )
    .unwrap();
    let lzma_opts = LzmaOptions::with_preset(6);
    let mut emit_asset =
        |idx: usize, url_path: &str, mime: &str, raw_bytes: &[u8], fallback_path: Option<&str>| {
            let mut compressed = Vec::new();
            {
                let mut encoder = LzmaWriter::new_use_header(
                    &mut compressed,
                    &lzma_opts,
                    Some(raw_bytes.len() as u64),
                )
                .expect("lzma init");
                encoder.write_all(raw_bytes).expect("lzma encode");
                encoder.finish().expect("lzma finish");
            }

            if compressed.len() + 32 < raw_bytes.len() {
                let comp_path = compressed_dir.join(format!("asset_{idx}.lzma"));
                fs::write(&comp_path, &compressed).expect("write compressed asset");
                let comp_str = comp_path.to_string_lossy();
                let clean_comp = comp_str.strip_prefix(r"\\?\").unwrap_or(&comp_str);
                writeln!(
                    file,
                    "    ({url_path:?}, {mime:?}, true, include_bytes!(r#\"{clean_comp}\"#)),"
                )
                .unwrap();
            } else if let Some(abs_path) = fallback_path {
                writeln!(
                    file,
                    "    ({url_path:?}, {mime:?}, false, include_bytes!(r#\"{abs_path}\"#)),"
                )
                .unwrap();
            } else {
                let raw_path = compressed_dir.join(format!("asset_{idx}.raw"));
                fs::write(&raw_path, raw_bytes).expect("write raw asset");
                let raw_str = raw_path.to_string_lossy();
                let clean_raw = raw_str.strip_prefix(r"\\?\").unwrap_or(&raw_str);
                writeln!(
                    file,
                    "    ({url_path:?}, {mime:?}, false, include_bytes!(r#\"{clean_raw}\"#)),"
                )
                .unwrap();
            }
        };

    let mut next_idx = 0usize;
    for (url_path, mime, abs_path) in entries {
        assert!(
            !abs_path.contains('"'),
            "unexpected quote in path: {abs_path}"
        );
        if url_path == "/index.html" {
            emit_asset(next_idx, &url_path, mime, &bundled.index_html, None);
            next_idx += 1;
            continue;
        }
        if url_path == "/__boot_bundle.js" {
            emit_asset(next_idx, &url_path, mime, &bundled.boot_bundle_js, None);
            next_idx += 1;
            continue;
        }
        if url_path == "/__boot_deferred.css" {
            emit_asset(next_idx, &url_path, mime, &bundled.deferred_css, None);
            next_idx += 1;
            continue;
        }
        let raw_bytes = fs::read(&abs_path).expect("read asset bytes");
        if should_minify_standalone_js(&url_path) {
            if let Ok(src) = std::str::from_utf8(&raw_bytes) {
                let minified = minify_js_safe(src);
                emit_asset(next_idx, &url_path, mime, minified.as_bytes(), None);
                next_idx += 1;
                continue;
            }
        }
        emit_asset(next_idx, &url_path, mime, &raw_bytes, Some(&abs_path));
        next_idx += 1;
    }
    writeln!(file, "];").unwrap();
}
