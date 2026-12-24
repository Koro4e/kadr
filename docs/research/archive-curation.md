# Internet Archive — курируемое общественное достояние: правовой реестр и замеры (task-54)

> Автор: plugins-ia-dev. Дата проверки: **22.12.2026** (UTC-метки в фикстурах — 2026-12-22T16:xxZ).
> Пакет: [`plugins/org.kadr.archive-public-domain/`](../../plugins/org.kadr.archive-public-domain/) —
> `kadr.plugin.json`, `curation.json` (машинный реестр, 22 тайтла), `fixtures/`, `validate.py`, `README.md`.
> Территория: **общественное достояние США**. Для других юрисдикций действует территориальность,
> и статус может отличаться (см. «Оговорки» ниже).

## 1. Главное

1. **Курация, а не фильтр поиска.** Манифест ограничивает выдачу Lucene-запросом
   `identifier:("…" OR …)` по 22 закреплённым `identifier` (а не `collection:feature_films`).
   Коллекции целиком НЕ являются общественным достоянием: ни `feature_films`, ни `prelinger`,
   ни `TheVideoCellarCollection`. Отдельный `identifier` — единица доверия.
2. **`licenseurl` в метаданных — сигнал, а не гарантия.** Права проверялись по второму источнику:
   статья/список Wikipedia о PD-фильмах США, судебное решение по «McLintock!», FAQ Prelinger Archives,
   характер произведения (федеральная/корпоративная продукция 1930–50-х). В `curation.json` у каждого
   тайтла — `legal_basis`, `legal_note_ru`, `evidence[]` (URL, дата, проверяющий), `legal_review`.
3. **22 тайтла в allowlist**: 11 короткометражных/учебных фильмов Prelinger Archives + 11 полнометражных
   классических фильмов (`feature_films` и подколлекции). Все 22 проверены живьём 22.12.2026:
   metadata API → выбранный MP4-дериватив → Range 206 с CDN.
4. **ACuckooInTheNest (A Cuckoo in the Nest, 1933) исключён из allowlist**: единственное основание —
   `licenseurl=PDM 1.0`, независимого подтверждения нет (продюсер/правообладатель не установлен,
   дата в метаданных пуста). Оставлен в `not_curated` до юридического ревью.
5. **Лицензия на сборник не покрывает элементы.** Это видно на примере Prelinger FAQ (ред. 27.05.2026):
   *«Many people believe that all Prelinger Archives films are in the public domain. Some are. Many are not.»*
   — поэтому в allowlist только элементы с явным `licenseurl=…/publicdomain/` и подходящим владельцем/годом.
6. **Автообновления прав нет.** Курация — ручной список с датой пересмотра (`2027-06-22`);
   при жалобе/удалении item выключается из `curation.json` и из Lucene-списка манифеста.

## 2. Методика

| Шаг | Что делали | Инструмент |
|---|---|---|
| 1 | Поиск кандидатов по названиям и коллекциям: `advancedsearch.php` (`title:("…") AND mediatype:movies`, `sort[]=downloads desc`) и `services/search/v1/scrape?q=collection:prelinger&sorts=downloads%20desc` | Python `urllib` (скрипты в сессии), 22.12.2026 |
| 2 | Для каждого кандидата — `https://archive.org/metadata/<identifier>`: `metadata.collection`, `licenseurl`, `rights`, `creator`, `sponsor`, `date`, `year`, `access-restricted-item`; `files[]` — `name`, `format`, `width`, `height`, `size`, `length`, `source`, `private` | `curation.json` → `ia_metadata_observed`, `derivative_candidates[].source=ia_metadata_api` |
| 3 | Правовое подтверждение: статья Wikipedia + список «List of films in the public domain in the United States» (для США), FAQ Prelinger; для PDM-короткометражек — только сигнал IA | `evidence[]` в `curation.json` |
| 4 | Выбор дериватива: `format ∈ {"MPEG4","h.264","h.264 MPEG4","h.264 IA"}`, `order_by=height desc`, `take=1` (стабильная сортировка: при равной высоте — порядок IA) | `url_select` в `kadr.plugin.json`; симулятор в `validate.py` |
| 5 | Независимая проверка кодека: `ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,profile,width,height` по HTTPS-URL выбранного файла (ffprobe читает заголовки range-запросами, полный файл не скачивался) | `fixtures/codec_probe_ffprobe.json`, `curation.json → mp4.observed_codec` |
| 6 | Плеерная проверка: `GET /download/<id>/<file>` с `Range: bytes=0-65535`; фиксировали 302 → CDN-хост → 206, `Content-Type`, `Content-Range` (общий размер), `ftyp` в первых байтах, TTFB (время до заголовков итогового ответа), CORS-заголовок | `fixtures/live_probe_results.json`; `python validate.py --live` |
| 7 | Постеры: `GET https://archive.org/services/img/<id>` | `fixtures/live_probe_results.json → posters` |

