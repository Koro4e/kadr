//! SRT / WebVTT / ASS cue parsing and normalized SRT output.

use crate::encoding::decode_text_strict;
use crate::SubtitleError;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleCue {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

impl SubtitleCue {
    pub fn new(start_ms: i64, end_ms: i64, text: impl Into<String>) -> Self {
        Self {
            start_ms,
            end_ms,
            text: text.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SubtitleFormat {
    Srt,
    Vtt,
    Ass,
}

impl SubtitleFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Srt => "srt",
            Self::Vtt => "vtt",
            Self::Ass => "ass",
        }
    }

    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "srt" => Some(Self::Srt),
            "vtt" | "webvtt" => Some(Self::Vtt),
            "ass" | "ssa" => Some(Self::Ass),
            _ => None,
        }
    }

    pub fn from_path(path: &Path) -> Option<Self> {
        path.extension()
            .and_then(|e| e.to_str())
            .and_then(Self::from_extension)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleDocument {
    pub format: SubtitleFormat,
    pub cues: Vec<SubtitleCue>,
}

fn parse_timestamp(raw: &str) -> Option<i64> {
    let raw = raw.trim().replace(',', ".");
    if raw.is_empty() {
        return None;
    }
    let parts: Vec<&str> = raw.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [minutes, seconds] => (0_i64, minutes.parse::<i64>().ok()?, seconds),
        [hours, minutes, seconds] => (
            hours.parse::<i64>().ok()?,
            minutes.parse::<i64>().ok()?,
            seconds,
        ),
        _ => return None,
    };
    if !(0..60).contains(&minutes) {
        return None;
    }
    let (seconds, fraction) = match seconds.split_once('.') {
        Some((s, f)) => (s, f),
        None => (*seconds, ""),
    };
    let seconds = seconds.parse::<i64>().ok()?;
    if !(0..60).contains(&seconds) {
        return None;
    }
    if !fraction.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let mut millis = fraction.chars().take(3).collect::<String>();
    while millis.len() < 3 {
        millis.push('0');
    }
    let millis = millis.parse::<i64>().ok()?;
    let total = hours
        .checked_mul(3_600_000)?
        .checked_add(minutes * 60_000)?
        .checked_add(seconds * 1_000)?
        .checked_add(millis)?;
    (total >= 0).then_some(total)
}

fn parse_timing_line(line: &str) -> Option<(i64, i64)> {
    let (left, right) = line.split_once("-->")?;
    let start = parse_timestamp(left.split_whitespace().next()?)?;
    let end = parse_timestamp(right.split_whitespace().next()?)?;
    (end > start).then_some((start, end))
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '<' {
            out.push(ch);
            continue;
        }
        let closes = chars
            .clone()
            .take_while(|&next| next != '<')
            .any(|next| next == '>');
        if closes {
            for next in chars.by_ref() {
                if next == '>' {
                    break;
                }
            }
        } else {
            out.push('<');
        }
    }
    decode_entities(&out)
}

fn decode_entities(input: &str) -> String {
    const ENTITIES: [(&str, &str); 6] = [
        ("&amp;", "&"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&nbsp;", " "),
    ];
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        let candidate = &rest[index..];
        if let Some((raw, decoded)) = ENTITIES.iter().find(|(raw, _)| candidate.starts_with(raw)) {
            out.push_str(decoded);
            rest = &candidate[raw.len()..];
        } else {
            out.push('&');
            rest = &candidate[1..];
        }
    }
    out.push_str(rest);
    out
}

fn strip_ass_overrides(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_block = false;
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '{' if !in_block => {
                if chars.clone().any(|next| next == '}') {
                    in_block = true;
                } else {
                    out.push('{');
                }
            }
            '{' => {}
            '}' if in_block => in_block = false,
            '\\' if !in_block => match chars.peek() {
                Some('N') | Some('n') => {
                    chars.next();
                    out.push('\n');
                }
                Some('h') => {
                    chars.next();
                    out.push(' ');
                }
                _ => out.push(ch),
            },
            _ if !in_block => out.push(ch),
            _ => {}
        }
    }
    out
}

