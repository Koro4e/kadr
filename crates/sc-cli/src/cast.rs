//! Cast hub (Android/TV direction): one LAN "receiver" (the TV page `/tv`) and one
//! or more "controllers" (the phone UI). A controller claims a waiting receiver by
//! the 6-digit code shown on the TV; from then on it may push a validated `load`
//! (title, episode list, stream URLs) and transport commands. The receiver keeps
//! the hub informed about its playback state; controllers poll `receivers`.
//!
//! Security model:
//! - receivers authenticate with a random token (only SHA-256 kept in memory) and
//!   get a 6-digit code to be claimed; codes are rotated whenever a receiver
//!   is released or re-registered;
//! - a receiver accepts `load`/`command` only from the controller that claimed it;
//! - all URLs in a load are validated here (http/https or `/api/...` paths only,
//!   no credentials in URLs, no control characters, bounded size) before they
//!   ever reach the TV page.

use crate::remote::{base64url_nopad, constant_time_eq, hex, random_bytes, sha256};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

pub const MAX_RECEIVERS: usize = 16;
pub const MAX_LOAD_BYTES: usize = 64 * 1024;
pub const CLAIM_ATTEMPTS_PER_MIN: usize = 12;
pub const STATE_MIN_INTERVAL: Duration = Duration::from_millis(100);
/// Anonymous `/tv/api/register` calls allowed per peer within one window. The
/// receiver table holds at most [`MAX_RECEIVERS`] entries, so an unthrottled
/// caller could evict legitimate offline TVs.
const REGISTER_ATTEMPTS_PER_WINDOW: usize = 6;
const REGISTER_WINDOW_SECS: u64 = 60;
const RECEIVER_STALE_SECS: i64 = 7 * 24 * 3600;
const MAX_NAME_CHARS: usize = 40;
const MAX_TITLE_CHARS: usize = 200;
const MAX_URL_CHARS: usize = 4000;
const MAX_EPISODES: usize = 600;
const MAX_STATE_ERROR_CHARS: usize = 300;
/// Quick remote (QR) key: capability URL `/r/<key>`, bound to one receiver.
const QUICK_TTL_SECS: i64 = 12 * 60 * 60;
const QUICK_COMMAND_RATE: usize = 40;
const QUICK_COMMAND_WINDOW_SECS: u64 = 10;

/// Transport commands a controller may forward to the receiver.
pub const COMMANDS: [&str; 13] = [
    "play", "pause", "toggle", "seek", "seek_by", "next", "prev", "episode", "audio", "stop",
    "volume", "mute", "next_episode",
];
/// Transport commands issued by an authorized controller while its TV is offline
/// are kept (in order, bounded) and replayed right after `hello` on reconnect.
/// A new `load`/`stop` clears the older queue for the previous playback session.
pub const MAX_QUEUED_COMMANDS: usize = 32;
/// Broadcast buffer per TV socket: queued frames plus a burst of live commands.
const TV_CHANNEL_CAPACITY: usize = 64;

const TV_STATUSES: [&str; 8] = [
    "idle", "loading", "buffering", "playing", "paused", "ended", "error", "unsupported",
];

#[derive(Debug, Clone)]
struct Owner {
    device_id: String,
    name: String,
}

struct Receiver {
    id: String,
    name: String,
    token_hash: [u8; 32],
    code: String,
    created_at: DateTime<Utc>,
    last_seen: DateTime<Utc>,
    owner: Option<Owner>,
    online: bool,
    conn_id: u64,
    tx: Option<broadcast::Sender<Value>>,
    state: Value,
    load: Option<Value>,
    now: Option<Value>,
    pending: Option<String>,
    /// Selection carried by an `episode` request (season/episode/index/delta).
    /// Kept separately so `pending_request` stays the simple kind string the UI
    /// already understands, while the exact episode choice is not lost.
    pending_detail: Option<Value>,
    /// Commands accepted while the TV socket is absent; replayed on reconnect.
    queued_commands: VecDeque<Value>,
    last_state_at: Option<Instant>,
    /// Monotonic id of the newest accepted load; guards stale state reports.
    load_seq: u64,
    seen_state_for_load: u64,
    /// SHA-256 of the current QR quick-remote key (rotated on register, TTL).
    quick_hash: Option<[u8; 32]>,
    quick_expires_at: Option<DateTime<Utc>>,
    quick_cmd_times: Vec<Instant>,
}

struct Inner {
    receivers: HashMap<String, Receiver>,
    claim_attempts: HashMap<String, Vec<Instant>>,
    /// Recent anonymous TV registrations per peer IP (bounded by the same window).
    register_attempts: HashMap<String, Vec<Instant>>,
    next_conn: u64,
    /// Frames for quick-remote (QR) WebSockets; each frame carries `receiver_id`.
    quick_tx: broadcast::Sender<Value>,
}

pub struct CastHub {
    inner: Mutex<Inner>,
}

/// Grant returned when a TV page registers (token is only returned once, on creation).
#[derive(Debug, Clone, Serialize)]
pub struct ReceiverGrant {
    pub ok: bool,
    pub id: String,
    pub name: String,
    pub code: String,
    pub claimed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    pub resumed: bool,
    pub ws_path: String,
    pub state: Value,
    /// Path of the QR quick remote for this receiver (`/r/<key>`); `None` only
    /// when the quick key could not be issued.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quick_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quick_expires_at: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClaimError {
    Invalid,
    RateLimited,
    /// The receiver is already owned by a different controller (auto-claim).
    AlreadyClaimed,
    NotOwner,
    UnknownReceiver,
}

fn random_hex(bytes: usize) -> String {
    match random_bytes(bytes) {
        Ok(raw) => hex(&raw),
        Err(_) => {
            // Extremely unlikely; fall back to time + counter so a receiver can still pair.
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let mut out = String::new();
            let mut v = nanos as u64 ^ 0x9e3779b97f4a7c15;
            for _ in 0..bytes {
                v ^= v << 13;
                v ^= v >> 7;
                v ^= v << 17;
                out.push_str(&format!("{:02x}", (v & 0xff) as u8));
            }
            out
        }
    }
}

fn random_token() -> String {
    match random_bytes(32) {
        Ok(raw) => base64url_nopad(&raw),
        Err(_) => format!("{}{}", random_hex(24), random_hex(8)),
    }
}

fn random_code() -> String {
    let bytes = random_bytes(4).unwrap_or_else(|_| {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        nanos.to_be_bytes().to_vec()
    });
    let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 900_000;
    format!("{:06}", 100_000 + n)
}

fn idle_state() -> Value {
    json!({
        "status": "idle", "position": 0.0, "duration": 0.0, "playing": false,
        "volume": 1.0, "muted": false, "engine": "none", "error": null,
        "audio_tracks": [], "audio_index": -1,
    })
}

fn clean_text(value: Option<&Value>, field: &str, max_chars: usize) -> Result<Option<String>, String> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value.as_str().ok_or_else(|| format!("field '{field}' must be a string"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(format!("field '{field}' must not contain control characters"));
    }
    if trimmed.chars().count() > max_chars {
        return Err(format!("field '{field}' is too long (max {max_chars} characters)"));
    }
    Ok(Some(trimmed.to_owned()))
}

fn clean_number(value: Option<&Value>, field: &str) -> Result<Option<f64>, String> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let n = value.as_f64().ok_or_else(|| format!("field '{field}' must be a number"))?;
    if !n.is_finite() {
        return Err(format!("field '{field}' must be finite"));
    }
    Ok(Some(n))
}

fn clean_int(value: Option<&Value>, field: &str, min: i64, max: i64) -> Result<Option<i64>, String> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let n = value.as_i64().ok_or_else(|| format!("field '{field}' must be an integer"))?;
    if n < min || n > max {
        return Err(format!("field '{field}' must be between {min} and {max}"));
    }
    Ok(Some(n))
}

fn clean_bool(value: Option<&Value>, field: &str) -> Result<Option<bool>, String> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    value.as_bool().map(Some).ok_or_else(|| format!("field '{field}' must be a boolean"))
}

/// Stream URL accepted for the TV: an absolute http(s) URL or a same-origin
/// `/api/...` path (the TV resolves it against the gateway origin, where its
/// cookie authorizes `/api/play` and `/api/proxy`). Everything else is refused.
pub fn clean_stream_url(value: &Value, field: &str) -> Result<String, String> {
    let raw = value.as_str().ok_or_else(|| format!("field '{field}' must be a string"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("field '{field}' must not be empty"));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("field '{field}' must not contain whitespace or control characters"));
    }
    if trimmed.chars().count() > MAX_URL_CHARS {
        return Err(format!("field '{field}' is too long"));
    }
    if trimmed.starts_with('/') {
        if !trimmed.starts_with("/api/") || trimmed.starts_with("//") {
            return Err(format!("field '{field}' may only use /api/... paths or absolute http(s) URLs"));
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("..") || lower.contains("%2e") || lower.contains("%2f") || lower.contains('\\') {
            return Err(format!("field '{field}' contains forbidden characters"));
        }
        return Ok(trimmed.to_owned());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!("field '{field}' must start with http://, https:// or /api/"));
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| format!("field '{field}' is not a valid URL"))?;
    if parsed.host_str().is_none() {
        return Err(format!("field '{field}' has no host"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!("field '{field}' must not contain credentials"));
    }
    Ok(trimmed.to_owned())
}

fn clean_sources(value: &Value, field: &str) -> Result<Vec<Value>, String> {
    let arr = value.as_array().ok_or_else(|| format!("field '{field}' must be an array"))?;
    if arr.is_empty() {
        return Err(format!("field '{field}' must not be empty"));
    }
    if arr.len() > 8 {
        return Err(format!("field '{field}' has too many entries (max 8)"));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, entry) in arr.iter().enumerate() {
        let (url_value, label) = match entry {
            Value::String(s) => (Value::String(s.clone()), None),
            Value::Object(obj) => {
                let url = obj.get("url").ok_or_else(|| format!("field '{field}[{i}].url' is required"))?;
                let label = clean_text(obj.get("label"), &format!("{field}[{i}].label"), 60)?;
                (url.clone(), label)
            }
            _ => return Err(format!("field '{field}[{i}]' must be an object or a URL string")),
        };
        let url = clean_stream_url(&url_value, &format!("{field}[{i}].url"))?;
        let mut item = json!({ "url": url });
        if let Some(label) = label {
            if let Some(obj) = item.as_object_mut() {
                obj.insert("label".into(), json!(label));
            }
        }
        out.push(item);
    }
    Ok(out)
}

fn clean_item(item: &Value) -> Result<Value, String> {
    let obj = item.as_object().ok_or("field 'item' must be an object")?;
    let title = clean_text(obj.get("title"), "item.title", MAX_TITLE_CHARS)?
        .ok_or("field 'item.title' is required")?;
    let subtitle = clean_text(obj.get("subtitle"), "item.subtitle", MAX_TITLE_CHARS)?;
    let title_id = clean_text(obj.get("title_id"), "item.title_id", 120)?;
    let kind = clean_text(obj.get("kind"), "item.kind", 24)?;
    let year = clean_text(obj.get("year"), "item.year", 8)?;
    let season = clean_int(obj.get("season"), "item.season", 0, 1000)?;
    let episode = clean_int(obj.get("episode"), "item.episode", 0, 10_000)?;
    let poster = match obj.get("poster") {
        None | Some(Value::Null) => None,
        Some(value) => Some(clean_stream_url(value, "item.poster")?),
    };
    let mut out = json!({ "title": title });
    let map = out.as_object_mut().expect("object");
    if let Some(v) = title_id { map.insert("title_id".into(), json!(v)); }
    if let Some(v) = subtitle { map.insert("subtitle".into(), json!(v)); }
    if let Some(v) = kind { map.insert("kind".into(), json!(v)); }
    if let Some(v) = year { map.insert("year".into(), json!(v)); }
    if let Some(v) = season { map.insert("season".into(), json!(v)); }
    if let Some(v) = episode { map.insert("episode".into(), json!(v)); }
    if let Some(v) = poster { map.insert("poster".into(), json!(v)); }
    Ok(out)
}

fn clean_stream(stream: &Value) -> Result<Value, String> {
    let obj = stream.as_object().ok_or("field 'stream' must be an object")?;
    let sources_value = obj.get("sources").ok_or("field 'stream.sources' is required")?;
    let sources = clean_sources(sources_value, "stream.sources")?;
    let mut out = json!({ "sources": sources });
    let map = out.as_object_mut().expect("object");
    if let Some(v) = clean_text(obj.get("kind"), "stream.kind", 16)? { map.insert("kind".into(), json!(v)); }
    if let Some(v) = clean_text(obj.get("protocol"), "stream.protocol", 24)? { map.insert("protocol".into(), json!(v)); }
    if let Some(v) = clean_text(obj.get("quality"), "stream.quality", 40)? { map.insert("quality".into(), json!(v)); }
    if let Some(v) = clean_text(obj.get("provider"), "stream.provider", 80)? { map.insert("provider".into(), json!(v)); }
    if let Some(pos) = clean_number(obj.get("start_position"), "stream.start_position")? {
        if pos < 0.0 || pos > 604_800.0 {
            return Err("field 'stream.start_position' must be between 0 and 604800".into());
        }
        map.insert("start_position".into(), json!(pos));
    }
    Ok(out)
}

