//! LAN remote control (task-37): opt-in, off by default.
//!
//! The main HTTP server stays on `127.0.0.1`. Only when `SC_REMOTE_ENABLED=1`
//! a *separate* small listener is bound (default port 8790) that serves the
//! remote page and a WebSocket carrying transport commands. That listener has
//! no access to the `Store`, the catalog, files or `/api/*`: it only talks to
//! [`RemoteHub`] (pairing codes, hashed tokens, the command queue and the
//! last player state).
//!
//! Decisions taken with the lead (22.12):
//! - v1 = transport commands only: `play|pause|toggle|seek|seek_by|next|prev|stop`
//!   plus state (`title`, `subtitle`, `playing`, `position`, `duration`);
//! - no QR image on the backend: the loopback pairing endpoint returns
//!   `pair_url` + `code`;
//! - pairings live in memory (SHA-256 of the token only): a restart drops all
//!   devices, the user pairs again;
//! - host integration is a long-poll (`GET /api/remote/commands?after=seq`) and
//!   `POST /api/remote/state` (at most 4 per second);
//! - no new crates: SHA-1/SHA-256/base64 and the RFC 6455 handshake/frames are
//!   implemented here and covered by standard test vectors; randomness comes
//!   from the OS through `getrandom` (already in the lockfile).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::cast::CastHub;
use futures_util::StreamExt;
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, Notify};
use tokio::task::JoinHandle;

pub const DEFAULT_PORT: u16 = 8790;
pub const PAIRING_TTL: Duration = Duration::from_secs(120);
pub const PAIRING_CODE_LEN: usize = 6;
pub const MAX_DEVICES_DEFAULT: usize = 5;
pub const TOKEN_TTL_DEFAULT_SECS: u64 = 24 * 60 * 60;
pub const COMMAND_QUEUE_CAPACITY: usize = 256;
pub const STATE_MIN_INTERVAL: Duration = Duration::from_millis(250);
pub const PLAYER_ACTIVE_WINDOW: Duration = Duration::from_secs(15);
const PAIR_ATTEMPTS_PER_WINDOW: usize = 10;
const PAIR_ATTEMPT_WINDOW: Duration = Duration::from_secs(60);
const MAX_WS_MESSAGE_BYTES: usize = 4 * 1024;
const WS_HEARTBEAT: Duration = Duration::from_secs(25);
const WS_DEAD_AFTER: Duration = Duration::from_secs(60);
const MAX_COMMAND_RATE: usize = 20;
const MAX_TITLE_CHARS: usize = 200;

pub const ACTIONS: [&str; 22] = [
    "play", "pause", "toggle", "seek", "seek_by", "next", "prev", "stop",
    // D-pad navigation of the TV UI (argument-less, like play/pause).
    "nav_up", "nav_down", "nav_left", "nav_right", "nav_ok", "nav_back", "nav_home",
    "nav_menu", "vol_up", "vol_down", "mute", "subtitles", "fullscreen",
    // Text typed on the phone into the active TV field: `text` carries the value.
    "text",
];

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteConfig {
    pub enabled: bool,
    pub port: u16,
    pub bind: Ipv4Addr,
    pub token_ttl_secs: u64,
    pub pairing_ttl_secs: u64,
    pub max_devices: usize,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            bind: Ipv4Addr::UNSPECIFIED,
            token_ttl_secs: TOKEN_TTL_DEFAULT_SECS,
            pairing_ttl_secs: PAIRING_TTL.as_secs(),
            max_devices: MAX_DEVICES_DEFAULT,
        }
    }
}

/// A bind address is accepted only when it is unspecified (all interfaces)
/// or a private / loopback / link-local IPv4 address. Public addresses are
/// refused: the remote is meant for the user's own network only.
pub fn bind_address_allowed(ip: Ipv4Addr) -> bool {
    ip.is_unspecified() || ip.is_private() || ip.is_loopback() || ip.is_link_local()
}

fn truthy(value: Option<String>) -> bool {
    matches!(
        value.as_deref().map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1") | Some("true") | Some("yes") | Some("on")
    )
}

/// Reads the opt-in configuration. `SC_REMOTE_ENABLED` not being a truthy
/// value yields `enabled:false` regardless of the other variables (which are
/// still validated only when enabled, so a stray invalid `SC_REMOTE_PORT` in
/// the environment can never break the default offline start).
pub fn config_from_env() -> RemoteConfig {
    let mut config = RemoteConfig::default();
    if !truthy(std::env::var("SC_REMOTE_ENABLED").ok()) {
        return config;
    }
    config.enabled = true;
    if let Ok(raw) = std::env::var("SC_REMOTE_PORT") {
        if let Ok(port) = raw.trim().parse::<u16>() {
            if port >= 1024 {
                config.port = port;
            }
        }
    }
    if let Ok(raw) = std::env::var("SC_REMOTE_BIND") {
        if let Ok(ip) = raw.trim().parse::<Ipv4Addr>() {
            if bind_address_allowed(ip) {
                config.bind = ip;
            }
        }
    }
    if let Ok(raw) = std::env::var("SC_REMOTE_TOKEN_TTL_SECS") {
        if let Ok(ttl) = raw.trim().parse::<u64>() {
            if (60..=604_800).contains(&ttl) {
                config.token_ttl_secs = ttl;
            }
        }
    }
    if let Ok(raw) = std::env::var("SC_REMOTE_MAX_DEVICES") {
        if let Ok(max) = raw.trim().parse::<usize>() {
            if (1..=20).contains(&max) {
                config.max_devices = max;
            }
        }
    }
    config
}

// ---------------------------------------------------------------------------
// Crypto helpers (no external crates)
// ---------------------------------------------------------------------------

pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in message.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 32];
    for (chunk, word) in out.chunks_mut(4).zip(h) {
        chunk.copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in message.chunks(64) {
        let mut w = [0u32; 80];
        for (i, word) in chunk.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 20];
    for (chunk, word) in out.chunks_mut(4).zip(h) {
        chunk.copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((n >> 18) & 63) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// URL-safe base64 without padding (tokens).
pub fn base64url_nopad(data: &[u8]) -> String {
    base64(data)
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_")
}

/// Compares two byte slices without short-circuiting on the first mismatch.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::fill(&mut buf).map_err(|error| format!("no system randomness: {error}"))?;
    Ok(buf)
}

fn random_code() -> Result<String, String> {
    // 100000..=999999, uniform enough for a 120-second one-time code.
    let bytes = random_bytes(4)?;
    let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 900_000;
    Ok(format!("{:06}", 100_000 + n))
}

// ---------------------------------------------------------------------------
// Hub: pairings, devices, commands, state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PairingInfo {
    pub code: String,
    pub expires_in: u64,
    pub pair_url: String,
    pub lan_url: bool,
    pub remaining_slots: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub last_seen: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PairingGrant {
    pub ok: bool,
    pub device_id: String,
    pub device_name: String,
    pub token: String,
    pub ws_path: String,
    pub expires_in: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairError {
    Invalid,
    RateLimited,
    Full,
    Internal(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct CommandRecord {
    pub seq: u64,
    pub device_id: String,
    pub device_name: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub received_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlayerState {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    #[serde(default)]
    pub updated_at: Option<DateTime<Utc>>,
}

impl PlayerState {
    /// Validates a state posted by the player. Titles are capped and stripped
    /// of control characters; positions must be finite and inside duration.
    pub fn sanitize(mut self, now: DateTime<Utc>) -> Result<Self, String> {
        self.title = clean_text(self.title, "title")?;
        self.subtitle = clean_text(self.subtitle, "subtitle")?;
        if !self.position.is_finite() || self.position < 0.0 {
            return Err("position must be a finite number >= 0".into());
        }
        if !self.duration.is_finite() || self.duration < 0.0 || self.duration > 604_800.0 {
            return Err("duration must be a finite number of seconds between 0 and 604800".into());
        }
        if self.duration > 0.0 && self.position > self.duration + 1.0 {
            return Err("position must not exceed duration".into());
        }
        if self.duration > 0.0 {
            self.position = self.position.min(self.duration);
        }
        self.updated_at = Some(now);
        Ok(self)
    }
}

fn clean_text(value: Option<String>, field: &str) -> Result<Option<String>, String> {
    let Some(raw) = value else { return Ok(None) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(format!("{field} must not contain control characters"));
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        return Err(format!("{field} must be at most {MAX_TITLE_CHARS} characters"));
    }
    Ok(Some(trimmed.to_owned()))
}

struct PairingCode {
    code: String,
    expires_at: Instant,
}

struct Device {
    id: String,
    name: String,
    token_hash: [u8; 32],
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    last_seen: DateTime<Utc>,
}

struct Inner {
    pairing: Option<PairingCode>,
    devices: HashMap<String, Device>,
    attempts: HashMap<IpAddr, Vec<Instant>>,
    commands: VecDeque<CommandRecord>,
    next_seq: u64,
    state: Option<Value>,
    player_last_seen: Option<Instant>,
    last_state_post: Option<Instant>,
}

/// Optional LAN gateway configuration (Android/TV direction). When present the
/// LAN listener also serves the TV page `/tv`, the cast hub routes and an
/// allow-listed reverse proxy to the loopback main server on `upstream_port`.
#[derive(Debug, Clone)]
pub struct GatewayConfig {
    pub upstream_port: u16,
}

pub struct RemoteHub {
    config: RemoteConfig,
    inner: Mutex<Inner>,
    /// Wakes long-polling hosts when a command is queued.
    command_notify: Notify,
    /// Player state frames broadcast to every authorized remote socket.
    state_tx: broadcast::Sender<Value>,
    /// Control frames (revocation) broadcast to every authorized socket.
    control_tx: broadcast::Sender<(String, Value)>,
    pub pair_url: String,
    pub lan_url: bool,
    /// Cast hub: receivers (TV) and controllers (phone) вЂ” always present, so
    /// the loopback API `/api/cast/*` exists even when the LAN remote is off.
    cast_hub: Arc<CastHub>,
    gateway: Option<GatewayConfig>,
}

impl RemoteHub {
    pub fn disabled() -> Arc<Self> {
        Arc::new(Self::new(RemoteConfig::default()))
    }

    pub fn new(config: RemoteConfig) -> Self {
        Self::new_with_gateway(config, None)
    }

    pub fn new_with_gateway(config: RemoteConfig, gateway: Option<GatewayConfig>) -> Self {
        let (state_tx, _) = broadcast::channel(32);
        let (control_tx, _) = broadcast::channel(32);
        let (pair_url, lan_url) = resolve_pair_url(&config);
        Self {
            config,
            inner: Mutex::new(Inner {
                pairing: None,
                devices: HashMap::new(),
                attempts: HashMap::new(),
                commands: VecDeque::new(),
                next_seq: 0,
                state: None,
                player_last_seen: None,
                last_state_post: None,
            }),
            command_notify: Notify::new(),
            state_tx,
            control_tx,
            pair_url,
            lan_url,
            cast_hub: CastHub::new(),
            gateway,
        }
    }

    pub fn cast_hub(&self) -> Arc<CastHub> {
        Arc::clone(&self.cast_hub)
    }

    pub fn gateway(&self) -> Option<&GatewayConfig> {
        self.gateway.as_ref()
    }

    pub fn config(&self) -> &RemoteConfig {
        &self.config
    }

    pub fn enabled(&self) -> bool {
        self.config.enabled
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn prune_expired(&self, inner: &mut Inner, now: DateTime<Utc>) {
        inner.devices.retain(|_, device| device.expires_at > now);
        if inner.pairing.as_ref().is_some_and(|pairing| pairing.expires_at <= Instant::now()) {
            inner.pairing = None;
        }
    }

    /// Host (loopback) asks for a fresh one-time code. Replaces any previous one.
    pub fn begin_pairing(&self) -> Result<PairingInfo, String> {
        if !self.config.enabled {
            return Err("remote is disabled (set SC_REMOTE_ENABLED=1 and restart)".into());
        }
        let code = random_code()?;
        let mut inner = self.lock();
        self.prune_expired(&mut inner, Utc::now());
        let remaining_slots = self.config.max_devices.saturating_sub(inner.devices.len());
        if remaining_slots == 0 {
            return Err("device limit reached: revoke a device first".into());
        }
        let ttl = Duration::from_secs(self.config.pairing_ttl_secs);
        inner.pairing = Some(PairingCode {
            code: code.clone(),
            expires_at: Instant::now() + ttl,
        });
        Ok(PairingInfo {
            code,
            expires_in: ttl.as_secs(),
            pair_url: self.pair_url.clone(),
            lan_url: self.lan_url,
            remaining_slots,
        })
    }

    /// LAN side: exchanges the one-time host pairing code (or the code shown on
    /// an unclaimed TV) for a device token. The token is returned once and only
    /// its SHA-256 is kept in memory.
    pub fn pair(&self, code: &str, name: &str, peer: IpAddr, now: DateTime<Utc>) -> Result<PairingGrant, PairError> {
        if !self.config.enabled {
            return Err(PairError::Invalid);
        }
        let submitted: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        let device_name = {
            let trimmed = name.trim();
            let cleaned: String = trimmed.chars().filter(|c| !c.is_control()).take(40).collect();
            if cleaned.is_empty() {
                "Пульт".to_owned()
            } else {
                cleaned
            }
        };
        let token = match random_bytes(32) {
            Ok(bytes) => base64url_nopad(&bytes),
            Err(error) => return Err(PairError::Internal(error)),
        };
        let token_hash = sha256(token.as_bytes());
        let device_id = format!("d_{}", hex(&token_hash[..6]));
        let mut inner = self.lock();
        self.prune_expired(&mut inner, now);
        // Failed-attempt window per peer IP (successful attempts are not counted).
        let attempts = inner.attempts.entry(peer).or_default();
        attempts.retain(|at| at.elapsed() < PAIR_ATTEMPT_WINDOW);
        if attempts.len() >= PAIR_ATTEMPTS_PER_WINDOW {
            return Err(PairError::RateLimited);
        }
        let matches = inner.pairing.as_ref().is_some_and(|pairing| {
            pairing.expires_at > Instant::now()
                && submitted.len() == PAIRING_CODE_LEN
                && constant_time_eq(pairing.code.as_bytes(), submitted.as_bytes())
        });
        // A phone that has never been paired can also be paired with the 6-digit
        // code shown on a TV that is still waiting for a controller (the legacy
        // `/remote` page posts that code here). The same per-IP attempt budget
        // applies, only an unclaimed TV is accepted, and the new device becomes
        // that TV's owner right away.
        let tv_code = !matches && self.cast_hub().has_unclaimed_code(&submitted);
        if !matches && !tv_code {
            inner.attempts.entry(peer).or_default().push(Instant::now());
            return Err(PairError::Invalid);
        }
        if matches {
            // One-time: consume before creating the device.
            inner.pairing = None;
        }
        inner.attempts.remove(&peer);
        if inner.devices.len() >= self.config.max_devices {
            return Err(PairError::Full);
        }
        let expires_at = now + chrono::Duration::seconds(self.config.token_ttl_secs as i64);
        inner.devices.insert(
            device_id.clone(),
            Device {
                id: device_id.clone(),
                name: device_name.clone(),
                token_hash,
                created_at: now,
                expires_at,
                last_seen: now,
            },
        );
        if tv_code {
            let _ = self.cast_hub().claim_unclaimed(&device_id, &device_name, &submitted, now);
        }
        Ok(PairingGrant {
            ok: true,
            device_id,
            device_name,
            token,
            ws_path: "/remote/ws".into(),
            expires_in: self.config.token_ttl_secs,
        })
    }

    /// Resolves a bearer token to a live device id, marking last_seen.
    pub fn authenticate(&self, token: &str, now: DateTime<Utc>) -> Option<DeviceInfo> {
        if !self.config.enabled || token.len() < 20 || token.len() > 128 {
            return None;
        }
        let digest = sha256(token.as_bytes());
        let mut inner = self.lock();
        self.prune_expired(&mut inner, now);
        let mut found: Option<String> = None;
        for (id, device) in inner.devices.iter() {
            if constant_time_eq(&device.token_hash, &digest) {
                found = Some(id.clone());
                break;
            }
        }
        let id = found?;
        if let Some(device) = inner.devices.get_mut(&id) {
            device.last_seen = now;
            return Some(DeviceInfo {
                id: device.id.clone(),
                name: device.name.clone(),
                created_at: device.created_at.to_rfc3339(),
                last_seen: device.last_seen.to_rfc3339(),
                expires_at: device.expires_at.to_rfc3339(),
            });
        }
        None
    }

    pub fn touch_device(&self, device_id: &str, now: DateTime<Utc>) -> bool {
        let mut inner = self.lock();
        self.prune_expired(&mut inner, now);
        match inner.devices.get_mut(device_id) {
            Some(device) => {
                device.last_seen = now;
                true
            }
            None => false,
        }
    }

    pub fn revoke_device(&self, device_id: &str) -> bool {
        let mut inner = self.lock();
        let removed = inner.devices.remove(device_id).is_some();
        drop(inner);
        if removed {
            let _ = self.control_tx.send((
                device_id.to_owned(),
                json!({"type": "revoked", "reason": "device was revoked by the host"}),
            ));
        }
        removed
    }

    pub fn revoke_all(&self) -> usize {
        let mut inner = self.lock();
        let ids: Vec<String> = inner.devices.keys().cloned().collect();
        inner.devices.clear();
        drop(inner);
        for id in &ids {
            let _ = self.control_tx.send((
                id.clone(),
                json!({"type": "revoked", "reason": "all devices were revoked by the host"}),
            ));
        }
        ids.len()
    }

    pub fn status(&self) -> Value {
        let now = Utc::now();
        let mut inner = self.lock();
        self.prune_expired(&mut inner, now);
        let pairing = inner.pairing.as_ref().map(|pairing| {
            let remaining = pairing.expires_at.saturating_duration_since(Instant::now()).as_secs();
            json!({"active": true, "expires_in": remaining})
        });
        let mut devices: Vec<&Device> = inner.devices.values().collect();
        devices.sort_by_key(|device| std::cmp::Reverse(device.created_at));
        let player_active = inner
            .player_last_seen
            .is_some_and(|at| at.elapsed() < PLAYER_ACTIVE_WINDOW);
        let latest_seq = inner.next_seq;
        let lan_ip = if self.lan_url {
            self.pair_url
                .trim_start_matches("http://")
                .split(':')
                .next()
                .map(str::to_owned)
        } else {
            None
        };
        let lan_host = if self.lan_url {
            lan_ip.as_deref().and_then(|_| resolve_lan_dns_name(None))
        } else {
            None
        };
        // Optional convenience alias: each gateway answers mDNS `kadr.local`
        // with its own IP. It is never advertised as the primary TV address
        // because phones, TVs and routers may fail to resolve `.local`.
        let lan_ip_text = lan_ip.clone();
        let mdns_on = if self.config.enabled && self.lan_url {
            lan_ip_text
                .as_deref()
                .and_then(|ip| ip.parse::<Ipv4Addr>().ok())
                .map(|ip| crate::mdns::start(ip))
                .unwrap_or(false)
        } else {
            false
        };
        let (tv_url, tv_ip_url) = tv_urls(
            self.config.enabled && self.lan_url,
            lan_ip_text.as_deref(),
            self.config.port,
        );
        json!({
            "enabled": self.config.enabled,
            "port": if self.config.enabled { Some(self.config.port) } else { None },
            "pair_url": if self.config.enabled { Some(self.pair_url.clone()) } else { None },
            "lan_url": self.config.enabled && self.lan_url,
            "lan_ip": lan_ip,
            "lan_host": lan_host,
            "mdns": mdns_on,
            // Working KADR-TV address for the TV browser: the direct LAN IP URL.
            // `tv_ip_url` is kept as an explicit alias for older UI builds.
            "tv_url": tv_url,
            "tv_ip_url": tv_ip_url,
            "max_devices": self.config.max_devices,
            "pairing": pairing,
            "devices": devices.iter().map(|device| DeviceInfo {
                id: device.id.clone(),
                name: device.name.clone(),
                created_at: device.created_at.to_rfc3339(),
                last_seen: device.last_seen.to_rfc3339(),
                expires_at: device.expires_at.to_rfc3339(),
            }).collect::<Vec<_>>(),
            "latest_seq": latest_seq,
            "player_active": player_active,
            "has_state": inner.state.is_some(),
        })
    }

    /// Validates an action coming from a remote socket. Returns the command
    /// skeleton (without seq) or a human-readable error for the ack frame.
    pub fn build_command(
        &self,
        device: &DeviceInfo,
        action: &str,
        position: Option<f64>,
        delta: Option<f64>,
        now: DateTime<Utc>,
    ) -> Result<CommandRecord, String> {
        self.build_command_with_text(device, action, position, delta, None, now)
    }

    /// v9: РєР°Рє `build_command`, РЅРѕ СЃ РЅРµРѕР±СЏР·Р°С‚РµР»СЊРЅС‹Рј С‚РµРєСЃС‚РѕРј (РґР»СЏ РєРѕРјР°РЅРґС‹ `text`).
    pub fn build_command_with_text(
        &self,
        device: &DeviceInfo,
        action: &str,
        position: Option<f64>,
        delta: Option<f64>,
        text: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<CommandRecord, String> {
        if !ACTIONS.contains(&action) {
            return Err(format!("unknown action '{action}'"));
        }
        let duration = {
            let inner = self.lock();
            inner
                .state
                .as_ref()
                .and_then(|state| state.get("duration").and_then(Value::as_f64))
                .unwrap_or(0.0)
        };
        let mut record = CommandRecord {
            seq: 0,
            device_id: device.id.clone(),
            device_name: device.name.clone(),
            action: action.to_owned(),
            position: None,
            delta: None,
            text: None,
            received_at: now.to_rfc3339(),
        };
        match action {
            "seek" => {
                let position = position.ok_or_else(|| "seek needs a numeric 'position'".to_owned())?;
                if !position.is_finite() || position < 0.0 {
                    return Err("seek position must be a finite number >= 0".into());
                }
                let position = if duration > 0.0 { position.min(duration) } else { position };
                if duration > 0.0 && position > duration {
                    return Err("seek position is beyond the end of the video".into());
                }
                record.position = Some(position);
            }
            "seek_by" => {
                let delta = delta.ok_or_else(|| "seek_by needs a numeric 'delta'".to_owned())?;
                if !delta.is_finite() || delta.abs() > 300.0 || delta.abs() < f64::EPSILON {
                    return Err("seek_by delta must be a finite, non-zero number within В±300 seconds".into());
                }
                record.delta = Some(delta);
            }
            "text" => {
                if position.is_some() || delta.is_some() {
                    return Err("'text' does not take position or delta".into());
                }
                let value = text.unwrap_or_default();
                if value.chars().count() > MAX_TITLE_CHARS {
                    return Err(format!("text too long (max {MAX_TITLE_CHARS} chars)"));
                }
                record.text = Some(value);
            }
            _ => {
                if position.is_some() || delta.is_some() {
                    return Err(format!("'{action}' does not take position or delta"));
                }
            }
        }
        Ok(record)
    }

    /// Queues a command built by [`RemoteHub::build_command`] and wakes hosts.
    pub fn push_command(&self, mut record: CommandRecord) -> Result<u64, String> {
        // Per-device rate limit: token bucket in the command record list is
        // overkill for v1; the socket loop enforces rates before calling here.
        let mut inner = self.lock();
        let device_alive = inner.devices.contains_key(&record.device_id);
        if !device_alive {
            return Err("device is not paired".into());
        }
        inner.next_seq += 1;
        record.seq = inner.next_seq;
        let seq = record.seq;
        if inner.commands.len() >= COMMAND_QUEUE_CAPACITY {
            inner.commands.pop_front();
        }
        inner.commands.push_back(record);
        drop(inner);
        self.command_notify.notify_waiters();
        Ok(seq)
    }

    pub fn commands_after(&self, after: u64) -> (Vec<CommandRecord>, u64) {
        let inner = self.lock();
        let items: Vec<CommandRecord> = inner
            .commands
            .iter()
            .filter(|record| record.seq > after)
            .cloned()
            .collect();
        (items, inner.next_seq)
    }

    /// Long-poll for the host player: waits up to `timeout` for commands with
    /// `seq > after`. Returns immediately when some are already queued.
    pub async fn wait_commands(&self, after: u64, wait: bool, timeout: Duration) -> (Vec<CommandRecord>, u64) {
        let deadline = Instant::now() + timeout;
        loop {
            let (items, latest) = self.commands_after(after);
            if !items.is_empty() || !wait {
                return (items, latest);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return (Vec::new(), latest);
            }
            let notified = self.command_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // Re-check between registering and awaiting to avoid a lost wake-up.
            let (items, latest) = self.commands_after(after);
            if !items.is_empty() {
                return (items, latest);
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return self.commands_after(after);
            }
        }
    }

    /// Host player publishes its state. At most one accepted update per
    /// [`STATE_MIN_INTERVAL`] (4 per second). Returns the stored JSON.
    pub fn set_state(&self, state: PlayerState, now: DateTime<Utc>) -> Result<Value, String> {
        if !self.config.enabled {
            return Err("remote is disabled".into());
        }
        // Invalid input is always a 400, never disguised as a rate-limit error.
        let state = state.sanitize(now)?;
        let mut value = serde_json::to_value(&state).map_err(|error| error.to_string())?;
        let mut inner = self.lock();
        if let Some(last) = inner.last_state_post {
            if last.elapsed() < STATE_MIN_INTERVAL {
                return Err("state updates are limited to 4 per second".into());
            }
        }
        value["type"] = json!("state");
        inner.state = Some(value.clone());
        inner.player_last_seen = Some(Instant::now());
        inner.last_state_post = Some(Instant::now());
        drop(inner);
        let _ = self.state_tx.send(value.clone());
        Ok(value)
    }

    pub fn clear_state(&self) -> bool {
        let mut inner = self.lock();
        let had = inner.state.take().is_some();
        inner.player_last_seen = Some(Instant::now());
        drop(inner);
        if had {
            let _ = self.state_tx.send(json!({
                "type": "state", "idle": true, "title": null, "subtitle": null,
                "playing": false, "position": 0.0, "duration": 0.0, "updated_at": Utc::now().to_rfc3339(),
            }));
        }
        had
    }

    fn subscribe_state(&self) -> broadcast::Receiver<Value> {
        self.state_tx.subscribe()
    }

    fn current_state_frame(&self) -> Value {
        let inner = self.lock();
        inner.state.clone().unwrap_or_else(|| {
            json!({
                "type": "state", "idle": true, "title": null, "subtitle": null,
                "playing": false, "position": 0.0, "duration": 0.0, "updated_at": null,
            })
        })
    }
}

/// Advertised KADR-TV URLs: always the direct numeric LAN IP URL, which works
/// without mDNS/`.local` or router/NetBIOS name resolution. A machine hostname
/// (even one ending in `.local`, e.g. `koro4e.local`) is never used here.
/// Returns `(tv_url, tv_ip_url)`; both are `None` when the LAN gateway is off
/// or no LAN IPv4 is known.
fn tv_urls(
    lan_available: bool,
    lan_ip: Option<&str>,
    port: u16,
) -> (Option<String>, Option<String>) {
    match (lan_available, lan_ip) {
        (true, Some(ip)) => {
            let url = format!("http://{ip}:{port}/tv");
            (Some(url.clone()), Some(url))
        }
        _ => (None, None),
    }
}

/// Picks the URL shown to the phone. An explicit private bind address wins;
/// otherwise the machine's outbound LAN IPv4 (routing-table lookup only, no
/// packet is sent). Falls back to localhost with `lan_url:false`.
fn resolve_pair_url(config: &RemoteConfig) -> (String, bool) {
    let port = config.port;
    if config.bind.is_loopback() {
        // Deliberately bound to loopback only: phones cannot reach it, so do
        // not advertise a LAN address that would not answer.
        return (format!("http://127.0.0.1:{port}/remote"), false);
    }
    if config.bind != Ipv4Addr::UNSPECIFIED {
        return (format!("http://{}:{port}/remote", config.bind), true);
    }
    if let Some(ip) = detect_lan_ip() {
        return (format!("http://{ip}:{port}/remote"), true);
    }
    (format!("http://127.0.0.1:{port}/remote"), false)
}

pub fn detect_lan_ip() -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // Connecting a UDP socket only consults the routing table.
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if ip.is_private() || ip.is_link_local() => Some(ip),
        _ => None,
    }
}

/// The machine's short DNS hostname (for example `host`): home routers register
/// it in local DNS and LLMNR/NetBIOS resolves it, so a bookmarkable TV URL
/// survives DHCP lease changes. Computed once and cached.
pub fn resolve_lan_dns_name(_ip: Option<&str>) -> Option<String> {
    static HOST: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    HOST.get_or_init(|| {
        let host = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .ok()?;
        let host = host.trim().trim_end_matches('.').to_lowercase();
        if host.is_empty() { None } else { Some(host) }
    })
    .clone()
}

// ---------------------------------------------------------------------------
// WebSocket framing (RFC 6455, server side)
// ---------------------------------------------------------------------------

pub const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

pub fn ws_accept_key(sec_websocket_key: &str) -> String {
    let mut input = sec_websocket_key.trim().as_bytes().to_vec();
    input.extend_from_slice(WS_GUID.as_bytes());
    base64(&sha1(&input))
}

fn unmasked_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 10);
    out.push(0x80 | (opcode & 0x0f));
    if payload.len() < 126 {
        out.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        out.push(126);
        out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    out.extend_from_slice(payload);
    out
}

fn close_frame(code: u16) -> Vec<u8> {
    unmasked_frame(0x8, &code.to_be_bytes())
}

/// Incremental frame parser for frames sent by the remote (clients must mask).
/// Text frames may be fragmented; fragments are accumulated up to the limit.
#[derive(Default)]
pub struct FrameReader {
    buffer: Vec<u8>,
    fragments: Vec<u8>,
    fragment_opcode: Option<u8>,
}

#[derive(Debug, PartialEq)]
pub enum WsMessage {
    Text(String),
    Ping(Vec<u8>),
    Pong,
    Close(Option<u16>),
}

#[derive(Debug, PartialEq)]
pub enum FrameError {
    Protocol(&'static str),
    TooLarge,
}

impl FrameReader {
    pub fn feed(&mut self, bytes: &[u8]) {
        self.buffer.extend_from_slice(bytes);
    }

    pub fn next_message(&mut self) -> Result<Option<WsMessage>, FrameError> {
        loop {
            if self.buffer.len() < 2 {
                return Ok(None);
            }
            let b0 = self.buffer[0];
            let b1 = self.buffer[1];
            let fin = b0 & 0x80 != 0;
            let rsv = b0 & 0x70;
            let opcode = b0 & 0x0f;
            let masked = b1 & 0x80 != 0;
            let len7 = (b1 & 0x7f) as usize;
            if rsv != 0 {
                return Err(FrameError::Protocol("reserved bits set"));
            }
            if !masked {
                return Err(FrameError::Protocol("client frames must be masked"));
            }
            if [0x8, 0x9, 0xa].contains(&opcode) && !fin {
                // Control frames (close/ping/pong) must not be fragmented.
                return Err(FrameError::Protocol("fragmented control frame"));
            }
            let mut offset = 2;
            let payload_len = if len7 < 126 {
                len7
            } else if len7 == 126 {
                if self.buffer.len() < 4 {
                    return Ok(None);
                }
                let len = u16::from_be_bytes([self.buffer[2], self.buffer[3]]) as usize;
                offset = 4;
                len
            } else {
                if self.buffer.len() < 10 {
                    return Ok(None);
                }
                let mut raw = [0u8; 8];
                raw.copy_from_slice(&self.buffer[2..10]);
                let len = u64::from_be_bytes(raw);
                offset = 10;
                if len > MAX_WS_MESSAGE_BYTES as u64 {
                    return Err(FrameError::TooLarge);
                }
                len as usize
            };
            let is_control = opcode >= 0x8;
            if is_control && payload_len > 125 {
                return Err(FrameError::Protocol("control frame too long"));
            }
            if !is_control {
                let already = if self.fragment_opcode.is_some() { self.fragments.len() } else { 0 };
                if already + payload_len > MAX_WS_MESSAGE_BYTES {
                    return Err(FrameError::TooLarge);
                }
            }
            let total = offset + 4 + payload_len;
            if self.buffer.len() < total {
                return Ok(None);
            }
            let mask = [
                self.buffer[offset],
                self.buffer[offset + 1],
                self.buffer[offset + 2],
                self.buffer[offset + 3],
            ];
            let mut payload = self.buffer[offset + 4..total].to_vec();
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[i % 4];
            }
            self.buffer.drain(..total);
            match opcode {
                0x8 => {
                    let code = if payload.len() >= 2 {
                        Some(u16::from_be_bytes([payload[0], payload[1]]))
                    } else {
                        None
                    };
                    return Ok(Some(WsMessage::Close(code)));
                }
                0x9 => return Ok(Some(WsMessage::Ping(payload))),
                0xa => return Ok(Some(WsMessage::Pong)),
                0x0..=0x2 => {
                    if opcode == 0x0 && self.fragment_opcode.is_none() {
                        return Err(FrameError::Protocol("unexpected continuation frame"));
                    }
                    if opcode != 0x0 && self.fragment_opcode.is_some() {
                        return Err(FrameError::Protocol("new data frame inside a fragmented message"));
                    }
                    if opcode == 0x2 {
                        return Err(FrameError::Protocol("binary frames are not supported"));
                    }
                    if opcode == 0x1 {
                        self.fragment_opcode = Some(0x1);
                        self.fragments.clear();
                    }
                    self.fragments.extend_from_slice(&payload);
                    if !fin {
                        continue;
                    }
                    self.fragment_opcode = None;
                    let bytes = std::mem::take(&mut self.fragments);
                    let text = String::from_utf8(bytes).map_err(|_| FrameError::Protocol("text frame is not UTF-8"))?;
                    return Ok(Some(WsMessage::Text(text)));
                }
                _ => return Err(FrameError::Protocol("unknown opcode")),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// LAN listener: raw HTTP/1.1 + WebSocket on its own port (opt-in only)
// ---------------------------------------------------------------------------

const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_PAIR_BODY_BYTES: usize = 2 * 1024;

/// Binds the LAN listener when `config.enabled` and spawns its accept loop.
/// Returns the hub, the actually bound address (useful when port 0 was asked
/// for in tests) and the accept task. The caller keeps the server running
/// without LAN remote on any error.
pub async fn start(config: RemoteConfig) -> Result<(Arc<RemoteHub>, SocketAddr, JoinHandle<()>), String> {
    start_with_gateway(config, None).await
}

/// Like [`start`], but the LAN listener also becomes the authorized gateway
/// (`/tv`, cast routes, allow-listed reverse proxy to the loopback server).
///
/// # Security note (LAN transport)
/// The gateway speaks plain HTTP/1.1 and WebSocket (`ws://`) only: it is meant
/// for a trusted home LAN. Device/TV tokens, pairing codes and stream URLs are
/// therefore not encrypted on the wire. Do not expose this listener to untrusted
/// networks; terminating TLS in front of it (or pinning in a native client) is
/// the deployment-level mitigation and is intentionally not implemented here.
pub async fn start_with_gateway(
    config: RemoteConfig,
    gateway: Option<GatewayConfig>,
) -> Result<(Arc<RemoteHub>, SocketAddr, JoinHandle<()>), String> {
    if !config.enabled {
        return Err("remote is disabled".into());
    }
    if !bind_address_allowed(config.bind) {
        return Err("SC_REMOTE_BIND must be a private, loopback or 0.0.0.0 IPv4 address".into());
    }
    let address = SocketAddr::new(IpAddr::V4(config.bind), config.port);
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|error| format!("cannot bind {address}: {error}"))?;
    let bound = listener.local_addr().map_err(|error| format!("cannot read local address: {error}"))?;
    let mut config = config;
    if config.port == 0 {
        config.port = bound.port();
    }
    let hub = Arc::new(RemoteHub::new_with_gateway(config.clone(), gateway));
    let accept_hub = Arc::clone(&hub);
    let handle = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, peer)) => {
                    let hub = Arc::clone(&accept_hub);
                    tokio::spawn(async move {
                        let _ = handle_connection(hub, stream, peer).await;
                    });
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    });
    Ok((hub, bound, handle))
}

#[derive(Debug)]
struct HttpRequest {
    method: String,
    path: String,
    /// Raw request target (path + query) for transparent proxying.
    target: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => match u8::from_str_radix(&input[i + 1..i + 3], 16) {
                Ok(byte) => {
                    out.push(byte);
                    i += 3;
                }
                Err(_) => {
                    out.push(b'%');
                    i += 1;
                }
            },
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Reads one HTTP/1.1 request head (up to `\r\n\r\n`) and its body when a
/// positive `Content-Length` fits the given limit. Anything bigger is rejected
/// by the caller as 413.
async fn read_request(
    stream: &mut tokio::net::TcpStream,
    body_limit: usize,
) -> Result<HttpRequest, u16> {
    let mut buffer: Vec<u8> = Vec::with_capacity(1024);
    let mut scratch = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(431);
        }
        let read = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut scratch))
            .await
            .map_err(|_| 408u16)?
            .map_err(|_| 400u16)?;
        if read == 0 {
            return Err(400);
        }
        buffer.extend_from_slice(&scratch[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or(400u16)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or(400u16)?.to_owned();
    let target = parts.next().ok_or(400u16)?;
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err(400);
    }
    let (path_raw, query_raw) = target.split_once('?').unwrap_or((target, ""));
    let mut query = HashMap::new();
    for pair in query_raw.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        query.insert(percent_decode(key), percent_decode(value));
    }
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    let content_length: usize = headers
        .get("content-length")
        .map(|value| value.trim().parse::<usize>().map_err(|_| 400u16))
        .transpose()?
        .unwrap_or(0);
    // Large bodies are accepted only on the gateway API paths (load payloads);
    // everything else keeps the small pairing-page cap.
    let big_path = path_raw.starts_with("/api/") && !path_raw.starts_with("/api/remote/");
    let limit = if big_path || path_raw == "/tv/api/register" { body_limit } else { body_limit.min(MAX_PAIR_BODY_BYTES) };
    if content_length > limit {
        return Err(413);
    }
    let mut body: Vec<u8> = buffer[head_end + 4..].to_vec();
    while body.len() < content_length {
        let read = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut scratch))
            .await
            .map_err(|_| 408u16)?
            .map_err(|_| 400u16)?;
        if read == 0 {
            return Err(400);
        }
        body.extend_from_slice(&scratch[..read]);
        if body.len() > limit + 8192 {
            return Err(413);
        }
    }
    body.truncate(content_length);
    Ok(HttpRequest {
        method,
        path: path_raw.to_owned(),
        target: target.to_owned(),
        query,
        headers,
        body,
    })
}

