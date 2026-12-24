//! Zero-dependency Markdown-to-plain-text stripper for clean `.txt` export.
//!
//! Transforms Markdown notes into readable plain text by removing Markdown
//! formatting markers, HTML comments, and Syki `_history_` anchor links while
//! preserving paragraph spacing, line breaks, list readability, table cell
//! text, and fenced code block contents.

/// Converts Markdown text into clean, readable plain text.
pub fn strip_markdown(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }

    // Normalize CRLF / lone CR to LF so block and fence detection is uniform.
    let normalized = normalize_line_endings(input);

    // Pass 1: Remove HTML comments outside fenced code blocks and inline code spans.
    let without_comments = strip_html_comments(&normalized);

    // Pass 2: Walk lines with fence awareness, removing Syki `_history_` links,
    // reference link definitions, thematic breaks, Setext underlines, table
    // separators, and stripping block/inline Markdown syntax.
    let lines: Vec<&str> = without_comments.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut fence: Option<(char, usize)> = None;
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];

        // Inside a fenced code block: preserve content verbatim until closing fence.
        if let Some((fch, flen)) = fence {
            if is_closing_fence(line, fch, flen) {
                fence = None;
            } else {
                out.push(line.to_string());
            }
            i += 1;
            continue;
        }

        // Opening fenced code block: omit fence delimiter line.
        if let Some((fch, flen)) = parse_opening_fence(line) {
            fence = Some((fch, flen));
            i += 1;
            continue;
        }

        // Strip Syki `_history_` links outside inline code spans.
        let line_cow = strip_history_links_in_line(line);
        let Some(working) = line_cow else {
            // Line consisted solely of a Syki history link -> omit line.
            i += 1;
            continue;
        };

        // Omit link reference definitions like `[id]: https://example.com "title"`.
        if is_link_reference_definition(&working) {
            i += 1;
            continue;
        }

        // GFM pipe table: header row followed by alignment separator row.
        if i + 1 < lines.len()
            && working.contains('|')
            && is_table_separator(lines[i + 1])
            && !is_blank(&working)
        {
            out.push(format_table_row(&working));
            i += 2; // Skip separator row.
            while i < lines.len() {
                let row = lines[i];
                if is_blank(row) || parse_opening_fence(row).is_some() || !row.contains('|') {
                    break;
                }
                if let Some(row_clean) = strip_history_links_in_line(row) {
                    if !is_table_separator(&row_clean) {
                        out.push(format_table_row(&row_clean));
                    }
                }
                i += 1;
            }
            continue;
        }

        // Setext heading: non-special paragraph line followed by `===` or `---`.
        if i + 1 < lines.len() && is_setext_candidate(&working) && is_setext_underline(lines[i + 1])
        {
            out.push(strip_inline(&working).trim().to_string());
            i += 2; // Consume underline.
            continue;
        }

        // Thematic break (`---`, `***`, `___`): omit line.
        if is_thematic_break(&working) {
            i += 1;
            continue;
        }

        out.push(strip_block_and_inline(&working));
        i += 1;
    }

    collapse_excess_blank_lines(&out)
}

fn normalize_line_endings(s: &str) -> String {
    if !s.contains('\r') {
        return s.to_string();
    }
    s.replace("\r\n", "\n").replace('\r', "\n")
}

fn is_blank(s: &str) -> bool {
    s.bytes().all(|b| b == b' ' || b == b'\t')
}

/// Parses an opening fenced code block delimiter: up to 3 leading spaces,
/// 3+ backticks or tildes. Backtick fences cannot contain backticks in the info string.
fn parse_opening_fence(line: &str) -> Option<(char, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    let ch = bytes[i];
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let start = i;
    while i < bytes.len() && bytes[i] == ch {
        i += 1;
    }
    let len = i - start;
    if len < 3 {
        return None;
    }
    let rest = &line[i..];
    if ch == b'`' && rest.contains('`') {
        return None;
    }
    Some((ch as char, len))
}

fn is_closing_fence(line: &str, open_ch: char, open_len: usize) -> bool {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    let target = open_ch as u8;
    let start = i;
    while i < bytes.len() && bytes[i] == target {
        i += 1;
    }
    let len = i - start;
    len >= open_len && bytes[i..].iter().all(|&b| b == b' ' || b == b'\t')
}

/// Removes HTML comments (`<!-- ... -->`) outside fenced code blocks and inline code spans.
/// Matches `frontend/js/html_comments.js` non-nesting and backtick-span rules, except all
/// comments (including internal `<!-- syki:... -->` markers) are removed for plain text export.
fn strip_html_comments(text: &str) -> String {
    if !text.contains("<!--") {
        return text.to_string();
    }

    let ranges = find_html_comment_ranges(text);
    if ranges.is_empty() {
        return text.to_string();
    }

    struct OutLine {
        text: String,
        touched: bool,
    }

    let mut lines: Vec<OutLine> = Vec::new();
    let mut cur = OutLine {
        text: String::new(),
        touched: false,
    };

    let append = |slice: &str, lines: &mut Vec<OutLine>, cur: &mut OutLine| {
        let mut parts = slice.split('\n');
        if let Some(first) = parts.next() {
            cur.text.push_str(first);
        }
        for part in parts {
            lines.push(std::mem::replace(
                cur,
                OutLine {
                    text: part.to_string(),
                    touched: false,
                },
            ));
        }
    };

    let mut pos = 0;
    for (start, end) in ranges {
        append(&text[pos..start], &mut lines, &mut cur);
        cur.touched = true;
        pos = end;
    }
    append(&text[pos..], &mut lines, &mut cur);
    lines.push(cur);

    let mut result = String::with_capacity(text.len());
    let mut first_emitted = true;
    for line in &lines {
        if line.touched && line.text.chars().all(|c| c.is_whitespace() || c == '>') {
            continue;
        }
        if !first_emitted {
            result.push('\n');
        }
        first_emitted = false;
        result.push_str(&line.text);
    }
    result
}

