#![allow(dead_code)]
//! ua-resolver-rs: standalone Rust port of `tools/ua_resolver.py`.
//!
//! Usage: ua-resolver [--port 8790] [--host 0.0.0.0]

mod collaps;
mod kinobase;
mod lordfilm;
mod resolvers;
mod streams;
mod util;
mod videohub;

use std::collections::HashMap;
use std::time::Duration;

use axum::body::Body;
use axum::extract::State;
use axum::http::header::{HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use util::*;

use crate::kinobase::{kinobase_episodes, kinobase_resolve, kinobase_search, ks_stream, KsBody};
use crate::lordfilm::{lf_episodes, lf_resolve, lf_search};
use crate::resolvers::{
    dm_resolve, dm_search, resolve, resolve_any, resolve_page, search, search_all, SEARCH_ORDER,
    PLAYERS,
};
use crate::streams::{
    at_stream, dm_stream, lf_stream, rt_resolve, rt_search, rt_stream, vl_stream,
};

#[derive(Clone, Default)]
struct AppState;

fn add_header(
    builder: axum::http::response::Builder,
    name: &str,
    value: &str,
) -> axum::http::response::Builder {
    match (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        (Ok(n), Ok(v)) => builder.header(n, v),
        _ => builder,
    }
}

fn json_response(status: u16, payload: &Value, is_head: bool) -> Response {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let len = bytes.len();
    let builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .header(CONTENT_LENGTH, len.to_string());
    let body = if is_head { Body::empty() } else { Body::from(bytes) };
    builder.body(body).unwrap_or_else(|_| Response::new(Body::empty()))
}

fn bytes_response(status: u16, headers: &[(String, String)], body: Vec<u8>, is_head: bool) -> Response {
    let len = body.len();
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        builder = add_header(builder, name, value);
    }
    builder = builder
        .header("Access-Control-Allow-Origin", "*")
        .header(CONTENT_LENGTH, len.to_string());
    let body = if is_head { Body::empty() } else { Body::from(body) };
    builder.body(body).unwrap_or_else(|_| Response::new(Body::empty()))
}

fn parse_query(uri: &Uri) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if !v.is_empty() {
                map.entry(k.into_owned()).or_insert_with(|| v.into_owned());
            }
        }
    }
    map
}

fn one(qs: &HashMap<String, String>, key: &str) -> String {
    qs.get(key).cloned().unwrap_or_default()
}

fn parse_i64_or(s: &str, fallback: i64) -> i64 {
    let t = s.trim();
    if t.is_empty() {
        fallback
    } else {
        t.parse::<i64>().unwrap_or(fallback)
    }
}

fn vl_resolve_unavailable(ident: &str, kind: &str) -> Value {
    json!({
        "ok": false,
        "error": "no_browser",
        "reason": "vidlink requires headless browser (Playwright), unavailable in ua-resolver-rs",
        "id": ident,
        "kind": kind,
    })
}

