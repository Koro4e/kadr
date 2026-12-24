# Internet Archive — пример декларативного `source-provider` (F0-демо)

Демо-манифест [kadr.plugin.json](kadr.plugin.json) для task-50 (`sc-plugin-host`) и task-51
(`sc-source-engine`): легальный каталог общественного достояния Internet Archive, поток —
прямой MP4 из официального API `archive.org`. Без прокси (это F2), без DRM, без торрентов.

Проверен существующим валидатором: `sc.exe plugin validate docs/plugins/examples/internet-archive/kadr.plugin.json --json`
→ `exit=0`, `schema_version: 1`, `version: 1.0.0`, `rows: 2`, `actions: 1`.
> Замечание: валидатор v1 требует `MAJOR ≥ 1`, поэтому версия демо — `1.0.0` (не `0.x`).

## Что проверено живьём (22.12.2026, curl/Invoke-WebRequest с этой машины)

| Проверка | Результат |
|---|---|
| `advancedsearch.php` (каталог с `licenseurl:*`, `sort[]=downloads desc`) | `numFound=8042`, 24 docs; `Access-Control-Allow-Origin: *` |
| `advancedsearch.php` (поиск `title:(cuckoo bird)`) | `numFound=1` → `the-cuckoo-bird-1939` |
| `advancedsearch.php` (поиск с кириллицей `title:(чаплин)`) | `numFound=0` (метаданные Archive — на английском) |
| `advancedsearch.php` с пустым `title:()` | `{"error":"a group is empty…"}` — не вызывать с пустым `query` |
| `metadata/the-cuckoo-bird-1939` | `dir=/0/items/…`, файл `The Cuckoo Bird (1939).mp4`: `format=MPEG4`, `height=480`, `width=640`, `size=29941038`, `length=305.39`; `ACAO: *` |
| `metadata/ACuckooInTheNest` | 93 файла; `A Cuckoo in the Nest.mp4` — `MPEG4 640×480`, 807 496 548 Б, 4944.27 с; `licenseurl=…/publicdomain/mark/1.0/` |
| `GET /download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4` с `Range: bytes=0-1023` | `302 Found` (+`Access-Control-Allow-Origin: *`, `Accept-Ranges: bytes`) → `dn710200.ca.archive.org/…` → `206 Partial Content`, `Content-Range: bytes 0-1023/29941038`, `Content-Type: video/mp4` |
| Финальный ответ `dn…ca.archive.org` | в нашем замере **без** `Access-Control-Allow-Origin` (см. «CORS и воспроизведение») |
| `GET https://archive.org/services/img/the-cuckoo-bird-1939` | `200`, `image/jpeg` — готовая обложка |
| `{identifier}%2F{file}` в пути `/download/` | `404` — косую черту кодировать нельзя, только сегменты по отдельности |

## Эндпоинты и поля

### 1. Поиск/каталог: `advancedsearch.php`

`GET https://archive.org/advancedsearch.php?q=<query>&fl[]=identifier&fl[]=title&fl[]=year&fl[]=creator&fl[]=licenseurl&rows=24&page=1&output=json[&sort[]=downloads desc]`

- `q` — Lucene-подобный запрос. Наш базовый фильтр (консервативный, только сигналы):
  `collection:feature_films AND mediatype:movies AND format:MPEG4 AND licenseurl:*`.
- `fl[]` — поля ответа; `rows` ≤ 100, `page` с 1; `output=json`.
- Ответ: `{ "response": { "numFound": N, "start": 0, "docs": [ { "identifier", "title", "year", "creator", "licenseurl" } ] } }`.
- **Внимание:** `title`/`year`/`creator` не у всех документов есть (`year` бывает пустым,
  `creator` — массив или строка; у `ACuckooInTheNest1933` в `docs` `year=1933`, а в `metadata`
  `year=null`). `licenseurl:*` — лишь сигнал наличия лицензии, не юридическая гарантия: права
  подтверждает курация/ревьюер KADR (см. [research/sources-2026.md](../../../research/sources-2026.md)).

### 2. Резолв: `metadata/{identifier}`

`GET https://archive.org/metadata/{identifier}` → `{ "dir": "/0/items/<id>", "d1": "<node>", "d2": "<node>", "files": [ … ], "metadata": { identifier, mediatype, … }, "created", "server", … }`.

- Элемент `files[]`: `{ "name": "The Cuckoo Bird (1939).mp4", "source": "original", "format": "MPEG4", "size": "29941038", "length": "305.39", "height": "480", "width": "640", "md5", "crc32", "sha1" }`
  (числа приходят строками; `format` бывает `MPEG4`, `h.264`, `WebM`, `Ogg Video` и др.).