fn clean_text(input: &str, ass: bool) -> Option<String> {
    let text = if ass {
        strip_ass_overrides(input)
    } else {
        strip_html_tags(input)
    };
    let mut lines: Vec<String> = text
        .lines()
        .map(|line| line.trim_end().to_owned())
        .collect();
    while lines.first().is_some_and(|l| l.trim().is_empty()) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    let joined = lines.join("\n").trim().to_owned();
    (!joined.is_empty()).then_some(joined)
}

pub fn parse_srt(text: &str) -> Result<Vec<SubtitleCue>, SubtitleError> {
    let lines: Vec<&str> = text.lines().collect();
    let mut cues = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].trim().is_empty() {
            i += 1;
            continue;
        }
        let mut timing = i;
        if !lines[timing].contains("-->") {
            if timing + 1 < lines.len() && lines[timing + 1].contains("-->") {
                timing += 1;
            } else {
                i += 1;
                continue;
            }
        }
        let (start, end) = parse_timing_line(lines[timing]).ok_or_else(|| {
            SubtitleError::Malformed(format!("invalid SRT timing at line {}", timing + 1))
        })?;
        let mut j = timing + 1;
        let mut body = Vec::new();
        while j < lines.len() && !lines[j].trim().is_empty() {
            body.push(lines[j]);
            j += 1;
        }
        if let Some(text) = clean_text(&body.join("\n"), false) {
            cues.push(SubtitleCue::new(start, end, text));
        }
        i = j;
    }
    if cues.is_empty() {
        return Err(SubtitleError::Malformed("SRT contains no cues".into()));
    }
    Ok(cues)
}

pub fn parse_vtt(text: &str) -> Result<Vec<SubtitleCue>, SubtitleError> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.lines().collect();
    if lines
        .first()
        .is_some_and(|l| l.trim_start().starts_with("WEBVTT"))
    {
        lines.remove(0);
    }
    let mut cues = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim();
        if line.is_empty() {
            i += 1;
            continue;
        }
        if line.starts_with("NOTE")
            || line.starts_with("STYLE")
            || line.starts_with("REGION")
            || line.starts_with("X-TIMESTAMP-MAP")
        {
            while i < lines.len() && !lines[i].trim().is_empty() {
                i += 1;
            }
            continue;
        }
        let mut timing = i;
        if !lines[timing].contains("-->") {
            if timing + 1 < lines.len() && lines[timing + 1].contains("-->") {
                timing += 1;
            } else {
                i += 1;
                continue;
            }
        }
        let (start, end) = parse_timing_line(lines[timing]).ok_or_else(|| {
            SubtitleError::Malformed(format!("invalid WebVTT timing at line {}", timing + 1))
        })?;
        let mut j = timing + 1;
        let mut body = Vec::new();
        while j < lines.len() && !lines[j].trim().is_empty() {
            body.push(lines[j]);
            j += 1;
        }
        if let Some(text) = clean_text(&body.join("\n"), false) {
            cues.push(SubtitleCue::new(start, end, text));
        }
        i = j;
    }
    if cues.is_empty() {
        return Err(SubtitleError::Malformed("WebVTT contains no cues".into()));
    }
    Ok(cues)
}

fn ass_field_index(format: &str, field: &str) -> Option<usize> {
    format
        .split(',')
        .position(|f| f.trim().eq_ignore_ascii_case(field))
}