fn find_html_comment_ranges(text: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut next = match text.find("<!--") {
        Some(idx) => idx,
        None => return ranges,
    };

    let has_fences = text.contains("```") || text.contains("~~~");
    let mut open_fence: Option<(char, usize)> = None;
    let mut ls = 0;

    while ls < n {
        if next < ls {
            next = match text[ls..].find("<!--") {
                Some(rel) => ls + rel,
                None => break,
            };
        }
        let mut le = text[ls..].find('\n').map_or(n, |rel| ls + rel);
        if has_fences {
            let line = &text[ls..le];
            if let Some((fch, flen)) = open_fence {
                if is_closing_fence(line, fch, flen) {
                    open_fence = None;
                }
                ls = (le + 1).min(n);
                continue;
            }
            if let Some(f) = parse_opening_fence(line) {
                open_fence = Some(f);
                ls = (le + 1).min(n);
                continue;
            }
        }

        let mut scan_from = ls;
        while next < le {
            let p = next;
            if let Some(code_end) = code_span_covering(text, &mut scan_from, p, le) {
                next = match text[code_end..].find("<!--") {
                    Some(rel) => code_end + rel,
                    None => n,
                };
                continue;
            }
            let close_rel = match text[p + 2..].find("-->") {
                Some(rel) => rel,
                None => return ranges, // Unclosed `<!--` is not a comment.
            };
            let end = p + 2 + close_rel + 3;
            ranges.push((p, end));
            next = match text[end..].find("<!--") {
                Some(rel) => end + rel,
                None => n,
            };
            if end > le {
                le = text[end..].find('\n').map_or(n, |rel| end + rel);
            }
            scan_from = end;
        }
        ls = (le + 1).min(n);
    }

    ranges
}

/// Checks if byte position `p` on line ending at `le` lies inside an inline code span,
/// advancing `scan_from` in linear time.
fn code_span_covering(text: &str, scan_from: &mut usize, p: usize, le: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = *scan_from;
    while i < p {
        let Some(q_rel) = text[i..p].find('`') else {
            break;
        };
        let q = i + q_rel;
        let mut k = q;
        while k < le && bytes[k] == b'`' {
            k += 1;
        }
        let tick_len = k - q;

        let mut close = None;
        let mut j = k;
        while j < le {
            let Some(r_rel) = text[j..le].find('`') else {
                break;
            };
            let r = j + r_rel;
            let mut s = r;
            while s < le && bytes[s] == b'`' {
                s += 1;
            }
            if s - r == tick_len {
                close = Some(s);
                break;
            }
            j = s;
        }

        let Some(end) = close else {
            i = k;
            continue;
        };
        if end > p {
            *scan_from = end;
            return Some(end);
        }
        i = end;
    }
    *scan_from = i;
    None
}