fn clean_episodes(list: &Value) -> Result<Vec<Value>, String> {
    let arr = list.as_array().ok_or("field 'episodes' must be an array")?;
    if arr.len() > MAX_EPISODES {
        return Err(format!("field 'episodes' has too many entries (max {MAX_EPISODES})"));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, entry) in arr.iter().enumerate() {
        let obj = entry.as_object().ok_or_else(|| format!("field 'episodes[{i}]' must be an object"))?;
        let season = clean_int(obj.get("season"), &format!("episodes[{i}].season"), 0, 1000)?;
        let episode = clean_int(obj.get("episode"), &format!("episodes[{i}].episode"), 0, 10_000)?;
        let title = clean_text(obj.get("title"), &format!("episodes[{i}].title"), MAX_TITLE_CHARS)?;
        let subtitle = clean_text(obj.get("subtitle"), &format!("episodes[{i}].subtitle"), MAX_TITLE_CHARS)?;
        let mut item = json!({});
        let map = item.as_object_mut().expect("object");
        if let Some(v) = season { map.insert("season".into(), json!(v)); }
        if let Some(v) = episode { map.insert("episode".into(), json!(v)); }
        if let Some(v) = title { map.insert("title".into(), json!(v)); }
        if let Some(v) = subtitle { map.insert("subtitle".into(), json!(v)); }
        if let Some(stream) = obj.get("stream").filter(|v| !v.is_null()) {
            let cleaned = if stream.is_array() {
                json!({ "sources": clean_sources(stream, &format!("episodes[{i}].stream"))? })
            } else {
                clean_stream(stream).map_err(|e| format!("episodes[{i}].stream: {e}"))?
            };
            map.insert("stream".into(), cleaned);
        }
        out.push(item);
    }
    Ok(out)
}

fn clean_audio_tracks(list: &Value) -> Result<Vec<Value>, String> {
    let arr = list.as_array().ok_or("field 'audio_tracks' must be an array")?;
    if arr.len() > 32 {
        return Err("field 'audio_tracks' has too many entries (max 32)".into());
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, entry) in arr.iter().enumerate() {
        let obj = entry.as_object().ok_or_else(|| format!("field 'audio_tracks[{i}]' must be an object"))?;
        let label = clean_text(obj.get("label"), &format!("audio_tracks[{i}].label"), 80)?
            .ok_or_else(|| format!("field 'audio_tracks[{i}].label' is required"))?;
        let mut item = json!({ "label": label });
        let map = item.as_object_mut().expect("object");
        if let Some(v) = clean_text(obj.get("id"), &format!("audio_tracks[{i}].id"), 80)? { map.insert("id".into(), json!(v)); }
        if let Some(v) = clean_text(obj.get("lang"), &format!("audio_tracks[{i}].lang"), 16)? { map.insert("lang".into(), json!(v)); }
        if let Some(v) = clean_bool(obj.get("selected"), &format!("audio_tracks[{i}].selected"))? { map.insert("selected".into(), json!(v)); }
        out.push(item);
    }
    Ok(out)
}

/// Validates and normalises a `load` payload from a controller.
/// Returns the sanitized payload and a compact `now playing` summary.
pub fn sanitize_load(input: &Value) -> Result<(Value, Value), String> {
    let obj = input.as_object().ok_or("load payload must be a JSON object")?;
    let item_value = obj.get("item").ok_or("field 'item' is required")?;
    let item = clean_item(item_value)?;
    let stream_value = obj.get("stream").ok_or("field 'stream' is required")?;
    let stream = clean_stream(stream_value)?;
    let mut out = json!({ "item": item, "stream": stream });
    let map = out.as_object_mut().expect("object");
    if let Some(episodes) = obj.get("episodes").filter(|v| !v.is_null()) {
        map.insert("episodes".into(), json!(clean_episodes(episodes)?));
    }
    if let Some(audio) = obj.get("audio_tracks").filter(|v| !v.is_null()) {
        map.insert("audio_tracks".into(), json!(clean_audio_tracks(audio)?));
    }
    if let Some(v) = clean_text(obj.get("source_label"), "source_label", 120)? {
        map.insert("source_label".into(), json!(v));
    }
    let encoded = serde_json::to_vec(&out).map_err(|e| e.to_string())?;
    if encoded.len() > MAX_LOAD_BYTES {
        return Err(format!("load payload is too large (max {MAX_LOAD_BYTES} bytes)"));
    }
    let now = summary_from_load(&out);
    Ok((out, now))
}

fn summary_from_load(load: &Value) -> Value {
    let item = &load["item"];
    let stream = &load["stream"];
    let sources = stream["sources"].as_array().cloned().unwrap_or_default();
    let primary = sources.first().cloned().unwrap_or(Value::Null);
    let subtitle = item.get("subtitle").cloned().unwrap_or(Value::Null);
    let season = item.get("season").cloned().unwrap_or(Value::Null);
    let episode = item.get("episode").cloned().unwrap_or(Value::Null);
    let episodes = load["episodes"].as_array().cloned().unwrap_or_default();
    json!({
        "title": item.get("title").cloned().unwrap_or(Value::Null),
        "subtitle": subtitle,
        "title_id": item.get("title_id").cloned().unwrap_or(Value::Null),
        "kind": item.get("kind").cloned().unwrap_or(Value::Null),
        "year": item.get("year").cloned().unwrap_or(Value::Null),
        "poster": item.get("poster").cloned().unwrap_or(Value::Null),
        "season": season,
        "episode": episode,
        "quality": stream.get("quality").cloned().unwrap_or(Value::Null),
        "provider": stream.get("provider").cloned().unwrap_or(Value::Null),
        "stream_kind": stream.get("kind").cloned().unwrap_or(Value::Null),
        "source_label": load.get("source_label").cloned().unwrap_or(Value::Null),
        "primary_url": primary.get("url").cloned().unwrap_or(Value::Null),
        "episodes_count": episodes.len(),
        "audio_tracks": load.get("audio_tracks").cloned().unwrap_or(json!([])),
    })
}

/// Validates a state report coming from the TV page.
pub fn sanitize_tv_state(input: &Value, now: DateTime<Utc>) -> Result<Value, String> {
    let obj = input.as_object().ok_or("state payload must be a JSON object")?;
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("idle");
    if !TV_STATUSES.contains(&status) {
        return Err("field 'status' is not a known TV state".into());
    }
    let position = clean_number(obj.get("position"), "position")?.unwrap_or(0.0);
    let duration = clean_number(obj.get("duration"), "duration")?.unwrap_or(0.0);
    if position < 0.0 || position > 604_800.0 {
        return Err("field 'position' must be between 0 and 604800".into());
    }
    if duration < 0.0 || duration > 604_800.0 {
        return Err("field 'duration' must be between 0 and 604800".into());
    }
    let position = if duration > 0.0 { position.min(duration) } else { position };
    let playing = clean_bool(obj.get("playing"), "playing")?.unwrap_or(status == "playing");
    let volume = clean_number(obj.get("volume"), "volume")?.unwrap_or(1.0).clamp(0.0, 1.0);
    let muted = clean_bool(obj.get("muted"), "muted")?.unwrap_or(false);
    let engine = clean_text(obj.get("engine"), "engine", 16)?.unwrap_or_else(|| "none".into());
    let error = clean_text(obj.get("error"), "error", MAX_STATE_ERROR_CHARS)?;
    let diag = clean_text(obj.get("diag"), "diag", 160)?;
    let mut audio_tracks = Vec::new();
    if let Some(list) = obj.get("audio_tracks").and_then(Value::as_array) {
        for (i, entry) in list.iter().take(32).enumerate() {
            let label = clean_text(entry.get("label"), "audio_tracks[].label", 80)?;
            let lang = clean_text(entry.get("lang"), "audio_tracks[].lang", 16)?;
            audio_tracks.push(json!({
                "index": i as u32,
                "label": label.unwrap_or_else(|| format!("Дорожка {}", i + 1)),
                "lang": lang.unwrap_or_default(),
            }));
        }
    }
    let audio_index = clean_int(obj.get("audio_index"), "audio_index", -1, 64)?.unwrap_or(-1);
    Ok(json!({
        "status": status,
        "position": (position * 1000.0).round() / 1000.0,
        "duration": (duration * 1000.0).round() / 1000.0,
        "playing": playing,
        "volume": volume,
        "muted": muted,
        "engine": engine,
        "error": error,
        "diag": diag,
        "audio_tracks": audio_tracks,
        "audio_index": audio_index,
        "updated_at": now.to_rfc3339(),
    }))
}

/// Rotates the receiver's quick-remote key (12h TTL, only its hash is kept).
fn rotate_quick(r: &mut Receiver, now: DateTime<Utc>) -> (String, DateTime<Utc>) {
    let key = random_hex(16);
    let expires = now + chrono::Duration::seconds(QUICK_TTL_SECS);
    r.quick_hash = Some(sha256(key.as_bytes()));
    r.quick_expires_at = Some(expires);
    r.quick_cmd_times.clear();
    (key, expires)
}

impl CastHub {
    pub fn new() -> Arc<Self> {
        let (quick_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            inner: Mutex::new(Inner {
                receivers: HashMap::new(),
                claim_attempts: HashMap::new(),
                register_attempts: HashMap::new(),
                next_conn: 1,
                quick_tx,
            }),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn prune(&self, inner: &mut Inner, now: DateTime<Utc>) {
        inner.receivers.retain(|_, r| {
            r.online || (now - r.last_seen).num_seconds() < RECEIVER_STALE_SECS
        });
        // Drop per-device/per-peer rate-limit buckets that no longer hold any
        // attempt inside the window, otherwise they accumulate forever.
        let instant = Instant::now();
        inner.claim_attempts.retain(|_, list| {
            list.retain(|at| instant.duration_since(*at) < Duration::from_secs(60));
            !list.is_empty()
        });
        inner.register_attempts.retain(|_, list| {
            list.retain(|at| instant.duration_since(*at) < Duration::from_secs(REGISTER_WINDOW_SECS));
            !list.is_empty()
        });
    }

    /// Checks and records one anonymous TV registration for `peer`. Called by
    /// the gateway before [`CastHub::register_receiver`]; returns `false` when
    /// the peer exceeded [`REGISTER_ATTEMPTS_PER_WINDOW`] in the last minute.
    pub fn register_allowed(&self, peer: &str) -> bool {
        let mut inner = self.lock();
        let now = Instant::now();
        let list = inner.register_attempts.entry(peer.to_owned()).or_default();
        list.retain(|at| now.duration_since(*at) < Duration::from_secs(REGISTER_WINDOW_SECS));
        if list.len() >= REGISTER_ATTEMPTS_PER_WINDOW {
            return false;
        }
        list.push(now);
        true
    }

    fn find_by_token<'a>(inner: &'a mut Inner, token: &str) -> Option<&'a mut Receiver> {
        if token.is_empty() {
            return None;
        }
        let hash = sha256(token.as_bytes());
        inner.receivers.values_mut().find(|r| constant_time_eq(&r.token_hash, &hash))
    }

