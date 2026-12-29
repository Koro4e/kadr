use chrono::Utc;
use clap::{Parser, Subcommand};
use sc_core::{
    redact_url, CatalogQuery, CatalogSort, Density, Language, MediaKind, SettingsPatch,
    StreamCandidate, StreamProtocol, SubtitleSize, Title, WatchProgress,
};
use sc_metadata::{read_title_nfo, MetadataProvider, TmdbAuth, TmdbClient};
use sc_plugins::{manifest_summary, parse_manifest};
use sc_services::CatalogService;
use sc_sources::{
    JellyfinClient, LocalLibrarySource, ManualEntry, ManualStreamSource, SourceRequest,
    StreamSource,
};
use sc_store::{LibraryFile, Store};
use sc_subtitles::find_sidecars;
use serde_json::json;
use std::error::Error;
use std::path::{Path, PathBuf};
use std::sync::Arc;

mod calendar_api;
mod cast;
mod mdns;
mod rails_api;
mod remote;
mod server;

type CliResult<T> = Result<T, Box<dyn Error>>;

#[derive(Parser)]
#[command(name = "sc", version, about = "Superpuper Cinema command line tools")]
struct Cli {
    /// SQLite database path. Defaults to $SC_DATA_DIR/superpupercinema.db.
    #[arg(long, global = true, env = "SC_DB")]
    db: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan folders into the library table.
    Scan {
        #[arg(required = true)]
        roots: Vec<PathBuf>,
        #[arg(long, default_value = "local")]
        id: String,
        #[arg(long, default_value = "Local library")]
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// List catalog titles.
    List {
        #[arg(long)]
        query: Option<String>,
        #[arg(long, value_parser = parse_media_kind)]
        kind: Option<MediaKind>,
        #[arg(long, default_value_t = 40)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Search the local catalog.
    Search {
        query: String,
        #[arg(long, value_parser = parse_media_kind)]
        kind: Option<MediaKind>,
        #[arg(long, default_value_t = 40)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Import a movie or series NFO file.
    ImportNfo {
        path: PathBuf,
        #[arg(long)]
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Validate a declarative plugin manifest.
    Plugin {
        #[command(subcommand)]
        command: PluginCommand,
    },
    /// Probe a first-party source without saving its state.
    Source {
        #[command(subcommand)]
        command: SourceCommand,
    },
    /// Optional TMDB metadata operations.
    Metadata {
        #[command(subcommand)]
        command: MetadataCommand,
    },
    /// Inspect subtitle sidecar files.
    Subtitles {
        #[command(subcommand)]
        command: SubtitlesCommand,
    },
    /// Read and update local playback progress.
    Progress {
        #[command(subcommand)]
        command: ProgressCommand,
    },
    /// Show or update app settings.
    Settings {
        #[command(subcommand)]
        command: SettingsCommand,
    },
    /// Inspect persisted source health.
    Health {
        #[command(subcommand)]
        command: HealthCommand,
    },
    /// Serve the temporary browser UI and its loopback JSON API.
    Serve {
        /// Loopback port; the server never binds to a public interface.
        #[arg(long, default_value_t = 8787)]
        port: u16,
        /// Built single-file UI bundle.
        #[arg(long, default_value = "ui/dist/index.html")]
        ui: PathBuf,
        /// Use a disposable in-memory demo catalog instead of the database.
        #[arg(long)]
        demo: bool,
    },
}

#[derive(Subcommand)]
enum PluginCommand {
    /// Parse and strictly validate a manifest JSON file.
    Validate {
        path: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum SourceCommand {
    /// Probe local, manual or Jellyfin settings supplied on the command line.
    Check {
        #[arg(long, value_parser = ["local", "manual", "jellyfin"], default_value = "local")]
        kind: String,
        #[arg(long = "root")]
        roots: Vec<PathBuf>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, default_value = "cli-source")]
        id: String,
        #[arg(long, default_value = "CLI source")]
        name: String,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        season: Option<u16>,
        #[arg(long)]
        episode: Option<u16>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum MetadataCommand {
    /// Search TMDB without importing anything.
    Search {
        query: String,
        #[arg(long, default_value = "ru", value_parser = parse_language)]
        language: Language,
        #[arg(long)]
        json: bool,
    },
    /// Fetch and store one TMDB item.
    Import {
        item_id: String,
        #[arg(long, default_value = "ru", value_parser = parse_language)]
        language: Language,
        #[arg(long)]
        json: bool,
    },
    /// Import every episode of one season for a stored series.
    Episodes {
        title_id: String,
        #[arg(long)]
        season: u16,
        #[arg(long, default_value = "ru", value_parser = parse_language)]
        language: Language,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum SubtitlesCommand {
    /// List subtitle files that sit next to a video file.
    Sidecar {
        video: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum ProgressCommand {
    /// Store a playback position.
    Set {
        item_id: String,
        title_id: String,
        #[arg(long)]
        position: f64,
        #[arg(long)]
        duration: f64,
        #[arg(long)]
        episode_id: Option<String>,
        #[arg(long)]
        season: Option<u16>,
        #[arg(long)]
        episode: Option<u16>,
        #[arg(long, default_value_t = 1.0)]
        speed: f32,
        #[arg(long)]
        json: bool,
    },
    /// Show continue-watching entries.
    List {
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Delete progress for one item.
    Clear {
        item_id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum SettingsCommand {
    Show {
        #[arg(long)]
        json: bool,
    },
    Set {
        #[arg(long)]
        theme: Option<String>,
        #[arg(long, value_parser = parse_language)]
        language: Option<Language>,
        #[arg(long, value_parser = parse_density)]
        density: Option<Density>,
        #[arg(long)]
        reduced_motion: Option<bool>,
        #[arg(long)]
        autoplay_next: Option<bool>,
        #[arg(long)]
        resume_from_position: Option<bool>,
        #[arg(long)]
        subtitles_enabled: Option<bool>,
        #[arg(long, value_parser = parse_subtitle_size)]
        subtitle_size: Option<SubtitleSize>,
        #[arg(long)]
        preferred_audio_language: Option<String>,
        #[arg(long)]
        preferred_subtitle_language: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum HealthCommand {
    /// List persisted source health rows.
    List {
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

async fn run() -> CliResult<()> {
    let Cli { db, command } = Cli::parse();
    match command {
        Commands::Scan {
            roots,
            id,
            name,
            json,
        } => scan(&db, roots, id, name, json),
        Commands::List {
            query,
            kind,
            limit,
            json,
        } => {
            let store = open_store(&db)?;
            let page = store.list_titles(
                &CatalogQuery {
                    text: query,
                    kind,
                    sort: CatalogSort::TitleAsc,
                    ..CatalogQuery::default()
                },
                limit,
            )?;
            print_titles(&page.items, json)
        }
        Commands::Search {
            query,
            kind,
            limit,
            json,
        } => {
            let store = open_store(&db)?;
            let page = store.list_titles(
                &CatalogQuery {
                    text: Some(query),
                    kind,
                    sort: CatalogSort::TitleAsc,
                    ..CatalogQuery::default()
                },
                limit,
            )?;
            print_titles(&page.items, json)
        }
        Commands::ImportNfo { path, id, json } => {
            let store = open_store(&db)?;
            let title = read_title_nfo(&path, id)?;
            store.upsert_title(&title)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&title)?);
            } else {
                println!("imported {}", title_summary(&title));
            }
            Ok(())
        }
        Commands::Plugin { command } => match command {
            PluginCommand::Validate { path, json } => plugin_validate(&path, json),
        },
        Commands::Source { command } => match command {
            SourceCommand::Check {
                kind,
                roots,
                url,
                title,
                id,
                name,
                query,
                season,
                episode,
                json,
            } => {
                source_check(
                    kind, roots, url, title, id, name, query, season, episode, json,
                )
                .await
            }
        },
        Commands::Metadata { command } => match command {
            MetadataCommand::Search {
                query,
                language,
                json,
            } => {
                let provider = tmdb_provider()?;
                let hits = provider.search_titles(&query, language).await?;
                if json {
                    let values: Vec<_> = hits
                        .iter()
                        .map(|hit| {
                            json!({
                                "provider_item_id": hit.provider_item_id,
                                "title": hit.title,
                                "year": hit.year,
                                "kind": hit.kind.as_str(),
                            })
                        })
                        .collect();
                    println!("{}", serde_json::to_string_pretty(&values)?);
                } else if hits.is_empty() {
                    println!("no results");
                } else {
                    for hit in hits {
                        println!(
                            "{}\t{}\t{}\t{}",
                            hit.provider_item_id,
                            hit.kind.as_str(),
                            hit.year
                                .map(|y| y.to_string())
                                .unwrap_or_else(|| "-".into()),
                            hit.title
                        );
                    }
                }
                Ok(())
            }
            MetadataCommand::Import {
                item_id,
                language,
                json,
            } => {
                let store = open_store(&db)?;
                let service = catalog_with_tmdb(store)?;
                let title = service.import_title(&item_id, language).await?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&title)?);
                } else {
                    println!("imported {}", title_summary(&title));
                }
                Ok(())
            }
            MetadataCommand::Episodes {
                title_id,
                season,
                language,
                json,
            } => {
                let store = open_store(&db)?;
                let service = catalog_with_tmdb(store)?;
                let episodes = service
                    .import_episodes_for_title(&title_id, season, language)
                    .await?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&episodes)?);
                } else if episodes.is_empty() {
                    println!("no episodes");
                } else {
                    for episode in episodes {
                        println!(
                            "{}\tS{:02}E{:02}\t{}",
                            episode.id,
                            episode.season,
                            episode.episode,
                            episode.title.get(language).unwrap_or(episode.id.as_str())
                        );
                    }
                }
                Ok(())
            }
        },
        Commands::Subtitles { command } => match command {
            SubtitlesCommand::Sidecar { video, json } => {
                let sidecars = find_sidecars(&video)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&sidecars)?);
                } else if sidecars.is_empty() {
                    println!("no sidecar subtitles");
                } else {
                    for sidecar in sidecars {
                        println!(
                            "{}\t{}\t{}\t{}",
                            sidecar.path.display(),
                            sidecar.language.as_deref().unwrap_or("-"),
                            sidecar.format.as_str(),
                            if sidecar.forced { "forced" } else { "" }
                        );
                    }
                }
                Ok(())
            }
        },
        Commands::Progress { command } => progress_command(&db, command),
        Commands::Settings { command } => settings_command(&db, command),
        Commands::Health { command } => match command {
            HealthCommand::List { json } => {
                let store = open_store(&db)?;
                let rows = store.list_source_health()?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&rows)?);
                } else if rows.is_empty() {
                    println!("no health rows");
                } else {
                    for row in rows {
                        println!(
                            "{}\tfailures={}\tcircuit={}\tlast_success={}\tlast_error={}",
                            row.source_id,
                            row.consecutive_failures,
                            row.circuit_open_until
                                .map(|t| t.to_rfc3339())
                                .unwrap_or_else(|| "-".into()),
                            row.last_success_at
                                .map(|t| t.to_rfc3339())
                                .unwrap_or_else(|| "-".into()),
                            row.last_error.as_deref().unwrap_or("-")
                        );
                    }
                }
                Ok(())
            }
        },
        Commands::Serve { port, ui, demo } => server::serve(db, port, ui, demo).await,
    }
}

fn scan(
    db: &Option<PathBuf>,
    roots: Vec<PathBuf>,
    id: String,
    name: String,
    json: bool,
) -> CliResult<()> {
    for root in &roots {
        if !root.is_dir() {
            return Err(format!("not a readable folder: {}", root.display()).into());
        }
    }
    let source = LocalLibrarySource::new(id, name, roots)?;
    let files = source.scan()?;
    let store = open_store(db)?;
    let now = Utc::now();
    for file in &files {
        store.upsert_library_file(&LibraryFile {
            path: file.path.to_string_lossy().into_owned(),
            title_id: None,
            kind: file.kind,
            size_bytes: file.size_bytes,
            added_at: now,
            checked_at: now,
        })?;
    }
    if json {
        let values: Vec<_> = files
            .iter()
            .map(|file| {
                json!({
                    "id": file.id,
                    "path": file.path.to_string_lossy(),
                    "title": file.title,
                    "year": file.year,
                    "kind": file.kind.as_str(),
                    "season": file.season,
                    "episode": file.episode,
                    "display_name": file.display_name(),
                    "size_bytes": file.size_bytes,
                })
            })
            .collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "source_id": source.id(),
                "stored": files.len(),
                "files": values,
            }))?
        );
    } else {
        for file in &files {
            println!("{}\t{}", file.display_name(), file.path.display());
        }
        println!("stored {} file(s)", files.len());
    }
    Ok(())
}

