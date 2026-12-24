//! Timeline annotations of one playable source (task-70 / R11, R13).
//!
//! * [`Chapter`] — a named marker at `start_ms` (from NFO / ffprobe / manual JSON).
//! * [`MediaSegment`] — an intro / recap / credits / preview / commercial range.
//!   `source` says where it came from: `manual`, `chapters`, `detected` (future
//!   audio fingerprinting), `file` (ffprobe), `nfo`. `detected` is reserved for
//!   a future detector: nothing in this workspace produces it yet.
//! * [`Trickplay`] — a WebP sprite sheet (5×5 tiles of 160×90 px, one tile per
//!   10 s) with seek ranges in ms, ready for `#xywh=` preview bubbles.
//!
//! Everything here is plain data + validation so store, services and HTTP can
//! share exactly one wire shape.

use serde::{Deserialize, Serialize};

/// Minimum segment length accepted from any source (shorter spans are noise).
pub const MIN_SEGMENT_MS: u64 = 500;

/// Sprite geometry (R13): 160×90 px tiles, 25 tiles per sheet.
pub const TRICKPLAY_TILE_W: u32 = 160;
pub const TRICKPLAY_TILE_H: u32 = 90;
pub const TRICKPLAY_COLS: u32 = 5;
pub const TRICKPLAY_ROWS: u32 = 5;
pub const TRICKPLAY_INTERVAL_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SegmentKind {
    Intro,
    Recap,
    Credits,
    Preview,
    Commercial,
}

impl SegmentKind {
    pub const ALL: [Self; 5] = [
        Self::Intro,
        Self::Recap,
        Self::Credits,
        Self::Preview,
        Self::Commercial,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Intro => "intro",
            Self::Recap => "recap",
            Self::Credits => "credits",
            Self::Preview => "preview",
            Self::Commercial => "commercial",
        }
    }

    /// Case-insensitive parse accepting the enum name (`Intro`), the snake
    /// case wire value (`intro`) and the Kodi/Plex naming (`opening`,
    /// `endcredits`, `credits`, `recap`/`recap?`, `trailer`, `advertisement`).
    pub fn parse(raw: &str) -> Option<Self> {
        let key: String = raw
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .collect();
        match key.as_str() {
            "intro" | "opening" | "openingcredits" => Some(Self::Intro),
            "recap" | "recapreintro" => Some(Self::Recap),
            "credits" | "endcredits" | "closingcredits" | "outro" => Some(Self::Credits),
            "preview" | "trailer" | "next" | "nextepisode" => Some(Self::Preview),
            "commercial" | "advertisement" | "ad" | "ads" | "other" | "unknown" => {
                Some(Self::Commercial)
            }
            _ => None,
        }
    }
}

