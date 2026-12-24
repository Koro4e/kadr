# Internet Archive — общественное достояние (`org.kadr.archive-public-domain`)

Эталонный **декларативный `source-provider`** KADR для Internet Archive (archive.org): каталог и поиск
по курируемому общественному достоянию США, воспроизведение — прямой MP4-дериватив с официального CDN
`archive.org`. Без прокси, без DRM, без торрентов, без обхода ограничений. Задача — **task-54**
(см. [docs/plugins-architecture.md](../../docs/plugins-architecture.md),
[docs/sources-engine.md](../../docs/sources-engine.md), [docs/research/sources-2026.md](../../docs/research/sources-2026.md)).
Дата проверки: **22.12.2026**.

> Internet Archive — независимая некоммерческая библиотека; KADR не аффилирован с IA.
> Каталог и файлы принадлежат Internet Archive и их загрузившим; KADR лишь ссылается на публичные
> endpoint'ы. Метаданные и лицензионные сигналы IA (`licenseurl`, `collection`) — не юридическая гарантия.
> Атрибуция при показе: «Источник: Internet Archive (archive.org), общественное достояние» + ссылка на
> карточку `https://archive.org/details/<identifier>`.

## Состав пакета

| Файл | Назначение |
|---|---|
| `kadr.plugin.json` | Манифест, `schema_version: 1`; capabilities `catalog`, `search`, `stream`; 2 строки (`catalog`, `search`), 1 действие (`resolve-mp4`). |
| `curation.json` | Машинный правовой реестр: **22 тайтла** allowlist — `identifier`, название, год, коллекции, `licenseurl`, `legal_basis`, `legal_note_ru`, `evidence[]` (URL, дата, проверяющий), `legal_review`, `metadata_checked`, выбранный MP4 и все рассмотренные деривативы, `not_curated` (отклонённые кандидаты). |
| `fixtures/` | Живые ответы IA (сжаты до нужных полей) + синтетика для негативных кейсов + результаты замеров. |
| `validate.py` | Standalone-валидатор пакета (Python 3.9+, только stdlib). |
| `../../docs/research/archive-curation.md` | Таблицы evidence, живые замеры, правовые оговорки, что осталось для интеграции. |

## Как работает

| Шаг | Манифест | Запрос к archive.org | Что получаем |
|---|---|---|---|
| Каталог | row `catalog`: `{base}/advancedsearch.php?q=identifier%3A%28"id1"%20OR%20…%22id22%22%29%20AND%20mediatype%3Amovies&sort%5B%5D=downloads%20desc&fl[]=identifier&fl[]=title&fl[]=year&fl[]=creator&fl[]=licenseurl&fl[]=collection&rows=24&page={page}&output=json` | `GET /advancedsearch.php` | `/response/docs` → `map`: `title=/title`, `url=/identifier` (это `item_id`), `subtitle=/creator`, `year=/year`, `poster=/identifier`. 22 документа, все из allowlist. |
| Поиск | row `search`: тот же allowlist + `%20AND%20title%3A%28{query}%29` | `GET /advancedsearch.php` (только при непустом `query`) | `cuckoo` → 1 (`the-cuckoo-bird-1939`); `night living` → 1 (`Night_Of_The_Living_Dead_raw_HD_WS`); `чаплин` → 0 (метаданные IA англоязычны). |
| Обложка | `map.poster=/identifier`; движок строит URL | `GET https://archive.org/services/img/<identifier>` | `200 image/jpeg` (проверено на 6 тайтлах). |
| Поток | action `resolve-mp4`: `{base}/metadata/{item_id}` → `url_pointer=/files` + `url_select` + `url_template` | `GET /metadata/<identifier>` | `url_select`: `where.format ∈ ["MPEG4","h.264","h.264 MPEG4","h.264 IA"]`, `order_by=height`, `order=desc`, `take=1`; `url_template={base}/download/{item_id}/{file}`, `file_name_pointer=/name`, `height_pointer=/height`, `width_pointer=/width`. |

`config`: одна настройка `base_url` (type `url`, required, не секрет) → `https://archive.org`. Секретов нет.

Сеть: `permissions.network.hosts = ["archive.org"]`, `local_network: false`. Точные имена хостов;
`*.archive.org` в v1 запрещён валидатором и намеренно не запрашивается. `archive.org/download/…`
отвечает `302` на `https://dnNNN.{ca|us}.archive.org/…`, которое для нативного `<video src>` проходит
браузер — без участия backend и без расширения allowlist. Backend-клиент (прокси/Prober в F2) должен
следовать этим редиректам только по отдельному явному правилу «доверенные CDN-редиректы archive.org».

