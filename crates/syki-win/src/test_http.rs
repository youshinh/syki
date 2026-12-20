//! Shared crate-internal HTTP test server helpers.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub(crate) struct MockHttpResponse {
    pub(crate) status_line: String,
    pub(crate) content_type: Option<String>,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
    pub(crate) delay: Duration,
}

impl MockHttpResponse {
    pub(crate) fn json(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: Some("application/json".to_string()),
            headers: Vec::new(),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn text(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: Some("text/plain".to_string()),
            headers: Vec::new(),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn binary(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: "200 OK".to_string(),
            content_type: None,
            headers: Vec::new(),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn sse(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: "200 OK".to_string(),
            content_type: Some("text/event-stream".to_string()),
            headers: Vec::new(),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn with_status(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: None,
            headers: Vec::new(),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn redirect(status_line: impl Into<String>, location: impl Into<String>) -> Self {
        Self::with_status(status_line, Vec::new()).with_header("Location", location)
    }

    pub(crate) fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub(crate) fn with_content_type(mut self, content_type: impl Into<String>) -> Self {
        self.content_type = Some(content_type.into());
        self
    }

    pub(crate) fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

/// Captured raw HTTP/1.1 request with convenience accessors for assertions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CapturedHttpRequest {
    raw: String,
}

impl CapturedHttpRequest {
    pub(crate) fn new(raw: String) -> Self {
        Self { raw }
    }

    pub(crate) fn raw(&self) -> &str {
        &self.raw
    }

    pub(crate) fn request_line(&self) -> &str {
        self.raw.split("\r\n").next().unwrap_or("")
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        let head = self
            .raw
            .split_once("\r\n\r\n")
            .map(|(h, _)| h)
            .unwrap_or(&self.raw);
        for line in head.split("\r\n").skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case(name) {
                    return Some(v.trim());
                }
            }
        }
        None
    }

    pub(crate) fn body(&self) -> &str {
        self.raw
            .split_once("\r\n\r\n")
            .map(|(_, b)| b)
            .unwrap_or("")
    }
}

/// Allocates and immediately releases an ephemeral loopback TCP port so tests
/// can deterministically exercise connection-refused transport errors.
pub(crate) fn unused_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local_addr").port()
}

/// Reads a single complete HTTP/1.1 request (headers + `Content-Length` body)
/// from `stream` using [`complete_http_request_len`].
pub(crate) fn read_http_request(stream: &mut TcpStream) -> Option<String> {
    read_http_request_with_stop(stream, None)
}

fn read_http_request_with_stop(
    stream: &mut TcpStream,
    stop: Option<&AtomicBool>,
) -> Option<String> {
    let poll_timeout = if stop.is_some() {
        Duration::from_millis(50)
    } else {
        Duration::from_secs(2)
    };
    let _ = stream.set_read_timeout(Some(poll_timeout));
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    loop {
        if let Some(len) = complete_http_request_len(&buf) {
            return Some(String::from_utf8_lossy(&buf[..len]).to_string());
        }
        if let Some(flag) = stop {
            if flag.load(Ordering::Acquire) {
                return None;
            }
        }
        if Instant::now() >= deadline {
            return (!buf.is_empty()).then(|| String::from_utf8_lossy(&buf).to_string());
        }
        match stream.read(&mut tmp) {
            Ok(0) => return (!buf.is_empty()).then(|| String::from_utf8_lossy(&buf).to_string()),
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                if stop.is_none() {
                    return (!buf.is_empty()).then(|| String::from_utf8_lossy(&buf).to_string());
                }
            }
            Err(_) => return (!buf.is_empty()).then(|| String::from_utf8_lossy(&buf).to_string()),
        }
    }
}

fn write_http_response(stream: &mut TcpStream, resp: &MockHttpResponse, stop: Option<&AtomicBool>) {
    if !resp.delay.is_zero() {
        let deadline = Instant::now() + resp.delay;
        while Instant::now() < deadline {
            if stop.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }
    let mut header = format!("HTTP/1.1 {}\r\n", resp.status_line);
    if let Some(ct) = &resp.content_type {
        header.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    for (name, value) in &resp.headers {
        header.push_str(&format!("{name}: {value}\r\n"));
    }
    header.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        resp.body.len()
    ));
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&resp.body);
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Write);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let mut tmp = [0u8; 256];
    let _ = stream.read(&mut tmp);
}

fn handle_http_connection(mut stream: TcpStream, resp: &MockHttpResponse) -> String {
    let req = read_http_request(&mut stream).unwrap_or_default();
    write_http_response(&mut stream, resp, None);
    req
}

