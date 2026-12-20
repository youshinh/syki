//! Zero-dependency CSS minifier shared between `build.rs` and unit tests.
//!
//! Strips block comments, newlines, redundant whitespace, whitespace around
//! `{`, `}`, `:`, `;`, `,`, and trailing semicolons before `}`, while preserving
//! quoted strings, `url(...)`, `calc()` operator spacing, `@media`/`@supports`
//! combinator spacing, and descendant pseudo-class selectors (`#bar :where(...)`).

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0c)
}

fn ends_with_no_space_after(out: &str) -> bool {
    matches!(
        out.as_bytes().last(),
        Some(b'{' | b'}' | b';' | b',' | b':')
    )
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 0x80
}

fn starts_nested_at_rule(src: &[u8], at_idx: usize) -> bool {
    let rest = &src[at_idx + 1..];
    let end = rest
        .iter()
        .position(|&b| !is_ident_byte(b))
        .unwrap_or(rest.len());
    let kw = &rest[..end];
    kw.eq_ignore_ascii_case(b"media")
        || kw.eq_ignore_ascii_case(b"supports")
        || kw.eq_ignore_ascii_case(b"keyframes")
        || kw.eq_ignore_ascii_case(b"-webkit-keyframes")
        || kw.eq_ignore_ascii_case(b"layer")
        || kw.eq_ignore_ascii_case(b"container")
        || kw.eq_ignore_ascii_case(b"document")
        || kw.eq_ignore_ascii_case(b"scope")
        || kw.eq_ignore_ascii_case(b"starting-style")
}

fn starts_url_call(src: &[u8], i: usize) -> bool {
    if i + 4 > src.len() {
        return false;
    }
    if i > 0 && is_ident_byte(src[i - 1]) {
        return false;
    }
    src[i..i + 4].eq_ignore_ascii_case(b"url(")
}

