//! Shared crate-internal HTTP test server helpers.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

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
}
