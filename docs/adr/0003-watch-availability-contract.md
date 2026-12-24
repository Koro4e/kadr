# ADR 0003. Контракт watch-availability: «где официально смотреть» без извлечения потоков

- Статус: **предложено** (контракт + схемы + декларативный плагин + фикстуры; код ядра/UI не изменён)
- Дата: 2026-12-22
- Задача: task-56 · связана с task-55 (ADR 0002 — доверие/провенанс) и task-57
- Нормативная база: `docs/plugins-architecture.md` §3–§4, §6, §8, §16; `docs/research/sources-2026.md` §4–§5, §6 (таблица FAST), §7–§8; `docs/sources-engine.md` §14.
- Артефакты: `schemas/plugins/availability-query.schema.json`, `availability-response.schema.json`; `plugins/org.kadr.watch-availability/{kadr.plugin.json, README.md}`; `plugins/org.kadr.watch-availability/fixtures/{live,requests,snapshots,invalid}`; `plugins/org.kadr.watch-availability/tools/availability_check.py`.

## 1. Контекст и проблема

В KADR уже есть `GET /api/titles/{id}/watch-providers?region=XX` (`crates/sc-cli/src/server.rs`) и
UI-блок «Где смотреть» (`WatchProviders`). Но в `docs/plugins-architecture.md` §3 нет отдельного вида
интеграции для «где официально доступно»: всё, что не поток, не должно возвращать `StreamCandidate`
(`sources-2026.md` §7 правило 1), а привычные FAST/подписочные сервисы (Tubi, Pluto TV, Plex Free,
Samsung TV Plus, Rakuten TV Free, ViX; Кинопоиск, Okko, START) закрыты и не дают публичного API
для стороннего плеера. Нужен один небольшой контракт, который:

1. формализует ответ «доступно в регионе X у провайдера Y по модели Z» + ссылку;
2. **по построению не может** вернуть медиапоток;
3. использует регион из настроек пользователя и не обходит гео;
4. требует видимую атрибуцию JustWatch / TMDB.

## 2. Решение

Ввести kind **`availability`** (plugin-host, не source-engine) с единственной capability
**`availability.query`** и контрактом **`kadr.availability.v1`**. Провайдер доступности — отдельный
трейт/адаптер (например `AvailabilityProvider` в `sc-plugin-host`), **не** `SourceProvider` из
`docs/plugins-architecture.md` §5.3; его результат не нормализуется в `StreamCandidate`, не попадает
в `sc-source-engine` (Prober/Scorer/PlaybackDecision/Proxy) и не передаётся в плеер. Плеер о нём
не знает: UI показывает список ссылок, клик открывает системный браузер.

Источник данных MVP — **TMDB Watch Providers** (`GET https://api.themoviedb.org/3/{movie|tv}/{id}/watch/providers`,
данные партнёрства TMDB с JustWatch; `sources-2026.md` §4). Самодеятельный GraphQL JustWatch,
парсинг JustWatch/Кинопоиск/Okko/START/Tubi/Pluto страниц, эмуляция клиентов и извлечение `m3u8`
запрещены. Партнёрский JustWatch Content Partner API может стать отдельным провайдером только после
договора и по тому же контракту.

## 3. Интерфейс провайдера

### 3.1 Запрос (`availability-query.schema.json`)

```json
{ "contract": "kadr.availability.v1", "query_id": "q-123", "tmdb_id": 1396, "media_type": "series", "region": "RU", "language": "ru-RU" }
```

- `tmdb_id`: integer ≥ 1 или `null` (тайтл ещё не сопоставлен с TMDB). `media_type`: `movie | series`
  (в TMDB TV API — `tv`). `region`: `^[A-Z]{2}$` из настроек пользователя (`settings.watch_region`).
  `language`: `ru-RU | en-US` (для названий/логотипов провайдеров), по умолчанию `ru-RU`.
- **Регион** всегда передаёт хост из настроек. Провайдер (TMDB) не определяет гео по IP; KADR не
  подставляет чужой регион, не ходит через VPN/прокси для «обхода» гео-ограничений. Если
  пользователь выбрал RU, а провайдер для RU отсутствует — показываем пустое состояние (честно),
  а не догадку и не альтернативный регион.
- Хост: если `tmdb_id == null`, `not_matched` без сетевого вызова. Кэш успешных ответов — 24 ч на
  ключ `(media_type, tmdb_id, region, language)` (как в текущем `title_watch_providers`), ошибки не
  кэшируются дольше короткого backoff; уважать `Retry-After`/429, дебаунс запросов.

