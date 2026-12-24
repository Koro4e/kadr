//! Finds subtitle files that live next to a video file.
//!
//! Supported layouts:
//! - `Movie.mkv` + `Movie.srt` / `Movie.ru.srt` / `Movie.en.forced.srt`
//! - `Subs/Movie.de.ass` and `Subtitles/Movie.fr.vtt`

use crate::classify::classify_subtitle_type;
use crate::parser::SubtitleFormat;
use crate::SubtitleType;
use crate::SubtitleError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleSidecar {
    pub path: PathBuf,
    pub language: Option<String>,
    pub format: SubtitleFormat,
    pub forced: bool,
    pub sdh: bool,
    /// Semantic kind derived from the sidecar file name: `subtitles` (default),
    /// `captions` (SDH/CC/hearing impaired) or `descriptions` (audio description).
    /// Serialized as `"type"` in API responses; kept additive for old clients.
    #[serde(rename = "type", default)]
    pub r#type: SubtitleType,
}

fn normalize_language(token: &str) -> Option<String> {
    let lower = token.trim().to_ascii_lowercase();
    match lower.as_str() {
        "rus" | "russian" => Some("ru".into()),
        "eng" | "english" => Some("en".into()),
        "ukr" | "ukrainian" => Some("uk".into()),
        "ger" | "deu" | "german" => Some("de".into()),
        "fre" | "fra" | "french" => Some("fr".into()),
        "spa" | "spanish" => Some("es".into()),
        "ita" | "italian" => Some("it".into()),
        "jpn" | "japanese" => Some("ja".into()),
        "kor" | "korean" => Some("ko".into()),
        "chi" | "zho" | "chinese" => Some("zh".into()),
        _ => {
            let mut parts = lower.split('-');
            let first = parts.next()?;
            if (2..=3).contains(&first.len())
                && first.chars().all(|c| c.is_ascii_alphabetic())
                && parts.all(|p| {
                    (2..=4).contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphanumeric())
                })
            {
                Some(lower)
            } else {
                None
            }
        }
    }
}

fn suffix_tokens(video_stem: &str, sidecar_stem: &str) -> Option<Vec<String>> {
    if sidecar_stem.eq_ignore_ascii_case(video_stem) {
        return Some(Vec::new());
    }
    let prefix = format!("{video_stem}.");
    if !sidecar_stem
        .to_ascii_lowercase()
        .starts_with(&prefix.to_ascii_lowercase())
    {
        return None;
    }
    Some(
        sidecar_stem[prefix.len()..]
            .split('.')
            .map(|t| t.trim().to_ascii_lowercase())
            .filter(|t| !t.is_empty())
            .collect(),
    )
}

fn classify(video_stem: &str, path: &Path) -> Option<SubtitleSidecar> {
    let stem = path.file_stem()?.to_str()?;
    let tokens = suffix_tokens(video_stem, stem)?;
    let format = SubtitleFormat::from_path(path)?;
    let mut language = None;
    let mut forced = false;
    let mut sdh = false;
    for token in &tokens {
        if token == "forced" {
            forced = true;
        } else if token == "sdh" || token == "hi" {
            sdh = true;
        } else if language.is_none() {
            language = normalize_language(token);
        }
    }
    // Only the suffix after the video stem is inspected (plus the file's own
    // parent folder when it is a dedicated captions/AD folder), never the
    // movie title itself: "Success" must not turn into captions.
    let mut type_text = tokens.join(" ");
    if let Some(parent) = path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()) {
        let lower = parent.to_ascii_lowercase();
        if matches!(lower.as_str(), "sdh" | "cc" | "captions" | "audio description" | "audio-description" | "ad" | "тифлокомментарий") {
            type_text.push(' ');
            type_text.push_str(&lower);
        }
    }
    let r#type = classify_subtitle_type(&type_text);
    Some(SubtitleSidecar {
        path: path.to_owned(),
        language,
        format,
        forced,
        sdh,
        r#type,
    })
}

fn collect_dir(
    dir: &Path,
    video_stem: &str,
    out: &mut BTreeSet<(PathBuf, Option<String>, bool)>,
) -> Result<(), SubtitleError> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return Ok(()),
        Err(e) => return Err(SubtitleError::Io(e)),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(sidecar) = classify(video_stem, &path) {
            out.insert((sidecar.path, sidecar.language, sidecar.forced));
        }
    }
    Ok(())
}