/// Strips Syki `_history_YYYYMMDD_HHMMSS.md` links outside inline code spans.
/// Returns `None` if the line became empty/whitespace-only after stripping a history link.
fn strip_history_links_in_line(line: &str) -> Option<String> {
    if !line.contains("_history_") {
        return Some(line.to_string());
    }

    let bytes = line.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    let mut removed_any = false;

    while i < n {
        // Skip inline code spans verbatim.
        if bytes[i] == b'`' {
            if let Some(end) = match_inline_code_span(line, i) {
                out.push_str(&line[i..end]);
                i = end;
                continue;
            }
        }

        // Check for optional leading spaces/tabs followed by a history link.
        let mut ws_end = i;
        while ws_end < n && (bytes[ws_end] == b' ' || bytes[ws_end] == b'\t') {
            ws_end += 1;
        }
        if ws_end < n && bytes[ws_end] == b'[' {
            if let Some(link_end) = match_history_link(line, ws_end) {
                removed_any = true;
                i = link_end;
                continue;
            }
        }

        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    if removed_any && out.trim().is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Matches `[label](..._history_YYYYMMDD_HHMMSS.md)` or `[label](<..._history_YYYYMMDD_HHMMSS.md>)`
/// starting at `[` (index `start`), returning the byte index immediately after `)`.
fn match_history_link(line: &str, start: usize) -> Option<usize> {
    let bytes = line.as_bytes();
    if bytes.get(start) != Some(&b'[') {
        return None;
    }
    let close_bracket = line[start + 1..].find(']')? + start + 1;
    if bytes.get(close_bracket + 1) != Some(&b'(') {
        return None;
    }
    let close_paren = line[close_bracket + 2..].find(')')? + close_bracket + 2;
    let inner = line[close_bracket + 2..close_paren].trim();
    let target = if inner.starts_with('<') && inner.ends_with('>') && inner.len() >= 2 {
        let stripped = &inner[1..inner.len() - 1];
        if stripped.contains('>') {
            return None;
        }
        stripped
    } else {
        if inner.contains('(') || inner.contains(')') {
            return None;
        }
        inner
    };

    if is_history_md_target(target) {
        Some(close_paren + 1)
    } else {
        None
    }
}

/// Returns true if `target` ends with `_history_YYYYMMDD_HHMMSS.md`.
fn is_history_md_target(target: &str) -> bool {
    const SUFFIX_LEN: usize = "_history_YYYYMMDD_HHMMSS.md".len();
    if target.len() < SUFFIX_LEN || !target.ends_with(".md") {
        return false;
    }
    let tail = &target[target.len() - SUFFIX_LEN..];
    let b = tail.as_bytes();
    &b[..9] == b"_history_"
        && b[9..17].iter().all(|c| c.is_ascii_digit())
        && b[17] == b'_'
        && b[18..24].iter().all(|c| c.is_ascii_digit())
        && &b[24..] == b".md"
}

fn match_inline_code_span(s: &str, start: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.get(start) != Some(&b'`') {
        return None;
    }
    let mut k = start;
    while k < bytes.len() && bytes[k] == b'`' {
        k += 1;
    }
    let tick_len = k - start;
    let mut j = k;
    while j < bytes.len() {
        let rel = s[j..].find('`')?;
        let r = j + rel;
        let mut end = r;
        while end < bytes.len() && bytes[end] == b'`' {
            end += 1;
        }
        if end - r == tick_len {
            return Some(end);
        }
        j = end;
    }
    None
}

fn is_link_reference_definition(line: &str) -> bool {
    let trimmed = trim_up_to_3_spaces(line);
    if !trimmed.starts_with('[') {
        return false;
    }
    let Some(close) = trimmed[1..].find("]:") else {
        return false;
    };
    let label = &trimmed[1..1 + close];
    if label.trim().is_empty() || label.contains('[') {
        return false;
    }
    let rest = trimmed[1 + close + 2..].trim_start();
    !rest.is_empty()
}

fn is_thematic_break(line: &str) -> bool {
    let trimmed = trim_up_to_3_spaces(line);
    let mut marker: Option<u8> = None;
    let mut count = 0usize;
    for b in trimmed.bytes() {
        match b {
            b' ' | b'\t' => continue,
            b'-' | b'*' | b'_' => {
                if let Some(m) = marker {
                    if m != b {
                        return false;
                    }
                } else {
                    marker = Some(b);
                }
                count += 1;
            }
            _ => return false,
        }
    }
    count >= 3
}

fn is_setext_underline(line: &str) -> bool {
    let trimmed = trim_up_to_3_spaces(line).trim_end_matches([' ', '\t']);
    if trimmed.is_empty() {
        return false;
    }
    let first = trimmed.as_bytes()[0];
    if first != b'=' && first != b'-' {
        return false;
    }
    trimmed.bytes().all(|b| b == first)
}

fn is_setext_candidate(line: &str) -> bool {
    let t = trim_up_to_3_spaces(line);
    if t.is_empty() || is_blank(t) {
        return false;
    }
    if t.starts_with('#') || t.starts_with('>') || is_thematic_break(line) {
        return false;
    }
    if parse_unordered_list_prefix(line).is_some() || parse_ordered_list_prefix(line).is_some() {
        return false;
    }
    true
}

fn is_table_separator(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.contains('-') {
        return false;
    }
    let inner = trimmed.trim_start_matches('|').trim_end_matches('|');
    if inner.is_empty() {
        return false;
    }
    let mut cell_count = 0usize;
    for cell in inner.split('|') {
        let c = cell.trim();
        if c.is_empty() {
            return false;
        }
        let core = c.trim_start_matches(':').trim_end_matches(':');
        if core.is_empty() || !core.bytes().all(|b| b == b'-') {
            return false;
        }
        cell_count += 1;
    }
    cell_count >= 1 && (trimmed.contains('|') || cell_count > 1)
}

fn format_table_row(line: &str) -> String {
    let trimmed = line.trim();
    let stripped = trimmed
        .strip_prefix('|')
        .unwrap_or(trimmed)
        .strip_suffix('|')
        .unwrap_or(trimmed);
    let cells = split_table_cells(stripped);
    cells
        .into_iter()
        .map(|cell| strip_inline(cell.trim()).trim().to_string())
        .collect::<Vec<_>>()
        .join("\t")
}

fn split_table_cells(row: &str) -> Vec<String> {
    let bytes = row.as_bytes();
    let mut cells = Vec::new();
    let mut cur = String::new();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'`' {
            if let Some(end) = match_inline_code_span(row, i) {
                cur.push_str(&row[i..end]);
                i = end;
                continue;
            }
        }
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'|' {
            cur.push('|');
            i += 2;
            continue;
        }
        if bytes[i] == b'|' {
            cells.push(std::mem::take(&mut cur));
            i += 1;
            continue;
        }
        let ch = row[i..].chars().next().unwrap();
        cur.push(ch);
        i += ch.len_utf8();
    }
    cells.push(cur);
    cells
}

fn trim_up_to_3_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    &line[i..]
}

fn strip_block_and_inline(line: &str) -> String {
    // Strip leading blockquote markers (`> `, `> > `, etc.).
    let mut s = line;
    loop {
        let t = trim_up_to_3_spaces(s);
        if let Some(rest) = t.strip_prefix('>') {
            s = rest
                .strip_prefix(' ')
                .or_else(|| rest.strip_prefix('\t'))
                .unwrap_or(rest);
        } else {
            break;
        }
    }

    if is_blank(s) {
        return String::new();
    }

    // Thematic break inside a blockquote.
    if is_thematic_break(s) {
        return String::new();
    }

    // ATX heading: `# Heading` .. `###### Heading` (with optional closing `##`).
    if let Some(heading_body) = strip_atx_heading(s) {
        return strip_inline(heading_body).trim().to_string();
    }

    // Unordered list item: preserve indentation and normalize bullet to `- `.
    if let Some((indent, rest)) = parse_unordered_list_prefix(s) {
        return format!("{indent}- {}", strip_inline(rest));
    }

    // Ordered list item: preserve indentation and `1. ` / `1) ` marker.
    if let Some((prefix, rest)) = parse_ordered_list_prefix(s) {
        return format!("{prefix}{}", strip_inline(rest));
    }

    strip_inline(s)
}