pub fn parse_ass(text: &str) -> Result<Vec<SubtitleCue>, SubtitleError> {
    let mut in_events = false;
    let mut start_index = 1;
    let mut end_index = 2;
    let mut text_index = 9;
    let mut cues = Vec::new();
    for (line_no, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.starts_with('[') {
            in_events = line.eq_ignore_ascii_case("[events]");
            continue;
        }
        if !in_events {
            continue;
        }
        let Some((kind, rest)) = line.split_once(':') else {
            continue;
        };
        if kind.trim().eq_ignore_ascii_case("Format") {
            start_index = ass_field_index(rest, "Start").unwrap_or(1);
            end_index = ass_field_index(rest, "End").unwrap_or(2);
            text_index = ass_field_index(rest, "Text").unwrap_or(9);
            continue;
        }
        if !kind.trim().eq_ignore_ascii_case("Dialogue") {
            continue;
        }
        let columns = start_index.max(end_index).max(text_index) + 1;
        let fields: Vec<&str> = rest.splitn(columns, ',').collect();
        if fields.len() <= text_index {
            return Err(SubtitleError::Malformed(format!(
                "invalid ASS dialogue at line {}",
                line_no + 1
            )));
        }
        let start = parse_timestamp(fields[start_index].trim()).ok_or_else(|| {
            SubtitleError::Malformed(format!("invalid ASS start at line {}", line_no + 1))
        })?;
        let end = parse_timestamp(fields[end_index].trim()).ok_or_else(|| {
            SubtitleError::Malformed(format!("invalid ASS end at line {}", line_no + 1))
        })?;
        if end <= start {
            continue;
        }
        if let Some(text) = clean_text(fields[text_index], true) {
            cues.push(SubtitleCue::new(start, end, text));
        }
    }
    if cues.is_empty() {
        return Err(SubtitleError::Malformed(
            "ASS contains no dialogue cues".into(),
        ));
    }
    Ok(cues)
}

pub fn parse_subtitle_text(
    text: &str,
    format: SubtitleFormat,
) -> Result<Vec<SubtitleCue>, SubtitleError> {
    match format {
        SubtitleFormat::Srt => parse_srt(text),
        SubtitleFormat::Vtt => parse_vtt(text),
        SubtitleFormat::Ass => parse_ass(text),
    }
}

fn detect_format(text: &str) -> SubtitleFormat {
    let head = &text[..text.len().min(4096)];
    let upper = head.to_ascii_uppercase();
    if upper.contains("[SCRIPT INFO]") || upper.contains("[EVENTS]") {
        SubtitleFormat::Ass
    } else if upper.contains("WEBVTT") {
        SubtitleFormat::Vtt
    } else {
        SubtitleFormat::Srt
    }
}

pub fn parse_subtitle_bytes(
    bytes: &[u8],
    format: Option<SubtitleFormat>,
) -> Result<SubtitleDocument, SubtitleError> {
    let decoded = decode_text_strict(bytes)?;
    let format = format.unwrap_or_else(|| detect_format(&decoded.text));
    let cues = parse_subtitle_text(&decoded.text, format)?;
    Ok(SubtitleDocument { format, cues })
}

/// Upper bound for a subtitle sidecar read from disk. Real SRT/VTT/ASS files
/// are a few hundred kilobytes; anything above this is not a subtitle and is
/// rejected before reading it into memory.
pub const MAX_SUBTITLE_FILE_BYTES: u64 = 4 * 1024 * 1024;

pub fn parse_subtitle_file(path: &Path) -> Result<SubtitleDocument, SubtitleError> {
    let metadata = std::fs::metadata(path)?;
    if metadata.len() > MAX_SUBTITLE_FILE_BYTES {
        return Err(SubtitleError::Malformed(format!(
            "subtitle file is too large ({} bytes, limit {MAX_SUBTITLE_FILE_BYTES})",
            metadata.len()
        )));
    }
    let bytes = std::fs::read(path)?;
    let format = SubtitleFormat::from_path(path);
    parse_subtitle_bytes(&bytes, format)
}

fn format_timestamp(ms: i64, separator: char) -> String {
    let ms = ms.max(0);
    let hours = ms / 3_600_000;
    let minutes = (ms % 3_600_000) / 60_000;
    let seconds = (ms % 60_000) / 1_000;
    let millis = ms % 1_000;
    format!("{hours:02}:{minutes:02}:{seconds:02}{separator}{millis:03}")
}