fn plugin_validate(path: &Path, json: bool) -> CliResult<()> {
    // task-50 + СЂР°СЃС€РёСЂРµРЅРёРµ v3: СЃС‚СЂРѕРіРёР№ СЂР°Р·Р±РѕСЂ Рё РїСЂРѕРІРµСЂРєР° РїРѕР»РёС‚РёРєРё РґР»СЏ РІСЃРµС…
    // С‚СЂС‘С… РїРѕРєРѕР»РµРЅРёР№ РјР°РЅРёС„РµСЃС‚Р°. v1 вЂ” sc_plugins::parse_manifest, v2 вЂ”
    // sc_plugin_host::parse_manifest_v2, v3 вЂ” sc_plugin_host::parse_manifest_v3
    // (provР°РЅР°РЅСЃ, source_kind-РїРѕР»РёС‚РёРєР°, kinds embed/availability).
    let metadata = std::fs::metadata(path)?;
    if metadata.len() > (512 * 1024) {
        return Err("manifest exceeds 512 KiB".into());
    }
    let raw = std::fs::read_to_string(path)?;
    let stripped = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let schema_version = serde_json::from_str::<serde_json::Value>(stripped)
        .ok()
        .and_then(|v| v.get("schema_version").and_then(|s| s.as_u64()));
    match schema_version {
        Some(3) => {
            let manifest = sc_plugin_host::parse_manifest_v3(&raw)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "id": manifest.id,
                        "name": manifest.name,
                        "version": manifest.version,
                        "schema_version": manifest.schema_version,
                        "apiVersion": manifest.api_version,
                        "source_kind": manifest.source_kind.as_str(),
                        "trust": manifest.trust(),
                        "execution_mode": manifest.execution_mode(),
                        "runtime": manifest.runtime().as_str(),
                        "kinds": manifest.kinds.iter().map(|k| k.as_str()).collect::<Vec<_>>(),
                        "capabilities": manifest.capabilities,
                        "hosts": manifest.permissions.network.hosts.len(),
                        "regions": manifest.region_allowlist,
                        "prerelease": manifest.is_prerelease(),
                        "valid": true,
                    }))?
                );
            } else {
                println!(
                    "ok\t{}\tname={}\tschema=3\tsource_kind={}\ttrust={}",
                    manifest.id,
                    manifest.name,
                    manifest.source_kind.as_str(),
                    manifest.trust()
                );
            }
            Ok(())
        }
        Some(2) => {
            let manifest = sc_plugin_host::parse_manifest_v2(&raw)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "id": manifest.id,
                        "name": manifest.name,
                        "version": manifest.version,
                        "schema_version": manifest.schema_version,
                        "apiVersion": manifest.api_version,
                        "runtime": manifest.runtime().as_str(),
                        "kinds": manifest.kinds.iter().map(|k| k.as_str()).collect::<Vec<_>>(),
                        "capabilities": manifest.capabilities,
                        "hosts": manifest.permissions.network.hosts.len(),
                        "valid": true,
                    }))?
                );
            } else {
                println!(
                    "ok\t{}\tname={}\tschema=2\truntime={}",
                    manifest.id,
                    manifest.name,
                    manifest.runtime().as_str()
                );
            }
            Ok(())
        }
        _ => {
            // v1 Рё РІСЃС‘ РѕСЃС‚Р°Р»СЊРЅРѕРµ вЂ” РїСЂРµР¶РЅРµРµ РїРѕРІРµРґРµРЅРёРµ Рё РїСЂРµР¶РЅРёРµ СЃРѕРѕР±С‰РµРЅРёСЏ РѕР± РѕС€РёР±РєР°С…
            // ("unsupported plugin schema_version N; this host speaks version 1").
            let manifest = parse_manifest(&raw)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "id": manifest.id,
                        "name": manifest.name,
                        "version": manifest.version,
                        "schema_version": manifest.schema_version,
                        "capabilities": manifest.capabilities.len(),
                        "rows": manifest.rows.len(),
                        "actions": manifest.actions.len(),
                    }))?
                );
            } else {
                println!(
                    "ok\t{}\tname={}\tschema={}",
                    manifest_summary(&manifest),
                    manifest.name,
                    manifest.schema_version
                );
            }
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn source_check(
    kind: String,
    roots: Vec<PathBuf>,
    url: Option<String>,
    title: Option<String>,
    id: String,
    name: String,
    query: Option<String>,
    season: Option<u16>,
    episode: Option<u16>,
    json: bool,
) -> CliResult<()> {
    let source: Arc<dyn StreamSource> = match kind.as_str() {
        "local" => {
            if roots.is_empty() {
                return Err("local source check needs at least one --root".into());
            }
            for root in &roots {
                if !root.is_dir() {
                    return Err(format!("not a readable folder: {}", root.display()).into());
                }
            }
            Arc::new(LocalLibrarySource::new(id, name, roots)?)
        }
        "manual" => {
            let url = url.ok_or("manual source check needs --url")?;
            let entry = ManualEntry {
                id: "cli".into(),
                title: title.unwrap_or_else(|| "Manual stream".into()),
                url,
                quality: None,
                audio_languages: Vec::new(),
                subtitle_languages: Vec::new(),
            };
            Arc::new(ManualStreamSource::new(id, name, vec![entry])?)
        }
        "jellyfin" => {
            let base = url
                .or_else(|| std::env::var("SC_JELLYFIN_URL").ok())
                .ok_or("Jellyfin needs --url or SC_JELLYFIN_URL")?;
            let key = std::env::var("SC_JELLYFIN_KEY")
                .map_err(|_| "Jellyfin needs SC_JELLYFIN_KEY in the environment")?;
            let user = std::env::var("SC_JELLYFIN_USER_ID").ok();
            Arc::new(JellyfinClient::with_identity(id, name, &base, key, user)?)
        }
        _ => unreachable!(),
    };
    let info = source.probe().await?;
    let mut candidates = Vec::new();
    if let Some(query) = query {
        candidates = source
            .candidates(&SourceRequest {
                query,
                season,
                episode,
                ..SourceRequest::default()
            })
            .await?;
    }
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "id": info.id,
                "display_name": info.display_name,
                "kind": info.kind.as_str(),
                "available": info.available,
                "description": info.description,
                "candidates": candidates.iter().map(candidate_json).collect::<Vec<_>>(),
            }))?
        );
    } else {
        println!(
            "{}\t{}\t{}\tavailable={}{}",
            info.id,
            info.kind,
            info.display_name,
            info.available,
            info.description
                .map(|d| format!("\t{d}"))
                .unwrap_or_default()
        );
        for candidate in &candidates {
            println!(
                "{}\t{}\t{}\t{}\t{}",
                candidate.id.as_str(),
                protocol_name(candidate.protocol),
                candidate
                    .quality
                    .height
                    .map(|h| format!("{h}p"))
                    .unwrap_or_else(|| "-".into()),
                candidate.title,
                redact_url(&candidate.url)
            );
        }
    }
    Ok(())
}