Источник данных для таблиц ниже — `curation.json` и `fixtures/live_probe_results.json` пакета.
Пакетная проверка прав и кодека — сигналы и публичные вторичные источники; это НЕ юридическое заключение.

## 3. Таблица тайтлов (allowlist)

| № | identifier | Название (IA) | Год | Коллекция (первая) | Сигнал лицензии IA | Правовой базис (кратко) | Выбранный файл | format / W×H | Размер | Проверка метаданных |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `DuckandC1951` | Duck and Cover | 1951 | `prelinger` | PD Dedication | Гос. продукция США + PD-дедикация Prelinger | `DuckandC1951.ia.mp4` | h.264 IA / 368×480 | 53.3 МБ | 2026-12-22 |
| 2 | `AboutBan1935` | About Bananas | 1935 | `prelinger` | PD Dedication | Учебный фильм 1935; PD-дедикация Prelinger | `AboutBan1935.mp4` | h.264 / 640×480 | 68.5 МБ | 2026-12-22 |
| 3 | `HealthYo1953` | Health: Your Posture | 1953 | `prelinger` | PD Dedication | Учебный фильм 1953; PD-дедикация Prelinger | `HealthYo1953.mp4` | h.264 / 640×480 | 66.5 МБ | 2026-12-22 |
| 4 | `Doctorin1946` | Doctor in Industry (Part I) | 1946 | `prelinger` | PD Dedication | Корпоративный фильм 1946; PD-дедикация Prelinger | `Doctorin1946.mp4` | h.264 / 640×480 | 117.2 МБ | 2026-12-22 |
| 5 | `CaseofSp1940` | Case of Spring Fever, A | 1940 | `prelinger` | PD Dedication | Учебный фильм 1940; PD-дедикация Prelinger | `CaseofSp1940.mp4` | h.264 / 640×480 | 51.5 МБ | 2026-12-22 |
| 6 | `Sniffles1955` | Sniffles and Sneezes | 1955 | `prelinger` | PD Dedication | Учебный фильм 1955; PD-дедикация Prelinger | `Sniffles1955.mp4` | h.264 / 640×480 | 60.8 МБ | 2026-12-22 |
| 7 | `Usingthe1947` | Using the Bank | 1947 | `prelinger` | PD Dedication | Учебный фильм 1947; PD-дедикация Prelinger | `Usingthe1947.mp4` | h.264 / 640×480 | 65.0 МБ | 2026-12-22 |
| 8 | `Sleepfor1950` | Sleep for Health | 1950 | `prelinger` | PD Dedication | Учебный фильм 1950; PD-дедикация Prelinger | `Sleepfor1950.mp4` | h.264 / 640×480 | 67.0 МБ | 2026-12-22 |
| 9 | `EatforHe1954` | Eat for Health | 1954 | `prelinger` | PD Dedication | Учебный/корпоративный фильм 1954; PD-дедикация Prelinger | `EatforHe1954.mp4` | h.264 / 640×480 | 65.0 МБ | 2026-12-22 |
| 10 | `ParkCons1938` | Park Conscious | 1938 | `prelinger` | PD Dedication | Работа федерального правительства США; PD-дедикация Prelinger | `ParkCons1938.mp4` | h.264 / 643×480 | 48.1 МБ | 2026-12-22 |
| 11 | `HowtoGoP1954` | How to Go Places | 1954 | `prelinger` | PD Dedication | US corporate film published 1954 without renewed copyright (PD in the US); Prelinger PD dedication | `HowtoGoP1954.mp4` | h.264 / 640×480 | 66.7 МБ | 2026-12-22 |
| 12 | `Night_Of_The_Living_Dead_raw_HD_WS` | Night Of The Living Dead | 1968 | `TheVideoCellarCollection` | PDM 1.0 | Нет копирайт-уведомления при прокате → PD США с выхода | `NightOfTheLivingDeadRemasteredHD.mp4` | h.264 MPEG4 / 1024×768 | 1 902.9 МБ | 2026-12-22 |
| 13 | `the-cuckoo-bird-1939` | The Cuckoo Bird (1939) | 1939 | `feature_films_unsorted` | PDM 1.0 | Только PDM 1.0 IA (Terrytoons 1939); независимо не проверено | `The Cuckoo Bird (1939).mp4` | MPEG4 / 640×480 | 29.9 МБ | 2026-12-22 |
| 14 | `his_girl_friday` | His Girl Friday | 1940 | `Comedy_Films` | PD Dedication | Права не возобновлены (1969); пьеса истекла в 2024 | `his_girl_friday.mp4` | h.264 / 640×480 | 575.3 МБ | 2026-12-22 |
| 15 | `CarnivalofSouls` | Carnival of Souls | 1962 | `SciFi_Horror` | PD Dedication | Прокат в США без уведомления; зарубежные права отдельно | `CarnivalOfSouls.mp4` | h.264 / 640×480 | 518.5 МБ | 2026-12-22 |
| 16 | `Detour` | Detour | 1945 | `Film_Noir` | PD Dedication | Права не возобновлены | `Detour.mp4` | h.264 / 640×480 | 423.8 МБ | 2026-12-22 |
| 17 | `The_General_Buster_Keaton` | The General (complete & clearer) (1926) | 1926 | `silent_films` | PD Dedication | Права не возобновлены (1954) | `The_General.mp4` | h.264 / 640×480 | 412.4 МБ | 2026-12-22 |
| 18 | `D.o.a.VideoQualityUpgrade` | D.O.A. video quality upgrade | 1949 | `feature_films_picfixer` | PDM 1.0 | Права не возобновлены (ошибка подачи) | `D.o.a.VideoQualityUpgrade.mp4` | MPEG4 / 640×480 | 826.7 МБ | 2026-12-22 |
| 19 | `mclintok_widescreen` | McLintock! | 1963 | `Comedy_Films` | PD Dedication | Права не возобновлены (1991); партитура охраняется | `McLintock.mp4` | MPEG4 / 640×276 | 1 553.7 МБ | 2026-12-22 |
| 20 | `TheStranger_0` | The Stranger | 1946 | `Film_Noir` | PD Dedication | Права не возобновлены (1973) | `The_Stranger.mp4` | h.264 / 640×480 | 570.5 МБ | 2026-12-22 |
| 21 | `BeatTheDevil1953` | Beat the Devil (1953) | 1953 | `Comedy_Films` | PD Dedication | Права не возобновлены; 2016 restoration is separately copyrighted | `BeatTheDevil1954.mp4` | h.264 / 540×360 | 558.2 МБ | 2026-12-22 |
| 22 | `humanbondage` | Of Human Bondage | 1934 | `feature_films_unsorted` | PD Dedication | Права не возобновлены (1962); лит. права отдельно | `HUMANBONDAGE.mp4` | h.264 / 640×480 | 515.6 МБ | 2026-12-22 |

