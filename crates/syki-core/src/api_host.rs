//! Canonical API URL host extraction and loopback address validation.
//!
//! Shared by `syki-win` and `syki-mac` so host-parity API key isolation and
//! HTTP loopback checks enforce identical parsing rules across platforms.

/// Extracts a canonical lowercase host (preserving non-default ports) from a `base_url`,
/// strictly parsing the URL authority and returning `None` for empty or malformed inputs.
pub fn normalize_api_host(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return None;
    }

    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    let (scheme_lower, after_scheme) = match trimmed.find("://") {
        Some(idx) if idx < first_delim => {
            let scheme = &trimmed[..idx];
            let mut chars = scheme.chars();
            let first = chars.next()?;
            if !first.is_ascii_alphabetic()
                || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
            {
                return None;
            }
            (Some(scheme.to_ascii_lowercase()), &trimmed[idx + 3..])
        }
        _ => (None, trimmed),
    };

    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }

    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => {
            scheme_lower.as_ref()?;
            hp
        }
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }

    let (host, port) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let bracketed = &host_port[..=close];
        let inner = &host_port[1..close];
        if inner.is_empty()
            || !inner.contains(':')
            || !inner
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return None;
        }
        let after = &host_port[close + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() {
                None
            } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            } else {
                Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
            }
        };
        (bracketed, port)
    } else if let Some((h, port_str)) = host_port.split_once(':') {
        if port_str.contains(':') {
            return None;
        }
        let port = if port_str.is_empty() {
            None
        } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        } else {
            Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
        };
        (h, port)
    } else {
        (host_port, None)
    };

    if !host.starts_with('[')
        && (host.is_empty()
            || host.starts_with('.')
            || host.contains("..")
            || host.contains(['[', ']', ':', '\\', '@']))
    {
        return None;
    }

    let host_lower = host.to_ascii_lowercase();
    let effective_port = match (scheme_lower.as_deref(), port) {
        (Some("https"), Some(443)) => None,
        (Some("http"), Some(80)) => None,
        (_, p) => p,
    };

    match effective_port {
        Some(p) => Some(format!("{host_lower}:{p}")),
        None => Some(host_lower),
    }
}

/// Returns `true` if `normalized_host` (as produced by [`normalize_api_host`]) refers to
/// an exact loopback address (`localhost`, `127.0.0.1`, or `[::1]`) with an optional port.
pub fn is_loopback_api_host(normalized_host: &str) -> bool {
    let bare_host = if let Some(rest) = normalized_host.strip_prefix("[::1]") {
        if rest.is_empty() {
            "[::1]"
        } else if let Some(port) = rest.strip_prefix(':') {
            if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
                "[::1]"
            } else {
                return false;
            }
        } else {
            return false;
        }
    } else {
        match normalized_host.split_once(':') {
            Some((h, port)) => {
                if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                h
            }
            None => normalized_host,
        }
    };
    matches!(bare_host, "localhost" | "127.0.0.1" | "[::1]")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_api_host_handles_urls_and_rejects_unparseable_inputs() {
        assert_eq!(
            normalize_api_host("https://generativelanguage.googleapis.com"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("HTTPS://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/openai/"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("https://user:p@ss@generativelanguage.googleapis.com:443/v1beta"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("https://generativelanguage.googleapis.com@evil.example/v1beta"),
            Some("evil.example".to_string())
        );
        assert_eq!(
            normalize_api_host("https://evil.example/generativelanguage.googleapis.com"),
            Some("evil.example".to_string())
        );
        assert_eq!(
            normalize_api_host("http://LOCALHOST:80/v1"),
            Some("localhost".to_string())
        );
        assert_eq!(
            normalize_api_host("http://127.0.0.1:80/v1"),
            Some("127.0.0.1".to_string())
        );
        assert_eq!(
            normalize_api_host("http://127.0.0.1:8080/v1/"),
            Some("127.0.0.1:8080".to_string())
        );
        assert_eq!(
            normalize_api_host("http://[::1]:8080/v1"),
            Some("[::1]:8080".to_string())
        );
        assert_eq!(
            normalize_api_host("https://speech.example.com:8443/v1beta"),
            Some("speech.example.com:8443".to_string())
        );

        for bad in [
            "",
            "   ",
            "https://",
            "https:///v1beta",
            "://generativelanguage.googleapis.com",
            "://invalid",
            "1http://generativelanguage.googleapis.com",
            "http://bad host/v1",
            "http://example.com:notaport/v1",
            "http://example.com:0/v1",
            "http://evil\\@generativelanguage.googleapis.com",
            "http://[::1/v1",
            "mailto:user@example.com",
        ] {
            assert_eq!(normalize_api_host(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn is_loopback_api_host_matches_exact_loopback_hosts_only() {
        for ok in [
            "localhost",
            "localhost:3000",
            "127.0.0.1",
            "127.0.0.1:8080",
            "[::1]",
            "[::1]:8080",
        ] {
            assert!(is_loopback_api_host(ok), "expected loopback for {ok:?}");
        }

        for rejected in [
            "",
            "example.com",
            "localhost.evil.example",
            "127.0.0.1.evil.example",
            "127.0.0.2",
            "localhost:",
            "localhost:abc",
            "[::1]:",
            "[::1]:abc",
            "[::1]extra",
        ] {
            assert!(
                !is_loopback_api_host(rejected),
                "expected non-loopback for {rejected:?}"
            );
        }
    }
}
