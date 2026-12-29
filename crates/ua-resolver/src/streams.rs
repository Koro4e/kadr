//! Stream proxies and HLS rewriting: Dailymotion, Rutube, Ashdi, LordFilm, VidLink.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Captures;
use reqwest::header::RANGE;
use reqwest::{Method, Response};
use serde_json::{json, Value};
use crate::util::*;

pub type BytesResp = (u16, Vec<(String, String)>, Vec<u8>);

fn text_headers() -> Vec<(String, String)> {
    vec![("content-type".to_string(), "text/plain; charset=utf-8".to_string())]
}

fn mpegurl_headers() -> Vec<(String, String)> {
    vec![("content-type".to_string(), "application/vnd.apple.mpegurl".to_string())]
}

/// Python `b"#EXTM3U" in body[:16]`.
pub fn is_m3u8(body: &[u8]) -> bool {
    let head = &body[..body.len().min(16)];
    head.windows(7).any(|w| w == b"#EXTM3U")
}

fn error_from_request(e: FetchError, max: usize) -> BytesResp {
    match e.status {
        Some(code) => (code, text_headers(), format!("upstream {code}").into_bytes()),
        None => (502, text_headers(), e.reason(max).into_bytes()),
    }
}

fn attr_uri_re() -> regex::Regex {
    re(r#"URI="([^"]+)""#)
}

/// Python `_rewrite_generic(body, base_url, alias, extra_query="")`.
pub fn rewrite_generic(body: &str, base_url: &str, alias: &str, extra_query: &str) -> String {
    let uri_re = attr_uri_re();
    let mut out_lines: Vec<String> = Vec::new();
    for line in body.lines() {
        let stripped = line.trim();
        if stripped.is_empty() {
            out_lines.push(line.to_string());
            continue;
        }
        if stripped.starts_with('#') {
            let replaced = uri_re
                .replace_all(line, |caps: &Captures| {
                    let target = urljoin(base_url, caps.get(1).unwrap().as_str());
                    format!("URI=\"{alias}?u={}{extra_query}\"", quote(&target, ""))
                })
                .into_owned();
            out_lines.push(replaced);
            continue;
        }
        let target = urljoin(base_url, stripped);
        out_lines.push(format!("{alias}?u={}{extra_query}", quote(&target, "")));
    }
    format!("{}\n", out_lines.join("\n"))
}

/// Python `_rewrite_playlist(body, base_url)` for Dailymotion.
pub fn rewrite_playlist(body: &str, base_url: &str) -> String {
    let uri_re = attr_uri_re();
    let mut out_lines: Vec<String> = Vec::new();
    for line in body.lines() {
        let stripped = line.trim();
        if stripped.is_empty() {
            out_lines.push(line.to_string());
            continue;
        }
        if stripped.starts_with('#') {
            let replaced = uri_re
                .replace_all(line, |caps: &Captures| {
                    let target = urljoin(base_url, caps.get(1).unwrap().as_str());
                    format!("URI=\"{DMSTREAM_PATH}?u={}\"", quote(&target, ""))
                })
                .into_owned();
            out_lines.push(replaced);
            continue;
        }
        let target = urljoin(base_url, stripped);
        out_lines.push(format!("{DMSTREAM_PATH}?u={}", quote(&target, "")));
    }
    format!("{}\n", out_lines.join("\n"))
}

// --- Dailymotion stream + cache ------------------------------------------------

static DM_CACHE: LazyLock<Mutex<HashMap<String, (Instant, String)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn dm_proxy_target(raw: &str) -> Result<String, String> {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    let allowed = host == "dailymotion.com"
        || host.ends_with(".dailymotion.com")
        || host == "dmcdn.net"
        || host.ends_with(".dmcdn.net");
    if scheme != "https" || !allowed {
        return Err(format!("host '{host}' is not an allowed dailymotion CDN"));
    }
    Ok(raw.to_string())
}

pub async fn dm_stream(raw: &str, range_header: Option<&str>) -> BytesResp {
    let target = match dm_proxy_target(raw) {
        Ok(t) => t,
        Err(msg) => return (400, text_headers(), msg.into_bytes()),
    };

    let cache_key = target.split('?').next().unwrap_or(&target).to_string();
    {
        let cache = lock(&DM_CACHE);
        if let Some((at, text)) = cache.get(&cache_key) {
            if at.elapsed() < Duration::from_secs(1200) {
                let rewritten = rewrite_playlist(text, &target);
                return (200, mpegurl_headers(), rewritten.into_bytes());
            }
        }
    }

    let mut headers: Vec<(&str, &str)> = vec![
        ("User-Agent", UA),
        ("Referer", DM_REFERER),
        ("Accept", "*/*"),
    ];
    if let Some(r) = range_header {
        headers.push(("Range", r));
    }
    let resp = match request_ok(&HTTP.plain, Method::GET, &target, &headers).await {
        Ok(r) => r,
        Err(e) => return error_from_request(e, 200),
    };
    let status = resp.status().as_u16();
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let content_range = header_ci(&resp, "content-range");
    let content_length = header_ci(&resp, "content-length");
    let body = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => {
            return (
                502,
                text_headers(),
                truncate_chars(&format!("stream read failed: {e}"), 200).into_bytes(),
            )
        }
    };

    let target_path = target.split('?').next().unwrap_or(&target);
    if ctype.starts_with("application/vnd.apple.mpegurl") || target_path.ends_with(".m3u8") {
        let text = String::from_utf8_lossy(&body).into_owned();
        if text.trim_start().starts_with("#EXTM3U") {
            {
                let mut cache = lock(&DM_CACHE);
                cache.insert(cache_key, (Instant::now(), text.clone()));
            }
            let rewritten = rewrite_playlist(&text, &target);
            return (200, mpegurl_headers(), rewritten.into_bytes());
        }
    }

    let mut out = vec![("content-type".to_string(), ctype)];
    if let Some(v) = content_range {
        out.push(("content-range".to_string(), v));
    }
    if let Some(v) = content_length {
        out.push(("content-length".to_string(), v));
    }
    (status, out, body)
}

