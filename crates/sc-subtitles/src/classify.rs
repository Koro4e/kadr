//! Track type classification (subtitles / SDH-CC captions / audio description)
//! and case-insensitive cue search that also folds `ё` → `е`.
//!
//! The classifier is intentionally conservative: English flags are matched as
//! separate tokens (`cc`, `sdh`, `ad`) or as full phrases, so a movie title
//! like "Success" or "Accident" never turns into captions. For sidecars the
//! caller passes only the suffix after the video stem (plus an optional parent
//! folder name), not the movie title itself.

use crate::parser::SubtitleCue;
use serde::{Deserialize, Serialize};

/// Semantic kind of a subtitle track. Serialized lowercase (`"subtitles"`,
/// `"captions"`, `"descriptions"`), matching the HTML `<track kind>` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleType {
    #[default]
    Subtitles,
    Captions,
    Descriptions,
}

impl SubtitleType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Subtitles => "subtitles",
            Self::Captions => "captions",
            Self::Descriptions => "descriptions",
        }
    }

    /// Short badge shown in track lists: `SDH`, `CC`, `AD` (or none).
    pub fn badge(self, explicit_sdh: bool) -> Option<&'static str> {
        match self {
            Self::Subtitles => None,
            Self::Captions => Some(if explicit_sdh { "SDH" } else { "CC" }),
            Self::Descriptions => Some("AD"),
        }
    }
}

/// Lowercase + `ё` → `е` (the only case folding Russian subtitles need).
fn fold(input: &str) -> String {
    input
        .to_lowercase()
        .replace('ё', "е")
        .replace('Ё', "е")
}