fn strip_atx_heading(line: &str) -> Option<&str> {
    let t = trim_up_to_3_spaces(line);
    let bytes = t.as_bytes();
    let mut hashes = 0;
    while hashes < bytes.len() && hashes < 7 && bytes[hashes] == b'#' {
        hashes += 1;
    }
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let after_hashes = &t[hashes..];
    if !after_hashes.is_empty() && !after_hashes.starts_with(' ') && !after_hashes.starts_with('\t')
    {
        return None;
    }
    let body = after_hashes.trim();
    // Strip optional closing sequence of `#` preceded by space/tab.
    let without_trailing_hashes = body.trim_end_matches('#');
    let clean = if without_trailing_hashes.len() < body.len()
        && (without_trailing_hashes.is_empty()
            || without_trailing_hashes.ends_with(' ')
            || without_trailing_hashes.ends_with('\t'))
    {
        without_trailing_hashes.trim_end()
    } else {
        body
    };
    Some(clean)
}

fn parse_unordered_list_prefix(line: &str) -> Option<(&str, &str)> {
    let bytes = line.as_bytes();
    let mut indent_end = 0;
    while indent_end < bytes.len() && (bytes[indent_end] == b' ' || bytes[indent_end] == b'\t') {
        indent_end += 1;
    }
    if indent_end + 1 >= bytes.len() {
        return None;
    }
    let marker = bytes[indent_end];
    if (marker == b'-' || marker == b'*' || marker == b'+')
        && (bytes[indent_end + 1] == b' ' || bytes[indent_end + 1] == b'\t')
    {
        Some((&line[..indent_end], &line[indent_end + 2..]))
    } else {
        None
    }
}

fn parse_ordered_list_prefix(line: &str) -> Option<(&str, &str)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    let digit_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let digits = i - digit_start;
    if digits == 0 || digits > 9 || i + 1 >= bytes.len() {
        return None;
    }
    if (bytes[i] == b'.' || bytes[i] == b')') && (bytes[i + 1] == b' ' || bytes[i + 1] == b'\t') {
        Some((&line[..i + 2], &line[i + 2..]))
    } else {
        None
    }
}

