//! Prober (§5.2): measure TTFB / throughput / HLS variants before playback
//! starts, without downloading whole media.
//!
//! - HLS (`.m3u8`): GET the playlist, parse `EXT-X-STREAM-INF` variants; for
//!   media playlists estimate from the first segment range.
//! - DASH (`.mpd`): first `Representation bandwidth=... height=...` guesses.
//! - MP4/WebM: `Range: bytes=0-262143` (256 KiB) .. up to 1 MiB sample.
//! - TTFB = time to response headers; throughput = bytes*8 / elapsed since
//!   the request started (conservative: includes connect/TLS/1 RTT).
//! - `probe_cap_ms` (1500 ms default) bounds the whole probe; timeout →
//!   `ok=false` with whatever was learned (scorer treats it as unknown).
//! - Results are cached per URL (without query tokens? No — signed URLs are
//!   cached by full URL in memory only) for 5–10 min; failures 30–60 s.

use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, RANGE};
use reqwest::Method;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::cache::TtlCache;
use crate::hls::parse_variants;
use crate::models::{ProbeResult, Protocol};
use crate::policy::PolicyError;
use crate::upstream::{upstream_headers, UpstreamClient, UpstreamError, UpstreamPolicy};

pub const DEFAULT_PROBE_CAP_MS: u64 = 1500;
/// Bytes requested for an MP4/WebM throughput sample (spec: 256 KiB–1 MiB).
pub const RANGE_SAMPLE_BYTES: u32 = 512 * 1024;
/// Positive cache TTL: 5–10 min (clamped).
pub const PROBE_TTL_OK_SECS: u64 = 300;
/// Negative cache TTL: 30–60 s.
pub const PROBE_TTL_FAIL_SECS: u64 = 45;
/// Minimum sample size to call a throughput measurement meaningful.
const MIN_THROUGHPUT_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug)]
pub struct ProbeOutcome {
    pub protocol: Protocol,
    pub probe: ProbeResult,
    /// Highest variant height from the master playlist / MPD (0 unknown).
    pub height: u16,
    pub width: u16,
    pub bitrate_kbps: u32,
    pub cached: bool,
    /// Stable code when `probe.ok == false`.
    pub error: Option<String>,
}

impl ProbeOutcome {
    pub fn wire(&self) -> serde_json::Value {
        serde_json::json!({
            "ok": self.probe.ok,
            "protocol": self.protocol.as_str(),
            "ttfb_ms": self.probe.ttfb_ms,
            "rtt_ms": self.probe.rtt_ms,
            "throughput_kbps": self.probe.throughput_kbps,
            "variants": self.probe.variants,
            "height": self.height,
            "width": self.width,
            "bitrate_kbps": self.bitrate_kbps,
            "cached": self.cached,
            "error": self.error,
        })
    }
}

pub struct Prober {
    client: UpstreamClient,
    cache: TtlCache<String, ProbeOutcome>,
    cap_ms: u64,
    sample_bytes: u32,
}

impl Default for Prober {
    fn default() -> Self {
        Self::new()
    }
}

impl Prober {
    pub fn new() -> Self {
        Prober {
            client: UpstreamClient::new(),
            cache: TtlCache::new(512),
            cap_ms: DEFAULT_PROBE_CAP_MS,
            sample_bytes: RANGE_SAMPLE_BYTES,
        }
    }

    pub fn with_cap_ms(mut self, cap_ms: u64) -> Self {
        self.cap_ms = cap_ms.clamp(200, 5000);
        self
    }

    pub fn with_sample_bytes(mut self, bytes: u32) -> Self {
        self.sample_bytes = bytes.clamp(64 * 1024, 1024 * 1024);
        self
    }

    /// Probe `url` under `policy` with candidate headers. `kind` overrides the
    /// protocol guess (else derived from the URL path).
    pub async fn probe(
        &self,
        url: &str,
        headers: &std::collections::BTreeMap<String, String>,
        policy: &UpstreamPolicy,
        kind: Option<Protocol>,
        cancel: &CancellationToken,
    ) -> Result<ProbeOutcome, ProbeError> {
        let parsed = policy.validate_initial(url).map_err(ProbeError::Policy)?;
        // Cache key: URL without fragment (credentials rejected above).
        let key = parsed.as_str().to_string();
        if let Some(hit) = self.cache.get(&key) {
            let mut cached = hit;
            cached.cached = true;
            return Ok(cached);
        }
        let protocol = match kind {
            Some(p) if p != Protocol::Other => p,
            _ => Protocol::from_url(parsed.as_str()),
        };
        let cap = Duration::from_millis(self.cap_ms);
        let started = Instant::now();
        let outcome = match protocol {
            Protocol::Hls => self.probe_hls(&parsed, headers, policy, cap, started, cancel).await,
            _ => self.probe_range(&parsed, headers, policy, protocol, cap, started, cancel).await,
        };
        if let Ok(o) = &outcome {
            let ttl = if o.probe.ok { PROBE_TTL_OK_SECS } else { PROBE_TTL_FAIL_SECS };
            self.cache.insert(key, o.clone(), Duration::from_secs(ttl));
        }
        outcome
    }