/// Recognise a segment kind from a human chapter title ("Opening credits",
/// "End credits", "Recap", "Заставка", "Титры", "Следующая серия"…). Whole
/// words are matched, so "После пересказа" (after the recap) is NOT a recap.
/// Used for Jellyfin/Kodi-style named chapters and ffprobe titles.
pub fn classify_chapter_title(title: &str) -> Option<SegmentKind> {
    let lower = title.trim().to_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let any = |set: &[&str]| tokens.iter().any(|t| set.contains(t));
    let any_prefix = |prefixes: &[&str]| tokens.iter().any(|t| prefixes.iter().any(|p| t.starts_with(p)));
    if any(&["intro", "opening", "заставка", "заставки"]) || any_prefix(&["заставк"]) {
        return Some(SegmentKind::Intro);
    }
    for (i, t) in tokens.iter().enumerate() {
        if matches!(*t, "recap" | "previously" | "ранее" | "повтор") {
            return Some(SegmentKind::Recap);
        }
        // «пересказ/пересказа/…» — кроме «после пересказа».
        if t.starts_with("пересказ") && (i == 0 || tokens[i - 1] != "после") {
            return Some(SegmentKind::Recap);
        }
    }
    if any(&["credits", "credit", "endcredits", "outro", "closing", "титры", "титров"]) || any_prefix(&["титр"]) {
        return Some(SegmentKind::Credits);
    }
    if any(&["preview", "trailer", "трейлер"]) || any_prefix(&["следующ"]) || (tokens.contains(&"next") && tokens.contains(&"episode")) {
        return Some(SegmentKind::Preview);
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaSegment {
    pub kind: SegmentKind,
    pub start_ms: u64,
    pub end_ms: u64,
    /// `manual` | `chapters` | `file` | `nfo` | `detected` (future).
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl MediaSegment {
    pub fn new(kind: SegmentKind, start_ms: u64, end_ms: u64, source: impl Into<String>) -> Self {
        Self {
            kind,
            start_ms,
            end_ms,
            source: source.into(),
            title: None,
        }
    }

    /// Drop segments with reversed/empty/short ranges and clamp them to a known
    /// duration when available.
    pub fn normalize(mut self, duration_ms: Option<u64>) -> Option<Self> {
        if let Some(total) = duration_ms {
            self.end_ms = self.end_ms.min(total);
        }
        if self.end_ms <= self.start_ms || self.end_ms - self.start_ms < MIN_SEGMENT_MS {
            return None;
        }
        self.source = normalize_source(&self.source);
        self.title = self
            .title
            .map(|t| t.trim().chars().take(160).collect::<String>())
            .filter(|t| !t.is_empty());
        Some(self)
    }

    /// `start_ms ≤ pos_ms < end_ms − window_ms` — the window during which the
    /// player offers «Пропустить».
    pub fn contains_with_window(&self, pos_ms: u64, window_ms: u64) -> bool {
        let until = self.end_ms.saturating_sub(window_ms);
        pos_ms >= self.start_ms && pos_ms < until && until > self.start_ms
    }
}

fn normalize_source(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "manual" | "user" | "custom" | "json" => "manual",
        "chapters" | "chapter" | "ffprobe" | "embedded" => "chapters",
        "detected" | "fingerprint" | "audio" => "detected",
        "nfo" | "kodi" => "nfo",
        _ => "file",
    }
    .to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chapter {
    pub start_ms: u64,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrickplayTile {
    /// Index of the sprite sheet for this source (0-based; 25 tiles per sheet).
    pub sheet: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Trickplay {
    /// Ready status: `ready` | `pending` | `unavailable`.
    pub status: String,
    /// URL of the source's trickplay descriptor (`GET /api/play/{source_id}/timeline`);
    /// VTT-like cues with `#xywh=` fragments, one per tile.
    pub vtt_url: String,
    pub interval_ms: u64,
    pub tile_w: u32,
    pub tile_h: u32,
    pub cols: u32,
    pub rows: u32,
    pub sheets: Vec<String>,
    pub tiles: Vec<TrickplayTile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Trickplay {
    /// Geometry for `duration_ms`: one tile per `TRICKPLAY_INTERVAL_MS` (at least
    /// one). 25 tiles per 5×5 sheet; the last sheet may be partially filled.
    pub fn layout(duration_ms: u64) -> Vec<TrickplayTile> {
        let count = duration_ms.div_ceil(TRICKPLAY_INTERVAL_MS).max(1);
        let per_sheet = u64::from(TRICKPLAY_COLS * TRICKPLAY_ROWS);
        (0..count)
            .map(|i| {
                let start_ms = i * TRICKPLAY_INTERVAL_MS;
                let slot = i % per_sheet;
                TrickplayTile {
                    sheet: (i / per_sheet) as u32,
                    start_ms,
                    end_ms: (start_ms + TRICKPLAY_INTERVAL_MS).min(duration_ms.max(start_ms + 1)),
                    x: (slot as u32 % TRICKPLAY_COLS) * TRICKPLAY_TILE_W,
                    y: (slot as u32 / TRICKPLAY_COLS) * TRICKPLAY_TILE_H,
                    w: TRICKPLAY_TILE_W,
                    h: TRICKPLAY_TILE_H,
                }
            })
            .collect()
    }

    /// WebVTT-style cue list; each payload is `sprite.webp#xywh=x,y,w,h`.
    pub fn to_vtt(tiles: &[TrickplayTile], sheet_url: &dyn Fn(u32) -> String) -> String {
        let mut out = String::from("WEBVTT\n\n");
        for (i, tile) in tiles.iter().enumerate() {
            out.push_str(&format!(
                "tile-{:04}\n{} --> {}\n{}#xywh={},{},{},{}\n\n",
                i + 1,
                vtt_ts(tile.start_ms),
                vtt_ts(tile.end_ms),
                sheet_url(tile.sheet),
                tile.x,
                tile.y,
                tile.w,
                tile.h
            ));
        }
        out
    }
}

/// `HH:MM:SS.mmm` as used by WebVTT cue timings.
pub fn vtt_ts(ms: u64) -> String {
    let (h, m, s, ms) = (ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60, ms % 1000);
    format!("{h:02}:{m:02}:{s:02}.{ms:03}")
}

/// Key that identifies the cached trickplay of one physical file: path, mtime
/// (ns) and size. Any of them changing produces a new key → regenerated sprites.
pub fn trickplay_cache_key(path: &std::path::Path, mtime_ns: u128, size: u64) -> String {
    let raw = format!("{}\u{1f}{mtime_ns}\u{1f}{size}", path.to_string_lossy());
    let mut a = 0xcbf2_9ce4_8422_2325_u64;
    let mut b = 0x9e37_79b9_7f4a_7c15_u64;
    for (i, byte) in raw.as_bytes().iter().enumerate() {
        a ^= u64::from(*byte);
        a = a.wrapping_mul(0x0000_0100_0000_01b3);
        b = b.wrapping_mul(0x9e37_79b9_7f4a_7c15).wrapping_add(u64::from(*byte) ^ (i as u64));
    }
    format!("{a:016x}{b:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kind_parsing_covers_wire_and_kodi_names() {
        assert_eq!(SegmentKind::parse("Intro"), Some(SegmentKind::Intro));
        assert_eq!(SegmentKind::parse("recap?"), Some(SegmentKind::Recap));
        assert_eq!(SegmentKind::parse("endcredits"), Some(SegmentKind::Credits));
        assert_eq!(SegmentKind::parse("Outro"), Some(SegmentKind::Credits));
        assert_eq!(SegmentKind::parse("trailer"), Some(SegmentKind::Preview));
        assert_eq!(SegmentKind::parse("advertisement"), Some(SegmentKind::Commercial));
        assert_eq!(SegmentKind::parse("bogus"), None);
        for k in SegmentKind::ALL {
            assert_eq!(SegmentKind::parse(k.as_str()), Some(k));
        }
    }

    #[test]
    fn chapter_titles_are_matched_by_whole_words() {
        assert_eq!(classify_chapter_title("Opening credits"), Some(SegmentKind::Intro));
        assert_eq!(classify_chapter_title("End credits"), Some(SegmentKind::Credits));
        assert_eq!(classify_chapter_title("После пересказа"), None);
        assert_eq!(classify_chapter_title("Пересказ"), Some(SegmentKind::Recap));
        assert_eq!(classify_chapter_title("Титры"), Some(SegmentKind::Credits));
        assert_eq!(classify_chapter_title("Следующая серия"), Some(SegmentKind::Preview));
        assert_eq!(classify_chapter_title("Main story"), None);
        assert_eq!(classify_chapter_title("Intro"), Some(SegmentKind::Intro));
    }

    #[test]
    fn normalize_drops_degenerate_segments_and_clamps_to_duration() {
        let ok = MediaSegment::new(SegmentKind::Intro, 1000, 30_000, "User").normalize(Some(60_000)).unwrap();
        assert_eq!(ok.source, "manual");
        assert_eq!((ok.start_ms, ok.end_ms), (1000, 30_000));
        assert!(MediaSegment::new(SegmentKind::Intro, 5000, 5000, "manual").normalize(None).is_none());
        assert!(MediaSegment::new(SegmentKind::Intro, 5000, 5100, "manual").normalize(None).is_none());
        assert!(MediaSegment::new(SegmentKind::Intro, 70_000, 80_000, "manual").normalize(Some(60_000)).is_none());
        let clamp = MediaSegment::new(SegmentKind::Credits, 55_000, 99_000, "detected").normalize(Some(60_000)).unwrap();
        assert_eq!(clamp.end_ms, 60_000);
        assert_eq!(clamp.source, "detected");
    }

    #[test]
    fn skip_window_is_start_inclusive_and_ends_two_seconds_before_end() {
        let s = MediaSegment::new(SegmentKind::Intro, 2000, 30_000, "manual");
        assert!(!s.contains_with_window(1999, 2000));
        assert!(s.contains_with_window(2000, 2000));
        assert!(s.contains_with_window(27_999, 2000));
        assert!(!s.contains_with_window(28_000, 2000));
        assert!(!s.contains_with_window(30_000, 2000));
    }

    #[test]
    fn trickplay_layout_fills_five_by_five_sheets() {
        let tiles = Trickplay::layout(260_000);
        assert_eq!(tiles.len(), 26);
        assert_eq!(tiles[0].sheet, 0);
        assert_eq!((tiles[0].x, tiles[0].y), (0, 0));
        assert_eq!((tiles[6].x, tiles[6].y), (160, 90));
        assert_eq!(tiles[24].sheet, 0);
        assert_eq!((tiles[24].x, tiles[24].y), (640, 360));
        assert_eq!(tiles[25].sheet, 1);
        assert_eq!((tiles[25].x, tiles[25].y), (0, 0));
        assert_eq!(tiles[25].start_ms, 250_000);
        assert_eq!(tiles[25].end_ms, 260_000);
        let vtt = Trickplay::to_vtt(&tiles, &|s| format!("sprite-{s}.webp"));
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(vtt.contains("00:00:00.000 --> 00:00:10.000\nsprite-0.webp#xywh=0,0,160,90\n"));
        assert!(vtt.contains("00:00:10.000 --> 00:00:20.000\nsprite-0.webp#xywh=160,0,160,90\n"));
    }

    #[test]
    fn cache_key_changes_with_mtime_size_or_path() {
        let p = std::path::Path::new("D:\\media\\a.mp4");
        let k = trickplay_cache_key(p, 1, 100);
        assert_eq!(k.len(), 32);
        assert_ne!(k, trickplay_cache_key(p, 2, 100));
        assert_ne!(k, trickplay_cache_key(p, 1, 101));
        assert_ne!(k, trickplay_cache_key(std::path::Path::new("D:\\media\\b.mp4"), 1, 100));
    }
}
