//! Kodi-style `.nfo` sidecar parser.
//!
//! The parser only reads data; it never executes anything from the file. Roots
//! `movie` and `tvshow` become [`Title`], `episodedetails` becomes [`Episode`].
//! Unknown elements are ignored so a modern Kodi NFO still loads on v1.
//!
//! task-70: the same files may also carry timeline data. [`parse_timeline_nfo`]
//! reads `<chapters>` and Kodi's `<fileinfo><streamdetails>`-independent
//! `<editorial><chapters>`/segment markers (`<intro>`, `<recap>`, `<credits>`,
//! `<preview>`, `<commercial>`) as well as the de-facto Kodi `<segments>` /
//! `<chapters>` blocks used by Jellyfin/Kodi episode NFOs.

use crate::provider::MetadataError;
use roxmltree::{Document, Node};
use sc_core::{
    AssetRef, Episode, ExternalIds, Genre, LocalizedText, MediaKind, Person, Rating, Title,
};
use std::path::Path;

fn malformed(message: impl Into<String>) -> MetadataError {
    MetadataError::Malformed(message.into())
}

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children()
        .find(|c| c.is_element() && c.tag_name().name() == name)
}

fn child_text(node: Node<'_, '_>, name: &str) -> Option<String> {
    child(node, name)
        .and_then(|n| n.text())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn child_texts(node: Node<'_, '_>, name: &str) -> Vec<String> {
    node.children()
        .filter(|c| c.is_element() && c.tag_name().name() == name)
        .filter_map(|c| c.text())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn looks_cyrillic(text: &str) -> bool {
    text.chars().any(|c| ('\u{0400}'..='\u{04ff}').contains(&c))
}

/// NFO files carry one language, so the text is placed in the matching slot
/// instead of being duplicated as both Russian and English.
pub fn localized(text: impl Into<String>) -> LocalizedText {
    let text = text.into();
    if looks_cyrillic(&text) {
        LocalizedText::ru_only(text)
    } else {
        LocalizedText::en_only(text)
    }
}

fn parse_year(raw: Option<String>) -> Option<u16> {
    raw.and_then(|s| s.get(..4).unwrap_or(&s).parse::<u16>().ok())
        .filter(|y| (1888..=2200).contains(y))
}

fn parse_u32(raw: Option<String>) -> Option<u32> {
    raw.and_then(|s| s.parse::<u32>().ok()).filter(|n| *n > 0)
}

fn parse_rating(raw: Option<String>) -> Option<Rating> {
    let value = raw?.replace(',', ".").parse::<f32>().ok()?;
    Rating::new(value).ok()
}

fn asset(raw: Option<String>) -> Option<AssetRef> {
    let raw = raw?;
    if raw.starts_with("https://") || raw.starts_with("http://") {
        Some(AssetRef::Remote(raw))
    } else {
        Some(AssetRef::Local(raw.into()))
    }
}

fn parse_artwork(root: Node<'_, '_>) -> sc_core::Artwork {
    let poster = child_text(root, "poster").or_else(|| child_text(root, "thumb"));
    let backdrop = child(root, "fanart")
        .and_then(|fanart| {
            fanart
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "thumb")
        })
        .and_then(|thumb| thumb.text())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| child_text(root, "backdrop"));
    sc_core::Artwork {
        poster: asset(poster),
        backdrop: asset(backdrop),
        logo: None,
    }
}