/// RAII loopback HTTP/1.1 mock server that automatically stops and joins its
/// background thread when dropped or explicitly finished.
pub(crate) struct MockHttpServer {
    base_url: String,
    hits: Arc<AtomicUsize>,
    captured: Arc<Mutex<Vec<CapturedHttpRequest>>>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockHttpServer {
    /// Spawns a server that handles a single request with `response`.
    pub(crate) fn one_shot(response: MockHttpResponse) -> Self {
        Self::scripted(vec![response])
    }

    /// Spawns a server that serves `responses` in order, one per accepted connection.
    pub(crate) fn scripted(responses: Vec<MockHttpResponse>) -> Self {
        let count = responses.len();
        let mut iter = responses.into_iter();
        Self::with_handler(count, move |_idx, _req| {
            iter.next()
                .unwrap_or_else(|| MockHttpResponse::with_status("500 Internal Server Error", []))
        })
    }

    /// Spawns a callback-driven server that handles up to `expected_requests`
    /// connections, invoking `handler(index, &captured_request)` for each.
    pub(crate) fn with_handler<F>(expected_requests: usize, mut handler: F) -> Self
    where
        F: FnMut(usize, &CapturedHttpRequest) -> MockHttpResponse + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking loopback");
        let addr = listener.local_addr().expect("local_addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(Mutex::new(Vec::with_capacity(expected_requests)));
        let stop = Arc::new(AtomicBool::new(false));

        let hits_bg = Arc::clone(&hits);
        let captured_bg = Arc::clone(&captured);
        let stop_bg = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let mut handled = 0usize;
            while handled < expected_requests && !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let raw = read_http_request_with_stop(&mut stream, Some(&stop_bg))
                            .unwrap_or_default();
                        if stop_bg.load(Ordering::Acquire) && raw.is_empty() {
                            break;
                        }
                        let req = CapturedHttpRequest::new(raw);
                        hits_bg.fetch_add(1, Ordering::SeqCst);
                        if let Ok(mut guard) = captured_bg.lock() {
                            guard.push(req.clone());
                        }
                        let resp = handler(handled, &req);
                        write_http_response(&mut stream, &resp, Some(&stop_bg));
                        handled += 1;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            hits,
            captured,
            stop,
            handle: Some(handle),
        }
    }

    /// Spawns a guard server that accepts connections, counts hits, and closes
    /// them immediately so tests can assert zero network traffic occurred.
    pub(crate) fn zero_hit_guard() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind guard server");
        listener
            .set_nonblocking(true)
            .expect("set nonblocking guard listener");
        let addr = listener.local_addr().expect("local_addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));

        let hits_bg = Arc::clone(&hits);
        let stop_bg = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((_stream, _)) => {
                        hits_bg.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            hits,
            captured,
            stop,
            handle: Some(handle),
        }
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn hit_count(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    /// Stops the server thread, joins it cleanly, and returns all captured requests.
    pub(crate) fn finish(mut self) -> Vec<CapturedHttpRequest> {
        self.shutdown_inner();
        self.captured
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn shutdown_inner(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

enum StallBehavior {
    BeforeHeaders,
    MidStream {
        total_len: usize,
        initial_chunk: Vec<u8>,
    },
}

/// RAII loopback HTTP/1.1 server that stalls either before sending response headers
/// or mid-stream after sending headers and an initial chunk, holding the socket open
/// until dropped.
pub(crate) struct StallingHttpServer {
    base_url: String,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl StallingHttpServer {
    pub(crate) fn before_headers() -> Self {
        Self::spawn(StallBehavior::BeforeHeaders)
    }

    pub(crate) fn mid_stream(total_len: usize, initial_chunk: impl Into<Vec<u8>>) -> Self {
        Self::spawn(StallBehavior::MidStream {
            total_len,
            initial_chunk: initial_chunk.into(),
        })
    }

    fn spawn(behavior: StallBehavior) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stalling loopback");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking stalling loopback");
        let addr = listener.local_addr().expect("local_addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let handle = std::thread::spawn(move || {
            let mut stream = loop {
                if stop_bg.load(Ordering::Acquire) {
                    return;
                }
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            };
            let _ = stream.set_nonblocking(false);
            let _ = read_http_request_with_stop(&mut stream, Some(&stop_bg));
            if stop_bg.load(Ordering::Acquire) {
                return;
            }
            if let StallBehavior::MidStream {
                total_len,
                initial_chunk,
            } = behavior
            {
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&initial_chunk);
                let _ = stream.flush();
            }
            let max_wait = Instant::now() + Duration::from_secs(30);
            while !stop_bg.load(Ordering::Acquire) && Instant::now() < max_wait {
                std::thread::sleep(Duration::from_millis(10));
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            stop,
            handle: Some(handle),
        }
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }
}

impl Drop for StallingHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// Spawns a one-shot loopback HTTP/1.1 server that serves `response` and returns `(base_url, join_handle)`
/// where joining yields the captured raw HTTP request string.
pub(crate) fn spawn_one_shot_http_server(
    response: MockHttpResponse,
) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local_addr");
    let handle = std::thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            handle_http_connection(stream, &response)
        } else {
            String::new()
        }
    });
    (format!("http://{addr}"), handle)
}