async fn handle(
    State(_state): State<AppState>,
    method: Method,
    uri: Uri,
    request_headers: HeaderMap,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return Response::builder()
            .status(StatusCode::NOT_IMPLEMENTED)
            .header(CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(CONTENT_LENGTH, "0")
            .body(Body::empty())
            .unwrap_or_else(|_| Response::new(Body::empty()));
    }
    let is_head = method == Method::HEAD;
    let path = uri.path().to_string();
    let qs = parse_query(&uri);
    let range = request_headers
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    match path.as_str() {
        "/health" => {
            let mut providers: Vec<&str> = PLAYERS.iter().map(|(n, _, _)| *n).collect();
            providers.sort();
            let mut search_names: Vec<&str> = SEARCH_ORDER.to_vec();
            search_names.sort();
            json_response(
                200,
                &json!({"ok": true, "providers": providers, "search": search_names}),
                is_head,
            )
        }
        "/resolve" => {
            let provider = one(&qs, "provider");
            let item_id = one(&qs, "id");
            let page = one(&qs, "page");
            let any_mode = one(&qs, "any");
            if !page.is_empty() {
                let result = if !any_mode.is_empty() {
                    resolve_any(&page).await
                } else {
                    resolve_page(&page).await
                };
                json_response(200, &result, is_head)
            } else if provider.is_empty() || item_id.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "provider and id required"}),
                    is_head,
                )
            } else if !item_id.chars().all(|c| c.is_ascii_digit()) {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "id must be numeric"}),
                    is_head,
                )
            } else {
                json_response(200, &resolve(&provider, &item_id).await, is_head)
            }
        }
        "/search" => {
            let provider = one(&qs, "provider");
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "q required"}),
                    is_head,
                )
            } else if provider.is_empty() || provider == "all" {
                json_response(200, &search_all(&query, None).await, is_head)
            } else if provider == "dailymotion" {
                json_response(200, &dm_search(&query).await, is_head)
            } else if search_spec_exists(&provider) {
                json_response(200, &search(&provider, &query).await, is_head)
            } else {
                json_response(
                    400,
                    &json!({"ok": false, "error": "unknown_provider", "reason": provider}),
                    is_head,
                )
            }
        }
        "/dm" => {
            let video_id = one(&qs, "id");
            if video_id.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "id required"}),
                    is_head,
                )
            } else {
                json_response(200, &dm_resolve(&video_id).await, is_head)
            }
        }
        "/rt-search" => {
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(200, &json!({"ok": true, "count": 0, "items": []}), is_head)
            } else {
                json_response(200, &rt_search(&query).await, is_head)
            }
        }
        "/kb-search" => {
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(200, &json!({"ok": true, "count": 0, "items": []}), is_head)
            } else {
                json_response(200, &kinobase_search(&query).await, is_head)
            }
        }
        "/kb" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &kinobase_resolve(&page).await, is_head)
            }
        }
        "/kb-episodes" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &kinobase_episodes(&page).await, is_head)
            }
        }
        KINOBASE_STREAM_PATH => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                kstream_response(&raw, range.as_deref(), is_head).await
            }
        }
        "/lf-search" => {
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(200, &json!({"ok": true, "count": 0, "items": []}), is_head)
            } else {
                json_response(200, &lf_search(&query).await, is_head)
            }
        }
        "/lf" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &lf_resolve(&page).await, is_head)
            }
        }
        "/lf-episodes" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &lf_episodes(&page).await, is_head)
            }
        }
        "/lfstream" => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                let (status, headers, body) = lf_stream(&raw, range.as_deref()).await;
                bytes_response(status, &headers, body, is_head)
            }
        }
        DMSTREAM_PATH => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                let (status, headers, body) = dm_stream(&raw, range.as_deref()).await;
                bytes_response(status, &headers, body, is_head)
            }
        }
        "/rt" => {
            let video_id = one(&qs, "id");
            if video_id.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "id required"}),
                    is_head,
                )
            } else {
                json_response(200, &rt_resolve(&video_id).await, is_head)
            }
        }
        ASHDI_STREAM_PATH => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                let (status, headers, body) = at_stream(&raw, range.as_deref()).await;
                bytes_response(status, &headers, body, is_head)
            }
        }
        RTUBE_STREAM_PATH => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                let (status, headers, body) = rt_stream(&raw, range.as_deref()).await;
                bytes_response(status, &headers, body, is_head)
            }
        }
        VIDLINK_STREAM_PATH => {
            let raw = one(&qs, "u");
            let hjson = one(&qs, "h");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                let (status, headers, body) = vl_stream(&raw, &hjson, range.as_deref()).await;
                bytes_response(status, &headers, body, is_head)
            }
        }
        "/collaps-search" => {
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(200, &json!({"ok": true, "count": 0, "items": []}), is_head)
            } else {
                json_response(200, &collaps::collaps_search(&query).await, is_head)
            }
        }
        "/collaps" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &collaps::collaps_resolve(&page).await, is_head)
            }
        }
        "/cstream" => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                collaps::collaps_stream(&raw, range.as_deref(), is_head).await
            }
        }
        "/vh-search" => {
            let query = one(&qs, "q");
            if query.is_empty() {
                json_response(200, &json!({"ok": true, "provider": "videohub", "count": 0, "items": []}), is_head)
            } else {
                json_response(200, &videohub::videohub_search(&query).await, is_head)
            }
        }
        "/vh" => {
            let page = one(&qs, "page");
            if page.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "page required"}),
                    is_head,
                )
            } else {
                json_response(200, &videohub::videohub_resolve(&page).await, is_head)
            }
        }
        "/vhstream" => {
            let raw = one(&qs, "u");
            if raw.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "u required"}),
                    is_head,
                )
            } else {
                videohub::videohub_stream(&raw, range.as_deref(), is_head).await
            }
        }
        "/vidlink" => {
            let ident = one(&qs, "id");
            let kind = {
                let k = one(&qs, "kind");
                if k.is_empty() { "movie".to_string() } else { k }
            };
            let season = parse_i64_or(&one(&qs, "s"), 1);
            let episode = parse_i64_or(&one(&qs, "e"), 1);
            let _ = (season, episode);
            if ident.is_empty() {
                json_response(
                    400,
                    &json!({"ok": false, "error": "bad_request", "reason": "id required"}),
                    is_head,
                )
            } else {
                json_response(200, &vl_resolve_unavailable(&ident, &kind), is_head)
            }
        }
        "/vidlink-search" => {
            let ident = one(&qs, "q").trim().to_string();
            let kind = {
                let k = one(&qs, "kind");
                if k.is_empty() { "movie".to_string() } else { k }
            };
            let season = parse_i64_or(&one(&qs, "s"), 1);
            let episode = parse_i64_or(&one(&qs, "e"), 1);
            let looks_like_id = re(r"(?i)^tt\d{5,10}$").is_match(&ident) || re(r"^\d{2,10}$").is_match(&ident);
            if ident.is_empty() || !looks_like_id {
                json_response(200, &json!({"ok": true, "count": 0, "items": []}), is_head)
            } else {
                let label = if kind == "tv" {
                    format!("{ident} ({kind} s{season}e{episode})")
                } else {
                    format!("{ident} ({kind})")
                };
                json_response(
                    200,
                    &json!({
                        "ok": true,
                        "count": 1,
                        "items": [{"id": ident, "title": label, "page": ident, "kind": kind}],
                    }),
                    is_head,
                )
            }
        }
        _ => json_response(404, &json!({"ok": false, "error": "not_found", "path": path}), is_head),
    }
}

