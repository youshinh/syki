//! Loopback HTTP/1.1 sidecar wrapping an `aot-llm compile --lib static --sidecar`
//! model library for `syki-decision-v2` (`Qwen3-0.6B` 16L, 24k vocab, Apache 2.0).
//!
//! Speaks the exact `GET /health` + `POST /completion` contract expected by
//! `crates/syki-win/src/decision.rs`, computing exact per-choice log-probabilities
//! directly from `aot_logits()` so the `T=1.5 / th=0.75` side-effect safety gate
//! remains identical to `llama-server.exe`.

use std::ffi::{c_char, c_float, c_int, CStr, CString};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process;
use std::slice;

const CHOICE_CHARS: [char; 16] = [
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'B', 'C', 'D', 'E', 'F',
];

#[repr(C)]
struct AotModel {
    _private: [u8; 0],
}

#[repr(C)]
struct AotCtx {
    _private: [u8; 0],
}

#[repr(C)]
struct AotModelParams {
    n_threads: c_int,
    device: c_int,
    prefault: c_int,
    weights_path: *const c_char,
    kernels: *const c_char,
}

#[repr(C)]
struct AotModelInfo {
    name: *const c_char,
    arch: *const c_char,
    file_type: *const c_char,
    backend: *const c_char,
    compiler: *const c_char,
    n_params: u64,
    n_vocab: u32,
    n_ctx_train: u32,
    n_layer: u32,
    dim: u32,
    n_prefix_tokens: u32,
}

extern "C" {
    fn aot_model_default_params() -> AotModelParams;
    fn aot_open(params: *const AotModelParams) -> *mut AotModel;
    fn aot_close(m: *mut AotModel);
    fn aot_last_error() -> *const c_char;
    fn aot_model_info_get(m: *const AotModel, out: *mut AotModelInfo);
    fn aot_tokenize(
        m: *const AotModel,
        text: *const c_char,
        text_len: usize,
        add_bos: c_int,
        parse_special: c_int,
        out: *mut u32,
        cap: usize,
    ) -> i32;
    fn aot_ctx_new(m: *mut AotModel, n_ctx: u32, n_batch: u32) -> *mut AotCtx;
    fn aot_ctx_free(c: *mut AotCtx);
    fn aot_ctx_reset(c: *mut AotCtx);
    fn aot_eval(c: *mut AotCtx, tokens: *const u32, n: usize, want_logits: c_int) -> c_int;
    fn aot_logits(c: *const AotCtx) -> *const c_float;
}

struct CliArgs {
    weights: Option<String>,
    host: String,
    port: u16,
    threads: i32,
    ctx: u32,
    kernels: Option<String>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut out = CliArgs {
        weights: None,
        host: "127.0.0.1".to_string(),
        port: 8080,
        threads: 6,
        ctx: 2048,
        kernels: None,
    };
    while let Some(flag) = args.next() {
        let val = args
            .next()
            .ok_or_else(|| format!("missing value for {flag}"))?;
        match flag.as_str() {
            "--weights" => out.weights = Some(val),
            "--host" => out.host = val,
            "--port" => {
                out.port = val
                    .parse::<u16>()
                    .map_err(|e| format!("invalid --port {val}: {e}"))?;
            }
            "--threads" | "-t" => {
                out.threads = val
                    .parse::<i32>()
                    .map_err(|e| format!("invalid --threads {val}: {e}"))?;
            }
            "--ctx" | "-c" => {
                out.ctx = val
                    .parse::<u32>()
                    .map_err(|e| format!("invalid --ctx {val}: {e}"))?;
            }
            "--kernels" => out.kernels = Some(val),
            other => return Err(format!("unknown flag: {other}")),
        }
    }
    Ok(out)
}