fn candidate_json(candidate: &StreamCandidate) -> serde_json::Value {
    json!({
        "id": candidate.id.as_str(),
        "source_id": candidate.source_id,
        "title": candidate.title,
        "protocol": protocol_name(candidate.protocol),
        "height": candidate.quality.height,
        "url": redact_url(&candidate.url),
        "expires_at": candidate.expires_at.map(|t| t.to_rfc3339()),
    })
}

fn protocol_name(protocol: StreamProtocol) -> &'static str {
    match protocol {
        StreamProtocol::Local => "local",
        StreamProtocol::Progressive => "progressive",
        StreamProtocol::Hls => "hls",
    }
}

fn progress_command(db: &Option<PathBuf>, command: ProgressCommand) -> CliResult<()> {
    let store = open_store(db)?;
    match command {
        ProgressCommand::Set {
            item_id,
            title_id,
            position,
            duration,
            episode_id,
            season,
            episode,
            speed,
            json,
        } => {
            if item_id.trim().is_empty() || title_id.trim().is_empty() {
                return Err("item_id and title_id must not be empty".into());
            }
            if !(0.25..=4.0).contains(&speed) || !speed.is_finite() {
                return Err("speed must be finite and within 0.25..=4.0".into());
            }
            let mut progress = WatchProgress::new(item_id, title_id);
            progress.episode_id = episode_id.filter(|id| !id.trim().is_empty());
            progress.season = season;
            progress.episode = episode;
            progress.speed = speed;
            progress.record(position, duration, Utc::now())?;
            store.save_progress(&progress)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&progress)?);
            } else {
                println!(
                    "{} saved at {:.1}s / {:.1}s ({:.1}%)",
                    progress.item_id,
                    progress.position_secs,
                    progress.duration_secs,
                    progress.percent()
                );
            }
            Ok(())
        }
        ProgressCommand::List { limit, json } => {
            let items = store.continue_watching(limit)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&items)?);
            } else if items.is_empty() {
                println!("nothing to continue");
            } else {
                for item in items {
                    let name = item
                        .title
                        .as_ref()
                        .map(|title| title_name(title, Language::Ru).to_owned())
                        .unwrap_or_else(|| item.progress.title_id.clone());
                    println!(
                        "{}\t{}\t{:.1}%\t{:.0}s / {:.0}s",
                        item.progress.item_id,
                        name,
                        item.progress.percent(),
                        item.progress.position_secs,
                        item.progress.duration_secs
                    );
                }
            }
            Ok(())
        }
        ProgressCommand::Clear { item_id, json } => {
            let removed = store.clear_progress(&item_id)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "removed": removed }))?
                );
            } else {
                println!("{}", if removed { "removed" } else { "not found" });
            }
            Ok(())
        }
    }
}