- **Прямых URL в ответе нет** (в JSON-ответе нет `archive.org/download`): URL строится как
  `https://archive.org/download/{identifier}/{percent-encode(name)}`. Если файл лежит в подпапке
  (`name` содержит `/`), каждый сегмент кодируется отдельно.
- Некоторые items имеют несколько `MPEG4` (части, дубли, цветные версии) — нужен детерминированный
  выбор (см. «Что нужно от движка»).

### 3. Поток: `download`

`GET https://archive.org/download/{identifier}/{name}` → `302` на `https://dnNNN.{ca|us}.archive.org/…`
→ `206`/`200` с `video/mp4`, `Accept-Ranges: bytes`. Редирект прозрачен для `<video src>`;
`.mp4` играется прогрессивно, без HLS/DASH/ABR (у Archive нет мультивариантного манифеста для
`feature_films` — только отдельные деривативы). Побитрейтный режим «качество» = выбор файла/
кандидата, а не ABR.

## Как манифест маппится на API

| Элемент манифеста | Запрос/значение |
|---|---|
| row `feature_films` | `{base}/advancedsearch.php?q=<фильтр коллекции>` + `rows=24&page={page}` + `sort[]=downloads desc`; `items_pointer=/response/docs` |
| row `search` | тот же endpoint с `AND title:({query})`; вызывать только при непустом `query` (хостовый URL-encode: `cuckoo bird` → `cuckoo%20bird`) |
| `map` | `title→/title`, `url→/identifier` (это `item_id` для resolve), `subtitle→/creator`, `poster→/identifier`, `year→/year` |
| `map.poster` | v1 не умеет префиксы: UI/адаптер строит `https://archive.org/services/img/{identifier}` |
| action `resolve-mp4` | `{base}/metadata/{item_id}` — GET, timeout 8000 мс; `url_pointer=/files` |
| `configSchema` / `config` | один `base_url` (type `url`, required, не secret) → `https://archive.org`; секретов в v1 нет |

## Как движок резолвит (целевой поток F0)

1. `GET /api/sources/search?q=<title>` → хост берёт включённые `source-provider`-плагины, у
   которых capability `search`; для каждого рендерит URL строки `search`, подставляет
   `base_url` из конфига, URL-кодирует `query` и `page`.
2. Ответ (JSON, ≤ 2 МБ) → `items_pointer` даёт массив → `map` даёт `CatalogItem { item_id:
   identifier, title, subtitle: creator, poster: services/img/<id>, year }`.
3. Пользователь нажимает «Смотреть» → `POST /api/sources/resolve {pluginId, itemId}` → хост
   делает `GET /metadata/{item_id}` → адаптер `DeclarativeProvider`:
   - выбирает из `files` все элементы с `format == "MPEG4"` (и `size > 0`, `name` оканчивается
     на `.mp4`; при желании — предпочесть `source == "original"` / больший `height`);
   - строит `url = format!("{base}/download/{item}/{encode_path_segment(name)}")` (хост / `url`
     crate, не склейка строк);
   - `protocol=mp4`, `quality.height` из `file.height` (иначе `unknown` → определит Prober),
     `width`, `bitrate_kbps ≈ size*8/(length*1000)` (для `the-cuckoo-bird-1939` ≈ 784 кбит/с),
     `expires_at = None`, `drm = None`;
   - провайдер обязан вернуть **только** URL/метаданные; probe/score/playback — движок.
4. Политика движка: хост в allowlist `archive.org`; доступ к `archive.org` только HTTPS;
   `magnet:`, `.torrent`, DRM-маркеры (у item `files` их нет; `licenseurl` — не DRM) отсутствуют.
5. Плеер: F0 — нативный `<video src="/api/…?">`? **Нет:** в F0 прокси ещё нет, поэтому
   `playUrl` = прямой `https://archive.org/download/…` и нативный MP4-путь без hls.js
   (перемотка/Range работают, `206` подтверждён). Failover при `error` → следующий кандидат
   (следующий MPEG4 файл или другой провайдер).

## Что нужно от движка (важно для task-50/51)

Текущий `sc-plugins` v1 (строгий `serde`) умеет только `url_pointer` → **строка** и не умеет
выбирать элемент из массива. Манифест выше проходит `validate` (JSON-pointer `/files`
синтаксически валиден), но **«как есть» v1 не резолвится в прямой URL**. Мы проверяли вариант с
полями `file_pointer`/`file_filter`/`url_template` — валидатор v1 отвергает их
(`unknown field`). Варианты для task-51:

- **Предпочтительно — расширение v2 (аддитивно)**, новые опциональные поля `ActionSpec`:
  ```json
  "url_pointer": "/files",
  "url_select": { "where": { "format": "MPEG4" }, "order_by": "height", "order": "desc", "take": 1 },
  "url_template": "{base}/download/{item_id}/{file}",
  "file_name_pointer": "/name",
  "height_pointer": "/height",
  "width_pointer": "/width"
  ```
  (`url_template` рендерится хостом, `{file}` — percent-encoded basename из `file_name_pointer`).
