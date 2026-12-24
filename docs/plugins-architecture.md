# KADR — архитектура плагинной системы

> Статус: дизайн (v0.1, 2026-12-22). Автор: architect-plugins. Код не изменён.
> Связанные задачи: task-47 (этот документ), task-48 (`docs/sources-engine.md`).
> Жёсткое правило продукта: **только легальные источники и API** — никаких пиратских
> источников, торрентов/P2P, обхода DRM/лицензий, эмуляции клиентов платных сервисов.
> Движок умеет воспроизводить только открытые потоки (HLS/DASH/MP4 без DRM), которые
> отдал легальный правообладатель, публичный каталог или сам пользователь.

## 1. Принципы

1. **Плагин — это данные + явный контракт, а не «код с полными правами».** Базовый уровень
   (v1, уже есть в `sc-plugins`) — декларативные манифесты с JSON-pointer маппингом. Код
   допускается только во втором исполнении (WASM-компонент или sidecar) и только с
   capability-разрешениями.
2. **Ядро — единственный, кто трогает БД, ФС, сеть и секреты.** Плагин ничего не знает о
   SQLite, путях и layout'е KADR. Всё — через host-функции.
3. **Безопасность по умолчанию.** Плагин без разрешений не может ничего; сеть — только по
   явному allowlist хостов; установка из URL/репозитория — с показом разрешений и
   подтверждением пользователя.
4. **Один контракт — несколько рантаймов.** Один и тот же манифест `kadr.plugin.json`
   описывает декларативный, WASM- и sidecar-плагин; меняется только `entry`/`runtime`.
5. **Ломающие изменения — только с новой `apiVersion`** и compat-слоем; старые плагины
   продолжают работать.
6. **Прозрачность.** Пользователь видит, откуда кандидат потока, какой плагин его дал,
   какие запросы он делает и что у него в логах/health.
7. **Юридическая гигиена встроена в контракт.** В манифесте нет capability `drm`,
   `torrent`, `p2p`, `exec`; движок отказывает кандидатам с DRM-признаками
   (`licenseUrl`, Widevine/PlayReady/FairPlay, `magnet:`, `.torrent`).

## 2. Термины

| Термин | Значение |
|---|---|
| **Плагин** | Пакет: `kadr.plugin.json` + (опционально) `.wasm`-компонент или бинарник sidecar + ресурсы (иконка, локализация). |
| **Хост** | Rust-ядро KADR; исполняет плагины через `sc-plugin-host`. |
| **Вид (kind)** | Назначение плагина: `source-provider`, `metadata`, `subtitles`, `filter`, `integration`, `ui-extension`. |
| **Capability** | Что плагин умеет делать (объявительная часть): `catalog`, `search`, `resolve`, `stream`, `meta.enrich`, `subs.fetch`, ... |
| **Permission** | К чему плагин получает доступ: `network:hosts[]`, `storage:kv`, `secrets:read`, `events:subscribe`. |
| **Реестр** | Локальная папка `plugins/` и/или удалённый `index.json` с подписью. |
| **Кандидат** | Нормализованный поток от `source-provider` (см. `sources-engine.md`). |

## 3. Виды плагинов

| kind | capabilities | Что делает | Рантайм |
|---|---|---|---|
| `source-provider` | `catalog`, `search`, `resolve`, `stream` | Ищет тайтл в легальном каталоге/API и возвращает кандидатов потока (HLS/DASH/MP4). Не качает и не декодирует сам. | декларативный (v1) → WASM (v1.5) |
| `metadata` | `meta.search`, `meta.detail`, `meta.images` | Обогащение: TMDB-совместимые провайдеры, локальные базы, переводы описаний. | декларативный/WASM |
| `subtitles` | `subs.search`, `subs.fetch` | Поиск и загрузка VTT/SRT (с лицензией и атрибуцией, opt-in). | декларативный/WASM |
| `filter` (audio/quality) | `filter.candidate`, `filter.track` | Правила предпочтения: аудио-дорожки (`ru`, `original`), кодек (avc1 предпочтительно), HDR/SDR, максимальный битрейт. Детерминированная функция над кандидатами. | декларативный (правила) |
| `integration` | `events:subscribe` (`playback.started`, `playback.finished`, `library.added`, `progress.updated`), `http.request` | Trakt/Letterboxd-скробблинг, Telegram/Discord-уведомления, RSS-ленты «скоро выходит». | WASM/sidecar (нужны токены и хуки) |
| `ui-extension` | `ui.slot` (`title.actions`, `player.overlay`, `settings.section`, `library.toolbar`) | Кнопки/панели в UI. **Только декларативные слоты** с командами плагина; произвольный JS/CSS в бандл KADR не попадает. | декларативный (v2) |