fn settings_command(db: &Option<PathBuf>, command: SettingsCommand) -> CliResult<()> {
    let store = open_store(db)?;
    match command {
        SettingsCommand::Show { .. } => {
            let settings = store.load_settings()?;
            println!("{}", serde_json::to_string_pretty(&settings)?);
            Ok(())
        }
        SettingsCommand::Set {
            theme,
            language,
            density,
            reduced_motion,
            autoplay_next,
            resume_from_position,
            subtitles_enabled,
            subtitle_size,
            preferred_audio_language,
            preferred_subtitle_language,
            json: _,
        } => {
            let mut settings = store.load_settings()?;
            let patch = SettingsPatch {
                theme,
                language,
                density,
                reduced_motion,
                autoplay_next,
                resume_from_position,
                subtitles_enabled,
                subtitle_size,
                preferred_audio_language: preferred_audio_language.map(Some),
                preferred_subtitle_language: preferred_subtitle_language.map(Some),
                ..Default::default()
            };
            settings.apply(patch)?;
            settings.validate()?;
            store.save_settings(&settings)?;
            println!("{}", serde_json::to_string_pretty(&settings)?);
            Ok(())
        }
    }
}

fn print_titles(titles: &[Title], json: bool) -> CliResult<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(titles)?);
    } else if titles.is_empty() {
        println!("no titles");
    } else {
        for title in titles {
            println!("{}", title_summary(title));
        }
    }
    Ok(())
}