### Поля действия: v1 + аддитивное расширение

Основной манифест остаётся `schema_version: 1`. Помимо классических v1-полей (`id`, `title`, `request`,
`url_pointer=/files`, `height_pointer`, `audio_languages_pointer`) действие несёт аддитивные поля,
которые понимают `sc_plugins::ActionSpec` (task-50) и `sc-source-engine::declarative` (task-51):

```json
"url_pointer": "/files",
"url_select": {
  "where": { "format": ["MPEG4", "h.264", "h.264 MPEG4", "h.264 IA"] },
  "order_by": "height", "order": "desc", "take": 1
},
"url_template": "{base}/download/{item_id}/{file}",
"file_name_pointer": "/name",
"height_pointer": "/height",
"width_pointer": "/width",
"audio_languages_pointer": "/metadata/language"
```

* Без `url_select`/`url_template` движок работает по старому v1-пути (`url_pointer` → строка). Чтобы
  получить строго-v1-вариант, достаточно удалить из действия эти 4 поля — валидатор по-прежнему
  возвращает `exit=0` (проверено), но тогда `resolve` v1-адаптера не сможет выбрать файл из массива.
  Если хост-валидатор в вашей сборке ещё не знает этих полей — используйте `kadr.plugin.v1.json`.
* `where.format` — точные строки `format` из `files[]` IA. В `kadr.plugin.v1.json` (см. ниже) то же
  действие без расширения.
* Движок экранирует Lucene-спецсимволы в `query` (шаблон содержит `title%3A%28{query}%29`,
  см. `declarative::lucene_escape`); `{query}` всегда внутри группы `title:(...)`.

### Как выбирается дериватив (наблюдение живых данных 22.12.2026)

Высококачественный MP4 у IA редко имеет `format == "MPEG4"`. Реальные значения: `h.264` (640×480),
`MPEG4`, `h.264 MPEG4` (`Night_Of_The_Living_Dead_raw_HD_WS`), `h.264 IA` (`DuckandC1951.ia.mp4`).
Низкокачественные и не-MP4 (`512Kb MPEG4` 320–360 px, `HiRes MPEG4` = `.mpg`-оригинал, `h.264 MPEG4`
у `.mkv`-оригиналов, `Matroska`, `Ogg Video`, `MPEG2`, `QuickTime`) в `where.format` не входят.
Сортировка по `height` числовая, стабильная; без высоты — в конец. Примеры выбора:

| identifier | Выбранный файл | format IA | Кадр | Кодек по ffprobe (независимо) |
|---|---|---|---|---|
| `the-cuckoo-bird-1939` | `The Cuckoo Bird (1939).mp4` | MPEG4 | 640×480 | **MPEG-4 Part 2** (Simple) + AAC |
| `Night_Of_The_Living_Dead_raw_HD_WS` | `NightOfTheLivingDeadRemasteredHD.mp4` | h.264 MPEG4 | 1024×768 | H.264 Main + AAC |
| `DuckandC1951` | `DuckandC1951.ia.mp4` | h.264 IA | 368×480 | H.264 Main + AAC (равная высота 480 с `.mp4` → порядок массива IA) |
| `his_girl_friday` | `his_girl_friday.mp4` | h.264 | 640×480 | H.264 Baseline + AAC |
| `mclintok_widescreen` | `McLintock.mp4` | MPEG4 | 640×276 | H.264 Constrained Baseline + AAC |
| `D.o.a.VideoQualityUpgrade` | `D.o.a.VideoQualityUpgrade.mp4` | MPEG4 | 640×480 | H.264 Constrained Baseline + AAC |

Полная таблица 22 тайтлов и кодов — в `fixtures/codec_probe_ffprobe.json` и
`docs/research/archive-curation.md`. Важно: `format` IA — **не кодек**; у 3 из 22 выбранных файлов
внутри MPEG-4 Part 2 (совместимость с Chromium не гарантирована, `DuckandC1951.ia.mp4` поэтому и
предпочтён как H.264). Длительность/битрейт вычисляет движок из `size`/`length`.

## Правовые основания и атрибуция

* **Только общественное достояние США.** 11 короткометражных/учебных фильмов **Prelinger Archives**
  (1935–1955; `Duck and Cover` — гражданская оборона США, `Park Conscious` — U.S. Dept. of Agriculture;
  у всех явный `licenseurl=http://creativecommons.org/licenses/publicdomain/`) и 11 полнометражных
  классических фильмов (`feature_films` и подколлекции: *Night of the Living Dead* 1968, *His Girl Friday*
  1940, *Carnival of Souls* 1962, *Detour* 1945, *The General* 1926, *D.O.A.* 1949, *McLintock!* 1963,
  *The Stranger* 1946, *Beat the Devil* 1953, *Of Human Bondage* 1934, *The Cuckoo Bird* 1939).
