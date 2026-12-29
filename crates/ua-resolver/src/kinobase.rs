//! Kinobase: search, page → balancer → catalog-api → HLS master, stream proxy.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Captures;
use reqwest::header::CONTENT_TYPE;
use reqwest::{Method, Response};
use serde_json::{json, Value};
use crate::util::*;

pub enum KsBody {
    Bytes(Vec<u8>),
    Upstream(Response),
}

pub struct KsResult {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: KsBody,
}

fn text_headers() -> Vec<(String, String)> {
    vec![("content-type".to_string(), "text/plain; charset=utf-8".to_string())]
}

fn bytes_result(status: u16, headers: Vec<(String, String)>, body: impl Into<Vec<u8>>) -> KsResult {
    KsResult {
        status,
        headers,
        body: KsBody::Bytes(body.into()),
    }
}

fn norm_title(text: &str) -> String {
    re(r"[^a-zа-яё0-9]+")
        .replace_all(&text.to_lowercase(), " ")
        .trim()
        .to_string()
}

pub fn title_score(query: &str, title: &str) -> i64 {
    let q = norm_title(query);
    let t = norm_title(title);
    if q.is_empty() || t.is_empty() {
        return 0;
    }
    if t == q {
        return 1000;
    }
    if t.starts_with(&format!("{q} ")) || t.starts_with(&format!("{q}:")) {
        return 600;
    }
    if t.contains(&q) {
        return 500;
    }
    let qwords: Vec<&str> = q.split_whitespace().collect();
    let twords: Vec<&str> = t.split_whitespace().collect();
    let qset: HashSet<&str> = qwords.iter().copied().collect();
    let tset: HashSet<&str> = twords.iter().copied().collect();
    let common = qset.intersection(&tset).count();
    if common > 0 {
        return 100 * common as i64;
    }
    for qw in &qwords {
        for tw in &twords {
            if qw.chars().count() > 3 && tw.chars().count() > 3 {
                let q4: String = qw.chars().take(4).collect();
                let t4: String = tw.chars().take(4).collect();
                if qw.starts_with(&t4) || tw.starts_with(&q4) {
                    return 50;
                }
            }
        }
    }
    0
}

// --- caches --------------------------------------------------------------------

type KbSearchEntry = (Instant, Value);
static KB_SEARCH_CACHE: LazyLock<Mutex<HashMap<String, KbSearchEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const KB_SEARCH_TTL: Duration = Duration::from_secs(180);

type KbEpisodesEntry = (Instant, String, Vec<Value>);
static KB_EPISODES_CACHE: LazyLock<Mutex<HashMap<String, KbEpisodesEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const KB_EPISODES_TTL: Duration = Duration::from_secs(300);

static KB_RESOLVE_CACHE: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const KB_RESOLVE_TTL: Duration = Duration::from_secs(120);

fn cache_get_fresh<T: Clone>(map: &HashMap<String, (Instant, T)>, key: &str, ttl: Duration) -> Option<T> {
    map.get(key).and_then(|(at, v)| {
        if at.elapsed() < ttl {
            Some(v.clone())
        } else {
            None
        }
    })
}

fn remove_oldest<T>(map: &mut HashMap<String, (Instant, T)>) {
    let oldest = map
        .iter()
        .min_by_key(|(_, (at, _))| *at)
        .map(|(k, _)| k.clone());
    if let Some(k) = oldest {
        map.remove(&k);
    }
}

// --- search --------------------------------------------------------------------

async fn kinobase_parse_fallback_title(href: &str) -> String {
    let slug = href.rsplit('/').next().unwrap_or(href);
    let slug = re(r"^\d+-").replace(slug, "").to_string();
    slug.replace('-', " ").trim().to_string()
}

fn kb_parse_title(inner: &str, href: &str) -> String {
    let no_tags = re(r"<[^>]+>").replace_all(inner, " ").to_string();
    let mut title = re(r"\s+").replace_all(&no_tags, " ").trim().to_string();
    if title.is_empty() {
        if let Some(c) = re(r#"(?:alt|title)="([^"]+)""#).captures(inner) {
            title = c.get(1).unwrap().as_str().to_string();
        }
    }
    if title.is_empty() {
        let slug = href.rsplit('/').next().unwrap_or(href);
        let slug = re(r"^\d+-").replace(slug, "").to_string();
        title = slug.replace('-', " ").trim().to_string();
    }
    re(r"\s*\(\d{4}\)\s*$")
        .replace(&title, "")
        .trim()
        .to_string()
}