### 3.2 Ответ (`availability-response.schema.json`)

```json
{
  "contract": "kadr.availability.v1",
  "status": "offers",
  "reason": null,
  "tmdb_id": 1396, "media_type": "series", "region": "RU", "language": "ru-RU",
  "dataset": "tmdb_watch_providers",
  "fetched_at": "2026-12-22T16:06:28Z",
  "attribution": {
    "provider": "JustWatch", "via": "TMDB",
    "label": "Данные о доступности: JustWatch / TMDB",
    "notice": "Watch provider data provided by JustWatch (via TMDB). Not endorsed or certified by TMDB or JustWatch.",
    "terms_url": "https://www.themoviedb.org/documentation/api/terms-of-use"
  },
  "link_policy": "tmdb_watch_page_only",
  "link": "https://www.themoviedb.org/tv/1396-breaking-bad/watch?locale=RU",
  "offers": [
    { "provider_name": "TvIgle", "provider_id": 577, "offer_type": "ads",
      "link": "https://www.themoviedb.org/tv/1396-breaking-bad/watch?locale=RU",
      "logo": "https://image.tmdb.org/t/p/w92/7NQwqT6viQ4sfYNsWYDLad8q7yS.png",
      "attribution": "JustWatch / TMDB" }
  ]
}
```

Статусы (взаимоисключающие):

| status | Когда | `link` / `offers` | `reason` |
|---|---|---|---|
| `offers` | TMDB ответил, для региона есть ≥ 1 предложение | TMDB watch link; ≥ 1 оффер | `null` |
| `no_offers` | TMDB ответил, предложений для региона нет (пустой `results[REGION]`/все группы пусты) | `null`; `[]` | `null` |
| `not_matched` | тайтл не сопоставлен с TMDB (`tmdb_id == null`) | `null`; `[]`; `fetched_at: null` | `null` |
| `provider_unavailable` | нет ключа/невалидный ключ/ошибка сети/429/demo-режим | `null`; `[]`; `fetched_at: null` | `missing_credential` / `invalid_credential` / `provider_error` / `rate_limited` / `demo_mode` |

- `offers[]`: `provider_name` (ровно как в TMDB, plain text ≤ 120), `offer_type` ∈
  `flatrate | free | ads | rent | buy` (порядок групп фиксирован, внутри — по `display_priority`),
  `link`, `attribution: "JustWatch / TMDB"`, опциональные `provider_id`, `logo`
  (`https://image.tmdb.org/t/p/{w92|w154|w185|original}/…`).
- `link` — **всегда** страница TMDB watch:
  `https://www.themoviedb.org/{movie|tv}/{tmdb_id}[-slug]/watch?locale={REGION}`, `https` без
  userinfo/порта, сегмент пути соответствует `media_type`, id = `tmdb_id`, `locale` = `region`.
  Полных deep links на сервисы (Okko/Кинопоиск/START и т. п.) TMDB не отдаёт; «глубокая» ссылка
  официально разрешённого вида — именно TMDB-страница с предложениями этого региона (позиция §4
  `sources-2026.md`). Плагин **не** синтезирует ссылки на сервисы, не открывает их iframe, не
  подставляет партнёрские/реферальные параметры.
- Для отдельных сервисов (Кинопоиск, Okko, START) допустима **отдельная** навигационная ссылка
  «открыть сервис в браузере» на официальный домен, если её вводит пользователь/каталог ссылок
  (не данные TMDB); в контракте `kadr.availability.v1` такой ссылки нет — тем самым исключены
  догадки вроде «Кинопоиск в РФ = доступно», которых нет в TMDB.
- `attribution` обязателен всегда (включая пустые/ошибочные ответы): `provider: JustWatch`,
  `via: TMDB`, `label` ровно «Данные о доступности: JustWatch / TMDB», официальная оговорка
  `notice`, `terms_url`. UI обязан показать строку `label` + регион + дату (`fetched_at`,
  локально; «—» для пустых статусов) видимо рядом с офферами. Это условие TMDB/JustWatch
  (`sources-2026.md` §3.3 и §4); без атрибуции доступ к данным отзывается — поэтому её
  отсутствие/искажение валидатор и хост считают политическим нарушением.

### 3.3 Нормализация TMDB → контракт (делает хост, не плагин)

