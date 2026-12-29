//! Shared constants, Python-compatible URL helpers, HTTP clients and caches.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, CONTENT_TYPE, REFERER, USER_AGENT};
use reqwest::redirect::Policy;
use reqwest::{Client, Method, Proxy, Response};
use serde_json::Value;

pub const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
pub const TIMEOUT: Duration = Duration::from_secs(12);
pub const SEARCH_TIMEOUT: Duration = Duration::from_secs(40);
pub const MIN_TITLE_SECONDS: f64 = 40.0 * 60.0;
pub const TRAILER_SECONDS: f64 = 10.0 * 60.0;
pub const DETAIL_WORKERS: usize = 8;
pub const MAX_ITEMS: usize = 8;

pub const LF_ORIGIN: &str = "https://gw.lordfilm5.pro";
pub const LF_EMBED_REFERER: &str = "https://api.datavex.ws/";
pub const RUTUBE_REFERER: &str = "https://rutube.ru/";
pub const DM_REFERER: &str = "https://www.dailymotion.com/";
pub const ASHDI_REFERER: &str = "https://ashdi.vip/";
pub const KINOBASE_ORIGIN: &str = "https://kinobase.org";
pub const KINOBASE_ROUTER: &str = "https://tazaromikaz.link/content-router/r";
pub const DMSTREAM_PATH: &str = "/dmstream";
pub const VIDLINK_STREAM_PATH: &str = "/vstream";
pub const RTUBE_STREAM_PATH: &str = "/rstream";
pub const ASHDI_STREAM_PATH: &str = "/astream";
pub const KINOBASE_STREAM_PATH: &str = "/kstream";

static LOCAL_BASE: OnceLock<String> = OnceLock::new();

pub fn set_local_base(port: u16) {
    let _ = LOCAL_BASE.set(format!("http://127.0.0.1:{port}"));
}

pub fn local_base() -> &'static str {
    LOCAL_BASE
        .get()
        .map(String::as_str)
        .unwrap_or("http://127.0.0.1:8790")
}

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

// --- Python-compatible quoting -------------------------------------------------

/// `urllib.parse.quote(s, safe=safe)`: unreserved bytes `A-Za-z0-9_.-~` plus `safe`
/// are kept, every other UTF-8 byte becomes `%XX` (uppercase).
pub fn quote(s: &str, safe: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(b, b'_' | b'.' | b'-' | b'~')
            || safe.as_bytes().contains(&b);
        if keep {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// `urllib.parse.quote_plus(s, safe="")`: like quote but space becomes `+`.
pub fn quote_plus(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let keep = b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-' | b'~');
        if b == b' ' {
            out.push('+');
        } else if keep {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// `urllib.parse.urlencode(pairs)`.
pub fn form_urlencode(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", quote_plus(k), quote_plus(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// `urllib.parse.urljoin(base, rel)`.
pub fn urljoin(base: &str, rel: &str) -> String {
    match url::Url::parse(base) {
        Ok(b) => match b.join(rel) {
            Ok(u) => u.to_string(),
            Err(_) => rel.to_string(),
        },
        Err(_) => rel.to_string(),
    }
}

/// `urllib.parse.urlparse(url).netloc` for an absolute URL.
pub fn origin_of(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) => {
            let scheme = u.scheme();
            match u.host_str() {
                Some(h) => match u.port() {
                    Some(p) => format!("{scheme}://{h}:{p}"),
                    None => format!("{scheme}://{h}"),
                },
                None => String::new(),
            }
        }
        Err(_) => String::new(),
    }
}

pub fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_lowercase()))
        .unwrap_or_default()
}

pub fn path_of(url: &str) -> String {
    url::Url::parse(url)
        .map(|u| u.path().to_string())
        .unwrap_or_default()
}

// --- Python-style JSON access --------------------------------------------------

pub fn vget<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|o| o.get(key))
}

pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

/// String conversion close to Python's `str()` for scalar JSON values.
pub fn py_str(v: &Value) -> String {
    match v {
        Value::Null => "None".to_string(),
        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// `str(v or "")` without the falsy-None edge.
pub fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => py_str(other),
    }
}

/// Python `value or fallback` for string-ish fields.
pub fn text_or(v: Option<&Value>, fallback: &str) -> String {
    if truthy(v) {
        text(v)
    } else {
        fallback.to_string()
    }
}