Совместимость с существующим кодом: `sc_plugins::Capability::{Catalog, Search, Stream}` и
`actions[].url_pointer` — это уже подмножество `source-provider`. Плагин v1 остаётся
валидным `source-provider` уровня «declarative».

## 4. Манифест `kadr.plugin.json`

Расширяет `schema_version: 1` из `crates/sc-plugins/src/manifest.rs`; парсинг по-прежнему
strict (`deny_unknown_fields`). Новое — `$schema`, `kinds`, `apiVersion`, `entry`, `permissions`
расширяются, `configSchema` заменяет `config` (JSON Schema draft 2020-12), и всё, что
связано с рантаймом. Для декларативных плагинов `entry` не нужен.

```json
{
  "schema_version": 2,
  "apiVersion": "1.0",
  "id": "org.example.publicdomain.archive",
  "name": "Public Domain Archive",
  "version": "0.3.0",
  "kinds": ["source-provider"],
  "capabilities": ["search", "catalog", "resolve"],
  "description": { "ru": "Каталог общественного достояния", "en": "Public domain catalog" },
  "entry": { "runtime": "wasm", "module": "plugin.wasm", "sha256": "<hex>", "wit": "kadr:plugin@1.0" },
  "permissions": {
    "network": { "hosts": ["archive.org", "*.archive.org"], "local_network": false },
    "storage": { "kv": true, "quotaKb": 1024 },
    "secrets": { "read": [] }
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "base_url": { "type": "string", "format": "uri", "x-kadr-secret": false },
      "api_key":  { "type": "string", "x-kadr-secret": true }
    },
    "required": ["base_url"]
  },
  "icon": "icon.png",
  "homepage": "https://example.org/kadr-plugin",
  "license": "MIT",
  "limits": { "timeoutMs": 8000, "maxMemoryMb": 64, "maxRequests": 20 }
}
```

Правила валидации (дополняют `validator.rs`):
- `id` — 3–6 сегментов `a-z0-9._-`, уникален в системе; пакет = `id@version`.
- `version` — строгий semver; `apiVersion` — `MAJOR.MINOR` запрашиваемой версии контракта.
- `kinds[]` не пуст; `capabilities[]` должны быть подмножеством возможностей своих kinds.
- `entry.runtime` ∈ `{declarative, wasm, sidecar}`; для `wasm` — `sha256` 64 hex обязательна.
- `permissions.network.hosts[]`: точные хосты или `*.domain` (только для WASM/sidecar,
  не для декларативных v1); схемы/порты/учётка запрещены; `local_network` — отдельный флаг.
- `configSchema`: whitelist ключевых слов (type, properties, required, enum, default,
  description, format, minimum, maximum, pattern, x-kadr-secret); `x-kadr-secret: true` —
  только маскирование в UI/логах (`••••`), хранилище секретов — отложенное решение v1.5 (§16).
- Запрещённые capability/keywords (`script`, `exec`, `drm`, `torrent`, `p2p`, `eval`,
  `filesystem`) — жёсткая ошибка парсинга, как и сейчас.
- `limits` не может превышать потолки хоста (см. §6).

## 5. SDK-контракт

### 5.1 Рантаймы

| Рантайм | Когда | Плюсы | Минусы |
|---|---|---|---|
| `declarative` | простые каталоги, JSON API → JSON-pointer | ноль исполнения, максимально быстро, аудируемо | нет логики/подписи/шифрования |
| `wasm` | сложный разбор, пагинация, подпись запросов | sandbox, портативно, hot path; компонентная модель (WIT) + WASI p2 | библиотеки ограничены; сеть только через host-функции |
| `sidecar` | нужны существующие бинарники/конвертеры (ffprobe, yt-dlp-подобные легальные клиенты — по желанию пользователя) | любые зависимости | процесс с правами ОС → запускать с ограничениями ОС, явное согласие, редко |