pub async fn kinobase_search(query: &str) -> Value {
    let key = query.trim().to_lowercase();
    {
        let map = lock(&KB_SEARCH_CACHE);
        if let Some(hit) = cache_get_fresh(&map, &key, KB_SEARCH_TTL) {
            return hit;
        }
    }

    let url = format!("{}{}?query={}", KINOBASE_ORIGIN, "/search", quote(query, "/"));
    let html = match kb_fetch(&url, Some(&format!("{KINOBASE_ORIGIN}/")), &[], Duration::from_secs(8)).await {
        Ok(h) => h,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };

    let rx = re(r##"<a[^>]+href="(/(?:film|serial|cartoon|multfilm)/\d+-[^"#]+)"[^>]*>([\s\S]{0,400}?)</a>"##);
    let mut found: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for caps in rx.captures_iter(&html) {
        let href = caps.get(1).unwrap().as_str().to_string();
        if seen.contains(&href) {
            continue;
        }
        seen.insert(href.clone());
        let inner = caps.get(2).unwrap().as_str();
        let mut title = kb_parse_title(inner, &href);
        if title.is_empty() {
            title = kinobase_parse_fallback_title(&href).await;
        }
        let title = truncate_chars(&title, 120);
        found.push((href, title));
        if found.len() >= 40 {
            break;
        }
    }

    let mut scored: Vec<(i64, usize, String, String)> = found
        .iter()
        .enumerate()
        .map(|(idx, (href, title))| (title_score(query, title), idx, href.clone(), title.clone()))
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    let best = scored.first().map(|r| r.0).unwrap_or(0);
    let keep: Vec<(i64, usize, String, String)> = if best >= 500 {
        scored.into_iter().filter(|row| row.0 >= best).collect()
    } else {
        scored
    };
    let mut items = Vec::new();
    for (score, _idx, href, title) in keep.into_iter().take(MAX_ITEMS) {
        let kind = if href.starts_with("/serial/") { "series" } else { "movie" };
        items.push(json!({
            "title": title,
            "page": format!("{KINOBASE_ORIGIN}{href}"),
            "catalog": "kinobase",
            "player": "kinobase",
            "score": score,
            "kind": kind,
        }));
    }
    let result = json!({
        "ok": true,
        "provider": "kinobase",
        "query": query,
        "count": items.len(),
        "items": items,
    });
    {
        let mut map = lock(&KB_SEARCH_CACHE);
        map.insert(key, (Instant::now(), result.clone()));
        if map.len() > 128 {
            let now = Instant::now();
            map.retain(|_, (at, _)| now.duration_since(*at) < KB_SEARCH_TTL);
            while map.len() > 128 {
                remove_oldest(&mut *map);
            }
        }
    }
    result
}

// --- resolver ------------------------------------------------------------------

fn is_json_url(filepath: &str) -> bool {
    path_of(filepath).to_lowercase().ends_with(".json")
}

async fn kb_pick_master(filepath: &str) -> Result<String, String> {
    if !is_json_url(filepath) {
        return Ok(filepath.to_string());
    }
    let raw = kb_fetch(
        filepath,
        Some("https://tazaromikaz.link/"),
        &[],
        Duration::from_secs(6),
    )
    .await
    .map_err(|e| e.reason(600))?;
    let data: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let sources: Vec<&Value> = data
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|s| {
                    s.is_object()
                        && (truthy(s.get("link")) || truthy(s.get("links")))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut ordered = sources;
    ordered.sort_by_key(|s| if truthy(s.get("isDefault")) { 0u8 } else { 1u8 });
    for src in ordered {
        if let Some(link) = src.get("link").filter(|v| truthy(Some(v))) {
            return Ok(urljoin(filepath, &py_str(link)));
        }
        let mut best_url: Option<String> = None;
        let mut best_q: i64 = -1;
        if let Some(links) = src.get("links").and_then(Value::as_array) {
            for ln in links {
                if !ln.is_object() || !truthy(ln.get("src")) {
                    continue;
                }
                let quality_raw = if truthy(ln.get("quality")) {
                    py_str(ln.get("quality").unwrap())
                } else {
                    String::new()
                };
                let digits = re(r"\D").replace_all(&quality_raw, "").to_string();
                let q = if digits.is_empty() {
                    0
                } else {
                    digits.parse::<i64>().unwrap_or(0)
                };
                if q > best_q {
                    best_q = q;
                    best_url = Some(py_str(ln.get("src").unwrap()));
                }
            }
        }
        if let Some(u) = best_url {
            return Ok(urljoin(filepath, &u));
        }
    }
    Err("kinobase: no master link in metadata".to_string())
}

async fn kb_load_episodes(base_page: &str) -> Result<(String, Vec<Value>), Value> {
    {
        let map = lock(&KB_EPISODES_CACHE);
        if let Some((at, origin, eps)) = map.get(base_page) {
            if at.elapsed() < KB_EPISODES_TTL {
                return Ok((origin.clone(), eps.clone()));
            }
        }
    }
    let html = match kb_fetch(base_page, Some(&format!("{KINOBASE_ORIGIN}/")), &[], Duration::from_secs(6)).await {
        Ok(h) => h,
        Err(e) => return Err(json!({"ok": false, "error": "upstream", "reason": e.reason(160)})),
    };
    let balancers: Vec<String> = re(r#"data-balancer-src="([^"]+)""#)
        .captures_iter(&html)
        .map(|c| c.get(1).unwrap().as_str().to_string())
        .collect();
    let Some(balancer) = balancers.first() else {
        return Err(json!({"ok": false, "error": "no_balancer"}));
    };
    let balancer = balancer.replace("&amp;", "&");
    let player = match kb_fetch(&balancer, Some(&format!("{KINOBASE_ORIGIN}/")), &[], Duration::from_secs(6)).await {
        Ok(v) => v,
        Err(e) => return Err(json!({"ok": false, "error": "upstream", "reason": e.reason(160)})),
    };
    let token = re(r#"DLE-API-TOKEN":"([^"]+)""#).captures(&player).map(|c| c.get(1).unwrap().as_str().to_string());
    let api = re(r#"window\.ENV_BASE_URL\s*=\s*['"]([^'"]+)['"]"#)
        .captures(&player)
        .map(|c| c.get(1).unwrap().as_str().to_string());
    let movie = re(r"movie_id=(\d+)").captures(&player).map(|c| c.get(1).unwrap().as_str().to_string());
    let (Some(token), Some(api), Some(movie)) = (token, api, movie) else {
        return Err(json!({"ok": false, "error": "no_token"}));
    };
    let router_origin = origin_of(&balancer);
    let ep_url = format!("{api}/catalog-api/episodes?content-id={movie}");
    let raw = match kb_fetch(
        &ep_url,
        Some(&format!("{router_origin}/")),
        &[("DLE-API-TOKEN", &token)],
        Duration::from_secs(6),
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return Err(json!({"ok": false, "error": "upstream", "reason": e.reason(160)})),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return Err(json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e.to_string(), 160)})),
    };
    let Some(episodes) = parsed.as_array().cloned() else {
        return Err(json!({"ok": false, "error": "upstream", "reason": "episodes is not a list"}));
    };
    {
        let mut map = lock(&KB_EPISODES_CACHE);
        map.insert(
            base_page.to_string(),
            (Instant::now(), router_origin.clone(), episodes.clone()),
        );
        while map.len() > 32 {
            let oldest = map
                .iter()
                .min_by_key(|(_, (at, _, _))| *at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    map.remove(&k);
                }
                None => break,
            }
        }
    }
    Ok((router_origin, episodes))
}

fn episode_int(v: Option<&Value>) -> Option<i64> {
    py_int_value(v)
}

fn strict_int(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else {
                n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)
            }
        }
        _ => None,
    }
}

