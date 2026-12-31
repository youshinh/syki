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

#[path = "src/css_minify.rs"]
mod css_minify;
use css_minify::minify_css;

fn minify_js(src: &str) -> String {
    let allocator = oxc_allocator::Allocator::default();
    let source_type = oxc_span::SourceType::script();
    let parsed = oxc_parser::Parser::new(&allocator, src, source_type).parse();
    if !parsed.diagnostics.is_empty() {
        panic!(
            "oxc_parser failed to parse bundled JS: {:?}",
            parsed.diagnostics
        );
    }
    let mut program = parsed.program;
    let options = oxc_minifier::MinifierOptions {
        mangle: Some(oxc_minifier::MangleOptions {
            top_level: Some(false),
            ..Default::default()
        }),
        compress: Some(oxc_minifier::CompressOptions::smallest()),
        ..Default::default()
    };
    let ret = oxc_minifier::Minifier::new(options).minify(&allocator, &mut program);
    let code = oxc_codegen::Codegen::new()
        .with_options(oxc_codegen::CodegenOptions::minify())
        .with_scoping(ret.scoping)
        .build(&program)
        .code;
    if code.contains("</script>") {
        code.replace("</script>", "<\\/script>")
    } else {
        code
    }
}

// Scripts in <body> that execute via WebView2 preload (AddScriptToExecuteOnDocumentCreated)
// before first paint, while staying standalone in frontend/index.html for direct browser serving.
const SYNC_BODY_BOOT_JS: &[&str] = &["js/boot_look.js"];

// Non-editor boot scripts deferred out of /__boot_bundle.js into /__boot_deferred.js and loaded
// after app_ready (or immediately on demand when a user action targets a deferred feature).
const DEFERRED_BOOT_JS: &[&str] = &[
    "js/task_manager.js",
    "js/edit_ledger.js",
    "js/chrome_overlay.js",
    "js/tab_overflow.js",
    "js/nerve_router.js",
    "js/go_text.js",
    "js/menu_a11y.js",
    "js/combobox_a11y.js",
    "js/a11y.js",
    "js/panel_fade.js",
    "js/immersive_exit.js",
    "js/bulk_insert.js",
    "js/secret_strip.js",
    "js/note_hash.js",
    "js/rpc_bridge.js",
    "js/deferred_llm_bars.js",
    "js/deferred_settings_help.js",
    "js/deferred_rpc.js",
    "js/deferred_quick_pick.js",
    "js/deferred_preview.js",
];

const DEFERRED_BOOT_CSS: &[&str] = &[
    "css/preview.css",
    "css/panels.css",
    "css/modals.css",
    "css/agent.css",
];

struct BundledAssets {
    index_html: Vec<u8>,
    boot_head_js: Vec<u8>,
    boot_bundle_js: Vec<u8>,
    deferred_js: Vec<u8>,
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
        .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.'))
    {
        return Err(format!("invalid path segment in manifest asset: {rel:?}"));
    }
    if rel.ends_with("_test.js") {
        return Err(format!("test file must not be listed in manifest: {rel:?}"));
    }
    Ok(())
}