Рекомендация: WASM через `wasmtime` (crate `wasmtime` + `wasmtime-wasi` с компонентной
моделью); Extism — как альтернативный загрузчик для простых модулей (у него готовый
host-function протокол). Сеть: не давать гостю WASI-sockets напрямую; все HTTP-запросы
идут через импортируемую host-функцию `http.fetch`, проверяющую allowlist и лимиты.

### 5.2 WIT-подобный контракт `kadr:plugin@1.0`

```wit
world plugin {
  // host → guest, capability-gated
  import http-fetch: func(req: http-request) -> result<http-response, error>;
  import kv-get: func(key: string) -> option<list<u8>>;      // только при storage:kv
  import kv-set: func(key: string, val: list<u8>, ttl-sec: u32) -> result<_, error>;
  import secret-get: func(name: string) -> result<string, error>; // только при secrets:read
  import log: func(level: u8, msg: string);
  import now-ms: func() -> u64;
  // guest → host, экспорт
  export init: func(config-json: string) -> result<_, error>;
  export health-check: func() -> result<health, error>;
  export catalog: func(req: catalog-request) -> result<list<item>, error>;
  export search: func(req: search-request) -> result<list<item>, error>;
  export resolve: func(req: resolve-request) -> result<list<candidate>, error>;
}
```

- `http-fetch` принимает `{method, url, headers, body?, timeoutMs}`; хост режет методы до
  GET/POST, редиректы проверяются на allowlist по каждому хопу, ответ ограничен размером
  (2 МБ), `timeoutMs ≤ 8000`. Заголовки `Host`, `Cookie` (чужие), `Authorization` наружу
  не пробрасываются; разрешены только явно указанные плагином.
- `resolve` — **единственное** место, где провайдер видит намерение пользователя
  «смотреть»; вызывается только по действию пользователя (нажатие «Смотреть»), не в фоне.
- Размер ABI: host-functions стабильны внутри MAJOR `apiVersion`. `health-check` обязан
  отвечать за ≤ 2 с (делаем ≤ 1 сетевого запроса) и возвращать `ok | degraded{reason} | down`.

### 5.3 Rust-трейт ядра

```rust
// crates/sc-source-engine/src/provider.rs (новый модуль)
#[async_trait]
pub trait SourceProvider: Send + Sync {
    fn descriptor(&self) -> &ProviderDescriptor;            // id, name, kinds, caps
    async fn search(&self, q: &SearchQuery, cx: &CallCtx) -> Result<Vec<CatalogItem>, ProviderError>;
    async fn resolve(&self, item: &CatalogItem, cx: &CallCtx) -> Result<Vec<StreamCandidate>, ProviderError>;
    async fn health(&self, cx: &CallCtx) -> Health;
}

pub enum ProviderError {
    Unauthorized, RateLimited { retry_after: Option<Duration> },
    NotFound, Timeout, BadGateway(String), Upstream(String),
}
```

Адаптеры (все реализуют `SourceProvider`):
- `DeclarativeProvider` — оборачивает `sc_plugins::Manifest` v1/v2 (rows/actions) и
  возвращает `StreamCandidate` из `url_pointer` + `height_pointer` + `audio_languages_pointer`.
- `WasmProvider` — инстанцирует компонент в `wasmtime::Store` с лимитами; каждый вызов —
  отдельный свежий instance или пул (см. лимиты).
- `SidecarProvider` — JSON-RPC 2.0 newline-delimited по stdio; методы `init`, `health`,
  `search`, `resolve`; stdout sidecar'а не попадает в UI-логи напрямую.

Псевдо-код вызова:

```rust
let res: Result<_, _> = tokio::time::timeout(cx.deadline, provider.resolve(&item, &cx)).await;
// Engine::hub: tokio::select! по всем провайдерам + CancellationToken (отмена при уходе пользователя)
```

### 5.4 JSON-RPC для sidecar

```json
{"jsonrpc":"2.0","id":7,"method":"resolve","params":{"itemId":"tt0111161","kind":"movie"}}
{"jsonrpc":"2.0","id":7,"result":{"candidates":[{"url":"https://cdn.example.org/m.m3u8","protocol":"hls","height":1080,"audio":["en"],"headers":{},"expiresInSec":3600}]}}
```

Ошибки: `-32001 unauthorized`, `-32002 rate_limited`, `-32003 not_found`, `-32004 timeout`,
`-32010 policy_violation` (DRM/P2P — движок выключит плагин и покажет причину).

## 6. Изоляция и безопасность