fn parse_external_ids(root: Node<'_, '_>) -> ExternalIds {
    let mut ids = ExternalIds::default();
    for node in root.children().filter(|c| c.is_element()) {
        let value = node.text().map(str::trim).filter(|s| !s.is_empty());
        match node.tag_name().name() {
            "uniqueid" => {
                let Some(value) = value else { continue };
                match node
                    .attribute("type")
                    .unwrap_or_default()
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "tmdb" => ids.tmdb = value.parse().ok(),
                    "imdb" => ids.imdb = Some(value.to_owned()),
                    "tvdb" => ids.tvdb = value.split('/').next().and_then(|v| v.parse().ok()),
                    "tvmaze" => ids.tvmaze = value.parse().ok(),
                    _ => {}
                }
            }
            "tmdbid" => ids.tmdb = value.and_then(|v| v.parse().ok()),
            "imdbid" => ids.imdb = value.map(ToOwned::to_owned),
            "tvdbid" => ids.tvdb = value.and_then(|v| v.parse().ok()),
            "tvmazeid" => ids.tvmaze = value.and_then(|v| v.parse().ok()),
            _ => {}
        }
    }
    ids
}

fn genres(root: Node<'_, '_>) -> Vec<Genre> {
    child_texts(root, "genre")
        .into_iter()
        .map(|g| Genre { name: localized(g) })
        .collect()
}

fn people(root: Node<'_, '_>, tag: &str) -> Vec<Person> {
    child_texts(root, tag)
        .into_iter()
        .map(|name| Person { name })
        .collect()
}

/// Parse a Kodi movie or tvshow NFO. `id` is the catalog id the host assigned.
pub fn parse_title_nfo(xml: &str, id: impl Into<String>) -> Result<Title, MetadataError> {
    let doc = Document::parse(xml).map_err(|e| malformed(format!("invalid NFO XML: {e}")))?;
    let root = doc.root_element();
    let kind = match root.tag_name().name() {
        "movie" => MediaKind::Movie,
        "tvshow" => MediaKind::Series,
        other => {
            return Err(malformed(format!(
                "NFO root must be <movie> or <tvshow>, got <{other}>"
            )))
        }
    };
    let title_text = child_text(root, "title")
        .or_else(|| child_text(root, "originaltitle"))
        .ok_or_else(|| malformed("NFO has no <title>"))?;
    let original_title = child_text(root, "originaltitle");
    let synopsis = child_text(root, "plot").or_else(|| child_text(root, "outline"));
    let cast = root
        .children()
        .filter(|c| c.is_element() && c.tag_name().name() == "actor")
        .filter_map(|actor| child_text(actor, "name"))
        .map(|name| Person { name })
        .collect();
    let seasons_count = if kind == MediaKind::Series {
        parse_u32(child_text(root, "totalseasons"))
            .or_else(|| {
                let count = child_texts(root, "season").len();
                (count > 0).then_some(count as u32)
            })
            .and_then(|n| u16::try_from(n).ok())
    } else {
        None
    };

    let title = Title {
        id: id.into(),
        kind,
        title: localized(title_text),
        original_title,
        year: parse_year(child_text(root, "year").or_else(|| child_text(root, "premiered"))),
        end_year: parse_year(child_text(root, "endyear")),
        rating: parse_rating(child_text(root, "rating")),
        genres: genres(root),
        runtime_minutes: parse_u32(child_text(root, "runtime")),
        seasons_count,
        synopsis: synopsis.map(localized),
        directors: people(root, "director"),
        cast,
        artwork: parse_artwork(root),
        external_ids: parse_external_ids(root),
    };
    title
        .validate()
        .map_err(|e| malformed(format!("NFO produced an invalid title: {e}")))?;
    Ok(title)
}

