# KADR — официальные YouTube-каналы правообладателей: проверка allowlist (task-57)

> Автор: plugins-media-dev (media-интеграции). Дата проверки: **22.12.2026**, 17:00–17:20 CET (машина в DE/EU).
> Пакет: [`plugins/org.kadr.youtube-official/`](../../plugins/org.kadr.youtube-official/) · манифест `kadr.plugin.json`, фикстуры, тест `validate.py`, демо `embed.html`.
> Обозначения: **[M]** — замер/запрос в этой сессии; **[R]** — прочитано в первоисточнике; **[I]** — вывод, не факт; **[U]** — не проверено.
> Границы: только официальный iframe-плеер и официальный API. Никаких извлечений потоков (yt-dlp, googlevideo, m3u8), скрейпинга HTML, обхода гео/возраста. Контент остаётся на стороне YouTube.

## 1. Главное

1. **Оба канала-кандидата реальны, официальны и активны** — подтверждено ссылками с официальных сайтов киностудии и архива, а не поисковой выдачей:
   - **Киноконцерн «Мосфильм»** — `channelId `**`UCEK3tT7DcfWGWJpNEDBdWog`**, handle `@MosfilmRuOfficial`, [youtube.com/channel/UCEK3tT7DcfWGWJpNEDBdWog](https://www.youtube.com/channel/UCEK3tT7DcfWGWJpNEDBdWog). Лента обновляется (последний ролик в срезе — 18.12.2026, полные фильмы «Жестокость» (1959), «Тегеран-43» (1980) 4K, «Красная палатка» (1969) 4K и др.). **[M]**
   - **Госфильмофонд России** — `channelId `**`UCI0vmWwhBJL43NDhGyLiT4Q`**, handle `@gosfilmofond_rf`, [youtube.com/channel/UCI0vmWwhBJL43NDhGyLiT4Q](https://www.youtube.com/channel/UCI0vmWwhBJL43NDhGyLiT4Q). Лента обновлялась в 2024 г. (последняя публикация в срезе — 05.09.2024); контент — реконструкции, киноведческие выпуски «Сокровища Госфильмофонда», архивные находки, полные метры («Чёрное лицо», 1921; «Киноархив и зритель»). **[M]**
2. **YouTube Data API v3 с этой машины без пользовательского ключа недоступен:** `GET https://www.googleapis.com/youtube/v3/channels?part=snippet&id=…` → `403`, JSON `status: "PERMISSION_DENIED"`, `reason: "forbidden"`, сообщение «Permission denied on the service.» **[M]**. Ключа в окружении нет. Поэтому живого JSON-каталога нет; офлайн-фикстура собрана из **официальных публичных Atom-лент YouTube** (`https://www.youtube.com/feeds/videos.xml?channel_id=<channelId>`, HTTP 200) и **официального IFrame Player API** (`getDuration()`), а не из HTML watch-страниц. Метод получения продакшен-каталога через Data API v3 зафиксирован в §4 и README; скрейпинг не используется.
3. **Третий кандидат — «Диафильмы Госфильмофонда России»** `UCScACCeknTggPjw8DfMZ4dQ` — найден в новости gosfilmofond.ru от 31.03.2020 [R], но на 22.12.2026 ссылка на сайте **закомментирована в HTML** и посетителям не видна, а лента не обновлялась с 12.02.2020 **[M]**. В allowlist MVP **не включён**; его официальная лента сохранена как доказательство проверки.
4. **Решение по KADR:** интеграция имеет смысл как отдельный `embed`-плагин (`source_kind: official_embed`, kind `embed`, capabilities `catalog`, `search`, `embed.official`) — **не** `source-provider`: ни один YouTube-поток не попадает в `StreamCandidate`, движок и hls.js не участвуют. Ценность — 24 полных фильма/выпуска в офлайн-срезе (10 у Мосфильма, 14 у Госфильмофонда) с легальным просмотром на стороне YouTube. Ограничение: без ключа Data API v3 у пользователя каталог пуст (кнопка «Открыть на YouTube» на карточках фикстуры остаётся доступной).

## 2. Проверка официальности (цепочка доказательств)

| Канал | Официальный сайт → ссылка | Что вернула страница канала [M] | Вердикт |
|---|---|---|---|
| Киноконцерн «Мосфильм» | [mosfilm.ru](https://www.mosfilm.ru/) → футер, «Соцсети» → `https://www.youtube.com/user/mosfilm` (HTTP 200; на дату проверки ссылка с сайта ведёт на legacy-URL) | `GET /user/mosfilm` → `200`, цепочка редиректов (2 хопа) на страницу с `og:url = https://www.youtube.com/channel/UCEK3tT7DcfWGWJpNEDBdWog`, `externalId = UCEK3tT7DcfWGWJpNEDBdWog`, `canonicalBaseUrl = /@MosfilmRuOfficial`, `og:title = Киноконцерн "Мосфильм"` | **официальный, активен** |
| Госфильмофонд России | [gosfilmofond.ru](https://gosfilmofond.ru/) → футер, иконка «Госфильмофонд в Youtube» → `https://www.youtube.com/channel/UCI0vmWwhBJL43NDhGyLiT4Q`; плюс [новость 31.03.2020](https://gosfilmofond.ru/multfilmy-onlajn-na-youtube-kanale-gosfilmofonda-rossii/) «Мультфильмы онлайн на YouTube-канале Госфильмофонда России» → тот же `/channel/UCI0vmWwhBJL43NDhGyLiT4Q` | `GET /@gosfilmofond_rf` → `200`, `og:url = /channel/UCI0vmWwhBJL43NDhGyLiT4Q`, `externalId = UCI0vmWwhBJL43NDhGyLiT4Q`, `og:title = Госфильмофонд России` | **официальный, активен** |
| Диафильмы Госфильмофонда России | та же новость 31.03.2020 содержит ссылку `/channel/UCScACCeknTggPjw8DfMZ4dQ` рядом с плейлистом; **в футере gosfilmofond.ru ссылка закомментирована** (`<!-- <a href="…/UCScACCeknTggPjw8DfMZ4dQ">… -->`) | `GET /channel/UCScACCeknTggPjw8DfMZ4dQ` → `200`, `og:title = Диафильмы Госфильмофонда России`, лента: 15 роликов, последний — 2020-02-12 | **отложен** (см. §3) |

Сверка идентификаторов с официальными лентами: `https://www.youtube.com/feeds/videos.xml?channel_id=<id>` [M] для `UCEK3tT7DcfWGWJpNEDBdWog` → `feed.title = Киноконцерн "Мосфильм"`, `link@alternate = /channel/UCEK3tT7DcfWGWJpNEDBdWog`, `published 2006-11-05`; для `UCI0vmWwhBJL43NDhGyLiT4Q` → `feed.title = Госфильмофонд России`, `published 2013-10-14`; для `UCScACCeknTggPjw8DfMZ4dQ` → `feed.title = Диафильмы Госфильмофонда России`, `published 2019-11-08`. `channel_id=UCXxxxinvalid` → `404` (контрольный отрицательный случай). Каждый `<entry>` проверен на совпадение `<yt:channelId>` с allowlist — чужих видео в лентах нет **[M]** (см. `build_catalog.py`).

**Что не проверялось [U]:** права на конкретные фильмы сверх того, что канал(ы) ведутся самими организациями-правообладателями (Мосфильм публикует свою коллекцию; Госфильмофонд — государственный киноархив, материалы партнёров/киностудий выкладываются на его официальном канале); наличие субтитров/языков; доступность всего каталога за пределами среза в 15 последних записей ленты; возрастные рейтинги роликов; доступность из РФ (замер из DE/EU); юридическая консультация о распространении API-клиента — **нужна перед публичным релизом** (Developer Policies требуют аудита/при необходимости — соответствие API Services User Data Policy; персональные данные пользователей KADR плагин не запрашивает, OAuth не используется).

## 3. Allowlist (канонический список — `allowlist.json`)

| Поле | Значение |
|---|---|
| `channelId` | `UCEK3tT7DcfWGWJpNEDBdWog` |
| Название | Киноконцерн «Мосфильм» (`@MosfilmRuOfficial`) |
| URL | https://www.youtube.com/channel/UCEK3tT7DcfWGWJpNEDBdWog |
| Uploads playlist (выводится из id: `UC…` → `UU…`) | `UUEK3tT7DcfWGWJpNEDBdWog` [I: правило Google; сам id API не возвращал, т.к. ключа нет] |
| Правообладатель | ФГУП «Киноконцерн „Мосфильм“» |
| Официальный сайт | https://www.mosfilm.ru/ |
| Дата проверки | 22.12.2026 |
| Статус | active |

| Поле | Значение |
|---|---|
| `channelId` | `UCI0vmWwhBJL43NDhGyLiT4Q` |
| Название | Госфильмофонд России (`@gosfilmofond_rf`) |
| URL | https://www.youtube.com/channel/UCI0vmWwhBJL43NDhGyLiT4Q |
| Uploads playlist | `UUI0vmWwhBJL43NDhGyLiT4Q` [I] |
| Правообладатель | ФГБУК «Госфильмофонд России» (государственный киноархив) |
| Официальный сайт | https://gosfilmofond.ru/ |
| Дата проверки | 22.12.2026 |
| Статус | active |

**Отложенные/отклонённые:**

- `UCScACCeknTggPjw8DfMZ4dQ` («Диафильмы Госфильмофонда России») — новость 2020 г. ссылается на канал, но в актуальном HTML сайта ссылка закомментирована; последний ролик — 2020-02-12; контент — диафильмы. В `allowlist.json` лежит в `deferred`, в `channels` манифеста не входит.
- Старый vanity-URL `youtube.com/c/ГосфильмофондРоссии` из `sources-2026.md` — не используется, канонический идентификатор только `channelId`.

## 4. Продакшен-каталог: только YouTube Data API v3 (метод)

Ключ: **пользовательский** (свой проект в Google Cloud с включённым *YouTube Data API v3*). Хранится хостом KADR в хранилище секретов под ключом `youtube_api_key`; в манифест, логи, URL (кроме query-параметра самого запроса к Google), кэш и сообщения об ошибках не попадает. Схема манифеста v3 запрещает секретоподобные поля конфигурации для `official_embed`, поэтому в `configSchema` ключа нет — его выдаёт хост (см. `README.md`, «Что нужно от хоста»).

Квота (документация [Quota Calculator](https://developers.google.com/youtube/v3/determine_quota_cost) [R, 22.12.2026]): по умолчанию **10 000 quota units в сутки** на проект; `channels.list` — 1, `playlistItems.list` — 1 (за страницу), `videos.list` — 1; `search.list` — 100 единиц и отдельный лимит 100 вызовов/сутки — **не использовать** (дорого и не нужно: канал уже известен). Все запросы, включая ошибочные, тратят ≥ 1 единицу.

| Шаг | Запрос (GET, `https://www.googleapis.com/youtube/v3/…`) | Что берём | Стоимость |
|---|---|---|---|
| 1. Канал | `channels?part=snippet,contentDetails&id=<channelId>&key=<host key>` | `snippet.title`, `contentDetails.relatedPlaylists.uploads`, `snippet.customUrl` | 1 unit на канал |
| 2. Видео канала | `playlistItems?part=snippet,contentDetails&playlistId=<uploads>&maxResults=50&pageToken=<next>` | `snippet.resourceId.videoId`, `snippet.title`, `snippet.publishedAt`, `snippet.thumbnails.*`, `snippet.channelId`, `snippet.channelTitle` | 1 unit на страницу |
| 3. Детали видео | `videos?part=contentDetails,snippet,status&id=<id1,id2,…>&key=<host key>` (до 50 id за вызов) | `contentDetails.duration` (ISO 8601 `PT#H#M#S`), `snippet.liveBroadcastContent` (= `none` для обычных видео; живые трансляции и премьеры не включать) | 1 unit на вызов |

Ссылки на документацию: [channels.list](https://developers.google.com/youtube/v3/docs/channels/list), [playlistItems.list](https://developers.google.com/youtube/v3/docs/playlistItems/list), [videos.list](https://developers.google.com/youtube/v3/docs/videos/list), [Retrieve uploaded videos (реализация)](https://developers.google.com/youtube/v3/guides/implementation/videos) [R].

**Обязательные проверки хоста после ответа (доказательство, а не пожелание):**

1. `permissions.network.hosts` запроса = `www.googleapis.com` (никаких других хостов для API-вызовов).
2. Параметр `id`/`playlistId` берётся **только** из `allowlist.json`; `channelId` каждого элемента `snippet.channelId` и `snippet.videoOwnerChannelId` (если есть) обязан входить в allowlist ∩ настройка пользователя `channels`. Канал вне списка → элемент отбрасывается, счётчик `rejected_foreign_channel` в логе плагина.
3. `resourceId.kind == "youtube#video"`; `snippet.liveBroadcastContent in {none, upcoming?}` → только `none`; shorts и горизонтальные обложки определяются по длительности/пропорциям (см. `validate.py`: `#shorts` и `getDuration()==0` исключены).
4. Видео с `status.privacyStatus != "public"` или `status.embeddable == false` не показываются (в продакшене по `videos.list?part=status`; фикстура таких полей не содержит — это данные публичных лент).
5. `duration` — ISO 8601 из `contentDetails.duration` (в фикстуре — из официального IFrame `getDuration()`; расхождений не проверяли — API без ключа недоступен [U]).

**Квота на наш сценарий:** 2 канала × 1 + до 2 страниц `playlistItems` на канал (лента может быть длиннее 50) + 1–2 вызова `videos` на 24–100 id ≈ **7–10 units на полное холодное обновление**, практически 0 при попадании в TTL-кэш. При 10 000 units/сутки это ~1 000 холодных обновлений в день — узкое место не квота, а доступность YouTube и поведение API. `search.list` не вызывается вовсе.

**Ошибки ключа/квоты (единый конверт, `error.code`):**

| Ситуация | Ответ Google | `error.code` плагина | Текст для пользователя (ru) |
|---|---|---|---|
| Ключа нет в секрет-сторе | запрос не выполняется | `YOUTUBE_KEY_MISSING` | «Каталог на YouTube недоступен: не задан ключ YouTube Data API v3. Укажите свой ключ в настройках плагина или откройте канал на youtube.com.» |
| Ключ неверный/ограничен | `400` / `403`, `errors[].reason = keyInvalid` / `ipRefererBlocked` / `API_KEY_INVALID` | `YOUTUBE_KEY_INVALID` | «YouTube отклонил ключ Data API v3. Проверьте ключ и ограничения проекта в Google Cloud.» |
| API не включён в проекте | `403`, `reason = accessNotConfigured` | `YOUTUBE_API_NOT_ENABLED` | «В вашем проекте Google Cloud не включён YouTube Data API v3.» |
| Дневная квота квоты проекта исчерпана | `403`, `reason = quotaExceeded` | `YOUTUBE_QUOTA_EXCEEDED` | «Дневная квота YouTube Data API исчерпана. Каталог обновится после сброса квоты (полночь по тихоокеанскому времени) или завтра.» |
| Слишком много запросов в секунду | `403`, `reason = rateLimitExceeded` / `userRateLimitExceeded` | `YOUTUBE_RATE_LIMITED` | «YouTube временно ограничил частоту запросов. Повторите позже.» |
| Сеть/таймаут/DNS | — | `YOUTUBE_UNREACHABLE` | «Нет связи с YouTube Data API. Проверьте подключение. Каталог не может быть загружен без API.» |
| 5xx | `500/503` | `YOUTUBE_UPSTREAM_ERROR` | «Сервис YouTube временно недоступен.» |

Во всех случаях — **пустое состояние с объяснением**, никаких fallback-запросов к `www.youtube.com` HTML/RSS, никакого кэширования ошибок и никакого затирания прошлого успешного кэша, кроме `YOUTUBE_KEY_INVALID` (кэш очищается, чтобы не показывать устаревшее как свежее).

**Кэш:** KV-кэш хоста (permissions.storage `kv: true, quotaKb: 1024`), хранит **только метаданные** ответа Data API: `id, title, channelId, channelTitle, thumbnail, publishedAt, duration, updatedAt, cachedAt`. TTL ≤ `cache_ttl_hours` (по умолчанию 6 ч, максимум 24 ч). Видео, аудио, сегменты, манифесты и субтитры не загружаются и не кэшируются никогда — их получает только сам встроенный плеер в браузере пользователя. **Инвалидация:** по TTL; по «Обновить каталог» (ручное действие пользователя, не чаще 1 раза в 15 мин — rate-limit); при удалении/скрытии видео YouTube API перестаёт его отдавать — запись пропадает после истечения TTL. Ключ API в KV-кэше не хранится. Токены `nextPageToken` не кэшируются дольше 1 часа. «Неактуальные данные»: при показе карточек старше TTL показывать дату обновления; ссылка «Открыть на YouTube» всегда ведёт на актуальную страницу.

**Альтернатива без ключа (для справки):** официальная публичная Atom-лента `https://www.youtube.com/feeds/videos.xml?channel_id=<id>` не требует ключа и использована для снимка. В рантайме плагин её **не использует**: манифест не разрешает `www.youtube.com` как источник каталога, а без ключа интерфейс показывает пустое состояние с объяснением. (`www.youtube.com` в allowlist нужен только для внешних ссылок-переходов, `https://www.youtube.com/watch?v=<id>`; `www.youtube-nocookie.com` — для iframe.)

## 5. Воспроизведение — только официальный IFrame-плеер

- Карточка помечена **«YouTube · официальный канал»** (бренд YouTube текстом, не логотипом: не изменяем товарные знаки и не делаем логотип самым заметным элементом — [Branding Guidelines](https://developers.google.com/youtube/terms/branding-guidelines) [R]).
- Кнопка **«Смотреть здесь»** создаёт `<iframe>` **только по клику пользователя** (до клика — ссылка «Открыть на YouTube»; внешний запрос к YouTube не выполняется, пока пользователь не решил смотреть — это соответствует и политике KADR по трейлерам). `src = https://www.youtube-nocookie.com/embed/<videoId>?rel=0&enablejsapi=0&origin=<origin>` (privacy-enhanced режим; при `privacy_enhanced=false` — `https://www.youtube.com/embed/<videoId>?rel=0&enablejsapi=0&origin=<origin>`). **`enablejsapi=0` и никакого `postMessage`** — KADR не управляет плеером и не читает его состояние.
- В iframe не вставляются свои элементы: реклама, логотип YouTube, «Watch on YouTube», подсказки, возрастные/региональные предупреждения — всё это показывает сам плеер ([Required Minimum Functionality](https://developers.google.com/youtube/terms/required-minimum-functionality) [R]: для embedded player нужен HTTP Referer для идентификации; viewport ≥ 200×200 px, рекомендуется ≥ 480×270; запрещено перекрывать/модифицировать плеер, ставить его вложенными iframe, оборачивать или проксировать; никакого автоплея без действия пользователя).
- **Регион/возраст/приватность/встраивание:** если видео недоступно в регионе пользователя, помечено как возрастное или автор запретил встраивание — соответствующее сообщение и кнопку «Открыть на YouTube» показывает **сам официальный плеер**; KADR не обходит ограничение, не меняет `widget_referrer`, не подставляет прокси/VPN, не пытается получить поток иначе. Плагин лишь превращает `onError` кодов IFrame API (если хост захочет их отслеживать без управления плеером — не в MVP) или просто оставляет iframe/ссылку. Никаких «обходных» кнопок.
- Внешний переход — обычная ссылка на `https://www.youtube.com/watch?v=<videoId>` (`target=_blank rel=noopener noreferrer`): открывается на youtube.com с рекламой, рекомендациями и возрастной проверкой самого YouTube.
- **Брендирование и ToS:** показ данных YouTube сопровождается текстом «Данные предоставлены YouTube · API Services» и ссылками на [Условия использования YouTube API Services](https://developers.google.com/youtube/terms/api-services-terms-of-service), [Политики для разработчиков](https://developers.google.com/youtube/terms/developer-policies) и [Политику конфиденциальности Google](https://policies.google.com/privacy). Никакие логотипы YouTube не изменяются; своих «логотипов YouTube» не рисуем. В продакшене перед публичным релизом отметку «Developed with YouTube» использовать только по правилам Branding Guidelines (лицензированный бренд-ресурс); в демо-фикстуре достаточно текстовой атрибуции и ссылок.
- В продакшене, если используется ключ API: необходимо указать, что «Приложение использует YouTube API Services». Данные API нельзя использовать для обучения ML, деанонимизации и т.п.; при отзыве доступа/прекращении — удалить API Data (см. ToS §; финальный аудит — юрист).
- **Наш плеер (hls.js/`<video>`) для этого плагина не используется**; `poster` показывается только как `<img>`-превью с `i.ytimg.com` (хост из allowlist), с `referrerpolicy="strict-origin-when-cross-origin"` по умолчанию (Referer не подавляем).

## 6. Снимок каталога: как получен и что внутри

Артефакты в `plugins/org.kadr.youtube-official/fixtures/`:

- `upstream/atom-mosfilm.xml`, `upstream/atom-gosfilmofond.xml`, `upstream/atom-diafilm.xml` — **дословные** ответы официальных лент (HTTP 200, 22.12.2026 ~16:58–17:00 UTC); по 15 последних записей на канал.
- `upstream/durations.measured.json` — длительности, полученные **официальным IFrame Player API** `player.getDuration()` (скрипт `tools/measure_durations.py`, Playwright + локальный Edge, страница-обёртка `iframe_api`, домен-заглушка `probe.kadr.invalid` только как `origin`); измерено 18:11–18:12 локального времени (16:11–16:12 UTC). Это не watch-HTML: длительности не извлекались из страниц. Шесть shorts вернули `getDuration()==0` — в каталог не включены.
- `catalog.sample.json` — производная фикстура (`fixtures/build_catalog.py`): **2 канала, 24 видео** (10 Мосфильм + 14 Госфильмофонд), 6 исключённых shorts; поля: `id, title, channelId, channelTitle, thumbnail, feedThumbnail, publishedAt, updatedAt, duration` (ISO 8601), `durationSeconds`, `thumbnailWidth/Height`, `url`, `embedUrl`.
- `embed.html` — статическое демо: список 24 карточек-фикстур, метка «YouTube · официальный канал», клик «Смотреть здесь» → iframe `youtube-nocookie.com/embed/<id>?rel=0`. Открывается как `file://` или через `python -m http.server`; сеть нужна только после клика (+ превью-картинки `i.ytimg.com`).

Пример записи фикстуры:

```json
{
  "id": "zhohsNDCi1o",
  "title": "Жестокость (1959) — Владимир Скуйбин | драма | Мосфильм",
  "channelId": "UCEK3tT7DcfWGWJpNEDBdWog",
  "channelTitle": "Киноконцерн \"Мосфильм\"",
  "thumbnail": "https://i.ytimg.com/vi/zhohsNDCi1o/hqdefault.jpg",
  "publishedAt": "2026-12-18T16:00:05Z",
  "duration": "PT1H26M51S",
  "durationSeconds": 5211,
  "url": "https://www.youtube.com/watch?v=zhohsNDCi1o",
  "embedUrl": "https://www.youtube-nocookie.com/embed/zhohsNDCi1o?rel=0&enablejsapi=0&origin={origin}"
}
```

Полный список 24 записей — в `catalog.sample.json`. Срез отражает **15 последних публикаций на дату проверки**, а не весь канал (у Мосфильма более тысячи единиц коллекции, по его собственному описанию канала **[R: og:description]** — полный каталог возможен только через Data API v3 с пагинацией по uploads-плейлисту).

Данные в фикстуре — **TDM-подобный набор метаданных** (id, заголовок, канал, превью, дата, длительность); чужие поля из лент (`media:description` и т.п.) не переносились. Текст заголовков принадлежит правообладателям, фикстура — офлайн-снимок для тестов KADR, а не перепубликация.

## 7. Безопасность

- **`validate.py`** (stdlib Python, запускается без сети): проверяет, что `channelId` вне allowlist отклоняется в 4 местах (настройка пользователя → валидатор списка каналов; элемент ленты чужого канала → фильтр; `videoId` неверного формата → билдер embed/URL; `embedUrl` с чужим хостом → билдер), в `kadr.plugin.json`/`allowlist.json`/`catalog.sample.json` нет запрещённых токенов (googlevideo, m3u8, mpd, yt-dlp, magnets, DRM-вендоры, скрейпинг-ключи), хосты манифеста ⊆ допустимого allowlist класса `official_embed`, capabilities только `catalog/search/embed.official`, нет `entry` с wasm/sidecar, нет ключей API в манифесте; фикстура соответственна allowlist (24 видео ≥ 10, обязательные поля, длительности ISO 8601, id уникальны, превью на `i.ytimg.com`); и — при наличии пакета `jsonschema` — гоняет официальную схему `schemas/plugins/plugin-manifest.v3.schema.json` + `policy_check.py`. Проверена и внешняя политика реестра: `python plugins/_registry/tools/policy_check.py --manifest plugins/org.kadr.youtube-official/kadr.plugin.json` → **RESULT: OK** [M].
- **Почему id `org.kadr.youtube.official`, а не `org.kadr.official-embed.youtube` из примера реестра:** пример в `plugins/_registry/fixtures/positive-youtube-embed.kadr.plugin.json` — фикстура-заглушка ревьюера (заведомо `version 0.1.0`, `channels` пуст), а не пакет. Наш пакет — самостоятельный v3-манифест `1.0.0` с заполненным allowlist; при включении в реестр владелец может закрепить его под своим id.

## 8. Что осталось для кода (вне зоны plugins-media-dev: `crates/`, `ui/src` не трогались)

1. **Хост (`sc-plugin-host` / `sc-plugins`):** в момент проверки `sc-cli plugin validate` и `sc-plugins` понимают только `schema_version: 1`, `sc-plugin-host::manifest_v2` — только `schema_version: 2` (`kinds` без `embed`, capabilities с точками). Нужен парсер v3 (или расширение v2: kind `embed`, `embed.official`, `source_kind: official_embed` + описанный выше allowlist хостов) — без этого KADR покажет пакет как `invalid`/`unsupported schema_version`. Это работа владельца ядра/реестра.
2. **Секрет-стор хоста:** выдача пользовательского ключа `youtube_api_key` в рантайме `official_embed` по решению архитектора (policy сейчас `allow_secrets: false` для `official_embed`; ключ не должен храниться в манифесте и логах).
3. **Data API v3 клиент (2–3 GET на канал) + TTL-кэш метаданных в KV** с обработкой ошибок из §4 (конверт `error.code`) и пустым состоянием без ключа.
4. **UI:** карточка с бейджем «YouTube · официальный канал» и атрибуцией API; кнопка «Смотреть здесь» → iframe только по клику (16:9, ≥ 480×270, `youtube-nocookie.com`, `enablejsapi=0`, без своего автоплея/оверлеев); ссылка «Открыть на YouTube»; настройка `privacy_enhanced`; пустые состояния и тексты ошибок. Без интеграции в hls.js/StreamCandidate/`/api/proxy`.
5. **Правовой аудит перед публичным релизом:** соответствие API Services Terms/Developer Policies (особенно §Developer Policies о брендировании, запрете скачивания/скрейпинга/обхода, хранении API Data и удалении при отзыве), лицензия на использование отметки «Developed with YouTube».
6. Периодичность ре-ревью по ADR 0003: `official_embed` — каждые 3 месяца; проверять, что каналы всё ещё указаны на официальных сайтах и ленты живы. `allowed regions` в манифесте — RU, DE (право на просмотр через официальный плеер от региона не зависит; регион лишь в списке проверенных).
