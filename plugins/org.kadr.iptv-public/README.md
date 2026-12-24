# KADR · ТВ-эфир: открытые официальные трансляции (пилот, выключен по умолчанию)

> task-58 · пакет `1.0.0-community.1` от 22.12.2026 · зона: `plugins/org.kadr.iptv-public/**`, `docs/research/iptv-allowlist.md`.
> Итог и доказательства: [docs/research/iptv-allowlist.md](../../docs/research/iptv-allowlist.md) · кратко: [report.md](report.md).

**Что это.** Узкий **experimental / community** пилот отдельной полки «ТВ-эфир» для KADR: 8 бесплатных линейных новостных потоков от 5 вещателей, которые сами публикуют их для свободного просмотра. Плагин **по умолчанию выключен**, **не является verified**, **не смешивается с VOD-каталогом, поиском по кинотеке и рекомендациями** и подключает только фиксированный allowlist каналов и хостов — никакого полного плейлиста iptv-org.

| | |
|---|---|
| id / версия | `org.kadr.iptv-public` · `1.0.0-community.1` (prerelease-суффикс = community-черновик, не ревьюился) |
| kinds / capabilities | `source-provider` · `catalog`, `search`, `resolve`, `stream` (для live-полки; `type: live-hls`) |
| source_kind | `official_api` — по решению лида от 22.12.2026: новый kind `live` в схему не добавляется, пилот оформляется по v3 как `source-provider` |
| манифест | `schema_version: 3`, `apiVersion: "1.0"`, по `schemas/plugins/plugin-manifest.v3.schema.json` |
| по умолчанию | **выключен** (`defaultEnabled: false`, community/disabled); только явное включение пользователем |
| регион проверки | `region_allowlist: ["DE"]` — машина, с которой выполнялись пробы; воспроизведение от региона не зависит (обхода гео нет) |
| хосты (9) | `dwamdstream102.akamaized.net`, `dwamdstream110.akamaized.net`, `dwamdstream104.akamaized.net`, `dwamdstream103.akamaized.net`, `live.france24.com`, `masterpl.hls.nhkworld.jp`, `media-tyo.hls.nhkworld.jp`, `linear901-oo-hls0-prd-gtm.delivery.skycdp.com`, `abc-news-dmd-streams-1.akamaized.net` |
| storage | KV 32 МБ (`quotaKb: 32768`) — под XMLTV-кэш и метаданные; видео не кэшируется |
| права | письменного разрешения на сторонний плеер нет ни у одного вещателя; у DW и ABC условия допускают личный некоммерческий просмотр; France 24 / Sky News — ToS не прочитаны полностью, NHK — частично. **Только локальный пилот до юрревью.** |

## Состав пакета

| Файл | Назначение |
|---|---|
| `kadr.plugin.json` | v3-манифест: `official_api`, 9 хостов, `configSchema` (`channel: "live"`, `epg_enabled: false`, `preferred_quality: "auto"`), лимиты, провенанс |
| `fixtures/channels.json` | 8 каналов пилота (вещатель, ISO, официальная страница, ToS, что разрешено, доказательство публикации, URL HLS, факты пробы, EPG-статус) + 15 кандидатов вне пилота с причиной + `verifiedHosts` + EPG-политика |
| `fixtures/live_probe.json` | Сырые пробы мастер-плейлистов (23 кандидата, `probedAt 2026-12-22T16:28:47Z`) |
| `fixtures/live_probe_deep.json` | Глубокие пробы: варианты, медиа-плейлист, первый сегмент Range 0–2047 (`probedAt 16:44:55Z`) |
| `fixtures/epg.sample.xml` | **Синтетический** XMLTV-пример для UI-тестов (не расписание вещателей!) |
| `tools/candidates.json` | 23 проверенных кандидата и откуда взят URL |
| `tools/probe_hls.py` | Живая проба HLS (обычный HTTPS GET, без обхода); `--deep` — до сегмента |
| `tools/build_channels.py` | Сборка `fixtures/channels.json` из проб + курированных метаданных |
| `validate.py` | Офлайн-проверки пакета (stdlib Python), включая модель allowlist и контракт ETag-кэша EPG |
| `report.md` | Короткий отчёт для лида |