/// Strips inline Markdown syntax (code spans, escapes, images, links, autolinks,
/// `<br>` tags, emphasis, and strikethrough) from a single line.
fn strip_inline(input: &str) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut runs: Vec<DelimiterRun> = Vec::new();
    let mut i = 0;

    while i < n {
        match bytes[i] {
            // Backslash escape for ASCII punctuation.
            b'\\' if i + 1 < n && bytes[i + 1].is_ascii_punctuation() => {
                out.push(bytes[i + 1] as char);
                i += 2;
            }

            // Inline code span: strip backticks, emit interior verbatim.
            b'`' => {
                if let Some((inner, end)) = parse_code_span_inner(input, i) {
                    out.push_str(inner);
                    i = end;
                } else {
                    // Unmatched backtick run: emit literally.
                    let mut k = i;
                    while k < n && bytes[k] == b'`' {
                        out.push('`');
                        k += 1;
                    }
                    i = k;
                }
            }

            // Image: `![alt](url)` or `![alt][ref]`
            b'!' if i + 1 < n && bytes[i + 1] == b'[' => {
                if let Some((alt, end)) = parse_link_or_image(input, i + 1) {
                    out.push_str(&strip_inline(alt));
                    i = end;
                } else {
                    out.push('!');
                    i += 1;
                }
            }

            // Link: `[label](url)` or `[label][ref]`
            b'[' => {
                if let Some((label, end)) = parse_link_or_image(input, i) {
                    out.push_str(&strip_inline(label));
                    i = end;
                } else {
                    out.push('[');
                    i += 1;
                }
            }

            // Autolinks `<https://...>`, `<mailto:...>`, and `<br>` tags.
            b'<' => {
                if let Some((replacement, end)) = parse_angle_construct(input, i) {
                    out.push_str(replacement);
                    i = end;
                } else {
                    out.push('<');
                    i += 1;
                }
            }

            // Strikethrough: `~~text~~`
            b'~' if i + 1 < n && bytes[i + 1] == b'~' => {
                if let Some((inner, end)) = parse_delimited(input, i, "~~") {
                    out.push_str(&strip_inline(inner));
                    i = end;
                } else {
                    out.push_str("~~");
                    i += 2;
                }
            }

            // Bold/italic with `*` or `_`: collect delimiter runs for linear stack resolution.
            b'*' | b'_' => {
                let delim_ch = bytes[i];
                let mut run_end = i;
                while run_end < n && bytes[run_end] == delim_ch {
                    run_end += 1;
                }
                let run_len = run_end - i;
                let prev_char = input[..i].chars().next_back();
                let next_char = input[run_end..].chars().next();
                let prev_is_ws = prev_char.is_none_or(char::is_whitespace);
                let next_is_ws = next_char.is_none_or(char::is_whitespace);
                let prev_is_open_punct = prev_char.is_some_and(is_opening_punctuation);
                let prev_is_closing_punct = prev_char.is_some_and(is_closing_punctuation);
                let next_is_closing_punct = next_char.is_some_and(is_closing_punctuation);

                let can_open = !next_is_ws
                    && !next_is_closing_punct
                    && (delim_ch != b'_' || !forbid_underscore_open(prev_char, next_char));
                let can_close = !prev_is_ws
                    && !prev_is_open_punct
                    && (delim_ch != b'_' || !forbid_underscore_close(prev_char, next_char));

                let out_start = out.len();
                out.push_str(&input[i..run_end]);
                runs.push(DelimiterRun {
                    marker: delim_ch,
                    out_start,
                    orig_len: run_len,
                    remaining: run_len,
                    can_open,
                    can_close,
                    prev_is_closing_punct,
                });
                i = run_end;
            }

            _ => {
                let ch = input[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }

    if runs.is_empty() {
        return out;
    }

    // Clear `can_open` on closers after closing punctuation when no later closer exists
    // for the same marker, matching `installCjkEmphasisRules` in `preview_markdown.js`.
    let mut has_later_star_closer = false;
    let mut has_later_underscore_closer = false;
    for run in runs.iter_mut().rev() {
        let has_later = if run.marker == b'*' {
            &mut has_later_star_closer
        } else {
            &mut has_later_underscore_closer
        };
        if run.can_close && run.can_open && run.prev_is_closing_punct && !*has_later {
            run.can_open = false;
        }
        if run.can_close {
            *has_later = true;
        }
    }

    resolve_emphasis_runs(&mut runs);
    strip_consumed_delimiters(out, &runs)
}

fn is_ascii_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn parse_code_span_inner(s: &str, start: usize) -> Option<(&str, usize)> {
    let end = match_inline_code_span(s, start)?;
    let bytes = s.as_bytes();
    let mut k = start;
    while k < bytes.len() && bytes[k] == b'`' {
        k += 1;
    }
    let tick_len = k - start;
    let mut inner = &s[k..end - tick_len];
    // Per CommonMark: strip one leading and one trailing space if both exist and inner isn't all spaces.
    if inner.len() >= 2
        && inner.starts_with(' ')
        && inner.ends_with(' ')
        && inner.bytes().any(|b| b != b' ')
    {
        inner = &inner[1..inner.len() - 1];
    }
    Some((inner, end))
}

/// Parses `[label](target)` or `[label][ref]` starting at `[` (index `bracket_start`).
fn parse_link_or_image(s: &str, bracket_start: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    if bytes.get(bracket_start) != Some(&b'[') {
        return None;
    }

    // Find matching `]`, respecting nested brackets, escapes, and inline code spans.
    let mut depth = 0usize;
    let mut i = bracket_start;
    let mut close_bracket = None;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() => i += 2,
            b'`' => {
                if let Some(end) = match_inline_code_span(s, i) {
                    i = end;
                } else {
                    i += 1;
                }
            }
            b'[' => {
                depth += 1;
                i += 1;
            }
            b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    close_bracket = Some(i);
                    break;
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    let close_bracket = close_bracket?;
    let label = &s[bracket_start + 1..close_bracket];
    let next = close_bracket + 1;

    match bytes.get(next) {
        // Inline link: `[label](url "title")`
        Some(&b'(') => {
            let mut j = next + 1;
            let mut paren_depth = 1usize;
            let mut in_angle = false;
            while j < bytes.len() {
                match bytes[j] {
                    b'\\' if j + 1 < bytes.len() => j += 2,
                    b'<' if !in_angle => {
                        in_angle = true;
                        j += 1;
                    }
                    b'>' if in_angle => {
                        in_angle = false;
                        j += 1;
                    }
                    b'(' if !in_angle => {
                        paren_depth += 1;
                        j += 1;
                    }
                    b')' if !in_angle => {
                        paren_depth -= 1;
                        if paren_depth == 0 {
                            return Some((label, j + 1));
                        }
                        j += 1;
                    }
                    _ => j += 1,
                }
            }
            None
        }
        // Reference link: `[label][ref]`
        Some(&b'[') => {
            let mut j = next + 1;
            while j < bytes.len() {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 2;
                    continue;
                }
                if bytes[j] == b']' {
                    return Some((label, j + 1));
                }
                j += 1;
            }
            None
        }
        _ => None,
    }
}

fn parse_angle_construct(s: &str, start: usize) -> Option<(&str, usize)> {
    let close_rel = s[start + 1..].find('>')?;
    let end = start + 1 + close_rel + 1;
    let inner = &s[start + 1..end - 1];

    // `<br>`, `<br/>`, `<br />`
    let trimmed = inner.trim();
    if trimmed.eq_ignore_ascii_case("br") || trimmed.eq_ignore_ascii_case("br/") {
        return Some(("\n", end));
    }
    if let Some(before_slash) = trimmed.strip_suffix('/') {
        if before_slash.trim_end().eq_ignore_ascii_case("br") {
            return Some(("\n", end));
        }
    }

    // Autolink: `<https://...>`, `<http://...>`, `<ftp://...>`, `<mailto:...>`
    if !inner.chars().any(char::is_whitespace) {
        let lower = inner.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("ftp://")
        {
            return Some((inner, end));
        }
        if lower.starts_with("mailto:") {
            return Some((&inner["mailto:".len()..], end));
        }
    }

    None
}

fn is_opening_punctuation(c: char) -> bool {
    matches!(
        c,
        '(' | '['
            | '{'
            | '\u{00AB}'
            | '\u{2018}'
            | '\u{201C}'
            | '\u{2039}'
            | '\u{3008}'
            | '\u{300A}'
            | '\u{300C}'
            | '\u{300E}'
            | '\u{3010}'
            | '\u{3014}'
            | '\u{3016}'
            | '\u{3018}'
            | '\u{301A}'
            | '\u{301D}'
            | '\u{FF08}'
            | '\u{FF3B}'
            | '\u{FF5B}'
            | '\u{FF5F}'
            | '\u{FF62}'
    )
}

fn is_closing_punctuation(c: char) -> bool {
    matches!(
        c,
        ')' | ']'
            | '}'
            | '\u{00BB}'
            | '\u{2019}'
            | '\u{201D}'
            | '\u{203A}'
            | '\u{3009}'
            | '\u{300B}'
            | '\u{300D}'
            | '\u{300F}'
            | '\u{3011}'
            | '\u{3015}'
            | '\u{3017}'
            | '\u{3019}'
            | '\u{301B}'
            | '\u{301E}'
            | '\u{301F}'
            | '\u{FF09}'
            | '\u{FF3D}'
            | '\u{FF5D}'
            | '\u{FF60}'
            | '\u{FF63}'
    )
}

#[derive(Debug, Clone, Copy)]
struct DelimiterRun {
    marker: u8,
    out_start: usize,
    orig_len: usize,
    remaining: usize,
    can_open: bool,
    can_close: bool,
    prev_is_closing_punct: bool,
}

fn forbid_underscore_open(prev_char: Option<char>, next_char: Option<char>) -> bool {
    prev_char.is_some_and(is_ascii_word_char)
        || (prev_char.is_some_and(|c| !c.is_ascii() && c.is_alphanumeric())
            && next_char.is_some_and(|c| c.is_ascii_alphanumeric()))
}

fn forbid_underscore_close(prev_char: Option<char>, next_char: Option<char>) -> bool {
    next_char.is_some_and(is_ascii_word_char)
        || (prev_char.is_some_and(|c| c.is_ascii_alphanumeric())
            && next_char.is_some_and(|c| !c.is_ascii() && c.is_alphanumeric()))
}

fn resolve_emphasis_runs(runs: &mut [DelimiterRun]) {
    let mut open_stack: Vec<usize> = Vec::new();

    for idx in 0..runs.len() {
        let has_prior_opener = open_stack
            .iter()
            .any(|&open_idx| runs[open_idx].marker == runs[idx].marker);
        if runs[idx].can_open && !has_prior_opener {
            runs[idx].can_close = false;
        }

        while runs[idx].can_close && runs[idx].remaining > 0 {
            let closer = runs[idx];
            let mut exact_pos: Option<usize> = None;
            let mut fallback_pos: Option<usize> = None;

            for (stack_pos, &open_idx) in open_stack.iter().enumerate().rev() {
                let opener = runs[open_idx];
                if opener.marker != closer.marker || opener.remaining == 0 {
                    continue;
                }
                if ((opener.can_open && opener.can_close) || (closer.can_open && closer.can_close))
                    && (opener.orig_len + closer.orig_len).is_multiple_of(3)
                    && (!opener.orig_len.is_multiple_of(3) || !closer.orig_len.is_multiple_of(3))
                {
                    continue;
                }
                if fallback_pos.is_none() {
                    fallback_pos = Some(stack_pos);
                }
                if opener.remaining == closer.remaining {
                    exact_pos = Some(stack_pos);
                    break;
                }
            }

            let Some(match_stack_pos) = exact_pos.or(fallback_pos) else {
                break;
            };

            let open_idx = open_stack[match_stack_pos];
            let matched = runs[open_idx].remaining.min(runs[idx].remaining);
            runs[open_idx].remaining -= matched;
            runs[idx].remaining -= matched;

            if runs[open_idx].remaining == 0 {
                open_stack.truncate(match_stack_pos);
            } else {
                open_stack.truncate(match_stack_pos + 1);
            }
        }

        if runs[idx].can_open && runs[idx].remaining > 0 {
            open_stack.push(idx);
        }
    }
}

fn strip_consumed_delimiters(out: String, runs: &[DelimiterRun]) -> String {
    if runs.iter().all(|r| r.remaining == r.orig_len) {
        return out;
    }

    let mut stripped = String::with_capacity(out.len());
    let mut cursor = 0usize;
    for run in runs {
        let consumed = run.orig_len - run.remaining;
        if consumed == 0 {
            continue;
        }
        stripped.push_str(&out[cursor..run.out_start + run.remaining]);
        cursor = run.out_start + run.orig_len;
    }
    stripped.push_str(&out[cursor..]);
    stripped
}

fn parse_delimited<'a>(s: &'a str, start: usize, delim: &str) -> Option<(&'a str, usize)> {
    let dlen = delim.len();
    let content_start = start + dlen;
    let bytes = s.as_bytes();
    if content_start >= bytes.len()
        || s[content_start..]
            .chars()
            .next()
            .is_none_or(char::is_whitespace)
    {
        return None;
    }

    let mut i = content_start;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            if let Some(end) = match_inline_code_span(s, i) {
                i = end;
                continue;
            }
        }
        if i + dlen <= bytes.len() && &bytes[i..i + dlen] == delim.as_bytes() && i > content_start {
            let prev_char = s[content_start..i].chars().next_back();
            let prev_is_ws = prev_char.is_none_or(char::is_whitespace);
            let prev_is_open_punct = prev_char.is_some_and(is_opening_punctuation);
            if !prev_is_ws && !prev_is_open_punct {
                return Some((&s[content_start..i], i + dlen));
            }
        }
        i += 1;
    }
    None
}