// --- Rutube --------------------------------------------------------------------

const RUTUBE_HOSTS: [&str; 2] = ["rutube.ru", "rtbcdn.ru"];

pub async fn rt_search(query: &str) -> Value {
    let url = format!(
        "https://rutube.ru/api/search/video/?query={}&limit=24",
        quote(query, "/")
    );
    let raw = match fetch(&url, Some(RUTUBE_REFERER), None).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };
    let payload: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e.to_string(), 160)}),
    };
    let noise = [
        "трейлер", "trailer", "обзор", "разбор", "реакция", "клип",
        "саундтрек", "музыка", "интервью", "нарезка", "моменты", "теории",
        "факты", "как снимали", "смотрит", "мнение",
    ];
    let mut items = Vec::new();
    if let Some(results) = payload.get("results").and_then(Value::as_array) {
        for video in results {
            let Some(vid) = video.get("id").filter(|v| truthy(Some(v))) else {
                continue;
            };
            let vid_s = py_str(vid);
            let duration_value = video
                .get("duration")
                .filter(|d| truthy(Some(d)))
                .cloned()
                .unwrap_or(json!(0));
            let duration = duration_value.as_f64().unwrap_or(0.0);
            if duration < MIN_TITLE_SECONDS {
                continue;
            }
            let title = text(video.get("title")).trim().to_string();
            let low = title.to_lowercase();
            if noise.iter().any(|w| low.contains(w)) {
                continue;
            }
            let author = video
                .get("author")
                .and_then(|a| a.get("name"))
                .cloned()
                .unwrap_or(Value::Null);
            items.push(json!({
                "title": if title.is_empty() { vid_s.clone() } else { title },
                "id": vid_s,
                "duration": duration_value,
                "poster": video.get("thumbnail_url").cloned().unwrap_or(Value::Null),
                "page": format!("https://rutube.ru/video/{vid_s}/"),
                "author": author,
            }));
        }
    }
    json!({"ok": true, "provider": "rutube", "query": query, "count": items.len(), "items": items})
}

pub async fn rt_resolve(video_id: &str) -> Value {
    let video_id = video_id.trim();
    if !re(r"^[a-zA-Z0-9]{8,40}$").is_match(video_id) {
        return json!({"ok": false, "error": "bad_request", "reason": "bad rutube id"});
    }
    let url = format!("https://rutube.ru/api/play/options/{video_id}/");
    let raw = match fetch(&url, Some(RUTUBE_REFERER), None).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };
    let payload: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e.to_string(), 160)}),
    };
    let balancer = payload.get("video_balancer");
    let master_value = balancer
        .and_then(|b| b.get("m3u8"))
        .filter(|v| truthy(Some(v)))
        .or_else(|| balancer.and_then(|b| b.get("default")).filter(|v| truthy(Some(v))));
    let Some(master) = master_value.map(py_str) else {
        return json!({"ok": false, "error": "no_stream", "id": video_id});
    };
    json!({
        "ok": true,
        "provider": "rutube",
        "id": video_id,
        "url": format!("{}{}?u={}", local_base(), RTUBE_STREAM_PATH, quote(&master, "")),
        "upstream": master,
        "title": payload.get("title").cloned().unwrap_or(Value::Null),
        "duration": payload.get("duration").cloned().unwrap_or(Value::Null),
    })
}