```powershell
python plugins\org.kadr.iptv-public\validate.py            # exit 0/1, сеть не нужна
python plugins\org.kadr.iptv-public\tools\probe_hls.py --deep   # перепроверить потоки живьём (~8 мин)
python plugins\org.kadr.iptv-public\tools\build_channels.py      # пересобрать channels.json
python plugins\_registry\tools\policy_check.py --manifest plugins\org.kadr.iptv-public\kadr.plugin.json
```

## 1. Как работает

```text
Пользователь (явно включил плагин в настройках → предупреждение о правах и списке хостов)
        │
UI KADR, раздел «ТВ-эфир» (channel="live") — отдельная полка, НЕ VOD
        │  catalog: список 8 каналов из channels.json (allowlist)
        │  search: только по названию/стране/языку каналов пилота (не по кинотеке)
        ▼
source-engine (нужна поддержка v3 + live) ── resolve("kadr.dw-en"):
        { id, shelf:"live", name, broadcaster, iso, streamUrl:"https://…/master.m3u8",
          type:"live-hls", drm:false, requiresRecording:false, adBlock:false, geoBypass:false }
        │
live-плеер KADR (hls.js): грузит мастер → вариант (≤ preferred_quality) → сегменты напрямую у вещателя
        │
EPG-панель: xmltvUrl=null → «Программа передач недоступна» (в фикстуре UI-тест может взять epg.sample.xml)
```

**Правила, обязательные для движка и плеера:**

- **Allowlist каналов:** `kadr.dw-en`, `kadr.dw-ru`, `kadr.dw-es`, `kadr.dw-ar`, `kadr.france24-en`, `kadr.nhk-world`, `kadr.skynews`, `kadr.abc-au`. Любой другой id (`kadr.bbc-world`, `kadr.al-jazeera-en`, `kadr.trt-world`, `dw-en`, `KADR.DW-EN`, `live`, строки с `/../` и т.п.) → отказ. Канал нельзя добавить настройкой пользователя (в `configSchema` нет поля со списком каналов).
- **Allowlist хостов:** `permissions.network.hosts` = ровно 9 проверенных хостов = `fixtures/channels.json → verifiedHosts.all`. Мастер-запрос — только https на хост из этого списка, без userinfo и порта. Сегменты/медиа-плейлисты — только хосты из `verifiedHosts.segment` (подмножество; `masterpl.hls.nhkworld.jp` отдаёт мастер, сегменты идут с `media-tyo.hls.nhkworld.jp`). Никаких wildcard, IP-адресов, редиректов на сторонние домены: если вещатель начнёт редиректить на новый хост — это ошибка «хост вне allowlist», а не автоматическое следование.
- **Никаких обходов:** не подменяем `Referer`, `Origin`, `User-Agent`; не применяем прокси/VPN/смену региона; при 403/404/410/гео-блоке — понятная ошибка пользователю, без fallback-зеркал и без «поиска другого URL».
- **Реклама и брендирование:** не вырезаем, не блокируем, не перепаковываем; логотип и реклама вещателя остаются в кадре; не накладываем свои оверлеи на видеоконтент.
- **Запись запрещена:** `requiresRecording: false`; буфер hls.js — только технический буфер воспроизведения, не сохраняется на диск; никакой функции «записать эфир».
- **DRM:** только открытый HLS (`METHOD=NONE` либо отсутствие `#EXT-X-KEY`). Если вещатель включит шифрование (AES-128/SAMPLE-AES/DRM) — канал автоматически считается непригодным (`drm: false` → ошибка «поток защищён, не поддерживается»), обход запрещён.
- **Не смешивать с VOD:** собственный namespace id (`kadr.*` в полке `live`); записи не попадают в `titles`, общий поиск, «Продолжить просмотр», рекомендации и прогресс фильмов; отдельный роут/вкладка UI и отдельный live-компонент плеера. В `resolve` всегда `shelf: "live"`, `type: "live-hls"`.

## 2. Пилот: 5 вещателей, 8 потоков

