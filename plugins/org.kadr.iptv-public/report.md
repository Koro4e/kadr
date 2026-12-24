# KADR · public IPTV/EPG: отчёт по пилоту (task-58)

**Автор:** plugins-media-dev. **Дата проб и проверки:** 22.12.2026, замеры 16:28–16:45 UTC (машина в DE/EU). **Статус:** исследовательский opt-in пилот, **не verified**, по умолчанию выключен.

## Решение

**Включать IPTV в KADR как витрину — нет. Как узкий выключенный по умолчанию пилот «ТВ-эфир» — да, условно.**

1. **Живых открытых потоков много:** 23 кандидата проверены обычным HTTPS GET, 22 ответили `200` и отдали корректный HLS; у всех 22 подтверждён живой медиа-плейлист, у 21 из 22 — видеосегмент (`206 Partial Content`, `video/MP2T` или `video/mp4`; у ABC AU — после перехода по 302 на актуальный stream ID), без шифрования (`METHOD=NONE` / нет `#EXT-X-KEY`), без DRM, без подмены Referer/User-Agent и без обхода гео.
2. **Письменного разрешения на воспроизведение в стороннем плеере нет ни у одного вещателя.** У кого-то условия допускают только личный некоммерческий просмотр на их сервисе (DW, ABC), у кого-то текст не прочитан до конца (France 24 — HTTP 403 с нашей сети; Sky News — нужная страница условий 404; NHK — прочитано частично). По строгому критерию «есть явное письменное разрешение на сторонний плеер» — каналов **0**. Поэтому статус в реестре KADR не может быть `verified` (policy_check требует verified-запись с `provenance.verified_hosts`).
3. **Подтверждение «вещатель сам публикует поток на официальной странице»** есть у DW (4 языка: URL HLS буквально в HTML), Sky News (URL в HTML `news.sky.com/watch-live`), ABC News AU (URL в HTML `abc.net.au/news/newschannel/`), а также у Euronews (но там на странице — сторонний Dailymotion-embed, не собственный HLS) и TRT World (но ToS прямо не разрешает использование контента сайта). France 24 и NHK — официальные домены вещателей и официальные страницы живого эфира существуют, но URL потоков взяты из индекса iptv-org, потому что страницы не удалось прогнать в нашей среде (France 24 — 403 для curl и плеер не стартует в headless; NHK — `net::ERR_HTTP2_PROTOCOL_ERROR`). Bloomberg и CBS используют рекламные SSAI-вставки (DAI), URL для стороннего плеера нестабильны и не проверялись как пригодные.
4. **В пилот вошли 5 вещателей / 8 потоков / 4 языка:** DW English, DW на русском, DW Español, DW Arabic; France 24 English; NHK World-Japan; Sky News (UK); ABC News Australia. Все — 200 на мастере и 206 на сегменте 22.12.2026.
5. **EPG:** проверенных официальных XMLTV-фидов **0**. `iptv-org/epg` — это набор grabber-скриптов для сторонних телегидов (sky.com, guidatv.sky.it, aljazeera.com и т.п.), а не официальная программа вещателей и не лицензия на её перепубликацию. `i.mjh.nz` — независимый агрегатор; в реальных фидах NZ/AU у канала DW English записи `channel` есть, а программ `0`, у Sky News и France 24 — `0`. Поэтому `epg_enabled=false`, в UI — «Программа передач недоступна», а `fixtures/epg.sample.xml` — **синтетический** пример для тестов UI (это явно написано в шапке).
6. **Не подключать iptv-org списком.** Лицензия репозитория (CC0/Unlicense) покрывает только данные каталога, но не контент и не потоки; использовали `iptv-org/api` только как подсказку, каждый URL проверен живьём.

## Что лежит в `plugins/org.kadr.iptv-public/`

