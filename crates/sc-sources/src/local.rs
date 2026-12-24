//! Local folder library. Scans read-only, never creates metadata titles by
//! itself: the host decides which files to match to catalog entries.

use crate::{SourceError, SourceInfo, SourceKind, SourceRequest, StreamSource};
use async_trait::async_trait;
use regex::Regex;
use sc_core::{CandidateId, MediaKind, Quality, SourceOrigin, StreamCandidate, StreamProtocol};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const VIDEO_EXTENSIONS: &[&str] = &[
    "mkv", "mp4", "avi", "mov", "webm", "m4v", "ts", "m2ts", "mpg", "mpeg", "wmv", "flv",
];

fn season_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|[.\s_\-])s(\d{1,2})[ ._\-]?e(\d{1,3})(?:[.\s_\-]|$)")
            .expect("season regex")
    })
}

fn alt_season_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|[.\s_\-])(\d{1,2})x(\d{1,3})(?:[.\s_\-]|$)").expect("alt regex")
    })
}

fn year_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?:^|[^0-9])((?:18|19|20)\d{2})").expect("year regex"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalMediaFile {
    pub id: String,
    pub path: PathBuf,
    pub title: String,
    pub year: Option<u16>,
    pub kind: MediaKind,
    pub season: Option<u16>,
    pub episode: Option<u16>,
    pub size_bytes: u64,
}

impl LocalMediaFile {
    pub fn display_name(&self) -> String {
        match (self.season, self.episode) {
            (Some(season), Some(episode)) => {
                format!("{} S{season:02}E{episode:02}", self.title)
            }
            _ => self.title.clone(),
        }
    }
}

pub struct LocalLibrarySource {
    id: String,
    display_name: String,
    roots: Vec<PathBuf>,
}

impl LocalLibrarySource {
    pub fn new(
        id: impl Into<String>,
        display_name: impl Into<String>,
        roots: Vec<PathBuf>,
    ) -> Result<Self, SourceError> {
        let id = id.into();
        if id.trim().is_empty() || id.len() > 120 {
            return Err(SourceError::Invalid(
                "local source id must be 1..=120 characters".into(),
            ));
        }
        let display_name = display_name.into();
        if display_name.trim().is_empty() {
            return Err(SourceError::Invalid(
                "local source needs a display name".into(),
            ));
        }
        Ok(Self {
            id,
            display_name,
            roots,
        })
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    pub fn scan(&self) -> Result<Vec<LocalMediaFile>, SourceError> {
        let mut files = Vec::new();
        let mut visited = HashSet::new();
        let mut stack: Vec<PathBuf> = self.roots.iter().rev().cloned().collect();
        while let Some(dir) = stack.pop() {
            let canonical = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if !visited.insert(canonical) {
                continue;
            }
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound
                            | std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    continue;
                }
                Err(e) => return Err(SourceError::Invalid(e.to_string())),
            };
            let mut subdirs = Vec::new();
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if file_type.is_dir() {
                    subdirs.push(path);
                    continue;
                }
                if !is_video(&path) {
                    continue;
                }
                let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if let Some(mut file) = describe_file(&path, size_bytes) {
                    file.id = format!("local:{}", path_hash(&path));
                    files.push(file);
                }
            }
            subdirs.sort_by_key(|p| p.to_string_lossy().to_ascii_lowercase());
            for dir in subdirs.into_iter().rev() {
                stack.push(dir);
            }
        }
        files.sort_by_key(|f| f.path.to_string_lossy().to_ascii_lowercase());
        files.dedup_by(|a, b| a.path == b.path);
        Ok(files)
    }
}