`groups.{flatrate,free,ads,rent,buy}` из текущего `watch_providers_json` → `offers[]` с
`offer_type` = имя группы; `provider_name` = `name`; `link` = `offer.link ?? response.link`;
`logo` оставлять только если начинается с `https://image.tmdb.org/t/p/`. `available:false` +
`reason: not_matched` → `not_matched`; прочие `available:false` → `provider_unavailable` с тем же
`reason`. `total == 0` (нет ни одного оффера) → `no_offers` даже если API вернул `available:true`
(наблюдалось для «Начала» (27205) в RU: `available:true, total:0, link:null`).

### 3.4 Псевдо-трейт (для `sc-plugin-host`; в код не вносилось)

```rust
#[async_trait]
pub trait AvailabilityProvider: Send + Sync {
    async fn offers(&self, q: &AvailabilityQuery, cx: &CallCtx) -> AvailabilityResponse; // никогда не StreamCandidate
}
```

Декларативный плагин `org.kadr.watch-availability.tmdb` — это данные + контракт; исполняет его
хост (встроенный/плагинный адаптер к TMDB). `resolve`/`stream` для kind=availability не
вызываются: в манифесте их нет (см. §5).

## 4. Запрет получения медиапотока через availability — на трёх уровнях

1. **Тип/схема.** `availability-response.schema.json` — `additionalProperties:false` и не содержит
   полей `media_url/stream/candidates/play_url/embed_url/…`; `offer_type` строгий. Ответ — только
   `WatchAvailabilityOffer[]` + метаданные.
2. **Манифест/политика.** kind только `availability`, capability только `availability.query`,
   `source_kind: availability_only`, хосты только `api.themoviedb.org`/`image.tmdb.org`, рантайм
   только `declarative`, секретов нет. `policy_check.py` отклоняет kind `source-provider`/capability
   `resolve`/`stream` у такого плагина (фикстура `negative-availability-with-stream`).
3. **Валидатор ответа `availability_check.py`.** Отклоняет: любой `link`, не являющийся TMDB watch
   page нужного фильма/сериала/региона (в т. ч. `m3u8`, `mpd`, HTML-страницы кинотеатров, iframe
   YouTube, прямые ссылки Okko и т. п.); stream/embed-подобные ключи; токены `.m3u8`, `.mpd`,
   `googlevideo`, `blob:`, `data:`, `javascript:`, `<iframe`, `<script>`, `widevine`…; HTML-разметку в
   `provider_name`; неверный `offer_type`; несовпадение `locale` с регионом; неправильные статусы;
   отсутствие/искажение атрибуции.

**Граница честности:** валидатор — reference/CI-инструмент. В проде обязанность нести хост:
валидировать каждый ответ схемою и политикой (п.3) до передачи в UI; UI не передаёт `link`
в плеер (`<video>`/hls.js/dash.js) и не встраивает провайдерский HTML — только якорь
`target="_blank" rel="noopener noreferrer"`/системный браузер. `image.tmdb.org` логотипы — только
как `<img>` с allowlist-домена.

## 5. Плагин `plugins/org.kadr.watch-availability/kadr.plugin.json`

- `id: org.kadr.watch-availability.tmdb`, `schema_version: 3` (манифест v3 из ADR 0002), `apiVersion: 1.0`,
  `version: 0.1.0`, `kinds: ["availability"]`, `capabilities: ["availability.query"]`,
  `entry: {runtime: "declarative"}`.
- `permissions.network.hosts: ["api.themoviedb.org", "image.tmdb.org"]`, `local_network: false`;
  секретов/хранилища нет.
- `configSchema`: `region` (`^[A-Z]{2}$`, значение подставляет хост из настроек пользователя),
  `language` (`ru-RU|en-US`). Ключ TMDB здесь не описывается и не хардкодится: его даёт хост
  (существующий `sc-metadata` уже работает с TMDB-ключом из окружения/настроек). В env этой
  сессии ключа нет; живые данные сняты через локальный dev-инстанс KADR (`:8793`, `metadata.available:true,
  provider:tmdb`), который сам ходит в TMDB. В манифесте/примерах ключей нет.
- `availability`-дескриптор: `dataset: tmdb_watch_providers`, `region_source: user_settings`,
  `link_policy: tmdb_watch_page_only`, `attribution: {provider: JustWatch, via: TMDB, label: …}`.
- `source_kind: availability_only`, провенанс-поля заполнены (ADR 0002 §3); `region_allowlist: []`
  допускается только для этого класса.

## 6. Живые данные (снято 2026-12-22T16:06:28Z, read-only GET к локальному dev KADR `:8793`)