fn search_spec_exists(provider: &str) -> bool {
    SEARCH_ORDER.contains(&provider)
}

async fn kstream_response(raw: &str, range: Option<&str>, is_head: bool) -> Response {
    let res = ks_stream(raw, range, is_head).await;
    match res.body {
        KsBody::Bytes(body) => {
            let mut builder = Response::builder()
                .status(StatusCode::from_u16(res.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
            let mut header_length: Option<String> = None;
            for (name, value) in &res.headers {
                if name.eq_ignore_ascii_case("content-length") {
                    header_length = Some(value.clone());
                    continue;
                }
                builder = add_header(builder, name, value);
            }
            builder = builder.header("Access-Control-Allow-Origin", "*");
            if is_head {
                builder = builder.header(CONTENT_LENGTH, header_length.unwrap_or_else(|| "0".to_string()));
                builder.body(Body::empty()).unwrap_or_else(|_| Response::new(Body::empty()))
            } else {
                let len = body.len();
                builder = builder.header(CONTENT_LENGTH, len.to_string());
                builder.body(Body::from(body)).unwrap_or_else(|_| Response::new(Body::empty()))
            }
        }
        KsBody::Upstream(resp) => {
            let status = resp.status().as_u16();
            let stream = resp.bytes_stream();
            let mut builder = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
            let mut declared_length: Option<String> = None;
            for (name, value) in &res.headers {
                if name.eq_ignore_ascii_case("content-length") {
                    declared_length = Some(value.clone());
                    continue;
                }
                builder = add_header(builder, name, value);
            }
            builder = builder.header("Access-Control-Allow-Origin", "*");
            if let Some(len) = declared_length {
                builder = builder.header(CONTENT_LENGTH, len);
            }
            builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| Response::new(Body::empty()))
        }
    }
}

fn parse_args() -> Result<(String, u16), String> {
    let mut host = "0.0.0.0".to_string();
    let mut port: u16 = 8790;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--help" || arg == "-h" {
            println!("usage: ua-resolver [-h] [--port PORT] [--host HOST]");
            std::process::exit(0);
        } else if arg == "--port" {
            i += 1;
            let Some(v) = args.get(i) else {
                return Err("argument --port: expected one argument".to_string());
            };
            port = v.parse::<u16>().map_err(|_| format!("argument --port: invalid int value: '{v}'"))?;
        } else if let Some(v) = arg.strip_prefix("--port=") {
            port = v.parse::<u16>().map_err(|_| format!("argument --port: invalid int value: '{v}'"))?;
        } else if arg == "--host" {
            i += 1;
            let Some(v) = args.get(i) else {
                return Err("argument --host: expected one argument".to_string());
            };
            host = v.clone();
        } else if let Some(v) = arg.strip_prefix("--host=") {
            host = v.to_string();
        } else {
            return Err(format!("unrecognized arguments: {arg}"));
        }
        i += 1;
    }
    Ok((host, port))
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() {
    let (host, port) = match parse_args() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ua-resolver: error: {e}");
            std::process::exit(2);
        }
    };
    set_local_base(port);
    let _ = &*HTTP;
    let app = Router::new().fallback(any(handle)).with_state(AppState);
    let listener = match tokio::net::TcpListener::bind((host.as_str(), port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("ua-resolver: failed to bind {host}:{port}: {e}");
            std::process::exit(1);
        }
    };
    println!("ua-resolver on http://{host}:{port}");
    println!("  providers: {:?}", {
        let mut v: Vec<&str> = PLAYERS.iter().map(|(n, _, _)| *n).collect();
        v.sort();
        v
    });
    println!("  search:    {:?}", {
        let mut v: Vec<&str> = SEARCH_ORDER.to_vec();
        v.sort();
        v
    });
    if let Err(e) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("ua-resolver: server error: {e}");
    }
}

// Keeps the timeout constant referenced for documentation/consistency.
#[allow(dead_code)]
const _ASSERT_TIMEOUT: Duration = Duration::from_secs(12);