- Или узкий, но жёстко зашитый в адаптер special-case Internet Archive — не рекомендуем:
  движок не должен знать про конкретный сайт.
- Тест-фикстуры для task-51: взять реальные ответы `advancedsearch.php` и `metadata/the-cuckoo-bird-1939`
  (позитивные кейсы: 1 MPEG4; item без MPEG4 → пустой resolve; item с несколькими MPEG4 →
  выбор по `url_select`; `year` отсутствует → `None`; `creator` массив → склеить в строку).

## CORS и воспроизведение (наши замеры 22.12.2026)

- `advancedsearch.php` и `metadata/*` отдают `Access-Control-Allow-Origin: *` → браузерные
  `fetch` к ним в принципе CORS-совместимы, но F0 всё равно ходит через backend (CSP/единый
  слой кэша/политики).
- `/download/…` → 302 содержит `Access-Control-Allow-Origin: *`, но **финальный ответ
  `dn710200.ca.archive.org` в нашем замере ACAO не содержал** (были `Content-Type: video/mp4`,
  `Accept-Ranges: bytes`, `206`, `Content-Range`). Вывод: для `<video src="https://archive.org/download/…">`
  без `crossorigin`/XHR это работает (браузер идёт по редиректу, Range-запросы — простые GET);
  для `fetch`/hls.js/MSE/`XMLHttpRequest` это **не годится** без прокси. Возможна разница по
  узлам `dnNNN` — перепроверить при приёмке; в F0 демо использовать только нативный MP4-путь.
- Редирект уходит на `dnNNN.{ca|us}.archive.org` — вне `permissions.network.hosts` (`archive.org`).
  В F0 редирект обрабатывает браузер напрямую. В F2, когда редиректы пойдёт повторять backend
  (прокси/Prober), нужно либо расширение allowlist (`*.archive.org` — открытый вопрос §15.1
  `plugins-architecture.md`), либо явное правило «доверенные CDN-редиректы archive.org» (не
  общее ослабление политики).

## Ограничения демо

- Нет ABR/HLS: MP4-деривативы разного качества — отдельные файлы; «адаптивность» = выбор
  кандидата. Для демонстрации hls.js-профиля нужен отдельный легальный HLS-поток (Apple HLS sample / Big
  Buck Bunny open movie) — отдельный демо-поток для task-51/F0-проверки startLevel.
- Метаданные — английские; поиск по кириллице (`чаплин`) даёт 0; для русскоязычного UI нужен
  fallback «искать по оригинальному названию» или второй провайдер (см. research-sources).
- Права: не все элементы `feature_films` — PD; манифест использует только сигнал `licenseurl:*`.
  «Лендинг/выдача» Archive может меняться (items снимаются по жалобам) → resolve может вернуть
  `NotFound`; это нормальный кейс для failover.
- `thumbnail`/постер — JPEG `services/img/<id>` (200 OK проверен); UI может кэшировать.

## Ссылки

- [Internet Archive — Advanced Search](https://archive.org/advancedsearch.php) · [About Search](https://archive.org/help/aboutsearch.htm)
- [Internet Archive — Metadata API](https://archive.org/metadata/the-cuckoo-bird-1939) (пример)
- [Internet Archive — Rights FAQ](https://help.archive.org/help/rights/)
- [docs/plugins-architecture.md](../../../plugins-architecture.md) · [docs/sources-engine.md](../../../sources-engine.md)
- [docs/research/sources-2026.md](../../../research/sources-2026.md) — обзор легальных источников (research-sources)

## Как подключить локально (после task-50)

```powershell
# 1) проверить манифест
target\debug\sc.exe plugin validate docs\plugins\examples\internet-archive\kadr.plugin.json --json
# 2) положить пакет в папку плагинов (путь — из PluginManager task-50, например data\plugins\<id>\)
#    и задать config: base_url = https://archive.org
# 3) POST /api/plugins/rescan → GET /api/plugins → enable → POST /api/sources/search {"q":"cuckoo"}
```

## Приёмка F0-демо (для task-50/51)

- [x] `sc plugin validate` → exit 0 (rows=2, actions=1, capabilities=3).
- [x] Живые запросы каталога/поиска/resolve/206 подтверждены curl 22.12.2026.
- [ ] `GET /api/plugins` содержит `org.archive.publicdomain.films` (после task-50).
- [ ] `POST /api/sources/search {"q":"cuckoo"}` → ≥ 1 кандидат (`the-cuckoo-bird-1939`) ≤ 2.5 с (после task-51).
- [ ] `<video>` играет `The Cuckoo Bird (1939).mp4` напрямую в Edge, перемотка работает.
