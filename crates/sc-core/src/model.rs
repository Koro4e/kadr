use crate::error::CoreError;
use crate::i18n::LocalizedText;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Movie,
    Series,
}

impl MediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Series => "series",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "movie" => Some(Self::Movie),
            "series" => Some(Self::Series),
            _ => None,
        }
    }
}

/// A 0..=10 score. Stored as a newtype so out-of-range values never reach UI.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "f32", into = "f32")]
pub struct Rating(f32);

impl Rating {
    pub fn new(value: f32) -> Result<Self, CoreError> {
        if value.is_finite() && (0.0..=10.0).contains(&value) {
            Ok(Self((value * 10.0).round() / 10.0))
        } else {
            Err(CoreError::InvalidTitle(format!(
                "rating must be within 0..=10, got {value}"
            )))
        }
    }

    pub fn value(self) -> f32 {
        self.0
    }
}

impl TryFrom<f32> for Rating {
    type Error = CoreError;

    fn try_from(value: f32) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<Rating> for f32 {
    fn from(value: Rating) -> Self {
        value.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Genre {
    pub name: LocalizedText,
}

impl Genre {
    pub fn both(ru: impl Into<String>, en: impl Into<String>) -> Self {
        Self {
            name: LocalizedText::both(ru, en),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ExternalIds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tmdb: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imdb: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tvdb: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tvmaze: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Credit {
    pub person: Person,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

/// Artwork reference. Never fetched by the domain layer: the host resolves it
/// to a cached local asset before it reaches the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetRef {
    Local(PathBuf),
    Remote(String),
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Artwork {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster: Option<AssetRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backdrop: Option<AssetRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<AssetRef>,
}

/// Catalog entry for a movie or a series.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Title {
    pub id: String,
    pub kind: MediaKind,
    pub title: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_year: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<Rating>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub genres: Vec<Genre>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seasons_count: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synopsis: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directors: Vec<Person>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cast: Vec<Person>,
    #[serde(default)]
    pub artwork: Artwork,
    #[serde(default)]
    pub external_ids: ExternalIds,
}

impl Title {
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.id.trim().is_empty() {
            return Err(CoreError::InvalidTitle("id must not be empty".into()));
        }
        if self.title.is_empty() {
            return Err(CoreError::InvalidTitle(format!(
                "title {} has no localized name",
                self.id
            )));
        }
        if let Some(year) = self.year {
            if !(1888..=2200).contains(&year) {
                return Err(CoreError::InvalidTitle(format!(
                    "title {} has implausible year {year}",
                    self.id
                )));
            }
        }
        if let (Some(start), Some(end)) = (self.year, self.end_year) {
            if end < start {
                return Err(CoreError::InvalidTitle(format!(
                    "title {} ends before it starts ({start}..{end})",
                    self.id
                )));
            }
        }
        if self.runtime_minutes == Some(0) {
            return Err(CoreError::InvalidTitle(format!(
                "title {} has zero runtime; use None when unknown",
                self.id
            )));
        }
        if self.seasons_count == Some(0) && self.kind == MediaKind::Series {
            return Err(CoreError::InvalidTitle(format!(
                "series {} has zero seasons",
                self.id
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Episode {
    pub id: String,
    pub title_id: String,
    pub season: u16,
    pub episode: u16,
    pub title: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synopsis: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub air_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub still: Option<AssetRef>,
}

impl Episode {
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.id.trim().is_empty() {
            return Err(CoreError::InvalidEpisode("id must not be empty".into()));
        }
        if self.title_id.trim().is_empty() {
            return Err(CoreError::InvalidEpisode(
                "title_id must not be empty".into(),
            ));
        }
        if self.episode == 0 {
            return Err(CoreError::InvalidEpisode(format!(
                "episode {} must have a positive episode number",
                self.id
            )));
        }
        if self.title.is_empty() {
            return Err(CoreError::InvalidEpisode(format!(
                "episode {} has no localized name",
                self.id
            )));
        }
        if self.runtime_minutes == Some(0) {
            return Err(CoreError::InvalidEpisode(format!(
                "episode {} has zero runtime",
                self.id
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn movie() -> Title {
        Title {
            id: "movie:1".into(),
            kind: MediaKind::Movie,
            title: LocalizedText::both("Название", "Title"),
            original_title: Some("Title".into()),
            year: Some(2001),
            end_year: None,
            rating: Some(Rating::new(7.8).unwrap()),
            genres: vec![Genre::both("Драма", "Drama")],
            runtime_minutes: Some(120),
            seasons_count: None,
            synopsis: Some(LocalizedText::both("Описание", "Synopsis")),
            directors: vec![Person { name: "A".into() }],
            cast: vec![Person { name: "B".into() }],
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    #[test]
    fn rating_rounds_and_rejects_out_of_range() {
        assert_eq!(Rating::new(7.84).unwrap().value(), 7.8);
        assert!(Rating::new(-0.1).is_err());
        assert!(Rating::new(10.1).is_err());
        assert!(Rating::new(f32::NAN).is_err());
    }

    #[test]
    fn valid_movie_passes() {
        assert!(movie().validate().is_ok());
    }

    #[test]
    fn blank_title_fails() {
        let mut t = movie();
        t.title = LocalizedText::ru_only("  ");
        assert!(t.validate().is_err());
    }

    #[test]
    fn end_year_before_start_fails() {
        let mut t = movie();
        t.end_year = Some(1999);
        assert!(t.validate().is_err());
    }

    #[test]
    fn series_without_seasons_is_rejected() {
        let mut t = movie();
        t.kind = MediaKind::Series;
        t.seasons_count = Some(0);
        assert!(t.validate().is_err());
    }

    #[test]
    fn episode_number_zero_is_rejected() {
        let ep = Episode {
            id: "ep".into(),
            title_id: "t".into(),
            season: 1,
            episode: 0,
            title: LocalizedText::en_only("Pilot"),
            synopsis: None,
            runtime_minutes: Some(45),
            air_date: None,
            still: None,
        };
        assert!(ep.validate().is_err());
    }

    #[test]
    fn localized_text_roundtrips_json() {
        let t = LocalizedText::both("Привет", "Hello");
        let raw = serde_json::to_string(&t).unwrap();
        let back: LocalizedText = serde_json::from_str(&raw).unwrap();
        assert_eq!(t, back);
    }
}