    /// TV page registration. With a known token the same receiver is resumed
    /// (its token/code/claim are kept); otherwise a new receiver is created and
    /// the only copy of its token is returned.
    pub fn register_receiver(
        &self,
        requested_name: Option<&str>,
        existing_token: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<ReceiverGrant, &'static str> {
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        if let Some(token) = existing_token.filter(|t| !t.is_empty()) {
            if let Some(r) = Self::find_by_token(&mut inner, token) {
                r.last_seen = now;
                if let Some(name) = requested_name.and_then(sanitize_name) {
                    // Allow the TV page to refresh its display name.
                    if !r.name.starts_with("ТВ") {
                        r.name = name;
                    }
                }
                let had_quick = r.quick_hash.is_some();
                let (quick_key, quick_expires) = rotate_quick(r, now);
                let grant = ReceiverGrant {
                    ok: true,
                    id: r.id.clone(),
                    name: r.name.clone(),
                    code: r.code.clone(),
                    claimed: r.owner.is_some(),
                    token: None,
                    resumed: true,
                    ws_path: "/tv/ws".into(),
                    state: r.state.clone(),
                    quick_path: Some(format!("/r/{quick_key}")),
                    quick_expires_at: Some(quick_expires.to_rfc3339()),
                };
                if had_quick {
                    // A new QR supersedes the old one: open quick sockets lose access.
                    let revoked = json!({
                        "type": "revoked", "receiver_id": grant.id, "reason": "rotated",
                    });
                    let _ = inner.quick_tx.send(revoked);
                }
                return Ok(grant);
            }
        }
        if inner.receivers.len() >= MAX_RECEIVERS {
            // Drop the oldest offline, unclaimed receiver to make room.
            let victim = inner
                .receivers
                .values()
                .filter(|r| !r.online && r.owner.is_none())
                .min_by_key(|r| r.last_seen)
                .map(|r| r.id.clone());
            match victim {
                Some(id) => {
                    inner.receivers.remove(&id);
                }
                None => return Err("receiver limit reached: release or forget an old TV first"),
            }
        }
        let token = random_token();
        let id = loop {
            let candidate = random_hex(6);
            if !inner.receivers.contains_key(&candidate) {
                break candidate;
            }
        };
        let name = requested_name.and_then(sanitize_name).unwrap_or_else(|| "Телевизор".into());
        let state = idle_state();
        let quick_key = random_hex(16);
        let quick_expires = now + chrono::Duration::seconds(QUICK_TTL_SECS);
        let receiver = Receiver {
            id: id.clone(),
            name: name.clone(),
            token_hash: sha256(token.as_bytes()),
            code: random_code(),
            created_at: now,
            last_seen: now,
            owner: None,
            online: false,
            conn_id: 0,
            tx: None,
            state: state.clone(),
            load: None,
            now: None,
            pending: None,
            pending_detail: None,
            queued_commands: VecDeque::new(),
            last_state_at: None,
            load_seq: 0,
            seen_state_for_load: 0,
            quick_hash: Some(sha256(quick_key.as_bytes())),
            quick_expires_at: Some(quick_expires),
            quick_cmd_times: Vec::new(),
        };
        let code = receiver.code.clone();
        inner.receivers.insert(id.clone(), receiver);
        Ok(ReceiverGrant {
            ok: true,
            id,
            name,
            code,
            claimed: false,
            token: Some(token),
            resumed: false,
            ws_path: "/tv/ws".into(),
            state,
            quick_path: Some(format!("/r/{quick_key}")),
            quick_expires_at: Some(quick_expires.to_rfc3339()),
        })
    }

    /// Resolves a receiver token (cookie / query / bearer) to its id.
    pub fn authenticate_receiver(&self, token: &str, now: DateTime<Utc>) -> Option<String> {
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        let r = Self::find_by_token(&mut inner, token)?;
        r.last_seen = now;
        Some(r.id.clone())
    }

    fn info(r: &Receiver, device_id: Option<&str>) -> Value {
        let mine = r.owner.as_ref().is_some_and(|o| Some(o.device_id.as_str()) == device_id);
        // The pairing code belongs to the TV screen: only its owner, the host
        // (loopback) and internal callers may read it. Any other paired phone
        // must not be able to claim a TV it cannot see.
        let trusted = mine || device_id.is_none() || device_id == Some("host");
        let code: Option<&str> = if trusted { Some(r.code.as_str()) } else { None };
        json!({
            "id": r.id,
            "name": r.name,
            "code": code,
            "claimed": r.owner.is_some(),
            "mine": mine,
            "owner_name": r.owner.as_ref().map(|o| o.name.clone()),
            "online": r.online,
            "state": r.state,
            "now": r.now,
            "pending_request": r.pending,
            "pending_request_data": r.pending_detail,
            "created_at": r.created_at.to_rfc3339(),
            "last_seen": r.last_seen.to_rfc3339(),
        })
    }

    /// All receivers with `mine` resolved for the given controller device.
    pub fn list_receivers(&self, device_id: Option<&str>) -> Vec<Value> {
        let mut inner = self.lock();
        self.prune(&mut inner, Utc::now());
        let mut list: Vec<&Receiver> = inner.receivers.values().collect();
        list.sort_by(|a, b| b.last_seen.cmp(&a.last_seen).then(a.name.cmp(&b.name)));
        list.into_iter().map(|r| Self::info(r, device_id)).collect()
    }

    pub fn receiver_info(&self, receiver_id: &str, device_id: Option<&str>) -> Option<Value> {
        let mut inner = self.lock();
        self.prune(&mut inner, Utc::now());
        inner.receivers.get(receiver_id).map(|r| Self::info(r, device_id))
    }

    fn claim_rate_ok(inner: &mut Inner, device_id: &str) -> bool {
        let now = Instant::now();
        let list = inner.claim_attempts.entry(device_id.to_owned()).or_default();
        list.retain(|at| now.duration_since(*at) < Duration::from_secs(60));
        if list.len() >= CLAIM_ATTEMPTS_PER_MIN {
            return false;
        }
        list.push(now);
        true
    }

    /// Controller claims a receiver by the 6-digit code shown on the TV.
    /// With `receiver_id` the code must belong to that receiver.
    pub fn claim(
        &self,
        device_id: &str,
        device_name: &str,
        receiver_id: Option<&str>,
        code: &str,
        now: DateTime<Utc>,
    ) -> Result<Value, ClaimError> {
        self.claim_with_policy(device_id, device_name, receiver_id, code, now, false)
    }

    /// Claim a receiver by its 6-digit code. When it is already owned by a
    /// different controller the claim is rejected with [`ClaimError::AlreadyClaimed`]
    /// (the owner must `release` it first), so knowing the code can never steal
    /// a TV that is in use. `allow_takeover` is reserved for the host/admin path.
    fn claim_with_policy(
        &self,
        device_id: &str,
        device_name: &str,
        receiver_id: Option<&str>,
        code: &str,
        now: DateTime<Utc>,
        allow_takeover: bool,
    ) -> Result<Value, ClaimError> {
        let submitted: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        if !Self::claim_rate_ok(&mut inner, device_id) {
            return Err(ClaimError::RateLimited);
        }
        if submitted.len() != 6 || !submitted.chars().all(|c| c.is_ascii_digit()) {
            return Err(ClaimError::Invalid);
        }
        let target_id = match receiver_id {
            Some(id) => {
                let Some(r) = inner.receivers.get(id) else { return Err(ClaimError::UnknownReceiver) };
                if !constant_time_eq(r.code.as_bytes(), submitted.as_bytes()) {
                    return Err(ClaimError::Invalid);
                }
                id.to_owned()
            }
            None => {
                let found = inner
                    .receivers
                    .values()
                    .find(|r| constant_time_eq(r.code.as_bytes(), submitted.as_bytes()))
                    .map(|r| r.id.clone());
                match found {
                    Some(id) => id,
                    None => return Err(ClaimError::Invalid),
                }
            }
        };
        let (tx, info) = {
            let r = inner.receivers.get_mut(&target_id).expect("checked above");
            let previous_owner = r.owner.as_ref().map(|o| o.device_id.clone());
            if !allow_takeover {
                match &r.owner {
                    Some(owner) if owner.device_id == device_id => {
                        // Same controller re-claiming: idempotent, no claim frame spam.
                        return Ok(Self::info(r, Some(device_id)));
                    }
                    Some(_) => return Err(ClaimError::AlreadyClaimed),
                    None => {}
                }
            }
            r.owner = Some(Owner { device_id: device_id.to_owned(), name: device_name.to_owned() });
            if let Some(tx) = &r.tx {
                let _ = tx.send(json!({
                    "type": "claim",
                    "by": device_name,
                    "by_id": device_id,
                    "changed_owner": previous_owner.as_deref() != Some(device_id),
                }));
            }
            (r.tx.clone(), Self::info(r, Some(device_id)))
        };
        let _ = tx;
        Ok(info)
    }

    /// Claim a receiver that is still unclaimed, identified only by the 6-digit
    /// code on its TV screen. Used to pair a fresh phone straight from the TV
    /// code: an already-owned TV can never be taken over this way, even by
    /// someone who knows its code.
    pub fn claim_unclaimed(
        &self,
        device_id: &str,
        device_name: &str,
        code: &str,
        now: DateTime<Utc>,
    ) -> Result<Value, ClaimError> {
        let submitted: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        if !Self::claim_rate_ok(&mut inner, device_id) {
            return Err(ClaimError::RateLimited);
        }
        if submitted.len() != 6 || !submitted.chars().all(|c| c.is_ascii_digit()) {
            return Err(ClaimError::Invalid);
        }
        let found = inner
            .receivers
            .values()
            .find(|r| r.owner.is_none() && constant_time_eq(r.code.as_bytes(), submitted.as_bytes()))
            .map(|r| r.id.clone());
        let Some(target_id) = found else { return Err(ClaimError::Invalid) };
        let (tx, info) = {
            let r = inner.receivers.get_mut(&target_id).expect("checked above");
            r.owner = Some(Owner { device_id: device_id.to_owned(), name: device_name.to_owned() });
            if let Some(tx) = &r.tx {
                let _ = tx.send(json!({
                    "type": "claim",
                    "by": device_name,
                    "by_id": device_id,
                    "changed_owner": true,
                }));
            }
            (r.tx.clone(), Self::info(r, Some(device_id)))
        };
        let _ = tx;
        Ok(info)
    }

    /// One-tap pairing: an authenticated controller claims a receiver that is
    /// still unclaimed without presenting the code shown on the TV. Already
    /// owned by the same controller is idempotent (no duplicate claim frame);
    /// owned by anyone else is rejected with [`ClaimError::AlreadyClaimed`].
    pub fn auto_claim(
        &self,
        device_id: &str,
        device_name: &str,
        receiver_id: &str,
        now: DateTime<Utc>,
    ) -> Result<Value, ClaimError> {
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        let Some(r) = inner.receivers.get_mut(receiver_id) else {
            return Err(ClaimError::UnknownReceiver);
        };
        match &r.owner {
            Some(owner) if owner.device_id == device_id => return Ok(Self::info(r, Some(device_id))),
            Some(_) => return Err(ClaimError::AlreadyClaimed),
            None => {}
        }
        r.owner = Some(Owner { device_id: device_id.to_owned(), name: device_name.to_owned() });
        if let Some(tx) = &r.tx {
            let _ = tx.send(json!({
                "type": "claim",
                "by": device_name,
                "by_id": device_id,
                "changed_owner": true,
            }));
        }
        Ok(Self::info(r, Some(device_id)))
    }

    /// True when `code` matches a receiver that is still waiting for a controller.
    pub fn has_unclaimed_code(&self, code: &str) -> bool {
        let submitted: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        if submitted.len() != 6 || !submitted.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let inner = self.lock();
        inner
            .receivers
            .values()
            .any(|r| r.owner.is_none() && constant_time_eq(r.code.as_bytes(), submitted.as_bytes()))
    }

    /// Release a receiver: the owner (or the host, device_id "host") clears the claim
    /// and the TV goes back to its waiting screen with a fresh code.
    pub fn release(&self, device_id: &str, receiver_id: &str) -> Result<Value, ClaimError> {
        let mut inner = self.lock();
        let Some(r) = inner.receivers.get_mut(receiver_id) else { return Err(ClaimError::UnknownReceiver) };
        let is_owner = r.owner.as_ref().is_some_and(|o| o.device_id == device_id) || device_id == "host";
        if !is_owner {
            return Err(ClaimError::NotOwner);
        }
        r.owner = None;
        let code = random_code();
        r.code = code.clone();
        r.pending = None;
        r.pending_detail = None;
        r.queued_commands.clear();
        // Nobody owns this TV any more: drop the film so a later reconnect or
        // page reload cannot start an unclaimed playback from the old load.
        r.load = None;
        r.load_seq = r.load_seq.wrapping_add(1);
        r.now = None;
        r.state = Self::cleared_state(r);
        if let Some(tx) = &r.tx {
            // The rotating code must travel with the release frame: the TV screen
            // shows the new code immediately (otherwise the phone would see a code
            // the TV never displays).
            let _ = tx.send(json!({ "type": "release", "reason": "controller released the TV", "code": code }));
        }
        // The caller was the owner (or the host) a moment ago and the TV screen
        // already shows the rotated code, so the response carries it.
        let quick_status = json!({
            "type": "status",
            "receiver_id": receiver_id,
            "receiver": {
                "id": r.id, "name": r.name, "online": r.online,
                "claimed": false, "owner_name": Value::Null,
            },
            "state": r.state,
            "now": r.now,
        });
        let info = Self::info(r, None);
        let _ = inner.quick_tx.send(quick_status);
        Ok(info)
    }

    pub fn forget(&self, device_id: &str, receiver_id: &str) -> bool {
        let mut inner = self.lock();
        let allowed = inner
            .receivers
            .get(receiver_id)
            .is_some_and(|r| r.owner.as_ref().is_some_and(|o| o.device_id == device_id) || device_id == "host");
        if !allowed {
            return false;
        }
        if let Some(r) = inner.receivers.remove(receiver_id) {
            if let Some(tx) = &r.tx {
                let _ = tx.send(json!({ "type": "forget" }));
            }
            let _ = inner.quick_tx.send(json!({
                "type": "revoked", "receiver_id": receiver_id, "reason": "forgotten",
            }));
            return true;
        }
        false
    }

    fn is_owner(r: &Receiver, device_id: &str) -> bool {
        r.owner.as_ref().is_some_and(|o| o.device_id == device_id) || device_id == "host"
    }