/// Deterministically auto-discovers regular files matching `ext` (e.g. `".js"`) under
/// `frontend_root/<subdir>`, sorted lexicographically by relative path. Rejects hidden files,
/// `_test.js`, and any path traversal segments.
fn discover_frontend_assets(frontend_root: &Path, subdir: &str, ext: &str) -> Vec<String> {
    let dir = frontend_root.join(subdir);
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with('.') || name.ends_with("_test.js") || !name.ends_with(ext) {
            continue;
        }
        let rel = format!("{subdir}/{name}");
        if validate_manifest_asset_path(&rel).is_err() {
            continue;
        }
        println!("cargo:rerun-if-changed={}", path.display());
        found.push(rel);
    }
    found.sort();
    found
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
    let mut chrome_css = String::with_capacity(24 * 1024);
    let mut deferred_css = String::with_capacity(128 * 1024);
    let mut boot_head_js = String::with_capacity(8 * 1024);
    let mut bundled_js = String::with_capacity(1024 * 1024);
    let mut deferred_js = String::with_capacity(128 * 1024);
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
                        deferred_css.push_str("@media print{");
                        deferred_css.push_str(&minify_css(&css));
                        deferred_css.push('}');
                        continue;
                    }
                    if DEFERRED_BOOT_CSS.contains(&rel.as_str()) {
                        deferred_css.push_str(&minify_css(&css));
                        continue;
                    }
                    if rel == "css/chrome.css" {
                        chrome_css.push_str(&minify_css(&css));
                    } else {
                        bundled_css.push_str(&minify_css(&css));
                    }
                    if !css_slot_inserted {
                        out_html.push_str("  <!--SYKI_BUNDLED_CSS-->\n");
                        css_slot_inserted = true;
                    }
                    continue;
                }
            }
        }

        if trimmed.starts_with("<script ")
            && trimmed.contains("src=\"js/")
            && trimmed.ends_with("</script>")
        {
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
                    // Compiled into standalone /__boot_head.js and injected via WebView2
                    // AddScriptToExecuteOnDocumentCreated preload so pre-paint hooks run
                    // before first paint with zero WebResourceRequested COM round-trips.
                    inlined_urls.insert(format!("/{rel}"));
                    boot_head_js.push_str(&minify_js(&js));
                    boot_head_js.push_str(";\n");
                    continue;
                }
                if SYNC_BODY_BOOT_JS.contains(&rel.as_str()) {
                    // Kept as standalone /js/boot_look.js in EMBEDDED_ASSETS and injected via
                    // WebView2 AddScriptToExecuteOnDocumentCreated preload before first paint.
                    continue;
                }
                inlined_urls.insert(format!("/{rel}"));
                if DEFERRED_BOOT_JS.contains(&rel.as_str()) {
                    deferred_js.push_str(&minify_js(&js));
                    deferred_js.push_str(";\n");
                    continue;
                }
                bundled_js.push_str(&minify_js(&js));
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

    // Auto-discover standalone domain CSS, i18n JSON bundles, and feature JS modules without
    // requiring edits to frontend/index.html or frontend/asset_manifest.json.
    for rel in discover_frontend_assets(frontend_root, "css/components", ".css") {
        let url_path = format!("/{rel}");
        if inlined_urls.insert(url_path) {
            let asset_path = frontend_root.join(&rel);
            let css = fs::read_to_string(&asset_path).unwrap_or_else(|err| {
                panic!(
                    "failed to read auto-discovered stylesheet {rel} ({}): {err}",
                    asset_path.display()
                );
            });
            deferred_css.push_str(&minify_css(&css));
        }
    }
    for rel in discover_frontend_assets(frontend_root, "i18n", ".json") {
        let asset_path = frontend_root.join(&rel);
        let raw_json = fs::read_to_string(&asset_path).unwrap_or_else(|err| {
            panic!(
                "failed to read auto-discovered i18n bundle {rel} ({}): {err}",
                asset_path.display()
            );
        });
        let trimmed_json = raw_json.trim();
        if !trimmed_json.is_empty() {
            let escaped = trimmed_json.replace("</script>", "<\\/script>");
            deferred_js.push_str("window.SykiI18n&&window.SykiI18n.mergeTranslations(");
            deferred_js.push_str(&escaped);
            deferred_js.push_str(");\n");
        }
    }
    for rel in discover_frontend_assets(frontend_root, "js/features", ".js") {
        let url_path = format!("/{rel}");
        if inlined_urls.insert(url_path) {
            let asset_path = frontend_root.join(&rel);
            let js = fs::read_to_string(&asset_path).unwrap_or_else(|err| {
                panic!(
                    "failed to read auto-discovered feature script {rel} ({}): {err}",
                    asset_path.display()
                );
            });
            deferred_js.push_str(&minify_js(&js));
            deferred_js.push_str(";\n");
        }
    }

    let deferred_css_hint = if deferred_css.is_empty() {
        ""
    } else {
        "window.__bootDeferredCSS=\"/__boot_deferred.css\";\n"
    };
    let deferred_js_hint = if deferred_js.is_empty() {
        String::new()
    } else {
        let deferred_hash = fnv1a_hex(deferred_js.as_bytes());
        format!("window.__bootDeferredURL=\"/__boot_deferred.js?v={deferred_hash}\";\n")
    };
    let boot_bundle_js = format!("{deferred_css_hint}{deferred_js_hint}{bundled_js}");
    let bundle_hash = fnv1a_hex(boot_bundle_js.as_bytes());
    let style_tag = if chrome_css.is_empty() {
        format!(
            "<style id=\"syki-boot-css\">{}</style>\n",
            bundled_css.replace("</style>", "<\\/style>")
        )
    } else {
        format!(
            "<style id=\"syki-boot-css\">{}</style>\n<style id=\"syki-chrome-css\" media=\"screen\">{}</style>\n",
            bundled_css.replace("</style>", "<\\/style>"),
            chrome_css.replace("</style>", "<\\/style>")
        )
    };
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
        boot_head_js: boot_head_js.into_bytes(),
        boot_bundle_js: boot_bundle_js.into_bytes(),
        deferred_js: deferred_js.into_bytes(),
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

    for rel in discover_frontend_assets(frontend_root, "i18n", ".json") {
        let url_path = format!("/{rel}");
        let path = frontend_root.join(&rel);
        if path.is_file() && seen_urls.insert(url_path.clone()) {
            out.push((url_path, mime_for_path(&path), clean_abs_path(&path)));
        }
    }

    out
}

