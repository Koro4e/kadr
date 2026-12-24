//! Local-only related titles for a title's detail page. Candidates come from
//! the local store only (never remote search) and must share at least one
//! normalized genre with the current title.

use crate::catalog_service::CatalogService;
use crate::ServiceError;
use sc_core::Title;
use std::collections::BTreeSet;

/// Related lists are clamped to this range; the HTTP layer defaults to 12.
pub const MIN_RELATED_LIMIT: usize = 1;
pub const MAX_RELATED_LIMIT: usize = 50;

const SHARED_GENRE_WEIGHT: i64 = 10;
const SAME_KIND_BONUS: i64 = 3;

impl CatalogService {
    pub fn related_titles(&self, title_id: &str, limit: usize) -> Result<Vec<Title>, ServiceError> {
        let Some(current) = self.store().get_title(title_id)? else {
            return Err(ServiceError::NotFound(format!("title '{title_id}'")));
        };
        let limit = limit.clamp(MIN_RELATED_LIMIT, MAX_RELATED_LIMIT);
        let current_genres = genre_keys(&current);
        if current_genres.is_empty() {
            return Ok(Vec::new());
        }

        let mut scored: Vec<(i64, usize, f32, String, Title)> = Vec::new();
        for candidate in self.store().list_all_titles()? {
            if candidate.id == current.id {
                continue;
            }
            let shared = current_genres.intersection(&genre_keys(&candidate)).count();
            if shared == 0 {
                continue;
            }
            let score = shared as i64 * SHARED_GENRE_WEIGHT
                + if candidate.kind == current.kind {
                    SAME_KIND_BONUS
                } else {
                    0
                }
                + year_bonus(current.year, candidate.year);
            scored.push((
                score,
                shared,
                rating_key(candidate.rating.map(|rating| rating.value())),
                sort_name(&candidate),
                candidate,
            ));
        }
        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| b.2.total_cmp(&a.2))
                .then_with(|| a.3.cmp(&b.3))
                .then_with(|| a.4.id.cmp(&b.4.id))
        });
        Ok(scored
            .into_iter()
            .take(limit)
            .map(|(_, _, _, _, title)| title)
            .collect())
    }
}

/// Normalized genre names from both localized sides. Both sides are kept as
/// separate keys so a Russian-only remote genre still matches a local genre
/// that carries the same Russian name.
fn genre_keys(title: &Title) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    for genre in &title.genres {
        for raw in [genre.name.ru.as_deref(), genre.name.en.as_deref()]
            .into_iter()
            .flatten()
        {
            let normalized = raw
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            if !normalized.is_empty() {
                keys.insert(normalized);
            }
        }
    }
    keys
}

/// Rating descending with unknown ratings last. Ratings are 0..=10, so -1 is
/// safely below any real value.
fn rating_key(rating: Option<f32>) -> f32 {
    rating.unwrap_or(-1.0)
}

fn year_bonus(current: Option<u16>, candidate: Option<u16>) -> i64 {
    match (current, candidate) {
        (Some(current), Some(candidate)) => {
            let diff = current.abs_diff(candidate);
            if diff == 0 {
                4
            } else if diff <= 2 {
                3
            } else if diff <= 5 {
                2
            } else if diff <= 10 {
                1
            } else {
                0
            }
        }
        _ => 0,
    }
}