fn is_video(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| VIDEO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn path_hash(path: &Path) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in path.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn clean_title(raw: &str) -> String {
    const TAGS: &[&str] = &[
        "480p", "576p", "720p", "1080p", "1440p", "2160p", "4320p", "4k", "uhd", "hdr", "hdr10",
        "dv", "bluray", "blu-ray", "bdrip", "brrip", "webrip", "web-dl", "webdl", "hdtv", "dvdrip",
        "x264", "x265", "h264", "h265", "hevc", "av1", "aac", "ac3", "dts", "ddp", "atmos", "rus",
        "eng", "proper", "repack", "remux",
    ];
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in raw.chars() {
        if ch.is_alphanumeric() || ch == '\'' || ch == '&' {
            current.push(ch);
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words.retain(|word| !TAGS.contains(&word.to_ascii_lowercase().as_str()));
    words.join(" ")
}

fn describe_file(path: &Path, size_bytes: u64) -> Option<LocalMediaFile> {
    let stem = path.file_stem()?.to_str()?;
    let season_hit = season_re()
        .captures(stem)
        .or_else(|| alt_season_re().captures(stem));
    let (base, season, episode) = match season_hit {
        Some(caps) => {
            let whole = caps.get(0)?;
            let season = caps.get(1)?.as_str().parse::<u16>().ok();
            let episode = caps.get(2)?.as_str().parse::<u16>().ok();
            (&stem[..whole.start()], season, episode)
        }
        None => (stem, None, None),
    };
    let year_match = year_re()
        .captures_iter(base)
        .filter_map(|caps| {
            let group = caps.get(1)?;
            let next_is_digit = base[group.end()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit());
            if next_is_digit {
                return None;
            }
            Some((group.start(), group.as_str().parse::<u16>().ok()?))
        })
        .last();
    let (title_raw, year) = match year_match {
        Some((start, year)) => (&base[..start], Some(year)),
        None => (base, None),
    };
    let mut title = clean_title(title_raw);
    if title.is_empty() {
        title = clean_title(base);
    }
    if title.is_empty() {
        return None;
    }
    let kind = if season.is_some() && episode.is_some() {
        MediaKind::Series
    } else {
        MediaKind::Movie
    };
    Some(LocalMediaFile {
        id: String::new(),
        path: path.to_owned(),
        title,
        year,
        kind,
        season,
        episode,
        size_bytes,
    })
}

pub fn describe_local_file(path: &Path, size_bytes: u64) -> Option<LocalMediaFile> {
    describe_file(path, size_bytes)
}

fn quality_from_name(path: &Path) -> Quality {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let height = ["4320", "2160", "1440", "1080", "720", "576", "480"]
        .iter()
        .find(|h| stem.contains(&format!("{h}p")))
        .and_then(|h| h.parse::<u16>().ok());
    Quality {
        height,
        bitrate_kbps: None,
    }
}

fn subtitle_languages(path: &Path) -> Vec<String> {
    let mut languages = BTreeSet::new();
    if let Ok(sidecars) = sc_subtitles::find_sidecars(path) {
        for sidecar in sidecars {
            if let Some(language) = sidecar.language {
                languages.insert(language);
            }
        }
    }
    languages.into_iter().collect()
}

#[async_trait]
impl StreamSource for LocalLibrarySource {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn kind(&self) -> SourceKind {
        SourceKind::Local
    }

    async fn probe(&self) -> Result<SourceInfo, SourceError> {
        let existing = self.roots.iter().filter(|root| root.is_dir()).count();
        if existing == 0 {
            return Err(SourceError::NotFound);
        }
        Ok(SourceInfo {
            id: self.id.clone(),
            display_name: self.display_name.clone(),
            kind: SourceKind::Local,
            available: true,
            description: Some(format!("{existing} library folder(s)")),
        })
    }

    async fn candidates(
        &self,
        request: &SourceRequest,
    ) -> Result<Vec<StreamCandidate>, SourceError> {
        let query = request.query.trim().to_ascii_lowercase();
        let mut candidates = Vec::new();
        for file in self.scan()? {
            if let Some(title_id) = &request.title_id {
                if &file.id != title_id {
                    continue;
                }
            } else if !query.is_empty()
                && !file.title.to_ascii_lowercase().contains(&query)
                && !file
                    .path
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .contains(&query)
            {
                continue;
            }
            if request.year.is_some() && request.year != file.year {
                continue;
            }
            if request.kind.is_some() && request.kind != Some(file.kind) {
                continue;
            }
            if request.season.is_some() && request.season != file.season {
                continue;
            }
            if request.episode.is_some() && request.episode != file.episode {
                continue;
            }
            let Ok(url) = url::Url::from_file_path(&file.path) else {
                continue;
            };
            let candidate = StreamCandidate {
                id: CandidateId::new(file.id.clone())
                    .map_err(|e| SourceError::Invalid(e.to_string()))?,
                source_id: self.id.clone(),
                title: file.display_name(),
                url,
                protocol: StreamProtocol::Local,
                quality: quality_from_name(&file.path),
                audio_languages: Vec::new(),
                subtitle_languages: subtitle_languages(&file.path),
                headers: Default::default(),
                expires_at: None,
                origin: SourceOrigin::builtin(),
            };
            candidate
                .validate(false)
                .map_err(|e| SourceError::Policy(e.message))?;
            candidates.push(candidate);
        }
        Ok(candidates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn touch(dir: &Path, rel: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"x").unwrap();
    }

    #[test]
    fn parses_movies_and_episodes() {
        let movie = describe_file(Path::new("The.Matrix.1999.1080p.BluRay.x264.mkv"), 10).unwrap();
        assert_eq!(movie.title, "The Matrix");
        assert_eq!(movie.year, Some(1999));
        assert_eq!(movie.kind, MediaKind::Movie);
        let episode = describe_file(Path::new("Show.Name.S02E05.720p.mkv"), 10).unwrap();
        assert_eq!(episode.title, "Show Name");
        assert_eq!(episode.season, Some(2));
        assert_eq!(episode.episode, Some(5));
        assert_eq!(episode.kind, MediaKind::Series);
        let alt = describe_file(Path::new("Another Show 1x07.mkv"), 10).unwrap();
        assert_eq!(alt.season, Some(1));
        assert_eq!(alt.episode, Some(7));
    }

    #[test]
    fn title_year_is_not_swallowed() {
        let movie = describe_file(Path::new("1917.2019.2160p.mkv"), 10).unwrap();
        assert_eq!(movie.title, "1917");
        assert_eq!(movie.year, Some(2019));
        let blade = describe_file(Path::new("Blade.Runner.2049.2017.mkv"), 10).unwrap();
        assert_eq!(blade.title, "Blade Runner 2049");
        assert_eq!(blade.year, Some(2017));
    }

    #[tokio::test]
    async fn scans_nested_folders_and_builds_file_candidates() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "Movies/The.Matrix.1999.1080p.mkv");
        touch(dir.path(), "Shows/Show.S01E02.720p.mkv");
        touch(dir.path(), "Shows/Show.S01E02.720p.ru.srt");
        touch(dir.path(), "notes.txt");
        let source =
            LocalLibrarySource::new("local", "Local", vec![dir.path().to_path_buf()]).unwrap();
        let files = source.scan().unwrap();
        assert_eq!(files.len(), 2);
        let request = SourceRequest {
            query: "matrix".into(),
            ..SourceRequest::default()
        };
        let candidates = source.candidates(&request).await.unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].protocol, StreamProtocol::Local);
        assert_eq!(candidates[0].url.scheme(), "file");
        assert_eq!(candidates[0].quality.height, Some(1080));
        assert!(candidates[0].validate(false).is_ok());

        let series = source
            .candidates(&SourceRequest {
                query: "show".into(),
                ..SourceRequest::default()
            })
            .await
            .unwrap();
        assert_eq!(series[0].subtitle_languages, vec!["ru"]);
        assert!(series[0].title.contains("S01E02"));
    }

    #[tokio::test]
    async fn missing_roots_fail_probe_and_return_no_candidates() {
        let source = LocalLibrarySource::new(
            "local",
            "Local",
            vec![PathBuf::from("Z:\\definitely-not-here")],
        )
        .unwrap();
        assert!(source.probe().await.is_err());
        assert!(source
            .candidates(&SourceRequest::default())
            .await
            .unwrap()
            .is_empty());
    }

    #[test]
    fn path_hashes_keep_case_sensitive_paths_distinct() {
        assert_ne!(
            path_hash(Path::new("Movies/Case.mkv")),
            path_hash(Path::new("movies/case.mkv"))
        );
    }
}