fn value_string_list_title(v: Option<&Value>, fallback: &str) -> String {
    let raw = if truthy(v) { py_str(v.unwrap()) } else { fallback.to_string() };
    raw.trim().to_string()
}

pub async fn kinobase_episodes(page_url: &str) -> Value {
    let raw_key = page_url.trim().to_string();
    let (base_page, _s, _e) = split_ep_suffix(&raw_key);
    if !base_page.starts_with(&format!("{KINOBASE_ORIGIN}/")) {
        return json!({"ok": false, "error": "bad_request", "reason": "kinobase page only"});
    }
    let (_origin, episodes) = match kb_load_episodes(&base_page).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mut seasons: BTreeMap<i64, Vec<Value>> = BTreeMap::new();
    for ep in &episodes {
        let Some(obj) = ep.as_object() else { continue };
        let s_raw = obj.get("season").and_then(|s| s.get("order"));
        let e_raw = obj.get("order");
        let (Some(s_num), Some(e_num)) = (episode_int(s_raw), episode_int(e_raw)) else {
            continue;
        };
        let variants: Vec<&Value> = obj
            .get("episodeVariants")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter(|v| v.is_object()).collect())
            .unwrap_or_default();
        let voices: Vec<String> = variants
            .iter()
            .filter_map(|v| v.get("title").filter(|t| truthy(Some(t))).map(py_str))
            .collect();
        let durations: Vec<i64> = variants
            .iter()
            .filter_map(|v| {
                v.get("duration")
                    .filter(|d| !d.is_null())
                    .map(|d| py_int_str(Some(d), 0))
            })
            .collect();
        let title = value_string_list_title(obj.get("title"), &format!("{e_num} серия"));
        let duration = durations.first().map(|d| json!(d)).unwrap_or(Value::Null);
        seasons.entry(s_num).or_default().push(json!({
            "episode": e_num,
            "title": title,
            "duration": duration,
            "voices": voices,
        }));
    }
    if seasons.is_empty() {
        return json!({"ok": false, "error": "no_episodes"});
    }
    let seasons_out: Vec<Value> = seasons
        .into_iter()
        .map(|(s_num, mut eps)| {
            eps.sort_by_key(|e| e.get("episode").and_then(Value::as_i64).unwrap_or(0));
            json!({"season": s_num, "episodes": eps})
        })
        .collect();
    json!({"ok": true, "provider": "kinobase", "page": base_page, "seasons": seasons_out})
}

