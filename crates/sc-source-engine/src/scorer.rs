//! Deterministic candidate scorer (docs/sources-engine.md §5.3).
//!
//! ```text
//! speed      = clamp(throughput_mbps / (bitrate_mbps * 1.3), 0, 1.5)
//! quality    = height_norm(2160→1.0, 1080→0.8, 720→0.55, 480→0.3, 360→0.15)
//! freshness  = 1.0 if expires_at is ≥10 min in the future, 0.5 if <10 min, 0.2 if expired
//! health     = EWMA of provider/host success (0.3..1.0)
//! pref       = user filters: audio_lang? codec? hdr? max_bitrate? (multiplier 0.6..1.2)
//! ttfb_pen   = 1 / (1 + max(0, ttfb_ms - 300) / 1500)
//! score      = (0.40*speed + 0.35*quality + 0.10*health + 0.10*pref + 0.05*ttfb_pen) * freshness
//! ```
//!
//! F0 probe stub: `throughput_kbps = 0` (unknown) and `ttfb_ms = 0`.
//! With an unknown throughput `speed` is taken as the neutral 1.0 estimate
//! capped by `1.5` (not 0 — otherwise metadata-only candidates would all tie
//! at the floor and quality would barely matter); `health = 1.0`,
//! `ttfb_pen = 1.0`. The formula itself is unchanged; only the inputs are
//! documented defaults until the real Prober lands (F1).

use crate::models::{ProbeResult, StreamCandidate};
use serde::{Deserialize, Serialize};

pub const SAFETY: f64 = 1.3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ScoringProfile {
    #[default]
    Balanced,
    Quality,
    Speed,
}

impl ScoringProfile {
    pub fn weights(self) -> Weights {
        match self {
            ScoringProfile::Balanced => Weights { speed: 0.40, quality: 0.35, health: 0.10, pref: 0.10, ttfb: 0.05 },
            ScoringProfile::Quality => Weights { speed: 0.30, quality: 0.50, health: 0.10, pref: 0.05, ttfb: 0.05 },
            ScoringProfile::Speed => Weights { speed: 0.60, quality: 0.15, health: 0.10, pref: 0.10, ttfb: 0.05 },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Weights {
    pub speed: f64,
    pub quality: f64,
    pub health: f64,
    pub pref: f64,
    pub ttfb: f64,
}

/// User preferences that only influence `pref` (multiplier 0.6..1.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct UserPrefs {
    #[serde(default)]
    pub audio_lang: Option<String>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub hdr: bool,
    #[serde(default)]
    pub max_bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub profile: ScoringProfile,
}

/// Inputs to the pure scoring function. All optional so F0 can pass `None`.
#[derive(Clone, Copy, Debug, Default)]
pub struct ScoreInputs {
    /// Measured throughput in kbps; `None`/0 = unknown (probe stub).
    pub throughput_kbps: Option<u32>,
    /// Measured TTFB in ms; `None` = unknown (stub → 0 ms).
    pub ttfb_ms: Option<u32>,
    /// Provider/host health EWMA clamped to 0.3..=1.0; default 1.0.
    pub health: Option<f32>,
    /// `now_ms` for expiry checks; default wall clock.
    pub now_ms: Option<u64>,
}

pub fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

pub fn height_norm(height: u16) -> f64 {
    match height {
        2160..=u16::MAX => 1.0,
        1080..=2159 => 0.8,
        720..=1079 => 0.55,
        480..=719 => 0.3,
        360..=479 => 0.15,
        1..=359 => 0.05,
        _ => 0.10,
    }
}

pub fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    if v.is_nan() {
        lo
    } else {
        v.max(lo).min(hi)
    }
}

/// `speed` term: measured throughput vs bitrate with a 1.3 ABR safety margin.
/// Unknown throughput (0/None) → neutral 1.0 for VOD metadata-only ranking.
pub fn speed(throughput_kbps: Option<u32>, bitrate_kbps: Option<u32>) -> f64 {
    let bitrate = bitrate_kbps.unwrap_or(0);
    if bitrate == 0 {
        return 1.0; // no bitrate metadata: cannot be speed-limited
    }
    match throughput_kbps {
        Some(t) if t > 0 => clamp(t as f64 / (bitrate as f64 * SAFETY), 0.0, 1.5),
        _ => 1.0,
    }
}

/// freshness: 1.0 if expiry ≥ 10 min ahead, 0.5 if < 10 min, 0.2 if expired / no expiry.
pub fn freshness(expires_at: Option<u64>, now_ms: u64) -> f64 {
    match expires_at {
        Some(exp) => {
            if exp <= now_ms {
                0.2
            } else if exp.saturating_sub(now_ms) < 10 * 60 * 1000 {
                0.5
            } else {
                1.0
            }
        }
        None => 1.0,
    }
}

/// `ttfb_pen = 1 / (1 + max(0, ttfb_ms - 300) / 1500)`.
pub fn ttfb_penalty(ttfb_ms: Option<u32>) -> f64 {
    let t = ttfb_ms.unwrap_or(0) as f64;
    1.0 / (1.0 + (t - 300.0).max(0.0) / 1500.0)
}

/// `pref`: user-filter multiplier in 0.6..=1.2. Neutral (1.0) without prefs.
pub fn pref_multiplier(c: &StreamCandidate, prefs: &UserPrefs) -> f64 {
    let mut m = 1.0f64;
    if let Some(lang) = &prefs.audio_lang {
        let want = lang.to_ascii_lowercase();
        let has_lang = c
            .quality
            .audio_languages
            .iter()
            .any(|l| l.to_ascii_lowercase() == want || l.to_ascii_lowercase().starts_with(&want));
        m *= if has_lang { 1.1 } else { 0.8 };
    }
    if let Some(codec) = &prefs.codec {
        let want = codec.to_ascii_lowercase();
        let has_codec = c
            .quality
            .codec
            .as_deref()
            .map(|x| x.to_ascii_lowercase().contains(&want))
            .unwrap_or(false);
        m *= if has_codec { 1.1 } else { 0.8 };
    }
    if prefs.hdr {
        m *= if c.quality.hdr != crate::models::HdrKind::Sdr { 1.1 } else { 0.8 };
    }
    if let Some(max) = prefs.max_bitrate_kbps {
        if c.quality.bitrate_or_zero() > max {
            m *= 0.8;
        }
    }
    clamp(m, 0.6, 1.2)
}

/// The pure scoring function from §5.3.
pub fn score_candidate(c: &StreamCandidate, inputs: ScoreInputs, prefs: &UserPrefs) -> f64 {
    let w = prefs.profile.weights();
    let now = inputs.now_ms.unwrap_or_else(now_ms);
    let sp = speed(inputs.throughput_kbps, c.quality.bitrate_kbps);
    let qu = height_norm(c.quality.height_or_zero());
    let he = clamp(inputs.health.unwrap_or(1.0) as f64, 0.3, 1.0);
    let pr = pref_multiplier(c, prefs);
    let tt = ttfb_penalty(inputs.ttfb_ms);
    let fr = freshness(c.expires_at, now);
    (w.speed * sp + w.quality * qu + w.health * he + w.pref * pr + w.ttfb * tt) * fr
}

/// Score using the candidate's probe (or the F0 stub: ttfb=0, health=1.0).
pub fn score(c: &StreamCandidate, prefs: &UserPrefs) -> f64 {
    let probe = c.probe.clone().unwrap_or_else(ProbeResult::stub);
    let inputs = ScoreInputs {
        throughput_kbps: Some(probe.throughput_kbps).filter(|t| *t > 0),
        ttfb_ms: Some(probe.ttfb_ms),
        health: Some(1.0),
        now_ms: None,
    };
    score_candidate(c, inputs, prefs)
}

/// Fills `score` and `playable` for a candidate (engine-owned fields).
pub fn apply(c: &mut StreamCandidate, prefs: &UserPrefs) {
    if c.probe.is_none() {
        c.probe = Some(ProbeResult::stub());
    }
    c.score = score(c, prefs) as f32;
    c.playable = true;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Protocol, Quality};
    use std::collections::BTreeMap;

