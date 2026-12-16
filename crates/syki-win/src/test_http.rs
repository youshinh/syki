//! Shared crate-internal HTTP test server helpers.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub(crate) struct MockHttpResponse {
    pub(crate) status_line: String,
    pub(crate) content_type: Option<String>,
    pub(crate) body: Vec<u8>,
    pub(crate) delay: Duration,
}

impl MockHttpResponse {
    pub(crate) fn json(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: Some("application/json".to_string()),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn text(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: Some("text/plain".to_string()),
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn binary(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: "200 OK".to_string(),
            content_type: None,
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn with_status(status_line: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: status_line.into(),
            content_type: None,
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

fn handle_http_connection(mut stream: TcpStream, resp: &MockHttpResponse) -> String {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    while let Ok(n) = stream.read(&mut tmp) {
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if complete_http_request_len(&buf).is_some() {
            break;
        }
    }
    if !resp.delay.is_zero() {
        std::thread::sleep(resp.delay);
    }
    let mut header = format!("HTTP/1.1 {}\r\n", resp.status_line);
    if let Some(ct) = &resp.content_type {
        header.push_str(&format!("Content-Type: {ct}\r\n"));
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
    let _ = stream.read(&mut tmp);
    String::from_utf8_lossy(&buf).to_string()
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
}