pub async fn rt_stream(raw: &str, range_header: Option<&str>) -> BytesResp {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    let allowed = RUTUBE_HOSTS
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")));
    if scheme != "https" || !allowed {
        return (400, text_headers(), b"host not allowed".to_vec());
    }
    let mut headers: Vec<(&str, &str)> = vec![
        ("User-Agent", UA),
        ("Referer", RUTUBE_REFERER),
        ("Accept", "*/*"),
    ];
    if let Some(r) = range_header {
        headers.push(("Range", r));
    }
    proxy_generic(raw, &headers, RTUBE_STREAM_PATH).await
}

/// Shared body of at_stream / rt_stream: fetch bytes, rewrite HLS, pass through else.
async fn proxy_generic(raw: &str, headers: &[(&str, &str)], alias: &str) -> BytesResp {
    let resp = match request_ok(&HTTP.plain, Method::GET, raw, headers).await {
        Ok(r) => r,
        Err(e) => return error_from_request(e, 160),
    };
    let status = resp.status().as_u16();
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let content_range = header_ci(&resp, "content-range");
    let body = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => {
            return (
                502,
                text_headers(),
                format!("stream read failed: {e}").into_bytes(),
            )
        }
    };
    if is_m3u8(&body) {
        let text = String::from_utf8_lossy(&body).into_owned();
        let rewritten = rewrite_generic(&text, raw, alias, "");
        return (200, mpegurl_headers(), rewritten.into_bytes());
    }
    let mut out = vec![("content-type".to_string(), ctype)];
    if let Some(v) = content_range {
        out.push(("content-range".to_string(), v));
    }
    (status, out, body)
}

// --- Ashdi ---------------------------------------------------------------------

pub async fn at_stream(raw: &str, range_header: Option<&str>) -> BytesResp {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    if scheme != "https" || !(host == "ashdi.vip" || host.ends_with(".ashdi.vip")) {
        return (400, text_headers(), b"host not allowed".to_vec());
    }
    let mut headers: Vec<(&str, &str)> = vec![
        ("User-Agent", UA),
        ("Referer", ASHDI_REFERER),
        ("Accept", "*/*"),
    ];
    if let Some(r) = range_header {
        headers.push(("Range", r));
    }
    proxy_generic(raw, &headers, ASHDI_STREAM_PATH).await
}

// --- LordFilm audio labels + stream -------------------------------------------

static LF_AUDIO_LABELS: LazyLock<Mutex<HashMap<String, (Instant, HashMap<i64, String>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn lf_store_audio_labels(master: &str, labels: HashMap<i64, String>) {
    let mut map = lock(&LF_AUDIO_LABELS);
    map.insert(master.to_string(), (Instant::now(), labels));
    while map.len() > 512 {
        let oldest = map.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                map.remove(&k);
            }
            None => break,
        }
    }
}

fn lf_audio_mapping(raw: &str) -> HashMap<i64, String> {
    let ttl = Duration::from_secs(3600);
    let base = raw.split('?').next().unwrap_or(raw);
    let map = lock(&LF_AUDIO_LABELS);
    if let Some((at, labels)) = map.get(raw) {
        if at.elapsed() < ttl {
            return labels.clone();
        }
    }
    for (key, (at, labels)) in map.iter() {
        if key.split('?').next().unwrap_or(key) == base && at.elapsed() < ttl {
            return labels.clone();
        }
    }
    HashMap::new()
}