    fn cand(height: Option<u16>, bitrate: Option<u32>, exp: Option<u64>) -> StreamCandidate {
        StreamCandidate {
            id: "id".into(),
            provider: "p".into(),
            item_id: "i".into(),
            title: "t".into(),
            protocol: Protocol::Mp4,
            url: "https://archive.org/x.mp4".into(),
            headers: BTreeMap::new(),
            quality: Quality { height, bitrate_kbps: bitrate, ..Quality::default() },
            score: 0.0,
            playable: false,
            expires_at: exp,
            providers: vec![],
            probe: None,
            drm: None,
            attestation: None,
            legal: None,
            year: None,
            subtitle: None,
            poster: None,
        }
    }

    #[test]
    fn formula_matches_worked_example() {
        // 1080p, 5000 kbps, throughput 6500 kbps → speed = 6500/(5000*1.3) = 1.0
        let mut c = cand(Some(1080), Some(5000), Some(now_ms() + 2_000_000));
        c.probe = Some(ProbeResult { ttfb_ms: 300, rtt_ms: 20, throughput_kbps: 6500, variants: vec![], ok: true });
        let inputs = ScoreInputs {
            throughput_kbps: Some(6500),
            ttfb_ms: Some(300),
            health: Some(1.0),
            now_ms: Some(1_000_000),
        };
        // 0.40*1.0 + 0.35*0.8 + 0.10*1.0 + 0.10*1.0 + 0.05*1.0 = 0.93
        let s = score_candidate(&c, inputs, &UserPrefs::default());
        assert!((s - 0.93).abs() < 1e-9, "{s}");
        // Scored from the candidate own probe gives the same result.
        assert!((score(&c, &UserPrefs::default()) - 0.93).abs() < 1e-9);
    }

