//! Catalog orchestration: remote metadata search/import into the local store,
//! episode import and local library queries. Missing metadata never invents
//! playable sources.

use crate::ServiceError;
use chrono::{DateTime, Utc};
use sc_core::{CatalogQuery, Episode, Language, MediaKind, Title};
use sc_metadata::{EpisodeQuery, MetadataProvider, TitleSearchHit};
use sc_store::{CatalogPage, Store};
use std::sync::Arc;

const MAX_IMPORT_PER_SEARCH: usize = 10;

pub struct CatalogService {
    store: Arc<Store>,
    provider: Option<Arc<dyn MetadataProvider>>,
}

impl CatalogService {
    pub fn new(store: Arc<Store>, provider: Option<Arc<dyn MetadataProvider>>) -> Self {
        Self { store, provider }
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    pub(crate) fn provider_option(&self) -> Option<&Arc<dyn MetadataProvider>> {
        self.provider.as_ref()
    }

    pub fn has_metadata_provider(&self) -> bool {
        self.provider.is_some()
    }

    /// Provider handle for services that live in sibling modules (manual
    /// matching needs it to fetch the chosen item).
    pub(crate) fn metadata_provider(&self) -> Option<&Arc<dyn MetadataProvider>> {
        self.provider.as_ref()
    }

    fn provider(&self) -> Result<&Arc<dyn MetadataProvider>, ServiceError> {
        self.provider
            .as_ref()
            .ok_or_else(|| ServiceError::Invalid("metadata provider is not configured".into()))
    }

    pub async fn search_remote(
        &self,
        query: &str,
        language: Language,
    ) -> Result<Vec<TitleSearchHit>, ServiceError> {
        let query = query.trim();
        if query.is_empty() {
            return Err(ServiceError::Invalid(
                "metadata search needs a non-empty query".into(),
            ));
        }
        self.provider()?
            .search_titles(query, language)
            .await
            .map_err(ServiceError::from)
    }

    pub async fn import_title(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<Title, ServiceError> {
        if provider_item_id.trim().is_empty() {
            return Err(ServiceError::Invalid(
                "metadata item id must not be empty".into(),
            ));
        }
        let title = self
            .provider()?
            .fetch_title(provider_item_id, language)
            .await?;
        title.validate()?;
        self.store.upsert_title(&title)?;
        Ok(title)
    }

    /// Search the remote provider and import up to `limit` hits into the local
    /// catalog. The search query is recorded in local search history.
    pub async fn search_and_import(
        &self,
        query: &str,
        language: Language,
        limit: usize,
        now: DateTime<Utc>,
    ) -> Result<Vec<Title>, ServiceError> {
        let query = query.trim();
        let hits = self.search_remote(query, language).await?;
        let limit = limit.clamp(1, MAX_IMPORT_PER_SEARCH);
        let mut imported = Vec::new();
        for hit in hits.iter().take(limit) {
            imported.push(self.import_title(&hit.provider_item_id, language).await?);
        }
        self.store.record_search(query, imported.len(), now)?;
        Ok(imported)
    }

    pub async fn import_episodes(
        &self,
        provider_item_id: &str,
        season: u16,
        language: Language,
    ) -> Result<Vec<Episode>, ServiceError> {
        if provider_item_id.trim().is_empty() {
            return Err(ServiceError::Invalid(
                "metadata item id must not be empty".into(),
            ));
        }
        let episodes = self
            .provider()?
            .fetch_episodes(
                &EpisodeQuery {
                    provider_item_id: provider_item_id.to_owned(),
                    season,
                },
                language,
            )
            .await?;
        for episode in &episodes {
            episode.validate()?;
        }
        for episode in &episodes {
            self.store.upsert_episode(episode)?;
        }
        Ok(episodes)
    }

    /// Derive the provider's item id from a stored series title. TMDB titles
    /// carried over from metadata keep their `tmdb:tv:<id>` shape; titles from
    /// other providers can still use `external_ids.tmdb`.
    fn provider_item_for_title(title: &Title) -> Result<String, ServiceError> {
        if title.kind != MediaKind::Series {
            return Err(ServiceError::Invalid(format!(
                "title '{}' is not a series",
                title.id
            )));
        }
        if let Some(rest) = title.id.strip_prefix("tmdb:") {
            if !rest.trim().is_empty() {
                return Ok(rest.to_owned());
            }
        }
        if let Some(tmdb) = title.external_ids.tmdb {
            return Ok(format!("tv:{tmdb}"));
        }
        Err(ServiceError::Invalid(format!(
            "title '{}' has no provider item id for episode import",
            title.id
        )))
    }

    pub async fn import_episodes_for_title(
        &self,
        title_id: &str,
        season: u16,
        language: Language,
    ) -> Result<Vec<Episode>, ServiceError> {
        let title = self
            .store
            .get_title(title_id)?
            .ok_or_else(|| ServiceError::NotFound(format!("title '{title_id}'")))?;
        let provider_item_id = Self::provider_item_for_title(&title)?;
        self.import_episodes(&provider_item_id, season, language)
            .await
    }

    pub fn search_local(
        &self,
        query: CatalogQuery,
        limit: usize,
    ) -> Result<CatalogPage, ServiceError> {
        Ok(self.store.list_titles(&query.normalized(), limit)?)
    }

    pub fn list_episodes(&self, title_id: &str) -> Result<Vec<Episode>, ServiceError> {
        Ok(self.store.list_episodes(title_id)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use chrono::TimeZone;
    use sc_core::{Artwork, ExternalIds, Genre, LocalizedText, Person, Rating};
    use sc_metadata::MetadataError;
    use sc_store::Store;

    struct FakeProvider {
        searches: std::sync::atomic::AtomicUsize,
    }

    impl FakeProvider {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                searches: std::sync::atomic::AtomicUsize::new(0),
            })
        }
    }

    fn movie(id: &str, name: &str, year: u16) -> Title {
        Title {
            id: format!("tmdb:movie:{id}"),
            kind: MediaKind::Movie,
            title: LocalizedText::both(name, name),
            original_title: None,
            year: Some(year),
            end_year: None,
            rating: Some(Rating::new(7.5).unwrap()),
            genres: vec![Genre::both("Драма", "Drama")],
            runtime_minutes: Some(100),
            seasons_count: None,
            synopsis: None,
            directors: vec![Person { name: "A".into() }],
            cast: vec![],
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    #[async_trait]
    impl MetadataProvider for FakeProvider {
        fn id(&self) -> &str {
            "fake"
        }

        async fn search_titles(
            &self,
            query: &str,
            _language: Language,
        ) -> Result<Vec<TitleSearchHit>, MetadataError> {
            self.searches
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if !query.eq_ignore_ascii_case("matrix") {
                return Ok(vec![]);
            }
            Ok(vec![
                TitleSearchHit {
                    provider_item_id: "movie:1".into(),
                    title: "The Matrix".into(),
                    original_title: Some("The Matrix".into()),
                    year: Some(1999),
                    kind: MediaKind::Movie,
                    popularity: Some(70.0),
                },
                TitleSearchHit {
                    provider_item_id: "movie:2".into(),
                    title: "The Matrix Reloaded".into(),
                    original_title: Some("The Matrix Reloaded".into()),
                    year: Some(2003),
                    kind: MediaKind::Movie,
                    popularity: Some(50.0),
                },
            ])
        }

        async fn fetch_title(
            &self,
            provider_item_id: &str,
            _language: Language,
        ) -> Result<Title, MetadataError> {
            match provider_item_id {
                "movie:1" => Ok(movie("1", "Матрица", 1999)),
                "movie:2" => Ok(movie("2", "Матрица: Перезагрузка", 2003)),
                "tv:9" => {
                    let mut title = movie("9", "Сериал", 2015);
                    title.id = "tmdb:tv:9".into();
                    title.kind = MediaKind::Series;
                    title.seasons_count = Some(1);
                    Ok(title)
                }
                _ => Err(MetadataError::NotFound),
            }
        }

        async fn fetch_episodes(
            &self,
            query: &EpisodeQuery,
            _language: Language,
        ) -> Result<Vec<Episode>, MetadataError> {
            if query.provider_item_id != "tv:9" || query.season != 1 {
                return Ok(vec![]);
            }
            Ok(vec![Episode {
                id: "tmdb:tv:9:s01e01".into(),
                title_id: "tmdb:tv:9".into(),
                season: 1,
                episode: 1,
                title: LocalizedText::both("Серия 1", "Episode 1"),
                synopsis: None,
                runtime_minutes: Some(45),
                air_date: None,
                still: None,
            }])
        }
    }

    fn at(secs: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(secs, 0).unwrap()
    }

    #[tokio::test]
    async fn search_imports_into_store_and_records_history() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let provider = FakeProvider::new();
        let service = CatalogService::new(store.clone(), Some(provider.clone()));
        let titles = service
            .search_and_import("matrix", Language::Ru, 10, at(10))
            .await
            .unwrap();
        assert_eq!(titles.len(), 2);
        let page = service
            .search_local(
                CatalogQuery {
                    text: Some("матрица".into()),
                    ..CatalogQuery::default()
                },
                10,
            )
            .unwrap();
        assert_eq!(page.items.len(), 2);
        assert_eq!(store.recent_searches(5).unwrap(), vec!["matrix"]);
        assert_eq!(
            provider.searches.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
    }

    #[tokio::test]
    async fn imports_episodes_for_series_title() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let service = CatalogService::new(store.clone(), Some(FakeProvider::new()));
        service.import_title("tv:9", Language::Ru).await.unwrap();
        let episodes = service
            .import_episodes_for_title("tmdb:tv:9", 1, Language::Ru)
            .await
            .unwrap();
        assert_eq!(episodes.len(), 1);
        assert_eq!(service.list_episodes("tmdb:tv:9").unwrap().len(), 1);
        assert!(service
            .import_episodes_for_title("tmdb:tv:9", 2, Language::Ru)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn missing_provider_is_invalid_not_a_panic() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let service = CatalogService::new(store, None);
        assert!(matches!(
            service.search_remote("matrix", Language::Ru).await,
            Err(ServiceError::Invalid(_))
        ));
    }

    #[tokio::test]
    async fn import_limit_is_respected_and_unknown_items_fail() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let service = CatalogService::new(store, Some(FakeProvider::new()));
        let one = service
            .search_and_import("matrix", Language::Ru, 1, at(0))
            .await
            .unwrap();
        assert_eq!(one.len(), 1);
        assert!(matches!(
            service.import_title("movie:404", Language::Ru).await,
            Err(ServiceError::Metadata(MetadataError::NotFound))
        ));
    }
}