| id | Канал | Вещатель | ISO | Максимум в пробе | Контейнер | Мастер TTFB, мс | Где опубликован URL |
|---|---|---|---|---|---|---|---|
| `kadr.dw-en` | DW English | DW (Deutsche Welle) | DE | 1920×1080 | MPEG-TS | 220 | HTML `dw.com/en/live-tv/channel-english` |
| `kadr.dw-ru` | DW на русском | DW | DE | 1920×1080 | MPEG-TS | 96 | HTML `dw.com/ru/live-tv/channel-russian` |
| `kadr.dw-es` | DW Español | DW | DE | 1920×1080 | MPEG-TS | 76 | HTML `dw.com/es/live-tv/channel-spanish` |
| `kadr.dw-ar` | DW عربية | DW | DE | 1920×1080 | MPEG-TS | 104 | HTML `dw.com/ar/live-tv/channel-arabic` |
| `kadr.france24-en` | France 24 English | France 24 (France Médias Monde) | FR | до 1080p (мастер — медиа-плейлист, варианты не перечисляет) | MPEG-TS | 103 | официальный домен `live.france24.com`; URL из индекса iptv-org |
| `kadr.nhk-world` | NHK WORLD-JAPAN | NHK | JP | 1920×1080 | fMP4 (`video/mp4`) | 79 | официальный домен `nhkworld.jp`; URL из индекса |
| `kadr.skynews` | Sky News (UK) | Sky UK | GB | 1920×1080 | MPEG-TS | 167 | HTML `news.sky.com/watch-live` |
| `kadr.abc-au` | ABC News Channel | ABC (Australia) | AU | 1280×720 | MPEG-TS | 447 | HTML `abc.net.au/news/newschannel/` → 302 на актуальный stream ID |

Подробности (точные URL, все варианты, кодеки, условия и цитаты) — `fixtures/channels.json` и `docs/research/iptv-allowlist.md`. В пробах: `GET` мастера → 200; глубокий проход → медиа-плейлист → `GET Range: bytes=0-2047` первого сегмента → `206`, `video/MP2T`/`video/mp4`, первые байты `0x47…` (TS) или `00000018…styp` (fMP4); шифрования нет.

**CORS (важно для браузерного плеера):** `Access-Control-Allow-Origin: *` есть у DW, France 24, Sky News, ABC AU. У NHK World-Japan заголовка `Access-Control-Allow-Origin` **нет** — hls.js с origin приложения KADR, скорее всего, не сможет загрузить плейлист/сегменты. Варианты: честное сообщение «поток не поддерживается в браузерном плеере», либо (если политика KADR допускает для live) собственный прокси хоста только для доменов `nhkworld.jp` из allowlist — без подмены Origin/Referer на стороне клиента. Решение — за архитектором; в пилот-минимуме NHK показывается с предупреждением.

## 3. Права: что именно разрешено (кратко)