Прод `:8788` в момент снятия не был запущен (соединение отклонено); QA-инстансы `:8793` — перенастроенный
dev с включённым metadata-провайдером `tmdb`. Прямого ключа TMDB в env нет, все ответы получены через
`GET /api/titles/{local_id}/watch-providers?region=XX` (endpoint из `crates/sc-cli/src/server.rs`,
кэш 24 ч). Сырые ответы — `fixtures/live/*.json` (побайтно как пришли + `_capture-manifest.json` с
http-статусом и sha256), нормализованные — `fixtures/snapshots/*.json`. Регион в каждом запросе
задан явно (`region=`), сеть запуска — Германия/Берлин; это НЕ проверка «что видно из РФ/ЕС» на
стороне сервисов, а ответ TMDB по запрошенному региону.

| Тайтл | TMDB | Тип | Регион | status | Офферы (offer_type: провайдер) | Ссылка TMDB |
|---|---|---|---|---|---|---|
| Во все тяжкие (Breaking Bad) | 1396 | series | RU | `offers` | ads: TvIgle | `https://www.themoviedb.org/tv/1396-breaking-bad/watch?locale=RU` |
| Во все тяжкие | 1396 | series | DE | `offers` | flatrate: Netflix, Netflix Standard with Ads; buy: Apple TV Store, Amazon Video, MagentaTV, maxdome Store, Videoload (7) | `…/tv/1396-breaking-bad/watch?locale=DE` |
| Во все тяжкие | 1396 | series | FR | `offers` | flatrate: Netflix, Netflix Standard with Ads; buy: Apple TV Store, Orange VOD и др. (8) | `…?locale=FR` |
| Во все тяжкие | 1396 | series | GB | `offers` | flatrate: Netflix, Netflix Standard with Ads; buy: Apple TV Store, Amazon Video, Sky Store | `…?locale=GB` |
| Во все тяжкие | 1396 | series | US | `offers` | flatrate/ads/rent/buy (6) | `…?locale=US` |
| Матрица (The Matrix) | 603 | movie | RU | `offers` | ads: More TV | `https://www.themoviedb.org/movie/603-the-matrix/watch?locale=RU` |
| Матрица | 603 | movie | DE | `offers` | flatrate: HBO Max, HBO Max Amazon Channel; rent: Apple TV Store, Amazon Video… (11) | `…/movie/603-the-matrix/watch?locale=DE` |
| Матрица | 603 | movie | FR | `offers` | flatrate: HBO Max…; rent: … (13) | `…?locale=FR` |
| Начало (Inception) | 27205 | movie | RU | **`no_offers`** | — (TMDB: `available:true, total:0, link:null`) | `null` |
| Начало | 27205 | movie | DE | `offers` | flatrate: Amazon Prime Video, HBO Max…; rent: Apple TV Store… (15) | `…/movie/27205-inception/watch?locale=DE` |
| Побег из Шоушенка (The Shawshank Redemption) | 278 | movie | RU | **`not_matched`** | — (в локальном каталоге KADR нет `external_ids.tmdb`; `available:false, reason:not_matched`) | `null` |
| Побег из Шоушенка | 278 | movie | DE | **`not_matched`** | — то же | `null` |

Выводы по данным:
- В RU для «Во все тяжкие» и «Матрицы» TMDB отдаёт только модель `ads` (TvIgle / More TV), не
  подписку; Кинопоиск, Okko, START в этих ответах отсутствуют — поэтому UI не должен их
  «дорисовывать» (только официальные внешние ссылки на сервис — отдельно, вне этого контракта).
- «Начало» в RU — честное пустое состояние при `available:true`; «Побег из Шоушенка» —
  `not_matched` (нужно сопоставление тайтла с TMDB до запроса; после сопоставления хост повторит
  запрос с `tmdb_id=278`).
- `available:true` без офферов и `available:false` без reason у KADR в другом регионе (XX, синтетика)
  показывают, что хост обязан различать `no_offers`/`not_matched`/`provider_unavailable`.

## 7. Фикстуры и проверки

- `fixtures/requests/*.request.json` — 12 запросов (movie 603 RU/DE, movie 27205 RU/DE, series
  1396 RU/DE/FR/GB/US, movie-unmatched RU, provider_unavailable, series RU for unavailable) → схема query.