| Файл | Что внутри |
|---|---|
| [`kadr.plugin.json`](kadr.plugin.json) | v3-манифест: `kinds:["source-provider"]`, `capabilities:["catalog","search","resolve","stream"]`, `source_kind:"official_api"`, `version:"1.0.0-community.1"`, `region_allowlist:["DE"]`, `terms_url` DW, `permissions.network.hosts` = 9 проверенных хостов, `storage.kv:true, quotaKb:32768`, `configSchema` (`channel:"live"` фиксировано, `epg_enabled:false`, `preferred_quality:"auto"`), `limits`, 11 URL в `evidence_urls`. **Не verified**, `reviewed_by` — community draft. |
| [`tools/candidates.json`](tools/candidates.json) | 23 кандидата с URL и указанием, откуда URL (HTML официальной страницы или индекс). |
| [`tools/probe_hls.py`](tools/probe_hls.py) | HTTP-проба: мастер-плейлист → варианты → лучший вариант → медиа-плейлист → Range-GET 0–2047 первого сегмента. Без обхода, обычный User-Agent `KADR-IPTV-pilot/1.0`. |
| [`fixtures/live_probe.json`](fixtures/live_probe.json) | Первый проход (только мастер-плейлисты), `probedAt 16:28:47Z`. |
| [`fixtures/live_probe_deep.json`](fixtures/live_probe_deep.json) | Глубокий проход `16:44:55Z`: TTFB, варианты, шифрование, сегменты. |
| [`tools/build_channels.py`](tools/build_channels.py) → [`fixtures/channels.json`](fixtures/channels.json) | 8 каналов пилота с правами/условиями/доказательствами публикации/фактами пробы, 15 кандидатов вне пилота с причиной, `verifiedHosts` (для ревьюера), `epg`-политика. |
| [`fixtures/epg.sample.xml`](fixtures/epg.sample.xml) | Синтетический XMLTV для 8 каналов (id = `xmltvId`), явно помечен как нереальное расписание. |
| [`validate.py`](validate.py) | Офлайн-проверки пакета, allowlist-логика, контракт EPG-кэша (ETag/304), сверка фикстур и схемы. |
| [`README.md`](README.md) | Как работает, что нужно от хоста/ядра, ограничения. |

## Права: что именно разрешено (кратко; подробности и цитаты — в [`docs/research/iptv-allowlist.md`](../../docs/research/iptv-allowlist.md))

- **DW** — общественный международный вещатель ФРГ. Страница `dw.com/en/live-tv/channel-english` и др. (ES/AR/RU) отдают бесплатный линейный эфир; URL HLS в HTML. Условия: «content of this site is strictly for private use», «Private use is permitted» (непублично, некоммерчески, без изменений); linking/embedding разрешены только для официального embed. Прямого разрешения на сторонний плеер нет.
- **ABC News (AU)** — общественный вещатель Австралии. §4 ToS: «personal, non-commercial use only», без права воспроизводить/ретранслировать/адаптировать без письменного разрешения. Ссылка на бесплатный эфир — на `abc.net.au/news/newschannel/`, URL HLS в HTML. Прямого разрешения на сторонний плеер нет.
- **NHK World-Japan** — международный канал общественного вещателя Японии; поток с домена `nhkworld.jp`, бесплатный; ToS NHK Online Services прочитаны частично, разрешения на сторонний плеер не найдено. Нет CORS-заголовка → браузерный hls.js с другого origin может не получить ответ.
- **France 24 (France Médias Monde)** — ToS существуют, но с нашей сети текст не получен (403); первый хост HLS — собственный домен France 24. Статус до ревью — условный.
- **Sky News (UK)** — коммерческий бесплатный новостной эфир; URL fast-фида в HTML официальной страницы `news.sky.com/watch-live`; условия не прочитаны (страница, которую проверяли, 404). Статус до ревью — условный.

## Отбраковка и «вне пилота»

| Кандидат | Проба | Решение | Причина |
|---|---|---|---|
| TRT World | 200, 1440p, 206 | **отклонён** | `trtworld.com/terms`: контент «may not be used for commercial or personal purposes and without providing reference» — воспроизведение в стороннем клиенте не разрешено. |
| Al Jazeera English (URL из индекса) | DNS `11001`, нет ответа | **отклонён** | Нерабочий хост `live-hls-web-aje.getaj.net`. Рабочий вариант `live-hls-apps-aje-fa.getaj.net` (200, 1080p) — вне пилота: страница `aljazeera.com/live` при нашем заходе не отдала m3u8, ToS — личное некоммерческое использование, без письменного разрешения. |
| Euronews EN | 200, 720p | вне пилота | Официальная страница играет поток через сторонний Dailymotion-embed; собственный HLS на странице не подтверждён; ToS запрещают retransmission/redistribution. |
| DW Deutsch | 200, 1080p | отложен | Официальная страница `/de/live-tv/channel-german` отдала 404 — публикация на странице не подтверждена. |
| Bloomberg EU/US | 200, 720p | отложен | Мастер редиректит на сторонние CDN, реклама/DAI, страница 403 «Are you a robot?», ToS не читали. |
| CBS News 24/7 | 200, 1080p | отложен | Рекламная SSAI-цепочка (DAI/Google Ad Manager), ToS не читали. |
| CGTN, Arirang, Al Arabiya, Al Jazeera (рабочий), France 24 FR/AR, NHK edge TYO/OSA | 200 | отложены/дубли | URL не найден на официальной странице либо это другие языковые фиды/зеркала уже включённых вещателей; ждут ревью. |

## Рекомендации