/// Python `int(str(value).strip())` with a fallback (see `_lf_int`).
pub fn py_int_str(value: Option<&Value>, fallback: i64) -> i64 {
    let s = match value {
        None => return fallback,
        Some(Value::Null) => "None".to_string(),
        Some(v) => py_str(v),
    };
    s.trim().parse::<i64>().unwrap_or(fallback)
}

/// Python `int(value)` for JSON values (None/errors -> None).
pub fn py_int_value(v: Option<&Value>) -> Option<i64> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(i64::from(*b)),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else {
                n.as_f64().map(|f| f as i64)
            }
        }
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

// --- caches --------------------------------------------------------------------

pub struct Timed<T> {
    pub at: Instant,
    pub value: T,
}

/// Cache with per-entry timestamps, safe to lock only briefly across awaits.
pub struct Cache<T>(pub Mutex<HashMap<String, Timed<T>>>);

impl<T: Clone> Cache<T> {
    pub fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }

    pub fn get_fresh(&self, key: &str, ttl: Duration) -> Option<T> {
        let g = lock(&self.0);
        if let Some(hit) = g.get(key) {
            if hit.at.elapsed() < ttl {
                return Some(hit.value.clone());
            }
        }
        None
    }

    pub fn put(&self, key: String, value: T) {
        lock(&self.0).insert(
            key,
            Timed {
                at: Instant::now(),
                value,
            },
        );
    }

    /// Insert and drop the oldest entry while the cache is above `limit`.
    pub fn put_limited(&self, key: String, value: T, limit: usize) {
        let mut g = lock(&self.0);
        g.insert(
            key,
            Timed {
                at: Instant::now(),
                value,
            },
        );
        while g.len() > limit {
            let oldest = g
                .iter()
                .min_by_key(|(_, v)| v.at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    g.remove(&k);
                }
                None => break,
            }
        }
    }
}

// --- HTTP ----------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct FetchError {
    pub status: Option<u16>,
    pub message: String,
}

impl FetchError {
    pub fn reason(&self, max: usize) -> String {
        truncate_chars(&self.message, max)
    }
}

pub struct Http {
    /// Regular requests: follows redirects, ignores system proxy env.
    pub plain: Client,
    /// LordFilm challenge/redirect handling: redirects are followed manually.
    pub lf: Client,
    /// Kinobase.org via `SC_KINOBASE_PROXY` when configured.
    pub kb_proxy: Option<Client>,
    pub kb_proxy_url: Option<String>,
}

fn bare_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .http1_only()
        .connect_timeout(TIMEOUT)
        .read_timeout(TIMEOUT)
}

/// Proxy from the same environment variables Python's `urllib.request`
/// honours (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY, with NO_PROXY bypass).
fn env_proxy_url() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(v) = std::env::var(key) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

fn base_client_builder() -> reqwest::ClientBuilder {
    let mut builder = bare_client_builder();
    if let Some(p) = env_proxy_url() {
        if let Ok(proxy) = Proxy::all(&p) {
            builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_env()));
        }
    }
    builder
}

fn build_http() -> Http {
    let plain = base_client_builder()
        .redirect(Policy::limited(10))
        .build()
        .expect("build direct HTTP client");
    let lf = base_client_builder()
        .redirect(Policy::none())
        .build()
        .expect("build lordfilm HTTP client");
    let proxy_url = std::env::var("SC_KINOBASE_PROXY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let kb_proxy = proxy_url.as_ref().and_then(|p| {
        bare_client_builder()
            .redirect(Policy::limited(10))
            .proxy(Proxy::all(p).ok()?)
            .build()
            .ok()
    });
    Http {
        plain,
        lf,
        kb_proxy,
        kb_proxy_url: proxy_url,
    }
}

pub static HTTP: LazyLock<Http> = LazyLock::new(build_http);

fn req_error(e: reqwest::Error) -> FetchError {
    let message = if e.is_timeout() {
        format!("timed out: {e}")
    } else {
        e.to_string()
    };
    FetchError {
        status: None,
        message,
    }
}

fn status_error(status: reqwest::StatusCode) -> FetchError {
    FetchError {
        status: Some(status.as_u16()),
        message: format!("HTTP Error {}: {}", status.as_u16(), status.canonical_reason().unwrap_or("")),
    }
}