- `fixtures/snapshots/*.json` — 10 нормализованных живых + 1 синтетический `provider_unavailable`
  (живого отказа TMDB в сессии не было; причина `missing_credential` — из контракта KADR API).
  Все проходят схему ответа + семантическую политику; 10/10 совпадают с независимой
  нормализацией сырых `fixtures/live/*.json` (защита от ручной правки).
- `fixtures/invalid/bad-01…14.json` — негативные кейсы (m3u8, mpd, HTML-страница кинотеатра,
  YouTube iframe, лишний `media_url`, поле `stream`, `offer_type: stream`, строчный регион,
  нет атрибуции JustWatch/TMDB, прямая ссылка Okko, `no_offers` со ссылкой/офферами, `locale=DE`
  при `region=RU`, HTML в `provider_name`, `embed_url`) — все отклоняются схемой и/или политикой.
- Команды:
  ```powershell
  python plugins/org.kadr.watch-availability/tools/availability_check.py
  python plugins/_registry/tools/policy_check.py --manifest plugins/org.kadr.watch-availability/kadr.plugin.json
  ```

## 8. Что осталось интегрировать

- `sc-cli`/`sc-plugin-host`: `AvailabilityProvider`/адаптер над TMDB watch-providers; запрос
  региона только из настроек пользователя (`region` в `/api/titles/{id}/watch-providers` сейчас
  query-параметр с дефолтом `RU` — нужно брать из настроек, а не из запроса клиента); нормализация
  по §3.3; валидация ответа по контракту до UI; кэш 24 ч (уже есть) − не кэшировать пустые/ошибочные
  ответы как `offers`; `reason` → `provider_unavailable`.
- UI: `WatchProviders` получать `status`, `fetched_at`, `attribution.label`; показывать
  «Данные о доступности: JustWatch / TMDB · регион RU · 22.12.2026»; пустые состояния
  «В вашем регионе данные о доступности не найдены» / «Тайтл не сопоставлен с TMDB» / «Сервис
  недоступен»; ссылки — только `target=_blank rel=noopener`; никаких кнопок «смотреть» с плеером.
- `sc-metadata`: починить/учесть `available:true, total:0` → `no_offers`; для тайтлов без
  `external_ids.tmdb` — сначала матчинг (сейчас `/api/catalog` в dev показывает пустые external_ids
  у большинства, но деталка Breaking Bad имеет tmdb 1396, Matrix 603, Inception 27205).
- Тесты в `crates/`: портировать правила `availability_check.py` (schema + policy) в Rust-тесты.

## 9. Согласованность и последствия

- `plugins-architecture.md` §3: `integration` в таблице не включает availability; ADR вводит
  **отдельный** kind `availability` (расширение перечня из §3, как и `embed` в ADR 0002). Никакой
  существующий kind не меняется. `sources-2026.md` §8.1 предлагал имена `official-embed`/`availability-link`;
  канонические имена зафиксированы в манифесте v3: `embed` и `availability`; `SourceKind` — отдельная ось.
- §5.3/`sources-engine.md` §14: `SourceProvider::resolve → StreamCandidate` не затрагивается,
  `AvailabilityProvider` — новый независимый трейт с другим возвращаемым типом.
- §16: секреты остаются отложенными; в этом контракте их нет вовсе (ключ TMDB — забота хоста).
- `sources-2026.md` §7: FAST-сервисы и Кинопоиск/Okko/START — только availability/внешняя ссылка;
  YouTube-embed — отдельный kind `embed` (ADR 0002 §3), не этот контракт.
- Последствия: UI/ядро не получают от провайдера доступности поток; законное «где смотреть»
  работает без риска для лицензий; API остаётся маленьким и тестируемым офлайн на фикстурах.
- Риск: данные TMDB могут быть неполными/устаревшими (24 ч кэш), в RU провайдеры бедны —
  это честное отражение, без «дорисовывания» и без обхода. Партнёрский JustWatch API/прямые
  deep links на сервисы — отдельный провайдер после договора и ревью, с тем же запретом потоков.

## 10. Альтернативы, отвергнутые

- Смешать availability с `source-provider` (capabilities `search`/`resolve`) — соблазн отдать
  `link` как кандидат; запрещено (§4, тест `negative-availability-with-stream`).
- Возвращать прямые ссылки на Okko/Кинопоиск/START из TMDB-данных — TMDB их не отдаёт; синтез =
  догадка; запрещено.
- Использовать JustWatch GraphQL/HTML-скрейпинг — нет публичной лицензии, нарушение ToS.
- Отдавать пользователю регион по IP — противоречит «регион из настроек, гео не обходится».