- **Модель угроз:** плагин — недоверенный код из интернета. Не может читать/писать ФС и
  SQLite (БД доступна только хосту), не имеет ambient-окружения. WASM-гость получает
  только импортированные host-функции; никаких WASI-sockets кроме `http-fetch`.
- **Permissions → проверки:**
  - `network: {hosts:[…]}` — каждый исходящий запрос (включая редиректы) проходит
    `validate_url` + hostmatch; SSRF-защита: private/loopback/link-local адреса
    запрещены (кроме `local_network: true`, которое пользователь включает сам для своих
    легальных серверов — Jellyfin, локальный прокси).
  - `storage:kv` — namespaced key-value (ключ `plugin:{id}:{key}`), квота из манифеста
    (по умолчанию 1 МБ, TTL обязателен для эфемерных данных), не используется для секретов.
  - `secrets:read: [names]` — доступ только к перечисленным ключам configSchema, значения
    приходят в `secret-get` на время вызова; никогда не логируются и не попадают в ответы API.
- **Лимиты:** CPU — fuel/epoch interruption в wasmtime (≈ 50–200 млн инструкций на вызов,
  `timeoutMs` из манифеста, потолок хоста 8000 мс); память — `maxMemoryMb` (потолок 128 МБ);
  размер входа/выхода RPC — 4 МБ; число http-вызовов на один RPC — `maxRequests` (потолок 30);
  rate limit провайдера — token bucket (по умолчанию 5 rps, burst 10) + глобальный лимит на
  search-запрос. Для sidecar'ов — kill по таймауту, ограничение числа процессов, опция
  запуска в отдельной учётной записи/контейнере ОС (v2).
- **Целостность:** пакет = zip-архив; обязательный `sha256` каждого файла и архива; опция
  Ed25519-подписи автора/реестра. Установка из папки `plugins/` — dev-ручной путь
  (маркируется «непроверенный»), из URL/репозитория — проверка подписи `index.json`.
- **Карантин:** проверка манифеста + `health-check` в песочнице до регистрации; при падении
  health или `policy_violation` плагин переходит в `quarantined` (не участвует в поиске),
  показывается причина и кнопка «Повторить».
- **Allowlist источников:** глобальный встроенный список явно легальных доменов/API и
  пользовательский allowlist. Плагины, чьи хосты не проходят политику (DRM-лицензии,
  торрент-трекеры, `magnet:`), отклоняются на этапе установки/валидации манифеста.
- **UI-расширения** не исполняют JS: только зарегистрированные слоты и команды плагина.

## 7. Жизненный цикл

```text
[install] → [validate] → [verify hash/signature] → [quarantine: health-check] →
[registered: disabled] → (enable + подтверждение разрешений) → [active]
   ↑                                                              │
   └── [update: download → verify → удержать старую → switch → rollback при health fail]
```

1. **Установка:** из папки `plugins/<id>/` (dev) или URL/`index.json` (реестр). Пользователь
   видит карточку: name, version, kinds, permissions, license, homepage и diff разрешений
   относительно установленной версии.
2. **Сохранение:** `app_data/plugins/{id}/versions/{version}/` + `state.json` (enabled,
   config ref, health, activeVersion). В v1 (декларативные плагины) секретов нет; для
   WASM/sidecar в v1.5 — `data/secrets/<plugin-id>.json` (DPAPI либо plain с предупреждением, §16).
3. **Configure:** UI генерирует форму из `configSchema` (JSON Schema), валидирует на
   хосте, сохраняет; `init(config)` вызывается при (re)enable и при изменении конфига.
4. **Enable/disable:** disable снимает плагин с опроса, сохраняет состояние; enable —
   проверка health, регистрация провайдера в Source Hub.
5. **Health-check:** периодически (при enable, раз в N часов/после серии ошибок) и по
   кнопке в UI. Результат — `ok | degraded | down` + latency, виден в карточке.
6. **Logs:** кольцевой буфер на плагин (200 записей), уровень info; доступ из UI
   `/api/plugins/{id}/logs`; host-логи отфильтрованы от секретов.
7. **Update:** semver-совместимый; атомарная замена с сохранением предыдущей версии;
   авто-rollback при провале health после обновления. `apiVersion` несовместимый с хостом —
   установка блокируется с понятным сообщением.
8. **Remove:** удаление версий и данных kv; секреты удаляются; активные воспроизведения
   завершаются с уведомлением.

## 8. Discovery и реестр