* **Основание у каждого элемента** записано в `curation.json → titles[].legal_basis / legal_note_ru /
  evidence[]` с датой `2026-12-22`. Для полнометражных — публичные вторичные источники (Wikipedia,
  список PD-фильмов США, судебное решение 1994 по «McLintock!»); для Prelinger — FAQ владельца
  коллекции (ред. 27.05.2026) + PD-дедикация на элементе.
* **Лицензия в метаданных — сигнал, не гарантия.** Prelinger FAQ: «Many people believe that all Prelinger
  Archives films are in the public domain. Some are. Many are not.»; `licenseurl:*` в поиске IA не
  равнозначен PD (пример отклонённого: `HisGirlFriday1940` с `by-nc-nd/3.0`). Проверяются коллекция,
  загрузивший/правообладатель, год и внешнее подтверждение.
* **Оговорки**: «McLintock!» — партитура остаётся под охраной; «The General» — копия Рохауэра и
  реставрация с музыкой Дэвиса защищены (в пакете только чистый аплоад); реставрации Criterion
  (NOTLD 2018), 2016 Sony (Beat the Devil), Director's Cut (Carnival of Souls), Academy (Detour) не
  входят; «Of Human Bondage» — литературные права на роман отдельно; «The Cuckoo Bird» (Terrytoons) —
  только PDM-сигнал IA, ревью требуется. Всё это — в `curation.json` и research-документе.
* **Территориальность**: это PD **США**; в других странах сроки иные. Доступность из РФ не проверялась
  (замер сделан с тестового хоста в ЕС).
* **Политика плагина**: `restricted`/`lending`/`geo_restricted` почтительны (отказ), произвольные
  пользовательские загрузки вне allowlist не принимаются, при жалобе/снятии item — исключение из
  `curation.json` и Lucene-списка, пересмотр раз в полгода (следующий — `2027-06-22`).
  `ACuckooInTheNest` (A Cuckoo in the Nest, 1933) с PDM-сигналом **не включён** до юридического ревью.

## Ограничения

1. **Без `restricted`/`lending`**: если у элемента `access-restricted-item=true` или файл `private=true`
   (geo_restricted) — движок не получит поток. Если у элемента нет ни одного допустимого MP4-дериватива —
   `resolve` честно возвращает «нет открытого потока» (`Ok(vec![])` → `404 no_candidate`), а не ошибку сети.
2. **Только MP4 без ABR**: IA отдаёт статические деривативы, HLS/DASH нет; «лучшее качество» = выбор
   одного файла по `height` (при равенстве — порядок IA). Обычно 480p–768p, не 4K; битрейт ≈ `size*8/length`.
3. **CORS**: `archive.org/download/…` (302) отдаёт `Access-Control-Allow-Origin: *`, но финальный
   `dnNNN.{ca|us}.archive.org` в замере 22.12.2026 — **без ACAO** (все 22). Нативный `<video src>` работает;
   `fetch`/MSE/hls.js с фронта — нет, нужен F2-прокси на бэкенде.
4. **Allowlist на `resolve` — на стороне движка/API.** Lucene-фильтр гарантирует только выдачу
   каталога/поиска. Действие `{base}/metadata/{item_id}` само по себе примет любой `item_id`;
   `DeclarativeProvider` (на 17:45) `curation.json` не читает. Требуется проверка: отклонять `resolve`
   для `item_id`, не входящих в allowlist (404 `no_candidate`). См. `docs/research/archive-curation.md §7`.
5. **Метаданные англоязычны**: кириллический запрос даёт 0 — UI должен искать по оригинальному названию.
6. **Кодеки**: 3 из 22 выбранных файлов — MPEG-4 Part 2 в MP4; для Chromium может понадобиться
   предпочтение H.264/WebM-копии или проверка `canPlayType` (вне MVP-объёма).
7. **Медиа недоступно везде одинаково**: узлы `dn…archive.org` могут быть медленными (TTFB до 15.8 с
   на холодную в одном замере), возможны снятия элементов по жалобам → `NotFound` → failover.

## Как проверялось

