use crate::model::MediaKind;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CatalogSort {
    #[default]
    RatingDesc,
    YearDesc,
    YearAsc,
    TitleAsc,
    /// Recently added first (newest `added_at`, then rating, then id).
    AddedDesc,
}

impl CatalogSort {
    pub const ALL: [Self; 5] = [
        Self::RatingDesc,
        Self::YearDesc,
        Self::YearAsc,
        Self::TitleAsc,
        Self::AddedDesc,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::RatingDesc => "rating_desc",
            Self::YearDesc => "year_desc",
            Self::YearAsc => "year_asc",
            Self::TitleAsc => "title_asc",
            Self::AddedDesc => "added_desc",
        }
    }

    /// Parses the wire/query spelling. The canonical names come from
    /// [`CatalogSort::as_str`]; a few friendly aliases are accepted.
    pub fn parse(value: &str) -> Option<Self> {
        let token = value.trim().to_ascii_lowercase().replace('-', "_");
        match token.as_str() {
            "rating_desc" | "rating" | "rated" => Some(Self::RatingDesc),
            "year_desc" | "newest" => Some(Self::YearDesc),
            "year_asc" | "oldest" => Some(Self::YearAsc),
            "title_asc" | "title" | "name" => Some(Self::TitleAsc),
            "added_desc" | "added" | "recent" | "recently_added" => Some(Self::AddedDesc),
            _ => None,
        }
    }
}

/// Query over the local catalog. Every field is optional; an empty query means
/// "everything, sorted by rating".
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CatalogQuery {
    pub text: Option<String>,
    pub kind: Option<MediaKind>,
    pub genre: Option<String>,
    pub year_from: Option<u16>,
    pub year_to: Option<u16>,
    pub min_rating: Option<f32>,
    pub sort: CatalogSort,
}

impl CatalogQuery {
    pub fn normalized(mut self) -> Self {
        self.text = self
            .text
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty());
        self.genre = self
            .genre
            .map(|g| g.trim().to_lowercase())
            .filter(|g| !g.is_empty());
        if let (Some(a), Some(b)) = (self.year_from, self.year_to) {
            if a > b {
                self.year_from = Some(b);
                self.year_to = Some(a);
            }
        }
        self.min_rating = self
            .min_rating
            .filter(|r| r.is_finite())
            .map(|r| r.clamp(0.0, 10.0));
        self
    }
}

/// Rank of one character for human title ordering. `ё` sorts right after `е`
/// (not after `я` as a raw code-point comparison would put it) and everything
/// else is compared by its lowercase code point, which keeps Latin, digits
/// and Cyrillic in their usual order.
fn collation_rank(character: char) -> (u32, u8) {
    match character {
        'ё' => ('е' as u32, 1),
        'е' => ('е' as u32, 0),
        other => (other as u32, 0),
    }
}

/// Case-insensitive, `ё`-aware alphabetical comparison of display names. Used
/// for `CatalogSort::TitleAsc` because SQLite's `NOCASE` only folds ASCII and
/// would order Cyrillic by raw code point.
pub fn compare_title_names(left: &str, right: &str) -> Ordering {
    let mut left = left.trim().chars().flat_map(char::to_lowercase);
    let mut right = right.trim().chars().flat_map(char::to_lowercase);
    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(a), Some(b)) => {
                let (base_a, yo_a) = collation_rank(a);
                let (base_b, yo_b) = collation_rank(b);
                match base_a.cmp(&base_b).then(yo_a.cmp(&yo_b)) {
                    Ordering::Equal => continue,
                    other => return other,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_tokens_round_trip_and_accept_aliases() {
        for sort in CatalogSort::ALL {
            assert_eq!(CatalogSort::parse(sort.as_str()), Some(sort));
            assert_eq!(
                serde_json::from_str::<CatalogSort>(&format!("\"{}\"", sort.as_str())).unwrap(),
                sort
            );
        }
        assert_eq!(CatalogSort::parse(" RATING "), Some(CatalogSort::RatingDesc));
        assert_eq!(CatalogSort::parse("title-asc"), Some(CatalogSort::TitleAsc));
        assert_eq!(CatalogSort::parse("recent"), Some(CatalogSort::AddedDesc));
        assert_eq!(CatalogSort::parse("random"), None);
        assert_eq!(CatalogSort::parse(""), None);
    }

    #[test]
    fn cyrillic_titles_sort_alphabetically_with_yo_after_e() {
        let mut names = vec![
            "Яблоко", "Ёжик", "Арбуз", "ель", "ёлка", "Ель", "Жук", "Иван", "Йод", "Город",
            "Брат", "Весна", "The Matrix", "matrix", "2067", "Матрица",
        ];
        names.sort_by(|a, b| compare_title_names(a, b));
        assert_eq!(
            names,
            // Digits and Latin come before Cyrillic by code point; `ё` is right
            // after `е` (not after `я` as a raw comparison would place it).
            vec![
                "2067", "matrix", "The Matrix", "Арбуз", "Брат", "Весна", "Город", "ель", "Ель",
                "Ёжик", "ёлка", "Жук", "Иван", "Йод", "Матрица", "Яблоко"
            ]
        );
    }

    #[test]
    fn normalized_query_orders_years_rating_and_trims_text() {
        let query = CatalogQuery {
            text: Some("  Матрица ".into()),
            genre: Some(" Фантастика ".into()),
            year_from: Some(2020),
            year_to: Some(1999),
            min_rating: Some(42.0),
            sort: CatalogSort::AddedDesc,
            ..CatalogQuery::default()
        }
        .normalized();
        assert_eq!(query.text.as_deref(), Some("матрица"));
        assert_eq!(query.genre.as_deref(), Some("фантастика"));
        assert_eq!(query.year_from, Some(1999));
        assert_eq!(query.year_to, Some(2020));
        assert_eq!(query.min_rating, Some(10.0));
        assert_eq!(query.sort, CatalogSort::AddedDesc);
    }
}