/// `page|s=1|e=2` → (page, Some(1), Some(2)); without suffix → (page, None, None).
pub fn split_ep_suffix(raw: &str) -> (String, Option<i64>, Option<i64>) {
    let trimmed = raw.trim();
    let rx = re(r"^(https?://.+?)\|s=(\d+)\|e=(\d+)$");
    if let Some(c) = rx.captures(trimmed) {
        return (
            c.get(1).unwrap().as_str().to_string(),
            c.get(2).unwrap().as_str().parse::<i64>().ok(),
            c.get(3).unwrap().as_str().parse::<i64>().ok(),
        );
    }
    (trimmed.to_string(), None, None)
}

pub async fn kinobase_resolve(page_url: &str) -> Value {
    let raw_key = page_url.trim().to_string();
    let (base_page, want_season, want_episode) = split_ep_suffix(&raw_key);
    if !base_page.starts_with(&format!("{KINOBASE_ORIGIN}/")) {
        return json!({"ok": false, "error": "bad_request", "reason": "kinobase page only"});
    }
    {
        let map = lock(&KB_RESOLVE_CACHE);
        if let Some(hit) = cache_get_fresh(&map, &raw_key, KB_RESOLVE_TTL) {
            return hit;
        }
    }
    let (router_origin, episodes) = match kb_load_episodes(&base_page).await {
        Ok(v) => v,
        Err(e) => return e,
    };

    let chosen: Vec<Value>;
    if want_season.is_some() || want_episode.is_some() {
        let mut picked: Option<Value> = None;
        for episode in &episodes {
            let season_order = episode.get("season").and_then(|s| s.get("order"));
            if let Some(ws) = want_season {
                if strict_int(season_order) != Some(ws) {
                    continue;
                }
            }
            if let Some(we) = want_episode {
                if strict_int(episode.get("order")) != Some(we) {
                    continue;
                }
            }
            picked = Some(episode.clone());
            break;
        }
        match picked {
            Some(e) => chosen = vec![e],
            None => return json!({"ok": false, "error": "no_episode"}),
        }
    } else {
        chosen = episodes.iter().take(1).cloned().collect();
    }

    for episode in &chosen {
        let picked_season = match episode.get("season").filter(|s| truthy(Some(s))) {
            Some(season) => Some(py_int_str(season.get("order"), 0)),
            None => None,
        };
        let picked_episode = episode
            .get("order")
            .filter(|o| !o.is_null())
            .map(|o| py_int_str(Some(o), 0));
        let variants = episode
            .get("episodeVariants")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for variant in variants {
            if !variant.is_object() {
                continue;
            }
            let filepath = match variant.get("filepath").filter(|f| truthy(Some(f))) {
                Some(f) => py_str(f),
                None => continue,
            };
            let master = match kb_pick_master(&filepath).await {
                Ok(m) => m,
                Err(e) => return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e, 160)}),
            };
            let proxied = format!("{}{}?u={}", local_base(), KINOBASE_STREAM_PATH, quote(&master, ""));
            let result = json!({
                "ok": true,
                "url": proxied,
                "upstream": master,
                "subtitles": [],
                "referer": format!("{router_origin}/"),
                "duration": variant.get("duration").cloned().unwrap_or(Value::Null),
                "voice": variant.get("title").cloned().unwrap_or(Value::Null),
                "season": picked_season,
                "episode": picked_episode,
            });
            {
                let mut map = lock(&KB_RESOLVE_CACHE);
                map.insert(raw_key.clone(), (Instant::now(), result.clone()));
                while map.len() > 128 {
                    remove_oldest(&mut *map);
                }
            }
            return result;
        }
    }
    json!({"ok": false, "error": "no_episode"})
}