| Проверка | Команда/инструмент | Результат 22.12.2026 |
|---|---|---|
| Манифест хостом | `target\plugin-host\debug\sc.exe plugin validate plugins\org.kadr.archive-public-domain\kadr.plugin.json --json` | `exit=0`, `schema_version: 1`, `rows: 2`, `actions: 1`, `capabilities: 3`, `id: org.kadr.archive-public-domain` |
| Пакет офлайн | `python plugins\org.kadr.archive-public-domain\validate.py --self-test` | **326 проверок, 0 ошибок**: манифест, хосты, курация (22, evidence, reviewer, формат, allowlist == манифест), 3 положительных фикстуры, 2 отрицательных, synthetic magnet/DRM/host, self-test |
| Движок вживую | `POST http://127.0.0.1:8811/api/sources/search {"q":"cuckoo"}` (source-engine-dev) | 1 кандидат `the-cuckoo-bird-1939` `mp4` `src=MPEG4` `audio=eng` `year=1939`, 1321 мс; `resolve` → `playUrl=https://archive.org/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4` |
| Range по 22 | `python …\validate.py --live --live-out …\fixtures\live_probe_results.json` | **437 проверок, 0 ошибок**: все 22 → 302 → `dn…archive.org` → **206**, `video/mp4`, `Content-Range` общий размер == `size` из metadata, тело с `ftyp`; TTFB min/медиана/max = 1090 / 1507 / 15810 мс |
| CORS | заголовки 302 и 206 | 302: `ACAO: *`; финальный `dn…`: ACAO нет (все 22) |
| Постеры | `GET /services/img/<id>` (6 шт.) | все `200 image/jpeg` (4.5–12.3 КБ) |
| Поиск/каталог | `advancedsearch.php` по строкам манифеста | catalog `numFound=22`; `cuckoo` → 1; `night living` → 1; `чаплин` → 0 |
| Кодеки | `ffprobe` по заголовкам 22 URL | 21 H.264 (Main/Baseline) + AAC; 1 (cuckoo) MPEG-4 Part 2; см. `fixtures/codec_probe_ffprobe.json` |

Подробные таблицы TTFB, правовых оснований и отклонённых кандидатов — в
[docs/research/archive-curation.md](../../docs/research/archive-curation.md).

## Негативные кейсы

| Кейс | Вход | Ожидание | Где зафиксировано |
|---|---|---|---|
| Нет MPEG4-дериватива | `fixtures/negative_no_mp4_derivative.json` (`HisNewJobCharlesChaplin-1915`: только Archive BitTorrent/Metadata/Item Tile) | выбор пуст → `NotFound` / нет открытого потока | `validate.py`: `negative no_mp4` |
| Restricted/lending | `fixtures/negative_restricted_lending.json` (`silent-a-days-pleasure`: `access-restricted-item=true`, `private=true`) | отказ, даже если бы у элемента был `h.264`-MP4 с evidence | `validate.py`: `negative restricted` (с evidence и без) |
| Нет evidence / неизвестная загрузка | `ACuckooInTheNest` (только PDM-сигнал), `plan-9-from-outer-space` (`opensource_movies`), `NightOfTheLivingDeadTrailer` (без лицензии), любой `unlisted-upload` | `no_evidence` → отказ; в каталоге/поиске не появляется | `curation.json → not_curated`, `validate.py` |
| magnet / `.torrent` / DRM / чужой хост | `fixtures/negative_magnet_drm_unknown.json` (синтетика): `magnet:?xt=…`, `*.torrent`, `widevine`, `playready`, `fairplay`, `drm:"FairPlay"`, `https://archive.org.evil.example/…`, `https://cdn.example.com/…?widevine=1` | `policy_violation` / отказ; URL, собранный движком, только `https://archive.org/download/…` | `validate.py --self-test` (hostile file entries, redirect URLs, private) |
| Не-PD лицензия | `HisGirlFriday1940` (`by-nc-nd/3.0`) | не в allowlist; `licenseurl:*` ≠ PD | `curation.json → not_curated` |

## Воспроизведение

```powershell
# 1) манифест строгим валидатором хоста (v1 + аддитивные поля действия)
target\plugin-host\debug\sc.exe plugin validate plugins\org.kadr.archive-public-domain\kadr.plugin.json --json
# 2) офлайн-проверки пакета + self-test негативов
python plugins\org.kadr.archive-public-domain\validate.py --self-test
# 3) живой замер (архивные endpoints, ~30–90 с) и перезапись результата
python plugins\org.kadr.archive-public-domain\validate.py --live --live-out plugins\org.kadr.archive-public-domain\fixtures\live_probe_results.json
```

