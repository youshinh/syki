//! Shared extension-to-MIME lookup helpers used by desktop asset servers.

use std::path::Path;

/// Maps a file extension (without leading dot, ASCII case-insensitive) to its
/// canonical MIME type, returning `None` for unrecognized extensions.
pub fn mime_type_for_extension(ext: &str) -> Option<&'static str> {
    if ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm") {
        Some("text/html; charset=utf-8")
    } else if ext.eq_ignore_ascii_case("js") || ext.eq_ignore_ascii_case("mjs") {
        Some("text/javascript; charset=utf-8")
    } else if ext.eq_ignore_ascii_case("css") {
        Some("text/css; charset=utf-8")
    } else if ext.eq_ignore_ascii_case("json") {
        Some("application/json; charset=utf-8")
    } else if ext.eq_ignore_ascii_case("svg") {
        Some("image/svg+xml")
    } else if ext.eq_ignore_ascii_case("png") {
        Some("image/png")
    } else if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        Some("image/jpeg")
    } else if ext.eq_ignore_ascii_case("webp") {
        Some("image/webp")
    } else if ext.eq_ignore_ascii_case("gif") {
        Some("image/gif")
    } else if ext.eq_ignore_ascii_case("ico") {
        Some("image/x-icon")
    } else if ext.eq_ignore_ascii_case("woff2") {
        Some("font/woff2")
    } else if ext.eq_ignore_ascii_case("woff") {
        Some("font/woff")
    } else if ext.eq_ignore_ascii_case("ttf") {
        Some("font/ttf")
    } else if ext.eq_ignore_ascii_case("wasm") {
        Some("application/wasm")
    } else if ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("md") {
        Some("text/plain; charset=utf-8")
    } else {
        None
    }
}

/// Maps a file path to its MIME type, falling back to
/// `"application/octet-stream"` when the extension is missing or unknown.
pub fn mime_type_for_path(path: &Path) -> &'static str {
    path.extension()
        .and_then(|e| e.to_str())
        .and_then(mime_type_for_extension)
        .unwrap_or("application/octet-stream")
}

/// Strict MIME allowlist for extension/plugin static assets served by
/// `ext_store`. Only `css`, `js`, `json`, `svg`, `png`, and `woff2` are
/// permitted; `js` preserves `"application/javascript; charset=utf-8"` for
/// backwards compatibility with existing extension host contracts.
pub fn extension_asset_mime(filename: &str) -> Option<&'static str> {
    let ext = Path::new(filename).extension().and_then(|e| e.to_str())?;
    if ext.eq_ignore_ascii_case("js") {
        Some("application/javascript; charset=utf-8")
    } else if ext.eq_ignore_ascii_case("css")
        || ext.eq_ignore_ascii_case("json")
        || ext.eq_ignore_ascii_case("svg")
        || ext.eq_ignore_ascii_case("png")
        || ext.eq_ignore_ascii_case("woff2")
    {
        mime_type_for_extension(ext)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_type_for_path_maps_known_extensions_case_insensitively() {
        assert_eq!(
            mime_type_for_path(Path::new("index.HTML")),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("app.js")),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("mod.mjs")),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("style.css")),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("data.json")),
            "application/json; charset=utf-8"
        );
        assert_eq!(mime_type_for_path(Path::new("icon.svg")), "image/svg+xml");
        assert_eq!(mime_type_for_path(Path::new("pic.PNG")), "image/png");
        assert_eq!(mime_type_for_path(Path::new("photo.jpg")), "image/jpeg");
        assert_eq!(mime_type_for_path(Path::new("photo.jpeg")), "image/jpeg");
        assert_eq!(mime_type_for_path(Path::new("anim.webp")), "image/webp");
        assert_eq!(mime_type_for_path(Path::new("anim.gif")), "image/gif");
        assert_eq!(mime_type_for_path(Path::new("app.ico")), "image/x-icon");
        assert_eq!(mime_type_for_path(Path::new("font.woff2")), "font/woff2");
        assert_eq!(mime_type_for_path(Path::new("font.woff")), "font/woff");
        assert_eq!(mime_type_for_path(Path::new("font.ttf")), "font/ttf");
        assert_eq!(
            mime_type_for_path(Path::new("mod.wasm")),
            "application/wasm"
        );
        assert_eq!(
            mime_type_for_path(Path::new("note.md")),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("readme.txt")),
            "text/plain; charset=utf-8"
        );
    }

    #[test]
    fn mime_type_for_path_falls_back_to_octet_stream() {
        assert_eq!(
            mime_type_for_path(Path::new("archive.bin")),
            "application/octet-stream"
        );
        assert_eq!(
            mime_type_for_path(Path::new("no_extension")),
            "application/octet-stream"
        );
    }

    #[test]
    fn extension_asset_mime_enforces_allowlist() {
        assert_eq!(
            extension_asset_mime("plugin.js"),
            Some("application/javascript; charset=utf-8")
        );
        assert_eq!(
            extension_asset_mime("theme.CSS"),
            Some("text/css; charset=utf-8")
        );
        assert_eq!(
            extension_asset_mime("manifest.json"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(extension_asset_mime("logo.svg"), Some("image/svg+xml"));
        assert_eq!(extension_asset_mime("icon.png"), Some("image/png"));
        assert_eq!(extension_asset_mime("ui.woff2"), Some("font/woff2"));
        assert_eq!(extension_asset_mime("index.html"), None);
        assert_eq!(extension_asset_mime("evil.exe"), None);
        assert_eq!(extension_asset_mime("noext"), None);
    }
}