/// Convenience wrapper for a one-shot JSON HTTP/1.1 mock server.
pub(crate) fn spawn_one_shot_json_server(
    status_line: impl Into<String>,
    body: impl Into<String>,
) -> (String, std::thread::JoinHandle<String>) {
    spawn_one_shot_http_server(MockHttpResponse::json(
        status_line,
        body.into().into_bytes(),
    ))
}

/// Spawns a scripted multi-shot loopback HTTP/1.1 server that serves each response in order
/// and returns `(base_url, join_handle)` where joining yields all captured raw HTTP request strings.
pub(crate) fn spawn_scripted_http_server(
    responses: Vec<MockHttpResponse>,
) -> (String, std::thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local_addr");
    let handle = std::thread::spawn(move || {
        let mut captured = Vec::with_capacity(responses.len());
        for resp in &responses {
            if let Ok((stream, _)) = listener.accept() {
                captured.push(handle_http_connection(stream, resp));
            }
        }
        captured
    });
    (format!("http://{addr}"), handle)
}

/// Returns the total byte length (headers + body) of the first complete HTTP/1.1
/// request buffered in `buf`, or `None` if headers or `Content-Length` body bytes
/// are still incomplete.
pub(crate) fn complete_http_request_len(buf: &[u8]) -> Option<usize> {
    let pos = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let end = pos + 4;
    let headers = String::from_utf8_lossy(&buf[..pos]);
    let mut content_len = 0usize;
    for line in headers.lines() {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let total_len = end.checked_add(content_len)?;
    (buf.len() >= total_len).then_some(total_len)
}

pub(crate) fn spawn_keep_alive_json_server(
    resp_body: &'static str,
    delay: Duration,
) -> (
    String,
    Arc<AtomicUsize>,
    Arc<AtomicUsize>,
    Arc<AtomicBool>,
    std::thread::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind keep-alive listener");
    listener.set_nonblocking(true).expect("set_nonblocking");
    let addr = listener.local_addr().expect("local_addr");
    let accepted = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicBool::new(false));

    let acc_bg = Arc::clone(&accepted);
    let req_bg = Arc::clone(&requests);
    let done_bg = Arc::clone(&done);
    let handle = std::thread::spawn(move || {
        let mut workers = Vec::new();
        while !done_bg.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    acc_bg.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
                    let req_w = Arc::clone(&req_bg);
                    let done_w = Arc::clone(&done_bg);
                    workers.push(std::thread::spawn(move || {
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 2048];
                        loop {
                            loop {
                                if let Some(req_len) = complete_http_request_len(&buf) {
                                    buf.drain(..req_len);
                                    break;
                                }
                                match stream.read(&mut tmp) {
                                    Ok(0) => return,
                                    Ok(n) => buf.extend_from_slice(&tmp[..n]),
                                    Err(e)
                                        if matches!(
                                            e.kind(),
                                            std::io::ErrorKind::TimedOut
                                                | std::io::ErrorKind::WouldBlock
                                        ) =>
                                    {
                                        if done_w.load(Ordering::Acquire) {
                                            return;
                                        }
                                    }
                                    Err(_) => return,
                                }
                            }
                            req_w.fetch_add(1, Ordering::SeqCst);
                            if !delay.is_zero() {
                                let deadline = Instant::now() + delay;
                                while Instant::now() < deadline {
                                    if done_w.load(Ordering::Acquire) {
                                        return;
                                    }
                                    std::thread::sleep(Duration::from_millis(10));
                                }
                            }
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{resp_body}",
                                resp_body.len()
                            );
                            if stream.write_all(resp.as_bytes()).is_err() || stream.flush().is_err()
                            {
                                return;
                            }
                        }
                    }));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
        for w in workers {
            let _ = w.join();
        }
    });

    (format!("http://{addr}"), accepted, requests, done, handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn complete_http_request_len_handles_partial_and_case_insensitive_headers() {
        assert_eq!(
            complete_http_request_len(b"POST / HTTP/1.1\r\nHost: x"),
            None
        );

        let partial = b"POST / HTTP/1.1\r\nCoNtEnT-LeNgTh: 5\r\n\r\nhel";
        assert_eq!(complete_http_request_len(partial), None);

        let exact = b"POST / HTTP/1.1\r\nCoNtEnT-LeNgTh: 5\r\n\r\nhello";
        assert_eq!(complete_http_request_len(exact), Some(exact.len()));

        let pipelined = b"POST / HTTP/1.1\r\ncontent-length: 2\r\n\r\nokGET / HTTP/1.1\r\n\r\n";
        assert_eq!(
            complete_http_request_len(pipelined),
            Some(b"POST / HTTP/1.1\r\ncontent-length: 2\r\n\r\nok".len())
        );

        let no_body = b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(complete_http_request_len(no_body), Some(no_body.len()));
    }

    #[test]
    fn keep_alive_server_reuses_connection_and_handles_partial_writes() {
        let (base_url, accepted, requests, done, handle) =
            spawn_keep_alive_json_server(r#"{"ok":true}"#, Duration::ZERO);
        let addr = base_url.strip_prefix("http://").expect("http prefix");

        let mut stream = TcpStream::connect(addr).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read timeout");

        for _ in 0..2 {
            stream
                .write_all(b"POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n")
                .expect("write headers");
            stream.flush().expect("flush headers");
            std::thread::sleep(Duration::from_millis(10));
            stream.write_all(b"ping").expect("write body");
            stream.flush().expect("flush body");

            let mut resp = Vec::new();
            let mut tmp = [0u8; 256];
            while complete_http_request_len(&resp).is_none() {
                let n = stream.read(&mut tmp).expect("read response");
                assert!(n > 0, "unexpected EOF");
                resp.extend_from_slice(&tmp[..n]);
            }
            let text = String::from_utf8_lossy(&resp);
            assert!(text.ends_with(r#"{"ok":true}"#), "unexpected resp: {text}");
        }

        drop(stream);
        done.store(true, Ordering::Release);
        handle.join().expect("server thread");

        assert_eq!(accepted.load(Ordering::SeqCst), 1);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn keep_alive_server_exits_promptly_when_done_during_delay() {
        let (base_url, _accepted, _requests, done, handle) =
            spawn_keep_alive_json_server(r#"{"late":true}"#, Duration::from_secs(5));
        let addr = base_url.strip_prefix("http://").expect("http prefix");

        let mut stream = TcpStream::connect(addr).expect("connect");
        stream
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .expect("write request");
        stream.flush().expect("flush");
        std::thread::sleep(Duration::from_millis(30));

        let started = Instant::now();
        done.store(true, Ordering::Release);
        handle.join().expect("server thread");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "server shutdown took too long: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn one_shot_and_scripted_servers_capture_requests_and_serve_custom_responses() {
        let (base_url, handle) = spawn_scripted_http_server(vec![
            MockHttpResponse::json("200 OK", r#"{"step":1}"#),
            MockHttpResponse::binary(b"raw-bytes".to_vec()),
            MockHttpResponse::with_status("401 Unauthorized", Vec::new()),
        ]);
        let addr = base_url.strip_prefix("http://").expect("http prefix");

        let mut bodies = Vec::new();
        for path in ["/one", "/two", "/three"] {
            let mut stream = TcpStream::connect(addr).expect("connect");
            let req = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n");
            stream.write_all(req.as_bytes()).expect("write request");
            stream.flush().expect("flush");
            let mut resp = Vec::new();
            stream.read_to_end(&mut resp).expect("read response");
            bodies.push(String::from_utf8_lossy(&resp).to_string());
        }

        let captured = handle.join().expect("scripted server thread");
        assert_eq!(captured.len(), 3);
        assert!(captured[0].starts_with("GET /one "));
        assert!(captured[1].starts_with("GET /two "));
        assert!(captured[2].starts_with("GET /three "));
        assert!(bodies[0].contains("Content-Type: application/json\r\n"));
        assert!(bodies[0].ends_with(r#"{"step":1}"#));
        assert!(!bodies[1].contains("Content-Type:"));
        assert!(bodies[1].ends_with("raw-bytes"));
        assert!(bodies[2].starts_with("HTTP/1.1 401 Unauthorized\r\n"));
    }

    #[test]
    fn mock_http_server_captures_requests_and_serves_scripted_sse_and_custom_types() {
        let server = MockHttpServer::scripted(vec![
            MockHttpResponse::sse("data: hi\n\n"),
            MockHttpResponse::with_status("201 Created", b"ok".to_vec())
                .with_content_type("application/x-custom"),
        ]);
        let addr = server
            .base_url()
            .strip_prefix("http://")
            .expect("http prefix")
            .to_string();

        let mut s1 = TcpStream::connect(&addr).expect("connect 1");
        let body1 = r#"{"stream":true}"#;
        let req1 = format!(
            "POST /v1/chat HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer secret-123\r\nContent-Length: {}\r\n\r\n{body1}",
            body1.len()
        );
        s1.write_all(req1.as_bytes()).expect("write 1");
        s1.flush().expect("flush 1");
        let mut resp1 = Vec::new();
        s1.read_to_end(&mut resp1).expect("read 1");
        let resp1_text = String::from_utf8_lossy(&resp1);
        assert!(resp1_text.contains("Content-Type: text/event-stream\r\n"));
        assert!(resp1_text.ends_with("data: hi\n\n"));

        let mut s2 = TcpStream::connect(&addr).expect("connect 2");
        s2.write_all(b"GET /items HTTP/1.1\r\nHost: localhost\r\nX-Custom-Key: val\r\n\r\n")
            .expect("write 2");
        s2.flush().expect("flush 2");
        let mut resp2 = Vec::new();
        s2.read_to_end(&mut resp2).expect("read 2");
        let resp2_text = String::from_utf8_lossy(&resp2);
        assert!(resp2_text.starts_with("HTTP/1.1 201 Created\r\n"));
        assert!(resp2_text.contains("Content-Type: application/x-custom\r\n"));
        assert!(resp2_text.ends_with("ok"));

        assert_eq!(server.hit_count(), 2);
        let captured = server.finish();
        assert_eq!(captured.len(), 2);
        assert_eq!(captured[0].request_line(), "POST /v1/chat HTTP/1.1");
        assert_eq!(
            captured[0].header("authorization"),
            Some("Bearer secret-123")
        );
        assert_eq!(captured[0].body(), body1);
        assert!(captured[0]
            .raw()
            .contains("Authorization: Bearer secret-123"));
        assert_eq!(captured[1].request_line(), "GET /items HTTP/1.1");
        assert_eq!(captured[1].header("x-custom-key"), Some("val"));
        assert_eq!(captured[1].body(), "");
    }

    #[test]
    fn mock_http_server_handler_and_delayed_drop_shutdown_promptly() {
        let flag = Arc::new(AtomicBool::new(false));
        let flag_srv = Arc::clone(&flag);
        let server = MockHttpServer::with_handler(1, move |idx, req| {
            assert_eq!(idx, 0);
            assert!(req.request_line().starts_with("POST /slow "));
            flag_srv.store(true, Ordering::SeqCst);
            MockHttpResponse::json("200 OK", r#"{"slow":true}"#).with_delay(Duration::from_secs(5))
        });
        let addr = server
            .base_url()
            .strip_prefix("http://")
            .expect("http prefix")
            .to_string();

        let mut stream = TcpStream::connect(&addr).expect("connect");
        stream
            .write_all(b"POST /slow HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\nhi")
            .expect("write");
        stream.flush().expect("flush");

        let deadline = Instant::now() + Duration::from_secs(1);
        while !flag.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            flag.load(Ordering::SeqCst),
            "handler should have been invoked"
        );

        let started = Instant::now();
        drop(server);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "MockHttpServer drop took too long: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn zero_hit_guard_counts_hits_and_unused_loopback_port_is_closed() {
        let guard = MockHttpServer::zero_hit_guard();
        assert_eq!(guard.hit_count(), 0);
        let addr = guard
            .base_url()
            .strip_prefix("http://")
            .expect("http prefix")
            .to_string();
        let _stream = TcpStream::connect(&addr).expect("connect guard");
        let deadline = Instant::now() + Duration::from_secs(1);
        while guard.hit_count() == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(guard.hit_count(), 1);
        drop(guard);

        let closed_port = unused_loopback_port();
        assert!(closed_port > 0);
        assert!(TcpStream::connect(("127.0.0.1", closed_port)).is_err());
    }
}