- **Локальная папка** `plugins/` (относительно данных KADR): сканируется при старте и по
  `POST /api/plugins/rescan`. Каждая подпапка = пакет `kadr.plugin.json`.
- **Удалённый `index.json`** (реестр сообщества, статический файл на GitHub Pages/релизах):

```json
{
  "registryVersion": 1,
  "generatedAt": "2026-12-22T10:00:00Z",
  "plugins": [{
    "id": "org.example.publicdomain.archive", "name": "Public Domain Archive",
    "version": "0.3.0", "apiVersion": "1.0", "kinds": ["source-provider"],
    "downloadUrl": "https://registry.example.org/packages/org.example.publicdomain.archive-0.3.0.zip",
    "sha256": "<hex>", "icon": "https://registry.example.org/icons/archive.png",
    "downloads": 1234, "rating": 4.6, "legal": { "declared": true }
  }],
  "signature": { "keyId": "kadr-registry-2026", "algo": "ed25519", "value": "<base64>" }
}
```

- Подпись проверяется ключом, вшитым в билд (или заданным пользователем для приватного
  реестра). Неподписанный/чужой реестр — только после явного согласия пользователя.
- **Рейтинг/скачивания** — только как вспомогательная сортировка; доверие определяет
  подпись + allowlist + health. Заранее заложить жалобы/отзывы не нужно для MVP.
- Каталог реестра можно хранить в отдельном репозитории GitHub, чтобы сообщество
  предлагало плагины PR'ами (аналог Kodi addon repository / Stremio addon catalog).

## 9. Версионирование API

- `apiVersion` контракта = `MAJOR.MINOR`: MAJOR-совместимость обязательна; MINOR — только
  новые опциональные функции (хост объявляет `supports`).
- Плагин заявляет `apiVersion`; хост принимает `MAJOR == 1` (и позже при нескольких
  MAJOR — через встроенные compat-адаптеры, которые транслируют старые WIT-экспорты в
  текущий вызов; держим не более двух MAJOR одновременно).
- Версия схемы манифеста (`schema_version`) — отдельная ось: v1 (сейчас) и v2 (этот
  документ); парсер v2 сначала пробует v2, для v1-манифестов использует существующий
  `sc_plugins::parse_manifest` без изменений поведения.
- Public Rust API `sc-plugins` (структуры `Manifest`, `Capability`, `parse_manifest`)
  сохраняется; новые поля — в новых структурах/модулях, а не ломающей правкой старых.

## 10. Как это ложится на существующий код

**Уже есть (`crates/sc-plugins`):** `Manifest` (strict serde), `Capability::{Catalog, Search,
Stream}`, `RequestSpec`, `RowSpec`, `ActionSpec`, `validate_manifest` (semver, id, homepage
https, hosts allowlist, timeout 1–60 с). CLI: `kadr plugin validate --path …`. Это
фундамент декларативного рантайма — **переиспользуем как есть**, добавляя v2-парсер.

**Новые модули (предлагаемая раскладка):**

| Модуль | Ответственность | Зависимости |
|---|---|---|
| `crates/sc-plugin-host` | реестр/каталог пакетов, загрузка, подпись/хэш, `PluginManager` (install/enable/disable/update/rollback), рантаймы (declarative, wasm, sidecar), лимиты, kv, секреты, health, логи | `sc-plugins`, `wasmtime`, `reqwest`, `tokio`, `ed25519-dalek`/`ring`, `jsonschema` |
| `crates/sc-source-engine` | Source Hub, `SourceProvider` trait, адаптеры провайдеров, Candidate-модель, Prober, Scorer, Playback decision, прокси, кэш, prefetch | `sc-core` (policy/validate_url), `reqwest`, `tokio` |
| `crates/sc-cli` (расширение) | HTTP API: `GET/POST /api/plugins`, `POST /api/plugins/{id}/enable|disable|configure|health|update|rollback`, `DELETE /api/plugins/{id}`, `GET /api/plugins/{id}/logs`, `GET /api/registry`, `GET /api/sources/search?q=`, `POST /api/sources/resolve`, `GET /api/proxy`, `GET /api/sources/metrics` | `sc-plugin-host`, `sc-source-engine` |
| `ui/src` (расширение) | раздел «Плагины» (установленные/реестр/установка из URL/папки, карточка, конфиг из JSON Schema, логи, health), «Источники» (список кандидатов, качество, выбор, диагностика) | React |

