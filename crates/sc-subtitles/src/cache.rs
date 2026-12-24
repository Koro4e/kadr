//! File-backed subtitle cache indexed in `sc-store`.
//!
//! The index row lives in SQLite (`subtitle_cache`), the payload is written
//! under the host-owned cache directory. Downloaded subtitles are usually
//! small, so the file operations are synchronous and short.

use crate::parser::SubtitleFormat;
use crate::SubtitleError;
use chrono::{DateTime, Utc};
use sc_store::{CachedSubtitle, Store};
use std::path::{Path, PathBuf};

pub struct SubtitleCache {
    dir: PathBuf,
}

pub struct NewCachedSubtitle<'a> {
    pub title_id: Option<&'a str>,
    pub language: &'a str,
    pub format: SubtitleFormat,
    pub provider: &'a str,
    pub license: Option<&'a str>,
    pub attribution: Option<&'a str>,
    pub content: &'a [u8],
}

/// Stable 128-bit FNV-1a pair. Used only as a cache key; it is not a
/// cryptographic signature.
pub fn content_hash(bytes: &[u8]) -> String {
    fn fnv(bytes: &[u8], seed: u64) -> u64 {
        let mut hash = seed;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }
    let first = fnv(bytes, 0xcbf2_9ce4_8422_2325);
    let second = fnv(bytes, 0x8422_2325_cbf2_9ce4);
    format!("{first:016x}{second:016x}")
}

impl SubtitleCache {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn save(
        &self,
        store: &Store,
        new: NewCachedSubtitle<'_>,
        now: DateTime<Utc>,
    ) -> Result<CachedSubtitle, SubtitleError> {
        if new.content.is_empty() {
            return Err(SubtitleError::Malformed(
                "refusing to cache an empty subtitle".into(),
            ));
        }
        if new.language.trim().is_empty() {
            return Err(SubtitleError::Config(
                "cached subtitle needs a language".into(),
            ));
        }
        std::fs::create_dir_all(&self.dir)?;
        let hash = content_hash(new.content);
        let path = self.dir.join(format!("{hash}.{}", new.format.as_str()));
        std::fs::write(&path, new.content)?;
        let cached = CachedSubtitle {
            content_hash: hash,
            title_id: new.title_id.map(ToOwned::to_owned),
            language: new.language.to_ascii_lowercase(),
            format: new.format.as_str().to_owned(),
            provider: new.provider.to_owned(),
            license: new.license.map(ToOwned::to_owned),
            attribution: new.attribution.map(ToOwned::to_owned),
            path: path.to_string_lossy().into_owned(),
            size_bytes: new.content.len() as u64,
            created_at: now,
            last_used_at: now,
        };
        store.put_subtitle(&cached)?;
        Ok(cached)
    }

    /// Loads a cached subtitle and updates `last_used_at`. A stale index row
    /// whose file vanished is reported as a miss rather than an error.
    pub fn load(
        &self,
        store: &Store,
        hash: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<(CachedSubtitle, Vec<u8>)>, SubtitleError> {
        let Some(cached) = store.get_subtitle(hash)? else {
            return Ok(None);
        };
        let bytes = match std::fs::read(&cached.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(SubtitleError::Io(e)),
        };
        store.touch_subtitle(hash, now)?;
        Ok(Some((cached, bytes)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn hash_is_stable_and_differs_for_similar_content() {
        let a = content_hash(b"hello");
        let b = content_hash(b"hellp");
        assert_eq!(a.len(), 32);
        assert_ne!(a, b);
        assert_eq!(a, content_hash(b"hello"));
    }

    #[test]
    fn round_trips_through_store_and_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let cache = SubtitleCache::new(dir.path());
        let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let saved = cache
            .save(
                &store,
                NewCachedSubtitle {
                    title_id: Some("tmdb:movie:1"),
                    language: "RU",
                    format: SubtitleFormat::Srt,
                    provider: "opensubtitles",
                    license: Some("CC-BY"),
                    attribution: Some("translator"),
                    content: b"1\n00:00:01,000 --> 00:00:02,000\nhi\n",
                },
                now,
            )
            .unwrap();
        assert_eq!(saved.language, "ru");
        assert!(Path::new(&saved.path).exists());
        let (row, bytes) = cache
            .load(&store, &saved.content_hash, now)
            .unwrap()
            .unwrap();
        assert_eq!(row.content_hash, saved.content_hash);
        assert!(bytes.starts_with(b"1\n00:00:01"));
        assert_eq!(store.subtitles_for_title("tmdb:movie:1").unwrap().len(), 1);
    }

    #[test]
    fn stale_file_is_a_cache_miss() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let cache = SubtitleCache::new(dir.path());
        let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let saved = cache
            .save(
                &store,
                NewCachedSubtitle {
                    title_id: None,
                    language: "en",
                    format: SubtitleFormat::Vtt,
                    provider: "manual",
                    license: None,
                    attribution: None,
                    content: b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n",
                },
                now,
            )
            .unwrap();
        std::fs::remove_file(&saved.path).unwrap();
        assert!(cache
            .load(&store, &saved.content_hash, now)
            .unwrap()
            .is_none());
    }
}
