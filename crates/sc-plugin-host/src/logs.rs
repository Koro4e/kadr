//! Per-plugin ring logs: bounded in-memory ring plus a size-capped file.
//!
//! * in-memory ring: at most `capacity` entries (default 200), oldest dropped;
//! * file: append-only, never grows above `max_file_bytes`; when a new line
//!   would overflow, the file is atomically rewritten from the newest ring
//!   entries that fit into half of the cap, then the line is appended.
//!
//! Every message passes `redact` so accidental secrets never reach the ring,
//! the file or the HTTP API.

use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const DEFAULT_LOG_CAPACITY: usize = 200;
pub const DEFAULT_LOG_FILE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    pub ts: String,
    pub level: LogLevel,
    pub message: String,
}

fn secret_patterns() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            Regex::new(r"(?i)\b(api[_-]?key|token|secret|password|passwd|authorization)\b(\s*[=:]\s*)([^\s&,;]+)").unwrap(),
            Regex::new(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}").unwrap(),
        ]
    })
}

/// Mask obvious credentials in a log message.
pub fn redact(message: &str) -> String {
    let patterns = secret_patterns();
    // Scheme credentials first (`Bearer <token>`), then `key=value` pairs.
    let masked = patterns[1].replace_all(message, "${1} ••••");
    patterns[0].replace_all(&masked, "${1}${2}••••").into_owned()
}

fn compact_ts(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Debug)]
pub struct RingLog {
    capacity: usize,
    max_file_bytes: usize,
    file: Option<PathBuf>,
    entries: VecDeque<LogEntry>,
}

impl RingLog {
    pub fn new(capacity: usize, max_file_bytes: usize, file: Option<PathBuf>) -> Self {
        let capacity = capacity.max(1);
        let max_file_bytes = max_file_bytes.max(1024);
        let mut log = Self {
            capacity,
            max_file_bytes,
            file,
            entries: VecDeque::with_capacity(capacity.min(256)),
        };
        log.load_existing();
        log
    }

    /// Restore the tail of an existing log file after a restart.
    fn load_existing(&mut self) {
        let Some(path) = &self.file else {
            return;
        };
        let Ok(bytes) = fs::read(path) else {
            return;
        };
        let start = bytes.len().saturating_sub(self.max_file_bytes);
        let text = String::from_utf8_lossy(&bytes[start..]);
        let mut lines: Vec<LogEntry> = text
            .lines()
            .filter_map(|line| serde_json::from_str::<LogEntry>(line).ok())
            .collect();
        if lines.len() > self.capacity {
            lines.drain(..lines.len() - self.capacity);
        }
        self.entries.extend(lines);
    }

    pub fn push(&mut self, level: LogLevel, message: &str) {
        self.push_at(level, message, Utc::now());
    }

    pub fn push_at(&mut self, level: LogLevel, message: &str, now: DateTime<Utc>) {
        let entry = LogEntry {
            ts: compact_ts(now),
            level,
            message: redact(message),
        };
        self.append_file(&entry);
        if self.entries.len() >= self.capacity {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }

    fn append_file(&mut self, entry: &LogEntry) {
        let Some(path) = self.file.clone() else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let Ok(line) = serde_json::to_string(entry) else {
            return;
        };
        let current = fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(0);
        if current + line.len() + 1 > self.max_file_bytes {
            self.rotate_file(&path);
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = file.write_all(line.as_bytes());
            let _ = file.write_all(b"\n");
        }
    }

    /// Atomically rewrite the file from the newest ring entries that fit into
    /// half of the cap, leaving room for new lines.
    fn rotate_file(&self, path: &Path) {
        let budget = self.max_file_bytes / 2;
        let mut kept: Vec<String> = Vec::new();
        let mut used = 0usize;
        for entry in self.entries.iter().rev() {
            let Ok(line) = serde_json::to_string(entry) else {
                continue;
            };
            if used + line.len() + 1 > budget {
                break;
            }
            used += line.len() + 1;
            kept.push(line);
        }
        kept.reverse();
        let mut body = kept.join("\n");
        if !body.is_empty() {
            body.push('\n');
        }
        let tmp = path.with_extension(format!("log.tmp-{}", std::process::id()));
        if fs::write(&tmp, body.as_bytes()).is_ok() {
            let _ = fs::rename(&tmp, path);
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }

    /// Entries oldest first.
    pub fn entries(&self) -> Vec<LogEntry> {
        self.entries.iter().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn file(&self) -> Option<&Path> {
        self.file.as_deref()
    }

    pub fn max_file_bytes(&self) -> usize {
        self.max_file_bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + secs, 0).unwrap()
    }

    #[test]
    fn ring_keeps_only_the_newest_entries() {
        let mut log = RingLog::new(5, 64 * 1024, None);
        for i in 0..12 {
            log.push_at(LogLevel::Info, &format!("сообщение {i}"), at(i));
        }
        let entries = log.entries();
        assert_eq!(entries.len(), 5);
        assert_eq!(entries.first().unwrap().message, "сообщение 7");
        assert_eq!(entries.last().unwrap().message, "сообщение 11");
        assert_eq!(log.capacity(), 5);
    }

    #[test]
    fn file_stays_under_the_cap_and_rotation_keeps_the_tail() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("demo.plugin.log");
        let cap = 4 * 1024;
        let mut log = RingLog::new(DEFAULT_LOG_CAPACITY, cap, Some(path.clone()));
        let payload = "x".repeat(120);
        for i in 0..300 {
            log.push_at(LogLevel::Info, &format!("строка {i} {payload}"), at(i));
        }
        let size = fs::metadata(&path).unwrap().len() as usize;
        assert!(size <= cap, "файл {size} байт превысил потолок {cap}");
        let text = fs::read_to_string(&path).unwrap();
        let lines: Vec<LogEntry> = text
            .lines()
            .map(|l| serde_json::from_str::<LogEntry>(l).unwrap())
            .collect();
        assert!(!lines.is_empty());
        // последняя строка всегда попадает в файл, старые вытесняются
        assert_eq!(lines.last().unwrap().message, log.entries().last().unwrap().message);
        assert!(lines.last().unwrap().message.starts_with("строка 299 "));
        assert!(lines.len() < 300);
        assert_eq!(log.len(), 200, "in-memory кольцо ограничено 200 записями");

        // После «рестарта» читается хвост файла.
        let restored = RingLog::new(DEFAULT_LOG_CAPACITY, cap, Some(path.clone()));
        assert_eq!(restored.entries().last().unwrap().message, log.entries().last().unwrap().message);
    }

    #[test]
    fn secrets_are_masked() {
        let text = redact("Authorization: Bearer abcdef123456 token=hunter2 password: p@ss api_key=k3y");
        assert!(!text.contains("hunter2"));
        assert!(!text.contains("p@ss"));
        assert!(!text.contains("k3y"));
        assert!(!text.contains("abcdef123456"));
        assert!(text.contains("••••"));
    }
}