pub fn minify_css(src: &str) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut pending_ws = false;
    // true = declaration block (`{ prop: val }`), false = nested rule container (`@media { ... }`)
    let mut block_stack: Vec<bool> = Vec::new();
    let mut stmt_started = false;
    let mut stmt_is_nested_at_rule = false;

    while i < len {
        let b = bytes[i];

        // 1. Block comments: /* ... */
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            } else {
                i = len;
            }
            pending_ws = true;
            continue;
        }

        // 2. Whitespace
        if is_ws(b) {
            pending_ws = true;
            i += 1;
            continue;
        }

        // 3. Quoted string literals ('...' or "...")
        if b == b'"' || b == b'\'' {
            if pending_ws && !out.is_empty() && !ends_with_no_space_after(&out) {
                out.push(' ');
            }
            pending_ws = false;
            stmt_started = true;
            let quote = b;
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(&src[start..i]);
            continue;
        }

        // 4. url(...) preserves unquoted URLs verbatim (e.g. data:image/svg+xml,...)
        if starts_url_call(bytes, i) {
            if pending_ws && !out.is_empty() && !ends_with_no_space_after(&out) {
                out.push(' ');
            }
            pending_ws = false;
            stmt_started = true;
            out.push_str(&src[i..i + 4]);
            i += 4;
            while i < len && is_ws(bytes[i]) {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                let qstart = i;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == quote {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                out.push_str(&src[qstart..i]);
                while i < len && is_ws(bytes[i]) {
                    i += 1;
                }
                if i < len && bytes[i] == b')' {
                    out.push(')');
                    i += 1;
                }
            } else {
                let ustart = i;
                while i < len && bytes[i] != b')' {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    i += 1;
                }
                let trimmed = src[ustart..i].trim_end();
                out.push_str(trimmed);
                if i < len && bytes[i] == b')' {
                    out.push(')');
                    i += 1;
                }
            }
            continue;
        }

        // 5. Punctuation with whitespace stripping
        match b {
            b'{' => {
                pending_ws = false;
                out.push('{');
                block_stack.push(!stmt_is_nested_at_rule);
                stmt_started = false;
                stmt_is_nested_at_rule = false;
                i += 1;
                continue;
            }
            b'}' => {
                pending_ws = false;
                if out.ends_with(';') {
                    out.pop();
                }
                out.push('}');
                block_stack.pop();
                stmt_started = false;
                stmt_is_nested_at_rule = false;
                i += 1;
                continue;
            }
            b';' => {
                pending_ws = false;
                out.push(';');
                stmt_started = false;
                stmt_is_nested_at_rule = false;
                i += 1;
                continue;
            }
            b',' => {
                pending_ws = false;
                out.push(',');
                i += 1;
                continue;
            }
            b':' => {
                let in_decl = block_stack.last().copied().unwrap_or(false);
                if !in_decl && pending_ws && !out.is_empty() && !ends_with_no_space_after(&out) {
                    out.push(' ');
                }
                pending_ws = false;
                stmt_started = true;
                out.push(':');
                i += 1;
                continue;
            }
            _ => {}
        }

        // 6. Regular token bytes (including UTF-8 sequences)
        if pending_ws && !out.is_empty() && !ends_with_no_space_after(&out) {
            out.push(' ');
        }
        pending_ws = false;

        if !stmt_started {
            stmt_started = true;
            if b == b'@' {
                stmt_is_nested_at_rule = starts_nested_at_rule(bytes, i);
            }
        }

        let ch = src[i..].chars().next().expect("valid utf-8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

#[cfg(test)]
mod tests {
    use super::minify_css;

    #[test]
    fn strips_comments_newlines_and_punctuation_whitespace() {
        let src = r#"
/* Header comment */
.card, .panel {
  color : var(--text-main);
  padding: 8px /* inline */ 12px;
  margin: 0;
}
"#;
        assert_eq!(
            minify_css(src),
            ".card,.panel{color:var(--text-main);padding:8px 12px;margin:0}"
        );
    }

    #[test]
    fn preserves_quoted_strings_and_escapes() {
        let src = r#"
.badge::before {
  content: "/* keep */ a : b ; { c } \"escaped\"";
  font-family: 'Segoe UI', "Noto Sans JP", sans-serif;
}
"#;
        assert_eq!(
            minify_css(src),
            r#".badge::before{content:"/* keep */ a : b ; { c } \"escaped\"";font-family:'Segoe UI',"Noto Sans JP",sans-serif}"#
        );
    }

    #[test]
    fn preserves_calc_operator_spacing() {
        let src = r#"
.panel {
  width: min(var(--panel-width, 560px), calc(100% - 32px));
  top: calc(var(--ov-inset-top, var(--ov-top)) + var(--target-min) + 12px);
}
"#;
        assert_eq!(
            minify_css(src),
            ".panel{width:min(var(--panel-width,560px),calc(100% - 32px));top:calc(var(--ov-inset-top,var(--ov-top)) + var(--target-min) + 12px)}"
        );
    }

    #[test]
    fn preserves_media_and_supports_combinators_and_descendant_pseudo_selectors() {
        let src = r#"
@media screen and (max-width: 520px) {
  #status-bar :where(.clickable-badge:not(.active))::before {
    border-color: transparent;
  }
}
@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {
  body[data-bars="glass"] #header {
    --bar-a: 0.55;
  }
}
"#;
        assert_eq!(
            minify_css(src),
            r#"@media screen and (max-width:520px){#status-bar :where(.clickable-badge:not(.active))::before{border-color:transparent}}@supports ((-webkit-backdrop-filter:blur(1px)) or (backdrop-filter:blur(1px))){body[data-bars="glass"] #header{--bar-a:0.55}}"#
        );
    }

    #[test]
    fn preserves_url_literals_and_drops_trailing_semicolons() {
        let src = r#"
.icon {
  background-image: url( data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"/> );
  background-repeat: no-repeat;
}
"#;
        assert_eq!(
            minify_css(src),
            r#".icon{background-image:url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"/>);background-repeat:no-repeat}"#
        );
    }
}