/// Request builder with Python-style headers. `data = Some(body)` makes it POST.
fn build_request(
    client: &Client,
    url: &str,
    referer: Option<&str>,
    data: Option<&str>,
    headers: &[(&str, &str)],
    timeout: Option<Duration>,
) -> reqwest::RequestBuilder {
    let mut rb = if data.is_some() {
        client.post(url)
    } else {
        client.get(url)
    };
    if let Some(t) = timeout {
        rb = rb.timeout(t);
    }
    rb = rb.header(USER_AGENT, UA);
    if let Some(r) = referer {
        rb = rb.header(REFERER, r);
    }
    if let Some(body) = data {
        rb = rb
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body.to_string());
    }
    for (name, value) in headers {
        rb = rb.header(*name, *value);
    }
    rb
}

async fn read_text(resp: Response) -> Result<String, FetchError> {
    let bytes = resp.bytes().await.map_err(req_error)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn fetch_with_client(
    client: &Client,
    url: &str,
    referer: Option<&str>,
    data: Option<&str>,
    headers: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, FetchError> {
    let rb = build_request(client, url, referer, data, headers, Some(timeout));
    let resp = rb.send().await.map_err(req_error)?;
    if !resp.status().is_success() {
        return Err(status_error(resp.status()));
    }
    read_text(resp).await
}

/// Custom request on the direct client (used by POST searches and API calls).
pub async fn fetch_custom(
    url: &str,
    referer: Option<&str>,
    data: Option<&str>,
    headers: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, FetchError> {
    fetch_with_client(&HTTP.plain, url, referer, data, headers, timeout).await
}

/// Python `fetch()`: GET, or POST form when `data` is set. Direct client, no env proxy.
pub async fn fetch(url: &str, referer: Option<&str>, data: Option<&str>) -> Result<String, FetchError> {
    let timeout = if data.is_some() { SEARCH_TIMEOUT } else { TIMEOUT };
    fetch_with_client(&HTTP.plain, url, referer, data, &[], timeout).await
}

/// Python `smart_fetch()`: plain fetch, and on 403/429/503 a retry with browser
/// headers. Python used curl_cffi TLS impersonation for this retry; the Rust
/// build has no TLS impersonation, so Cloudflare-protected sites may stay blocked.
pub async fn smart_fetch(url: &str, referer: Option<&str>) -> Result<String, FetchError> {
    match fetch(url, referer, None).await {
        Ok(v) => Ok(v),
        Err(e) if matches!(e.status, Some(403) | Some(429) | Some(503)) => {
            let headers = [
                ("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
                ("Accept-Language", "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7"),
            ];
            fetch_with_client(&HTTP.plain, url, referer, None, &headers, TIMEOUT).await
        }
        Err(e) => Err(e),
    }
}

pub fn kb_via_proxy(host: &str) -> bool {
    let h = host.to_lowercase();
    HTTP.kb_proxy.is_some() && (h == "kinobase.org" || h.ends_with(".kinobase.org"))
}

/// Python `kb_fetch()`: kinobase.org goes through `SC_KINOBASE_PROXY` if set;
/// tazaromikaz.link and everything else go direct.
pub async fn kb_fetch(
    url: &str,
    referer: Option<&str>,
    headers: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, FetchError> {
    let host = host_of(url);
    let client = if kb_via_proxy(&host) {
        HTTP.kb_proxy.as_ref().unwrap_or(&HTTP.plain)
    } else {
        &HTTP.plain
    };
    fetch_with_client(client, url, referer, None, headers, timeout).await
}

/// Send a request and return the successful response (redirects followed).
pub async fn request_ok(
    client: &Client,
    method: Method,
    url: &str,
    headers: &[(&str, &str)],
) -> Result<Response, FetchError> {
    let mut rb = client.request(method, url);
    for (name, value) in headers {
        rb = rb.header(*name, *value);
    }
    let resp = rb.send().await.map_err(req_error)?;
    if !resp.status().is_success() {
        return Err(status_error(resp.status()));
    }
    Ok(resp)
}

pub fn header_value(resp: &Response, name: &str) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

pub fn header_value_from(resp: &reqwest::Response, name: &str) -> Option<String> {
    header_value(resp, name)
}

/// Response headers helper for a raw `reqwest::Response`.
pub fn header_ci(resp: &Response, name: &str) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

pub fn header_ci_lower(resp: &Response, name: &str) -> Option<String> {
    header_ci(resp, name)
}

/// Browser-style helper used by tests/docs: keep the header imports referenced.
#[allow(dead_code)]
pub fn browser_accept_headers() -> [(&'static str, &'static str); 2] {
    [
        (ACCEPT.as_str(), "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        (ACCEPT_LANGUAGE.as_str(), "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7"),
    ]
}

/// Build a regex once per call; pattern errors are programming errors.
pub fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid regex")
}
