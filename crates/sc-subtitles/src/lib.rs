pub mod cache;
pub mod classify;
pub mod encoding;
mod error;
pub mod opensubtitles;
pub mod parser;
pub mod sidecar;

pub use cache::{content_hash, NewCachedSubtitle, SubtitleCache};
pub use classify::{classify_subtitle_type, highlight_ranges, search_cues, SubtitleType};
pub use encoding::{decode_subtitle_bytes, decode_text_strict, DecodedText};
pub use error::SubtitleError;
pub use opensubtitles::{
    DownloadedSubtitle, OpenSubtitlesClient, SubtitleSearchHit, SubtitleSearchQuery,
};
pub use parser::{
    parse_ass, parse_srt, parse_subtitle_bytes, parse_subtitle_file, parse_subtitle_text,
    parse_vtt, to_srt, to_vtt, SubtitleCue, SubtitleDocument, SubtitleFormat,
};
pub use sidecar::{find_sidecars, parse_sidecar, SubtitleSidecar};