/// Parse an `episodedetails` NFO. Missing `<season>`/`<episode>` fall back to
/// values extracted from the file name by the scanner.
pub fn parse_episode_nfo(
    xml: &str,
    id: impl Into<String>,
    title_id: impl Into<String>,
    season: u16,
    episode: u16,
) -> Result<Episode, MetadataError> {
    let doc = Document::parse(xml).map_err(|e| malformed(format!("invalid NFO XML: {e}")))?;
    let root = doc.root_element();
    if root.tag_name().name() != "episodedetails" {
        return Err(malformed(format!(
            "episode NFO root must be <episodedetails>, got <{}>",
            root.tag_name().name()
        )));
    }
    let title_text = child_text(root, "title").ok_or_else(|| malformed("NFO has no <title>"))?;
    let season = child_text(root, "season")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|s| *s > 0)
        .unwrap_or(season);
    let episode_no = child_text(root, "episode")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|e| *e > 0)
        .unwrap_or(episode);
    let episode = Episode {
        id: id.into(),
        title_id: title_id.into(),
        season,
        episode: episode_no,
        title: localized(title_text),
        synopsis: child_text(root, "plot")
            .or_else(|| child_text(root, "outline"))
            .map(localized),
        runtime_minutes: parse_u32(child_text(root, "runtime")),
        air_date: child_text(root, "aired").or_else(|| child_text(root, "airdate")),
        still: asset(child_text(root, "thumb")),
    };
    episode
        .validate()
        .map_err(|e| malformed(format!("NFO produced an invalid episode: {e}")))?;
    Ok(episode)
}

/// Result of reading timeline annotations from an `.nfo` sidecar.
#[derive(Debug, Clone, Default)]
pub struct NfoTimeline {
    pub chapters: Vec<sc_core::Chapter>,
    pub segments: Vec<sc_core::MediaSegment>,
}

/// `HH:MM:SS.mmm` / `MM:SS.mmm` / `HH:MM:SS,mmm` → milliseconds.
pub fn parse_timestamp_ms(raw: &str) -> Option<u64> {
    let text = raw.trim().replace(',', ".");
    if text.is_empty() {
        return None;
    }
    // Bare number: seconds (ffprobe-style `23.976`), or ms if it carries an `ms` suffix.
    if !text.contains(':') {
        let secs: f64 = text.trim_end_matches("ms").parse().ok()?;
        if !secs.is_finite() || secs < 0.0 {
            return None;
        }
        let ms = if text.ends_with("ms") { secs } else { secs * 1000.0 };
        return Some(ms.round() as u64);
    }
    let parts: Vec<&str> = text.split(':').collect();
    if parts.len() > 3 {
        return None;
    }
    let mut total = 0f64;
    for part in &parts {
        let value: f64 = part.trim().parse().ok()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
        total = total * 60.0 + value;
    }
    Some((total * 1000.0).round() as u64)
}