**Связь с плеером:** `/api/sources/resolve` возвращает `candidate` + `playUrl` (URL
через локальный прокси) и `hls config hints`; `App.tsx` передаёт это в новый компонент
плеера (см. `sources-engine.md` §6). Старый `/api/play/{source_id}` для локальных файлов
не трогаем.

## 11. Схема потоков

```text
                    ┌──────────────────────────── UI (React) ────────────────────────────┐
                    │  «Плагины»: install / configure / enable / logs    «Источники»: выбор │
                    └───────────────▲───────────────────────────────────▲─────────────────┘
                                    │ /api/plugins/*                    │ /api/sources/*, /api/proxy
              ┌─────────────────────┴──────────────────┐     ┌──────────┴──────────────────────────┐
              │            sc-plugin-host              │     │          sc-source-engine            │
              │ PluginManager · Registry · Policy      │────▶│ Source Hub: parallel fan-out,        │
              │ ┌────────────┐ ┌──────┐ ┌───────────┐ │     │ timeouts, cancel, normalize          │
              │ │declarative │ │ wasm │ │ sidecar   │ │     │ Resolver → Candidate[] → Prober/Scorer│
              │ │ (sc-plugins)│ │wasmtime│ │ JSON-RPC │ │     │ → PlaybackDecision → Proxy/Cache     │
              │ └────────────┘ └──────┘ └───────────┘ │     └───────┬─────────────────────▲─────────┘
              └───────┬──────────────┬────────────────┘             │ HTTP (allowlisted)  │ metrics/events
                      │ kv/secrets   │ health/logs                  ▼                     │
              ┌───────▼──────────────▼──────────┐          ┌──────────────────┐    ┌─────┴──────┐
              │ SQLite (sc-store) + data/*.json  │          │ Легальные CDN/API │    │ <video>/hls.js│
              └─────────────────────────────────┘          │ (HLS/DASH/MP4)   │    └────────────┘
```

## 12. Дорожная карта

**MVP (v1.0, 1–2 недели):** декларативные `source-provider` v1 уже работают → подключить
их в `sc-source-engine` через `DeclarativeProvider`; реестр из локальной `plugins/`;
API `/api/plugins` (list/enable/disable/logs) и `/api/sources/search|resolve`; UI «Плагины»
(список, enable/disable, просмотр манифеста, валидация) + вкладка «Источники» в карточке
тайтла; allowlist/политика и проверка «нет DRM/P2P». Без WASM.

**v1 (1.5, 2–4 недели):** `kadr.plugin.json` v2 (kinds, configSchema, permissions, limits);
WASM-рантайм (wasmtime, `http-fetch`, kv, лимиты, fuel/timeout); `metadata` и `subtitles`
kind; установка из URL реестра с подписью; health/rollback; хранилище секретов v1.5 (§16).

**v2 (1–2 месяца):** sidecar-рантайм с ограничениями ОС; `integration` (Trakt/Telegram/
Discord/RSS) на событиях; decl.-слоты UI-расширений; реестр сообщества с рейтингами;
подписанные пакеты авторов; диагностика/телеметрия качества по плагинам.

## 13. Риски и меры

| Риск | Мера |
|---|---|
| Плагин-«обёртка» пиратского источника | политика allowlist + запрет DRM/P2P-признаков + подпись реестра + жалобы; в документации чётко: только легальные потоки |
| Скомпрометированный плагин/обновление | WASM-sandbox, allowlist хостов, обязательный sha256, подпись реестра, подтверждение новых разрешений, rollback |
| Sidecar = RCE | sidecar только opt-in, с предупреждением; в MVP не поддерживается |
| Утечка секретов | v1: секретов нет; v1.5: `data/secrets/<id>.json` (DPAPI или plain с предупреждением в UI), `x-kadr-secret` — маскирование, вырезание из логов/ошибок |
| Ломающие изменения контракта | `apiVersion` MAJOR + compat-слой; strict-тесты на фикстурах v1/v2 |
| WASM-библиотеки сложно собирать | официальный шаблон `cargo component`/Extism-PDKS, пример-плагин в репо |
| Размер бандла/скорость сборки | `wasmtime` за feature-флагом `plugins-wasm` (default on), ленивое инстанцирование, пул |
| Невалидные/враждебные JSON-ответы провайдеров | лимиты размера, serde `deny_unknown_fields` для внутренних структур, таймауты |