fn status_text(code: u16) -> &'static str {
    match code {
        101 => "Switching Protocols",
        200 => "OK",
        204 => "No Content",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn http_response(code: u16, content_type: &str, body: &[u8], extra_headers: &[(&str, &str)]) -> Vec<u8> {
    let mut head = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n",
        status_text(code),
        body.len()
    );
    if content_type == "text/html; charset=utf-8" {
        head.push_str("Content-Security-Policy: default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\n");
    }
    for (name, value) in extra_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(body);
    out
}

fn json_response(code: u16, value: &Value, extra_headers: &[(&str, &str)]) -> Vec<u8> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    http_response(code, "application/json; charset=utf-8", &body, extra_headers)
}

/// HTTP methods accepted by the LAN listener's known paths; `None` means the
/// path does not exist on the LAN listener at all (-> 404).
fn allowed_methods(path: &str) -> Option<&'static str> {
    match path {
        "/remote" | "/remote/health" | "/remote/ws" | "/favicon.ico" => Some("GET"),
        "/remote/api/pair" => Some("POST"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// LAN gateway (Android/TV direction): /tv page, cast routes, allow-listed
// reverse proxy to the loopback API. Only reachable when GatewayConfig is set.
// ---------------------------------------------------------------------------

const MAX_GATEWAY_BODY_BYTES: usize = 2 * 1024 * 1024;
const TV_PAGE_HTML: &str = include_str!("../assets/tv_page.html");
const QUICK_PAGE_HTML: &str = include_str!("../assets/quick_remote.html");
const QUICK_EXPIRED_HTML: &str = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>KADR · QR устарел</title><style>body{margin:0;min-height:100vh;box-sizing:border-box;padding:32px 24px;display:flex;flex-direction:column;justify-content:flex-end;background:#0a0a0b;color:#f5f5f4;font-family:system-ui,sans-serif}h1{margin:0;font-size:44px;line-height:1;letter-spacing:-.02em}p{margin:16px 0 0;max-width:340px;font-size:17px;line-height:1.5;color:#b5b5b2}@media(prefers-color-scheme:light){body{background:#f4f4f2;color:#0a0a0b}p{color:#55554f}}</style></head><body><h1>QR-код устарел</h1><p>Откройте на экране телевизора свежий QR-код и наведите камеру ещё раз.</p></body></html>";

fn cookie_value(headers: &HashMap<String, String>, name: &str) -> Option<String> {
    let raw = headers.get("cookie")?;
    for part in raw.split(';') {
        if let Some((key, value)) = part.split_once('=') {
            if key.trim() == name {
                let value = value.trim();
                if !value.is_empty() {
                    return Some(value.to_owned());
                }
            }
        }
    }
    None
}

fn bearer_token(req: &HttpRequest) -> Option<String> {
    req.headers
        .get("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

/// Controller (phone) authentication on the LAN gateway: cookie set by pairing,
/// or an explicit bearer/query token (Android client, WebSocket clients).
fn controller_device(hub: &RemoteHub, req: &HttpRequest) -> Option<DeviceInfo> {
    let token = cookie_value(&req.headers, "kadr_token")
        .or_else(|| bearer_token(req))
        .or_else(|| req.query.get("token").cloned())?;
    hub.authenticate(&token, Utc::now())
}

/// Receiver (TV) authentication: cookie set at registration or `?token=`.
fn receiver_identity(hub: &RemoteHub, req: &HttpRequest) -> Option<String> {
    let token = cookie_value(&req.headers, "kadr_tv")
        .or_else(|| req.query.get("token").cloned())
        .or_else(|| bearer_token(req))?;
    hub.cast_hub().authenticate_receiver(&token, Utc::now())
}

fn ws_headers_ok(req: &HttpRequest, key: &str) -> bool {
    let upgrade_ok = req
        .headers
        .get("upgrade")
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let version_ok = req.headers.get("sec-websocket-version").map(String::as_str) == Some("13");
    let origin_ok = match req.headers.get("origin") {
        None => true,
        Some(origin) => {
            let host = origin
                .strip_prefix("http://")
                .or_else(|| origin.strip_prefix("https://"))
                .map(|rest| rest.trim_end_matches('/'));
            let host_header = req.headers.get("host").map(String::as_str).unwrap_or("");
            host.is_some_and(|h| !host_header.is_empty() && h.eq_ignore_ascii_case(host_header))
        }
    };
    upgrade_ok && version_ok && !key.is_empty() && origin_ok
}

async fn ws_write_101(stream: &mut tokio::net::TcpStream, key: &str) -> std::io::Result<()> {
    let accept = ws_accept_key(key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    stream.write_all(response.as_bytes()).await
}

async fn send_json(
    stream: &mut tokio::net::TcpStream,
    code: u16,
    value: &Value,
) -> std::io::Result<()> {
    let bytes = json_response(code, value, &[]);
    stream.write_all(&bytes).await
}

/// Which `/api/...` paths the LAN gateway may proxy for an authenticated
/// phone controller. Deny-list first: host-only remote control, data reset,
/// backups/import, library filesystem scans, plugin rescan, cast (handled by
/// its own routes) and v1 helpers never leave loopback. Mutating metadata/match
/// calls are also blocked.
fn lan_api_allowed(method: &str, path: &str) -> bool {
    if !path.starts_with("/api/") {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains("..") || lower.contains("%2e") || lower.contains("//") || path.contains('\\') {
        return false;
    }
    const DENY: [&str; 9] = [
        "/api/remote",
        "/api/cast",
        "/api/data",
        "/api/export",
        "/api/import",
        "/api/library",
        "/api/plugins/rescan",
        "/api/v1",
        "/api/reset",
    ];
    for deny in DENY {
        if path == deny || path.starts_with(&format!("{deny}/")) {
            return false;
        }
    }
    let read_only = matches!(method, "GET" | "HEAD" | "OPTIONS");
    if !read_only && (path.contains("/metadata") || path.ends_with("/match")) {
        return false;
    }
    matches!(
        method,
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
    )
}

/// The TV (receiver) may only pull its own media through the gateway:
/// `/api/play/...` (local files + subtitles) and `/api/proxy` (online HLS).
fn receiver_api_allowed(method: &str, path: &str) -> bool {
    if !matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return false;
    }
    if path.contains("..") || path.contains("//") {
        return false;
    }
    path == "/api/proxy" || (path.starts_with("/api/play/") && !path.contains("/subtitles"))
}

fn gateway_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_default()
    })
}

/// Streams a request to the loopback main server and relays the response
/// (status, body, Range headers for video seeking) back to the LAN client.
async fn proxy_upstream(
    gw: &GatewayConfig,
    target: &str,
    req: &HttpRequest,
    stream: &mut tokio::net::TcpStream,
) -> std::io::Result<()> {
    let lower = target.to_ascii_lowercase();
    // The single-file UI index (`/`, `/index.html`) and API calls are proxied;
    // everything else is rejected.
    let ui_root = target == "/" || target == "/index.html";
    if !(ui_root || target.starts_with("/api/")) || lower.contains("..") || lower.contains("%2e") || target.contains('\\') || target.contains(' ') {
        return send_json(stream, 400, &json!({ "error": "bad proxy target" })).await;
    }
    let url = format!("http://127.0.0.1:{}{}", gw.upstream_port, target);
    let Ok(method) = reqwest::Method::from_bytes(req.method.as_bytes()) else {
        return send_json(stream, 400, &json!({ "error": "bad method" })).await;
    };
    let mut builder = gateway_client()
        .request(method, &url)
        .header("accept-encoding", "identity");
    for name in ["content-type", "range", "if-none-match", "if-range"] {
        if let Some(value) = req.headers.get(name) {
            builder = builder.header(name, value);
        }
    }
    if !req.body.is_empty() || matches!(req.method.as_str(), "POST" | "PUT" | "PATCH") {
        builder = builder.body(req.body.clone());
    }
    let resp = match builder.send().await {
        Ok(resp) => resp,
        Err(error) => {
            let message = if error.is_connect() { "upstream KADR server is not reachable" } else { "upstream KADR server failed" };
            return send_json(stream, 502, &json!({ "error": message })).await;
        }
    };
    let status = resp.status().as_u16();
    let reason = resp.status().canonical_reason().unwrap_or("");
    let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
    for name in [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
        "cache-control",
        "last-modified",
        "retry-after",
    ] {
        if let Some(value) = resp.headers().get(name) {
            if let Ok(text) = value.to_str() {
                head.push_str(&format!("{name}: {text}\r\n"));
            }
        }
    }
    head.push_str("X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
    stream.write_all(head.as_bytes()).await?;
    let no_body = req.method == "HEAD" || status == 204 || status == 304 || (100..200).contains(&status);
    if no_body {
        return Ok(());
    }
    let mut body = resp.bytes_stream();
    while let Some(chunk) = body.next().await {
        match chunk {
            Ok(bytes) => {
                if stream.write_all(&bytes).await.is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    Ok(())
}

async fn write_tv_page(stream: &mut tokio::net::TcpStream) -> std::io::Result<()> {
    let body = TV_PAGE_HTML.as_bytes();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'self'; font-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' http: https: ws: wss:; img-src 'self' data: http: https:; media-src 'self' blob: data: http: https:; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await
}

/// Exchanges the pairing code for a device token and, on the gateway, sets the
/// HttpOnly `kadr_token` cookie so the phone's browser is authorized for `/` and
/// allow-listed `/api/*` requests (fetch sends same-origin cookies).
async fn respond_pair(
    hub: &Arc<RemoteHub>,
    body: &[u8],
    peer: IpAddr,
    set_cookie: bool,
    stream: &mut tokio::net::TcpStream,
) -> std::io::Result<()> {
    let parsed: Result<Value, _> = serde_json::from_slice(body);
    let Ok(body) = parsed else {
        return stream
            .write_all(&json_response(400, &json!({ "error": "invalid JSON body" }), &[]))
            .await;
    };
    let code = body.get("code").and_then(Value::as_str).unwrap_or("");
    let name = body.get("name").and_then(Value::as_str).unwrap_or("");
    match hub.pair(code, name, peer, Utc::now()) {
        Ok(grant) => {
            eprintln!("remote: pair ok device={}", grant.device_id);
            let cookie;
            let mut extra: Vec<(&str, &str)> = Vec::new();
            if set_cookie {
                cookie = format!(
                    "kadr_token={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
                    grant.token, grant.expires_in
                );
                extra.push(("Set-Cookie", &cookie));
            }
            let value = serde_json::to_value(&grant).unwrap_or(Value::Null);
            stream.write_all(&json_response(200, &value, &extra)).await
        }
        Err(PairError::Invalid) => {
            stream
                .write_all(&json_response(401, &json!({ "error": "code is invalid or expired" }), &[]))
                .await
        }
        Err(PairError::RateLimited) => {
            stream
                .write_all(&json_response(
                    429,
                    &json!({ "error": "too many attempts, try again later" }),
                    &[("Retry-After", "60")],
                ))
                .await
        }
        Err(PairError::Full) => {
            stream
                .write_all(&json_response(
                    409,
                    &json!({ "error": "device limit reached: revoke a device on the host first" }),
                    &[],
                ))
                .await
        }
        Err(PairError::Internal(_)) => {
            stream
                .write_all(&json_response(500, &json!({ "error": "cannot create a device right now" }), &[]))
                .await
        }
    }
}

/// TV WebSocket session: pushes `load`/`command` frames, receives `state`,
/// `request` and `episode` reports. Reconnecting with the same receiver token
/// replays the last load, so a Wi-Fi blip does not lose the movie.
async fn run_tv_ws(
    hub: Arc<RemoteHub>,
    receiver_id: String,
    stream: &mut tokio::net::TcpStream,
) -> std::io::Result<()> {
    let cast = hub.cast_hub();
    let Some((conn_id, rx, hello)) = cast.tv_connect(&receiver_id) else {
        let _ = stream.write_all(&close_frame(4001)).await;
        return Ok(());
    };
    let result = run_tv_ws_session(&cast, &receiver_id, stream, rx, hello).await;
    cast.tv_disconnect(&receiver_id, conn_id);
    result
}

async fn run_tv_ws_session(
    cast: &Arc<crate::cast::CastHub>,
    receiver_id: &str,
    stream: &mut tokio::net::TcpStream,
    mut rx: broadcast::Receiver<Value>,
    hello: Value,
) -> std::io::Result<()> {
    ws_send_text(stream, &hello).await?;
    let mut reader = FrameReader::default();
    let mut scratch = [0u8; 4096];
    let mut last_rx = Instant::now();
    let mut heartbeat = tokio::time::interval(WS_HEARTBEAT);
    heartbeat.tick().await;
    loop {
        tokio::select! {
            biased;
            queued = rx.recv() => {
                match queued {
                    Ok(frame) => {
                        let forget = frame.get("type").and_then(Value::as_str) == Some("forget");
                        if ws_send_text(stream, &frame).await.is_err() {
                            break;
                        }
                        if forget {
                            let _ = stream.write_all(&close_frame(4001)).await;
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = heartbeat.tick() => {
                if last_rx.elapsed() > WS_DEAD_AFTER {
                    let _ = stream.write_all(&close_frame(1001)).await;
                    break;
                }
                cast.tv_ping(receiver_id);
                if stream.write_all(&unmasked_frame(0x9, b"kadr")).await.is_err() {
                    break;
                }
            }
            read = stream.read(&mut scratch) => {
                let n = match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                last_rx = Instant::now();
                reader.feed(&scratch[..n]);
                loop {
                    let message = match reader.next_message() {
                        Ok(Some(message)) => message,
                        Ok(None) => break,
                        Err(FrameError::Protocol(reason)) => {
                            let _ = ws_send_text(stream, &json!({"type": "error", "error": reason})).await;
                            let _ = stream.write_all(&close_frame(1002)).await;
                            return Ok(());
                        }
                        Err(FrameError::TooLarge) => {
                            let _ = ws_send_text(stream, &json!({"type": "error", "error": "message too large"})).await;
                            let _ = stream.write_all(&close_frame(1009)).await;
                            return Ok(());
                        }
                    };
                    match message {
                        WsMessage::Close(_) => {
                            let _ = stream.write_all(&close_frame(1000)).await;
                            return Ok(());
                        }
                        WsMessage::Ping(payload) => {
                            if stream.write_all(&unmasked_frame(0xa, &payload)).await.is_err() {
                                return Ok(());
                            }
                        }
                        WsMessage::Pong => {}
                        WsMessage::Text(text) => {
                            let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                                let _ = ws_send_text(stream, &json!({"type": "error", "error": "message must be JSON"})).await;
                                continue;
                            };
                            match parsed.get("type").and_then(Value::as_str) {
                                Some("ping") => {
                                    let _ = ws_send_text(stream, &json!({"type": "pong"})).await;
                                }
                                Some("state") => {
                                    if let Err(error) = cast.update_state_for_load(receiver_id, &parsed, parsed.get("load_seq").and_then(Value::as_u64)) {
                                        let _ = ws_send_text(stream, &json!({"type": "error", "error": error})).await;
                                    }
                                }
                                Some("request") => {
                                    if let Err(error) = cast.set_request(receiver_id, parsed.clone()) {
                                        let _ = ws_send_text(stream, &json!({"type": "error", "error": error})).await;
                                    }
                                }
                                Some("episode") => {
                                    if let Err(error) = cast.note_episode(receiver_id, &parsed) {
                                        let _ = ws_send_text(stream, &json!({"type": "error", "error": error})).await;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Quick-remote (QR) WebSocket session: forwards `command` frames into the cast
/// hub (key capability checked per command) and pushes state/now/status/revoked
/// updates for the receiver the key belongs to.
async fn run_quick_ws_session(
    cast: &Arc<crate::cast::CastHub>,
    receiver_id: &str,
    stream: &mut tokio::net::TcpStream,
    mut rx: broadcast::Receiver<Value>,
    hello: Value,
) -> std::io::Result<()> {
    ws_send_text(stream, &hello).await?;
    let mut reader = FrameReader::default();
    let mut scratch = [0u8; 4096];
    let mut last_rx = Instant::now();
    let mut heartbeat = tokio::time::interval(WS_HEARTBEAT);
    heartbeat.tick().await;
    loop {
        tokio::select! {
            biased;
            queued = rx.recv() => {
                match queued {
                    Ok(frame) => {
                        if frame.get("receiver_id").and_then(Value::as_str) != Some(receiver_id) {
                            continue;
                        }
                        let revoked = frame.get("type").and_then(Value::as_str) == Some("revoked");
                        let mut out = frame;
                        if let Some(obj) = out.as_object_mut() {
                            obj.remove("receiver_id");
                        }
                        if ws_send_text(stream, &out).await.is_err() {
                            break;
                        }
                        if revoked {
                            let _ = stream.write_all(&close_frame(4001)).await;
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = heartbeat.tick() => {
                if last_rx.elapsed() > WS_DEAD_AFTER {
                    let _ = stream.write_all(&close_frame(1001)).await;
                    break;
                }
                if stream.write_all(&unmasked_frame(0x9, b"kadr")).await.is_err() {
                    break;
                }
            }
            read = stream.read(&mut scratch) => {
                let n = match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                last_rx = Instant::now();
                reader.feed(&scratch[..n]);
                loop {
                    let message = match reader.next_message() {
                        Ok(Some(message)) => message,
                        Ok(None) => break,
                        Err(FrameError::Protocol(reason)) => {
                            let _ = ws_send_text(stream, &json!({"type": "error", "error": reason})).await;
                            let _ = stream.write_all(&close_frame(1002)).await;
                            return Ok(());
                        }
                        Err(FrameError::TooLarge) => {
                            let _ = ws_send_text(stream, &json!({"type": "error", "error": "message too large"})).await;
                            let _ = stream.write_all(&close_frame(1009)).await;
                            return Ok(());
                        }
                    };
                    match message {
                        WsMessage::Close(_) => {
                            let _ = stream.write_all(&close_frame(1000)).await;
                            return Ok(());
                        }
                        WsMessage::Ping(payload) => {
                            if stream.write_all(&unmasked_frame(0xa, &payload)).await.is_err() {
                                return Ok(());
                            }
                        }
                        WsMessage::Pong => {}
                        WsMessage::Text(text) => {
                            let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                                let _ = ws_send_text(stream, &json!({"type": "error", "error": "message must be JSON"})).await;
                                continue;
                            };
                            match parsed.get("type").and_then(Value::as_str) {
                                Some("ping") => {
                                    let _ = ws_send_text(stream, &json!({"type": "pong"})).await;
                                }
                                Some("command") => {
                                    match cast.quick_command_for(receiver_id, &parsed) {
                                        Ok(result) => {
                                            let _ = ws_send_text(stream, &result).await;
                                        }
                                        Err(error) => {
                                            let revoked = error.contains("expired or revoked");
                                            let _ = ws_send_text(stream, &json!({"type": "error", "error": error})).await;
                                            if revoked {
                                                let _ = stream.write_all(&close_frame(4001)).await;
                                                return Ok(());
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Gateway routes. Returns `Ok(true)` when the request was handled here, and
/// `Ok(false)` to let the legacy remote routes (`/remote*`, `/favicon.ico`) run.
async fn handle_gateway(
    hub: &Arc<RemoteHub>,
    gw: &GatewayConfig,
    req: &HttpRequest,
    stream: &mut tokio::net::TcpStream,
    peer: SocketAddr,
) -> std::io::Result<bool> {
    let cast = hub.cast_hub();
    let method = req.method.as_str();
    let path = req.path.as_str();
    // QR quick remote: GET /r/<key> (light page) and GET /r/<key>/ws (its socket).
    if let Some(rest) = path.strip_prefix("/r/") {
        if method != "GET" && method != "HEAD" {
            let bytes = json_response(405, &json!({ "error": "method not allowed" }), &[("Allow", "GET")]);
            stream.write_all(&bytes).await?;
            return Ok(true);
        }
        let (key, is_ws) = match rest.strip_suffix("/ws") {
            Some(k) => (k, true),
            None => (rest.trim_end_matches('/'), false),
        };
        if is_ws {
            let ws_key = req.headers.get("sec-websocket-key").cloned().unwrap_or_default();
            if !ws_headers_ok(req, &ws_key) {
                send_json(stream, 400, &json!({ "error": "invalid WebSocket handshake" })).await?;
                return Ok(true);
            }
            let Some((receiver_id, rx, hello)) = cast.quick_subscribe(key, Utc::now()) else {
                send_json(stream, 401, &json!({ "error": "quick key is invalid or expired" })).await?;
                return Ok(true);
            };
            ws_write_101(stream, &ws_key).await?;
            run_quick_ws_session(&cast, &receiver_id, stream, rx, hello).await?;
            return Ok(true);
        }
        let valid = cast.quick_valid(key, Utc::now());
        let body = if valid { QUICK_PAGE_HTML } else { QUICK_EXPIRED_HTML };
        let code = if valid { 200 } else { 410 };
        let head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n",
            code,
            status_text(code),
            body.len()
        );
        stream.write_all(head.as_bytes()).await?;
        if method == "GET" {
            stream.write_all(body.as_bytes()).await?;
        }
        return Ok(true);
    }
    match (method, path) {
        ("GET", "/tv") => {
            write_tv_page(stream).await?;
            return Ok(true);
        }
        ("GET", "/tv/health") => {
            send_json(stream, 200, &json!({ "ok": true, "service": "kadr-tv" })).await?;
            return Ok(true);
        }
        ("POST", "/tv/api/register") => {
            // Anonymous registration creates (or resumes) a receiver in a table
            // bounded by MAX_RECEIVERS. Throttle per peer so a single device
            // cannot churn the table and evict legitimate offline TVs.
            if !cast.register_allowed(&peer.ip().to_string()) {
                send_json(stream, 429, &json!({ "error": "too many TV registrations, try again later" })).await?;
                return Ok(true);
            }
            let body: Value = if req.body.iter().all(|b| b.is_ascii_whitespace()) {
                json!({})
            } else {
                serde_json::from_slice(&req.body).unwrap_or(Value::Null)
            };
            let name = body.get("name").and_then(Value::as_str);
            let token = body
                .get("token")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| cookie_value(&req.headers, "kadr_tv"));
            match cast.register_receiver(name, token.as_deref(), Utc::now()) {
                Ok(grant) => {
                    // On resume `grant.token` is None, but the token the TV sent
                    // (body or cookie) is valid: re-set the cookie so `/api/proxy`
                    // and `/api/play` keep working after cookie loss/expiry.
                    let cookie_tok = grant.token.as_deref().or(token.as_deref().filter(|t| !t.is_empty()));
                    let cookie;
                    let mut extra: Vec<(&str, &str)> = Vec::new();
                    if let Some(tok) = cookie_tok {
                        cookie = format!("kadr_tv={tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000");
                        extra.push(("Set-Cookie", &cookie));
                    }
                    let value = serde_json::to_value(&grant).unwrap_or(Value::Null);
                    let bytes = json_response(200, &value, &extra);
                    stream.write_all(&bytes).await?;
                }
                Err(message) => send_json(stream, 409, &json!({ "error": message })).await?,
            }
            return Ok(true);
        }
        ("GET", "/tv/ws") => {
            let key = req.headers.get("sec-websocket-key").cloned().unwrap_or_default();
            if !ws_headers_ok(req, &key) {
                send_json(stream, 400, &json!({ "error": "invalid WebSocket handshake" })).await?;
                return Ok(true);
            }
            let token = req
                .query
                .get("token")
                .cloned()
                .or_else(|| cookie_value(&req.headers, "kadr_tv"))
                .unwrap_or_default();
            let Some(receiver_id) = cast.authenticate_receiver(&token, Utc::now()) else {
                send_json(stream, 401, &json!({ "error": "receiver token is invalid" })).await?;
                return Ok(true);
            };
            ws_write_101(stream, &key).await?;
            run_tv_ws(Arc::clone(hub), receiver_id, stream).await?;
            return Ok(true);
        }
        ("POST", "/api/remote/pair") => {
            respond_pair(hub, &req.body, peer.ip(), true, stream).await?;
            return Ok(true);
        }
        ("GET", "/remote") => {
            // A paired phone goes straight to the full KADR UI; the legacy
            // D-pad page stays available for unpaired browsers only.
            if controller_device(hub, req).is_some() {
                let bytes = http_response(302, "text/plain; charset=utf-8", b"", &[("Location", "/")]);
                stream.write_all(&bytes).await?;
                return Ok(true);
            }
            return Ok(false);
        }
        ("GET", "/") | ("GET", "/index.html") => {
            if controller_device(hub, req).is_some() {
                proxy_upstream(gw, "/", req, stream).await?;
            } else {
                let bytes = http_response(302, "text/plain; charset=utf-8", b"", &[("Location", "/remote")]);
                stream.write_all(&bytes).await?;
            }
            return Ok(true);
        }
        (_, "/tv") | (_, "/tv/health") | (_, "/tv/ws") | (_, "/tv/api/register")
        | (_, "/api/remote/pair") | (_, "/") | (_, "/index.html") => {
            let allow = match path {
                "/tv/api/register" | "/api/remote/pair" => "POST",
                _ => "GET",
            };
            let bytes = json_response(405, &json!({ "error": "method not allowed" }), &[("Allow", allow)]);
            stream.write_all(&bytes).await?;
            return Ok(true);
        }
        _ => {}
    }
    if path.starts_with("/api/cast") {
        let Some(device) = controller_device(hub, req) else {
            send_json(stream, 401, &json!({ "error": "pair this phone with KADR first" })).await?;
            return Ok(true);
        };
        let (code, mut value) =
            crate::cast::handle_api(&cast, &device.id, &device.name, method, path, &req.body)
                .unwrap_or((404, json!({ "error": "unknown cast endpoint" })));
        if let Some(obj) = value.as_object_mut() {
            obj.insert("gateway".into(), json!(true));
            obj.entry("enabled").or_insert(json!(true));
        }
        stream.write_all(&json_response(code, &value, &[])).await?;
        return Ok(true);
    }
    if path.starts_with("/api/") {
        let controller = controller_device(hub, req);
        let receiver = if controller.is_none() { receiver_identity(hub, req) } else { None };
        let allowed = (controller.is_some() && lan_api_allowed(method, path))
            || (receiver.is_some() && receiver_api_allowed(method, path));
        if !allowed {
            let code = if controller.is_none() && receiver.is_none() { 401 } else { 403 };
            let error = if code == 401 {
                "authentication required"
            } else {
                "this endpoint is not available on the LAN gateway"
            };
            send_json(stream, code, &json!({ "error": error })).await?;
            return Ok(true);
        }
        proxy_upstream(gw, &req.target, req, stream).await?;
        return Ok(true);
    }
    Ok(false)
}

async fn handle_connection(
    hub: Arc<RemoteHub>,
    mut stream: tokio::net::TcpStream,
    peer: SocketAddr,
) -> std::io::Result<()> {
    let _ = stream.set_nodelay(true);
    let body_limit = if hub.gateway().is_some() { MAX_GATEWAY_BODY_BYTES } else { MAX_PAIR_BODY_BYTES };
    let request = match read_request(&mut stream, body_limit).await {
        Ok(request) => request,
        Err(code) => {
            let _ = stream.write_all(&json_response(code, &json!({"error": status_text(code)}), &[])).await;
            return Ok(());
        }
    };
    let peer_ip = peer.ip();
    if let Some(gateway) = hub.gateway().cloned() {
        if handle_gateway(&hub, &gateway, &request, &mut stream, peer).await? {
            return Ok(());
        }
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/remote") => {
            let page = include_str!("remote_page.html");
            let _ = stream
                .write_all(&http_response(200, "text/html; charset=utf-8", page.as_bytes(), &[]))
                .await;
        }
        ("GET", "/favicon.ico") => {
            let _ = stream.write_all(&http_response(204, "image/x-icon", &[], &[])).await;
        }
        ("GET", "/remote/health") => {
            let _ = stream.write_all(&json_response(200, &json!({"ok": true, "service": "kadr-remote"}), &[])).await;
        }
        ("POST", "/remote/api/pair") => {
            respond_pair(&hub, &request.body, peer_ip, hub.gateway().is_some(), &mut stream).await?;
        }
        ("GET", "/remote/ws") => {
            // --- handshake validation (before any upgrade)
            let key = request.headers.get("sec-websocket-key").cloned().unwrap_or_default();
            let upgrade_ok = request
                .headers
                .get("upgrade")
                .is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
            let version_ok = request.headers.get("sec-websocket-version").map(String::as_str) == Some("13");
            let token = request
                .query
                .get("token")
                .cloned()
                .or_else(|| {
                    request
                        .headers
                        .get("authorization")
                        .and_then(|value| value.strip_prefix("Bearer "))
                        .map(str::trim)
                        .map(str::to_owned)
                })
                .unwrap_or_default();
            // Same-origin only: the page is served from this listener, so a
            // browser Origin (when present) must point at this very host:port.
            let origin_ok = match request.headers.get("origin") {
                None => true,
                Some(origin) => {
                    let host = origin
                        .strip_prefix("http://")
                        .or_else(|| origin.strip_prefix("https://"))
                        .map(|rest| rest.trim_end_matches('/'));
                    let host_header = request.headers.get("host").map(String::as_str).unwrap_or("");
                    host.is_some_and(|host| !host_header.is_empty() && host.eq_ignore_ascii_case(host_header))
                }
            };
            if !upgrade_ok || !version_ok || key.is_empty() || !origin_ok {
                let _ = stream
                    .write_all(&json_response(400, &json!({"error": "invalid WebSocket handshake"}), &[]))
                    .await;
                return Ok(());
            }
            let Some(device) = hub.authenticate(&token, Utc::now()) else {
                let _ = stream
                    .write_all(&json_response(401, &json!({"error": "device token is invalid, expired or revoked"}), &[]))
                    .await;
                return Ok(());
            };
            let accept = ws_accept_key(&key);
            let response = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            stream.write_all(response.as_bytes()).await?;
            eprintln!("remote: ws open device={}", device.id);
            let _ = run_ws_session(Arc::clone(&hub), device, stream).await;
        }
        (_, path) if allowed_methods(path).is_some() => {
            // Known remote path, unsupported method: 405 with the methods it accepts.
            let allow = allowed_methods(path).unwrap_or("");
            let _ = stream
                .write_all(&json_response(405, &json!({"error": "method not allowed"}), &[("Allow", allow)]))
                .await;
        }
        _ => {
            // The LAN listener serves only the remote page and its socket. The
            // catalog, files, settings and every /api route stay loopback-only.
            let _ = stream.write_all(&json_response(404, &json!({"error": "not found"}), &[])).await;
        }
    }
    Ok(())
}

async fn ws_send_text(stream: &mut tokio::net::TcpStream, value: &Value) -> std::io::Result<()> {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned());
    stream.write_all(&unmasked_frame(0x1, text.as_bytes())).await
}

async fn run_ws_session(
    hub: Arc<RemoteHub>,
    device: DeviceInfo,
    mut stream: tokio::net::TcpStream,
) -> std::io::Result<()> {
    let mut state_rx = hub.subscribe_state();
    let mut control_rx = hub.control_tx.subscribe();
    ws_send_text(
        &mut stream,
        &json!({
            "type": "hello",
            "device_id": device.id,
            "device_name": device.name,
            "actions": ACTIONS,
        }),
    )
    .await?;
    ws_send_text(&mut stream, &hub.current_state_frame()).await?;

    let mut reader = FrameReader::default();
    let mut scratch = [0u8; 4096];
    let mut last_rx = Instant::now();
    let mut recent_commands: VecDeque<Instant> = VecDeque::new();
    let mut violations: usize = 0;
    let mut heartbeat = tokio::time::interval(WS_HEARTBEAT);
    heartbeat.tick().await;

    'session: loop {
        tokio::select! {
            biased;
            control = control_rx.recv() => {
                if let Ok((target, frame)) = control {
                    if target == device.id {
                        let _ = ws_send_text(&mut stream, &frame).await;
                        let _ = stream.write_all(&close_frame(4001)).await;
                        break 'session;
                    }
                }
            }
            state = state_rx.recv() => {
                match state {
                    Ok(frame) => {
                        if ws_send_text(&mut stream, &frame).await.is_err() {
                            break 'session;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break 'session,
                }
            }
            _ = heartbeat.tick() => {
                if last_rx.elapsed() > WS_DEAD_AFTER {
                    let _ = stream.write_all(&close_frame(1001)).await;
                    break 'session;
                }
                if !hub.touch_device(&device.id, Utc::now()) {
                    // expired or revoked while connected
                    let _ = ws_send_text(&mut stream, &json!({"type": "revoked", "reason": "device expired or was revoked"})).await;
                    let _ = stream.write_all(&close_frame(4001)).await;
                    break 'session;
                }
                if stream.write_all(&unmasked_frame(0x9, b"kadr")).await.is_err() {
                    break 'session;
                }
            }
            read = stream.read(&mut scratch) => {
                let n = match read {
                    Ok(0) | Err(_) => break 'session,
                    Ok(n) => n,
                };
                last_rx = Instant::now();
                reader.feed(&scratch[..n]);
                loop {
                    let message = match reader.next_message() {
                        Ok(Some(message)) => message,
                        Ok(None) => break,
                        Err(FrameError::Protocol(reason)) => {
                            let _ = ws_send_text(&mut stream, &json!({"type": "error", "error": reason})).await;
                            let _ = stream.write_all(&close_frame(1002)).await;
                            break 'session;
                        }
                        Err(FrameError::TooLarge) => {
                            let _ = ws_send_text(&mut stream, &json!({"type": "error", "error": "message too large"})).await;
                            let _ = stream.write_all(&close_frame(1009)).await;
                            break 'session;
                        }
                    };
                    match message {
                        WsMessage::Close(_) => {
                            let _ = stream.write_all(&close_frame(1000)).await;
                            break 'session;
                        }
                        WsMessage::Ping(payload) => {
                            if stream.write_all(&unmasked_frame(0xa, &payload)).await.is_err() {
                                break 'session;
                            }
                        }
                        WsMessage::Pong => {}
                        WsMessage::Text(text) => {
                            let parsed: Value = match serde_json::from_str(&text) {
                                Ok(value) => value,
                                Err(_) => {
                                    let _ = ws_send_text(&mut stream, &json!({"type": "error", "error": "message must be a JSON object"})).await;
                                    continue;
                                }
                            };
                            match parsed.get("type").and_then(Value::as_str) {
                                Some("ping") => {
                                    let _ = ws_send_text(&mut stream, &json!({"type": "pong"})).await;
                                    continue;
                                }
                                Some("command") => {}
                                _ => {
                                    let _ = ws_send_text(&mut stream, &json!({"type": "error", "error": "expected {\"type\":\"command\",\"action\":вЂ¦}"})).await;
                                    continue;
                                }
                            }
                            let seq = parsed.get("seq").and_then(Value::as_i64);
                            let now = Instant::now();
                            while recent_commands.front().is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(1)) {
                                recent_commands.pop_front();
                            }
                            if recent_commands.len() >= MAX_COMMAND_RATE {
                                violations += 1;
                                let _ = ws_send_text(&mut stream, &json!({"type": "ack", "seq": seq, "ok": false, "error": "rate_limited"})).await;
                                if violations > 100 {
                                    let _ = stream.write_all(&close_frame(1008)).await;
                                    break 'session;
                                }
                                continue;
                            }
                            if parsed.get("type").and_then(Value::as_str) == Some("command") {
                                recent_commands.push_back(now);
                            }
                            let action = parsed.get("action").and_then(Value::as_str).unwrap_or("");
                            let position = parsed.get("position").and_then(Value::as_f64);
                            let delta = parsed.get("delta").and_then(Value::as_f64);
                            if parsed.get("position").is_some_and(|v| !v.is_null() && v.as_f64().is_none()) || parsed.get("delta").is_some_and(|v| !v.is_null() && v.as_f64().is_none()) {
                                let _ = ws_send_text(&mut stream, &json!({"type": "ack", "seq": seq, "ok": false, "error": "position and delta must be numbers"})).await;
                                continue;
                            }
                            // Re-check the device on every command: a revoked token must stop working immediately.
                            if !hub.touch_device(&device.id, Utc::now()) {
                                let _ = ws_send_text(&mut stream, &json!({"type": "revoked", "reason": "device expired or was revoked"})).await;
                                let _ = stream.write_all(&close_frame(4001)).await;
                                break 'session;
                            }
                            let text = parsed.get("text").and_then(Value::as_str).map(str::to_owned);
                            if parsed.get("text").is_some_and(|v| !v.is_null() && v.as_str().is_none()) {
                                let _ = ws_send_text(&mut stream, &json!({"type": "ack", "seq": seq, "ok": false, "error": "text must be a string"})).await;
                                continue;
                            }
                            let ack = match hub.build_command_with_text(&device, action, position, delta, text, Utc::now()) {
                                Ok(record) => match hub.push_command(record) {
                                    Ok(command_seq) => json!({"type": "ack", "seq": seq, "ok": true, "command_seq": command_seq}),
                                    Err(error) => json!({"type": "ack", "seq": seq, "ok": false, "error": error}),
                                },
                                Err(error) => json!({"type": "ack", "seq": seq, "ok": false, "error": error}),
                            };
                            if ws_send_text(&mut stream, &ack).await.is_err() {
                                break 'session;
                            }
                        }
                    }
                }
            }
        }
    }
    eprintln!("remote: ws closed device={}", device.id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn now() -> DateTime<Utc> {
        // Pairing codes live on `Instant::now()` (monotonic), while device tokens use the
        // caller-supplied UTC instant. Tests pair against the live clock; device expiry is
        // then exercised relative to the moment the token was issued.
        Utc.timestamp_opt(Utc::now().timestamp(), 0).unwrap()
    }

    fn enabled_config() -> RemoteConfig {
        RemoteConfig {
            enabled: true,
            port: 8790,
            bind: Ipv4Addr::LOCALHOST,
            token_ttl_secs: 3600,
            pairing_ttl_secs: 120,
            max_devices: 2,
        }
    }

    #[test]
    fn tv_urls_always_use_direct_lan_ip_and_never_a_hostname_or_local_alias() {
        // The phone must advertise a numeric LAN URL that works without mDNS,
        // `.local` or router/NetBIOS name resolution.
        let (tv_url, tv_ip_url) = tv_urls(true, Some("192.168.178.53"), 8791);
        assert_eq!(tv_url.as_deref(), Some("http://192.168.178.53:8791/tv"));
        assert_eq!(tv_ip_url.as_deref(), Some("http://192.168.178.53:8791/tv"));
        assert!(!tv_url.as_deref().unwrap().contains(".local"));
        assert!(!tv_url.as_deref().unwrap().contains("koro4e"));

        // No LAN / no IP -> no advertised TV address (never localhost or a name).
        assert_eq!(tv_urls(false, Some("192.168.178.53"), 8791), (None, None));
        assert_eq!(tv_urls(true, None, 8791), (None, None));

        // Changing DHCP address changes the advertised URL; no stale alias cache.
        let (moved, _) = tv_urls(true, Some("192.168.178.77"), 8791);
        assert_eq!(moved.as_deref(), Some("http://192.168.178.77:8791/tv"));
    }

    fn player_state() -> PlayerState {
        PlayerState {
            title: Some("Р’Рѕ РІСЃРµ С‚СЏР¶РєРёРµ".into()),
            subtitle: Some("S01E02 В· РљРѕС‚ РІ РјРµС€РєРµ".into()),
            playing: true,
            position: 312.5,
            duration: 2820.0,
            updated_at: None,
        }
    }

    // ---- crypto: standard test vectors -----------------------------------

    #[test]
    fn sha256_matches_fips_vectors() {
        assert_eq!(hex(&sha256(b"")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(hex(&sha256(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        // Multi-block input (448 bits is the padding boundary).
        assert_eq!(hex(&sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
        // One million 'a' characters (FIPS 180-4 / NIST CAVP vector).
        let million = vec![b'a'; 1_000_000];
        assert_eq!(hex(&sha256(&million)), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    }

    #[test]
    fn sha1_matches_fips_vectors() {
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(hex(&sha1(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(hex(&sha1(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")), "84983e441c3bd26ebaae4aa1f95129e5e54670f1");
        let million = vec![b'a'; 1_000_000];
        assert_eq!(hex(&sha1(&million)), "34aa973cd4c4daa4f61eeb2bdbad27316534016f");
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64(&[0xfb, 0xff]), "+/8=");
        assert_eq!(base64url_nopad(&[0xfb, 0xff, 0xfe]), "-__-");
        // 32 random bytes -> 43 chars of base64url, no padding.
        let token = base64url_nopad(&random_bytes(32).unwrap());
        assert_eq!(token.len(), 43);
        assert!(token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(random_bytes(32).unwrap(), random_bytes(32).unwrap());
    }

    #[test]
    fn ws_accept_key_matches_rfc6455_example() {
        // RFC 6455 section 1.3 example.
        assert_eq!(ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        // Trailing spaces of the header value are ignored.
        assert_eq!(ws_accept_key(" dGhlIHNhbXBsZSBub25jZQ== "), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        // Second published example (draft-ietf-hybi-thewebsocketprotocol-10 / RFC 6455 handshake test suites).
        assert_eq!(ws_accept_key("x3JJHMbDL1EzLkh9GBhXDw=="), "HSmrc0sMlYUkAGmm5OPpG2HaGWk=");
    }

    #[test]
    fn constant_time_eq_compares_content_only() {
        assert!(constant_time_eq(b"482913", b"482913"));
        assert!(!constant_time_eq(b"482913", b"482914"));
        assert!(!constant_time_eq(b"482913", b"48291"));
        assert!(constant_time_eq(b"", b""));
    }

    // ---- configuration / default-off ---------------------------------------

    #[test]
    fn disabled_config_creates_no_codes_devices_or_states() {
        let hub = RemoteHub::disabled();
        assert!(!hub.enabled());
        assert!(hub.begin_pairing().is_err(), "pairing is refused while disabled");
        assert!(hub.pair("123456", "phone", "192.168.1.9".parse().unwrap(), now()).is_err());
        assert!(hub.authenticate("a".repeat(43).as_str(), now()).is_none());
        assert!(hub.set_state(player_state(), now()).is_err());
        let status = hub.status();
        assert_eq!(status["enabled"], false);
        assert_eq!(status["port"], Value::Null);
        assert_eq!(status["devices"], json!([]));
        assert_eq!(status["pairing"], Value::Null);
        // The command queue stays empty; nothing to poll.
        let (items, latest) = hub.commands_after(0);
        assert!(items.is_empty() && latest == 0);
    }

    #[test]
    fn only_truthy_enable_value_and_private_binds_are_accepted() {
        for value in ["1", "true", "TRUE", "yes", "on"] {
            assert!(truthy(Some(value.to_owned())), "{value}");
        }
        for value in ["", "0", "false", "no", "off", "maybe"] {
            assert!(!truthy(Some(value.to_owned())), "{value:?}");
        }
        assert!(!truthy(None));
        // RFC1918, loopback, link-local and unspecified are allowed; public addresses are not.
        for allowed in ["0.0.0.0", "127.0.0.1", "10.1.2.3", "172.16.5.4", "192.168.1.10", "169.254.10.20"] {
            assert!(bind_address_allowed(allowed.parse().unwrap()), "{allowed}");
        }
        for public in ["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "203.0.113.5"] {
            assert!(!bind_address_allowed(public.parse().unwrap()), "{public}");
        }
        assert!(!RemoteConfig::default().enabled);
        assert_eq!(RemoteConfig::default().port, DEFAULT_PORT);
        assert_eq!(RemoteConfig::default().bind, Ipv4Addr::UNSPECIFIED);
        assert_eq!(RemoteConfig::default().token_ttl_secs, 86_400);
        assert_eq!(RemoteConfig::default().pairing_ttl_secs, 120);
    }

    // ---- pairing / devices -------------------------------------------------

    #[test]
    fn pairing_code_is_six_digits_one_time_and_expires() {
        let hub = RemoteHub::new(enabled_config());
        let info = hub.begin_pairing().unwrap();
        assert_eq!(info.code.len(), 6);
        assert!(info.code.chars().all(|c| c.is_ascii_digit()));
        assert!(info.code.parse::<u32>().unwrap() >= 100_000);
        assert_eq!(info.expires_in, 120);
        assert!(info.pair_url.ends_with(":8790/remote"));
        assert_eq!(info.remaining_slots, 2);
        assert!(!info.lan_url, "a loopback-only listener does not advertise a LAN address");
        assert!(info.pair_url.starts_with("http://127.0.0.1:"));

        let peer: IpAddr = "192.168.1.42".parse().unwrap();
        // Wrong code does not consume the real one.
        assert_eq!(hub.pair("000000", "phone", peer, now()), Err(PairError::Invalid));
        assert!(hub.status()["pairing"]["active"].as_bool().unwrap());
        // Spaces around/inside the typed code are tolerated.
        let grant = hub.pair(" 123 456 ".replace("123 456", &info.code).as_str(), "  Pixel 8  ", peer, now()).unwrap();
        assert!(grant.ok);
        assert_eq!(grant.device_name, "Pixel 8");
        assert!(grant.device_id.starts_with("d_"));
        assert_eq!(grant.ws_path, "/remote/ws");
        assert_eq!(grant.expires_in, 3600);
        assert!(grant.token.len() >= 40);
        // A different device gets a different token and id.
        let info2 = hub.begin_pairing().unwrap();
        let grant2 = hub.pair(&info2.code, "", "192.168.1.43".parse().unwrap(), now()).unwrap();
        assert_ne!(grant.token, grant2.token);
        assert_ne!(grant.device_id, grant2.device_id);
        assert_eq!(grant2.device_name, "Пульт", "empty name gets a default");
        // One-time: the first code cannot be reused even after a new code was issued.
        assert_eq!(hub.pair(&info.code, "again", peer, now()), Err(PairError::Invalid));
        // Two devices fill max_devices=2: the host is told about the limit
        // before a new code is even issued (and no code is left hanging).
        let error = hub.begin_pairing().unwrap_err();
        assert!(error.contains("device limit"), "{error}");
        assert_eq!(hub.status()["pairing"], Value::Null);
        assert_eq!(hub.status()["devices"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn pairing_code_expires_and_the_device_limit_is_reported() {
        let mut config = enabled_config();
        config.pairing_ttl_secs = 0; // expires immediately
        let hub = RemoteHub::new(config);
        let info = hub.begin_pairing().unwrap();
        assert_eq!(info.expires_in, 0);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(hub.pair(&info.code, "phone", "10.0.0.5".parse().unwrap(), now()), Err(PairError::Invalid));

        // Two devices fill the limit; begin_pairing refuses until one is revoked.
        let hub = RemoteHub::new(enabled_config());
        for n in 0..2 {
            let info = hub.begin_pairing().unwrap();
            hub.pair(&info.code, &format!("phone {n}"), "10.0.0.5".parse().unwrap(), now()).unwrap();
        }
        let error = hub.begin_pairing().unwrap_err();
        assert!(error.contains("device limit"), "{error}");
        let status = hub.status();
        assert_eq!(status["devices"].as_array().unwrap().len(), 2);
        assert_eq!(status["pairing"], Value::Null);
        // No secrets in the status payload.
        let status_text = status.to_string();
        assert!(!status_text.contains("token"), "{status_text}");
    }

    #[test]
    fn failed_pair_attempts_are_rate_limited_per_peer() {
        let hub = RemoteHub::new(enabled_config());
        let info = hub.begin_pairing().unwrap();
        let attacker: IpAddr = "192.168.1.99".parse().unwrap();
        for _ in 0..PAIR_ATTEMPTS_PER_WINDOW {
            assert_eq!(hub.pair("111111", "x", attacker, now()), Err(PairError::Invalid));
        }
        // Even the correct code is refused from the rate-limited peer...
        assert_eq!(hub.pair(&info.code, "x", attacker, now()), Err(PairError::RateLimited));
        // ...while another peer can still pair.
        let ok = hub.pair(&info.code, "ok", "192.168.1.7".parse().unwrap(), now()).unwrap();
        assert!(ok.ok);
    }

    #[test]
    fn fresh_phone_pairs_with_the_unclaimed_tv_code_and_owns_that_tv() {
        let hub = RemoteHub::new(enabled_config());
        let tv = hub.cast_hub().register_receiver(Some("РўРµР»РµРІРёР·РѕСЂ"), None, now()).unwrap();
        let tv_id = tv.id.clone();
        let tv_code = tv.code.clone();
        let peer: IpAddr = "192.168.1.20".parse().unwrap();
        // No host pairing code exists: the 6-digit code shown on the waiting TV is enough.
        let grant = hub.pair(&tv_code, "РќРѕРІС‹Р№ С‚РµР»РµС„РѕРЅ", peer, now()).unwrap();
        assert!(grant.ok);
        let device = hub.authenticate(&grant.token, now()).unwrap();
        let receivers = hub.cast_hub().list_receivers(Some(&device.id));
        assert_eq!(receivers[0]["id"], tv_id);
        assert_eq!(receivers[0]["claimed"], true);
        assert_eq!(receivers[0]["mine"], true);
        // A TV that already has an owner cannot be paired with again by its code.
        let devices_before = hub.status()["devices"].as_array().unwrap().len();
        let other: IpAddr = "192.168.1.21".parse().unwrap();
        assert_eq!(hub.pair(&tv_code, "Р§СѓР¶РѕР№", other, now()), Err(PairError::Invalid));
        assert_eq!(hub.status()["devices"].as_array().unwrap().len(), devices_before);
        // The original owner keeps the TV and can still drive it.
        let owned = hub.cast_hub().list_receivers(Some(&grant.device_id));
        assert_eq!(owned[0]["id"], tv_id);
        assert_eq!(owned[0]["mine"], true);
        assert_eq!(owned[0]["claimed"], true);
    }

    #[test]
    fn tokens_authenticate_expire_and_are_revoked() {
        let hub = RemoteHub::new(enabled_config());
        let info = hub.begin_pairing().unwrap();
        let grant = hub.pair(&info.code, "phone", "10.0.0.2".parse().unwrap(), now()).unwrap();
        // The stored hash is not the token; the raw token is never held.
        let digest = sha256(grant.token.as_bytes());
        assert_ne!(hex(&digest), grant.token);

        let device = hub.authenticate(&grant.token, now() + chrono::Duration::seconds(10)).unwrap();
        assert_eq!(device.id, grant.device_id);
        assert!(hub.authenticate("wrong-token", now()).is_none());
        assert!(hub.authenticate("", now()).is_none());
        // Tampered token with the same length fails.
        let mut tampered = grant.token.clone();
        tampered.push('x');
        tampered.remove(0);
        assert!(hub.authenticate(&tampered, now()).is_none());
        // Expired (ttl=3600).
        assert!(hub.authenticate(&grant.token, now() + chrono::Duration::seconds(3601)).is_none());
        // Expired device is gone from status and pairing slots are free again.
        assert_eq!(hub.status()["devices"], json!([]));

        // Revoke while alive.
        let grant2 = hub.pair(&hub.begin_pairing().unwrap().code, "phone2", "10.0.0.2".parse().unwrap(), now()).unwrap();
        assert!(hub.authenticate(&grant2.token, now()).is_some());
        assert!(hub.revoke_device(&grant2.device_id));
        assert!(!hub.revoke_device(&grant2.device_id), "second revoke is a no-op");
        assert!(hub.authenticate(&grant2.token, now()).is_none());
        // Revoke all.
        let a = hub.pair(&hub.begin_pairing().unwrap().code, "a", "10.0.0.2".parse().unwrap(), now()).unwrap();
        let b = hub.pair(&hub.begin_pairing().unwrap().code, "b", "10.0.0.3".parse().unwrap(), now()).unwrap();
        assert_eq!(hub.revoke_all(), 2);
        assert!(hub.authenticate(&a.token, now()).is_none());
        assert!(hub.authenticate(&b.token, now()).is_none());
    }

    // ---- commands ----------------------------------------------------------

    #[test]
    fn command_validation_accepts_only_transport_actions_with_sane_arguments() {
        let hub = RemoteHub::new(enabled_config());
        let grant = hub.pair(&hub.begin_pairing().unwrap().code, "phone", "10.0.0.2".parse().unwrap(), now()).unwrap();
        let device = hub.authenticate(&grant.token, now()).unwrap();
        // State with duration 2820s is needed for seek bounds.
        hub.set_state(player_state(), now()).unwrap();

        for action in [
            "play", "pause", "toggle", "next", "prev", "stop",
            "nav_up", "nav_down", "nav_left", "nav_right", "nav_ok", "nav_back", "nav_home",
        ] {
            let record = hub.build_command(&device, action, None, None, now()).unwrap();
            assert_eq!(record.action, action);
            assert!(record.position.is_none() && record.delta.is_none());
            // Arguments on argument-less actions are rejected.
            assert!(hub.build_command(&device, action, Some(5.0), None, now()).is_err());
            assert!(hub.build_command(&device, action, None, Some(5.0), now()).is_err());
        }
        // Unknown actions, including anything trying to reach the catalog.
        for bad in ["", "open", "browse", "catalog", "reset", "PLAY", "play;drop", "eval", "nav_enter", "NAV_UP", "nav_"] {
            assert!(hub.build_command(&device, bad, None, None, now()).is_err(), "{bad:?}");
        }
        // seek: absolute, finite, >= 0, clamped to duration and not beyond it.
        let seek = hub.build_command(&device, "seek", Some(120.5), None, now()).unwrap();
        assert_eq!(seek.position, Some(120.5));
        let beyond = hub.build_command(&device, "seek", Some(999_999.0), None, now()).unwrap();
        assert_eq!(beyond.position, Some(2820.0), "position is clamped to the video duration");
        assert!(hub.build_command(&device, "seek", None, None, now()).is_err(), "seek needs a position");
        assert!(hub.build_command(&device, "seek", Some(-1.0), None, now()).is_err());
        assert!(hub.build_command(&device, "seek", Some(f64::NAN), None, now()).is_err());
        assert!(hub.build_command(&device, "seek", Some(f64::INFINITY), None, now()).is_err());
        // seek_by: relative within В±300s, non-zero.
        let back = hub.build_command(&device, "seek_by", None, Some(-10.0), now()).unwrap();
        assert_eq!(back.delta, Some(-10.0));
        assert!(hub.build_command(&device, "seek_by", None, Some(300.0), now()).is_ok());
        assert!(hub.build_command(&device, "seek_by", None, Some(300.5), now()).is_err());
        assert!(hub.build_command(&device, "seek_by", None, Some(0.0), now()).is_err());
        assert!(hub.build_command(&device, "seek_by", None, None, now()).is_err());
        assert!(hub.build_command(&device, "seek_by", Some(10.0), None, now()).is_err());
    }

    #[tokio::test]
    async fn commands_are_sequenced_bounded_and_wake_the_host_long_poll() {
        let hub = Arc::new(RemoteHub::new(enabled_config()));
        let grant = hub.pair(&hub.begin_pairing().unwrap().code, "phone", "10.0.0.2".parse().unwrap(), now()).unwrap();
        let device = hub.authenticate(&grant.token, now()).unwrap();

        // Nothing queued: a non-blocking poll returns immediately with the latest seq.
        let (items, latest) = hub.wait_commands(0, false, Duration::from_secs(5)).await;
        assert!(items.is_empty() && latest == 0);

        // Long-poll wakes as soon as a command is pushed.
        let waiter = {
            let hub = Arc::clone(&hub);
            tokio::spawn(async move { hub.wait_commands(0, true, Duration::from_secs(5)).await })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        let seq1 = hub.push_command(hub.build_command(&device, "toggle", None, None, now()).unwrap()).unwrap();
        assert_eq!(seq1, 1);
        let (items, latest) = waiter.await.unwrap();
        assert_eq!(latest, 1);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].seq, 1);
        assert_eq!(items[0].action, "toggle");
        assert_eq!(items[0].device_id, grant.device_id);
        assert_eq!(items[0].device_name, "phone");

        let seq2 = hub.push_command(hub.build_command(&device, "seek_by", None, Some(10.0), now()).unwrap()).unwrap();
        assert_eq!(seq2, 2);
        // after=1 returns only the newer command; after=2 returns nothing.
        let (items, latest) = hub.commands_after(1);
        assert_eq!(latest, 2);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].seq, 2);
        assert_eq!(items[0].delta, Some(10.0));
        let (items, _) = hub.wait_commands(2, true, Duration::from_millis(60)).await;
        assert!(items.is_empty(), "an up-to-date host waits, then gets an empty list on timeout");

        // Queue is bounded: only the newest 256 commands are kept.
        for _ in 0..300 {
            hub.push_command(hub.build_command(&device, "pause", None, None, now()).unwrap()).unwrap();
        }
        let (items, latest) = hub.commands_after(0);
        assert_eq!(latest, 302);
        assert_eq!(items.len(), COMMAND_QUEUE_CAPACITY);
        assert_eq!(items.first().unwrap().seq, 302 - COMMAND_QUEUE_CAPACITY as u64 + 1);
        assert_eq!(items.last().unwrap().seq, 302);

        // A revoked device cannot queue commands any more.
        hub.revoke_device(&grant.device_id);
        assert!(hub.push_command(hub.build_command(&device, "play", None, None, now()).unwrap()).is_err());
    }

    #[test]
    fn rejected_state_updates_do_not_consume_the_rate_limit() {
        let hub = RemoteHub::new(enabled_config());
        // A storm of invalid posts (bad types are rejected by the HTTP layer before
        // reaching the hub; these are the semantic ones the hub rejects itself).
        for _ in 0..10 {
            assert!(hub.set_state(PlayerState { playing: true, position: -1.0, duration: 100.0, title: None, subtitle: None, updated_at: None }, now()).is_err());
            assert!(hub.set_state(PlayerState { title: Some("bad\ncontrol".into()), ..player_state() }, now()).is_err());
            assert!(hub.set_state(PlayerState { position: 500.0, duration: 10.0, ..player_state() }, now()).is_err());
        }
        // Only accepted updates count: the first valid post right after the storm succeeds.
        let stored = hub.set_state(player_state(), now()).unwrap();
        assert_eq!(stored["title"], "Р’Рѕ РІСЃРµ С‚СЏР¶РєРёРµ");
        // The next one within 250 ms is limited (regardless of whether it is valid or not).
        assert!(hub.set_state(player_state(), now()).unwrap_err().contains("4 per second"));
        // After the window a new update is accepted again.
        std::thread::sleep(Duration::from_millis(270));
        assert!(hub.set_state(player_state(), now()).is_ok());
    }

    #[test]
    fn state_is_validated_sanitized_and_broadcast() {
        let hub = RemoteHub::new(enabled_config());
        assert!(hub.set_state(PlayerState { position: -1.0, ..player_state() }, now()).is_err());
        assert!(hub.set_state(PlayerState { duration: f64::NAN, ..player_state() }, now()).is_err());
        assert!(hub.set_state(PlayerState { position: 10.0, duration: 5.0, ..player_state() }, now()).is_err(), "position past duration");
        assert!(hub.set_state(PlayerState { title: Some("bad\ncontrol".into()), ..player_state() }, now()).is_err());
        assert!(hub.set_state(PlayerState { title: Some("x".repeat(201)), ..player_state() }, now()).is_err());

        let mut rx = hub.subscribe_state();
        let stored = hub.set_state(PlayerState { title: Some("  Р’Рѕ РІСЃРµ С‚СЏР¶РєРёРµ  ".into()), subtitle: None, ..player_state() }, now()).unwrap();
        assert_eq!(stored["type"], "state");
        assert_eq!(stored["title"], "Р’Рѕ РІСЃРµ С‚СЏР¶РєРёРµ", "trimmed");
        assert_eq!(stored["subtitle"], Value::Null);
        assert_eq!(stored["playing"], true);
        assert_eq!(stored["position"], 312.5);
        assert_eq!(stored["duration"], 2820.0);
        assert_eq!(stored["updated_at"], now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
        let received = rx.try_recv().unwrap();
        assert_eq!(received, stored, "subscribers receive the same frame");

        // Rate limit: an immediate second update within 250ms is refused...
        let limited = hub.set_state(player_state(), now()).unwrap_err();
        assert!(limited.contains("4 per second"), "{limited}");
        assert!(hub.status()["player_active"].as_bool().unwrap());
        // ...and a new subscriber immediately gets the current state.
        assert_eq!(hub.current_state_frame(), stored);

        // Clearing state sends an idle frame and empties the current state.
        assert!(hub.clear_state());
        assert!(!hub.clear_state(), "second clear is a no-op");
        let idle = rx.try_recv().unwrap();
        assert_eq!(idle["idle"], true);
        assert_eq!(idle["title"], Value::Null);
        assert_eq!(idle["playing"], false);
        assert_eq!(hub.current_state_frame()["idle"], true);
    }

    // ---- LAN listener over real loopback sockets (raw TCP, no browser) -----

    async fn http_exchange(address: SocketAddr, request: &str) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let read = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf))
                .await
                .expect("response in time")
                .unwrap_or(0);
            if read == 0 {
                break;
            }
            response.extend_from_slice(&buf[..read]);
        }
        let text = String::from_utf8_lossy(&response).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
        let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        (status, head.to_owned(), body.to_owned())
    }

    fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![0x80 | opcode];
        let mask = [0x37u8, 0xfa, 0x21, 0x3d];
        if payload.len() < 126 {
            out.push(0x80 | payload.len() as u8);
        } else {
            out.push(0x80 | 126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        out
    }

    /// Reads one unmasked server frame (text/ping/close) from the socket.
    async fn read_server_frame(
        stream: &mut tokio::net::TcpStream,
        pending: &mut Vec<u8>,
    ) -> Option<(u8, Vec<u8>)> {
        loop {
            if pending.len() >= 2 {
                let opcode = pending[0] & 0x0f;
                let len = pending[1] as usize & 0x7f;
                let (offset, len) = if len == 126 {
                    if pending.len() < 4 { (2, 0) } else { (4, u16::from_be_bytes([pending[2], pending[3]]) as usize) }
                } else if len == 127 {
                    if pending.len() < 10 { (2, 0) } else {
                        let mut raw = [0u8; 8];
                        raw.copy_from_slice(&pending[2..10]);
                        (10, u64::from_be_bytes(raw) as usize)
                    }
                } else {
                    (2, len)
                };
                if offset != 2 || pending.len() >= 2 + len + (if pending[1] & 0x7f == 126 { 2 } else { 0 }) {
                    let total = offset + len;
                    if pending.len() >= total {
                        let payload = pending[offset..total].to_vec();
                        pending.drain(..total);
                        return Some((opcode, payload));
                    }
                }
            }
            let mut buf = [0u8; 4096];
            let read = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf)).await.ok()?.ok()?;
            if read == 0 {
                return None;
            }
            pending.extend_from_slice(&buf[..read]);
        }
    }

    #[tokio::test]
    async fn lan_listener_serves_only_the_remote_page_and_pairs_over_loopback() {
        let config = RemoteConfig { enabled: true, port: 0, bind: Ipv4Addr::LOCALHOST, ..RemoteConfig::default() };
        let (hub, bound, handle) = start(config).await.unwrap();
        assert_ne!(bound.port(), 0);
        assert!(bound.ip().is_loopback(), "the test listener binds loopback only");
        assert_eq!(hub.config().port, bound.port());
        let info = hub.begin_pairing().unwrap();
        assert!(info.pair_url.ends_with(&format!(":{}/remote", bound.port())), "{}", info.pair_url);

        // Only the remote page / health / pairing are reachable on the LAN port.
        let (status, head, body) = http_exchange(bound, "GET /remote HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 200);
        assert!(head.contains("text/html; charset=utf-8"), "{head}");
        assert!(head.to_ascii_lowercase().contains("content-security-policy"), "{head}");
        assert!(body.contains("Пульт") && body.contains("/remote/api/pair") && !body.contains("http://cdn"), "page is self-contained");
        for path in ["/", "/api/health", "/api/catalog", "/api/titles/x", "/api/play/x", "/remote/../api/catalog", "/remote/ws/extra"] {
            let (status, _, _) = http_exchange(bound, &format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).await;
            assert_eq!(status, 404, "{path} must not be reachable on the LAN listener");
        }
        // Wrong method on any known route -> 405 with the methods that route accepts.
        let (status, head, _) = http_exchange(bound, "GET /remote/api/pair HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 405);
        assert!(head.contains("Allow: POST"), "{head}");
        for (request, allow) in [
            ("POST /remote/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n", "GET"),
            ("POST /favicon.ico HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n", "GET"),
            ("POST /remote HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n", "GET"),
            ("DELETE /remote/api/pair HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n", "POST"),
        ] {
            let (status, head, body) = http_exchange(bound, request).await;
            assert_eq!(status, 405, "{request}: {body}");
            assert!(head.contains(&format!("Allow: {allow}")), "{request}: {head}");
        }
        // GET /remote/ws without the Upgrade headers is the right method with a bad handshake -> 400.
        let (status, _, _) = http_exchange(bound, "GET /remote/ws?token=whatever HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 400);
        // Unknown paths are still 404 (not 405): the listener only knows the remote surface.
        for path in ["/remote/api/status", "/api/health", "/remote/ws/extra"] {
            let (status, _, _) = http_exchange(bound, &format!("POST {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).await;
            assert_eq!(status, 404, "POST {path}");
        }
        assert_eq!(allowed_methods("/remote/health"), Some("GET"));
        assert_eq!(allowed_methods("/remote/api/pair"), Some("POST"));
        assert_eq!(allowed_methods("/api/health"), None);
        // ---- pairing over HTTP: wrong code 401, then the real code once.
        let wrong = "POST /remote/api/pair HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 44\r\nConnection: close\r\n\r\n{\"code\":\"000000\",\"name\":\"Pixel 8\"}          ";
        let (status, _, body) = http_exchange(bound, &wrong[..wrong.find("\r\n\r\n").unwrap() + 4 + 44]).await;
        assert_eq!(status, 401, "{body}");
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["error"], "code is invalid or expired");
        let payload = json!({"code": info.code, "name": "Pixel 8"}).to_string();
        let request = format!("POST /remote/api/pair HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len());
        let (status, _, body) = http_exchange(bound, &request).await;
        assert_eq!(status, 200, "{body}");
        let grant: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(grant["ok"], true);
        assert_eq!(grant["device_name"], "Pixel 8");
        assert_eq!(grant["device_id"].as_str().unwrap().len(), 14);
        assert_eq!(grant["ws_path"], "/remote/ws");
        let token = grant["token"].as_str().unwrap().to_owned();
        assert!(token.len() >= 43);
        // The same code a second time -> 401.
        let (status, _, _) = http_exchange(bound, &request).await;
        assert_eq!(status, 401);
        // No token appears in the LAN health endpoint.
        let (status, _, body) = http_exchange(bound, "GET /remote/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 200);
        assert!(!body.contains(&token) && !body.contains("token"), "{body}");
        handle.abort();
    }

    #[tokio::test]
    async fn websocket_session_pairs_authorizes_commands_broadcasts_state_and_revokes() {
        let config = RemoteConfig { enabled: true, port: 0, bind: Ipv4Addr::LOCALHOST, ..RemoteConfig::default() };
        let (hub, bound, handle) = start(config).await.unwrap();
        let info = hub.begin_pairing().unwrap();
        let grant = hub.pair(&info.code, "Pixel 8", "192.168.1.50".parse().unwrap(), now()).unwrap();
        let host = format!("127.0.0.1:{}", bound.port());
        let key = "dGhlIHNhbXBsZSBub25jZQ==";
        let upgrade = |token: &str, extra: &str| format!(
            "GET /remote/ws?token={token} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n{extra}\r\n"
        );

        // --- handshake rejections: bad token -> 401, bad origin -> 400, missing upgrade -> 400
        let (status, _, _) = http_exchange(bound, &upgrade("not-a-real-token-but-long-enough-0000000000", "")).await;
        assert_eq!(status, 401);
        let (status, head, body) = http_exchange(bound, &upgrade(&grant.token, "Origin: http://evil.example\r\n")).await;
        assert_eq!(status, 400, "{body}");
        assert!(!head.contains("101"));
        let (status, _, _) = http_exchange(bound, &format!("GET /remote/ws?token={} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n", grant.token)).await;
        assert_eq!(status, 400, "plain GET without Upgrade headers is not a websocket");

        // --- real upgrade
        let mut stream = tokio::net::TcpStream::connect(bound).await.unwrap();
        stream.write_all(upgrade(&grant.token, &format!("Origin: http://{host}\r\n")).as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                raw.drain(..pos + 4);
                break;
            }
            let read = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf)).await.unwrap().unwrap();
            assert!(read > 0, "handshake response");
            raw.extend_from_slice(&buf[..read]);
        }
        let (opcode, payload) = read_server_frame(&mut stream, &mut raw).await.expect("hello frame");
        assert_eq!(opcode, 1);
        let hello: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["device_id"], grant.device_id);
        assert_eq!(hello["actions"], json!(ACTIONS));
        // Immediately after hello the current (idle) state arrives.
        let (opcode, payload) = read_server_frame(&mut stream, &mut raw).await.expect("state frame");
        assert_eq!(opcode, 1);
        let initial: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(initial["type"], "state");
        assert_eq!(initial["idle"], true);

        // --- host publishes state; the socket receives it.
        let now_utc = Utc::now();
        let stored = hub.set_state(player_state(), now_utc).unwrap();
        let (_, payload) = read_server_frame(&mut stream, &mut raw).await.expect("broadcast state");
        let frame: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(frame["type"], "state");
        assert_eq!(frame["title"], "Р’Рѕ РІСЃРµ С‚СЏР¶РєРёРµ");
        assert_eq!(frame["playing"], true);
        assert_eq!(frame["position"], 312.5);
        assert_eq!(stored["type"], "state");

        // --- remote sends a valid command: ack + command visible to the host queue.
        let command = json!({"type": "command", "action": "seek_by", "delta": 10, "seq": 7}).to_string();
        stream.write_all(&client_frame(0x1, command.as_bytes())).await.unwrap();
        let (_, payload) = read_server_frame(&mut stream, &mut raw).await.expect("ack");
        let ack: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(ack["type"], "ack");
        assert_eq!(ack["seq"], 7);
        assert_eq!(ack["ok"], true);
        assert_eq!(ack["command_seq"], 1);
        let (items, latest) = hub.commands_after(0);
        assert_eq!(latest, 1);
        assert_eq!(items[0].action, "seek_by");
        assert_eq!(items[0].delta, Some(10.0));
        assert_eq!(items[0].device_id, grant.device_id);
        // Invalid commands get ok:false acks and never reach the host queue.
        for (payload, needle) in [(json!({"type": "command", "action": "catalog", "seq": 8}), "unknown action"), (json!({"type": "command", "action": "seek", "seq": 9}), "needs a numeric"), (json!({"type": "ping"}), "pong")] {
            stream.write_all(&client_frame(0x1, payload.to_string().as_bytes())).await.unwrap();
            let (_, payload) = read_server_frame(&mut stream, &mut raw).await.expect("ack/error");
            let reply: Value = serde_json::from_slice(&payload).unwrap();
            if payload_str_contains(&reply, needle) { continue; }
            assert_eq!(reply["ok"], false, "{reply}");
        }
        assert_eq!(hub.commands_after(0).0.len(), 1, "invalid commands are not queued");
        // Ping frame from the client -> pong frame from the server.
        stream.write_all(&client_frame(0x9, b"hi")).await.unwrap();
        let (opcode, payload) = read_server_frame(&mut stream, &mut raw).await.expect("pong");
        assert_eq!(opcode, 0xa);
        assert_eq!(payload, b"hi");

        // --- second socket is rejected for an unknown token; revoking the first closes it.
        let (status, _, _) = http_exchange(bound, &upgrade("expired-or-invalid-0000000000000000000000000000", "")).await;
        assert_eq!(status, 401);
        assert!(hub.revoke_device(&grant.device_id));
        let (opcode, payload) = read_server_frame(&mut stream, &mut raw).await.expect("revoked frame");
        assert_eq!(opcode, 1);
        let revoked: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(revoked["type"], "revoked");
        // Followed by a close frame (4001) and the end of the stream.
        let (opcode, payload) = read_server_frame(&mut stream, &mut raw).await.expect("close frame");
        assert_eq!(opcode, 0x8);
        assert_eq!(u16::from_be_bytes([payload[0], payload[1]]), 4001);
        // The token can no longer open a socket.
        let (status, _, _) = http_exchange(bound, &upgrade(&grant.token, "")).await;
        assert_eq!(status, 401);
        handle.abort();
    }

    fn payload_str_contains(value: &Value, needle: &str) -> bool {
        match value {
            Value::String(text) => text.contains(needle),
            Value::Array(items) => items.iter().any(|item| payload_str_contains(item, needle)),
            Value::Object(map) => map.values().any(|item| payload_str_contains(item, needle)),
            _ => false,
        }
    }

    // ---- framing ------------------------------------------------------------

    fn masked_frame(opcode: u8, fin: bool, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
        let mut out = vec![(if fin { 0x80 } else { 0 }) | opcode];
        if payload.len() < 126 {
            out.push(0x80 | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            out.push(0x80 | 126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        } else {
            out.push(0x80 | 127);
            out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, byte)| byte ^ mask[i % 4]));
        out
    }

    #[test]
    fn frame_reader_handles_masked_text_ping_close_and_fragments() {
        let mut reader = FrameReader::default();
        let frame = masked_frame(0x1, true, b"hello", [0x12, 0x34, 0x56, 0x78]);
        // Byte-by-byte delivery must work (partial frames are buffered).
        for (index, byte) in frame.iter().enumerate() {
            reader.feed(&[*byte]);
            let message = reader.next_message().unwrap();
            if index + 1 == frame.len() {
                assert_eq!(message, Some(WsMessage::Text("hello".into())));
            } else {
                assert_eq!(message, None);
            }
        }
        // ping -> Ping with payload; pong -> Pong.
        reader.feed(&masked_frame(0x9, true, b"kadr", [1, 2, 3, 4]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Ping(b"kadr".to_vec())));
        reader.feed(&masked_frame(0xa, true, b"", [1, 2, 3, 4]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Pong));
        // close with status code.
        reader.feed(&masked_frame(0x8, true, &[0x0f, 0xa0], [9, 9, 9, 9]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Close(Some(4000))));

        // Fragmented text: "РџСЂРёРІРµС‚, " + "РјРёСЂ" in two frames, plus an interleaved ping.
        let mut reader = FrameReader::default();
        let first = "РџСЂРёРІРµС‚, ".as_bytes();
        reader.feed(&masked_frame(0x1, false, first, [7, 1, 2, 3]));
        assert_eq!(reader.next_message().unwrap(), None, "partial message waits for the continuation");
        reader.feed(&masked_frame(0x9, true, b"", [7, 1, 2, 3]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Ping(Vec::new())));
        reader.feed(&masked_frame(0x0, true, "РјРёСЂ".as_bytes(), [7, 1, 2, 3]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Text("РџСЂРёРІРµС‚, РјРёСЂ".into())));

        // 16-bit length payload (300 bytes).
        let big = vec![b'x'; 300];
        let mut reader = FrameReader::default();
        reader.feed(&masked_frame(0x1, true, &big, [5, 6, 7, 8]));
        assert_eq!(reader.next_message().unwrap(), Some(WsMessage::Text("x".repeat(300))));
    }

    #[test]
    fn frame_reader_rejects_protocol_violations_and_oversized_messages() {
        // Unmasked client frame.
        let mut reader = FrameReader::default();
        reader.feed(&unmasked_frame(0x1, b"hi"));
        assert_eq!(reader.next_message(), Err(FrameError::Protocol("client frames must be masked")));
        // Binary frames are not supported.
        let mut reader = FrameReader::default();
        reader.feed(&masked_frame(0x2, true, b"\x00\x01", [1, 2, 3, 4]));
        assert!(matches!(reader.next_message(), Err(FrameError::Protocol(_))));
        // A continuation without a start.
        let mut reader = FrameReader::default();
        reader.feed(&masked_frame(0x0, true, b"x", [1, 2, 3, 4]));
        assert_eq!(reader.next_message(), Err(FrameError::Protocol("unexpected continuation frame")));
        // Fragmented control frame.
        let mut reader = FrameReader::default();
        reader.feed(&masked_frame(0x9, false, b"", [1, 2, 3, 4]));
        assert_eq!(reader.next_message(), Err(FrameError::Protocol("fragmented control frame")));
        // Invalid UTF-8 in a text frame.
        let mut reader = FrameReader::default();
        reader.feed(&masked_frame(0x1, true, &[0xff, 0xfe], [1, 2, 3, 4]));
        assert!(matches!(reader.next_message(), Err(FrameError::Protocol(_))));
        // Oversized single frame (announced length beyond the limit).
        let mut reader = FrameReader::default();
        let mut frame = vec![0x81, 0x80 | 127];
        frame.extend_from_slice(&(MAX_WS_MESSAGE_BYTES as u64 + 1).to_be_bytes());
        frame.extend_from_slice(&[1, 2, 3, 4]);
        reader.feed(&frame);
        assert_eq!(reader.next_message(), Err(FrameError::TooLarge));
        // Oversized message split into fragments is rejected once it exceeds the limit.
        let mut reader = FrameReader::default();
        let part = vec![b'a'; 2000];
        reader.feed(&masked_frame(0x1, false, &part, [1, 2, 3, 4]));
        reader.feed(&masked_frame(0x0, false, &part, [1, 2, 3, 4]));
        assert_eq!(reader.next_message().unwrap(), None);
        reader.feed(&masked_frame(0x0, true, &part, [1, 2, 3, 4]));
        assert_eq!(reader.next_message(), Err(FrameError::TooLarge));
        // Unmasked_frame output: FIN+text, short length.
        assert_eq!(unmasked_frame(0x1, b"hi"), vec![0x81, 0x02, b'h', b'i']);
        assert_eq!(close_frame(1000), vec![0x88, 0x02, 0x03, 0xe8]);
    }

    #[tokio::test]
    async fn gateway_cast_auto_claim_requires_auth_and_respects_owner() {
        let config = RemoteConfig { enabled: true, port: 0, bind: Ipv4Addr::LOCALHOST, ..RemoteConfig::default() };
        let (hub, bound, handle) = start_with_gateway(config, Some(GatewayConfig { upstream_port: 9 })).await.unwrap();
        assert!(hub.gateway().is_some(), "gateway mode enabled");
        let grant = hub.cast_hub().register_receiver(Some("РљСѓС…РЅСЏ"), None, Utc::now()).unwrap();
        let path = format!("/api/cast/receivers/{}/auto-claim", grant.id);

        // No credentials -> 401 before any cast handling; the receiver stays unclaimed.
        let anonymous = format!("POST {path} HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let (status, _, _) = http_exchange(bound, &anonymous).await;
        assert_eq!(status, 401);
        assert_eq!(hub.cast_hub().receiver_info(&grant.id, None).unwrap()["claimed"], false);
        // Garbage bearer is not a paired controller either.
        let forged = format!("POST {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer not-a-real-token\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let (status, _, _) = http_exchange(bound, &forged).await;
        assert_eq!(status, 401);

        // A paired controller claims an unclaimed TV with an empty body.
        let pairing = hub.begin_pairing().unwrap();
        let first = hub.pair(&pairing.code, "Phone A", IpAddr::V4(Ipv4Addr::LOCALHOST), Utc::now()).unwrap();
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            first.token
        );
        let (status, _, body) = http_exchange(bound, &request).await;
        assert_eq!(status, 200, "{body}");
        let response: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(response["ok"], true);
        assert_eq!(response["gateway"], true);
        assert_eq!(response["enabled"], true);
        let receiver = &response["receiver"];
        assert_eq!(receiver["id"], grant.id);
        assert_eq!(receiver["claimed"], true);
        assert_eq!(receiver["mine"], true);
        assert_eq!(receiver["owner_name"], "Phone A");

        // Idempotent repeat by the same controller.
        let (status, _, body) = http_exchange(bound, &request).await;
        assert_eq!(status, 200, "{body}");
        let response: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(response["receiver"]["mine"], true);

        // A second paired controller cannot steal the TV and never learns its code.
        let pairing = hub.begin_pairing().unwrap();
        let second = hub.pair(&pairing.code, "Phone B", IpAddr::V4(Ipv4Addr::LOCALHOST), Utc::now()).unwrap();
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            second.token
        );
        let (status, _, body) = http_exchange(bound, &request).await;
        assert_eq!(status, 403, "{body}");
        let response: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(response["error"], "receiver is already linked to another controller");
        let info = hub.cast_hub().receiver_info(&grant.id, Some(&second.device_id)).unwrap();
        assert_eq!(info["claimed"], true);
        assert_eq!(info["mine"], false);
        assert_eq!(info["owner_name"], "Phone A");
        assert!(info["code"].is_null());

        // Unknown receiver with valid auth -> 404.
        let missing = "POST /api/cast/receivers/missing/auto-claim HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ".to_owned() + &first.token + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let (status, _, body) = http_exchange(bound, &missing).await;
        assert_eq!(status, 404, "{body}");
        let response: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(response["error"], "unknown receiver");

        // The owner still drives the receiver through the gateway: offline `play` is queued.
        let body = "{\"command\":\"play\"}";
        let command = format!(
            "POST /api/cast/receivers/{}/command HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            grant.id, first.token, body.len()
        );
        let (status, _, response_body) = http_exchange(bound, &command).await;
        assert_eq!(status, 200, "{response_body}");
        let response: Value = serde_json::from_str(&response_body).unwrap();
        assert_eq!(response["delivered"], false);
        assert_eq!(response["queued"], true);
        assert_eq!(response["pending_commands"], 1);
        assert_eq!(response["command"]["command"], "play");
        handle.abort();
    }
}
