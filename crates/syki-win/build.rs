use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use flate2::write::GzEncoder;
use flate2::Compression;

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

fn should_skip(name: &str) -> bool {
    name.ends_with("_test.js") || name == ".DS_Store" || name == "Thumbs.db"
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

fn minify_js_safe(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut in_block_comment = false;
    for raw_line in src.lines() {
        let t = raw_line.trim();
        if t.is_empty() {
            continue;
        }
        if in_block_comment {
            if let Some(end) = t.find("*/") {
                in_block_comment = false;
                let rest = t[end + 2..].trim();
                if !rest.is_empty() && !rest.starts_with("//") {
                    out.push_str(&rest.replace("</script>", "<\\/script>"));
                    out.push('\n');
                }
            }
            continue;
        }
        if t.starts_with("//") {
            continue;
        }
        if let Some(after_open) = t.strip_prefix("/*") {
            if let Some(end) = after_open.find("*/") {
                let rest = after_open[end + 2..].trim();
                if !rest.is_empty() && !rest.starts_with("//") {
                    out.push_str(&rest.replace("</script>", "<\\/script>"));
                    out.push('\n');
                }
            } else {
                in_block_comment = true;
            }
            continue;
        }
        if t.contains("</script>") {
            out.push_str(&t.replace("</script>", "<\\/script>"));
        } else {
            out.push_str(t);
        }
        out.push('\n');
    }
    out
}

// Scripts in <body> that must execute synchronously in-place before first paint (not deferred).
const SYNC_BODY_BOOT_JS: &[&str] = &["js/boot_look.js"];

const DEFERRED_BOOT_CSS: &[&str] = &["css/panels.css", "css/modals.css"];

// Preserved as standalone embedded assets even when bundled into /__boot_bundle.js
// because unit tests (assets::tests::backend_proxy_with_query_resolves_and_tests_are_excluded)
// assert direct resolution.
const KEEP_STANDALONE_BUNDLED_URLS: &[&str] = &["/js/backend_proxy.js"];

struct BundledAssets {
    index_html: Vec<u8>,
    boot_head_js: Vec<u8>,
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

fn build_bundled_assets(frontend_root: &Path) -> Option<BundledAssets> {
    let index_path = frontend_root.join("index.html");
    let raw_html = fs::read_to_string(&index_path).ok()?;

    let mut bundled_css = String::with_capacity(64 * 1024);
    let mut deferred_css = String::with_capacity(32 * 1024);
    let mut boot_head_js = String::with_capacity(8 * 1024);
    let mut bundled_js = String::with_capacity(1024 * 1024);
    let mut out_html = String::with_capacity(raw_html.len());
    let mut css_slot_inserted = false;
    let mut head_js_slot_inserted = false;
    let mut js_slot_inserted = false;
    let mut in_head = true;
    let mut inlined_urls = HashSet::new();

    let mut boot_look_tag_url: Option<String> = None;

    for line in raw_html.lines() {
        let trimmed = line.trim();
        if trimmed.contains("</head>") {
            in_head = false;
        }
        if trimmed.starts_with("<link ") && trimmed.contains("rel=\"stylesheet\"") {
            if let Some(rel) = extract_attr_href_or_src(trimmed, "href") {
                if rel.starts_with("css/") {
                    if let Ok(css) = fs::read_to_string(frontend_root.join(&rel)) {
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
        }

        if trimmed.starts_with("<script src=\"js/") && trimmed.ends_with("</script>") {
            if let Some(rel) = extract_attr_href_or_src(trimmed, "src") {
                if let Ok(js) = fs::read_to_string(frontend_root.join(&rel)) {
                    if in_head {
                        // Bundle <head> scripts into an external synchronous /__boot_head.js asset
                        // so strict CSP (no 'unsafe-inline') allows them without extra round-trips.
                        inlined_urls.insert(format!("/{rel}"));
                        boot_head_js.push_str(&minify_js_safe(&js));
                        boot_head_js.push_str(";\n");
                        if !head_js_slot_inserted {
                            out_html.push_str("  <!--SYKI_BUNDLED_HEAD_JS-->\n");
                            head_js_slot_inserted = true;
                        }
                        continue;
                    }
                    if SYNC_BODY_BOOT_JS.contains(&rel.as_str()) {
                        let hash = fnv1a_hex(js.as_bytes());
                        let url = format!("/{rel}?v={hash}");
                        boot_look_tag_url = Some(url.clone());
                        out_html.push_str(&format!("<script src=\"{url}\"></script>\n"));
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

    let head_js_hash = fnv1a_hex(boot_head_js.as_bytes());
    let deferred_css_hint = if deferred_css.is_empty() {
        ""
    } else {
        "window.__bootDeferredCSS=\"/__boot_deferred.css\";\n"
    };
    let boot_bundle_js = format!("{deferred_css_hint}{bundled_js}");
    let bundle_hash = fnv1a_hex(boot_bundle_js.as_bytes());
    let style_tag = format!(
        "<style>{}</style>\n",
        bundled_css.replace("</style>", "<\\/style>")
    );
    let head_script_tag = if boot_head_js.is_empty() {
        String::new()
    } else {
        format!("<script src=\"/__boot_head.js?v={head_js_hash}\"></script>\n")
    };
    let head_preload = if boot_head_js.is_empty() {
        String::new()
    } else {
        format!("<link rel=\"preload\" as=\"script\" fetchpriority=\"high\" href=\"/__boot_head.js?v={head_js_hash}\">\n")
    };
    let look_preload = match &boot_look_tag_url {
        Some(url) => format!("<link rel=\"preload\" as=\"script\" href=\"{url}\">\n"),
        None => String::new(),
    };
    let script_tag = format!(
        "<meta charset=\"UTF-8\">\n{head_preload}{look_preload}<link rel=\"preload\" as=\"script\" fetchpriority=\"high\" href=\"/__boot_bundle.js?v={bundle_hash}\">\n<script defer fetchpriority=\"high\" src=\"/__boot_bundle.js?v={bundle_hash}\"></script>\n"
    );
    let final_html = out_html
        .replace("<meta charset=\"UTF-8\">\n", &script_tag)
        .replace(
            "<link rel=\"icon\" type=\"image/png\" href=\"app.png\">\n",
            "",
        )
        .replace("<link rel=\"shortcut icon\" href=\"app.png\">\n", "")
        .replace("  <!--SYKI_BUNDLED_CSS-->\n", &style_tag)
        .replace("  <!--SYKI_BUNDLED_HEAD_JS-->\n", &head_script_tag)
        .replace("  <!--SYKI_BUNDLED_JS-->\n", "");
    Some(BundledAssets {
        index_html: final_html.into_bytes(),
        boot_head_js: boot_head_js.into_bytes(),
        boot_bundle_js: boot_bundle_js.into_bytes(),
        deferred_css: deferred_css.into_bytes(),
        inlined_urls,
    })
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, &'static str, String)>) {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(err) => panic!("failed to read frontend dir {}: {err}", dir.display()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if should_skip(&file_name) {
            continue;
        }
        if path.is_dir() {
            collect_files(root, &path, out);
            continue;
        }
        if !path.is_file() {
            continue;
        }
        println!("cargo:rerun-if-changed={}", path.display());
        let rel = path
            .strip_prefix(root)
            .expect("asset inside frontend root")
            .to_string_lossy()
            .replace('\\', "/");
        let url_path = format!("/{rel}");
        let abs = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        let abs_str = abs.to_string_lossy();
        let clean_abs = abs_str
            .strip_prefix(r"\\?\")
            .unwrap_or(&abs_str)
            .to_string();
        out.push((url_path, mime_for_path(&path), clean_abs));
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let raw_frontend = manifest_dir.join("../../frontend");
    let frontend_root = fs::canonicalize(&raw_frontend).unwrap_or(raw_frontend);
    println!("cargo:rerun-if-changed={}", frontend_root.display());

    let mut entries = Vec::new();
    collect_files(&frontend_root, &frontend_root, &mut entries);
    let bundled = build_bundled_assets(&frontend_root);
    if let Some(ref b) = bundled {
        if !b.boot_head_js.is_empty() {
            entries.push((
                "/__boot_head.js".to_string(),
                "application/javascript; charset=utf-8",
                String::new(),
            ));
        }
        if !b.boot_bundle_js.is_empty() {
            entries.push((
                "/__boot_bundle.js".to_string(),
                "application/javascript; charset=utf-8",
                String::new(),
            ));
        }
        if !b.deferred_css.is_empty() {
            entries.push((
                "/__boot_deferred.css".to_string(),
                "text/css; charset=utf-8",
                String::new(),
            ));
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let gz_dir = out_dir.join("gz_assets");
    fs::create_dir_all(&gz_dir).expect("create gz_assets dir");

    let dest = out_dir.join("embedded_assets.rs");
    let mut file = fs::File::create(&dest).expect("create embedded_assets.rs");

    writeln!(
        file,
        "static EMBEDDED_ASSETS: &[(&str, &str, bool, &[u8])] = &["
    )
    .unwrap();
    let mut emit_asset =
        |idx: usize, url_path: &str, mime: &str, raw_bytes: &[u8], fallback_path: Option<&str>| {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
            encoder.write_all(raw_bytes).expect("gzip encode");
            let gz_bytes = encoder.finish().expect("gzip finish");

            if gz_bytes.len() + 32 < raw_bytes.len() || fallback_path.is_none() {
                let gz_path = gz_dir.join(format!("asset_{idx}.gz"));
                fs::write(&gz_path, &gz_bytes).expect("write compressed asset");
                let gz_str = gz_path.to_string_lossy();
                let clean_gz = gz_str.strip_prefix(r"\\?\").unwrap_or(&gz_str);
                writeln!(
                    file,
                    "    ({url_path:?}, {mime:?}, true, include_bytes!(r#\"{clean_gz}\"#)),"
                )
                .unwrap();
            } else if let Some(abs_path) = fallback_path {
                writeln!(
                    file,
                    "    ({url_path:?}, {mime:?}, false, include_bytes!(r#\"{abs_path}\"#)),"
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
            if let Some(ref b) = bundled {
                emit_asset(next_idx, &url_path, mime, &b.index_html, None);
                next_idx += 1;
                continue;
            }
        }
        if url_path == "/__boot_head.js" {
            if let Some(ref b) = bundled {
                emit_asset(next_idx, &url_path, mime, &b.boot_head_js, None);
                next_idx += 1;
                continue;
            }
        }
        if url_path == "/__boot_bundle.js" {
            if let Some(ref b) = bundled {
                emit_asset(next_idx, &url_path, mime, &b.boot_bundle_js, None);
                next_idx += 1;
                continue;
            }
        }
        if url_path == "/__boot_deferred.css" {
            if let Some(ref b) = bundled {
                emit_asset(next_idx, &url_path, mime, &b.deferred_css, None);
                next_idx += 1;
                continue;
            }
        }
        if let Some(ref b) = bundled {
            if b.inlined_urls.contains(&url_path)
                && !KEEP_STANDALONE_BUNDLED_URLS.contains(&url_path.as_str())
            {
                continue;
            }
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