pub fn to_srt(cues: &[SubtitleCue]) -> String {
    let mut out = String::new();
    for (index, cue) in cues.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n",
            index + 1,
            format_timestamp(cue.start_ms, ','),
            format_timestamp(cue.end_ms, ','),
            cue.text
        ));
    }
    out
}

/// Escapes one cue payload for WebVTT. `<`, `>` and `&` are markup in VTT (and
/// `-->` would end the cue timing), so literal text is emitted as entities.
/// Blank lines would terminate the cue early and are dropped.
fn escape_vtt_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for line in input.replace("\r\n", "\n").replace('\r', "\n").lines() {
        if line.trim().is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        for character in line.chars() {
            match character {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                other => out.push(other),
            }
        }
    }
    out
}

/// Serializes normalized cues as WebVTT (what a browser `<track>` consumes).
/// Text is HTML-escaped, so it displays literally in the player.
pub fn to_vtt(cues: &[SubtitleCue]) -> String {
    let mut out = String::from("WEBVTT\n\n");
    let mut number = 0usize;
    for cue in cues {
        let text = escape_vtt_text(&cue.text);
        if text.is_empty() {
            continue;
        }
        number += 1;
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            number,
            format_timestamp(cue.start_ms, '.'),
            format_timestamp(cue.end_ms, '.'),
            text
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_srt_with_index_and_multiline_text() {
        let src = "1\r\n00:00:01,500 --> 00:00:04,000\r\nHello\r\n<i>world</i>\r\n\r\n2\r\n00:00:05,000 --> 00:00:06,250\r\nSecond\r\n";
        let cues = parse_subtitle_bytes(src.as_bytes(), None).unwrap().cues;
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_ms, 1_500);
        assert_eq!(cues[0].end_ms, 4_000);
        assert_eq!(cues[0].text, "Hello\nworld");
    }

    #[test]
    fn parses_vtt_header_settings_and_short_times() {
        let src = "WEBVTT\n\nNOTE ignored\n\ncue-1\n00:01.000 --> 00:03.000 align:start\nПривет\n\n00:00:04.000 --> 00:00:05.000\n<c>Мир</c>\n";
        let doc = parse_subtitle_bytes(src.as_bytes(), None).unwrap();
        assert_eq!(doc.format, SubtitleFormat::Vtt);
        assert_eq!(doc.cues[0].start_ms, 1_000);
        assert_eq!(doc.cues[0].text, "Привет");
        assert_eq!(doc.cues[1].text, "Мир");
    }

    #[test]
    fn parses_ass_dialogue_and_override_tags() {
        let src = "[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.50,0:00:03.25,Default,,0,0,0,,{\\an8}Hello\\Nworld\n";
        let cues = parse_ass(src).unwrap();
        assert_eq!(cues[0].start_ms, 1_500);
        assert_eq!(cues[0].end_ms, 3_250);
        assert_eq!(cues[0].text, "Hello\nworld");
    }

    #[test]
    fn invalid_timing_is_an_error() {
        let src = "1\n00:00:09,000 --> 00:00:01,000\nBackwards\n";
        assert!(parse_srt(src).is_err());
    }

    #[test]
    fn empty_document_is_an_error() {
        assert!(parse_subtitle_bytes(b"", None).is_err());
        assert!(parse_srt("no cues here").is_err());
    }

    #[test]
    fn srt_output_is_round_trippable() {
        let cues = vec![
            SubtitleCue::new(0, 1_234, "one"),
            SubtitleCue::new(3_600_000, 3_601_500, "two"),
        ];
        let srt = to_srt(&cues);
        assert!(srt.contains("00:00:00,000 --> 00:00:01,234"));
        assert_eq!(parse_srt(&srt).unwrap(), cues);
    }

    #[test]
    fn timestamps_accept_comma_and_dot() {
        assert_eq!(parse_timestamp("01:02:03,004"), Some(3_723_004));
        assert_eq!(parse_timestamp("02:03.5"), Some(123_500));
        assert_eq!(parse_timestamp("bad"), None);
    }

    #[test]
    fn lone_angle_brackets_and_entities_are_preserved_without_double_decoding() {
        assert_eq!(strip_html_tags("a < b"), "a < b");
        assert_eq!(strip_html_tags("a < b <i>c</i>"), "a < b c");
        assert_eq!(strip_html_tags("Fish &amp; Chips"), "Fish & Chips");
        assert_eq!(strip_html_tags("&amp;lt;"), "&lt;");
    }

    #[test]
    fn vtt_output_escapes_markup_and_round_trips() {
        let cues = vec![
            SubtitleCue::new(1_000, 2_500, "Fish & Chips <i>today</i>"),
            SubtitleCue::new(3_000, 4_000, "a < b > c --> d"),
            SubtitleCue::new(5_000, 6_000, "первая\n\nвторая"),
        ];
        let vtt = to_vtt(&cues);
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(vtt.contains("Fish &amp; Chips &lt;i&gt;today&lt;/i&gt;"));
        assert!(vtt.contains("a &lt; b &gt; c --&gt; d"));
        assert!(vtt.contains("первая\nвторая\n\n"));
        assert!(!vtt.contains("<i>"));
        // Blank lines inside the payload are removed, not emitted as cue breaks.
        assert_eq!(vtt.matches("\n\n").count(), 4);
        let parsed = parse_vtt(&vtt).unwrap();
        assert_eq!(parsed.len(), 3);
        // Entities come back as literal characters (a raw `<i>` would have been
        // treated as a formatting tag by both browsers and strip_html_tags).
        assert_eq!(parsed[0].text, "Fish & Chips <i>today</i>");
        assert_eq!(parsed[1].text, "a < b > c --> d");
        assert_eq!(parsed[2].text, "первая\nвторая");
    }

    #[test]
    fn vtt_output_survives_cp1251_and_ass_inputs() {
        let cp1251 = b"1\r\n00:00:01,000 --> 00:00:02,000\r\n\xcf\xf0\xe8\xe2\xe5\xf2 & \xec\xe8\xf0\r\n";
        let doc = parse_subtitle_bytes(cp1251, None).unwrap();
        let vtt = to_vtt(&doc.cues);
        assert!(vtt.contains("Привет &amp; мир"));
        let ass = "[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8}R&D <3\\Nnext\n";
        let doc = parse_subtitle_bytes(ass.as_bytes(), None).unwrap();
        let vtt = to_vtt(&doc.cues);
        assert!(vtt.contains("R&amp;D &lt;3\nnext"));
        assert_eq!(parse_vtt(&vtt).unwrap()[0].text, "R&D <3\nnext");
    }

    #[test]
    fn oversized_subtitle_file_is_rejected_before_parsing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.srt");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_SUBTITLE_FILE_BYTES + 1).unwrap();
        drop(file);
        let error = parse_subtitle_file(&path).unwrap_err();
        assert!(matches!(error, SubtitleError::Malformed(_)));
        assert!(error.to_string().contains("too large"));
        // A regular small file still parses.
        let small = dir.path().join("small.srt");
        std::fs::write(&small, "1\n00:00:01,000 --> 00:00:02,000\nOK\n").unwrap();
        assert_eq!(parse_subtitle_file(&small).unwrap().cues.len(), 1);
    }

    #[test]
    fn unclosed_ass_override_block_keeps_text() {
        assert_eq!(strip_ass_overrides("{\\an8}Hello"), "Hello");
        assert_eq!(strip_ass_overrides("{not closed"), "{not closed");
        assert_eq!(strip_ass_overrides("a { b"), "a { b");
    }
}