fn sort_name(title: &Title) -> String {
    title
        .title
        .ru
        .as_deref()
        .or(title.title.en.as_deref())
        .unwrap_or(title.id.as_str())
        .to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sc_core::{Artwork, ExternalIds, Genre, LocalizedText, MediaKind, Rating};
    use sc_store::Store;
    use std::sync::Arc;

    fn title(
        id: &str,
        kind: MediaKind,
        name: &str,
        year: u16,
        rating: Option<f32>,
        genres: &[&str],
    ) -> Title {
        Title {
            id: id.into(),
            kind,
            title: LocalizedText::both(name, name),
            original_title: None,
            year: Some(year),
            end_year: None,
            rating: rating.map(|value| Rating::new(value).unwrap()),
            genres: genres
                .iter()
                .map(|name| Genre::both(*name, *name))
                .collect(),
            runtime_minutes: None,
            seasons_count: (kind == MediaKind::Series).then_some(1),
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    fn setup() -> (Arc<Store>, CatalogService) {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let titles = [
            title(
                "local-title:matrix",
                MediaKind::Movie,
                "The Matrix",
                1999,
                Some(8.2),
                &["Фантастика", "Боевик"],
            ),
            title(
                "local-title:inception",
                MediaKind::Movie,
                "Inception",
                2010,
                Some(8.8),
                &["Фантастика", "Боевик"],
            ),
            title(
                "local-title:dark",
                MediaKind::Series,
                "Dark",
                2017,
                Some(8.7),
                &["Фантастика", "Триллер"],
            ),
            title(
                "local-title:notebook",
                MediaKind::Movie,
                "The Notebook",
                2004,
                Some(7.8),
                &["Мелодрама"],
            ),
            title(
                "local-title:nogenres",
                MediaKind::Movie,
                "No Genres",
                2001,
                Some(9.9),
                &[],
            ),
            title(
                "tmdb:movie:603",
                MediaKind::Movie,
                "Remote Copy",
                1999,
                Some(9.0),
                &["Фантастика"],
            ),
        ];
        for title in &titles {
            store.upsert_title(title).unwrap();
        }
        let service = CatalogService::new(Arc::clone(&store), None);
        (store, service)
    }

    #[test]
    fn related_requires_shared_local_genre_and_excludes_the_current_title() {
        let (_store, service) = setup();
        let related = service.related_titles("local-title:matrix", 12).unwrap();
        let ids: Vec<&str> = related.iter().map(|title| title.id.as_str()).collect();
        assert!(!ids.contains(&"local-title:matrix"));
        assert!(!ids.contains(&"local-title:notebook"));
        assert!(!ids.contains(&"local-title:nogenres"));
        // Every returned item is a full stored title.
        for title in &related {
            title.validate().unwrap();
        }
        // Two shared genres and same kind beat fewer shared genres even when
        // the other candidate is a closer-year, higher-rated title.
        assert_eq!(ids[0], "local-title:inception");
        let position = |id: &str| ids.iter().position(|candidate| *candidate == id);
        // One shared genre + same kind + exact year (17) beats one shared genre
        // + different kind + far year (10) even with a lower rating.
        assert!(position("tmdb:movie:603").unwrap() < position("local-title:dark").unwrap());
    }

    #[test]
    fn related_honours_the_limit_clamp_and_empty_genre_titles() {
        let (_store, service) = setup();
        let one = service.related_titles("local-title:matrix", 1).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, "local-title:inception");
        let zero = service.related_titles("local-title:matrix", 0).unwrap();
        assert_eq!(zero.len(), 1);
        let all = service.related_titles("local-title:matrix", 500).unwrap();
        assert_eq!(all.len(), 3);
        assert!(service
            .related_titles("local-title:nogenres", 12)
            .unwrap()
            .is_empty());
        assert!(service
            .related_titles("local-title:notebook", 12)
            .unwrap()
            .is_empty());
        assert!(matches!(
            service.related_titles("local-title:absent", 12),
            Err(ServiceError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn related_works_without_any_metadata_provider_and_after_store_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("related.db");
        {
            let store = Arc::new(Store::open(&db_path).unwrap());
            store
                .upsert_title(&title(
                    "local-title:a",
                    MediaKind::Movie,
                    "Alpha",
                    2001,
                    Some(7.0),
                    &["Drama"],
                ))
                .unwrap();
            store
                .upsert_title(&title(
                    "local-title:b",
                    MediaKind::Movie,
                    "Beta",
                    2002,
                    Some(6.0),
                    &["drama "],
                ))
                .unwrap();
            let service = CatalogService::new(Arc::clone(&store), None);
            assert!(!service.has_metadata_provider());
            let related = service.related_titles("local-title:a", 12).unwrap();
            assert_eq!(related.len(), 1);
            assert_eq!(related[0].id, "local-title:b");
        }
        let reopened = Store::open(&db_path).unwrap();
        let all = reopened.list_all_titles().unwrap();
        assert_eq!(all.len(), 2);
        let service = CatalogService::new(Arc::new(reopened), None);
        let related = service.related_titles("local-title:a", 12).unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].id, "local-title:b");
        // No provider means enrichment is a no-op and never touches the store.
        let report = service
            .enrich_scanned_titles(&["local-title:a".to_string()], sc_core::Language::Ru)
            .await;
        assert!(report.results.is_empty());
    }

    #[test]
    fn genre_keys_intersect_across_localized_sides() {
        let left = title(
            "a",
            MediaKind::Movie,
            "A",
            2000,
            None,
            &["Science Fiction", "Драма"],
        );
        let mut right = title("b", MediaKind::Movie, "B", 2000, None, &[]);
        right.genres = vec![Genre::both("Фантастика", "science   fiction")];
        assert_eq!(
            genre_keys(&left).intersection(&genre_keys(&right)).count(),
            1
        );
    }
}