fn lf_label_audio_tracks(text: &str, mapping: &HashMap<i64, String>) -> String {
    let name_re = re(r#"NAME="([^"]+)""#);
    let code_re = re(r"^(rus|ukr|eng)(\d+)$");
    let mut out_lines: Vec<String> = Vec::new();
    for line in text.lines() {
        let mut current = line.to_string();
        if line.starts_with("#EXT-X-MEDIA:") && line.contains("TYPE=AUDIO,") {
            current = name_re
                .replace_all(line, |caps: &Captures| {
                    let whole = caps.get(0).unwrap().as_str().to_string();
                    let name = caps.get(1).unwrap().as_str();
                    let Some(m) = code_re.captures(name) else {
                        return whole;
                    };
                    let prefix = m.get(1).unwrap().as_str();
                    let idx: i64 = m.get(2).unwrap().as_str().parse().unwrap_or(0);
                    let label = match mapping.get(&idx) {
                        Some(l) if !l.is_empty() => l.clone(),
                        _ => match prefix {
                            "rus" => format!("Русская {}", idx + 1),
                            "ukr" => "Украинская".to_string(),
                            _ => "Оригинал (ENG)".to_string(),
                        },
                    };
                    format!("NAME=\"{}\"", label.replace('"', "'"))
                })
                .into_owned();
        }
        out_lines.push(current);
    }
    format!("{}\n", out_lines.join("\n"))
}

pub async fn lf_stream(raw: &str, range_header: Option<&str>) -> BytesResp {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    if scheme != "https" || !host.ends_with("interkh.com") {
        return (400, text_headers(), b"host not allowed".to_vec());
    }
    let mut headers: Vec<(&str, &str)> = vec![
        ("User-Agent", UA),
        ("Referer", LF_EMBED_REFERER),
        ("Accept", "*/*"),
    ];
    if let Some(r) = range_header {
        headers.push(("Range", r));
    }
    let resp = match request_ok(&HTTP.plain, Method::GET, raw, &headers).await {
        Ok(r) => r,
        Err(e) => return error_from_request(e, 160),
    };
    let status = resp.status().as_u16();
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let content_range = header_ci(&resp, "content-range");
    let body = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => {
            return (
                502,
                text_headers(),
                format!("stream read failed: {e}").into_bytes(),
            )
        }
    };
    if is_m3u8(&body) {
        let mut text = String::from_utf8_lossy(&body).into_owned();
        if text.contains("#EXT-X-STREAM-INF") && text.contains("#EXT-X-MEDIA:") {
            text = lf_label_audio_tracks(&text, &lf_audio_mapping(raw));
        }
        let alias = format!("{}/lfstream", local_base());
        let rewritten = rewrite_generic(&text, raw, &alias, "");
        return (200, mpegurl_headers(), rewritten.into_bytes());
    }
    let mut out = vec![("content-type".to_string(), ctype)];
    if let Some(v) = content_range {
        out.push(("content-range".to_string(), v));
    }
    (status, out, body)
}

// --- VidLink proxy -------------------------------------------------------------

pub async fn vl_stream(raw: &str, headers_json: &str, range_header: Option<&str>) -> BytesResp {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    let allowed = host.ends_with("hakunaymatata.com")
        || host.ends_with("flooderrr.store")
        || host.ends_with("vidlink.pro");
    if scheme != "https" || !allowed {
        return (400, text_headers(), b"host not allowed".to_vec());
    }
    let extra: Value = if headers_json.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(headers_json).unwrap_or(Value::Null)
    };
    let mut owned_headers: Vec<(String, String)> = vec![
        ("User-Agent".to_string(), UA.to_string()),
        ("Accept".to_string(), "*/*".to_string()),
    ];
    if let Some(obj) = extra.as_object() {
        for (name, value) in obj {
            let low = name.to_lowercase();
            if matches!(low.as_str(), "cookie" | "referer" | "origin") {
                if let Some(s) = value.as_str() {
                    owned_headers.push((name.clone(), truncate_chars(s, 2048)));
                }
            }
        }
    }
    if let Some(r) = range_header {
        owned_headers.push(("Range".to_string(), r.to_string()));
    }
    let header_refs: Vec<(&str, &str)> = owned_headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    let resp = match request_ok(&HTTP.plain, Method::GET, raw, &header_refs).await {
        Ok(r) => r,
        Err(e) => return error_from_request(e, 160),
    };
    let status = resp.status().as_u16();
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let content_range = header_ci(&resp, "content-range");
    let body = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => {
            return (
                502,
                text_headers(),
                format!("stream read failed: {e}").into_bytes(),
            )
        }
    };
    if is_m3u8(&body) {
        let text = String::from_utf8_lossy(&body).into_owned();
        let carry = if headers_json.is_empty() {
            String::new()
        } else {
            format!("&h={}", quote(headers_json, ""))
        };
        let rewritten = rewrite_generic(&text, raw, VIDLINK_STREAM_PATH, &carry);
        return (200, mpegurl_headers(), rewritten.into_bytes());
    }
    let mut out = vec![("content-type".to_string(), ctype)];
    if let Some(v) = content_range {
        out.push(("content-range".to_string(), v));
    }
    (status, out, body)
}

/// Check host allow-list helper exposed for tests.
pub fn host_ends_any(host: &str, suffixes: &[&str]) -> bool {
    suffixes.iter().any(|s| host.ends_with(s))
}

#[allow(dead_code)]
fn _keep_range_import() -> &'static str {
    RANGE.as_str()
}

#[allow(dead_code)]
fn _resp_type(r: Option<Response>) -> Option<Response> {
    r
}