    #[test]
    fn speed_uses_safety_margin_and_clamps() {
        assert!((speed(Some(1300), Some(1000)) - 1.0).abs() < 1e-9);
        assert!((speed(Some(650), Some(1000)) - 0.5).abs() < 1e-9);
        assert_eq!(speed(Some(100_000), Some(1000)), 1.5);
        assert_eq!(speed(Some(0), Some(1000)), 1.0, "probe stub = unknown speed");
        assert_eq!(speed(Some(500), None), 1.0);
    }

    #[test]
    fn freshness_buckets() {
        let now = 10_000_000u64;
        assert_eq!(freshness(Some(now + 600_000), now), 1.0);
        assert_eq!(freshness(Some(now + 599_999), now), 0.5);
        assert_eq!(freshness(Some(now), now), 0.2);
        assert_eq!(freshness(Some(now - 1), now), 0.2);
        assert_eq!(freshness(None, now), 1.0);
    }

    #[test]
    fn ttfb_penalty_curve() {
        assert!((ttfb_penalty(Some(0)) - 1.0).abs() < 1e-9);
        assert!((ttfb_penalty(Some(300)) - 1.0).abs() < 1e-9);
        assert!((ttfb_penalty(Some(1800)) - 0.5).abs() < 1e-9);
    }

    #[test]
    fn quality_ordering_beats_unknown_height() {
        let prefs = UserPrefs::default();
        let inputs = ScoreInputs::default();
        let mut scores: Vec<f64> = [Some(2160), Some(1080), Some(720), Some(480), Some(360), None]
            .into_iter()
            .map(|h| score_candidate(&cand(h, Some(1000), None), inputs, &prefs))
            .collect();
        let sorted = {
            let mut s = scores.clone();
            s.sort_by(|a, b| b.partial_cmp(a).unwrap());
            s
        };
        assert_eq!(scores, sorted);
        scores.dedup();
        assert_eq!(scores.len(), 6);
    }

    #[test]
    fn profile_changes_weights() {
        let prefs_q = UserPrefs { profile: ScoringProfile::Quality, ..Default::default() };
        let prefs_s = UserPrefs { profile: ScoringProfile::Speed, ..Default::default() };
        let inputs = ScoreInputs { throughput_kbps: Some(1300), ttfb_ms: Some(0), health: Some(1.0), now_ms: Some(0) };
        let hd = cand(Some(1080), Some(1000), Some(3_000_000));
        let sd = cand(Some(480), Some(1000), Some(3_000_000));
        assert!(score_candidate(&hd, inputs, &prefs_q) > score_candidate(&sd, inputs, &prefs_q));
        let fast_high = ScoreInputs { throughput_kbps: Some(1_000_000), ..inputs };
        let _ = fast_high;
        // Speed profile: same bitrate, quality barely matters.
        let diff = score_candidate(&hd, inputs, &prefs_s) - score_candidate(&sd, inputs, &prefs_s);
        let diff_q = score_candidate(&hd, inputs, &prefs_q) - score_candidate(&sd, inputs, &prefs_q);
        assert!(diff < diff_q);
    }

    #[test]
    fn prefs_multiplier_clamped_and_affects_pref_term_only() {
        let prefs = UserPrefs { audio_lang: Some("ru".into()), codec: Some("hvc1".into()), hdr: true, max_bitrate_kbps: Some(10000), profile: ScoringProfile::Balanced };
        let mut hi = cand(Some(1080), Some(9000), None);
        hi.quality.audio_languages = vec!["ru".into()];
        hi.quality.codec = Some("hvc1.2.4".into());
        hi.quality.hdr = crate::models::HdrKind::Hdr10;
        let lo = cand(Some(1080), Some(9000), None);
        assert_eq!(pref_multiplier(&hi, &prefs), 1.2);
        assert_eq!(pref_multiplier(&lo, &prefs), 0.6);
        let inputs = ScoreInputs { throughput_kbps: Some(1300), ttfb_ms: Some(0), health: Some(1.0), now_ms: Some(0) };
        // speed same (throughput/bitrate), pref differs: 0.10*(1.2-0.6) = 0.06
        let d = score_candidate(&hi, inputs, &prefs) - score_candidate(&lo, inputs, &prefs);
        assert!((d - 0.06).abs() < 1e-9, "{d}");
    }

    #[test]
    fn scorer_is_deterministic_and_expired_candidate_is_discounted() {
        let c = cand(Some(480), Some(784), Some(1_000_000));
        let inputs = ScoreInputs { throughput_kbps: None, ttfb_ms: None, health: None, now_ms: Some(100_000) };
        let fresh = ScoreInputs { now_ms: Some(100_000), ..inputs };
        let a = score_candidate(&c, fresh, &UserPrefs::default());
        let b = score_candidate(&c, fresh, &UserPrefs::default());
        assert_eq!(a, b);
        let expired = ScoreInputs { now_ms: Some(2_000_000), ..inputs };
        assert!((score_candidate(&c, expired, &UserPrefs::default()) - a * 0.2).abs() < 1e-9);
        // <10 min left: freshness 0.5
        let soon = ScoreInputs { now_ms: Some(800_000), ..inputs };
        assert!((score_candidate(&c, soon, &UserPrefs::default()) - a * 0.5).abs() < 1e-9);
    }
}