fn is_valid_rust_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn generate_rpc_domains(manifest_dir: &Path, out_dir: &Path) {
    let domains_dir = manifest_dir.join("src/rpc_dispatch/domains");
    println!("cargo:rerun-if-changed={}", domains_dir.display());
    let mut modules: Vec<(String, String)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&domains_dir) {
        for entry in entries {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(file_name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if file_name.starts_with('.') || file_name == "mod.rs" || !file_name.ends_with(".rs") {
                continue;
            }
            let mod_name = file_name.trim_end_matches(".rs").to_string();
            if !is_valid_rust_ident(&mod_name) {
                panic!("invalid RPC domain module filename: {file_name:?}");
            }
            println!("cargo:rerun-if-changed={}", path.display());
            modules.push((mod_name, clean_abs_path(&path)));
        }
    }
    modules.sort_by(|a, b| a.0.cmp(&b.0));

    let dest = out_dir.join("rpc_domains.rs");
    let mut file = fs::File::create(&dest).expect("create rpc_domains.rs");
    for (mod_name, abs_path) in &modules {
        assert!(
            !abs_path.contains('"'),
            "unexpected quote in RPC domain path: {abs_path}"
        );
        writeln!(file, "#[path = r#\"{abs_path}\"#]").unwrap();
        writeln!(file, "mod {mod_name};").unwrap();
    }
    writeln!(file).unwrap();
    writeln!(
        file,
        "pub(super) const DOMAIN_ROUTE_TABLES: &[&[RpcRoute]] = &["
    )
    .unwrap();
    for (mod_name, _) in &modules {
        writeln!(file, "    {mod_name}::ROUTES,").unwrap();
    }
    writeln!(file, "];").unwrap();
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    generate_rpc_domains(&manifest_dir, &out_dir);

    let raw_frontend = manifest_dir.join("../../frontend");
    let frontend_root = fs::canonicalize(&raw_frontend).unwrap_or(raw_frontend);

    let bundled = build_bundled_assets(&frontend_root);
    let mut entries = collect_manifest_assets(&frontend_root, &bundled.inlined_urls);
    entries.push((
        "/index.html".to_string(),
        "text/html; charset=utf-8",
        String::new(),
    ));
    if !bundled.boot_head_js.is_empty() {
        entries.push((
            "/__boot_head.js".to_string(),
            "application/javascript; charset=utf-8",
            String::new(),
        ));
    }
    if !bundled.boot_bundle_js.is_empty() {
        entries.push((
            "/__boot_bundle.js".to_string(),
            "application/javascript; charset=utf-8",
            String::new(),
        ));
    }
    if !bundled.deferred_js.is_empty() {
        entries.push((
            "/__boot_deferred.js".to_string(),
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
    let compressed_dir = out_dir.join("lzma_assets");
    fs::create_dir_all(&compressed_dir).expect("create lzma_assets dir");

    let dest = out_dir.join("embedded_assets.rs");
    let mut file = fs::File::create(&dest).expect("create embedded_assets.rs");

    writeln!(
        file,
        "static EMBEDDED_ASSETS: &[(&str, &str, bool, &[u8])] = &["
    )
    .unwrap();
    const MIN_LZMA_DICT_SIZE: u32 = 4 * 1024;
    const MAX_LZMA_DICT_SIZE: u32 = 8 * 1024 * 1024;
    // Preload hooks are injected synchronously on the WebView2 preload critical path
    // ahead of webview.Navigate. Keep them uncompressed so they never contend on
    // `lzma_decode_lock` while background prewarm decompresses `/__boot_bundle.js`.
    const UNCOMPRESSED_PRELOAD_HOOK_PATHS: [&str; 2] = ["/__boot_head.js", "/js/boot_look.js"];
    let clamped_dict_size = |raw_len: usize| -> u32 {
        let clamped =
            raw_len.clamp(MIN_LZMA_DICT_SIZE as usize, MAX_LZMA_DICT_SIZE as usize) as u32;
        clamped
            .next_power_of_two()
            .clamp(MIN_LZMA_DICT_SIZE, MAX_LZMA_DICT_SIZE)
    };
    let base_lzma_opts = LzmaOptions::with_preset(6);
    let mut emit_asset = |idx: usize,
                          url_path: &str,
                          mime: &str,
                          raw_bytes: &[u8],
                          fallback_path: Option<&str>| {
        let skip_compression = UNCOMPRESSED_PRELOAD_HOOK_PATHS.contains(&url_path);
        let compressed = if skip_compression {
            None
        } else {
            let mut lzma_opts = base_lzma_opts.clone();
            lzma_opts.dict_size = clamped_dict_size(raw_bytes.len());
            let mut buf = Vec::new();
            {
                let mut encoder =
                    LzmaWriter::new_use_header(&mut buf, &lzma_opts, Some(raw_bytes.len() as u64))
                        .expect("lzma init");
                encoder.write_all(raw_bytes).expect("lzma encode");
                encoder.finish().expect("lzma finish");
            }
            (buf.len() + 32 < raw_bytes.len()).then_some(buf)
        };

        if let Some(compressed) = compressed {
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
        if url_path == "/__boot_head.js" {
            emit_asset(next_idx, &url_path, mime, &bundled.boot_head_js, None);
            next_idx += 1;
            continue;
        }
        if url_path == "/__boot_bundle.js" {
            emit_asset(next_idx, &url_path, mime, &bundled.boot_bundle_js, None);
            next_idx += 1;
            continue;
        }
        if url_path == "/__boot_deferred.js" {
            emit_asset(next_idx, &url_path, mime, &bundled.deferred_js, None);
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
                let minified = minify_js(src);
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