### Что именно означает правовой базис

**Prelinger Archives (11 тайтлов).** FAQ Prelinger Archives (первоисточник – правообладатель-даритель;
сохранённая копия: https://www.panix.com/~footage/prelarch.html, ред. 27.05.2026) прямо говорит:
некоторые фильмы Prelinger в общественном достоянии, многие — нет; для бесплатного использования без
лицензии нужен **индивидуальный Creative Commons Public Domain Dedication на элементе**. Он стоит на
всех 11 элементах (`licenseurl=http://creativecommons.org/licenses/publicdomain/`). Дополнительно:
- *Duck and Cover* (1951) — учебный фильм гражданской обороны США (Archer Productions для Federal Civil
  Defense Administration; режиссёр Энтони Риццо), Wikipedia называет его общественным достоянием. В IA есть
  два MP4 равной высоты 480: `DuckandC1951.ia.mp4` (format `h.264 IA`, 368×480, H.264 Main + AAC) и
  `DuckandC1951.mp4` (`MPEG4`, 640×480, MPEG-4 Part 2 Simple + AAC). Выбирается **первый по стабильному
  порядку IA** — H.264/SDR шире поддерживается браузерными декодерами (нативный `<video>` в Chrome/Edge
  не воспроизводит MPEG-4 Part 2), фактическое разрешение при этом 368×480, а не 640×480.
- *Park Conscious* (1938) — продукция U.S. Dept. of Agriculture; федеральные работы США не охраняются
  авторским правом.
- Остальные 9 (`AboutBan1935`, `HealthYo1953`, `Doctorin1946`, `CaseofSp1940`, `Sniffles1955`,
  `Usingthe1947`, `Sleepfor1950`, `EatforHe1954`, `HowtoGoP1954`) — учебные/корпоративные фильмы
  1935–1955 годов с явной PD-дедикацией Prelinger. Для них правовое основание комбинированное:
  PD-дедикация владельца коллекции + признак истечения срока (издание 1930–1963 без возобновления).
  Отдельную запись Copyright Office по каждому ролику мы не заказывали — статус помечен как
  «курировано по сигналу IA + FAQ», а не «заключение юриста». **Пометка к юридическому аудиту.**

**Полнометражные (11 тайтлов).** Проверены по Wikipedia (статья фильма и сводный список
«List of films in the public domain in the United States»):
- *Night of the Living Dead* (1968) — промах дистрибьютора с уведомлением об авторском праве при смене
  названия → общественное достояние США с выхода; судебные попытки авторов не изменили статус.
  Внимание: реставрация Criterion (2018) защищена — она в IA не входит. В `feature_films` лежат и другие
  копии; курируемый item — `Night_Of_The_Living_Dead_raw_HD_WS` (The Video Cellar Collection, PDM 1.0),
  его файл `NightOfTheLivingDeadRemasteredHD.mp4` (1024×768, H.264 Main + AAC) — лучший открытый
  MP4-дериватив из трёх «h.264 MPEG4»-файлов (остальные 1024×576 и 640×480).
- *His Girl Friday* (1940) — права не возобновлены (1969); права на пьесу The Front Page истекли в 2024.
- *Carnival of Souls* (1962) — прокатные копии в США выпущены без копирайт-уведомления; зарубежный
  прокат защищался отдельно; реставрации 1990-х — отдельные произведения.
- *Detour* (1945) — права не возобновлены.
- *The General* (1926) — права не возобновлены в 1954 (США). Копия Рэймонда Рохауэра с новой музыкой
  (1953) и реставрация Карла Дэвиса (1987) защищены — в allowlist только чистый аплоад
  `The_General_Buster_Keaton` с `licenseurl=…/publicdomain/`.
- *D.O.A.* (1949/1950) — права не возобновлены (ошибка в подаче); IA `D.o.a.VideoQualityUpgrade` (PMD 1.0,
  640×480 MPEG4 → H.264 Constrained Baseline + AAC). Альтернативный `doa_ipod` (320×240) не используется.
- *McLintock!* (1963) — права не возобновлены (истекли в 1991); решение суда 1994 (Goodtimes):
  фильм в общественном достоянии США, **но партитура остаётся под охраной**, а официальные реставрации
  Batjac/Paramount защищены. Плагин отдаёт только сам фильм как есть (640×276, MPEG4); для
  публичного показа/переиспользования музыки нужна отдельная оценка.
- *The Stranger* (1946) — права не возобновлены в 1973.
- *Beat the Devil* (1953) — права не возобновлены; реставрация 2016 (Sony/Columbia) защищена и в пакет
  не входит; выбранный файл `BeatTheDevil1954.mp4` — 540×360 H.264 (не реставрация).
- *Of Human Bondage* (1934) — права на фильм не возобновлены (1962), но литературные права на роман
  Моэма учитываются отдельно (в США роман также давно в PD; в других странах возможна охрана до 1990-х).
- *The Cuckoo Bird* (1939, Terrytoons) — **только сигнал IA** (`licenseurl=creativecommons.org/publicdomain/mark/1.0/`).
  Точная запись Copyright Office по короткометражке не проверялась; Terrytoons 1930–50-х массово не
  возобновлялись. Статус: «курировано, ревью требуется» — первый кандидат на ручную проверку юристом.

### Оговорки для других юрисдикций

- Всё выше — об общественном достоянии **в США**. В ЕС, Великобритании, РФ и других странах сроки и
  критерии иные (для ряда перечисленных фильмов в ЕС статус может отличаться, в особенности для
  произведений британских/европейских авторов вроде «A Cuckoo in the Nest», «The Scarlet Pimpernel»,
  «Of Human Bondage» и Terrytoons-фильмов). KADR не обещает, что показ легален за пределами США, и не
  утверждает доступность из РФ — замер сделан с тестового хоста в ЕС (Берлин).
- Лицензия IA (`PDM 1.0`/`Public Domain Dedication`) — заявление загрузившего, а не юридическая проверка
  Internet Archive; IA снимает материалы по жалобам правообладателей. Реестр — живой: при жалобе
  элемент исключается.

## 4. Отклонённые кандидаты (не в allowlist)

| identifier | Что это | Причина отказа | Наблюдение 22.12.2026 |
|---|---|---|---|
| `ACuckooInTheNest` | A Cuckoo in the Nest (1933), feature_films_picfixer | только PDM-сигнал IA без независимого подтверждения; `year`/`date` пусты | `licenseurl=…/publicdomain/mark/1.0/`, файл `A Cuckoo in the Nest.mp4` MPEG4 640×480 (ffprobe: H.264 Baseline + AAC) — но не курируется |
| `plan-9-from-outer-space` | Plan 9 From Outer Space (1959) | коллекция `opensource_movies`/`community` — произвольная загрузка пользователя | `licenseurl=…/publicdomain/zero/1.0/`, `uploader` частный; несмотря на привлекательность — отказ |
| `NightOfTheLivingDeadTrailer` | трейлер | `movie_trailers`, сообщество, без лицензии; не фильм | MPEG4 704×544 есть, но не курируется |
| `TheStranger720p` | дубль The Stranger | не в allowlist; используем только проверенный `TheStranger_0` | в files есть Matroska + h.264 MP4 629×480 |
| `silent-a-days-pleasure` | A Day's Pleasure (1919) | `access-restricted-item=true`, все файлы `private=true` (geo_restricted) → **restricted/lending запрещён** | h.264 637×480 и Matroska, оба `private=true` |
| `HisNewJobCharlesChaplin-1915` | «CUKESIM's New Job!» | `feature_films` + PDM, но открытого MPEG4-дериватива нет (только Archive BitTorrent/Metadata/Item Tile) | отрицательный кейс «нет открытого потока → пусто/NotFound» |
| `HisGirlFriday1940` | His Girl Friday (1940), другая загрузка | `licenseurl=…/by-nc-nd/3.0/` — не PD-лицензия; доказывает, что `licenseurl:*` ≠ PD | отклонён |

## 5. Форматы и выбор дериватива

Наблюдение по 22 выбранным элементам: высококачественные MP4 в IA почти никогда не имеют `format == "MPEG4"`.
Реальные значения `format` у `.mp4`-файлов: `h.264` (чаще всего, 640×480 → H.264 Constrained Baseline + AAC),
`MPEG4` (640×480/640×276, но внутри часто MPEG-4 Part 2 Simple Profile), `h.264 MPEG4` (у
`Night_Of_The_Living_Dead_raw_HD_WS`), `h.264 IA` (новый плеерный дериватив IA), а также низкокачественные
`512Kb MPEG4` (320–360 px, MPEG-4 Part 2) и `HiRes MPEG4` (у Prelinger это `.mpg`-оригинал MPEG-2).
Поэтому в `url_select.where.format` включены четыре точных значения:
`["MPEG4", "h.264", "h.264 MPEG4", "h.264 IA"]`, `order_by: "height"`, `order: "desc"`, `take: 1`.

Важно: **`format` IA — не кодек.** `h.264 MPEG4` у `Night.Of.The.Living.Dead_1080p` — это `.mkv`-оригиналы;
`NightOfTheLivingDead1968-Restored` имеет `Notld1968Restoration-desktop.m4v` с `format=MPEG4`; у
`NightOfTheLivingDead-MPEG` вообще нет `licenseurl`; у `The_General_Buster_Keaton`-оригиналы бывают `.avi`.
Независимый `ffprobe` по заголовкам всех 22 выбранных файлов подтвердил: 21 из 22 — H.264 (Main или
Constrained Baseline) + AAC в MP4-контейнере (`ftypisom`/`ftypM4V`), один (`DuckandC1951.ia.mp4` — H.264 IA)
тоже H.264 Main + AAC. Исключение — **MPEG-4 Part 2** (`mpeg4` Simple Profile) у `the-cuckoo-bird-1939`
(`The Cuckoo Bird (1939).mp4`, `format=MPEG4`), `mclintok_widescreen` (`McLintock.mp4`, `MPEG4`) и
`D.o.a.VideoQualityUpgrade` (`MPEG4`); их Chromium-декодер может не воспроизвести, поэтому перед показом
в браузере желателен `canPlayType`/probe или предпочтение H.264-копии у другого item. Подробности —
в `fixtures/codec_probe_ffprobe.json`.

Дополнительно проверяли `.ia.mp4`/`.mp4`/`.mkv`:

- `DuckandC1951`: равные высоты 480 → стабильная сортировка сохраняет порядок `files`: `DuckandC1951.ia.mp4`
  (index 5, `h.264 IA`, H.264 Main, 368×480) выигрывает у `DuckandC1951.mp4` (index 7, `MPEG4`, MPEG-4 Part 2).
- `Night_Of_The_Living_Dead_raw_HD_WS`: три `h.264 MPEG4` → выбирается 1024×768 (`RemasteredHD.mp4`).
- `mclintok_widescreen`: `McLintock.mp4` (MPEG4, 640×276) — единственный MPEG4; `mclintock.mov` (`QuickTime`, 811 байт) отброшен.

## 6. Живые замеры (22.12.2026)

### 6.1. Range-запрос по каждому выбранному файлу

`GET https://archive.org/download/<id>/<percent-encoded file>` с `Range: bytes=0-65535`, без следования
редиректам на сторонние хосты (скрипт проверяет, что Location ведёт только на `*.archive.org`).
TTFB — миллисекунды от отправки запроса до получения заголовков ответа 206 на тестовом хосте
(Windows, сеть из ЕС/Берлина). `body_ms` — до получения первых 64 КБ. Это одна выборка, не p50/p95.

| identifier | Range-ответ | 302 → итоговый хост | TTFB, мс | всё тело 64 КБ, мс | байт получено | Content-Type | Размер в Content-Range | ftyp в теле | кодек по ffprobe (video / audio) | ACAO итогового ответа |
|---|---|---|---|---|---|---|---|---|---|---|
| `DuckandC1951` | 206 | 302 → `dn790001.ca.archive.org` | 2190 | 2337 | 65536 | `video/mp4` | 53299301 | да | mpeg4 / aac | нет |
| `AboutBan1935` | 206 | 302 → `dn790000.ca.archive.org` | 13812 | 13958 | 65536 | `video/mp4` | 68512128 | да | h264 / aac | нет |
| `HealthYo1953` | 206 | 302 → `dn790002.ca.archive.org` | 6382 | 6527 | 65536 | `video/mp4` | 66520877 | да | h264 / aac | нет |
| `Doctorin1946` | 206 | 302 → `dn790001.ca.archive.org` | 1369 | 1520 | 65536 | `video/mp4` | 117249712 | да | h264 / aac | нет |
| `CaseofSp1940` | 206 | 302 → `dn790000.ca.archive.org` | 15810 | 15956 | 65536 | `video/mp4` | 51525807 | да | h264 / aac | нет |
| `Sniffles1955` | 206 | 302 → `dn790001.ca.archive.org` | 2472 | 2620 | 65536 | `video/mp4` | 60763377 | да | h264 / aac | нет |
| `Usingthe1947` | 206 | 302 → `dn601209.us.archive.org` | 1243 | 1398 | 65536 | `video/mp4` | 65033090 | да | h264 / aac | нет |
| `Sleepfor1950` | 206 | 302 → `dn790001.ca.archive.org` | 1430 | 1578 | 65536 | `video/mp4` | 66986081 | да | h264 / aac | нет |
| `EatforHe1954` | 206 | 302 → `dn790000.ca.archive.org` | 8025 | 8172 | 65536 | `video/mp4` | 64969607 | да | h264 / aac | нет |
| `ParkCons1938` | 206 | 302 → `dn790001.ca.archive.org` | 1463 | 1611 | 65536 | `video/mp4` | 48108716 | да | h264 / aac | нет |
| `HowtoGoP1954` | 206 | 302 → `dn790002.ca.archive.org` | 4830 | 4975 | 65536 | `video/mp4` | 66671212 | да | h264 / aac | нет |
| `Night_Of_The_Living_Dead_raw_HD_WS` | 206 | 302 → `dn711100.ca.archive.org` | 1393 | 1540 | 65536 | `video/mp4` | 1902907166 | да | h264 / aac | нет |
| `the-cuckoo-bird-1939` | 206 | 302 → `dn710200.ca.archive.org` | 1451 | 1597 | 65536 | `video/mp4` | 29941038 | да | h264 / aac | нет |
| `his_girl_friday` | 206 | 302 → `dn721306.ca.archive.org` | 1101 | 1298 | 65536 | `video/mp4` | 575274912 | да | h264 / aac | нет |
| `CarnivalofSouls` | 206 | 302 → `dn720004.ca.archive.org` | 3218 | 3364 | 65536 | `video/mp4` | 518506661 | да | h264 / aac | нет |
| `Detour` | 206 | 302 → `dn710702.ca.archive.org` | 1494 | 1640 | 65536 | `video/mp4` | 423770341 | да | h264 / aac | нет |
| `The_General_Buster_Keaton` | 206 | 302 → `dn721803.ca.archive.org` | 1398 | 1544 | 65536 | `video/mp4` | 412400222 | да | h264 / aac | нет |
| `D.o.a.VideoQualityUpgrade` | 206 | 302 → `dn600309.us.archive.org` | 1197 | 1376 | 65536 | `video/mp4` | 826667813 | да | h264 / aac | нет |
| `mclintok_widescreen` | 206 | 302 → `dn720701.ca.archive.org` | 1507 | 1653 | 65536 | `video/mp4` | 1553674262 | да | h264 / aac | нет |
| `TheStranger_0` | 206 | 302 → `dn720004.ca.archive.org` | 4346 | 4492 | 65536 | `video/mp4` | 570456474 | да | h264 / aac | нет |
| `BeatTheDevil1953` | 206 | 302 → `dn711207.ca.archive.org` | 1090 | 1376 | 65536 | `video/mp4` | 558240727 | да | h264 / aac | нет |
| `humanbondage` | 206 | 302 → `dn711108.ca.archive.org` | 1535 | 1679 | 65536 | `video/mp4` | 515574647 | да | h264 / aac | нет |

Сводка по TTFB (n=22): min **1090 мс**, медиана **1507 мс**, max **15810 мс**.
Медианный TTFB ≈ 1.5 с; выбросы (CaseofSp1940 15.8 с, AboutBan1935 13.8 с, EatforHe1954 8.0 с, HealthYo1953 6.4 с,
HowtoGoP1954 4.8 с, TheStranger_0 4.3 с, CarnivalofSouls 3.2 с) — холодные соединения/занятые узлы
`dn79000x.ca.archive.org`, не ошибка. Повторные замеры на прогретом соединении, throughput и TTFF
(первый кадр) с реального клиента делать отдельно (задача движка F1); здесь — только TTFB заголовков.

**Range и редирект.** Все 22: `302` от `archive.org` (у оригинального ответа 302 — `Access-Control-Allow-Origin: *` во всех 22 случаях) → `206 Partial Content` от
`dn…ca.archive.org`/`dn…us.archive.org` → `Content-Type: video/mp4`, `Content-Range` с полным размером,
совпадающим с `size` из metadata API, тело начинается с ISO BMFF `ftyp`. `Accept-Ranges` в ответе 206
в ответах не наблюдался (сервер уже применил Range). Служебные поля `Server`/`Date` не записывались.

**CORS.** Итоговый CDN-ответ `dn….archive.org` в этом прогоне **не содержит** `Access-Control-Allow-Origin`
(ни у одного из 22; `None`). `archive.org/download` отвечает с `ACAO: *`. Вывод: для нативного
`<video src="https://archive.org/download/…">` (без `crossorigin`, без XHR/fetch/hls.js/MSE) браузер сам
идёт по 302 и получает 206 — это основной путь F0. Для `fetch`/MSE/прокси нужен F2-прокси на бэкенде,
который ходит за CDN с сервера. **`dn…archive.org` намеренно НЕ внесён в `permissions.network.hosts`**
манифеста (там только `archive.org`): allowlist не расширяем ради редиректов; если движок/прокси будет
ходить по редиректам, это будет отдельное явное правило «доверенные CDN-редиректы archive.org», а не
общий wildcard. Backend-клиент сейчас редиректы не следует — и это правильно.

### 6.2. Постеры

`GET https://archive.org/services/img/<identifier>` (выборка 6 из 22): `the-cuckoo-bird-1939` → **200**,
`image/jpeg; charset=UTF-8`, 8 775 Б; `DuckandC1951` → 200, 4 514 Б; `Night_Of_The_Living_Dead_raw_HD_WS` → 200,
7 221 Б; `his_girl_friday` → 200, 12 290 Б; `CarnivalofSouls` → 200, 4 616 Б; `The_General_Buster_Keaton` → 200,
9 633 Б. `ACAO` в этих ответах не было (None) — для `<img>` CORS не нужен. В манифесте
`map.poster=/identifier`, движок строит `https://archive.org/services/img/<id>` (см.
`sc-source-engine/src/declarative.rs`, `search_row`).

### 6.3. Поиск и каталог

| Строка | Запрос | Результат 22.12.2026 | Латентность |
|---|---|---|---|
| catalog | `identifier:(<22> ) AND mediatype:movies`, sort downloads desc | `numFound=22`, 22 документа, все в allowlist | ~1.5 с |
| search | + `AND title:({query})`, q=`cuckoo` | `numFound=1` → `the-cuckoo-bird-1939` (ACuckooInTheNest исключён allowlist'ом) | ~0.5 с |
| search | q=`night living` | `numFound=1` → `Night_Of_The_Living_Dead_raw_HD_WS` | ~0.6 с |
| search | q=`чаплин` | `numFound=0` (метаданные IA англоязычны) — честно пусто | ~0.6 с |

Сырые ответы — в `fixtures/advancedsearch_*.json`. Поиск по `title:(...)` использует экранирование
Lucene-спецсимволов в движке (`lucene_escape` в `declarative.rs`), `{query}` подставляется только внутрь
группы `title:(...)` после ` AND `. Инъекция вроде `x") OR identifier:(*)` остаётся текстом внутри группы.

## 7. Ограничения и что осталось для интеграции

1. **Enforcement allowlist на `resolve`.** Манифест (Lucene-фильтр) гарантирует, что в каталог/поиск
   попадают только 22 `identifier`. Но действие `resolve` принимает произвольный `{item_id}`:
   `POST /api/sources/resolve {"pluginId":"org.kadr.archive-public-domain","itemId":"plan-9-from-outer-space"}`
   вернёт прямой MP4 легального, но НЕ курируемого item, если движок не проверит allowlist.
   `sc-source-engine` (состояние на 17:45 UTC+1) `curation.json` не читает: `DeclarativeProvider::resolve/resolve_id` проверяет только политику URL. **Нужно на стороне движка/API:
   отклонять `resolve` для `item_id`, не входящих в идентификаторы строк манифеста с `identifier:(...)`
   (или читать `curation.json`), с ответом 404 `no_candidate`.** До этого считать allowlist обязательным
   к проверке на уровне вызова (KADR-API), а не доверять одному Lucene.
2. **Allowlist продублирован** в `kadr.plugin.json` (Lucene `identifier:(...)`) и в `curation.json`
   (`titles[].identifier`); синхронность проверяет `validate.py` (`curation identifiers == manifest catalog
   allowlist`). Машинный источник правды — `curation.json`; при изменении править оба и перезапускать
   `validate.py --self-test`.
3. **`health`** — ≤1 запрос (решает движок); в манифесте время ожидания 8000 мс на запрос.
4. **Лимит тела 2 МБ**: самый большой полный metadata-ответ среди курированных — `CarnivalofSouls` ≈ 0.6 МБ
   (98 файлов, с thumbnails); у `Night_Of_The_Living_Dead_raw_HD_WS` 302 файла, из них 288 thumbnail — полный
   ответ ≈ 112 КБ. Запас есть, но следить при росте числа файлов.
5. **CORS на CDN** — см. §6.1: нативный `<video>` ок; для MSE/прокси нужен F2-прокси (редирект на
   `dn….archive.org` с бэкенда потребует отдельного правила доверенных CDN-редиректов).
6. **Кодеки**: 3 из 22 выбранных файлов — MPEG-4 Part 2 в MP4-контейнере (`the-cuckoo-bird-1939`,
   `mclintok_widescreen`, `D.o.a.VideoQualityUpgrade`); в Chromium нужен H.264/VP9/AV1 или fallback.
   `take:1` отдаёт один лучший по высоте файл; альтернативные деривативы (H.264 640×480 для McLintock,
   если он есть под другим item, и т.п.) — предмет отдельного расширения `take>1` и выбора на стороне
   движка/пользователя.
7. **Правовая пометка**: для `the-cuckoo-bird-1939` и девяти Prelinger-учебников 1935–1955 гг. нет
   выписки Copyright Office; это осознанный риск курируемого MVP, зафиксированный в `curation.json`
   (`legal_basis_tag`, `legal_review.status`). Срок пересмотра — 2027-06-22; при жалобе — удалить item
   из `curation.json` и Lucene-списка, перевыпустить `curation.json`, прогнать `validate.py --self-test`.
8. **Не проверялось**: доступность из РФ (замер из ЕС), скорость/throughput, реальный TTFF первого
   кадра в браузере, поведение при снятии item (404 → `NotFound` реализован движком как честный отказ).
9. **`ACuckooInTheNest`** — кандидат на возврат в allowlist только после юридического ревью (вопрос
   территории и цепочки прав у British International Pictures). До этого — отказ.

## 8. Воспроизведение проверок

```powershell
# 1) строгая валидация манифеста хостом (v1 strict + аддитивные v2-поля действия)
target\plugin-host\debug\sc.exe plugin validate plugins\org.kadr.archive-public-domain\kadr.plugin.json --json
# 2) офлайн-пакет: манифест, курация (22), фикстуры (3 положительных, 2 отрицательных, synthetic magnet/DRM), self-test
python plugins\org.kadr.archive-public-domain\validate.py --self-test
# 3) живой Range-замер всех 22 (сеть к archive.org) и обновление fixtures/live_probe_results.json
python plugins\org.kadr.archive-public-domain\validate.py --live --live-out plugins\org.kadr.archive-public-domain\fixtures\live_probe_results.json
```

Ожидаемо: `exit=0`, `schema_version: 1`, `rows: 2`, `actions: 1`, `capabilities: 3`; офлайн ~320 проверок
без ошибок; живой — `checks passed: 437, failed: 0` (на момент замера).

## 9. Источники

- Internet Archive Metadata API: `https://archive.org/metadata/<identifier>` (по каждому из 22 — ссылки в `evidence[]`).
- Internet Archive Advanced Search: `https://archive.org/advancedsearch.php`; докум.: https://archive.org/help/aboutsearch.htm
- Internet Archive Rights FAQ: https://help.archive.org/help/rights/ ; Downloading guide: https://help.archive.org/help/downloading-a-basic-guide/
- Prelinger Archives FAQ (превоисточник владельца коллекции): https://www.panix.com/~footage/prelarch.html (ред. 27.05.2026)
- Wikipedia: https://en.wikipedia.org/wiki/List_of_films_in_the_public_domain_in_the_United_States ;
  https://en.wikipedia.org/wiki/Night_of_the_Living_Dead ; https://en.wikipedia.org/wiki/His_Girl_Friday ;
  https://en.wikipedia.org/wiki/Carnival_of_Souls ; https://en.wikipedia.org/wiki/Detour_(1945_film) ;
  https://en.wikipedia.org/wiki/The_General_(1926_film) ; https://en.wikipedia.org/wiki/McLintock! ;
  https://en.wikipedia.org/wiki/D.O.A._(1949_film) ; https://en.wikipedia.org/wiki/The_Stranger_(1946_film) ;
  https://en.wikipedia.org/wiki/Beat_the_Devil_(film) ; https://en.wikipedia.org/wiki/Of_Human_Bondage_(1934_film) ;
  https://en.wikipedia.org/wiki/Terrytoons ; https://en.wikipedia.org/wiki/Duck_and_Cover_(film) ;
  https://en.wikipedia.org/wiki/Prelinger_Archives
- U.S. Copyright Office, Works in Public Domain: https://www.copyright.gov/docs/domain.html
- F0-пример: [docs/plugins/examples/internet-archive/README.md](../plugins/examples/internet-archive/README.md) ;
  исследование источников: [docs/research/sources-2026.md](sources-2026.md) ;
  архитектура: [docs/plugins-architecture.md](../plugins-architecture.md) ; движок: [docs/sources-engine.md](../sources-engine.md).