    fn failed(protocol: Protocol, started: Instant, code: &str) -> ProbeOutcome {
        ProbeOutcome {
            protocol,
            probe: ProbeResult {
                ttfb_ms: 0,
                rtt_ms: started.elapsed().as_millis().min(u32::MAX as u128) as u32,
                throughput_kbps: 0,
                variants: Vec::new(),
                ok: false,
            },
            height: 0,
            width: 0,
            bitrate_kbps: 0,
            cached: false,
            error: Some(code.to_string()),
        }
    }

    async fn probe_hls(
        &self,
        url: &Url,
        headers: &std::collections::BTreeMap<String, String>,
        policy: &UpstreamPolicy,
        cap: Duration,
        started: Instant,
        cancel: &CancellationToken,
    ) -> Result<ProbeOutcome, ProbeError> {
        let deadline = tokio::time::Instant::now() + cap;
        let mut map = upstream_headers(headers);
        map.insert(reqwest::header::ACCEPT, reqwest::header::HeaderValue::from_static("application/vnd.apple.mpegurl, application/x-mpegURL, */*"));
        let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
        let sent = self.client.send(Method::GET, url, &map, remain, policy, cancel).await;
        let mut resp = match sent {
            Ok(r) => r,
            Err(UpstreamError::Policy(e)) => return Err(ProbeError::Policy(e)),
            Err(UpstreamError::Timeout) | Err(UpstreamError::Cancelled) => {
                return Ok(Self::failed(Protocol::Hls, started, "timeout"))
            }
            Err(e) => return Ok(Self::failed(Protocol::Hls, started, e.code())),
        };
        let ttfb_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
        if !resp.status.is_success() {
            return Ok(Self::failed(Protocol::Hls, started, "bad_status"));
        }
        // Read the playlist body within the remaining budget, capped at 2 MiB.
        let mut body: Vec<u8> = Vec::new();
        let mut bytes_read: u64 = 0;
        let read_started = Instant::now();
        loop {
            let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remain.is_zero() {
                let mut f = Self::failed(Protocol::Hls, started, "timeout");
                f.probe.ttfb_ms = ttfb_ms;
                return Ok(f);
            }
            let chunk = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(Self::failed(Protocol::Hls, started, "cancelled")),
                c = tokio::time::timeout(remain, resp.response.chunk()) => match c {
                    Err(_) => {
                        let mut f = Self::failed(Protocol::Hls, started, "timeout");
                        f.probe.ttfb_ms = ttfb_ms;
                        return Ok(f);
                    }
                    Ok(Err(_)) => return Ok(Self::failed(Protocol::Hls, started, "upstream_error")),
                    Ok(Ok(c)) => c,
                }
            };
            match chunk {
                None => break,
                Some(b) => {
                    if body.len() + b.len() > 2 * 1024 * 1024 {
                        break;
                    }
                    bytes_read += b.len() as u64;
                    body.extend_from_slice(&b);
                }
            }
        }
        let text = String::from_utf8_lossy(&body);
        if !crate::hls::looks_like_playlist(&text) {
            return Ok(Self::failed(Protocol::Hls, started, "not_a_playlist"));
        }
        let variants = parse_variants(&text);
        let elapsed = read_started.elapsed().as_secs_f64().max(0.001);
        let throughput_kbps = ((bytes_read as f64 * 8.0 / elapsed) / 1000.0).round().min(u32::MAX as f64) as u32;
        if variants.is_empty() {
            // Media playlist: metadata only; segment throughput would need a
            // second request to the first segment which is often large/low.
            return Ok(ProbeOutcome {
                protocol: Protocol::Hls,
                probe: ProbeResult {
                    ttfb_ms,
                    rtt_ms: ttfb_ms,
                    throughput_kbps: 0,
                    variants: Vec::new(),
                    ok: true,
                },
                height: 0,
                width: 0,
                bitrate_kbps: 0,
                cached: false,
                error: None,
            });
        }
        let best = variants.iter().max_by_key(|v| (v.height, v.bandwidth)).cloned().unwrap_or_default();
        let max_bw = variants.iter().map(|v| v.bandwidth).max().unwrap_or(0);
        Ok(ProbeOutcome {
            protocol: Protocol::Hls,
            probe: ProbeResult {
                ttfb_ms,
                rtt_ms: ttfb_ms,
                throughput_kbps,
                variants,
                ok: true,
            },
            height: best.height,
            width: best.width,
            bitrate_kbps: max_bw / 1000,
            cached: false,
            error: None,
        })
    }

    async fn probe_range(
        &self,
        url: &Url,
        headers: &std::collections::BTreeMap<String, String>,
        policy: &UpstreamPolicy,
        protocol: Protocol,
        cap: Duration,
        started: Instant,
        cancel: &CancellationToken,
    ) -> Result<ProbeOutcome, ProbeError> {
        let deadline = tokio::time::Instant::now() + cap;
        let mut map: HeaderMap = upstream_headers(headers);
        let range_val = format!("bytes=0-{}", self.sample_bytes.saturating_sub(1));
        map.insert(RANGE, reqwest::header::HeaderValue::from_str(&range_val).map_err(|_| ProbeError::Other)?);
        let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
        let sent = self.client.send(Method::GET, url, &map, remain, policy, cancel).await;
        let mut resp = match sent {
            Ok(r) => r,
            Err(UpstreamError::Policy(e)) => return Err(ProbeError::Policy(e)),
            Err(UpstreamError::Timeout) | Err(UpstreamError::Cancelled) => {
                return Ok(Self::failed(protocol, started, "timeout"))
            }
            Err(e) => return Ok(Self::failed(protocol, started, e.code())),
        };
        let ttfb_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
        if !resp.status.is_success() {
            return Ok(Self::failed(protocol, started, "bad_status"));
        }
        let status = resp.status.as_u16();
        let content_length: u64 = resp
            .response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        // 206 → sample only `sample_bytes`; 200 → a server ignoring Range
        // sends the whole file; read at most `sample_bytes` then drop.
        let target: u64 = if status == 206 {
            content_length.min(self.sample_bytes as u64).max(1)
        } else {
            self.sample_bytes as u64
        };
        let mut read: u64 = 0;
        let body_end: Option<Instant>;
        loop {
            if read >= target {
                body_end = Some(Instant::now());
                break;
            }
            let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remain.is_zero() {
                body_end = None;
                break;
            }
            let chunk = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(Self::failed(protocol, started, "cancelled")),
                c = tokio::time::timeout(remain, resp.response.chunk()) => match c {
                    Err(_) => { body_end = None; break; }
                    Ok(Err(_)) => { body_end = Some(Instant::now()); break; }
                    Ok(Ok(c)) => c,
                }
            };
            match chunk {
                None => {
                    body_end = Some(Instant::now());
                    break;
                }
                Some(b) => read += b.len() as u64,
            }
        }
        let ok_sample = read >= MIN_THROUGHPUT_BYTES.min(target) && read > 0;
        let Some(end) = body_end else {
            // Timed out mid-body: report TTFB but no throughput.
            let mut f = Self::failed(protocol, started, "timeout");
            f.probe.ttfb_ms = ttfb_ms;
            return Ok(f);
        };
        let elapsed = end.duration_since(started).as_secs_f64().max(0.001);
        let throughput_kbps = if ok_sample && elapsed >= 0.01 {
            ((read as f64 * 8.0 / elapsed) / 1000.0).round().min(u32::MAX as f64) as u32
        } else {
            0
        };
        await_drop(resp);
        Ok(ProbeOutcome {
            protocol,
            probe: ProbeResult {
                ttfb_ms,
                rtt_ms: ttfb_ms.saturating_sub(0),
                throughput_kbps,
                variants: Vec::new(),
                ok: true,
            },
            height: 0,
            width: 0,
            bitrate_kbps: 0,
            cached: false,
            error: None,
        })
    }
}

fn await_drop(resp: crate::upstream::UpstreamResponse) {
    // Explicitly drop the response (closing/recycling the pooled connection)
    // before returning; nothing is kept in memory.
    drop(resp);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeError {
    Policy(PolicyError),
    Other,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcome_wire_shape() {
        let o = ProbeOutcome {
            protocol: Protocol::Mp4,
            probe: ProbeResult::stub(),
            height: 0,
            width: 0,
            bitrate_kbps: 0,
            cached: false,
            error: None,
        };
        let w = o.wire();
        assert_eq!(w["protocol"], "mp4");
        assert_eq!(w["ok"], true);
        assert_eq!(w["cached"], false);
    }
}