| Вещатель | Условия | Что допускается / не допускается |
|---|---|---|
| DW | [General T&Cs](https://corporate.dw.com/en/general-terms-and-conditions/a-878547), [Using DW content](https://corporate.dw.com/en/free-use-of-dw-content/a-77069962) — прочитаны **[R]** | «strictly for private use»; иное использование, особенно коммерческое, — только с предварительного разрешения DW. «Private use is permitted» при частном, непубличном, некоммерческом использовании без изменений. Linking/embedding — только официальный embed с официального сайта/канала **[R]**. Прямого разрешения на воспроизведение HLS в стороннем клиенте нет. |
| ABC (AU) | [ABC Online Services Terms of Use §4](https://about.abc.net.au/terms-of-use/) — прочитано **[R]** | «personal, non-commercial use only»; нельзя воспроизводить, републиковать, адаптировать, ретранслировать без письменного разрешения ABC. Прямого разрешения на сторонний плеер нет. |
| NHK | [NHK Online Services Terms of Use](https://www3.nhk.or.jp/nhkworld/en/terms/) — прочитано выборочно **[R]** | Запреты (выдача себя за NHK и др.); разрешения на сторонний плеер не найдено. Статус условный. |
| France 24 | [Terms of use](https://www.france24.com/en/terms-of-use) — URL есть, текст с нашей сети не получен (HTTP 403) **[U]** | Не прочитано. Статус условный до юрревью. |
| Sky News | `sky.com/help/articles/terms-and-conditions` → 404; страница `news.sky.com/watch-live` только описывает плеер и содержит URL фида **[U]** | Условия не прочитаны. Статус условный до юрревью. |

**Итог:** «чистых» с письменным разрешением на сторонний плеер — **0**. Поэтому плагин не может иметь статус `verified`: `policy_check.py` для `official_api` требует `provenance.verified_hosts` из подписанной записи, и наш манифест без неё даёт ровно 9 ожидаемых ошибок «requires verified_hosts from the signed registry entry» (по числу хостов) и 0 ошибок JSON Schema. Для будущего ревьюера список хостов зафиксирован: `fixtures/channels.json → verifiedHosts.all` (9 хостов = `permissions.network.hosts`); при подстановке этого списка в `policy_check.manifest_policy_errors(..., verified_hosts=…)` — 0 ошибок (проверено `validate.py`).

**Не включено и почему** (полностью — в доке и `channels.json → candidates`): TRT World — отклонён (ToS запрещают использование контента сайта в личных/коммерческих целях без разрешения); Al Jazeera English `live-hls-web-aje.getaj.net` — отклонён (DNS не резолвится); рабочий `live-hls-apps-aje-fa.getaj.net` — вне пилота (страница не отдала m3u8 при заходе, ToS против передачи третьим лицам); Euronews — эфир на официальной странице идёт через сторонний Dailymotion-embed, ToS запрещают retransmission; DW Deutsch — официальная страница 404; Bloomberg EU/US и CBS News 24/7 — рекламные SSAI-цепочки/закрытые страницы; CGTN, Arirang, Al Arabiya — URL не подтверждён на официальной странице; France 24 FR/AR и NHK edge — дубликаты/другие фиды уже включённых вещателей.

**iptv-org:** не подключается ни целиком, ни частично как источник разрешений. `iptv-org/api/streams.json` (19 075 потоков) и `channels.json` (32 305 каналов) использованы только для поиска кандидатов; лицензия репозитория (CC0/Unlicense) распространяется на данные каталога, но **не на контент и не на потоки**. `iptv-org/epg` — набор grabber-скриптов для сторонних телегидов, не официальный EPG.

## 4. EPG: честное «недоступно», пока нет официального фида

- `epg_enabled: false` по умолчанию. В `channels.json` у всех 8 каналов `epg.xmltvUrl = null`, `status = "none"`.
- `fixtures/epg.sample.xml` — **синтетический** пример XMLTV (8 каналов с id = `xmltvId` как у пилота, условные программы 17:00–19:00 UTC 22.12.2026, 24 штуки). В шапке прямо написано: «SYNTHETIC XMLTV SAMPLE. NOT A REAL BROADCAST SCHEDULE». Использовать только для UI-тестов «сейчас/далее» и сопоставления каналов; в бою не показывать как расписание вещателей.
- Почему нет реального фида: официального XMLTV нет ни у одного из 5 вещателей. У iptv-org guides (180 621 запись) — сторонние телегиды. Независимый i.mjh.nz: `GET i.mjh.nz/nz/epg.xml` → 302 → `raw.githubusercontent.com/matthuisman/i.mjh.nz/master/nz/epg.xml` → 200, 13 280 736 Б, `Cache-Control: max-age=300`, `ETag: "d1e0db180c62c01967602e6368238d051ecf4c0f35f701aaceed6f6957a7ab7e"`; AU-фид — 18 317 334 Б, ETag `"3ad752ce653998403a2fa5b84b47aa21405836e6839f2123459b47046a4e3440"`. В реальных фидах у `mjh-dw-news`, `mjh-sky-news-fast`, `mjh-sbs-france24`, `mjh-sbs-euronews`, `mjh-bloomberg-tv` — **0 программ** (записи `channel` без `programme`); `If-None-Match` с их ETag вернул 200, не 304. Лицензия на перепубликацию не проверена. **Не подключаем.**
- **Контракт ETag/304-кэша для будущего официального фида** (эталон — `validate.py::merge_epg_cache`, `epg_request_headers`, `is_cache_fresh`):
  1. Первый GET без условных заголовков → `200` → в KV: `etag`, `last-modified`, `maxAge = min(Cache-Control max-age, 86400)` (по умолчанию 300), `fetchedAt`, `checkedAt`, сжатое тело (лимит 32 МБ).
  2. Повторный GET, когда `now - checkedAt >= min(maxAge, 1800)` → заголовки `If-None-Match: <etag>` и `If-Modified-Since: <last-modified>`.
  3. `304 Not Modified` → тело и `fetchedAt` не меняются, обновляются `checkedAt`, `etag`/`maxAge` из ответа; UI получает данные из KV (расход трафика — только заголовки).
  4. `200` → тело и метаданные заменяются целиком; устаревшие программы (> суток) отбрасываются при парсинге; `5xx`/таймаут → прошлый кэш сохраняется, добавляется `lastErrorStatus`, UI показывает данные с отметкой времени.
  5. `304` без предыдущего кэша → ошибка, не «пустое расписание».
  6. Сопоставление `programme/@channel` ↔ `xmltvId` из `channels.json` один к одному; неизвестные каналы игнорируются; время в XMLTV — UTC (`YYYYMMDDHHMMSS +0000`).

## 5. Что нужно от ядра и ревью (вне зоны плагина)

1. **Контракт с ядром (сверено с plugin-host-dev, 22.12.2026).** Ядро (`crates/sc-plugin-host::manifest_v3.rs`, тогда ещё в работе) читает манифест как есть, без правок с моей стороны: `kinds: ["source-provider"]`, `source_kind: "official_api"`, `capabilities: [catalog, search, resolve, stream]` (⊆ допустимых для `official_api`), 9 хостов из манифеста проходят generic-валидацию (не wildcard/IP/local). Возможности ядра для v3: `trust: "community"` (локальный пакет никогда не `verified`; подписанная запись реестра с `verified_hosts` — вне MVP), `runtime: "declarative"`, `executionMode: "none"` — **только регистрация и настройки; live-HLS ядро не исполняет и `resolve` не вызывает**. `configSchema` отдаётся в API как есть. Allowlist каналов (`kadr.*`) и `verified_hosts` ядро из пакета не читает — это ответственность плагина/будущего движка live-полки. Новый пакет стартует `disabled` (state.json). Ключевой пункт для продукта: пока ядро в режиме `executionMode: "none"`, этот плагин — только декларация каналов и настроек, воспроизведение эфира появится вместе с движком live-полки.
2. **Live-полка в UI и движке:** отдельный раздел «ТВ-эфир», отдельный live-плеер (hls.js, без перемотки), запрет записи; `resolve` возвращает `type: live-hls`; никакого попадания в VOD-поиск/рекомендации/прогресс.
3. **Живой плейлист-список:** `catalog`/`search` только по 8 каналам allowlist; новые каналы/хосты — только новой версией пакета после пробы и ревью.
4. **Юридический аудит** ToS France 24 и Sky News, полноценное прочтение NHK, запросы вещателям; до этого — только community/disabled, локальный режим. `verified_hosts` для записи в реестр — 9 хостов из `verifiedHosts.all`.

> **Сверка с ядром выполнена 22.12.2026 18:48–18:49 UTC.** `sc.exe plugin validate plugins/org.kadr.iptv-public/kadr.plugin.json --json` (пересобранный бинарь 18:48:49) → `"valid": true`, `schema_version: 3`, `kinds: ["source-provider"]`, `source_kind: "official_api"`, `capabilities: ["catalog","search","resolve","stream"]`, `hosts: 9`, `regions: ["DE"]`, `runtime: "declarative"`, `execution_mode: "none"`, `trust: "community"`, `prerelease: true`, `version: "1.0.0-community.1"`, exit 0. `cargo test -p sc-plugin-host -p sc-plugins --offline` → 38 passed, 0 failed, в т.ч. 7/7 `tests/v3.rs` (в них — реальные манифесты `org.kadr.youtube-official` и `org.kadr.iptv-public`: `valid && !enabled`, `PluginState::Disabled`, `Health::Unknown`, включение идемпотентно, `active_providers()` пуст).
5. **Повторные пробы** `tools/probe_hls.py --deep` по расписанию: URL France 24/ABC могут смениться (ABC отдаёт актуальный stream ID через 302), вещатель может включить шифрование или сменить условия.