/// Lowercased words and short phrases list for English flags.
fn tokens(input: &str) -> Vec<String> {
    fold(input)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Classify a track by its name / language label / metadata text.
///
/// * `captions` (SDH/CC): `sdh`, `cc`, `hearing impaired`, `hard of hearing`,
///   `closed captions`, `для слабослышащих`, `для глухих`;
/// * `descriptions` (audio description): `audio description`,
///   `described video`, `тифлокомментарий`, `комментарий для незрячих`,
///   `описание для слепых`, or a standalone `ad` token;
/// * everything else is plain `subtitles`.
pub fn classify_subtitle_type(name: &str) -> SubtitleType {
    let folded = fold(name);
    let words = tokens(name);
    let padded = format!(" {} ", words.join(" "));
    let has_phrase = |phrase: &str| padded.contains(&format!(" {phrase} "));
    let has_token = |token: &str| words.iter().any(|w| w == token);
    let contains_any = |needles: &[&str]| needles.iter().any(|n| folded.contains(n));

    // Audio description first: "audio description for the blind" must not be
    // mistaken for anything else, and the flags are unambiguous.
    if has_phrase("audio description")
        || has_phrase("audio descriptions")
        || has_phrase("audio descriptive")
        || has_phrase("described video")
        || has_phrase("descriptive video")
        || has_token("ad")
        || has_token("advideo")
        || contains_any(&[
            "audio description",
            "audiodescription",
            "audio-description",
            "тифлокомментар",
            "тифло",
            "аудиодескрипц",
            "незряч",
            "для слепых",
            "описание для слеп",
        ])
    {
        return SubtitleType::Descriptions;
    }

    if has_token("sdh")
        || has_token("hi")
        || has_token("cc")
        || has_phrase("hearing impaired")
        || has_phrase("hard of hearing")
        || has_phrase("closed caption")
        || has_phrase("closed captions")
        || contains_any(&[
            "для слабослышащих",
            "слабослышащ",
            "hearing impaired",
            "hearing-impaired",
            "hard of hearing",
            "hard-of-hearing",
            "closed caption",
            "closed-caption",
            "для глухих",
            "для неслышащих",
        ])
    {
        return SubtitleType::Captions;
    }

    SubtitleType::Subtitles
}

/// Normalized form used for search: folded case, `ё` → `е`, whitespace runs
/// collapsed to single spaces and trimmed.
pub fn normalize_search(input: &str) -> String {
    fold(input).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Case-insensitive substring search over cues (with `ё`/`е` treated alike).
/// An empty or whitespace-only query matches nothing.
pub fn search_cues(cues: &[SubtitleCue], query: &str) -> Vec<SubtitleCue> {
    let needle = normalize_search(query);
    if needle.is_empty() {
        return Vec::new();
    }
    cues.iter()
        .filter(|cue| normalize_search(&cue.text).contains(&needle))
        .cloned()
        .collect()
}

/// Byte ranges `(start, end)` of every match of `query` inside `text`, for
/// highlighting in the UI. Matches are case-insensitive, fold `ё`→`е` and
/// treat any whitespace run as one space; the returned ranges always index
/// the original `text` (so Cyrillic multi-byte chars and newlines are safe).
pub fn highlight_ranges(text: &str, query: &str) -> Vec<(usize, usize)> {
    let needle = normalize_search(query);
    if needle.is_empty() {
        return Vec::new();
    }
    // Normalized haystack + for each pushed char: (norm_end_byte, orig_start, orig_end).
    let mut hay = String::new();
    let mut map: Vec<(usize, usize, usize)> = Vec::new();
    let mut prev_space = false;
    for (idx, ch) in text.char_indices() {
        let is_ws = ch.is_whitespace();
        if is_ws {
            if prev_space || hay.is_empty() {
                continue;
            }
            prev_space = true;
            hay.push(' ');
        } else {
            prev_space = false;
            for lower in ch.to_lowercase() {
                hay.push(if lower == 'ё' { 'е' } else { lower });
            }
        }
        map.push((hay.len(), idx, idx + ch.len_utf8()));
    }
    while hay.ends_with(' ') {
        hay.pop();
        map.pop();
    }
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(pos) = hay[from..].find(&needle) {
        let start = from + pos;
        let end = start + needle.len();
        // First mapped char whose normalized range reaches past `start`.
        let first = map.partition_point(|(norm_end, _, _)| *norm_end <= start);
        let last = map.partition_point(|(norm_end, _, _)| *norm_end <= end);
        if first < map.len() && first < last {
            out.push((map[first].1, map[last - 1].2));
        }
        from = end.max(start + 1);
        if from >= hay.len() {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_tracks_are_subtitles() {
        for name in ["ru", "en", "Movie.en.srt", "EN · opensubtitles", "Success.2020", "Accident", "ru.forced.srt", "de.ass", "fr", ""] {
            assert_eq!(classify_subtitle_type(name), SubtitleType::Subtitles, "{name}");
        }
    }

    #[test]
    fn sdh_and_cc_are_captions() {
        for name in [
            "Movie.ru.sdh.srt",
            "Movie.en.cc.vtt",
            "Movie.en.CC.srt",
            "Movie.en.hi.srt",
            "EN · CC",
            "RU · SDH",
            "en hearing impaired",
            "en [hearing impaired]",
            "ru closed captions",
            "RU · для слабослышащих",
            "субтитры для глухих",
            "Movie.ru.для_слабослышащих.srt",
            "CC",
        ] {
            assert_eq!(classify_subtitle_type(name), SubtitleType::Captions, "{name}");
        }
    }

    #[test]
    fn audio_description_is_descriptions() {
        for name in [
            "Movie.ru.audio.description.srt",
            "en audio-description.vtt",
            "AudioDescription.ru.srt",
            "Movie.en.described video.srt",
            "RU · тифлокомментарий",
            "комментарий для незрячих",
            "описание для слепых",
            "Movie.en.ad.srt",
            "EN · AD",
        ] {
            assert_eq!(classify_subtitle_type(name), SubtitleType::Descriptions, "{name}");
        }
    }

    #[test]
    fn serialization_uses_lowercase_html_kinds() {
        assert_eq!(serde_json::to_string(&SubtitleType::Subtitles).unwrap(), "\"subtitles\"");
        assert_eq!(serde_json::to_string(&SubtitleType::Captions).unwrap(), "\"captions\"");
        assert_eq!(serde_json::to_string(&SubtitleType::Descriptions).unwrap(), "\"descriptions\"");
        assert_eq!(SubtitleType::default(), SubtitleType::Subtitles);
        assert_eq!(SubtitleType::Captions.badge(true), Some("SDH"));
        assert_eq!(SubtitleType::Captions.badge(false), Some("CC"));
        assert_eq!(SubtitleType::Descriptions.badge(false), Some("AD"));
        assert_eq!(SubtitleType::Subtitles.badge(false), None);
    }

    fn cue(start_ms: i64, text: &str) -> SubtitleCue {
        SubtitleCue::new(start_ms, start_ms + 2000, text)
    }

    #[test]
    fn search_is_case_insensitive_and_folds_yo() {
        let cues = vec![
            cue(1_000, "Привет, Ёжик!"),
            cue(5_000, "HELLO world"),
            cue(9_000, "Ещё один ёжик"),
            cue(13_000, "   "),
        ];
        let a = search_cues(&cues, "ежик");
        assert_eq!(a.iter().map(|c| c.start_ms).collect::<Vec<_>>(), vec![1_000, 9_000]);
        let b = search_cues(&cues, "ЁЖИК");
        assert_eq!(b.len(), 2);
        let c = search_cues(&cues, "hello");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].start_ms, 5_000);
        assert!(search_cues(&cues, "  ").is_empty());
        assert!(search_cues(&cues, "нет такого").is_empty());
        assert_eq!(cues.len(), 4, "search must not mutate the cue list");
    }

    #[test]
    fn search_tolerates_extra_whitespace_and_newlines() {
        let cues = vec![cue(0, "Первая строка\nвторая  строка")];
        assert_eq!(search_cues(&cues, "строка вторая").len(), 1);
        assert_eq!(search_cues(&cues, "  вторая строка ").len(), 1);
    }

    #[test]
    fn highlight_ranges_point_into_original_text() {
        let text = "Привет, Ёжик! Ежик снова тут";
        let ranges = highlight_ranges(text, "ежик");
        let pieces: Vec<&str> = ranges.iter().map(|(s, e)| &text[*s..*e]).collect();
        assert_eq!(pieces, vec!["Ёжик", "Ежик"]);
        assert!(highlight_ranges(text, "   ").is_empty());
        assert!(highlight_ranges(text, "").is_empty());
        assert!(highlight_ranges("abc", "zzz").is_empty());
        // Folded case and whitespace runs map back to original byte offsets.
        let multi = "Первая строка\nвторая  строка";
        let r = highlight_ranges(multi, "строка вторая");
        assert_eq!(r.len(), 1);
        assert_eq!(&multi[r[0].0..r[0].1], "строка\nвторая");
        let r2 = highlight_ranges("ЁЁЁ", "ё");
        assert_eq!(r2.len(), 3);
        assert_eq!(&"ЁЁЁ"[r2[0].0..r2[0].1], "Ё");
    }
}
