use crate::state::jni_post_cron_knock;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};

#[derive(Deserialize)]
struct KnockBody {
    title: String,
    text: String,
}

fn send_http(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
}

fn handle_client(mut stream: TcpStream, expected_token: &str) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        send_http(&mut stream, "400 Bad Request", "{\"ok\":false}");
        return;
    }
    let method = parts[0];
    let path = parts[1];

    let mut content_length: usize = 0;
    let mut token = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if kl == "content-length" {
                content_length = val.parse().unwrap_or(0).min(1024 * 1024);
            } else if kl == "x-moch-control-token" {
                token = val.to_string();
            }
        }
    }

    if token != expected_token {
        send_http(&mut stream, "401 Unauthorized", "{\"ok\":false}");
        return;
    }

    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_bytes).is_err() {
        send_http(&mut stream, "400 Bad Request", "{\"ok\":false}");
        return;
    }

    if method == "GET" && path == "/health" {
        send_http(&mut stream, "200 OK", "{\"ok\":true}");
        return;
    }

    if method == "POST" && path == "/knock" {
        match serde_json::from_slice::<KnockBody>(&body_bytes) {
            Ok(kb) => {
                let _ = jni_post_cron_knock(&kb.title, &kb.text);
                send_http(&mut stream, "200 OK", "{\"ok\":true}");
            }
            Err(_) => send_http(&mut stream, "400 Bad Request", "{\"ok\":false}"),
        }
        return;
    }

    send_http(&mut stream, "404 Not Found", "{\"ok\":false}");
}

pub fn start_control_server(token: String) -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind control server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("control local_addr: {e}"))?
        .port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let tok = token.clone();
            std::thread::spawn(move || handle_client(stream, &tok));
        }
    });
    Ok(port)
}