fn last_error_str() -> String {
    unsafe {
        let p = aot_last_error();
        if p.is_null() {
            "unknown aot-llm error".to_string()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

struct Engine {
    model: *mut AotModel,
    ctx: *mut AotCtx,
    n_vocab: usize,
    choice_token_ids: [u32; 16],
}

impl Drop for Engine {
    fn drop(&mut self) {
        unsafe {
            if !self.ctx.is_null() {
                aot_ctx_free(self.ctx);
            }
            if !self.model.is_null() {
                aot_close(self.model);
            }
        }
    }
}

impl Engine {
    fn open(args: &CliArgs) -> Result<Self, String> {
        let c_weights = match &args.weights {
            Some(p) => Some(CString::new(p.as_str()).map_err(|e| format!("invalid weights path: {e}"))?),
            None => None,
        };
        let c_kernels = match &args.kernels {
            Some(k) => Some(CString::new(k.as_str()).map_err(|e| format!("invalid kernels: {e}"))?),
            None => None,
        };

        let mut params = unsafe { aot_model_default_params() };
        params.n_threads = args.threads.max(1);
        params.device = 1; // AOT_DEVICE_CPU
        params.prefault = 1;
        if let Some(ref w) = c_weights {
            params.weights_path = w.as_ptr();
        }
        if let Some(ref k) = c_kernels {
            params.kernels = k.as_ptr();
        }

        let model = unsafe { aot_open(&params) };
        if model.is_null() {
            return Err(format!("aot_open failed: {}", last_error_str()));
        }

        let mut info = AotModelInfo {
            name: std::ptr::null(),
            arch: std::ptr::null(),
            file_type: std::ptr::null(),
            backend: std::ptr::null(),
            compiler: std::ptr::null(),
            n_params: 0,
            n_vocab: 0,
            n_ctx_train: 0,
            n_layer: 0,
            dim: 0,
            n_prefix_tokens: 0,
        };
        unsafe { aot_model_info_get(model, &mut info) };

        let ctx = unsafe { aot_ctx_new(model, args.ctx, 64) };
        if ctx.is_null() {
            unsafe { aot_close(model) };
            return Err(format!("aot_ctx_new failed: {}", last_error_str()));
        }

        let mut choice_token_ids = [0u32; 16];
        for (i, ch) in CHOICE_CHARS.iter().enumerate() {
            let mut buf = [0u8; 4];
            let s = ch.encode_utf8(&mut buf);
            let mut ids = [0u32; 4];
            let n = unsafe {
                aot_tokenize(
                    model,
                    s.as_ptr().cast::<c_char>(),
                    s.len(),
                    0,
                    0,
                    ids.as_mut_ptr(),
                    ids.len(),
                )
            };
            if n != 1 {
                unsafe {
                    aot_ctx_free(ctx);
                    aot_close(model);
                }
                return Err(format!(
                    "choice token '{ch}' tokenized to {n} ids (expected 1)"
                ));
            }
            choice_token_ids[i] = ids[0];
        }

        Ok(Self {
            model,
            ctx,
            n_vocab: info.n_vocab as usize,
            choice_token_ids,
        })
    }

    fn complete(&mut self, prompt: &str, allowed: &[bool; 16]) -> Result<(char, Vec<(char, f64)>), String> {
        let mut cap = prompt.len().saturating_add(16).max(64);
        let mut tokens = vec![0u32; cap];
        let mut n = unsafe {
            aot_tokenize(
                self.model,
                prompt.as_ptr().cast::<c_char>(),
                prompt.len(),
                0,
                1,
                tokens.as_mut_ptr(),
                tokens.len(),
            )
        };
        if n < 0 {
            return Err(format!("aot_tokenize failed: {}", last_error_str()));
        }
        if (n as usize) > cap {
            cap = n as usize;
            tokens.resize(cap, 0);
            n = unsafe {
                aot_tokenize(
                    self.model,
                    prompt.as_ptr().cast::<c_char>(),
                    prompt.len(),
                    0,
                    1,
                    tokens.as_mut_ptr(),
                    tokens.len(),
                )
            };
            if n < 0 {
                return Err(format!("aot_tokenize retry failed: {}", last_error_str()));
            }
        }
        tokens.truncate(n as usize);
        if tokens.is_empty() {
            return Err("empty tokenized prompt".to_string());
        }

        unsafe { aot_ctx_reset(self.ctx) };
        let rc = unsafe { aot_eval(self.ctx, tokens.as_ptr(), tokens.len(), 1) };
        if rc != 0 {
            return Err(format!("aot_eval failed: {}", last_error_str()));
        }

        let logits_ptr = unsafe { aot_logits(self.ctx) };
        if logits_ptr.is_null() {
            return Err("aot_logits returned NULL".to_string());
        }
        let logits = unsafe { slice::from_raw_parts(logits_ptr, self.n_vocab) };

        let mut masked = [f64::NEG_INFINITY; 16];
        let mut max_logit = f64::NEG_INFINITY;
        for i in 0..16 {
            if !allowed[i] {
                continue;
            }
            let tid = self.choice_token_ids[i] as usize;
            if tid < logits.len() {
                let v = f64::from(logits[tid]);
                masked[i] = v;
                if v > max_logit {
                    max_logit = v;
                }
            }
        }
        if !max_logit.is_finite() {
            return Err("no allowed choice logits available".to_string());
        }

        let mut sum_exp = 0.0f64;
        for &v in &masked {
            if v.is_finite() {
                sum_exp += (v - max_logit).exp();
            }
        }
        let log_z = max_logit + sum_exp.ln();

        let mut ranked: Vec<(char, f64)> = Vec::with_capacity(16);
        for i in 0..16 {
            if masked[i].is_finite() {
                ranked.push((CHOICE_CHARS[i], masked[i] - log_z));
            }
        }
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
        let top_char = ranked
            .first()
            .map(|(c, _)| *c)
            .ok_or_else(|| "no ranked choices".to_string())?;
        Ok((top_char, ranked))
    }
}

/// Parses `root ::= [0-9A-F]` or `root ::= "0" | "2" | "A"` into a 16-bit choice mask.
fn parse_allowed_mask_from_grammar(grammar: Option<&str>) -> [bool; 16] {
    let Some(g) = grammar else {
        return [true; 16];
    };
    let Some(rhs) = g.split("::=").nth(1) else {
        return [true; 16];
    };
    let rhs = rhs.trim();
    let mut allowed = [false; 16];
    let mut any = false;

    if rhs.starts_with('[') && rhs.ends_with(']') {
        let inner: Vec<char> = rhs[1..rhs.len() - 1].chars().collect();
        let mut idx = 0;
        while idx < inner.len() {
            if idx + 2 < inner.len() && inner[idx + 1] == '-' {
                let start = inner[idx];
                let end = inner[idx + 2];
                for (ci, &ch) in CHOICE_CHARS.iter().enumerate() {
                    if ch >= start && ch <= end {
                        allowed[ci] = true;
                        any = true;
                    }
                }
                idx += 3;
            } else {
                let ch = inner[idx];
                if let Some(ci) = CHOICE_CHARS.iter().position(|&c| c == ch) {
                    allowed[ci] = true;
                    any = true;
                }
                idx += 1;
            }
        }
    } else {
        for part in rhs.split('|') {
            let trimmed = part.trim().trim_matches('"');
            if trimmed.len() == 1 {
                if let Some(ch) = trimmed.chars().next() {
                    if let Some(ci) = CHOICE_CHARS.iter().position(|&c| c == ch) {
                        allowed[ci] = true;
                        any = true;
                    }
                }
            }
        }
    }

    if any {
        allowed
    } else {
        [true; 16]
    }
}

/// Minimal zero-dependency JSON string field extractor for flat `/completion` payloads.
fn extract_json_string(body: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let bytes = body.as_bytes();
    let mut pos = body.find(&needle)? + needle.len();
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos >= bytes.len() || bytes[pos] != b':' {
        return None;
    }
    pos += 1;
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos >= bytes.len() || bytes[pos] != b'"' {
        return None;
    }
    pos += 1;

    let mut out = String::new();
    let chars: Vec<char> = body[pos..].chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '"' => return Some(out),
            '\\' => {
                i += 1;
                if i >= chars.len() {
                    return None;
                }
                match chars[i] {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000C}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        if i + 4 >= chars.len() {
                            return None;
                        }
                        let hex: String = chars[i + 1..=i + 4].iter().collect();
                        let code = u16::from_str_radix(&hex, 16).ok()?;
                        if let Some(c) = char::from_u32(u32::from(code)) {
                            out.push(c);
                        }
                        i += 4;
                    }
                    other => out.push(other),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    None
}

fn write_http_json(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_client(mut stream: TcpStream, engine: &mut Engine) {
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    if method == "GET" && path == "/health" {
        write_http_json(&mut stream, "200 OK", r#"{"status":"ok"}"#);
        return;
    }

    if method != "POST" || path != "/completion" {
        write_http_json(&mut stream, "404 Not Found", r#"{"error":"not found"}"#);
        return;
    }

    let mut body_buf = vec![0u8; content_length.min(1024 * 1024)];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_json(&mut stream, "400 Bad Request", r#"{"error":"incomplete body"}"#);
        return;
    }
    let body_str = String::from_utf8_lossy(&body_buf);
    let Some(prompt) = extract_json_string(&body_str, "prompt") else {
        write_http_json(&mut stream, "400 Bad Request", r#"{"error":"missing prompt"}"#);
        return;
    };
    let grammar = extract_json_string(&body_str, "grammar");
    let allowed = parse_allowed_mask_from_grammar(grammar.as_deref());

    match engine.complete(&prompt, &allowed) {
        Ok((top_char, ranked)) => {
            let mut probs_json = String::new();
            for (i, (ch, logp)) in ranked.iter().enumerate() {
                if i > 0 {
                    probs_json.push(',');
                }
                probs_json.push_str(&format!(
                    r#"{{"token":"{ch}","logprob":{logp:.6}}}"#
                ));
            }
            let payload = format!(
                r#"{{"content":"{top_char}","completion_probabilities":[{{"content":"{top_char}","top_logprobs":[{probs_json}]}}]}}"#
            );
            write_http_json(&mut stream, "200 OK", &payload);
        }
        Err(e) => {
            let escaped = e.replace('\\', "\\\\").replace('"', "\\\"");
            write_http_json(
                &mut stream,
                "500 Internal Server Error",
                &format!(r#"{{"error":"{escaped}"}}"#),
            );
        }
    }
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("syki-decision-aot: {e}");
            process::exit(2);
        }
    };

    let mut engine = match Engine::open(&args) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("syki-decision-aot: {e}");
            process::exit(1);
        }
    };

    let addr = format!("{}:{}", args.host, args.port);
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("syki-decision-aot: bind {addr} failed: {e}");
            process::exit(1);
        }
    };

    for stream in listener.incoming().flatten() {
        handle_client(stream, &mut engine);
    }
}