1. **Пилот держать выключенным по умолчанию** (`enabled: false`, community-статус), в отдельной полке «ТВ-эфир» (`channel: "live"`), только по явному включению пользователем с показом списка хостов и предупреждения о правах.
2. **Не смешивать с VOD:** результаты `catalog/search/resolve` этого плагина не должны попадать в общую библиотеку, поиск по кинотеке, рекомендации, прогресс фильмов; собственный namespace id (`live:…` или `kadr.dw-en`), свой раздел UI, свой плеер live-HLS.
3. **До публичного релиза — юридическое ревью** и письменные запросы вещателям (или отказ от France 24/Sky News до прочтения их ToS). Без этого — только локальный экспериментальный режим.
4. **Держать фиксированный allowlist** каналов и хостов; не подтягивать плейлисты по URL из iptv-org. Изменение списка хостов/каналов = новая версия пакета и повторная проба.
5. **EPG не заявлять**, пока не появится официальный XMLTV-фид. Синтетический пример — только для UI-тестов.
6. **Новый kind `live` в схему не добавлять** (решение лида): пилот оформлен по v3 как `source-provider` + `source_kind: official_api`.

## Что осталось для кода (вне зоны плагина)

- **Ядро (`sc-plugins`, `sc-plugin-host`, `sc-cli`):** v3-поддержка в работе (`manifest_v3.rs`, plugin-host-dev, 22.12.2026). Сверка: манифест принимается без правок; ядро присваивает `trust: "community"`, `runtime: "declarative"`, `executionMode: "none"` — регистрация и настройки, live-HLS не исполняется, `configSchema` отдаётся как есть, allowlist каналов ядро не читает. Воспроизведение эфира — только после появления движка live-полки (вне MVP).
- **Реестр:** запись `official_api` допустима в подписанном индексе только с `trust: verified` и `provenance.verified_hosts` от ревьюера. Если ревью пройдёт, `verifiedHosts` для записи — 9 хостов из `fixtures/channels.json → verifiedHosts.all`.
- **Сетевой слой хоста:** запросы только к хостам из `permissions.network.hosts`; для NHK — либо проксирование/заголовки CORS средствами хоста (если политика KADR это допускает для live), либо честное сообщение «поток не поддерживает воспроизведение в браузере из этого приложения»; не подменять Origin/Referer.
- **UI:** отдельная вкладка «ТВ-эфир»; карточка канала с бейджем «Live» и страной; EPG-панель «сейчас/далее» с загрузкой из XMLTV, ETag/304, кэшем в KV; пустое состояние при отсутствии фида; при 403/404 от сегментов — понятная ошибка без обхода гео; реклама/брендирование вещателя не вырезаются; запись эфира запрещена.
- **Плеер:** live-HLS (hls.js) в отдельном компоненте live-плеера; без перемотки; при `preferred_quality` — ограничение `maxHeight` вариантов, выше опубликованных не поднимать.
- **Тест живых проб** — по расписанию (повторять `tools/probe_hls.py --deep`, сравнивать URL/статусы; URL France 24/ABC могут меняться).

## Сверка с ядром v3 (22.12.2026, 18:48–18:49 UTC)

- `sc.exe plugin validate plugins/org.kadr.iptv-public/kadr.plugin.json --json` → `valid: true`, exit 0 (детали: `README.md`, п. 5).
- `cargo test -p sc-plugin-host -p sc-plugins --offline` (CARGO_TARGET_DIR=`target\plugin-host`) → sc-plugin-host 6 unit + 15 manager + 7 v3, sc-plugins 5 + 3 + 1 doctest: **38 passed, 0 failed**; `tests/v3.rs` грузит наши реальные манифесты YouTube и IPTV, проверяет `valid=true`, `disabled`, `Health::Unknown`, `trust=community`, `executionMode=none`, идемпотентность enable/disable, пустой `active_providers()` для v3.
- Расхождений с ядром нет; содержимое манифестов структурно не менялось — только уточнена проза (`description.properties.channels`, `comments`), чтобы соответствовать фактическому контракту ядра (регистрация и настройки; каналы и `verified_hosts` ядро не читает).

## Как воспроизвести

```powershell
python plugins\org.kadr.iptv-public\tools\probe_hls.py --deep            # живые пробы (сеть), ~8 мин на 23 кандидата
python plugins\org.kadr.iptv-public\tools\build_channels.py             # пересобрать fixtures/channels.json из проб
python plugins\org.kadr.iptv-public\validate.py                         # офлайн-проверки пакета (сеть не нужна)
python plugins\_registry\tools\policy_check.py --manifest plugins\org.kadr.iptv-public\kadr.plugin.json   # ожидаемо FAIL только по verified_hosts
```