fn collapse_excess_blank_lines(lines: &[String]) -> String {
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let mut blank_run = 0usize;

    for line in lines {
        if is_blank(line) {
            blank_run += 1;
            if blank_run <= 1 && !out.is_empty() {
                out.push("");
            }
        } else {
            blank_run = 0;
            out.push(line.as_str());
        }
    }

    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }

    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::strip_markdown;

    #[test]
    fn strips_atx_and_setext_headings() {
        let md = "# Title\n## Subtitle ##\n### Level 3\n\nSetext One\n==========\n\nSetext Two\n----------\n";
        let expected = "Title\nSubtitle\nLevel 3\n\nSetext One\n\nSetext Two";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_emphasis_and_strikethrough_while_preserving_snake_case() {
        let md = "This is **bold**, *italic*, ***both***, __strong__, _em_, ~~deleted~~, and foo_bar_baz / Shift_JIS.";
        let expected =
            "This is bold, italic, both, strong, em, deleted, and foo_bar_baz / Shift_JIS.";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_nested_emphasis_and_escapes() {
        let md = "**bold with *nested italic* inside** and \\*literal stars\\*";
        let expected = "bold with nested italic inside and *literal stars*";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_inline_code_backticks_without_mangling_code() {
        let md = "Use `**not_bold**` and ``a ` b`` in code.";
        let expected = "Use **not_bold** and a ` b in code.";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_links_images_autolinks_and_reference_defs() {
        let md = "See [**Syki** docs](https://example.com/a_(b)) and ![Diagram](img/a.png).\nRef [guide][g] and <https://rust-lang.org>.\n\n[g]: https://example.com/guide";
        let expected = "See Syki docs and Diagram.\nRef guide and https://rust-lang.org.";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_blockquotes_and_thematic_breaks() {
        let md = "> # Quoted Heading\n> > Nested **quote**\n>\n> Next paragraph\n\n---\n\n***\n\nAfter rule";
        let expected = "Quoted Heading\nNested quote\n\nNext paragraph\n\nAfter rule";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn preserves_list_readability() {
        let md = "* First **item**\n  + Nested *item*\n- [x] Done task\n1. Ordered `step`\n2) Second step";
        let expected =
            "- First item\n  - Nested item\n- [x] Done task\n1. Ordered step\n2) Second step";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_table_syntax_and_preserves_cell_text() {
        let md = "| Name | Role |\n| :--- | ---: |\n| **Alice** | *Engineer* |\n| `Bob` | [Lead](https://example.com) |";
        let expected = "Name\tRole\nAlice\tEngineer\nBob\tLead";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn preserves_fenced_code_block_contents_without_delimiters() {
        let md = "Before\n\n```rust\n// <!-- keep comment -->\nlet x = \"**keep** [old](a_history_20260101_120000.md)\";\n```\n\n~~~\n# keep hash\n~~~\n\nAfter";
        let expected = "Before\n\n// <!-- keep comment -->\nlet x = \"**keep** [old](a_history_20260101_120000.md)\";\n\n# keep hash\n\nAfter";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_html_comments_outside_code() {
        let md = "Hello <!-- inline comment -->world\n<!--\nmulti-line\ncomment\n-->\n<!-- syki:run abc -->\nKeep `<!-- in code -->` here.";
        let expected = "Hello world\nKeep <!-- in code --> here.";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn strips_syki_history_links_outside_code() {
        let md = "Updated summary [history](notes/demo_history_20260401_091530.md)\n[only history](<dir/my note_history_20260401_091530.md>)\nExample `[keep](demo_history_20260401_091530.md)` in code.";
        let expected = "Updated summary\nExample [keep](demo_history_20260401_091530.md) in code.";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn handles_japanese_and_crlf() {
        let md = "# 議事録\r\n\r\n- **重要**: [資料](https://example.com)を確認\r\n- ~~旧仕様~~ _新仕様_\r\n- `Shift_JIS` 対応";
        let expected = "議事録\n\n- 重要: 資料を確認\n- 旧仕様 新仕様\n- Shift_JIS 対応";
        assert_eq!(strip_markdown(md), expected);
    }

    #[test]
    fn handles_empty_unclosed_comment_and_nested_image_link() {
        assert_eq!(strip_markdown(""), "");
        assert_eq!(
            strip_markdown("[![Logo](logo.png)](https://example.com)"),
            "Logo"
        );
        assert_eq!(
            strip_markdown("Before <!-- unclosed comment stays"),
            "Before <!-- unclosed comment stays"
        );
        assert_eq!(strip_markdown("Line 1<br/>Line 2"), "Line 1\nLine 2");
    }

    #[test]
    fn delimiter_boundaries_respect_mid_word_underscore_escapes_and_code_spans() {
        // Underscore emphasis must not close mid-word, while asterisk emphasis may.
        assert_eq!(strip_markdown("_foo_bar_"), "foo_bar");
        assert_eq!(strip_markdown("_foo_bar"), "_foo_bar");
        assert_eq!(strip_markdown("*foo*bar"), "foobar");
        // Strikethrough allows closing before a word character (no mid-word restriction).
        assert_eq!(strip_markdown("~~old~~new"), "oldnew");
        // Backslash-escaped delimiters and inline code spans inside delimiters are skipped.
        assert_eq!(strip_markdown(r"_a\_b_ and ~~x\~~y~~"), "a_b and x~~y");
        assert_eq!(strip_markdown("_before `a_b` after_"), "before a_b after");
        assert_eq!(
            strip_markdown("~~before `x~~y` after~~"),
            "before x~~y after"
        );
    }

    #[test]
    fn cjk_delimiters_and_unicode_whitespace_match_preview() {
        // Full-width ideographic space (U+3000) prevents delimiter stripping, matching markdown-it.
        assert_eq!(
            strip_markdown("**\u{3000}スペース\u{3000}**"),
            "**\u{3000}スペース\u{3000}**"
        );
        assert_eq!(
            strip_markdown("日本語**\u{3000}スペース\u{3000}**日本語"),
            "日本語**\u{3000}スペース\u{3000}**日本語"
        );
        // CJK strikethrough and underscore emphasis around CJK punctuation strip cleanly.
        assert_eq!(
            strip_markdown("日本語~~「取消」~~日本語"),
            "日本語「取消」日本語"
        );
        assert_eq!(
            strip_markdown("日本語__「太字」__日本語"),
            "日本語「太字」日本語"
        );
        // ASCII snake_case adjacent to CJK preserves literal underscores, while standalone `_foo_bar_` strips.
        assert_eq!(
            strip_markdown("日本語_foo_bar_日本語"),
            "日本語_foo_bar_日本語"
        );
        assert_eq!(strip_markdown("_foo_bar_"), "foo_bar");

        // Nested CJK emphasis across opening punctuation, stray-asterisk, and terminal punctuation.
        assert_eq!(strip_markdown("あ*外側（**内側**）*い"), "あ外側（内側）い");
        assert_eq!(strip_markdown("あ**外側（*内側*）**い"), "あ外側（内側）い");
        assert_eq!(strip_markdown("あ*外側「**内側**」*い"), "あ外側「内側」い");
        assert_eq!(strip_markdown("あ**外側「*内側*」**い"), "あ外側「内側」い");
        assert_eq!(strip_markdown("あ**外側(*内側*)**い"), "あ外側(内側)い");
        assert_eq!(strip_markdown("注*参照（**太字**）"), "注*参照（太字）");
        assert_eq!(strip_markdown("あ_外側（__内側__）_い"), "あ外側（内側）い");
        assert_eq!(strip_markdown("あ__外側「_内側_」__い"), "あ外側「内側」い");
        assert_eq!(
            strip_markdown("あ**文一。*斜体*文二。**い"),
            "あ文一。斜体文二。い"
        );
        // Unclosed inner `**` after `（` skips the full run so its second `*` does not close outer `*`.
        assert_eq!(strip_markdown("あ*外側（**未閉じ）"), "あ*外側（**未閉じ）");
        // Stray-asterisk and unclosed-inner parity cases matching preview_markdown_test.js.
        assert_eq!(strip_markdown("注*参照。**太字**"), "注*参照。太字");
        assert_eq!(strip_markdown("注*参照「補」**太字**"), "注*参照「補」太字");
        assert_eq!(strip_markdown("注*参照。**未閉じ"), "注*参照。**未閉じ");
        assert_eq!(strip_markdown("**bold *unclosed**"), "bold *unclosed");
        assert_eq!(
            strip_markdown("あ**外側（*未閉じ）**い"),
            "あ外側（*未閉じ）い"
        );
        assert_eq!(
            strip_markdown("あ*外側（**未閉じ）*い"),
            "あ外側（**未閉じ）い"
        );
        // Closing-punctuation nested emphasis parity with preview.
        assert_eq!(strip_markdown("あ**「前」*斜体*後**い"), "あ「前」斜体後い");
        assert_eq!(strip_markdown("あ*「前」**太字**後*い"), "あ「前」太字後い");
        // Combined `***` closers close both inner and outer emphasis spans.
        assert_eq!(strip_markdown("**bold *italic***"), "bold italic");
        assert_eq!(strip_markdown("*italic **bold***"), "italic bold");
        assert_eq!(strip_markdown("あ**太字*斜体***い"), "あ太字斜体い");
        // Asymmetric delimiter runs, split `***`/`___`, adjacent close+open runs,
        // and closing-punctuation opener guards matching preview_markdown.js.
        assert_eq!(strip_markdown("あ**「テスト」*い"), "あ*「テスト」い");
        assert_eq!(strip_markdown("あ*「テスト」**い"), "あ「テスト」*い");
        assert_eq!(strip_markdown(r"あ**「テスト」*い\*"), "あ*「テスト」い*");
        assert_eq!(strip_markdown("あ**「テスト」*い`*`"), "あ*「テスト」い*");
        assert_eq!(strip_markdown("あ**）テスト**い"), "あ**）テスト**い");
        assert_eq!(strip_markdown("あ**」テスト**い"), "あ**」テスト**い");
        assert_eq!(strip_markdown("あ***「前」**「後」*い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ***「前」*「後」**い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ___「前」__「後」_い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ___「前」_「後」__い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ**「前」***「後」*い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ*「前」***「後」**い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ__「前」___「後」_い"), "あ「前」「後」い");
        assert_eq!(strip_markdown("あ_「前」___「後」__い"), "あ「前」「後」い");
        assert_eq!(
            strip_markdown("あ***外側（**内側**）*い"),
            "あ**外側（内側）い"
        );
        assert_eq!(
            strip_markdown("あ**外側（*内側*）***い"),
            "あ外側（内側）*い"
        );
        assert_eq!(strip_markdown("あ***未閉じ**内側**い"), "あ未閉じ内側*い");
        // Deeply nested unclosed runs stay bounded without exponential backtracking.
        let deep = "(*".repeat(32);
        assert_eq!(strip_markdown(&deep), deep);
    }
}