// --- stream proxy --------------------------------------------------------------

fn kb_ctype(raw: &str, ctype: &str) -> String {
    let path = path_of(raw).to_lowercase();
    if (path.ends_with(".mp4") || path.ends_with(".m4v"))
        && (ctype.is_empty() || ctype == "application/octet-stream" || ctype == "binary/octet-stream")
    {
        return "video/mp4".to_string();
    }
    if ctype.is_empty() {
        "application/octet-stream".to_string()
    } else {
        ctype.to_string()
    }
}

fn h(name: &str, value: impl Into<String>) -> (String, String) {
    (name.to_string(), value.into())
}

/// Rewrite HLS playlist URIs through `/kstream`, preserving the `/content-router/r`
/// prefix required by the CDN (`_rewrite_kinobase` in Python).
pub fn rewrite_kinobase(text: &str, base_url: &str) -> String {
    let uri_re = re(r#"URI="([^"]+)""#);
    let wrap = |target: &str| -> String {
        let mut t = target.to_string();
        if t.starts_with('/') && !t.starts_with("/content-router/") {
            t = format!("{KINOBASE_ROUTER}{t}");
        } else if !t.starts_with("http") {
            t = urljoin(base_url, &t);
        }
        format!("{}{}?u={}", local_base(), KINOBASE_STREAM_PATH, quote(&t, ""))
    };
    let mut out_lines: Vec<String> = Vec::new();
    for line in text.lines() {
        let stripped = line.trim();
        if stripped.is_empty() {
            out_lines.push(line.to_string());
            continue;
        }
        if stripped.starts_with('#') {
            let replaced = uri_re
                .replace_all(line, |caps: &Captures| {
                    format!("URI=\"{}\"", wrap(caps.get(1).unwrap().as_str()))
                })
                .into_owned();
            out_lines.push(replaced);
            continue;
        }
        out_lines.push(wrap(stripped));
    }
    format!("{}\n", out_lines.join("\n"))
}

pub async fn ks_stream(raw: &str, range_header: Option<&str>, head_only: bool) -> KsResult {
    let host = host_of(raw);
    let scheme = url::Url::parse(raw).map(|u| u.scheme().to_string()).unwrap_or_default();
    if scheme != "https" || !host.ends_with("tazaromikaz.link") {
        return bytes_result(400, text_headers(), b"host not allowed".to_vec());
    }

    let mut range = range_header.map(|s| s.to_string());

    if head_only {
        let mut headers: Vec<(&str, &str)> = vec![
            ("User-Agent", UA),
            ("Referer", "https://tazaromikaz.link/"),
            ("Accept", "*/*"),
        ];
        if let Some(r) = range.as_deref() {
            headers.push(("Range", r));
        }
        match request_ok(&HTTP.plain, Method::HEAD, raw, &headers).await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let ctype = kb_ctype(raw, &header_ci(&resp, CONTENT_TYPE.as_str()).unwrap_or_default());
                let mut out = vec![h("content-type", ctype)];
                for name in ["content-length", "content-range", "accept-ranges"] {
                    if let Some(v) = header_ci(&resp, name) {
                        out.push(h(name, v));
                    }
                }
                return KsResult {
                    status,
                    headers: out,
                    body: KsBody::Bytes(Vec::new()),
                };
            }
            Err(e) => match e.status {
                Some(code) if code != 405 && code != 501 => {
                    return bytes_result(code, text_headers(), format!("upstream {code}").into_bytes());
                }
                Some(_) => {
                    // HEAD unsupported upstream: probe with a one-byte GET Range.
                    range = Some("bytes=0-0".to_string());
                }
                None => {
                    return bytes_result(502, text_headers(), e.reason(160).into_bytes());
                }
            },
        }
    }

    let mut headers: Vec<(&str, &str)> = vec![
        ("User-Agent", UA),
        ("Referer", "https://tazaromikaz.link/"),
        ("Accept", "*/*"),
    ];
    if let Some(r) = range.as_deref() {
        headers.push(("Range", r));
    }
    let resp = match request_ok(&HTTP.plain, Method::GET, raw, &headers).await {
        Ok(r) => r,
        Err(e) => {
            return match e.status {
                Some(code) => bytes_result(code, text_headers(), format!("upstream {code}").into_bytes()),
                None => bytes_result(502, text_headers(), e.reason(160).into_bytes()),
            };
        }
    };
    let status = resp.status().as_u16();
    let ctype = kb_ctype(raw, &header_ci(&resp, CONTENT_TYPE.as_str()).unwrap_or_default());
    let path_lower = path_of(raw).to_lowercase();
    let is_playlist = path_lower.ends_with(".m3u8") || ctype.to_lowercase().contains("mpegurl");

    if head_only {
        let content_range = header_ci(&resp, "content-range");
        let content_length = header_ci(&resp, "content-length");
        let body = match resp.bytes().await {
            Ok(b) => b,
            Err(e) => return bytes_result(502, text_headers(), truncate_chars(&e.to_string(), 160).into_bytes()),
        };
        let total = content_range
            .as_deref()
            .filter(|cr| cr.contains('/'))
            .and_then(|cr| cr.rsplit('/').next())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let length = total
            .or(content_length)
            .unwrap_or_else(|| body.len().to_string());
        return bytes_result(
            200,
            vec![h("content-type", ctype), h("content-length", length)],
            Vec::new(),
        );
    }

    if is_playlist {
        let body = match resp.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => return bytes_result(502, text_headers(), truncate_chars(&e.to_string(), 160).into_bytes()),
        };
        if crate::streams::is_m3u8(&body) {
            let text = String::from_utf8_lossy(&body).into_owned();
            let rewritten = rewrite_kinobase(&text, raw);
            return bytes_result(
                200,
                vec![h("content-type", "application/vnd.apple.mpegurl")],
                rewritten.into_bytes(),
            );
        }
        return bytes_result(status, vec![h("content-type", ctype)], body);
    }

    let mut out = vec![h("content-type", ctype)];
    for name in ["content-range", "accept-ranges", "content-length"] {
        if let Some(v) = header_ci(&resp, name) {
            out.push(h(name, v));
        }
    }
    KsResult {
        status,
        headers: out,
        body: KsBody::Upstream(resp),
    }
}
