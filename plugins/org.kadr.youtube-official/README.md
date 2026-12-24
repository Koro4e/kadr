# KADR · Официальные YouTube-каналы правообладателей (`org.kadr.youtube.official`)

> task-57 · пакет v1.0.0 от 22.12.2026 · зона: `plugins/org.kadr.youtube-official/**`, `docs/research/youtube-official-channels.md`.
> Исследование и доказательства: [docs/research/youtube-official-channels.md](../../docs/research/youtube-official-channels.md).

**Что это.** Отдельный `embed`-плагин для KADR: каталог и поиск по **двум официальным YouTube-каналам правообладателей** и просмотр **только через официальный IFrame-плеер YouTube** или внешнюю ссылку `youtube.com`. Это не `source-provider`: плагин никогда не возвращает `StreamCandidate`, не отдаёт поток нашему плееру `<video>`/hls.js, не использует `/api/proxy`. Он показывает «полку» легального кино на YouTube и открывает его там, где оно опубликовано.

| | |
|---|---|
| id | `org.kadr.youtube.official` (в примере реестра `plugins/_registry/fixtures/positive-youtube-embed.kadr.plugin.json` есть заглушка `org.kadr.official-embed.youtube` — это не наш пакет, см. док §7) |
| kind / capabilities | `embed` · `catalog`, `search`, `embed.official` |
| source_kind | `official_embed` (манифест `schema_version: 3`, `apiVersion: 1.0`, по `schemas/plugins/plugin-manifest.v3.schema.json`) |
| рантайм | декларативный, без `entry`, wasm и sidecar |
| allowlist каналов | **Киноконцерн «Мосфильм»** — `UCEK3tT7DcfWGWJpNEDBdWog` (`@MosfilmRuOfficial`); **Госфильмофонд России** — `UCI0vmWwhBJL43NDhGyLiT4Q` (`@gosfilmofond_rf`) |
| сеть (allowlist) | `www.googleapis.com`, `www.youtube.com`, `www.youtube-nocookie.com`, `youtube.com`, `i.ytimg.com`; `local_network: false` |
| секреты | в манифесте нет; ключ Data API v3 вводит пользователь, хранит и подставляет хост KADR |
| лицензия | собственные ресурсы плагина (KADR); данные и воспроизведение YouTube — по [YouTube API Services Terms of Service](https://developers.google.com/youtube/terms/api-services-terms-of-service) |

## Состав пакета

| Файл | Назначение |
|---|---|
| `kadr.plugin.json` | манифест v3 (`source_kind: official_embed`): kinds, capabilities, хосты, `configSchema`, лимиты, провенанс |
| `allowlist.json` | канонический allowlist `channelId` с URL, доказательством с официального сайта и датой проверки; `deferred`/`rejectedCandidates` |
| `fixtures/catalog.sample.json` | офлайн-снимок каталога в форме нормализованного ответа хоста: **24 видео** (10 Мосфильм + 14 Госфильмофонд), 6 shorts исключены |
| `fixtures/upstream/atom-*.xml` | дословные официальные Atom-ленты YouTube (15 последних записей на канал), сняты 22.12.2026 |
| `fixtures/upstream/durations.measured.json` | длительности из **официального IFrame Player API** `getDuration()` (22.12.2026) |
| `fixtures/build_catalog.py` | детерминированная сборка `catalog.sample.json` из `upstream/*` (`python fixtures/build_catalog.py`) |
| `tools/measure_durations.py` | dev-утилита замера длительностей официальным плеером (Playwright + Edge; в рантайм-пакет не входит) |
| `embed.html` | статическое демо: карточки фикстуры, «YouTube · официальный канал», iframe `youtube-nocookie.com` только по клику |
| `validate.py` | офлайн-тест (stdlib Python): allowlist, токены, модель доступа, фикстура, схема v3, policy_check |

Быстрый запуск:

```powershell
python plugins\org.kadr.youtube-official\validate.py            # текстовый отчёт, exit 0/1
python plugins\org.kadr.youtube-official\validate.py --json     # машиночитаемо
python plugins\_registry\tools\policy_check.py --manifest plugins\org.kadr.youtube-official\kadr.plugin.json
# демо: открыть embed.html в браузере (или python -m http.server в папке пакета → http://127.0.0.1:8000/embed.html)
```

## 1. Как работает

```text
Пользователь ──▶ UI KADR (карточки «YouTube · официальный канал»)
                   │  каталог/поиск (метаданные, JSON)
                   ▼
            Хост KADR ── ключ из своего секрет-стора ──▶ GET https://www.googleapis.com/youtube/v3/…
                   │                                         channels.list → playlistItems.list → videos.list
                   │  фильтр: channelId ∈ allowlist ∩ выбор пользователя; videoId формата [A-Za-z0-9_-]{11}
                   │  KV-кэш ТОЛЬКО метаданных (TTL ≤ 24 ч, по умолчанию 6 ч)
                   ▼
            Кнопка «Смотреть здесь» (клик!) ──▶ <iframe src="https://www.youtube-nocookie.com/embed/<id>?rel=0&enablejsapi=0&origin=…">
                   │
            «Открыть на YouTube» ──▶ https://www.youtube.com/watch?v=<id>
```

**Чего плагин НЕ делает никогда:** не скачивает, не кэширует и не извлекает видео/аудио; не получает и не хранит адреса потоков, HLS/DASH-манифесты и сегменты; не запускает `yt-dlp` и подобные утилиты; не читает и не парсит HTML-страницы YouTube (watch-страницы, `ytInitialPlayerResponse`, InnerTube и т.п.); не вызывает «внутренние» API; не проксирует плеер и его запросы; не вставляет в iframe свои оверлеи; не блокирует рекламу; не обходит гео-, возрастные и иные ограничения; не использует VPN/прокси; не вытаскивает ключ в логи/кэш/ошибки. В рантайм-файлах (`kadr.plugin.json`, `allowlist.json`, `fixtures/catalog.sample.json`, `embed.html`) нет запрещённых токенов — это проверяет `validate.py`.

### 1.1. Allowlist каналов

Канонический список — [`allowlist.json`](allowlist.json). Правила:

- В манифесте `configSchema.properties.channels.default` — ровно активные `channelId` allowlist: `UCEK3tT7DcfWGWJpNEDBdWog`, `UCI0vmWwhBJL43NDhGyLiT4Q`.
- Настройка пользователя `channels` может **только сузить** список (отключить канал). Любой `channelId` вне allowlist, включённый/добавленный пользователем, строкой или подменённый в настройке → ошибка `AllowlistError` / отказ хоста (`channel … не входит в allowlist официальных каналов`). Отложенный `UCScACCeknTggPjw8DfMZ4dQ` («Диафильмы Госфильмофонда России») тоже отклоняется.
- Ответ API/ленты фильтруется: элемент, у которого `channelId` (или `videoOwnerChannelId`) не в активном allowlist, **отбрасывается** (`foreign_channel`) и не показывается, даже если пришёл в одном ответе с валидными. `videoId` не формата `[A-Za-z0-9_-]{11}` отбрасывается (`bad_video_id`).
- Перед вставкой `<iframe>` хост перепроверяет `src`: https, хост только `www.youtube-nocookie.com` или `www.youtube.com`, путь ровно `/embed/<11 символов>`, `enablejsapi=0`. Никаких iframe на произвольные домены.

Обоснование официальности (сайт → ссылка → страница канала → `externalId`/`<yt:channelId>` ленты):

- **Мосфильм:** [mosfilm.ru](https://www.mosfilm.ru/) (футер, «Соцсети») → `https://www.youtube.com/user/mosfilm` → страница с `og:url = /channel/UCEK3tT7DcfWGWJpNEDBdWog`, `canonicalBaseUrl = /@MosfilmRuOfficial`, `og:title = Киноконцерн "Мосфильм"`. Лента: `feed.title = Киноконцерн "Мосфильм"`, свежие полные фильмы (18.12.2026 — «Жестокость» (1959)).
- **Госфильмофонд:** [gosfilmofond.ru](https://gosfilmofond.ru/) (футер, «Госфильмофонд в Youtube») → `/channel/UCI0vmWwhBJL43NDhGyLiT4Q`; новость сайта [«Мультфильмы онлайн на YouTube-канале Госфильмофонда России»](https://gosfilmofond.ru/multfilmy-onlajn-na-youtube-kanale-gosfilmofonda-rossii/) (31.03.2020) → тот же канал. Лента: `feed.title = Госфильмофонд России`, последний ролик — 05.09.2024.
- **Диафильмы Госфильмофонда России** `UCScACCeknTggPjw8DfMZ4dQ` — в новости 2020 г. есть, но ссылка на сайте закомментирована, последний ролик 12.02.2020 → `deferred`.

Дата проверки обоих активных каналов — **22.12.2026** (машина в DE/EU). Ре-ревью по ADR 0003 — каждые 3 месяца или по жалобе; при снятии канала с официального сайта/закрытии — убрать из allowlist новой версией пакета, а для уже установленных — механизм takedown реестра/отзыв версии.

### 1.2. Каталог — только YouTube Data API v3

Ключ пользователя: проект в Google Cloud с включённым YouTube Data API v3 и API-ключом (ограничить по IP или типу API; ключ вводится в настройках KADR и хранится хостом в секрет-сторе, не в манифесте и не в `configSchema` — см. §1.6). Плагин сам ничего не подписывает и OAuth не использует: только публичные чтения `list`.

Запросы (все — GET с `https://www.googleapis.com/youtube/v3/…` и `key=<ключ>`):

1. `https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&id=<channelId>&key=<key>` → `snippet.title`, `contentDetails.relatedPlaylists.uploads` (playlist `UU…`).
2. `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=<uploads>&maxResults=50&pageToken=<next>` → `snippet.resourceId.videoId`, `snippet.title`, `snippet.publishedAt`, `snippet.thumbnails.*`, `snippet.channelId`, `snippet.channelTitle`.
3. `https://www.googleapis.com/youtube/v3/videos?part=contentDetails,snippet,status&id=<до 50 id через запятую>&key=<key>` → `contentDetails.duration` (ISO 8601), `snippet.liveBroadcastContent` (живые трансляции не включать), `status.embeddable`/`status.privacyStatus` (непубличные и запрещённые к встраиванию не показывать).

Документация: [channels.list](https://developers.google.com/youtube/v3/docs/channels/list) · [playlistItems.list](https://developers.google.com/youtube/v3/docs/playlistItems/list) · [videos.list](https://developers.google.com/youtube/v3/docs/videos/list) · [Get uploaded videos](https://developers.google.com/youtube/v3/guides/implementation/videos). `search.list` **не используется** (100 units за вызов + отдельный лимит; канал уже известен). `captions.download` и прочие методы, отдающие медиа, не используются.

**Квоты** ([Quota Calculator](https://developers.google.com/youtube/v3/determine_quota_cost), на 22.12.2026): по умолчанию **10 000 units/сутки** на проект; `channels.list`=1, `playlistItems.list`=1 (за страницу), `videos.list`=1 (за вызов до 50 id). Любой запрос, включая ошибочный, стоит ≥ 1 unit. Холодное обновление обоих каналов: 2 + (по 1–2 страницы) + 1–2 вызова `videos` ≈ **7–10 units**; из кэша — 0. Сброс суточной квоты — в полночь по тихоокеанскому времени (PT). Квота пользователя может быть меньше/больше в зависимости от проекта; при исчерпании — `YOUTUBE_QUOTA_EXCEEDED`.

**Кэш** (только метаданные Data API; `permissions.storage: { kv: true, quotaKb: 1024 }`):

| Параметр | Значение |
|---|---|
| Что хранится | нормализованные `id, title, channelId, channelTitle, thumbnail, publishedAt, updatedAt, duration, durationSeconds, cachedAt` |
| Где | KV-хранилище хоста (namespaced `plugin:org.kadr.youtube.official:…`), не в манифесте и не в файлах пакета |
| TTL | `cache_ttl_hours` ∈ 1…24, по умолчанию **6 ч**; по истечении — фоновый/по требованию refresh с rate-limit (не чаще 1 обновления в 15 мин на канал) |
| Инвалидация | TTL; ручное «Обновить каталог»; при `YOUTUBE_KEY_INVALID` кэш очищается; удалённые/скрытые видео исчезают после следующего успешного обновления (YouTube API их больше не отдаёт); `nextPageToken` живёт ≤ 1 ч |
| Чего в кэше НЕ хранится | ключ API, ответы с ошибками, видеоконтент/аудио/потоки/субтитры, данные пользователей |
| Офлайн | UI показывает последний успешный снимок метаданных с временем обновления и честной пометкой «данные по состоянию на …», ссылки ведут на актуальный youtube.com |

**Офлайн-снимок (`fixtures/catalog.sample.json`)** — не ответ Data API (без ключа он недоступен: 403 `PERMISSION_DENIED`), а учебная замена для разработки/демо: заголовки и идентификаторы из официальных Atom-лент, длительности — из официального IFrame `getDuration()`. Нормализованная запись:

```json
{"id":"zhohsNDCi1o","title":"Жестокость (1959) — Владимир Скуйбин | драма | Мосфильм",
 "channelId":"UCEK3tT7DcfWGWJpNEDBdWog","channelTitle":"Киноконцерн \"Мосфильм\"",
 "thumbnail":"https://i.ytimg.com/vi/zhohsNDCi1o/hqdefault.jpg","publishedAt":"2026-12-18T16:00:05Z",
 "duration":"PT1H26M51S","durationSeconds":5211,"thumbnailWidth":480,"thumbnailHeight":360,
 "url":"https://www.youtube.com/watch?v=zhohsNDCi1o",
 "embedUrl":"https://www.youtube-nocookie.com/embed/zhohsNDCi1o?rel=0&enablejsapi=0&origin={origin}"}
```

Превью: в лентах YouTube отдаёт `i3.ytimg.com`; хост из allowlist — `i.ytimg.com`, туда URL нормализован (`https://i.ytimg.com/vi/<id>/hqdefault.jpg`, проверено: 200, `image/jpeg`, 13 920 Б). Показ обложки — обычный `<img>` без `crossorigin`, политика Referrer по умолчанию (`strict-origin-when-cross-origin`), Referer не подавляем.

### 1.3. Ошибки API: понятный пустой экран, без скрейпинга

Хост возвращает единый конверт `{ "ok": false, "items": [], "error": { "code": "...", "message": "...", "retryAfterSecs": null } }` и **не делает** fallback-запросов к `youtube.com` (HTML/RSS), не обходит и не повторяет запрос без ключа. UI показывает текст ниже и (на карточках) ссылки «Открыть на YouTube».

| `error.code` | Когда | Сообщение пользователю |
|---|---|---|
| `YOUTUBE_KEY_MISSING` | ключа нет в секрет-сторе хоста; сетевой запрос не выполняется | «Каталог на YouTube недоступен: не задан ключ YouTube Data API v3. Укажите свой ключ в настройках плагина или откройте канал на youtube.com.» |
| `YOUTUBE_KEY_INVALID` | Google: `400`/`403`, `reason = keyInvalid` / `API_KEY_INVALID` / `ipRefererBlocked` | «YouTube отклонил ключ Data API v3. Проверьте ключ и ограничения проекта в Google Cloud.» |
| `YOUTUBE_API_NOT_ENABLED` | `403`, `reason = accessNotConfigured` | «В вашем проекте Google Cloud не включён YouTube Data API v3.» |
| `YOUTUBE_QUOTA_EXCEEDED` | `403`, `reason = quotaExceeded` | «Дневная квота YouTube Data API исчерпана. Каталог обновится после сброса квоты (полночь по тихоокеанскому времени) или завтра.» |
| `YOUTUBE_RATE_LIMITED` | `403`, `reason = rateLimitExceeded` / `userRateLimitExceeded` | «YouTube временно ограничил частоту запросов. Повторите позже.» |
| `YOUTUBE_UNREACHABLE` | таймаут/DNS/сеть | «Нет связи с YouTube Data API. Проверьте подключение. Каталог не может быть загружен без API.» |
| `YOUTUBE_UPSTREAM_ERROR` | `500`/`503` | «Сервис YouTube временно недоступен.» |

Ошибки не кэшируются. Тексты ошибок не содержат ключ и query-строку. Отдельного маленького лимита у `playlistItems.list` нет — только общая суточная квота, поэтому её исчерпание всегда даёт `YOUTUBE_QUOTA_EXCEEDED`.

### 1.4. Воспроизведение — только официальный IFrame Player

- **До клика** на экране только метаданные/превью и кнопки; iframe не создаётся, автоплей отсутствует. Внешний запрос к YouTube до клика не выполняется.
- **«Смотреть здесь»** (по клику пользователя): KADR создаёт `<iframe>` в контейнере 16:9 (рекомендуемая ширина ≥ 480 px, минимум 200×200 px по [Required Minimum Functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)), `src = https://www.youtube-nocookie.com/embed/<videoId>?rel=0&enablejsapi=0&origin=<origin приложения>` (при `privacy_enhanced=false` — `https://www.youtube.com/embed/<videoId>?…`). Атрибуты: `title` = название ролика, `allow="encrypted-media; picture-in-picture; fullscreen"` (без `autoplay`), `allowfullscreen`, `referrerpolicy="strict-origin-when-cross-origin"`. `sandbox` не ставится (иначе плеер теряет функциональность) — вместо этого строгая проверка `src` (§1.1). Никаких своих кнопок/панелей поверх iframe; `postMessage`, `YT.Player` и IFrame API в рантайме KADR не используются (`enablejsapi=0`).
- **«Открыть на YouTube»** — обычная внешняя ссылка `https://www.youtube.com/watch?v=<videoId>` (`target="_blank" rel="noopener noreferrer"`), если встраивание недоступно или пользователь предпочитает сайт YouTube.
- **Реклама, брендирование, рекомендации, «Watch on YouTube»** — штатные элементы официального плеера; KADR их не скрывает, не изменяет и не блокирует.
- **Недоступно в регионе / возрастной ценз / запрет встраивания / приватное видео / удалено** — обрабатывает **сам официальный плеер** (показывает своё сообщение и ссылку «Смотреть на YouTube»); KADR не подменяет Referer/`widget_referrer`/origin, не применяет прокси/VPN, не меняет регион, не получает поток в обход и не предлагает обходных кнопок. Если хост зафиксирует, что встраивание не удалось, он может лишь предложить внешнюю ссылку. Наш плеер (`<video>`, hls.js, `/api/proxy`, метрики playback) для этого плагина **не используется**; `StreamCandidate` не создаётся. Прямой `<video src="youtube.com/…">` технически не является официальным способом просмотра и запрещён политикой плагина.
- **Настройка `privacy_enhanced`**: `true` (по умолчанию) — `www.youtube-nocookie.com` (privacy-enhanced mode; YouTube может устанавливать cookie после взаимодействия с плеером — это его стандартное поведение); `false` — `www.youtube.com`. Оба домена — официальный IFrame-плеер и оба в allowlist.

### 1.5. Брендирование и условия YouTube

- На карточках и в плеере — видимая текстовая метка **«YouTube · официальный канал»** и строка атрибуции **«Данные предоставлены YouTube · YouTube API Services»**. Превью с `i.ytimg.com`, названия видео не обрезаются/не искажаются; источник данных (YouTube) обозначен и не смешивается с VOD-каталогом KADR. Логотипы YouTube не изменяются, не перекрашиваются, не используются как фирменный знак KADR; если хост добавит «Developed with YouTube» — только лицензированным бренд-ресурсом по правилам.
- Ссылки, обязательные к показу в разделе плагина/демо (открываются в новой вкладке):
  - [Условия использования YouTube API Services (ToS)](https://developers.google.com/youtube/terms/api-services-terms-of-service)
  - [Политики для разработчиков YouTube (Developer Policies)](https://developers.google.com/youtube/terms/developer-policies)
  - [YouTube API Services — Required Minimum Functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)
  - [YouTube API Services — Branding Guidelines](https://developers.google.com/youtube/terms/branding-guidelines)
  - [Политика конфиденциальности Google](https://policies.google.com/privacy)
  - [Quota Calculator](https://developers.google.com/youtube/v3/determine_quota_cost) · [IFrame Player API Reference](https://developers.google.com/youtube/iframe_api_reference)
- Что требуют документы (прочитано 22.12.2026): ToS и Developer Policies — использовать API по назначению, не скачивать/не сохранять аудио-видео и не давать офлайн-воспроизведение без письменного разрешения YouTube, не скрейпить, не обходить географические ограничения, не отделять/не модифицировать аудио-видео, не блокировать и не скрывать атрибуцию/рекламу; Required Minimum Functionality — встраиваемый плеер идентифицируется через HTTP Referer (политика `strict-origin-when-cross-origin` подходит; подавлять Referer нельзя), размер ≥ 200×200, без автоплея без участия пользователя; Branding Guidelines — любое использование логотипов YouTube допустимо только по правилам, логотип должен быть виден полностью и не быть самым заметным элементом. Для продакшена с ключом пользователь должен видеть, что приложение использует YouTube API Services, и уведомление о конфиденциальности Google.
- Перед публичным релизом — короткий правовой аудит соответствия (ToS периодически меняются; сверить актуальные редакции на дату релиза).

### 1.6. Что нужно от хоста (вне зоны плагина)

1. **Парсер манифеста v3 / поддержка `kind: embed`.** Дорабатывается ядром (`crates/sc-plugin-host::manifest_v3`, plugin-host-dev, 22.12.2026). Сверка манифеста с ядром (ответ plugin-host-dev в сессии 22.12.2026): правок не требуется; `kinds: ["embed"]`, `source_kind: "official_embed"`, `capabilities: [catalog, search, embed.official]`, хосты ⊆ allowlist класса `official_embed`, `secrets.read` пуст, prerelease-суффикс версии допустим. Как локальный/нераспространяемый пакет хост присваивает `trust: "community"` (не `verified`), `runtime: "declarative"`, `executionMode: "none"` — только регистрация и настройки; embed-iframe ядро не вставляет и потоки не запускает. `configSchema` хост отдаёт в API как есть (properties/required/enum/default), каналы `channelId` ядро не читает и не фильтрует — allowlist обязан соблюдать код плагина/движка (эталонная модель — `YoutubeOfficialPolicy` в `validate.py`). Поля `enabled`/`disabled` манифесту запрещены: выключенность нового пакета обеспечивает состояние `state.json` хоста. Проверка: `sc.exe plugin validate <manifest> --json` (поддержка v2/v3 в CLI) или `cargo test -p sc-plugin-host -p sc-plugins --offline`.
2. **Выдача ключа.** `official_embed` по `source-kind-policy.json` имеет `allow_secrets: false`, `secrets.read` в манифесте пуст. Нужно решение архитектора о способе выдачи пользовательского ключа `youtube_api_key` из секрет-стора хоста в рантайм embed-плагина (не через манифест; маска `••••` в UI/логах; ключ никогда не покидает хост, кроме запроса к `www.googleapis.com`).
3. **Клиент Data API v3 + KV-кэш** с кодами ошибок из §1.3 и фильтрами §1.1.
4. **UI:** карточка с бейджем «YouTube · официальный канал», атрибуция, кнопки «Смотреть здесь» (iframe только по клику) и «Открыть на YouTube», пустое состояние без ключа, настройки `privacy_enhanced` и `channels` (только снятие галочек).
5. **Метрики/прогресс** для embed-плеера не собираются (KADR не управляет плеером); history KADR может хранить только факт открытия карточки — по решению продукта.
6. **Зависимости для `validate.py`:** сам тест работает на stdlib; проверки JSON Schema v3 и `policy_check.py` выполняются, если в окружении есть `jsonschema` и инструмент реестра (иначе — честный `SKIP`, не FAIL).

## 2. Что проверял validate.py (22.12.2026)

- allowlist: формат, активные/отложенные, доказательства; `default channels` манифеста = активный allowlist;
- манифест: v3, `kinds=["embed"]`, capabilities `catalog/search/embed.official`, `official_embed`, нет wasm/sidecar/entry, хосты ⊆ allowlist, KV-кэш, нет секретных полей;
- запрещённые токены (собираются из фрагментов, поэтому буквально в файлах теста не встречаются): CDN-потоков, HLS/DASH-манифестов, извлекателей, торрентов, DRM-вендоров, скрейпинг-конфигов, внутренних player-эндпоинтов — в `kadr.plugin.json`, `allowlist.json`, `fixtures/catalog.sample.json`, `embed.html`;
- модель доступа: 7 вариантов подмены `channelId` отклонены; смешанный список отклонён; deferred отклонён; элементы с чужим `channelId`/битым `videoId` отброшены; `embed` только на официальных хостах с `enablejsapi=0`; 6 вредоносных `iframe src` отклонены; ISO 8601 длительности;
- фикстура: 24 видео ≥ 10, оба канала (по 10 и 14), shorts исключены, обязательные поля, типы, URL;
- upstream-снимки: все `<yt:channelId>` совпадают с allowlist, диафильмы не в активных;
- README и док: коды ошибок, ToS-ссылки, бейдж, `channelId`; `embed.html`;
- JSON Schema v3 и `plugins/_registry/tools/policy_check.py --manifest` (в этой среде — PASS).