    /// Idle TV state after `release`/`stop`: nothing loaded, volume and mute kept.
    fn cleared_state(r: &Receiver) -> Value {
        json!({
            "status": "idle",
            "position": 0.0,
            "duration": 0.0,
            "playing": false,
            "volume": r.state.get("volume").cloned().unwrap_or(json!(1.0)),
            "muted": r.state.get("muted").cloned().unwrap_or(json!(false)),
            "engine": "none",
            "error": null,
            "audio_tracks": [],
            "audio_index": -1,
            "updated_at": Utc::now().to_rfc3339(),
        })
    }

    /// Pushes a validated `load` to a receiver owned by the controller.
    pub fn send_load(&self, device_id: &str, receiver_id: &str, load: &Value) -> Result<Value, String> {
        let (clean, now_summary) = sanitize_load(load)?;
        let mut inner = self.lock();
        let Some(r) = inner.receivers.get_mut(receiver_id) else {
            return Err("unknown receiver".into());
        };
        if !Self::is_owner(r, device_id) {
            return Err("receiver is not linked to this controller".into());
        }
        r.load = Some(clean.clone());
        r.load_seq = r.load_seq.wrapping_add(1);
        r.now = Some(now_summary.clone());
        r.pending = None;
        r.pending_detail = None;
        // A new film supersedes commands queued for the previous one; commands
        // sent after this load are queued/appended in order.
        r.queued_commands.clear();
        r.state = json!({
            "status": "loading", "position": 0.0, "duration": 0.0, "playing": false,
            "volume": r.state.get("volume").cloned().unwrap_or(json!(1.0)),
            "muted": r.state.get("muted").cloned().unwrap_or(json!(false)),
            "engine": "none", "error": null, "audio_tracks": [], "audio_index": -1,
            "updated_at": Utc::now().to_rfc3339(),
        });
        let delivered = match &r.tx {
            Some(tx) => tx.send(json!({ "type": "load", "load": clean, "load_seq": r.load_seq })).is_ok(),
            None => false,
        };
        let state = r.state.clone();
        let _ = inner.quick_tx.send(json!({
            "type": "state", "receiver_id": receiver_id, "state": state.clone(), "now": now_summary.clone(),
        }));
        Ok(json!({ "ok": true, "delivered": delivered, "now": now_summary, "state": state }))
    }

    fn build_command_frame(input: &Value) -> Result<Value, String> {
        let obj = input.as_object().ok_or("command payload must be a JSON object")?;
        let command = obj
            .get("command")
            .or_else(|| obj.get("action"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !COMMANDS.contains(&command) {
            return Err(format!("unsupported command '{command}'"));
        }
        let mut frame = json!({ "type": "command", "command": command });
        let map = frame.as_object_mut().expect("object");
        match command {
            "seek" => {
                let position = clean_number(obj.get("position"), "position")?.ok_or("command 'seek' requires 'position'")?;
                if !(0.0..=604_800.0).contains(&position) {
                    return Err("field 'position' must be between 0 and 604800".into());
                }
                map.insert("position".into(), json!(position));
            }
            "seek_by" => {
                let delta = clean_number(obj.get("delta"), "delta")?.ok_or("command 'seek_by' requires 'delta'")?;
                if !(-3600.0..=3600.0).contains(&delta) {
                    return Err("field 'delta' must be between -3600 and 3600 seconds".into());
                }
                map.insert("delta".into(), json!(delta));
            }
            "episode" | "next_episode" => {
                if let Some(v) = clean_int(obj.get("season"), "season", 0, 1000)? { map.insert("season".into(), json!(v)); }
                if let Some(v) = clean_int(obj.get("episode"), "episode", 0, 10_000)? { map.insert("episode".into(), json!(v)); }
                // The phone may address an episode by its row index in the loaded
                // `episodes` list; the TV needs it alongside season/episode.
                if let Some(v) = clean_int(obj.get("index"), "index", 0, 10_000)? { map.insert("index".into(), json!(v)); }
                if let Some(v) = clean_int(obj.get("delta"), "delta", -100, 100)? { map.insert("delta".into(), json!(v)); }
            }
            "audio" => {
                let index = clean_int(obj.get("index"), "index", 0, 64)?.ok_or("command 'audio' requires 'index'")?;
                map.insert("index".into(), json!(index));
            }
            "volume" => {
                let volume = clean_number(obj.get("volume"), "volume")?.ok_or("command 'volume' requires 'volume'")?;
                if !(0.0..=1.0).contains(&volume) {
                    return Err("field 'volume' must be between 0 and 1".into());
                }
                map.insert("volume".into(), json!(volume));
            }
            "mute" => {
                let muted = clean_bool(obj.get("muted"), "muted")?.ok_or("command 'mute' requires 'muted'")?;
                map.insert("muted".into(), json!(muted));
            }
            _ => {}
        }
        Ok(frame)
    }

    /// Validates and forwards a transport command to the TV. If the TV socket is
    /// absent the command is queued (bounded FIFO) and replayed after `hello` on
    /// the next connection: the HTTP result then has `delivered:false, queued:true`.
    pub fn send_command(&self, device_id: &str, receiver_id: &str, input: &Value) -> Result<Value, String> {
        let frame = Self::build_command_frame(input)?;
        let command = frame.get("command").and_then(Value::as_str).unwrap_or("").to_owned();
        let mut inner = self.lock();
        let (delivered, state, now_summary, pending_commands) = {
            let Some(r) = inner.receivers.get_mut(receiver_id) else {
                return Err("unknown receiver".into());
            };
            if !Self::is_owner(r, device_id) {
                return Err("receiver is not linked to this controller".into());
            }
            if command == "stop" {
                // "Stop on TV" ends the session: forget the load so a reconnect or a
                // TV page reload shows the waiting screen instead of restarting it.
                r.load = None;
                r.load_seq = r.load_seq.wrapping_add(1);
                r.now = None;
                r.pending = None;
                r.pending_detail = None;
                let cleared = Self::cleared_state(r);
                r.state = cleared;
                // Older queued transport commands belong to the ended session.
                r.queued_commands.clear();
            }
            let sent = match &r.tx {
                Some(tx) => tx.send(frame.clone()).is_ok(),
                None => false,
            };
            if !sent {
                // Offline (or the socket's receiver set just closed): keep the
                // command for the next WebSocket instead of reporting a silent
                // "ok" that never reaches the TV.
                if r.queued_commands.len() >= MAX_QUEUED_COMMANDS {
                    r.queued_commands.pop_front();
                }
                r.queued_commands.push_back(frame.clone());
            }
            (sent, r.state.clone(), r.now.clone(), r.queued_commands.len())
        };
        let _ = inner.quick_tx.send(json!({
            "type": "state", "receiver_id": receiver_id, "state": state, "now": now_summary,
        }));
        Ok(json!({
            "ok": true,
            "delivered": delivered,
            "queued": !delivered,
            "pending_commands": pending_commands,
            "command": frame,
        }))
    }

    pub fn clear_request(&self, device_id: &str, receiver_id: &str) -> Result<Value, String> {
        let mut inner = self.lock();
        let Some(r) = inner.receivers.get_mut(receiver_id) else {
            return Err("unknown receiver".into());
        };
        if !Self::is_owner(r, device_id) {
            return Err("receiver is not linked to this controller".into());
        }
        r.pending = None;
        r.pending_detail = None;
        Ok(json!({ "ok": true }))
    }

    // ---- TV side ---------------------------------------------------------

    /// Marks the receiver online, returns a connection id, its broadcast receiver
    /// and the initial `hello` frame (receiver info + last load + state).
    pub fn tv_connect(&self, receiver_id: &str) -> Option<(u64, broadcast::Receiver<Value>, Value)> {
        let mut inner = self.lock();
        let conn_id = inner.next_conn;
        inner.next_conn += 1;
        let r = inner.receivers.get_mut(receiver_id)?;
        let (tx, rx) = broadcast::channel(TV_CHANNEL_CAPACITY);
        r.online = true;
        r.conn_id = conn_id;
        r.tx = Some(tx.clone());
        r.last_seen = Utc::now();
        let claimed = r.owner.is_some();
        // A TV nobody owns never gets a load replayed (release/stop also clear it,
        // this is the belt-and-braces guard for reconnect after unlink).
        let hello_load: Option<Value> = if claimed { r.load.clone() } else { None };
        // Commands accepted while the TV was offline are replayed after `hello`,
        // in their original order, so a load and a following `play` arrive as
        // load → play on the freshly connected socket.
        let queued: Vec<Value> = if claimed {
            r.queued_commands.drain(..).collect()
        } else {
            r.queued_commands.clear();
            Vec::new()
        };
        let (hello, quick_status) = {
            let hello = json!({
                "type": "hello",
                "receiver": {
                    "id": r.id, "name": r.name, "code": r.code,
                    "claimed": claimed,
                    "owner_name": r.owner.as_ref().map(|o| o.name.clone()),
                },
                "load": hello_load,
                "load_seq": r.load_seq,
                "state": r.state,
            });
            let quick_status = json!({
                "type": "status",
                "receiver_id": r.id,
                "receiver": {
                    "id": r.id, "name": r.name, "online": true,
                    "claimed": claimed,
                    "owner_name": r.owner.as_ref().map(|o| o.name.clone()),
                },
                "state": r.state,
                "now": r.now,
            });
            (hello, quick_status)
        };
        // The channel was created with capacity TV_CHANNEL_CAPACITY (> MAX_QUEUED_COMMANDS),
        // so the whole bounded queue fits without lagging the fresh receiver.
        for frame in queued {
            let _ = tx.send(frame);
        }
        let _ = inner.quick_tx.send(quick_status);
        Some((conn_id, rx, hello))
    }

    pub fn tv_ping(&self, receiver_id: &str) {
        let mut inner = self.lock();
        if let Some(r) = inner.receivers.get_mut(receiver_id) {
            r.last_seen = Utc::now();
        }
    }

    pub fn tv_disconnect(&self, receiver_id: &str, conn_id: u64) {
        let mut inner = self.lock();
        let mut revoked = false;
        if let Some(r) = inner.receivers.get_mut(receiver_id) {
            if r.conn_id == conn_id {
                r.online = false;
                r.tx = None;
                // The TV left: revoke its QR quick-remote key. A page reload
                // re-registers and shows a fresh QR.
                r.quick_hash = None;
                r.quick_expires_at = None;
                revoked = true;
            }
        }
        if revoked {
            let _ = inner.quick_tx.send(json!({
                "type": "revoked", "receiver_id": receiver_id, "reason": "tv_offline",
            }));
        }
    }

    pub fn update_state(&self, receiver_id: &str, input: &Value) -> Result<Value, String> {
        self.update_state_for_load(receiver_id, input, None)
    }

    /// State report from the TV. When the TV includes the `load_seq` epoch of the
    /// broadcast it is playing/reporting, a report for an older broadcast (e.g. a
    /// buffered `playing`/`buffering` frame arriving after the phone sent a new
    /// film) is ignored instead of overwriting the fresh load. Reports without an
    /// epoch are still accepted for older TV pages.
    ///
    /// An explicit `load_seq: 0` is how legacy TV pages report before they have
    /// applied their first `load` (`S.loadSeq || 0`). It is therefore treated as
    /// "no epoch": accepted as a legacy report instead of blocking the TV until
    /// it happens to receive a newer load.
    ///
    /// Throttling only suppresses the *broadcast* (and `last_state_at` bump) for
    /// same-status updates that arrive within [`STATE_MIN_INTERVAL`]; the newest
    /// values are always stored in `r.state`, so a seek or volume change while
    /// paused is never lost.
    pub fn update_state_for_load(&self, receiver_id: &str, input: &Value, epoch: Option<u64>) -> Result<Value, String> {
        let clean = sanitize_tv_state(input, Utc::now())?;
        let mut inner = self.lock();
        let (state, now_summary, broadcast) = {
            let Some(r) = inner.receivers.get_mut(receiver_id) else {
                return Err("unknown receiver".into());
            };
            if let Some(seq) = epoch {
                // Explicit 0 is a legacy page that has not applied a load yet.
                if seq != 0 && seq != r.load_seq {
                    return Ok(r.state.clone());
                }
            }
            // After Stop/Release the hub has already cleared `load`. A stale state
            // report that was in flight from the TV (paused/playing with the old
            // position) must not resurrect the ended session on the remote.
            // While idle, only an idle report may update the state.
            let reported = clean.get("status").and_then(Value::as_str).unwrap_or("idle");
            if r.load.is_none() && reported != "idle" {
                return Ok(r.state.clone());
            }
            // Only the device's own transcript may change the shown film. A buzzy
            // heartbeat must not overwrite a freshly loaded film or a paused flag.
            // While no load exists only `idle` is accepted (guarded above).
            let only_idle_bookkeeping = r.load.is_none() && reported == "idle";
            let is_first_report_for_load = r.seen_state_for_load != r.load_seq;
            let changed = r.state.get("status") != clean.get("status");
            let throttled = !only_idle_bookkeeping && !is_first_report_for_load && !changed
                && r.last_state_at.is_some_and(|last| last.elapsed() < STATE_MIN_INTERVAL);
            let broadcast = !throttled || only_idle_bookkeeping;
            if broadcast {
                r.last_state_at = Some(Instant::now());
                r.last_seen = Utc::now();
            }
            // Always keep the newest values. Throttling only coalesces the
            // broadcast to quick-remote subscribers; polling controllers read
            // `r.state` directly and must see the latest position/volume/etc.
            r.state = clean.clone();
            r.seen_state_for_load = r.load_seq;
            (r.state.clone(), r.now.clone(), broadcast)
        };
        if broadcast {
            let _ = inner.quick_tx.send(json!({
                "type": "state", "receiver_id": receiver_id, "state": state, "now": now_summary,
            }));
        }
        Ok(clean)
    }

    /// A request raised on the TV (remote key "next"/"prev"/"episodes" or a
    /// requested episode that has no stream in the current load). The phone
    /// overlay sees `pending_request` and opens the episode picker.
    pub fn set_request(&self, receiver_id: &str, request: Value) -> Result<(), String> {
        let kind = request.get("request").and_then(Value::as_str).unwrap_or("");
        if !["next", "prev", "episodes", "episode"].contains(&kind) {
            return Err("unknown request".into());
        }
        // Optional epoch: a request that carries `load_seq` must belong to the
        // load that is still current. Legacy TV pages that do not send it are
        // accepted as before.
        let request_epoch = request.get("load_seq").and_then(Value::as_u64);
        // An `episode` request from the TV may target a concrete season/episode
        // (or list index/delta). Keep that choice; only the whitelisted integers
        // are stored, never arbitrary client text.
        let mut detail = serde_json::Map::new();
        if kind == "episode" {
            if let Some(v) = clean_int(request.get("season"), "season", 0, 1000)? { detail.insert("season".into(), json!(v)); }
            if let Some(v) = clean_int(request.get("episode"), "episode", 0, 10_000)? { detail.insert("episode".into(), json!(v)); }
            if let Some(v) = clean_int(request.get("index"), "index", 0, 10_000)? { detail.insert("index".into(), json!(v)); }
            if let Some(v) = clean_int(request.get("delta"), "delta", -100, 100)? { detail.insert("delta".into(), json!(v)); }
        }
        let mut inner = self.lock();
        let Some(r) = inner.receivers.get_mut(receiver_id) else {
            return Err("unknown receiver".into());
        };
        if let Some(seq) = request_epoch {
            if seq != 0 && seq != r.load_seq {
                return Ok(());
            }
        }
        r.pending = Some(kind.to_owned());
        r.pending_detail = if detail.is_empty() { None } else { Some(Value::Object(detail)) };
        Ok(())
    }

    /// The TV auto-advanced to another entry of the loaded `episodes` list.
    pub fn note_episode(&self, receiver_id: &str, input: &Value) -> Result<(), String> {
        let season = clean_int(input.get("season"), "season", 0, 1000)?;
        let episode = clean_int(input.get("episode"), "episode", 0, 10_000)?;
        let title = clean_text(input.get("title"), "title", MAX_TITLE_CHARS)?;
        let subtitle = clean_text(input.get("subtitle"), "subtitle", MAX_TITLE_CHARS)?;
        let input_epoch = input.get("load_seq").and_then(Value::as_u64);
        let mut inner = self.lock();
        let Some(r) = inner.receivers.get_mut(receiver_id) else {
            return Err("unknown receiver".into());
        };
        if let Some(seq) = input_epoch {
            if seq != 0 && seq != r.load_seq {
                return Ok(());
            }
        }
        let Some(now) = r.now.as_mut().and_then(Value::as_object_mut) else {
            return Ok(());
        };
        if let Some(v) = season { now.insert("season".into(), json!(v)); }
        if let Some(v) = episode { now.insert("episode".into(), json!(v)); }
        if let Some(v) = subtitle { now.insert("subtitle".into(), json!(v)); }
        if let Some(v) = title { now.insert("episode_title".into(), json!(v)); }
        let now_snapshot = now.clone();
        let _ = inner.quick_tx.send(json!({
            "type": "now", "receiver_id": receiver_id, "now": now_snapshot,
        }));
        Ok(())
    }

    /// Resolves a QR quick-remote key to its receiver (format + TTL checked).
    fn find_by_quick<'a>(inner: &'a mut Inner, key: &str, now: DateTime<Utc>) -> Option<&'a mut Receiver> {
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let hash = sha256(key.as_bytes());
        inner.receivers.values_mut().find(|r| {
            r.quick_hash.is_some_and(|h| constant_time_eq(&h, &hash))
                && r.quick_expires_at.is_some_and(|t| t > now)
        })
    }