Если в вашей сборке `sc.exe` ещё не принимает `url_select`/`url_template`/`file_name_pointer`/`width_pointer`
(это было до ~17:15 22.12.2026), используйте чистый v1-вариант рядом: `kadr.plugin.v1.json`
(валидируется `exit=0`; выбор файла в нём — на стороне движка/вручную, v1-адаптер вернёт только строку
из `files[0]`).

## Фикстуры (`fixtures/`)

| Файл | Тип | Содержимое |
|---|---|---|
| `select_cuckoo_bird.json` | положительная | живой metadata `the-cuckoo-bird-1939` (сжат): все 17 файлов не нужны, оставлены видео/MP4-записи; выбирается `The Cuckoo Bird (1939).mp4` MPEG4 640×480 |
| `select_night_living_dead.json` | положительная | живой metadata `Night_Of_The_Living_Dead_raw_HD_WS`: три `h.264 MPEG4` (1024×768, 1024×576, 640×480) + Ogg → выбирается `NightOfTheLivingDeadRemasteredHD.mp4` |
| `select_duck_and_cover.json` | положительная | живой metadata `DuckandC1951`: `h.264 IA` 368×480 и `MPEG4` 640×480 (равная высота) → стабильный выбор `.ia.mp4` (H.264); `take=2` → оба |
| `negative_no_mp4_derivative.json` | отрицательная | живой metadata `HisNewJobCharlesChaplin-1915` без MPEG4 → пусто/NotFound |
| `negative_restricted_lending.json` | отрицательная | живой metadata `silent-a-days-pleasure`: `access-restricted-item=true`, приватные видео → отказ |
| `negative_magnet_drm_unknown.json` | отрицательная (синтетика) | magnet/torrent/DRM/чужой хост/неизвестный upload → policy refusal |
| `advancedsearch_catalog.json`, `advancedsearch_search_{cuckoo,night,cyrillic}.json` | поиск/каталог | живые ответы `advancedsearch.php` по строкам манифеста (id, title, year, creator, licenseurl, collection) |
| `codec_probe_ffprobe.json` | аудит | результат `ffprobe` по заголовкам 22 выбранных файлов |
| `live_probe_results.json` | замер | 302→206, TTFB, Content-Range/размер, тип, `ftyp`, ACAO, постеры |

## Что осталось для интеграции с движком (на 17:45 UTC+1 22.12.2026)

1. **Allowlist на `resolve`** — см. «Ограничения» п. 4: движку/API нужно отклонять `item_id` вне
   22 идентификаторов манифеста (или читать `curation.json`). Сейчас без этого `resolve` отдаст поток и
   для легального, но некурируемого элемента IA.
2. **Стабильность `select_objects`** при равной высоте (подтверждена source-engine-dev: стабильный
   `sort_by`, тест `url_select_equal_height_keeps_array_order_h264_ia_preferred`).
3. **`fl[]=licenseurl` в URL запроса** — не считать DRM-маркером для upstream-запроса (исправлено
   в движке 22.12.2026: `validate_upstream` без контентных маркеров, строгий `validate` — для URL потоков).
4. **F1/F2**: `health` ≤ 1 запрос; кэш metadata `resolve` на 5–10 мин; F2-прокси с доверенными
   редиректами `dn….archive.org` для MSE/Chromium без поддержки MPEG-4 Part 2; замер TTFF первого кадра
   в браузере (здесь — только TTFB заголовков) и доступность из РФ (не измерялась).

## Ссылки

- Internet Archive: [Metadata API](https://archive.org/metadata/the-cuckoo-bird-1939) ·
  [Advanced Search](https://archive.org/advancedsearch.php) · [About Search](https://archive.org/help/aboutsearch.htm) ·
  [Rights FAQ](https://help.archive.org/help/rights/) · [Downloading guide](https://help.archive.org/help/downloading-a-basic-guide/)
- Prelinger Archives: [FAQ «Licensing, Access, Collections»](https://www.panix.com/~footage/prelarch.html) (ред. 27.05.2026)
- [Wikipedia: List of films in the public domain in the United States](https://en.wikipedia.org/wiki/List_of_films_in_the_public_domain_in_the_United_States) ·
  [U.S. Copyright Office: Works in Public Domain](https://www.copyright.gov/docs/domain.html)
- [docs/research/archive-curation.md](../../docs/research/archive-curation.md) — таблицы evidence, TTFB, отклонённые кандидаты, оговорки
- [docs/plugins-architecture.md](../../docs/plugins-architecture.md) · [docs/sources-engine.md](../../docs/sources-engine.md) · [docs/research/sources-2026.md](../../docs/research/sources-2026.md)
- F0-пример: [docs/plugins/examples/internet-archive/README.md](../../docs/plugins/examples/internet-archive/README.md)