fn title_summary(title: &Title) -> String {
    let name = title_name(title, Language::Ru);
    let year = title
        .year
        .map(|year| year.to_string())
        .unwrap_or_else(|| "-".into());
    let rating = title
        .rating
        .map(|rating| format!("{:.1}", rating.value()))
        .unwrap_or_else(|| "-".into());
    format!(
        "{}\t{}\t{}\t{}\t{}",
        title.id,
        title.kind.as_str(),
        year,
        rating,
        name
    )
}

fn title_name(title: &Title, language: Language) -> &str {
    title
        .title
        .get(language)
        .or_else(|| title.title.get(Language::En))
        .unwrap_or(title.id.as_str())
}

fn open_store(db: &Option<PathBuf>) -> CliResult<Arc<Store>> {
    let path = store_path(db);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    Ok(Arc::new(Store::open(path)?))
}

fn store_path(db: &Option<PathBuf>) -> PathBuf {
    if let Some(path) = db {
        return path.clone();
    }
    let dir = std::env::var_os("SC_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("data")
        });
    dir.join("superpupercinema.db")
}

fn tmdb_auth_from_env() -> Option<TmdbAuth> {
    if let Ok(key) = std::env::var("SC_TMDB_KEY") {
        if !key.trim().is_empty() {
            return Some(TmdbAuth::ApiKey(key));
        }
    }
    if let Ok(token) = std::env::var("SC_TMDB_TOKEN") {
        if !token.trim().is_empty() {
            return Some(TmdbAuth::Bearer(token));
        }
    }
    None
}