fn chapter_list_from(container: Node<'_, '_>) -> Vec<sc_core::Chapter> {
    let mut out = Vec::new();
    for holder in container.descendants().filter(|n| n.is_element()) {
        let name = holder.tag_name().name().to_ascii_lowercase();
        // `<chapters>` container, or an `<editorial><chapters>` block; also `<chapter>` directly.
        let is_chapter_list = name == "chapters";
        let children: Vec<Node<'_, '_>> = if is_chapter_list {
            holder.children().filter(|n| n.is_element()).collect()
        } else if name == "chapter" {
            vec![holder]
        } else {
            continue;
        };
        for node in children {
            let tag = node.tag_name().name().to_ascii_lowercase();
            if tag != "chapter" && tag != "chapters" {
                continue;
            }
            let text_of = |names: &[&str]| -> Option<String> {
                node.children()
                    .filter(|c| c.is_element() && names.contains(&c.tag_name().name().to_ascii_lowercase().as_str()))
                    .filter_map(|c| c.text())
                    .map(str::trim)
                    .find(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            };
            // Kodi: <chapter><name>…</name><start>123.45</start>; our JSON-ish NFO dialect also accepts
            // <title>/<start_ms>/<end_ms>. ffprobe-like <timebase> is not expected in NFO.
            let title = text_of(&["name", "title", "label"]).unwrap_or_default();
            let start_raw = text_of(&["start", "start_ms", "starttime", "begin", "starttime_ms"]);
            let end_raw = text_of(&["end", "end_ms", "endtime", "finish", "endtime_ms"]);
            let to_ms = |value: &str, key: &str| -> Option<u64> {
                if key.ends_with("_ms") {
                    value.trim().parse::<u64>().ok()
                } else {
                    parse_timestamp_ms(value)
                }
            };
            let Some(start_ms) = start_raw.and_then(|v| to_ms(&v, "start")) else {
                continue;
            };
            let end_ms = end_raw.and_then(|v| to_ms(&v, "end"));
            out.push(sc_core::Chapter {
                start_ms,
                title: title.chars().take(160).collect(),
                end_ms,
            });
        }
    }
    out.sort_by_key(|c| c.start_ms);
    out.dedup_by_key(|c| c.start_ms);
    out
}

fn segments_from(container: Node<'_, '_>) -> Vec<sc_core::MediaSegment> {
    use sc_core::{MediaSegment, SegmentKind};
    let mut out = Vec::new();
    let mut push = |kind: SegmentKind, start: Option<u64>, end: Option<u64>, title: Option<String>| {
        if let (Some(start_ms), Some(end_ms)) = (start, end) {
            let mut seg = MediaSegment::new(kind, start_ms, end_ms, "nfo");
            seg.title = title;
            out.push(seg);
        }
    };
    for node in container.descendants().filter(|n| n.is_element()) {
        let tag = node.tag_name().name().to_ascii_lowercase();
        // A) Explicit Kodi-ish blocks: <intro><start>…</start><end>…</end></intro> etc.
        let direct_kind = match tag.as_str() {
            "intro" | "recap" | "credits" | "outro" | "preview" | "commercial" => SegmentKind::parse(&tag),
            _ => None,
        };
        if let Some(kind) = direct_kind {
            // Only when the node actually holds timing children (not e.g. <credits> cast lists in a movie NFO).
            let has_time = node.children().any(|c| {
                c.is_element()
                    && matches!(
                        c.tag_name().name().to_ascii_lowercase().as_str(),
                        "start" | "end" | "start_ms" | "end_ms" | "starttime" | "endtime" | "begin" | "finish"
                    )
            });
            if has_time {
                let get = |names: &[&str]| -> Option<String> {
                    node.children()
                        .filter(|c| c.is_element() && names.contains(&c.tag_name().name().to_ascii_lowercase().as_str()))
                        .filter_map(|c| c.text())
                        .map(str::trim)
                        .find(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                };
                let to_ms = |v: &str, ms_key: bool| -> Option<u64> {
                    if ms_key { v.trim().parse::<u64>().ok() } else { parse_timestamp_ms(v) }
                };
                let s = get(&["starttime"]).and_then(|v| to_ms(&v, false)).or_else(|| get(&["start_ms"]).and_then(|v| to_ms(&v, true))).or_else(|| get(&["start", "begin"]).and_then(|v| to_ms(&v, false)));
                let e = get(&["endtime"]).and_then(|v| to_ms(&v, false)).or_else(|| get(&["end_ms"]).and_then(|v| to_ms(&v, true))).or_else(|| get(&["end", "finish"]).and_then(|v| to_ms(&v, false)));
                let title = get(&["title", "name"]);
                push(kind, s, e, title);
            }
            // Also accept self-describing single nodes: <intro start="00:00:10" end="00:00:45" source="…"/>.
            if let (Some(s), Some(e)) = (node.attribute("start"), node.attribute("end")) {
                push(
                    kind,
                    parse_timestamp_ms(s),
                    parse_timestamp_ms(e),
                    node.attribute("title").map(ToOwned::to_owned),
                );
            }
            continue;
        }
        // B) Jellyfin/Kodi `<segment>` / `<marker>`-style list: <segments><segment><type>Intro</type>…
        if tag == "segments" || tag == "markers" {
            for item in node.children().filter(|n| n.is_element()) {
                let itag = item.tag_name().name().to_ascii_lowercase();
                if !matches!(itag.as_str(), "segment" | "marker" | "mediasegment") {
                    continue;
                }
                let get = |names: &[&str]| -> Option<String> {
                    item.children()
                        .filter(|c| c.is_element() && names.contains(&c.tag_name().name().to_ascii_lowercase().as_str()))
                        .filter_map(|c| c.text())
                        .map(str::trim)
                        .find(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                };
                let Some(kind) = get(&["type", "kind", "segmenttype"]).and_then(|v| SegmentKind::parse(&v)) else {
                    continue;
                };
                let to_ms = |v: &str, ms_key: bool| -> Option<u64> {
                    if ms_key { v.trim().parse::<u64>().ok() } else { parse_timestamp_ms(v) }
                };
                let s = get(&["start_ms"]).and_then(|v| to_ms(&v, true)).or_else(|| get(&["start", "starttime", "start_secs"]).and_then(|v| to_ms(&v, false)));
                let e = get(&["end_ms"]).and_then(|v| to_ms(&v, true)).or_else(|| get(&["end", "endtime", "end_secs"]).and_then(|v| to_ms(&v, false)));
                let title = get(&["title", "name", "label"]);
                push(kind, s, e, title);
            }
        }
    }
    out.sort_by_key(|s| (s.start_ms, s.end_ms));
    out.dedup_by(|a, b| a.kind == b.kind && a.start_ms == b.start_ms && a.end_ms == b.end_ms);
    out
}

/// Parse timeline annotations (`<chapters>`, `<segments>` and explicit
/// `<intro>/<recap>/<credits>/<preview>/<commercial>` blocks) from an NFO.
/// Never fails: an NFO without timeline blocks (or malformed XML) yields empty
/// lists, so unrelated movie/episode NFOs keep working exactly as before.
pub fn parse_timeline_nfo(xml: &str) -> NfoTimeline {
    let Ok(doc) = Document::parse(xml) else {
        return NfoTimeline::default();
    };
    let root = doc.root_element();
    let mut chapters = chapter_list_from(root);
    let segments = segments_from(root);
    // Chapters with explicit end times and a recognisable title also act as
    // segments when the NFO has no dedicated <segments> block (Jellyfin
    // chapter-named markers such as "Intro", "Recap", "Credits").
    if segments.is_empty() {
        let mut inferred = Vec::new();
        for ch in &chapters {
            let Some(end_ms) = ch.end_ms else { continue };
            let kind = sc_core::classify_chapter_title(&ch.title);
            if let Some(kind) = kind {
                let mut seg = sc_core::MediaSegment::new(kind, ch.start_ms, end_ms, "chapters");
                seg.title = Some(ch.title.clone()).filter(|t| !t.is_empty());
                inferred.push(seg);
            }
        }
        if !inferred.is_empty() {
            chapters = chapters
                .into_iter()
                .map(|c| sc_core::Chapter { end_ms: c.end_ms, ..c })
                .collect();
            return NfoTimeline { chapters, segments: inferred };
        }
    }
    NfoTimeline { chapters, segments }
}

pub fn read_title_nfo(path: &Path, id: impl Into<String>) -> Result<Title, MetadataError> {
    let xml = std::fs::read_to_string(path)
        .map_err(|e| malformed(format!("cannot read {}: {e}", path.display())))?;
    parse_title_nfo(&xml, id)
}

pub fn read_episode_nfo(
    path: &Path,
    id: impl Into<String>,
    title_id: impl Into<String>,
    season: u16,
    episode: u16,
) -> Result<Episode, MetadataError> {
    let xml = std::fs::read_to_string(path)
        .map_err(|e| malformed(format!("cannot read {}: {e}", path.display())))?;
    parse_episode_nfo(&xml, id, title_id, season, episode)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOVIE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <title>Матрица</title>
  <originaltitle>The Matrix</originaltitle>
  <year>1999</year>
  <rating>8.2</rating>
  <runtime>136</runtime>
  <plot>Хакер узнаёт правду о мире.</plot>
  <genre>Фантастика</genre>
  <genre>Боевик</genre>
  <director>Лана Вачовски</director>
  <actor><name>Киану Ривз</name><role>Neo</role></actor>
  <poster>https://image.example/poster.jpg</poster>
  <fanart><thumb>https://image.example/fanart.jpg</thumb></fanart>
  <uniqueid type="tmdb">603</uniqueid>
  <uniqueid type="imdb">tt0133093</uniqueid>
  <uniqueid type="tvdb">12345</uniqueid>
</movie>"#;

    const SHOW: &str = r#"<tvshow>
  <title>Breaking Bad</title>
  <year>2008</year>
  <totalseasons>5</totalseasons>
  <genre>Drama</genre>
  <uniqueid type="tmdb">1396</uniqueid>
</tvshow>"#;

    const EPISODE: &str = r#"<episodedetails>
  <title>Pilot</title>
  <season>1</season>
  <episode>1</episode>
  <plot>Walton White starts cooking.</plot>
  <aired>2008-01-20</aired>
  <runtime>58</runtime>
  <thumb>still.jpg</thumb>
</episodedetails>"#;

    #[test]
    fn movie_nfo_maps_every_supported_field() {
        let t = parse_title_nfo(MOVIE, "local:1").unwrap();
        assert_eq!(t.kind, MediaKind::Movie);
        assert_eq!(t.title.ru.as_deref(), Some("Матрица"));
        assert_eq!(t.original_title.as_deref(), Some("The Matrix"));
        assert_eq!(t.year, Some(1999));
        assert_eq!(t.rating.unwrap().value(), 8.2);
        assert_eq!(t.runtime_minutes, Some(136));
        assert_eq!(t.genres.len(), 2);
        assert_eq!(t.directors[0].name, "Лана Вачовски");
        assert_eq!(t.cast[0].name, "Киану Ривз");
        assert_eq!(t.external_ids.tmdb, Some(603));
        assert_eq!(t.external_ids.imdb.as_deref(), Some("tt0133093"));
        assert_eq!(t.external_ids.tvdb, Some(12345));
        assert!(matches!(t.artwork.poster, Some(AssetRef::Remote(_))));
    }

    #[test]
    fn tvshow_nfo_sets_series_kind_and_season_count() {
        let t = parse_title_nfo(SHOW, "local:show").unwrap();
        assert_eq!(t.kind, MediaKind::Series);
        assert_eq!(t.seasons_count, Some(5));
        assert_eq!(t.title.en.as_deref(), Some("Breaking Bad"));
    }

    #[test]
    fn episode_nfo_maps_timing_and_fallback_numbers() {
        let e = parse_episode_nfo(EPISODE, "ep1", "show", 2, 7).unwrap();
        assert_eq!(e.season, 1);
        assert_eq!(e.episode, 1);
        assert_eq!(e.air_date.as_deref(), Some("2008-01-20"));
        assert_eq!(e.runtime_minutes, Some(58));
        assert!(matches!(e.still, Some(AssetRef::Local(_))));
    }

    #[test]
    fn wrong_root_is_rejected() {
        let err =
            parse_title_nfo("<episodedetails><title>x</title></episodedetails>", "x").unwrap_err();
        assert!(err.to_string().contains("movie"));
    }

    #[test]
    fn invalid_rating_is_ignored_not_fatal() {
        let xml = MOVIE.replace("<rating>8.2</rating>", "<rating>99</rating>");
        let t = parse_title_nfo(&xml, "local:1").unwrap();
        assert_eq!(t.rating, None);
    }

    #[test]
    fn timeline_nfo_reads_kodi_chapters_and_segments() {
        let xml = r#"<episodedetails><title>Pilot</title>
            <chapters>
              <chapter><name>Cold open</name><start>00:00:00.000</start><end>00:00:12.500</end></chapter>
              <chapter><name>После пересказа</name><start>00:01:20</start></chapter>
            </chapters>
            <segments>
              <segment><type>Recap</type><start>00:00:05</start><end>00:00:40</end></segment>
              <segment><type>Intro</type><start>00:00:40.500</start><end>00:01:20</end></segment>
              <segment><type>Outro</type><start>00:01:30</start><end>00:01:50</end></segment>
              <segment><type>Commercial</type><start>bad</start><end>1</end></segment>
            </segments>
          </episodedetails>"#;
        let t = parse_timeline_nfo(xml);
        assert_eq!(t.chapters.len(), 2);
        assert_eq!(t.chapters[0].title, "Cold open");
        assert_eq!(t.chapters[0].start_ms, 0);
        assert_eq!(t.chapters[0].end_ms, Some(12_500));
        assert_eq!(t.chapters[1].start_ms, 80_000);
        assert_eq!(t.segments.len(), 3);
        assert_eq!(t.segments[0].kind, sc_core::SegmentKind::Recap);
        assert_eq!((t.segments[0].start_ms, t.segments[0].end_ms), (5_000, 40_000));
        assert_eq!(t.segments[1].kind, sc_core::SegmentKind::Intro);
        assert_eq!((t.segments[1].start_ms, t.segments[1].end_ms), (40_500, 80_000));
        assert_eq!(t.segments[2].kind, sc_core::SegmentKind::Credits);
        assert!(t.segments.iter().all(|s| s.source == "nfo"));
        // The episode parser itself is untouched by timeline blocks.
        assert!(parse_episode_nfo(xml, "ep", "show", 1, 1).is_ok());
    }

    #[test]
    fn timeline_nfo_accepts_explicit_blocks_and_chapter_named_inference() {
        let blocks = r#"<episodedetails><title>X</title>
            <intro><start>00:00:02</start><end>00:00:30</end></intro>
            <credits><start>10000ms</start><end>20000ms</end></credits>
            <credits><name>Director</name></credits>
          </episodedetails>"#;
        let t = parse_timeline_nfo(blocks);
        assert_eq!(t.segments.len(), 2, "cast-list <credits> without timings must be ignored");
        assert_eq!(t.segments[0].kind, sc_core::SegmentKind::Intro);
        assert_eq!(t.segments[1].kind, sc_core::SegmentKind::Credits);
        assert_eq!((t.segments[1].start_ms, t.segments[1].end_ms), (10_000, 20_000));

        let inferred = r#"<episodedetails><title>Y</title>
            <chapters>
              <chapter><name>Previous recap</name><start>0</start><end>25</end></chapter>
              <chapter><name>Opening credits</name><start>25</start><end>70</end></chapter>
              <chapter><name>End credits</name><start>600</start><end>660</end></chapter>
            </chapters></episodedetails>"#;
        let t = parse_timeline_nfo(inferred);
        assert_eq!(t.segments.len(), 3);
        assert_eq!(t.segments[0].kind, sc_core::SegmentKind::Recap);
        assert_eq!(t.segments[1].kind, sc_core::SegmentKind::Intro);
        assert_eq!(t.segments[2].kind, sc_core::SegmentKind::Credits);
        assert_eq!(t.segments[2].start_ms, 600_000);
        assert!(t.segments.iter().all(|s| s.source == "chapters"));

        // Plain movie NFO: no timeline blocks → empty, no error.
        assert!(parse_timeline_nfo(&MOVIE).segments.is_empty());
        assert!(parse_timeline_nfo(&MOVIE).chapters.is_empty());
        assert!(parse_timeline_nfo("<broken").chapters.is_empty());
    }

    #[test]
    fn timestamps_parse_common_formats() {
        assert_eq!(parse_timestamp_ms("1:02:03.5"), Some(3_723_500));
        assert_eq!(parse_timestamp_ms("00:00:10,250"), Some(10_250));
        assert_eq!(parse_timestamp_ms("23.976"), Some(23_976));
        assert_eq!(parse_timestamp_ms("1500ms"), Some(1_500));
        assert_eq!(parse_timestamp_ms("nope"), None);
        assert_eq!(parse_timestamp_ms("-5"), None);
    }
}