    pub fn quick_valid(&self, key: &str, now: DateTime<Utc>) -> bool {
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        Self::find_by_quick(&mut inner, key, now).is_some()
    }

    /// Test hook: force a fresh quick-remote key for `receiver_id` and subscribe
    /// to the hub's quick-remote broadcast (mirrors the real /r/<key> flow).
    pub fn quick_subscribe_for_tests(&self, receiver_id: &str) -> (String, broadcast::Receiver<Value>) {
        let mut inner = self.lock();
        let key = hex(&crate::remote::random_bytes(16).unwrap_or_else(|_| vec![0u8; 16]));
        let rx = inner.quick_tx.subscribe();
        let r = inner.receivers.get_mut(receiver_id).expect("receiver exists in test");
        r.quick_hash = Some(sha256(key.as_bytes()));
        r.quick_expires_at = Some(Utc::now() + chrono::Duration::seconds(QUICK_TTL_SECS));
        (key, rx)
    }

    /// Opens a quick-remote session: validates the key, subscribes to updates
    /// and builds the `hello` frame (never includes the 6-digit pairing code).
    pub fn quick_subscribe(
        &self,
        key: &str,
        now: DateTime<Utc>,
    ) -> Option<(String, broadcast::Receiver<Value>, Value)> {
        let mut inner = self.lock();
        self.prune(&mut inner, now);
        let rx = inner.quick_tx.subscribe();
        let r = Self::find_by_quick(&mut inner, key, now)?;
        let hello = json!({
            "type": "hello",
            "receiver": {
                "id": r.id,
                "name": r.name,
                "online": r.online,
                "claimed": r.owner.is_some(),
                "owner_name": r.owner.as_ref().map(|o| o.name.clone()),
            },
            "state": r.state,
            "now": r.now,
            "expires_at": r.quick_expires_at.map(|t| t.to_rfc3339()),
        });
        Some((r.id.clone(), rx, hello))
    }

    /// Forwards a command from a QR quick remote. The key capability replaces
    /// controller auth; only the receiver the key belongs to can be addressed.
    pub fn quick_command_for(&self, receiver_id: &str, input: &Value) -> Result<Value, String> {
        let frame = Self::build_command_frame(input)?;
        let command = frame.get("command").and_then(Value::as_str).unwrap_or("").to_owned();
        let mut inner = self.lock();
        let now = Utc::now();
        let (delivered, state, now_summary) = {
            let Some(r) = inner.receivers.get_mut(receiver_id) else {
                return Err("unknown receiver".into());
            };
            if r.quick_hash.is_none() || !r.quick_expires_at.is_some_and(|t| t > now) {
                return Err("quick key is expired or revoked".into());
            }
            let tick = Instant::now();
            r.quick_cmd_times.retain(|at| tick.duration_since(*at) < Duration::from_secs(QUICK_COMMAND_WINDOW_SECS));
            if r.quick_cmd_times.len() >= QUICK_COMMAND_RATE {
                return Err("too many commands, slow down".into());
            }
            r.quick_cmd_times.push(tick);
            if command == "stop" {
                r.load = None;
                r.load_seq = r.load_seq.wrapping_add(1);
                r.now = None;
                r.pending = None;
                r.pending_detail = None;
                // Ending the session also discards commands queued by the phone.
                r.queued_commands.clear();
                let cleared = Self::cleared_state(r);
                r.state = cleared;
            }
            r.last_seen = Utc::now();
            let delivered = match &r.tx {
                Some(tx) => tx.send(frame.clone()).is_ok(),
                None => false,
            };
            (delivered, r.state.clone(), r.now.clone())
        };
        let _ = inner.quick_tx.send(json!({
            "type": "state", "receiver_id": receiver_id, "state": state, "now": now_summary,
        }));
        Ok(json!({ "type": "ack", "ok": true, "delivered": delivered, "command": frame }))
    }
}

fn sanitize_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_NAME_CHARS)
        .collect();
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

fn parse_json_body(body: &[u8]) -> Result<Value, (u16, Value)> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(body).map_err(|_| (400, json!({ "error": "invalid JSON body" })))
}

fn claim_error(error: ClaimError) -> (u16, Value) {
    match error {
        ClaimError::Invalid => (401, json!({ "error": "code is invalid or expired" })),
        ClaimError::RateLimited => (429, json!({ "error": "too many attempts, try again later" })),
        ClaimError::AlreadyClaimed => (403, json!({ "error": "receiver is already linked to another controller" })),
        ClaimError::NotOwner => (403, json!({ "error": "receiver is not linked to this device" })),
        ClaimError::UnknownReceiver => (404, json!({ "error": "unknown receiver" })),
    }
}

/// Status mapping for load/command/request errors: unknown receiver is 404,
/// ownership mismatch is 403, everything else is a validation error (400).
fn controller_error(message: String) -> (u16, Value) {
    let status = if message == "unknown receiver" {
        404
    } else if message.starts_with("receiver is not linked") {
        403
    } else {
        400
    };
    (status, json!({ "error": message }))
}