fn tmdb_provider() -> CliResult<Arc<dyn MetadataProvider>> {
    if let Some(auth) = tmdb_auth_from_env() {
        return Ok(Arc::new(TmdbClient::new(auth)?));
    }
    Err("TMDB credential is missing: set SC_TMDB_KEY or SC_TMDB_TOKEN".into())
}

fn catalog_with_tmdb(store: Arc<Store>) -> CliResult<CatalogService> {
    let provider: Arc<dyn MetadataProvider> = tmdb_provider()?;
    Ok(CatalogService::new(store, Some(provider)))
}

fn parse_language(value: &str) -> Result<Language, String> {
    Language::parse(value).ok_or_else(|| format!("unknown language '{value}', use ru or en"))
}

fn parse_media_kind(value: &str) -> Result<MediaKind, String> {
    MediaKind::parse(value).ok_or_else(|| format!("unknown kind '{value}', use movie or series"))
}

fn parse_density(value: &str) -> Result<Density, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "comfortable" => Ok(Density::Comfortable),
        "compact" => Ok(Density::Compact),
        _ => Err("density must be comfortable or compact".into()),
    }
}

fn parse_subtitle_size(value: &str) -> Result<SubtitleSize, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "small" => Ok(SubtitleSize::Small),
        "medium" => Ok(SubtitleSize::Medium),
        "large" => Ok(SubtitleSize::Large),
        _ => Err("subtitle size must be small, medium or large".into()),
    }
}