## 14. Что заимствуем у open-source (источники идей)

| Проект | Что берём | Чего не берём |
|---|---|---|
| [Stremio addon SDK](https://github.com/Stremio/stremio-addon-sdk) · [формат манифеста](https://stremio.github.io/stremio-addon-sdk/api/responses/manifest.html) | Манифест с `id/version/resources/types/idPrefixes`; kind → capability-фильтрация; идея «addon_catalog» как реестра | JS-рантайм с полными правами процесса; торрент-аддоны и стримы-агрегаторы |
| [Kodi addons / repository](https://github.com/xbmc/xbmc) | Упаковка zip, реестр-как-репозиторий с версиями и зависимостями, metadata-теги | Исполнение Python-аддонов с полным доступом; идея проксирования как «обхода» |
| [Jellyfin plugins](https://github.com/jellyfin/jellyfin) · [шаблон](https://github.com/jellyfin/jellyfin-plugin-template) | Простая точка входа (`BasePlugin`, Id/Name/Version), DI-сервисы, конфиг-страница плагина, отдельный реестр | .NET in-process без песочницы (Jellyfin сам предупреждает о доверии к плагинам) — у нас WASM |
| [Cloudstream](https://github.com/recloudstream/cloudstream) | Разделение провайдеров и экстракторов; «extractor» как отдельная ответственность (у нас — Resolver) | Произвольные сайты-источники (пиратские) и обход защит |
| [VS Code extension host](https://code.visualstudio.com/api/advanced-topics/extension-host) | Активация по событиям, `contributes`-декларация для UI (у нас `ui.slot`), отдельный процесс как изоляция | Node-расширения с правами пользователя |
| [Extism](https://github.com/extism/extism) · [wasmtime](https://github.com/bytecodealliance/wasmtime) | WASM-рантайм с явными host-функциями; Rust-хост; лимиты/таймауты; компонентная модель wasmtime | — |
| [semver](https://semver.org/) · [JSON Schema 2020-12](https://json-schema.org/draft/2020-12) | Версионирование API и конфигов | — |

## 15. Открытые вопросы (лиду)

1. Разрешать ли `*.domain` в `permissions.network.hosts` для WASM (нужно для CDN-поддоменов)
   — сейчас предлагаю да, с проверкой после DNS-резолва. *(открыт)*
2. ~~Где хранить секреты на Windows?~~ — решено, см. §16 п. 3.
3. Нужен ли в MVP `metadata`/`subtitles` kind или только `source-provider`? Предлагаю MVP —
   только `source-provider` + заглушки kinds в схеме. *(открыт)*

## 16. Решения лида (2026-12-22)

1. **Прокси `/api/proxy` — не в F0, а в F2** (task-53). F0 (task-50/51) играет только
   CORS-совместимые легальные демо-потоки напрямую; локальный прокси, Range/HLS rewrite и
   кэш манифестов — отдельный этап F2.
2. **Метрики — не SQLite-таблица.** Локальный JSON/JSONL-файл в dataDir:
   `data/playback-metrics.json` (агрегаты: старты, TTFF, rebuffer, bitrate; ротация/лимит
   размера — например, последние 100 сессий или N КБ). Телеметрии наружу нет. SQLite — только
   если позже понадобятся SQL-запросы; схема БД в MVP не меняется.
3. **Секреты — отложенное решение v1.5.** В v1 (декларативные плагины) секретов не нужно
   вовсе. Для WASM/sidecar (v1.5): `data/secrets/<plugin-id>.json`, шифрование через Windows
   DPAPI (`CryptProtectData`) либо явный plain-файл с предупреждением в UI. `x-kadr-secret`
   отвечает только за маскирование в UI/логах. В task-50/52 хранилище секретов не входит.

**Research-sources** (агент) готовит [docs/research/sources-2026.md](research/sources-2026.md) —
список легальных источников, пригодных для плагинов KADR (Internet Archive, официальные
YouTube-каналы, availability-сервисы, ограничения доступа и прав). Этот документ — вход для
выбора и приоритизации плагинов после F0-демо.

**F0-демо для task-50/51:** декларативный `source-provider` для Internet Archive —
[examples/internet-archive/kadr.plugin.json](plugins/examples/internet-archive/kadr.plugin.json)
и [README](plugins/examples/internet-archive/README.md). Манифест проверен существующим
`sc plugin validate` (schema v1, rows=2, actions=1).