/// Shared dispatcher for `/api/cast/...` (loopback main server and the
/// authenticated LAN gateway both call this). Returns `None` when the path is
/// not a cast endpoint. `device_id` "host" is the loopback host UI.
pub fn handle_api(
    cast: &CastHub,
    device_id: &str,
    device_name: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> Option<(u16, Value)> {
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // segs: ["api", "cast", ...]
    if segs.len() < 2 || segs[0] != "api" || segs[1] != "cast" {
        return None;
    }
    let rest = &segs[2..];
    let now = Utc::now();
    let get = method == "GET" || method == "HEAD";
    let post = method == "POST";
    let out = match (method_is(get, post), rest) {
        (Some("GET"), []) => (200, json!({ "ok": true, "receivers": cast.list_receivers(Some(device_id)) })),
        (Some("GET"), ["status"]) => (200, json!({
            "ok": true,
            "receivers": cast.list_receivers(Some(device_id)),
            "device": { "id": device_id, "name": device_name },
        })),
        (Some("GET"), ["receivers"]) => (200, json!({
            "ok": true,
            "receivers": cast.list_receivers(Some(device_id)),
            "device": { "id": device_id, "name": device_name },
        })),
        (Some("GET"), ["receivers", id]) => match cast.receiver_info(id, Some(device_id)) {
            Some(info) => (200, json!({ "ok": true, "receiver": info })),
            None => (404, json!({ "error": "unknown receiver" })),
        },
        (Some("POST"), ["claim"]) => {
            let body = match parse_json_body(body) { Ok(b) => b, Err(e) => return Some(e) };
            let code = body.get("code").and_then(Value::as_str).unwrap_or("");
            match cast.claim(device_id, device_name, None, code, now) {
                Ok(info) => (200, json!({ "ok": true, "receiver": info })),
                Err(e) => claim_error(e),
            }
        }
        (Some("POST"), ["receivers", id, "claim"]) => {
            let body = match parse_json_body(body) { Ok(b) => b, Err(e) => return Some(e) };
            let code = body.get("code").and_then(Value::as_str).unwrap_or("");
            match cast.claim(device_id, device_name, Some(id), code, now) {
                Ok(info) => (200, json!({ "ok": true, "receiver": info })),
                Err(e) => claim_error(e),
            }
        }
        // One-tap pairing: an authenticated controller claims an unclaimed TV
        // without the 6-digit code. No body/code is read (empty or absent body
        // is fine). 403 when another controller owns it, 404 when unknown.
        (Some("POST"), ["receivers", id, "auto-claim"]) => {
            match cast.auto_claim(device_id, device_name, id, now) {
                Ok(info) => (200, json!({ "ok": true, "receiver": info })),
                Err(e) => claim_error(e),
            }
        }
        (Some("POST"), ["receivers", id, "load"]) => {
            let body = match parse_json_body(body) { Ok(b) => b, Err(e) => return Some(e) };
            match cast.send_load(device_id, id, &body) {
                Ok(result) => (200, result),
                Err(message) => controller_error(message),
            }
        }
        (Some("POST"), ["receivers", id, "command"]) => {
            let body = match parse_json_body(body) { Ok(b) => b, Err(e) => return Some(e) };
            match cast.send_command(device_id, id, &body) {
                Ok(result) => (200, result),
                Err(message) => controller_error(message),
            }
        }
        (Some("POST"), ["receivers", id, "release"]) => match cast.release(device_id, id) {
            Ok(info) => (200, json!({ "ok": true, "receiver": info })),
            Err(e) => claim_error(e),
        },
        (Some("POST"), ["receivers", id, "request", "clear"]) => match cast.clear_request(device_id, id) {
            Ok(result) => (200, result),
            Err(message) => controller_error(message),
        },
        (Some("POST"), ["receivers", id, "forget"]) => {
            if cast.forget(device_id, id) {
                (200, json!({ "ok": true }))
            } else {
                (404, json!({ "error": "unknown receiver" }))
            }
        }
        _ => (404, json!({ "error": "unknown cast endpoint" })),
    };
    Some(out)
}

fn method_is<'a>(get: bool, post: bool) -> Option<&'a str> {
    if get { Some("GET") } else if post { Some("POST") } else { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        Utc::now()
    }

    fn sample_load() -> Value {
        json!({
            "item": { "title": "Тест", "subtitle": "S01E02", "title_id": "tmdb:tv:1", "season": 1, "episode": 2, "kind": "episode" },
            "stream": {
                "kind": "hls", "quality": "1080p", "provider": "lordfilm", "start_position": 12.5,
                "sources": [
                    { "url": "https://cdn.example/master.m3u8", "label": "напрямую" },
                    { "url": "/api/proxy?u=abc&sid=s1&p=proxy", "label": "через KADR" }
                ]
            },
            "episodes": [
                { "season": 1, "episode": 1, "title": "Пилот" },
                { "season": 1, "episode": 2, "title": "Вторая серия", "stream": { "sources": ["/api/play/src1"] } }
            ],
            "audio_tracks": [ { "id": "rus", "label": "Русский дубляж", "selected": true } ],
            "source_label": "LordFilm · 1080p"
        })
    }

    #[test]
    fn load_is_sanitized_and_summarised() {
        let (clean, now) = sanitize_load(&sample_load()).unwrap();
        assert_eq!(clean["item"]["title"], "Тест");
        assert_eq!(clean["stream"]["sources"][0]["url"], "https://cdn.example/master.m3u8");
        assert_eq!(clean["stream"]["sources"][1]["url"], "/api/proxy?u=abc&sid=s1&p=proxy");
        assert_eq!(clean["episodes"][1]["stream"]["sources"][0]["url"], "/api/play/src1");
        assert_eq!(now["title"], "Тест");
        assert_eq!(now["primary_url"], "https://cdn.example/master.m3u8");
        assert_eq!(now["episodes_count"], 2);
        // unknown keys are dropped
        let mut extra = sample_load();
        extra["evil"] = json!("x");
        let (clean, _) = sanitize_load(&extra).unwrap();
        assert!(clean.get("evil").is_none());
    }

    #[test]
    fn load_rejects_unsafe_urls_and_bad_shapes() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://example.com/x",
            "/files/secret.txt",
            "/api/../files/secret.txt",
            "http://user:pass@example.com/x.m3u8",
            "https://example.com/a b.m3u8",
            "http://example.com/\nX-Injected: 1",
        ] {
            let mut load = sample_load();
            load["stream"]["sources"] = json!([{ "url": url }]);
            assert!(sanitize_load(&load).is_err(), "url must be rejected: {url:?}");
        }
        let mut load = sample_load();
        load["stream"]["sources"] = json!([]);
        assert!(sanitize_load(&load).is_err());
        let mut load = sample_load();
        load.as_object_mut().unwrap().remove("stream");
        assert!(sanitize_load(&load).is_err());
        let mut load = sample_load();
        load["item"]["title"] = json!("x".repeat(500));
        assert!(sanitize_load(&load).is_err());
        // oversize payload
        let mut load = sample_load();
        let many: Vec<Value> = (0..MAX_EPISODES).map(|i| json!({"season": 1, "episode": i, "title": "x".repeat(190)})).collect();
        load["episodes"] = json!(many);
        assert!(sanitize_load(&load).is_err());
    }

    #[test]
    fn register_resume_claim_and_ownership() {
        let hub = CastHub::new();
        let t = now();
        let grant = hub.register_receiver(Some("Blaupunkt"), None, t).unwrap();
        assert!(grant.token.is_some());
        assert!(!grant.claimed);
        let token = grant.token.clone().unwrap();
        assert_eq!(token.len(), 43);
        assert_eq!(grant.code.len(), 6);
        // resume with the same token keeps id/code and hides the token
        let again = hub.register_receiver(None, Some(&token), t).unwrap();
        assert!(again.resumed);
        assert_eq!(again.id, grant.id);
        assert_eq!(again.code, grant.code);
        assert!(again.token.is_none());
        // authenticate receiver
        assert_eq!(hub.authenticate_receiver(&token, t).as_deref(), Some(grant.id.as_str()));
        assert!(hub.authenticate_receiver("nope", t).is_none());
        // a controller cannot load before claiming
        assert!(hub.send_load("dev1", &grant.id, &sample_load()).is_err());
        // wrong code -> invalid
        assert_eq!(hub.claim("dev1", "Pixel", None, "000000", t).unwrap_err(), ClaimError::Invalid);
        // right code claims
        let info = hub.claim("dev1", "Pixel", None, &grant.code, t).unwrap();
        assert_eq!(info["mine"], true);
        assert_eq!(info["claimed"], true);
        assert_eq!(info["owner_name"], "Pixel");
        // another controller sees it but cannot control it
        let other = hub.list_receivers(Some("dev2"));
        assert_eq!(other[0]["mine"], false);
        assert!(hub.send_load("dev2", &grant.id, &sample_load()).is_err());
        assert!(hub.send_command("dev2", &grant.id, &json!({"command":"pause"})).is_err());
        // the owner can load and command, and the TV receives them once connected
        let (conn_id, mut rx, hello) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["receiver"]["claimed"], true);
        let sent = hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        assert_eq!(sent["delivered"], true);
        let frame = rx.try_recv().unwrap();
        assert_eq!(frame["type"], "load");
        assert_eq!(frame["load"]["item"]["title"], "Тест");
        // a later TV connection gets the last load replayed
        drop(rx);
        hub.tv_disconnect(&grant.id, conn_id);
        let (_c2, mut rx2, hello2) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello2["load"]["item"]["title"], "Тест");
        // release rotates the code and blocks the old owner
        let released = hub.release("dev1", &grant.id).unwrap();
        assert_eq!(released["claimed"], false);
        assert_ne!(released["code"], grant.code);
        let rel_frame = rx2.try_recv().unwrap();
        assert_eq!(rel_frame["type"], "release");
        assert_eq!(rel_frame["code"], released["code"]);
        assert!(hub.send_load("dev1", &grant.id, &sample_load()).is_err());
    }

    #[test]
    fn claim_attempts_are_rate_limited_per_device() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        for _ in 0..CLAIM_ATTEMPTS_PER_MIN {
            assert_eq!(hub.claim("dev1", "Pixel", Some(&grant.id), "000000", now()).unwrap_err(), ClaimError::Invalid);
        }
        assert_eq!(
            hub.claim("dev1", "Pixel", Some(&grant.id), &grant.code, now()).unwrap_err(),
            ClaimError::RateLimited
        );
        // another device is not affected
        assert!(hub.claim("dev2", "Tablet", Some(&grant.id), &grant.code, now()).is_ok());
    }

    #[test]
    fn claim_unclaimed_accepts_only_a_waiting_tv_code() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        assert!(hub.has_unclaimed_code(&grant.code));
        assert!(!hub.has_unclaimed_code("12ab"));
        // A random paired phone cannot read the code of a TV it does not own;
        // the host and an owner can.
        assert!(hub.list_receivers(Some("stranger"))[0]["code"].is_null());
        assert_eq!(hub.list_receivers(Some("host"))[0]["code"], grant.code);
        assert_eq!(hub.receiver_info(&grant.id, Some("stranger")).unwrap()["code"], Value::Null);
        let claimed = hub.claim_unclaimed("dev1", "Новый телефон", &grant.code, now()).unwrap();
        assert_eq!(claimed["claimed"], true);
        assert_eq!(claimed["mine"], true);
        assert_eq!(claimed["owner_name"], "Новый телефон");
        // Once owned, the same TV code can no longer be used to pair another phone.
        assert!(!hub.has_unclaimed_code(&grant.code));
        assert_eq!(
            hub.claim_unclaimed("dev2", "Чужой", &grant.code, now()).unwrap_err(),
            ClaimError::Invalid
        );
        let mine = hub.list_receivers(Some("dev1"));
        assert_eq!(mine[0]["mine"], true);
        assert_eq!(mine[0]["claimed"], true);
        // After release a new code appears and can be used to pair again.
        let released = hub.release("dev1", &grant.id).unwrap();
        assert_eq!(released["claimed"], false);
        let rotated = released["code"].as_str().unwrap();
        assert_ne!(rotated, grant.code);
        assert!(!hub.has_unclaimed_code(&grant.code));
        assert!(hub.has_unclaimed_code(rotated));
        assert_eq!(
            hub.claim_unclaimed("dev2", "Второй", &grant.code, now()).unwrap_err(),
            ClaimError::Invalid
        );
        assert!(hub.claim_unclaimed("dev2", "Второй", rotated, now()).is_ok());
    }

    #[test]
    fn stop_and_release_clear_the_saved_load_for_reconnects() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.claim("dev1", "Pixel", Some(&grant.id), &grant.code, now()).unwrap();
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        let (c1, mut rx, _hello) = hub.tv_connect(&grant.id).unwrap();
        hub.send_command("dev1", &grant.id, &json!({ "command": "stop" })).unwrap();
        assert_eq!(rx.try_recv().unwrap()["command"], "stop");
        drop(rx);
        hub.tv_disconnect(&grant.id, c1);
        let (_c2, _rx2, hello) = hub.tv_connect(&grant.id).unwrap();
        assert!(hello["load"].is_null());
        assert_eq!(hello["state"]["status"], "idle");
        // load again, then release: an unclaimed TV never gets a load replayed
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        hub.release("dev1", &grant.id).unwrap();
        let (_c3, _rx3, hello3) = hub.tv_connect(&grant.id).unwrap();
        assert!(hello3["load"].is_null());
        assert_eq!(hello3["receiver"]["claimed"], false);
        assert_eq!(hello3["state"]["status"], "idle");
    }

    #[test]
    fn commands_are_validated() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.claim("dev1", "Pixel", None, &grant.code, now()).unwrap();
        for bad in [
            json!({ "command": "rm -rf" }),
            json!({ "command": "seek", "position": -5 }),
            json!({ "command": "seek", "position": "abc" }),
            json!({ "command": "seek_by", "delta": 99999 }),
            json!({ "command": "volume", "volume": 2 }),
            json!({ "command": "mute", "muted": "yes" }),
            json!({ "command": "audio", "index": 99 }),
        ] {
            assert!(hub.send_command("dev1", &grant.id, &bad).is_err(), "{bad}");
        }
        let ok = hub.send_command("dev1", &grant.id, &json!({"command": "seek_by", "delta": -10.0})).unwrap();
        assert_eq!(ok["ok"], true);
        assert_eq!(ok["delivered"], false, "offline TV: accepted but not delivered yet");
        assert_eq!(ok["queued"], true);
        assert_eq!(ok["pending_commands"], 1);
        let (_, mut rx, _) = hub.tv_connect(&grant.id).unwrap();
        // The command accepted while the TV was offline is replayed on connect.
        let replayed = rx.try_recv().unwrap();
        assert_eq!(replayed["command"], "seek_by");
        assert_eq!(replayed["delta"], -10.0);
        let live = hub.send_command("dev1", &grant.id, &json!({"command": "seek", "position": 42.5})).unwrap();
        assert_eq!(live["delivered"], true);
        assert_eq!(live["queued"], false);
        assert_eq!(live["pending_commands"], 0);
        let frame = rx.try_recv().unwrap();
        assert_eq!(frame["command"], "seek");
        assert_eq!(frame["position"], 42.5);
    }

    #[test]
    fn state_is_sanitized_and_requests_are_tracked() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.claim("dev1", "Pixel", None, &grant.code, now()).unwrap();
        let bad = json!({ "status": "hacked", "position": 1, "duration": 2 });
        assert!(hub.update_state(&grant.id, &bad).is_err());
        let bad2 = json!({ "status": "playing", "position": -1.0, "duration": 2 });
        assert!(hub.update_state(&grant.id, &bad2).is_err());
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        let state = hub
            .update_state(
                &grant.id,
                &json!({
                    "status": "playing", "position": 30.0, "duration": 100.0, "playing": true,
                    "volume": 0.5, "muted": false, "engine": "hls.js",
                    "audio_tracks": [{"label": "Русский", "lang": "rus"}, {"label": "Original", "lang": "eng"}],
                    "audio_index": 0
                }),
            )
            .unwrap();
        assert_eq!(state["status"], "playing");
        assert_eq!(state["audio_tracks"].as_array().unwrap().len(), 2);
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["position"], 30.0);
        // State reports for an ended session (no load) cannot resurrect playback.
        hub.send_command("dev1", &grant.id, &json!({"command": "stop"})).unwrap();
        let stale = hub.update_state(&grant.id, &json!({"status": "paused", "position": 12.0, "duration": 0.0, "playing": false})).unwrap();
        assert_eq!(stale["status"], "idle");
        assert_eq!(stale["position"], 0.0);
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert!(info["now"].is_null());
        assert_eq!(info["state"]["status"], "idle");
        // An in-flight report for the previous load epoch is ignored as well.
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        let fresh = hub.update_state_for_load(&grant.id, &json!({"status": "playing", "position": 4.0, "duration": 100.0}), Some(99)).unwrap();
        assert_eq!(fresh["status"], "loading");
        let accepted = hub.update_state(&grant.id, &json!({"status": "playing", "position": 4.0, "duration": 100.0})).unwrap();
        assert_eq!(accepted["status"], "playing");
        hub.send_command("dev1", &grant.id, &json!({"command": "stop"})).unwrap();
        hub.set_request(&grant.id, json!({"request": "next"})).unwrap();
        assert!(hub.set_request(&grant.id, json!({"request": "evil"})).is_err());
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["pending_request"], "next");
        assert!(info["pending_request_data"].is_null());
        // An episode request from the TV keeps the chosen season/episode/index
        // in pending_request_data while pending_request stays the kind string.
        hub.set_request(&grant.id, json!({"request": "episode", "season": 2, "episode": 5, "index": 12, "title": "ignored"})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["pending_request"], "episode");
        assert_eq!(info["pending_request_data"], json!({"season": 2, "episode": 5, "index": 12}));
        assert!(hub.set_request(&grant.id, json!({"request": "episode", "season": "bad", "episode": 5})).is_err());
        hub.clear_request("dev1", &grant.id).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert!(info["pending_request"].is_null());
        assert!(info["pending_request_data"].is_null());
        // stop/load/release also drop the preserved episode selection.
        hub.set_request(&grant.id, json!({"request": "episode", "season": 1, "episode": 1})).unwrap();
        hub.send_command("dev1", &grant.id, &json!({"command": "pause"})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["pending_request_data"], json!({"season": 1, "episode": 1}), "unrelated commands keep the pending request");
        hub.send_command("dev1", &grant.id, &json!({"command": "stop"})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert!(info["pending_request"].is_null());
        assert!(info["pending_request_data"].is_null());
    }

    #[test]
    fn tv_disconnect_only_clears_matching_connection() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        let (c1, _rx1, _) = hub.tv_connect(&grant.id).unwrap();
        let (c2, _rx2, _) = hub.tv_connect(&grant.id).unwrap();
        hub.tv_disconnect(&grant.id, c1);
        assert_eq!(hub.receiver_info(&grant.id, None).unwrap()["online"], true);
        hub.tv_disconnect(&grant.id, c2);
        assert_eq!(hub.receiver_info(&grant.id, None).unwrap()["online"], false);
    }

    #[test]
    fn auto_claim_claims_unclaimed_and_rejects_claimed_or_unknown() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(Some("Кухня"), None, now()).unwrap();
        let auto_path = format!("/api/cast/receivers/{}/auto-claim", grant.id);

        // An unclaimed TV is visible to every paired controller, but its code is not.
        let listed = hub.list_receivers(Some("dev2"));
        assert_eq!(listed[0]["claimed"], false);
        assert_eq!(listed[0]["mine"], false);
        assert!(listed[0]["code"].is_null());

        // Unknown receiver -> 404, no code/body needed.
        let (status, body) = handle_api(&hub, "dev1", "Pixel", "POST", "/api/cast/receivers/missing/auto-claim", b"").unwrap();
        assert_eq!(status, 404);
        assert_eq!(body["error"], "unknown receiver");

        // Unclaimed -> claimed by the calling controller, same shape as code claim.
        let (status, body) = handle_api(&hub, "dev1", "Pixel", "POST", &auto_path, b"").unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        let rec = &body["receiver"];
        assert_eq!(rec["id"], grant.id);
        assert_eq!(rec["name"], "Кухня");
        assert_eq!(rec["claimed"], true);
        assert_eq!(rec["mine"], true);
        assert_eq!(rec["owner_name"], "Pixel");
        assert_eq!(rec["code"], grant.code);

        // Another controller sees it claimed and never receives the code.
        let other = hub.list_receivers(Some("dev2"));
        assert_eq!(other[0]["claimed"], true);
        assert_eq!(other[0]["mine"], false);
        assert_eq!(other[0]["owner_name"], "Pixel");
        assert!(other[0]["code"].is_null());
        let (status, body) = handle_api(&hub, "dev2", "Чужой", "POST", &auto_path, b"ignored body").unwrap();
        assert_eq!(status, 403);
        assert_eq!(body["error"], "receiver is already linked to another controller");
        assert_eq!(hub.receiver_info(&grant.id, Some("dev2")).unwrap()["owner_name"], "Pixel");

        // Ownership survives TV WebSocket disconnect/reconnect.
        let (c1, _rx1, hello) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello["receiver"]["claimed"], true);
        assert_eq!(hello["receiver"]["owner_name"], "Pixel");
        hub.tv_disconnect(&grant.id, c1);
        let (c2, mut rx2, hello2) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello2["receiver"]["claimed"], true);
        assert_eq!(hello2["receiver"]["owner_name"], "Pixel");

        // Repeating auto-claim as the same owner is idempotent (no claim frame spam).
        let (status, body) = handle_api(&hub, "dev1", "Pixel", "POST", &auto_path, b"").unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["receiver"]["mine"], true);
        assert!(rx2.try_recv().is_err(), "idempotent auto-claim must not re-broadcast claim");

        // Release clears ownership and rotates the code; then auto-claim works for another phone.
        let released = hub.release("dev1", &grant.id).unwrap();
        assert_eq!(released["claimed"], false);
        let (status, body) = handle_api(&hub, "dev2", "Чужой", "POST", &auto_path, b"").unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["receiver"]["claimed"], true);
        assert_eq!(body["receiver"]["mine"], true);
        assert_eq!(body["receiver"]["owner_name"], "Чужой");
        hub.tv_disconnect(&grant.id, c2);

        // The old code-claim fallback keeps working after one more release.
        let released = hub.release("dev2", &grant.id).unwrap();
        let code = released["code"].as_str().unwrap().to_owned();
        let claim_path = format!("/api/cast/receivers/{}/claim", grant.id);
        let (status, body) = handle_api(&hub, "dev1", "Pixel", "POST", &claim_path, json!({ "code": code }).to_string().as_bytes()).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["receiver"]["mine"], true);
        assert_eq!(body["receiver"]["owner_name"], "Pixel");
    }

    #[test]
    fn auto_claim_works_for_host_and_notifies_online_tv() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        let (_, mut rx, _) = hub.tv_connect(&grant.id).unwrap();
        let (status, body) = handle_api(
            &hub,
            "host",
            "Этот ПК",
            "POST",
            &format!("/api/cast/receivers/{}/auto-claim", grant.id),
            b"",
        )
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["receiver"]["claimed"], true);
        assert_eq!(body["receiver"]["mine"], true);
        assert_eq!(body["receiver"]["owner_name"], "Этот ПК");
        let frame = rx.try_recv().unwrap();
        assert_eq!(frame["type"], "claim");
        assert_eq!(frame["by"], "Этот ПК");
        assert_eq!(frame["changed_owner"], true);
        // A paired phone can no longer take a TV the host has claimed.
        let (status, _) = handle_api(
            &hub,
            "dev2",
            "Чужой",
            "POST",
            &format!("/api/cast/receivers/{}/auto-claim", grant.id),
            b"",
        )
        .unwrap();
        assert_eq!(status, 403);
        // The host still controls its receiver.
        let info = hub.receiver_info(&grant.id, Some("host")).unwrap();
        assert_eq!(info["mine"], true);
        assert_eq!(info["owner_name"], "Этот ПК");
    }

    #[test]
    fn all_commands_are_forwarded_to_the_tv_with_expected_fields() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        let (_conn, mut rx, _hello) = hub.tv_connect(&grant.id).unwrap();
        let cases: Vec<(Value, Value)> = vec![
            (json!({ "command": "play" }), json!({ "type": "command", "command": "play" })),
            (json!({ "command": "pause" }), json!({ "type": "command", "command": "pause" })),
            (json!({ "command": "toggle" }), json!({ "type": "command", "command": "toggle" })),
            (json!({ "command": "seek", "position": 42.5 }), json!({ "type": "command", "command": "seek", "position": 42.5 })),
            (json!({ "command": "seek_by", "delta": -10.0 }), json!({ "type": "command", "command": "seek_by", "delta": -10.0 })),
            (json!({ "command": "next" }), json!({ "type": "command", "command": "next" })),
            (json!({ "command": "prev" }), json!({ "type": "command", "command": "prev" })),
            (json!({ "command": "next_episode" }), json!({ "type": "command", "command": "next_episode" })),
            (
                json!({ "command": "next_episode", "season": 2, "episode": 5 }),
                json!({ "type": "command", "command": "next_episode", "season": 2, "episode": 5 }),
            ),
            (
                json!({ "command": "next_episode", "index": 7 }),
                json!({ "type": "command", "command": "next_episode", "index": 7 }),
            ),
            (
                json!({ "command": "episode", "season": 1, "episode": 3, "index": 12, "delta": -1 }),
                json!({ "type": "command", "command": "episode", "season": 1, "episode": 3, "index": 12, "delta": -1 }),
            ),
            (json!({ "command": "audio", "index": 2 }), json!({ "type": "command", "command": "audio", "index": 2 })),
            (json!({ "command": "volume", "volume": 0.35 }), json!({ "type": "command", "command": "volume", "volume": 0.35 })),
            (json!({ "command": "mute", "muted": true }), json!({ "type": "command", "command": "mute", "muted": true })),
            // `action` is the legacy alias accepted by build_command_frame.
            (json!({ "action": "play" }), json!({ "type": "command", "command": "play" })),
            (json!({ "command": "stop" }), json!({ "type": "command", "command": "stop" })),
        ];
        for (input, expected) in cases {
            let response = hub.send_command("dev1", &grant.id, &input).unwrap();
            assert_eq!(response["ok"], true, "{input}");
            assert_eq!(response["delivered"], true, "{input}");
            assert_eq!(response["queued"], false, "{input}");
            assert_eq!(response["pending_commands"], 0, "{input}");
            assert_eq!(response["command"], expected, "{input}");
            let frame = rx.try_recv().unwrap();
            assert_eq!(frame, expected, "{input}");
        }
        assert!(rx.try_recv().is_err(), "no extra frames");
        // stop cleared the stored load and pending request.
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert!(info["state"]["status"] == "idle");
    }

    #[test]
    fn load_then_play_reaches_the_tv_in_order() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        let (_conn, mut rx, _hello) = hub.tv_connect(&grant.id).unwrap();
        let loaded = hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        assert_eq!(loaded["ok"], true);
        assert_eq!(loaded["delivered"], true);
        // A phone sends `play` immediately after `load` (e.g. autoplay was blocked
        // on the TV): both frames must arrive on the same socket in this order.
        let played = hub.send_command("dev1", &grant.id, &json!({ "command": "play" })).unwrap();
        assert_eq!(played["delivered"], true);
        assert_eq!(played["queued"], false);
        let first = rx.try_recv().unwrap();
        assert_eq!(first["type"], "load");
        assert_eq!(first["load"]["item"]["title"], "Тест");
        let second = rx.try_recv().unwrap();
        assert_eq!(second["type"], "command");
        assert_eq!(second["command"], "play");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn offline_commands_are_queued_replayed_in_order_and_bounded() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        // TV is offline: load is stored for `hello`, following commands are queued.
        assert_eq!(hub.send_load("dev1", &grant.id, &sample_load()).unwrap()["delivered"], false);
        let play = hub.send_command("dev1", &grant.id, &json!({ "command": "play" })).unwrap();
        assert_eq!(play["delivered"], false);
        assert_eq!(play["queued"], true);
        assert_eq!(play["pending_commands"], 1);
        let volume = hub.send_command("dev1", &grant.id, &json!({ "command": "volume", "volume": 0.5 })).unwrap();
        assert_eq!(volume["pending_commands"], 2);
        let list = hub.list_receivers(Some("dev1"));
        assert_eq!(list[0]["online"], false);

        let (conn, mut rx, hello) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello["load"]["item"]["title"], "Тест");
        let first = rx.try_recv().unwrap();
        assert_eq!(first["command"], "play");
        let second = rx.try_recv().unwrap();
        assert_eq!(second["command"], "volume");
        assert_eq!(second["volume"], 0.5);
        assert!(rx.try_recv().is_err(), "queue is drained after reconnect");

        // Live commands bypass the queue again.
        let live = hub.send_command("dev1", &grant.id, &json!({ "command": "next" })).unwrap();
        assert_eq!(live["delivered"], true);
        assert_eq!(live["queued"], false);
        assert_eq!(live["pending_commands"], 0);
        assert_eq!(rx.try_recv().unwrap()["command"], "next");

        // Offline again: a new load supersedes commands queued for the old film.
        hub.tv_disconnect(&grant.id, conn);
        hub.send_command("dev1", &grant.id, &json!({ "command": "seek", "position": 10.0 })).unwrap();
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        let play = hub.send_command("dev1", &grant.id, &json!({ "command": "play" })).unwrap();
        assert_eq!(play["pending_commands"], 1);
        let (conn2, mut rx2, _hello) = hub.tv_connect(&grant.id).unwrap();
        let frame = rx2.try_recv().unwrap();
        assert_eq!(frame["command"], "play", "only commands after the new load remain");
        assert!(rx2.try_recv().is_err());

        // Offline stop clears older queued commands and the load; reconnect gets idle hello + stop.
        hub.tv_disconnect(&grant.id, conn2);
        hub.send_command("dev1", &grant.id, &json!({ "command": "pause" })).unwrap();
        let stopped = hub.send_command("dev1", &grant.id, &json!({ "command": "stop" })).unwrap();
        assert_eq!(stopped["delivered"], false);
        assert_eq!(stopped["queued"], true);
        assert_eq!(stopped["pending_commands"], 1);
        let (conn3, mut rx3, hello3) = hub.tv_connect(&grant.id).unwrap();
        assert!(hello3["load"].is_null());
        assert_eq!(hello3["state"]["status"], "idle");
        let only = rx3.try_recv().unwrap();
        assert_eq!(only["command"], "stop");
        assert!(rx3.try_recv().is_err());
        hub.tv_disconnect(&grant.id, conn3);

        // The queue is bounded: the oldest commands are dropped, newest kept.
        for i in 0..(MAX_QUEUED_COMMANDS + 5) {
            let response = hub
                .send_command("dev1", &grant.id, &json!({ "command": "seek_by", "delta": i as f64 }))
                .unwrap();
            assert_eq!(response["queued"], true);
            assert!(response["pending_commands"].as_u64().unwrap() <= MAX_QUEUED_COMMANDS as u64);
        }
        let (_conn4, mut rx4, _hello4) = hub.tv_connect(&grant.id).unwrap();
        let mut seen = Vec::new();
        while let Ok(frame) = rx4.try_recv() {
            seen.push(frame["delta"].as_f64().unwrap());
        }
        assert_eq!(seen.len(), MAX_QUEUED_COMMANDS);
        assert_eq!(seen.first().copied(), Some(5.0));
        assert_eq!(seen.last().copied(), Some((MAX_QUEUED_COMMANDS + 4) as f64));
    }

    #[test]
    fn release_discards_queued_commands_and_api_reports_errors_distinctly() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        let command_path = format!("/api/cast/receivers/{}/command", grant.id);
        let load_path = format!("/api/cast/receivers/{}/load", grant.id);
        let clear_path = format!("/api/cast/receivers/{}/request/clear", grant.id);
        let play = json!({ "command": "play" }).to_string();

        // Unclaimed receiver: another controller cannot command it.
        let (status, _) = handle_api(&hub, "dev1", "Pixel", "POST", &command_path, play.as_bytes()).unwrap();
        assert_eq!(status, 403);
        let (status, _) = handle_api(&hub, "dev1", "Pixel", "POST", &load_path, sample_load().to_string().as_bytes()).unwrap();
        assert_eq!(status, 403);

        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        // Validation errors are 400.
        let (status, body) = handle_api(&hub, "dev1", "Pixel", "POST", &command_path, br#"{"command":"bogus"}"#).unwrap();
        assert_eq!(status, 400);
        assert!(body["error"].as_str().unwrap().contains("unsupported command"));
        // Foreign controller -> 403 for command, load and request clear.
        let (status, _) = handle_api(&hub, "dev2", "Чужой", "POST", &command_path, play.as_bytes()).unwrap();
        assert_eq!(status, 403);
        let (status, _) = handle_api(&hub, "dev2", "Чужой", "POST", &load_path, sample_load().to_string().as_bytes()).unwrap();
        assert_eq!(status, 403);
        let (status, _) = handle_api(&hub, "dev2", "Чужой", "POST", &clear_path, b"").unwrap();
        assert_eq!(status, 403);
        // Unknown receiver -> 404 (not 403) for command, load and request clear.
        let valid_load = sample_load().to_string();
        for (method_path, body) in [
            ("/api/cast/receivers/missing/command", play.as_str()),
            ("/api/cast/receivers/missing/load", valid_load.as_str()),
            ("/api/cast/receivers/missing/request/clear", ""),
        ] {
            let (status, error) = handle_api(&hub, "dev1", "Pixel", "POST", method_path, body.as_bytes()).unwrap();
            assert_eq!(status, 404, "{method_path}");
            assert_eq!(error["error"], "unknown receiver", "{method_path}");
        }

        // Offline command is queued, then release drops it so a new owner never sees it.
        let queued = hub.send_command("dev1", &grant.id, &json!({ "command": "play" })).unwrap();
        assert_eq!(queued["queued"], true);
        hub.release("dev1", &grant.id).unwrap();
        hub.auto_claim("dev2", "Чужой", &grant.id, now()).unwrap();
        let (_conn, mut rx, hello) = hub.tv_connect(&grant.id).unwrap();
        assert_eq!(hello["receiver"]["claimed"], true);
        assert_eq!(hello["receiver"]["owner_name"], "Чужой");
        assert!(hello["load"].is_null());
        assert!(rx.try_recv().is_err(), "previous owner's queued commands must not leak to the new owner");
    }

    #[test]
    fn throttled_state_keeps_latest_values_and_broadcast_is_coalesced() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        // Subscribe to quick-remote broadcasts before the first state report.
        let (_quick_key, mut quick_rx) = hub.quick_subscribe_for_tests(&grant.id);
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        while quick_rx.try_recv().is_ok() {}

        // First report for the new load is always accepted (even if a previous
        // state was recent). Start paused, then simulate: pause at 100s, then
        // seek and volume changes within the <100ms throttle window.
        let first = json!({"status": "paused", "position": 100.0, "duration": 1000.0, "playing": false, "volume": 0.8, "muted": false});
        hub.update_state_for_load(&grant.id, &first, None).unwrap();
        assert!(quick_rx.try_recv().is_ok(), "first report for load should broadcast");
        let second = json!({"status": "paused", "position": 100.0, "duration": 1000.0, "playing": false, "volume": 0.8, "muted": false});
        hub.update_state_for_load(&grant.id, &second, None).unwrap();
        assert!(quick_rx.try_recv().is_err(), "same-status report inside window is not broadcast");
        // Seek while paused within the same window: the hub must still store it.
        let seeked = json!({"status": "paused", "position": 300.5, "duration": 1000.0, "playing": false, "volume": 0.8, "muted": false});
        hub.update_state_for_load(&grant.id, &seeked, None).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["position"], 300.5, "seek while paused must not be lost");
        assert_eq!(info["state"]["status"], "paused");
        // Volume/mute changes with an unchanged status are stored as well.
        let quieter = json!({"status": "paused", "position": 300.5, "duration": 1000.0, "playing": false, "volume": 0.25, "muted": true});
        hub.update_state_for_load(&grant.id, &quieter, None).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["volume"], 0.25);
        assert_eq!(info["state"]["muted"], true);
        // The throttled updates produced no extra quick broadcasts beyond the first.
        assert!(quick_rx.try_recv().is_err(), "throttled updates must not spam quick subscribers");
    }

    #[test]
    fn legacy_epoch_zero_is_accepted_but_foreign_epoch_is_still_ignored() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        let loaded = hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        assert_eq!(loaded["delivered"], false);
        // Legacy page that has not applied the load yet reports load_seq=0.
        let legacy = json!({"status": "playing", "position": 7.0, "duration": 100.0, "playing": true, "load_seq": 0});
        let accepted = hub.update_state_for_load(&grant.id, &legacy, Some(0)).unwrap();
        assert_eq!(accepted["status"], "playing");
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["status"], "playing", "legacy load_seq=0 must not block state forever");
        assert_eq!(info["state"]["position"], 7.0);
        // A genuinely foreign (newer/older non-zero) epoch is still ignored.
        let foreign = json!({"status": "paused", "position": 50.0, "duration": 100.0, "playing": false});
        let ignored = hub.update_state_for_load(&grant.id, &foreign, Some(99)).unwrap();
        assert_eq!(ignored["status"], "playing");
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["position"], 7.0);
        // The current epoch is accepted.
        let current = json!({"status": "paused", "position": 42.0, "duration": 100.0, "playing": false});
        hub.update_state_for_load(&grant.id, &current, Some(1)).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["state"]["status"], "paused");
        assert_eq!(info["state"]["position"], 42.0);
    }

    #[test]
    fn stale_epoch_request_and_episode_note_are_ignored() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.auto_claim("dev1", "Pixel", &grant.id, now()).unwrap();
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        // First load is epoch 1; a stale request from an older epoch is ignored.
        hub.set_request(&grant.id, json!({"request": "next", "load_seq": 99})).unwrap();
        assert!(hub.receiver_info(&grant.id, Some("dev1")).unwrap()["pending_request"].is_null());
        // Matching epoch is stored, including the episode details.
        hub.set_request(&grant.id, json!({"request": "episode", "season": 2, "episode": 5, "index": 12, "load_seq": 1})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["pending_request"], "episode");
        assert_eq!(info["pending_request_data"], json!({"season": 2, "episode": 5, "index": 12}));
        // An explicit legacy 0 is treated as "no epoch" and accepted.
        hub.note_episode(&grant.id, &json!({"season": 1, "episode": 2, "title": "legacy", "load_seq": 0})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["now"]["episode"], 2, "legacy load_seq=0 is accepted");
        // A report for a different epoch must not overwrite the current "now".
        hub.note_episode(&grant.id, &json!({"season": 9, "episode": 9, "title": "stale", "load_seq": 99})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["now"]["episode"], 2, "stale epoch must not overwrite now");
        // Matching epoch is applied.
        hub.note_episode(&grant.id, &json!({"season": 2, "episode": 3, "title": "new", "load_seq": 1})).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["now"]["episode"], 3);
        assert_eq!(info["now"]["season"], 2);
        // New load increments epoch and clears the pending request.
        hub.send_load("dev1", &grant.id, &sample_load()).unwrap();
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert!(info["pending_request"].is_null());
        // A request carrying the old epoch is now ignored.
        hub.set_request(&grant.id, json!({"request": "prev", "load_seq": 1})).unwrap();
        assert!(hub.receiver_info(&grant.id, Some("dev1")).unwrap()["pending_request"].is_null());
    }

    #[test]
    fn claim_by_code_cannot_take_an_owned_tv_and_same_owner_is_idempotent() {
        let hub = CastHub::new();
        let grant = hub.register_receiver(None, None, now()).unwrap();
        hub.claim("dev1", "Pixel", Some(&grant.id), &grant.code, now()).unwrap();
        // Another controller knowing the same code is rejected.
        let err = hub.claim("dev2", "Чужой", Some(&grant.id), &grant.code, now()).unwrap_err();
        assert_eq!(err, ClaimError::AlreadyClaimed);
        // Owner stays intact.
        let info = hub.receiver_info(&grant.id, Some("dev1")).unwrap();
        assert_eq!(info["owner_name"], "Pixel");
        assert_eq!(info["claimed"], true);
        // Same controller re-claiming is idempotent.
        let again = hub.claim("dev1", "Pixel", Some(&grant.id), &grant.code, now()).unwrap();
        assert_eq!(again["mine"], true);
        assert_eq!(again["owner_name"], "Pixel");
        // Claim without id uses the same ownership guard.
        let err = hub.claim("dev2", "Чужой", None, &grant.code, now()).unwrap_err();
        assert_eq!(err, ClaimError::AlreadyClaimed);
        // The HTTP API maps the rejection to 403.
        let body = json!({"code": grant.code}).to_string();
        let (status, _) = handle_api(&hub, "dev2", "Чужой", "POST", &format!("/api/cast/receivers/{}/claim", grant.id), body.as_bytes()).unwrap();
        assert_eq!(status, 403);
        // After release the code rotates and the TV can be claimed by anyone.
        hub.release("dev1", &grant.id).unwrap();
        let released = hub.receiver_info(&grant.id, None).unwrap();
        let code = released["code"].as_str().unwrap();
        hub.claim("dev2", "Чужой", Some(&grant.id), code, now()).unwrap();
    }

    #[test]
    fn anonymous_register_is_rate_limited_per_peer() {
        let hub = CastHub::new();
        for _ in 0..REGISTER_ATTEMPTS_PER_WINDOW {
            assert!(hub.register_allowed("10.0.0.5"));
        }
        assert!(!hub.register_allowed("10.0.0.5"));
        // Another peer is unaffected.
        assert!(hub.register_allowed("10.0.0.6"));
    }
}