/// Return all sidecars for `video`, sorted by path. Missing or unreadable
/// directories are treated as "no subtitles", not as a fatal error.
pub fn find_sidecars(video: &Path) -> Result<Vec<SubtitleSidecar>, SubtitleError> {
    let Some(video_stem) = video.file_stem().and_then(|s| s.to_str()) else {
        return Err(SubtitleError::Config(
            "video path has no usable file name".into(),
        ));
    };
    let parent = video.parent().unwrap_or_else(|| Path::new("."));
    let mut paths = BTreeSet::new();
    collect_dir(parent, video_stem, &mut paths)?;
    for sub in ["Subs", "Subtitles", "subs", "subtitles"] {
        collect_dir(&parent.join(sub), video_stem, &mut paths)?;
    }
    let mut result: Vec<SubtitleSidecar> = paths
        .into_iter()
        .filter_map(|(path, _, _)| classify(video_stem, &path))
        .collect();
    // On case-insensitive filesystems "Subs" and "subs" are the same folder
    // but differ as PathBuf values, so deduplicate by the lowercase path.
    result.sort_by_key(|s| s.path.to_string_lossy().to_ascii_lowercase());
    result.dedup_by(|a, b| {
        a.path
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.path.to_string_lossy())
    });
    Ok(result)
}

pub fn parse_sidecar(sidecar: &SubtitleSidecar) -> Result<crate::SubtitleDocument, SubtitleError> {
    crate::parser::parse_subtitle_file(&sidecar.path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn touch(path: &Path) {
        fs::write(path, "1\n00:00:01,000 --> 00:00:02,000\nx\n").unwrap();
    }

    #[test]
    fn finds_languages_and_flags() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("Movie.mkv");
        touch(&video);
        touch(&dir.path().join("Movie.srt"));
        touch(&dir.path().join("Movie.ru.srt"));
        touch(&dir.path().join("Movie.en.forced.vtt"));
        touch(&dir.path().join("Movie2.en.srt"));
        let subs = dir.path().join("Subs");
        fs::create_dir(&subs).unwrap();
        touch(&subs.join("Movie.de.ass"));

        let found = find_sidecars(&video).unwrap();
        assert_eq!(found.len(), 4);
        let ru = found
            .iter()
            .find(|s| s.language.as_deref() == Some("ru"))
            .unwrap();
        assert_eq!(ru.format, SubtitleFormat::Srt);
        let forced = found
            .iter()
            .find(|s| s.language.as_deref() == Some("en"))
            .unwrap();
        assert!(forced.forced);
        assert_eq!(forced.format, SubtitleFormat::Vtt);
        assert!(found.iter().any(|s| s.language.as_deref() == Some("de")));
        assert!(found.iter().any(|s| s.language.is_none()));
    }

    #[test]
    fn classifies_sidecar_types_from_file_name() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("Success.mkv");
        touch(&video);
        for name in [
            "Success.ru.srt",
            "Success.ru.sdh.srt",
            "Success.en.cc.vtt",
            "Success.en.hearing-impaired.srt",
            "Success.de.audio-description.ass",
            "Success.fr.ad.vtt",
            "Success.ru.для_слабослышащих.srt",
            "Success.ru.тифлокомментарий.srt",
        ] {
            touch(&dir.path().join(name));
        }
        let found = find_sidecars(&video).unwrap();
        let kind = |name: &str| {
            found
                .iter()
                .find(|s| s.path.file_name().and_then(|n| n.to_str()) == Some(name))
                .unwrap_or_else(|| panic!("missing {name}"))
                .r#type
        };
        assert_eq!(kind("Success.ru.srt"), SubtitleType::Subtitles);
        assert_eq!(kind("Success.ru.sdh.srt"), SubtitleType::Captions);
        assert_eq!(kind("Success.en.cc.vtt"), SubtitleType::Captions);
        assert_eq!(kind("Success.en.hearing-impaired.srt"), SubtitleType::Captions);
        assert_eq!(kind("Success.de.audio-description.ass"), SubtitleType::Descriptions);
        assert_eq!(kind("Success.fr.ad.vtt"), SubtitleType::Descriptions);
        assert_eq!(kind("Success.ru.для_слабослышащих.srt"), SubtitleType::Captions);
        assert_eq!(kind("Success.ru.тифлокомментарий.srt"), SubtitleType::Descriptions);
        // Language parsing is untouched by the type token.
        let sdh = found.iter().find(|s| s.path.ends_with("Success.ru.sdh.srt")).unwrap();
        assert_eq!(sdh.language.as_deref(), Some("ru"));
        assert!(sdh.sdh);
        assert_eq!(sdh.format, SubtitleFormat::Srt);
    }

    #[test]
    fn ignores_other_videos() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("Show.S01E01.mkv");
        touch(&video);
        touch(&dir.path().join("Show.S01E02.ru.srt"));
        assert!(find_sidecars(&video).unwrap().is_empty());
    }

    #[test]
    fn missing_directory_is_not_fatal() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("missing.mkv");
        assert!(find_sidecars(&video).unwrap().is_empty());
    }
}
