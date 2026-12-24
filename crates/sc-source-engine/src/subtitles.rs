//! Minimal subtitle handling for the proxy (§7): detect SRT vs WebVTT and
//! convert SRT to WebVTT once. No network, no storage.

/// Does the body look like an SRT file? (timestamps with commas, optional
/// numeric cue index lines, no leading `WEBVTT`).
pub fn looks_like_srt(text: &str) -> bool {
    let head = text.trim_start_matches('\u{feff}');
    if head.trim_start().starts_with("WEBVTT") {
        return false;
    }
    head.lines().take(64).any(|l| {
        let l = l.trim();
        // 00:00:01,000 --> 00:00:04,000
        l.len() >= 29
            && l.contains("-->")
            && l.split("-->").next().map(|t| t.trim().contains(',')).unwrap_or(false)
    })
}

pub fn looks_like_vtt(text: &str) -> bool {
    text.trim_start_matches('\u{feff}').trim_start().starts_with("WEBVTT")
}

fn srt_time_to_vtt(t: &str) -> String {
    // "00:00:01,000" → "00:00:01.000"; tolerate "0:00:01,000" and spaces.
    let mut s = t.trim().replace(',', ".");
    if let Some((h, rest)) = s.split_once(':') {
        if h.len() == 1 {
            s = format!("0{h}:{rest}");
        }
    }
    s
}

/// Convert SubRip (SRT) to WebVTT. Handles BOM, CRLF, numeric cue indices,
/// comma millisecond separators, and cue settings after the timestamp line.
pub fn srt_to_vtt(input: &str) -> String {
    let normalized = input.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let raw: Vec<&str> = normalized.lines().collect();
    let mut body: Vec<String> = Vec::with_capacity(raw.len());
    for (i, line) in raw.iter().enumerate() {
        let trimmed = line.trim();
        // SRT cue index: a bare integer line immediately before a timing line.
        if looks_like_index(line) {
            let next = raw[i + 1..].iter().find(|l| !l.trim().is_empty());
            if next.map(|n| n.contains("-->")).unwrap_or(false) {
                continue;
            }
        }
        if trimmed.contains("-->") {
            let (a, b) = trimmed.split_once("-->").unwrap_or((trimmed, ""));
            let mut parts = b.trim().splitn(2, char::is_whitespace);
            let end = parts.next().unwrap_or("");
            let rest = parts.next().unwrap_or("").trim();
            let mut out = format!("{} --> {}", srt_time_to_vtt(a), srt_time_to_vtt(end));
            if !rest.is_empty() {
                out.push(' ');
                out.push_str(rest);
            }
            body.push(out);
        } else {
            body.push(line.to_string());
        }
    }
    // Trim leading/trailing blank lines and collapse runs of blank lines to one.
    while body.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
        body.remove(0);
    }
    while body.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        body.pop();
    }
    let mut out = String::from("WEBVTT\n\n");
    let mut blank_run = 0usize;
    for l in body {
        if l.trim().is_empty() {
            blank_run += 1;
            if blank_run > 1 {
                continue;
            }
        } else {
            blank_run = 0;
        }
        out.push_str(&l);
        out.push('\n');
    }
    out
}

fn looks_like_index(line: &str) -> bool {
    let t = line.trim();
    !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SRT: &str = "1\r\n00:00:01,000 --> 00:00:04,000\r\nHello world\r\n\r\n2\r\n00:00:05,500 --> 00:00:07,250\r\nSecond line\r\nwith two rows\r\n\r\n3\r\n00:01:00,001 --> 00:01:02,000\r\nThird\r\n";

    #[test]
    fn detects_formats() {
        assert!(looks_like_srt(SRT));
        assert!(!looks_like_vtt(SRT));
        let vtt = srt_to_vtt(SRT);
        assert!(looks_like_vtt(&vtt));
        assert!(!looks_like_srt(&vtt));
        assert!(!looks_like_srt("plain text"));
        assert!(looks_like_vtt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n"));
    }

    #[test]
    fn converts_srt_to_vtt() {
        let vtt = srt_to_vtt(SRT);
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(vtt.contains("00:00:01.000 --> 00:00:04.000\nHello world\n"));
        assert!(vtt.contains("00:00:05.500 --> 00:00:07.250\nSecond line\nwith two rows\n"));
        assert!(vtt.contains("00:01:00.001 --> 00:01:02.000\nThird\n"));
        assert!(!vtt.contains("\r"));
        assert!(!vtt.contains(",000"));
        // Cue indices removed: no line that is just "1"/"2"/"3" right before timings
        let lines: Vec<&str> = vtt.lines().collect();
        for (i, l) in lines.iter().enumerate() {
            if l.contains("-->") {
                let prev = lines[i - 1].trim();
                assert!(prev.is_empty() || !prev.bytes().all(|b| b.is_ascii_digit()), "index line left before {l}");
            }
        }
        // Idempotent for already-VTT text passed through srt_to_vtt? (header would duplicate) — not required.
    }

    #[test]
    fn handles_cue_settings_and_short_hours() {
        let vtt = srt_to_vtt("1\n0:00:01,500 --> 0:00:03,000 align:start position:10%\nHi\n");
        assert!(vtt.contains("00:00:01.500 --> 00:00:03.000 align:start position:10%"), "{vtt}");
    }
}
