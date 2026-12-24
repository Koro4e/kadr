# Plugins and content sources

Research for a native Rust media center with a custom GPU UI and embedded libmpv.

**Scope.** This report looks at how Lampa, Lampac NextGen, Stremio addons, Kodi and Jellyfin structure their extension points, then proposes a native Rust plugin architecture for legal HTTP(S)/HLS and local media. It deliberately excludes torrents, P2P, magnets, trackers and TorrServer-style playback. It also excludes reverse-engineering provider endpoints or recommending unlicensed sources.

**Evidence tags.** `[R]` means read directly in a primary source; `[I]` means inference from the code/docs; `[U]` means unverified or conflicting information. Links point to the source used.

---

## 1. Lampa

### What a plugin is

Lampa is a browser JavaScript single-page application. Its public extension mechanism is not a sandboxed addon API: a “plugin” is a JavaScript file injected into the running page as a `<script>` element, with access to the global `window.Lampa` object. There is no bundler, module boundary, iframe, or permission model. The official Russian docs describe plugins as standalone scripts that are loaded after the application and use the `Lampa` global. [R] [Getting started](https://github.com/yumata/lampa-source/blob/main/docs/ru/01-getting-started.md)

The loader confirms this. `src/core/plugins.js` validates a plugin object, blocks a small blacklist, adds URL parameters, and calls `Utils.putScriptAsync([addPluginParams(plug.url)], ...)`. Another path creates a `<script>` element and assigns plugin code to `s.text`. Fetched plugin source is cached. There is no isolation boundary. [R] [plugins.js](https://github.com/yumata/lampa-source/blob/main/src/core/plugins.js)

The extension installer is similarly permissive: it fetches the URL, checks that the response contains the text `Lampa.`, then stores it in the plugin list/local storage and calls `Plugins.push`. That check is a sanity check, not a security control. [R] [extension.js](https://github.com/yumata/lampa-source/blob/main/src/interaction/extensions/extension.js)

### Lifecycle and extension points

The common plugin pattern is:

1. Guard against double initialization with a unique global flag.
2. If `window.appready` is already true, run `init()`.
3. Otherwise subscribe to `Lampa.Listener.follow('app', ...)` and wait for `e.type === 'ready'`.
4. In `init()`, register templates, translations, components, settings, manifest entries, menu items and listeners.

[R] [Lifecycle](https://github.com/yumata/lampa-source/blob/main/docs/ru/02-lifecycle.md), [Pitfalls](https://github.com/yumata/lampa-source/blob/main/docs/ru/11-pitfalls.md)

The event bus is central:

- `Lampa.Listener.follow(event, fn)` and `Lampa.Listener.remove(event, fn)`.
- Private buses via `Lampa.Subscribe()`.
- App events: `start`, `ready`.
- Activity events: `create`, `init`, `start`, `destroy`, `archive`.
- Player events: `create`, `start`, `ready`, `destroy`, `external`.
- Player-video events: `canplay`, `timeupdate`, `ended`, `error`, `play`, `pause`, `rewind`, `tracks`, `subs`, `levels`, `progress`, `loadeddata`, `videosize`.

[R] [Events](https://github.com/yumata/lampa-source/blob/main/docs/ru/03-events.md)

A plugin can add a screen by registering a component and pushing an activity:

- `Lampa.Component.add(name, ComponentCtor)`.
- `Lampa.Activity.push({ component, ... })`.
- Component contract: `create()` returns a DOM element synchronously; `start()`, `stop()`, `destroy()` manage lifecycle.

[R] [Lifecycle](https://github.com/yumata/lampa-source/blob/main/docs/ru/02-lifecycle.md), [Manifest and menu](https://github.com/yumata/lampa-source/blob/main/docs/ru/09-manifest-menu.md)

Sidebar/menu items are commonly inserted with raw DOM operations under `.menu .menu__list` after app ready. That is a convention, not a stable layout API. [R] [Getting started](https://github.com/yumata/lampa-source/blob/main/docs/ru/01-getting-started.md), [Manifest and menu](https://github.com/yumata/lampa-source/blob/main/docs/ru/09-manifest-menu.md)

Context-menu contributions are declared through `Lampa.Manifest.plugins`:

```js
Lampa.Manifest.plugins = {
  type: 'video',
  onContextMenu(card) { /* add menu action */ },
  onContextLauch(card) { /* launch action */ }
}
```

The manifest setter appends objects of the declared type to an internal list. The `card` object includes TMDB `id`, `title`, `original_title`, `name`, optional `imdb_id`, `media_type` and dates. [R] [Manifest and menu](https://github.com/yumata/lampa-source/blob/main/docs/ru/09-manifest-menu.md), [manifest.js](https://github.com/yumata/lampa-source/blob/main/src/core/manifest.js)

Player integration is event-based:

- In `Player:create`, a plugin can inspect `data.data` and call `data.abort()` to cancel the launch.
- In `Player:start`, it sees `data.url`, `data.title`, `data.movie`.
- In `Player:ready`, it can call `Lampa.PlayerPanel.setTracks([{ id, title, lang }])` and `Lampa.PlayerPanel.setSubs([{ id, title, lang, url }])`.
- `Player:destroy` is where listeners and panel state should be cleaned up.
- `PlayerVideo` is recreated per playback; subscribe in `Player:start`, unsubscribe in `Player:destroy`.

[R] [Player](https://github.com/yumata/lampa-source/blob/main/docs/ru/10-player.md), [Events](https://github.com/yumata/lampa-source/blob/main/docs/ru/03-events.md), [Pitfalls](https://github.com/yumata/lampa-source/blob/main/docs/ru/11-pitfalls.md)

Storage and networking are convenience wrappers, not abstractions that help a native host:

- `Lampa.Storage` is a localStorage-like API backed by cache/IndexedDB.
- `Lampa.Reguest` wraps jQuery-style AJAX (`get`, `silent`, `quiet`, `last`, `native`, `clear`).

[R] [Storage and network](https://github.com/yumata/lampa-source/blob/main/docs/ru/04-storage-network.md)

### Assessment

Lampa has **no formal catalog/source-provider contract**. The extension surface is “trusted JavaScript with access to the whole UI”: events, custom screens, context-menu actions, player hooks, settings, and raw DOM. A native Rust app cannot reuse a Lampa plugin without embedding a browser and reproducing Lampa’s globals, which would be a compatibility project, not an architecture.

What is worth borrowing:

- Lifecycle events with explicit app-ready and player-ready phases.
- Context-menu actions on a title/episode card.
- Player handoff as a discrete event with an abort path.
- Settings and menu contributions.

What must not be copied:

- Arbitrary JS in the UI process.
- Raw DOM injection as the UI extension model.
- A global mutable namespace as the plugin ABI.

**Verdict:** concepts only; no runtime reuse. [R/I]

---

## 2. Lampac NextGen

### What it is

Lampac NextGen is a self-hosted ASP.NET Core backend for Lampa. It serves a Lampa client plugin at `/online.js` and source data under `/lite/*`. It is an aggregator: its value is a large set of provider integrations, not a clean public content API. The upstream README advertises many VOD sources; those providers are not enumerated here, and their legal status is not established by the project. Treat the upstream service as legally risky and out of scope for a product that bundles sources. [R] [repository](https://github.com/lampac-nextgen/lampac), [Online README](https://github.com/lampac-nextgen/lampac/blob/main/Online/README.md)

### Runtime shape

- ASP.NET Core on `net10.0`, default port **9118**.
- A single host process in `Core/`; feature projects reference `Shared/`.
- Modules are loaded at startup from `module/` and `mods/`.
- Prebuilt module DLLs are loaded. Source folders with a `manifest.json` can be compiled when `LoadModules` matches and the folder is not in `SkipModules`.
- Configuration precedence: defaults in `Shared/CoreInit.cs`, then `config/base.conf`, then operator `init.conf`/`init.yaml`, then module `manifest.json` `enable`.

[R] [ARCHITECTURE.md](https://github.com/lampac-nextgen/lampac/blob/main/ARCHITECTURE.md)

Modules are C# code compiled at runtime with Roslyn. A module has `manifest.json` fields such as `enable`, `dynamic`, `tree`, then `IModuleConfigure` and `IModuleLoaded`; custom online modules use `ModInit`, `ModuleInvoke.Init`, and `BaseOnlineController`/`BaseSisiController`. The docs warn that some modules do not fully escape incoming requests, so the service should only be exposed on trusted networks. [R] [Modules](https://docs.lampac.dev/architecture/modules), [Online module](https://docs.lampac.dev/modules/online)

### HTTP API surface

The public API is documented manually, not through OpenAPI:

- `GET /online.js` — Lampa 3.0 VOD plugin.
- `GET /online/js/{token}` — token-auth variant.
- `GET /lite/{provider}` — provider source list. Query parameters include `title`, `year`, `kp`, `imdb`, `tmdb`, `s`, `e`; `token`/`account_email` may be required for paid providers.
- `GET /externalids` — ID mapping.
- `GET /lifeevents` — long-poll source-check results.
- `GET /lite/withsearch` — search across providers.
- `GET /lite/events` — aggregate availability check.

[R] [API overview](https://docs.lampac.dev/api/overview), [Online API](https://docs.lampac.dev/api/online)

Most public endpoints, including `/online.js` and `/lite/*`, are unauthenticated by default. Optional `accsdb` tokens and an auth-plugin route exist. There is a WAF with per-endpoint limits (for example `/lite/` and `/externalids`; limits are configurable via `WAF.limit_map`). [R] [API overview](https://docs.lampac.dev/api/overview)

The availability flow is a two-step long poll:

1. `GET /lite/events?id=...&serial=0&title=...&original_title=...&year=...&source=tmdb&life=true` returns `{"life": true, "memkey": "..."}`.
2. Poll `GET /lifeevents?memkey=...&seen=N` until the response has `ready: true`.

The result contains `tasks`, `head`, `pending`, and `online[]` descriptors such as `name`, `url`, `index`, `show`, `balanser`, `rch`. These are plugin-facing UI descriptors, not a normalized playable URL. Working-source results are cached (minutes, not seconds); ordering is controlled by `displayindex`. [R] [Online API](https://docs.lampac.dev/api/online)

### Playback path

A provider returns an encrypted `ProxyLink`; the player fetches `/proxy/{token}` or `/proxy-dash/`. `/proxy` is branched in `Core/Startup.cs` before `accsdb`. This is an internal integration detail, not a documented stable CDN contract. Provider responses are provider-specific, may require credentials, and may be opaque. [R] [ARCHITECTURE.md](https://github.com/lampac-nextgen/lampac/blob/main/ARCHITECTURE.md)

The actual playback resolution and URL selection logic lives in `Online/plugin.js`, not in a small generic REST spec. The documented `/lite/events` and `/lite/{provider}` endpoints are designed for that plugin’s expectations. [R] [Online plugin.js](https://github.com/lampac-nextgen/lampac/blob/main/Online/plugin.js)

### Could a native Rust client integrate?

Technically yes for the JSON calls: they are HTTP, usually localhost, and token auth is optional. But the integration is not clean:

- No OpenAPI, no versioned public contract, no compatibility policy.
- Routes are shaped around Lampac’s Lampa plugin, not around a generic source interface.
- Provider-specific response schemas and credentials.
- Encrypted proxy links add a Lampac-specific playback path.
- Optional reverse proxy, WAF and auth add deployment variance.
- The upstream project and its providers can change without notice.
- Legal/ToS status of provider content is unclear; bundling or default-enabling it is not acceptable for a product.

**Verdict:** do **not** make Lampac a v1 dependency and do **not** run `/online.js` in a hidden WebView. A hidden browser would add weight and fragility while still returning provider-specific, legally uncertain results. If ever supported, expose it as an explicitly experimental, user-configured HTTP source adapter, disabled by default, with a clear warning that the user is responsible for the service and its content. Never bundle providers or P2P functionality. [R/I]

---

## 3. Stremio addons, Kodi and Jellyfin (brief)

### Stremio addon protocol (HTTP streams only)

Stremio addons are small HTTP servers. The contract is pleasantly simple:

- `GET /manifest.json` describes the addon.
- Resource requests use `GET /{resource}/{type}/{id}.json`.
- Resources include `catalog`, `meta`, `stream`, `subtitles`, `player`, `library`.

[R] [Protocol](https://stremio.github.io/stremio-addon-sdk/protocol.html)

The manifest requires `id`, `name`, `description`, `version`, `resources`, `types`, and `catalogs`; `idPrefixes` is optional. `resources` can be strings or objects with per-resource `types`/`idPrefixes`. `idPrefixes` filters which IDs the addon is called for (for example `tt`). [R] [Manifest](https://stremio.github.io/stremio-addon-sdk/api/responses/manifest.html)

A stream response is an array of stream objects. The relevant HTTP form is:

```json
{
  "url": "https://example.com/video.m3u8",
  "name": "1080p",
  "description": "HLS",
  "behaviorHints": {
    "notWebReady": true,
    "filename": "example.mkv",
    "videoSize": 123456789
  }
}
```

`url` is a direct HTTP(S)/FTP(S)/RTMP link; protocol support depends on the client. `name`, `title`/`description`, `subtitles`, and `behaviorHints` (`notWebReady`, `proxyHeaders`, `filename`, `videoSize`, `videoHash`, `bingeGroup`, `countryWhitelist`) add presentation and playback hints. `proxyHeaders` applies only to `url` streams and requires `notWebReady: true`; it supplies request/response headers. [R] [Stream object](https://stremio.github.io/stremio-addon-sdk/api/responses/stream.html)

The protocol also contains non-HTTP source types. They are **excluded by project rule**; an adapter must reject any stream object that does not contain a usable HTTP(S) `url`, and must not carry P2P metadata into the native model. [R/I]

This is the most reusable third-party protocol of the group: a native `StreamSource` adapter can fetch a manifest, check that `stream` is declared, call `/stream/{type}/{id}.json`, map only HTTP(S) `url` entries, and ignore the rest. It is still an untrusted ecosystem: addon URLs are arbitrary, results may be illegal, and `proxyHeaders` can carry sensitive values. If supported, make it user-installed, off by default, HTTPS-only for remote hosts, and subject to the same SSRF/redirect/header rules as any other source. [I]

**Verdict:** a good optional compatibility adapter, not a v1 bundled catalog. [I]

### Kodi

Kodi’s plugin sources are Python add-ons. `addon.xml` declares an extension point; for a video plugin the point is `xbmc.python.pluginsource`, with a `library` entry point and a `provides` list. The official schema defines `xbmc.python.pluginsource` and the `audio`/`video`/`image`/`executable`/`game` values. [R] [pluginsource.xsd](https://github.com/xbmc/xbmc/blob/master/addons/xbmc.python/pluginsource.xsd)

At runtime a plugin receives a handle and URL, builds a virtual directory with `xbmcplugin.addDirectoryItem`/`addDirectoryItems`, finishes with `endOfDirectory`, and resolves playable media with `setResolvedUrl`. [R] [xbmcplugin API](https://xbmc.github.io/docs.kodi.tv/master/kodi-dev-kit/group__python__xbmcplugin.html)

A Rust application cannot load these add-ons directly. It would need an embedded Python runtime plus implementations of Kodi’s `xbmc`, `xbmcplugin`, `xbmcgui`, `xbmcaddon` APIs and `plugin://` routing. That is a large compatibility layer for a legacy add-on ecosystem. [I]

**Verdict:** not reusable; borrow only the “virtual directory / playable item” mental model if useful. [I]

### Jellyfin

Jellyfin plugins are server-side .NET assemblies, not client-side source add-ons. A plugin implements `MediaBrowser.Common.Plugins.IPlugin` (name, description, ID, version, assembly path, data folder, uninstall hook) and is built against `Jellyfin.Controller`/`Jellyfin.Model` versions matching the server. The official template targets modern .NET and warns that a version mismatch makes the plugin show as unsupported. [R] [IPlugin.cs](https://github.com/jellyfin/jellyfin/blob/master/MediaBrowser.Common/Plugins/IPlugin.cs), [plugin template](https://github.com/jellyfin/jellyfin-plugin-template)

The plugin catalog includes authentication, channels, metadata, live TV, notifications and other server features. This is a server extension model, not a way to add a source to a TV client. [R] [Jellyfin plugins](https://jellyfin.org/docs/general/server/plugins/)

For this project, Jellyfin is best treated as an optional **content backend**: a native Rust HTTP client talks to the Jellyfin REST API for libraries, metadata, playback URLs and progress. Do not try to host Jellyfin plugins in the client. [I]

**Verdict:** integrate the REST API if Jellyfin support is wanted; do not reuse the plugin runtime. [I]

---

## 4. Metadata and subtitles

### TMDB

TMDB is the pragmatic primary metadata source for movies and TV: search, details, external IDs, images, credits, seasons and episodes.

- Authentication is an API key/read token.
- The legacy 40-requests-per-10-seconds limit was disabled in 2019, but there are still upper limits “somewhere in the 40 requests per second range”; the docs say this can change and clients must respect `429`.
- No SLA is provided.
- Free use is for non-commercial purposes **with attribution**. Commercial use requires a license from TMDB sales.
- Required attribution: use an approved TMDB logo and place this notice prominently in the app: “This product uses the TMDB API but is not endorsed or certified by TMDB.” The attribution belongs in an About/Credits section, and the TMDB mark must be less prominent than the app’s own mark.

[R] [Rate limiting](https://developer.themoviedb.org/docs/rate-limiting), [FAQ and attribution](https://developer.themoviedb.org/docs/faq)

Design implications:

- Cache metadata and images; do not hammer the API on every focus change.
- Centralize rate limiting and `429` backoff.
- Surface attribution in About/Credits, not as a permanent overlay on the TV UI.
- Treat the API key as extractable if embedded in a desktop binary. For a commercial product, use a small backend proxy or a licensed commercial key rather than shipping a secret that can be abused. [I]

### OpenSubtitles

OpenSubtitles is the dominant community subtitle service and the practical default for a v1 integration. The REST API base is `https://api.opensubtitles.com/api/v1`; every request needs an app API key and a descriptive `User-Agent`. The published flow is API key plus optional login token, subtitle search, then a download request that returns a file link. The Stoplight reference is JavaScript-rendered and could not be read in full here, so verify exact request/response fields during implementation. [R] [Getting started](https://opensubtitles.tawk.help/article/getting-started), [API overview](https://opensubtitles.tawk.help/article/about-the-api), [REST reference](https://opensubtitles.stoplight.io/docs/opensubtitles-api/e3750fd63a100-getting-started)

Quotas and terms:

- Search is not download-limited.
- Anonymous downloads: **5 per 24 hours per IP**.
- Logged-in users get more, varying by account tier. The official help center is internally inconsistent: “About the API” says a free account gets up to 20 downloads/day, while “Getting Started” says “from 10 for regular users to 1000 for VIP users.” Do not hard-code a logged-in quota; display the server’s remaining-quota/reset fields and handle quota errors.
- Paid “Pro” packages provide dedicated quotas and no end-user login for distributed apps.
- Integrator terms apply. They were not fully readable here because the page is JS-rendered; review them before shipping. [R/U] [About the API](https://opensubtitles.tawk.help/article/about-the-api), [Getting Started](https://opensubtitles.tawk.help/article/getting-started), [Pro packages](https://opensubtitles.tawk.help/article/pro-packages), [Integrator terms](https://opensubtitles.stoplight.io/docs/opensubtitles-api/f43c0749230b3-terms-of-use-for-integrators)

Design implications:

- Prefer embedded subtitle tracks and local `.srt`/`.ass` files first; they cost no quota and are often better synchronized.
- Search by external IDs and file hash where available; fall back to title/season/episode.
- Store the user’s OpenSubtitles token in the OS credential store, never in a config file or log.
- Handle `429`, quota-exhausted responses, and expired tokens explicitly. Do not retry a quota failure.
- For a distributed app, either require each user’s own account/key or buy a Pro package. Embedding a developer key with anonymous quota will hit per-IP limits quickly. [I]

### Open alternatives

- **TVmaze** — free REST API for TV shows, episodes, schedules and images at `https://api.tvmaze.com`; useful as a TV-specific fallback or for episode ordering. The API page is free and returns JSON; published guidance/community threads cite a limit of about 20 calls per 10 seconds per IP, though the rate-limit section did not render in this environment. TVmaze data is CC BY-SA 4.0 with a link-back requirement; confirm the current licensing text before shipping. [R/U] [TVmaze API](https://www.tvmaze.com/api)
- **Wikidata** — CC0 identifiers and some structured facts; good for ID reconciliation, not a replacement for posters, synopses or episode data. [I]
- **Local NFO/metadata and embedded tags** — the most “open” and reliable source for a local library. [I]
- **Subtitles** — no comparable open, licensed, broad-coverage API was identified. OpenSubtitles plus local/embedded tracks is the realistic v1 combination; do not scrape subtitle sites. [I]

TMDB is not open data: it is free for non-commercial use with attribution and licensed for commercial use. TVmaze is the closest open-licensed metadata alternative, but it is TV-only and has its own attribution/share-alike terms. [R]

---

## 5. Proposed Rust plugin architecture

### Principles

1. **No JavaScript and no WebView.** The plugin ABI is native Rust or a versioned JSON contract, not DOM/global injection.
2. **No arbitrary native libraries in v1.** Do not `dlopen` third-party `.dll`/`.so` plugins: ABI instability, crashes and full process compromise.
3. **Capabilities, not one giant “plugin”.** A plugin declares which roles it fills: metadata, catalog, stream source, subtitle source, live TV.
4. **The host owns UI, playback, focus, caching, rate limits, secrets and cancellation.** Plugins return data and declarative contributions, never pixels or HTML.
5. **No P2P fields anywhere in the model.** The schema cannot represent a magnet, info hash or tracker. This is a type-level exclusion, not a runtime filter alone.
6. **Legal provenance is visible.** Every source has an origin/terms note; no bundled unlicensed providers.

### Core traits

Use object-safe async traits (`async-trait` or boxed futures) behind a registry. Built-ins can be statically dispatched; third-party services use the same JSON shape over HTTP.

```rust
#[async_trait]
pub trait MetadataProvider: Send + Sync {
    fn manifest(&self) -> &PluginManifest;
    async fn search(&self, q: &SearchQuery, cx: &CancelToken) -> Result<Vec<MetadataHit>>;
    async fn details(&self, id: &ExternalId, cx: &CancelToken) -> Result<Metadata>;
}

#[async_trait]
pub trait StreamSource: Send + Sync {
    fn manifest(&self) -> &PluginManifest;
    async fn health(&self, cx: &CancelToken) -> Result<Health>;
    async fn search(&self, req: &SourceRequest, cx: &CancelToken) -> Result<Vec<StreamCandidate>>;
    async fn resolve(&self, candidate: &CandidateRef, cx: &CancelToken) -> Result<ResolvedStream>;
}

#[async_trait]
pub trait SubtitleProvider: Send + Sync {
    fn manifest(&self) -> &PluginManifest;
    async fn search(&self, req: &SubtitleQuery, cx: &CancelToken) -> Result<Vec<SubtitleCandidate>>;
    async fn fetch(&self, candidate: &SubtitleRef, cx: &CancelToken) -> Result<SubtitleBytes>;
}
```

`SourceRequest` carries normalized IDs (TMDB, IMDb, TVDB, TVmaze), title/year, season/episode, and preferred languages. `StreamCandidate` is deliberately rich enough to rank and display without another network call:

```rust
pub struct StreamCandidate {
    pub id: CandidateId,                 // opaque, scoped to the plugin
    pub title: String,
    pub show: Option<String>,
    pub season: Option<u16>,
    pub episode: Option<u16>,
    pub url: Url,                        // https/http(s)/local only
    pub protocol: StreamProtocol,        // Hls, Dash, Progressive, Local
    pub quality: Option<Quality>,        // height, bitrate, HDR
    pub audio_languages: Vec<Language>,
    pub subtitle_languages: Vec<Language>,
    pub headers: HeaderMap,              // allowlisted, redacted in logs
    pub expires_at: Option<SystemTime>,
    pub origin: SourceOrigin,            // plugin id + terms/attribution note
}
```

Validation is part of construction, not a later check:

- Parse with `url::Url`; reject non-`http(s)`/`file` schemes for the wrong context.
- Remote plugins may return only `https`; `http` is allowed only for loopback/LAN with explicit opt-in.
- `file:` is available only to the local-library provider, never to a remote plugin.
- Reject any candidate that contains credentials in the URL or a header outside the allowlist.
- Apply SSRF protection to remote plugin URLs and redirects (block link-local/private ranges unless the source is explicitly a LAN source).
- Do not log signed URLs or header values.

### Manifest and contribution points

A minimal manifest:

```json
{
  "schema_version": 1,
  "id": "com.example.tmdb",
  "name": "TMDB metadata",
  "version": "1.0.0",
  "kind": ["metadata"],
  "capabilities": { "search": true, "details": true },
  "permissions": {
    "network": ["api.themoviedb.org", "image.tmdb.org"],
    "filesystem": []
  },
  "config_schema": { "type": "object", "properties": {} },
  "ui": {
    "settings_section": "metadata",
    "detail_actions": []
  }
}
```

UI hooks are declarative contribution points, not code:

- `home_rows` — catalog rows with a title, item source and paging token.
- `catalog` — items rendered by the native host.
- `detail_actions` — buttons/actions on a title or episode page.
- `context_menu` — long-press/remote-menu actions.
- `search_suggestions` — optional provider suggestions.
- `settings_section` — JSON-Schema form rendered natively.
- `player_actions` — host-rendered overlay actions such as “Find subtitles” or “Try another source”.

Each contribution returns native models (`Card`, `Action`, `SettingField`) and fixed icon IDs/translation keys. The host controls layout, focus, 1080p TV sizing, remote-key behavior, animation and accessibility. A plugin cannot draw a custom overlay in v1.

### Hosting model

**v1: in-process, first-party providers.** Compile the small set of providers into the binary. They implement the traits directly and are reviewed with the app. This is the simplest, fastest and safest option.

**v1.5: out-of-process services over a versioned JSON contract.** A third-party plugin is a local HTTP service (or a supervised child process) exposing:

- `GET /manifest`
- `POST /v1/search`
- `POST /v1/resolve`
- `POST /v1/subtitles/search`
- `POST /v1/subtitles/fetch`
- `GET /health`

The host pins the manifest, enforces timeouts and concurrency limits, and treats every response as untrusted. This gives language freedom without loading foreign code. The limitation is that an HTTP service can bypass host network permissions; if real isolation is required, move to a WASM component with host-mediated HTTP and a capability model. Do not pretend an HTTP sidecar is sandboxed. [I]

**Rejected for v1:** JS engine/WebView (Lampa compatibility), native dynamic libraries, and a Lampac process dependency. Each adds a large failure surface for little gain. [I]

### Subtitle pipeline

1. Prefer embedded tracks reported by libmpv, then sidecar files next to the media.
2. Query enabled subtitle providers in parallel with a short timeout (for example 3–5 seconds).
3. Normalize results to `SubtitleCandidate`: language, format, hearing-impaired/forced flags, release name, download count/rating, provider ID.
4. Let the user pick, or auto-pick only on a strong match (same hash/release and language).
5. Fetch bytes with a size cap and content-type/extension check; cache under a content hash.
6. Hand the local path or bytes to libmpv; let libmpv handle timing, styling and track switching.
7. Persist the user’s language preference and “always use this provider” choice.

Do not parse or re-time subtitles in the plugin layer unless a provider requires it. Do not write downloaded files into arbitrary user paths; use an app cache directory with generated names.

### Playback and failure handling

- A stream URL is a short-lived capability, not a permanent asset. Store `expires_at` and re-resolve before playback if needed.
- If playback fails, try one re-resolve, then move to the next candidate. Never loop indefinitely.
- Keep a per-plugin circuit breaker: repeated timeouts/5xx disable the source for the session and show a recoverable error.
- Cache health checks and source lists with explicit TTLs; do not cache signed URLs beyond their expiry.
- If a source requires DRM (Widevine/PlayReady), libmpv cannot play it without a CDM; reject it explicitly instead of handing it to the player. [I]

---

## 6. Text sequence

```text
User          Native UI        Metadata        Source registry        libmpv
 |               |                |                 |                    |
 |-- select ---->|                |                 |                    |
 |               |-- details ---->|                 |                    |
 |               |<-- metadata ---|                 |                    |
 |               |-- search ---------------------->|                    |
 |               |                |                 |-- query plugins -->|
 |               |                |                 |<-- candidates -----|
 |               |                |                 |-- rank/dedupe      |
 |               |<-- candidates ------------------|                    |
 |-- choose ---->|                |                 |                    |
 |               |-- resolve --------------------->|                    |
 |               |<-- URL/headers -----------------|                    |
 |               |-- load URL + headers ------------------------------->|
 |               |-- subtitle search (parallel) -->|                    |
 |               |<-- subtitle tracks -------------|                    |
 |-- pick sub -->|-- fetch + attach ----------------------------------->|
 |               |<-- progress/time ------------------------------------|
```

On error: player reports failure → UI asks the source to re-resolve once → if that fails, mark the candidate bad and offer the next one.

---

## 7. Reuse versus wrappers

| Technology | Can we reuse it natively? | What to do |
|---|---|---|
| **Lampa plugins** | No. Trusted JS injected into a browser SPA; no sandbox or source trait. | Borrow lifecycle/context-menu/player-hook concepts. Do not embed a browser. |
| **Lampac NextGen** | Technically HTTP, but no stable generic API and legally risky providers. | Do not depend on it in v1. Optional, user-configured, experimental HTTP adapter only, disabled by default. Never bundle providers or P2P. |
| **Stremio addons** | Yes for the HTTP subset: manifest + `/stream/...` JSON. | Optional `StreamSource` adapter accepting only HTTP(S) `url`; reject all other source types; user-installed, off by default. |
| **Kodi add-ons** | No. Python plus Kodi’s `xbmc*` APIs and `plugin://` routing required. | Concepts only. Do not build a Python/Kodi compatibility layer for v1. |
| **Jellyfin plugins** | No. Server-side .NET assemblies. | Use the Jellyfin REST API as an optional backend; do not host plugins. |
| **TMDB** | Yes. Simple REST. | Native metadata provider; cache; attribution; commercial license if needed. |
| **OpenSubtitles** | Yes. REST. | Native subtitle provider; token/key storage; quota handling; embedded/local subs first. |
| **TVmaze** | Yes. Simple REST, TV-only. | Optional TV fallback/episode ordering; attribution/share-alike review. |
| **libmpv** | Already the playback engine. | Keep demux/decode/subtitle rendering there; the plugin layer only supplies URLs, headers and subtitle files. |

---

## 8. Bottom line for v1

Ship a **small, native, trait-based plugin system** with **first-party providers only**, and make the contract boring and strict:

1. **Sources:** local files, user-provided HTTPS/HLS playlists, and optionally a Jellyfin server via REST. No bundled online catalogs, no Lampac, no P2P.
2. **Metadata:** TMDB primary; local NFO and optional TVmaze fallback. Cache aggressively.
3. **Subtitles:** embedded/local tracks first, OpenSubtitles second; store credentials in the OS keychain; handle quotas as a first-class UI state.
4. **UI:** declarative contribution points only — home rows, detail actions, context menu, settings, player actions. The native host owns focus, layout and 1080p TV behavior.
5. **Plugin hosting:** in-process Rust for v1; versioned HTTP JSON contract for third-party services later; WASM only if real sandboxing becomes a requirement.
6. **Stremio compatibility:** a good later adapter, but keep it off by default and HTTP(S)-stream-only. It is not a reason to import the ecosystem’s legal and trust problems into the core.
7. **Lampa/Kodi:** study the ergonomics, do not reuse the runtimes. **Lampac:** keep at arm’s length; it is an aggregator, not a platform to build on.

The result is a media center that can add lawful sources without giving a random script control of the TV UI or the playback process.

### Research confidence

- **High** — Lampa’s script-injection model and event/player hooks; Lampac’s route names, port, module model and unauthenticated defaults; Stremio’s manifest/resource/stream schema; Kodi’s plugin-source schema; Jellyfin’s server-side plugin model; TMDB’s current rate-limit wording and required attribution; OpenSubtitles’ anonymous 5-per-24-hours limit.
- **Medium** — Stremio as a future adapter; Lampac’s unsuitability for v1; TVmaze’s rate-limit and licensing details (the official page’s relevant sections did not fully render, so the figures come from published guidance/community sources).
- **Low / conflicting** — OpenSubtitles’ logged-in daily quota (the help center itself gives different numbers) and its integrator terms (JS-rendered, not fully readable here). Verify both before implementation.

---

## Source index

**Lampa**
- [Repository](https://github.com/yumata/lampa-source)
- [Getting started](https://github.com/yumata/lampa-source/blob/main/docs/ru/01-getting-started.md)
- [Lifecycle](https://github.com/yumata/lampa-source/blob/main/docs/ru/02-lifecycle.md)
- [Events](https://github.com/yumata/lampa-source/blob/main/docs/ru/03-events.md)
- [Storage and network](https://github.com/yumata/lampa-source/blob/main/docs/ru/04-storage-network.md)
- [Manifest and menu](https://github.com/yumata/lampa-source/blob/main/docs/ru/09-manifest-menu.md)
- [Player](https://github.com/yumata/lampa-source/blob/main/docs/ru/10-player.md)
- [Pitfalls](https://github.com/yumata/lampa-source/blob/main/docs/ru/11-pitfalls.md)
- [plugins.js](https://github.com/yumata/lampa-source/blob/main/src/core/plugins.js)
- [extension.js](https://github.com/yumata/lampa-source/blob/main/src/interaction/extensions/extension.js)
- [manifest.js](https://github.com/yumata/lampa-source/blob/main/src/core/manifest.js)

**Lampac NextGen**
- [Repository](https://github.com/lampac-nextgen/lampac)
- [Architecture](https://github.com/lampac-nextgen/lampac/blob/main/ARCHITECTURE.md)
- [Online module README](https://github.com/lampac-nextgen/lampac/blob/main/Online/README.md)
- [Online plugin.js](https://github.com/lampac-nextgen/lampac/blob/main/Online/plugin.js)
- [API overview](https://docs.lampac.dev/api/overview)
- [Online API](https://docs.lampac.dev/api/online)
- [Architecture: modules](https://docs.lampac.dev/architecture/modules)
- [Online module docs](https://docs.lampac.dev/modules/online)

**Stremio**
- [Addon protocol](https://stremio.github.io/stremio-addon-sdk/protocol.html)
- [Manifest](https://stremio.github.io/stremio-addon-sdk/api/responses/manifest.html)
- [Stream object](https://stremio.github.io/stremio-addon-sdk/api/responses/stream.html)
- [Resources](https://stremio.github.io/stremio-addon-sdk/api/)

**Kodi**
- [Plugin source schema](https://github.com/xbmc/xbmc/blob/master/addons/xbmc.python/pluginsource.xsd)
- [xbmcplugin API](https://xbmc.github.io/docs.kodi.tv/master/kodi-dev-kit/group__python__xbmcplugin.html)

**Jellyfin**
- [Plugin docs](https://jellyfin.org/docs/general/server/plugins/)
- [IPlugin.cs](https://github.com/jellyfin/jellyfin/blob/master/MediaBrowser.Common/Plugins/IPlugin.cs)
- [Plugin template](https://github.com/jellyfin/jellyfin-plugin-template)

**Metadata and subtitles**
- [TMDB rate limiting](https://developer.themoviedb.org/docs/rate-limiting)
- [TMDB FAQ and attribution](https://developer.themoviedb.org/docs/faq)
- [OpenSubtitles: Getting Started](https://opensubtitles.tawk.help/article/getting-started)
- [OpenSubtitles: About the API](https://opensubtitles.tawk.help/article/about-the-api)
- [OpenSubtitles: Pro packages](https://opensubtitles.tawk.help/article/pro-packages)
- [OpenSubtitles: REST reference](https://opensubtitles.stoplight.io/docs/opensubtitles-api/e3750fd63a100-getting-started)
- [OpenSubtitles: Integrator terms](https://opensubtitles.stoplight.io/docs/opensubtitles-api/f43c0749230b3-terms-of-use-for-integrators)
- [TVmaze API](https://www.tvmaze.com/api)
