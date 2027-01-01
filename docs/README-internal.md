# KADR — частная кинотека (Superpuper Cinema)

**KADR** — домашний медиацентр для старого ноутбука, подключённого к телевизору: локальная
библиотека фильмов и сериалов, свой тихий киноинтерфейс, воспроизведение в браузере и никаких
торрентов. Проект состоит из двух частей:

- **`sc.exe`** — Rust-бэкенд (workspace `crates/sc-*`): CLI, SQLite-библиотека, скан папок,
  метаданные TMDB, субтитры, прогресс, HTTP API и раздача одного файла `ui/dist/index.html`.
- **KADR** — браузерный фронтенд (React 19 + Vite 7 + Tailwind 4), собирается в **один
  самодостаточный файл** `ui/dist/index.html`. Его раздаёт `sc serve` только на loopback
  `127.0.0.1`; наружу сервер не слушает и CORS не отдаёт.

Это **работающее приложение для браузера, Android WebView и ТВ-приставок** (не нативное
окно libmpv): видео декодирует `<video>` браузера/WebView. С 1.6.13 Android-приложение умеет
работать самостоятельным хостом KADR на телефоне; интерфейс с 1.6.14 — **Aperture**
(см. корневой [README](../README.md) и [ui/README.md](../ui/README.md)). Нативный UI (Slint,
fallback egui) и встроенный плеер libmpv остаются возможной целью следующих версий, см.
[docs/project-context.md](project-context.md). Этот файл — исторический дневник разработки;
актуальные версии и статусы — в `README.md`, `android/README.md` и `docs/android-host.md`.

## Правила проекта

- **Только легальные источники.** Локальные файлы из папок пользователя, прямые
  пользовательские HTTPS/HLS-потоки, Jellyfin, LAN HTTP.
- **Никаких торрентов и P2P:** ни magnet-ссылок, ни трекеров, ни TorrServer/Lampac-подобных
  прокси и парсеров, ни встроенных пиратских каталогов.
- **Никакого обхода DRM** (Widevine/PlayReady) и офлайн-кэширования потоков. Официальные сервисы
  не встраиваются в наш плеер: для них предусмотрен только слой «где смотреть официально»
  (данные провайдеров JustWatch через TMDB с обязательной атрибуцией).
- **Плагины — только декларативный JSON-манифест** без исполняемого кода; JS/Lua/WASM-рантайма и
  загрузки чужого кода в процесс хоста нет.
- **Сервер — локальный:** слушает только `127.0.0.1`, меняющие запросы принимает только с
  loopback `Host`/`Origin` (или без них), не отдаёт абсолютные пути к файлам, URL потоков и секреты.
- Границы источников меняются только явным решением владельца проекта. Подробнее —
  [docs/project-context.md](docs/project-context.md), [docs/ideas.md](docs/ideas.md).

## Актуальное состояние (22.12, финальный деплой: бэкенд 19:33:29 / фронт 19:39:49)

| Что | Факт |
| --- | --- |
| Прод-бэкенд `:8788` | `target\debug\sc.exe` — **сборка 19:33:29, 25 349 120 Б** (размер тот же, что у 19:17:16; пересобрана с фиксом `hls.rs`, в финале 19:33:29 не менялась: при переписывании `EXT-X-MAP`/`EXT-X-KEY`/`EXT-X-MEDIA` с `URI="…"` в кавычках хвостовые атрибуты (`,BYTERANGE="719@0"`) больше не приклеиваются к URI — раньше в прокси-URL попадало `p=pluginId,BYTERANGE="…"` и запрос падал 403 `host_not_allowed`/`fragLoadError`; новый тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate` в `crates/sc-source-engine/src/hls.rs`, 27 033 Б, 19:33:22, 576 строк; отдельного прогона тестов в доках нет). `:8788`/`:8794` перезапущены в 19:39:52 (PID 48204/54464); `/api/health` на 19:40:38 → `ok:true`, 54 тайтла / 0 файлов, `remote.enabled:false`, uptime 47 с. Отличия от 18:59:48: **фикс trickplay** (`crates/sc-services/src/timeline.rs`, `timeline_api.rs` — 19:14:50), правки `bookmarks.rs` (19:10), `calendar_api.rs`/`server.rs` (19:07), `enrichment.rs` (19:02), **фикс HLS-rewrite в `hls.rs`** (19:33:22). Содержимое волны 19:00: **прокси/HLS/probe** (`proxy_api.rs`: `/api/proxy`, `/api/sources/probe`; `resolve` → `proxyUrl`/`sid`/`direct`; HLS-переписывание, AES-128-ключи через прокси, DRM → 422 policy_violation), **`schema_version 3` плагинов** (`crates/sc-plugin-host/src/manifest_v3/`), **календарь премьер** (`calendar_api.rs`: `/api/calendar`, `/api/calendar/refresh`, `/api/titles/{id}/airing`; миграция v5 `airing_schedule`), **timeline** (`timeline_api.rs`: `/api/play/{id}/timeline` — главы/сегменты intro/recap/credits, trickplay-спрайты ffmpeg), **закладки** (`bookmarks_api.rs`: `/api/titles/{id}/bookmarks`; миграция v4 `bookmarks`), настройка `calendar_reminders` в `/api/settings`. Схема БД — **`user_version 5`** (таблицы `watchlist`, `personal_rating`, `collections`, `collection_items`, `tags`, `title_tags`, `bookmarks`, `airing_schedule`). Предшественники вечера: 19:17:16 (25 349 120 Б — фикс trickplay), 18:59:48 (25 343 488 Б — первый деплой волны), 18:17:09 (23 339 520 Б — инвалидация кэша каталога после `/api/library/scan`), 17:55:58 (allowlist Archive), 17:44:10 (mojibake-фикс). |
| Прод-фронт | `ui/dist/index.html` от 22.12 **19:39:49**, **1 974 842 Б** (gzip **660.07 kB** по сводке лида — локально `gzip -6` даёт 658.36 kB; `tsc` 0; `:8788` отдаёт файл побайтно — sha256 сверен 19:40, served bytes = dist bytes 1 974 842), **20 CSS-слоёв**. Последним в `main.tsx` (803 Б, 30 строк, 19:36:45) импортируется **`visual.css`** — обновлённый слой task-76 (14 771 Б, 216 строк, 19:37:26; в промежуточной сборке 19:24:36 было 8345 Б): `@media (prefers-reduced-transparency: reduce)` снимает `backdrop-filter` у OSD-панелей плеера, у поповеров/модалок (`.tr-backdrop`, `.tr-lb-backdrop`, `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.match-layer`, `.ob-layer`, `.remote-layer`, `.shortcuts-layer`, `.sheet-layer`, `.menu-select-list`, `.cal-note-detail` и др.) и у мелких «стеклянных» бейджей (`.pcard-tag`, `.tcard-tag`, `.scard-episode`, `.srail-badge`, `.kadr-hooks`, `.kadr-stats` и др. — становятся плотными чипами `#101014`), `@media (prefers-contrast: more)` — контраст подписей и рамок OSD/«Программы вечера»/boot-карточек; **статичные скелетоны**: `.ep-skeleton` и `.cal-skel span` больше не крутят бесконечный shimmer, а получают `background:#131316; animation:none!important` (единый язык с `.skel-art`/`.skel-card`); **boot/recovery-экраны** («Каталог пока пуст», «Бэкенд недоступен», «Загружаем кинотеатр») переведены на язык `.empty-panel` — `.boot-screen` padding 20px, `.boot-card` width 100% (не выходит за вьюпорт на 390), заголовок Prata `var(--display-3)`, нейтральный графит без янтарной ауры, кнопки 46px/r8/13px, `.boot-scan`/`.boot-refresh`/`.scan-error`/`.scan-ok`. В бандле 19:39:49 подтверждено: `prefers-reduced-transparency` 3, `prefers-contrast` 3, `backdrop-filter:none` 12, `boot-screen` 5, `boot-card` 39, `boot-mark` 4, `boot-scan` 12, `scan-error` 9, `.ep-skeleton` 11, `.cal-skel span` 4, `background:#131316` 5, `animation:none!important` 14, `tr-backdrop` 6, `menu-select-list` 7, `pcard-tag` 9, `srail-badge` 4, `kadr-stats` 51. **Шкала заголовков `--display-1..4` (task-72)** — токены в `index.css` (73 039 Б, 2617 строк, 19:21:20; в бандле: `--display-1` 14, `--display-2` 15, `--display-3` 12, `--display-4` 7, `--display-1-ls` 6, `--display-3-ls` 5): `--display-1: clamp(40px, 3.9vw, 60px)` (hero главной, H1 деталки), `--display-2: clamp(34px, 3.3vw, 46px)` (заголовки страниц/разделов), `--display-3: clamp(23px, 1.95vw, 30px)` (заголовки рядов, шиты, «Фолиант»), `--display-4: clamp(18px, 1.05vw, 19px)` (имена «Программы вечера»), letter-spacing `-0.02em/-0.015em/-0.01em/0`; мобильные ступени теми же токенами: ≤980 `--display-1: clamp(36px, 5.4vw, 48px)`, `--display-4: 17px`; ≤640 `--display-1: clamp(32px, 8.6vw, 40px)`, `--display-2: clamp(28px, 7.8vw, 34px)`, `--display-4: 16px`; ≤380 `--display-4: 15px`. **Фикс task-86 (русская дата в бейдже «Новая серия» на деталке, с 19:27:54):** `CalendarNote` получил проп `ru` (`<CalendarNote airing={…} t={t} today={calendarToday} ru={ru} />` в `App.tsx`), дата следующего эпизода форматируется `formatAirDate(day, ru, today)` → «22 декабря, вт · сегодня» / «… · завтра» в русском UI вместо «Tue, 22 Dec · today» (в бандле «· сегодня» 1, «· завтра» 1, `ru-RU` 4, `airing-note` 1). **Фикс task-87 (закрыт, с 19:33:49):** баннер «Следующая серия» `.kadr-next` больше не перекрывает трек перемотки и не перехватывает клики — нижний отступ из `--pe-next-bottom` = `player.bottom − seekTrack.top + 10px` (пересчёт в `useLayoutEffect` + `ResizeObserver`/`resize`/rAF), корень баннера `pointer-events:none`, кликабельны только `.kadr-next-actions`/`.kadr-next-btn` (`pointer-events:auto`), фокус при показе — на «Смотреть сейчас», при отмене/закрытии — обратно на Play/Pause, Space/Enter на кнопках баннера — нативный клик без перехвата глобальным toggle; `motion.ts` (117 строк, 5938 Б, 19:32:32) — `runViewTransition(..., {shared:"back"})`: класс `kadr-vt-share-back` на время обратного shared-перехода (постер деталки → полка). В бандле 19:39:49 подтверждено: `--pe-next-bottom` 3, `.player .kadr-next` 6, `kadr-next-actions` 6, `kadr-next-btn` 16, `kadr-vt-share-back` 2, `kadr-vt-share` 4. В финальном бандле — всё из волны 19:00, включая то, чего не было в промежуточной сборке 18:59:05 (1 324 830 Б): **календарь «Расписание»** (`CalendarSection`/`CalendarToast`/`CalendarNote`, `/api/calendar`, `/api/calendar/refresh`, `/api/titles/{id}/airing`, `calendar_reminders`), **HLS-плеер на hls.js** (`OnlinePlayback.tsx`: `mountOnlinePlayback(video, stream, opts)` — `import Hls from "hls.js"`, версия 1.7.5 в бандле; `attachMedia`, `loadSource`, `enableWorker`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `/api/sources/probe`, `autoLevelCapping`, `startLevel` по `MANIFEST_PARSED`, восстановление `NETWORK`→`startLoad()`, `MEDIA`→`recoverMediaError()`/`swapAudioCodec()`, failover на резервный HLS-кандидат с сохранением `currentTime`, события метрик → `POST /api/sources/metrics`, `useOnlineDiagnostics`; `setManualLevel(index|null)` — ручной уровень/авто (`-1`), при `video.canPlayType("application/vnd.apple.mpegurl")` — нативный HLS `engine:"native"`; `SourcesPanel` для `hls` отдаёт поток в плеер, для `dash` — «DASH пока не поддерживается»), **VT-shared** (task-75: `kadr-vt-share` 4 в бандле), фикс trickplay. Также: «Для гиков» (`PlayerHooks`: статистика `Shift+I`, A–B, закладки), `PlayerTimeline`, hero-мета (task-73; `hero-meta` 26), прогресс-бар карточек с ARIA (task-74; `pcard-progress` 16, `progressbar` 5), P3-фиксы коллекций и детский PIN-гейт (`KidsSettingsGate`; `kids-gate` 31), `plugins-api.ts` (v3-плагины, `proxyUrl`, `sid`, `direct`, `probeSourceCandidate`), `HomeView`/`BrowseView`/`DetailView`; в бандле также `kadr-hooks` 91, `trickplay` 11, `/timeline` 1, `/bookmarks` 3, `ab-chip`/`kadr-ab` 21, `hlsLevel`/`hlsAuto` 17, `proxyUrl` 10, `chapter` 45, `bufferAhead` 6, `kadr-reduced-motion` 64, `hls.js` 19 вхождений (строка «hls.js version 1.7.5» 1), `attachMedia` 13, `loadSource` 13. Адаптивный HLS в проде не проверялся — включён только Archive (MP4, играет 0 → 10.1 с, duration 305 с); HLS-прокси проверен на фикстуре Apple BipBop (24 варианта). |
| Плагины (живой `:8788`, 19:18) | `GET /api/plugins` → 200 `count:4` — **все четыре `valid:true`** после поддержки `schema_version 3` в ядре (`manifest_v3`): `org.kadr.archive-public-domain` (schema 1) — `enabled:true, state:"enabled", health:"ok"`; `org.kadr.iptv-public` (schema 3, `source-provider/official_api`, community-prerelease) — `enabled:false, valid:true, state:"disabled", health:"unknown"`; `org.kadr.watch-availability.tmdb` (schema 3, `availability_only`) — `disabled/unknown/valid`; `org.kadr.youtube.official` (schema 3, `official_embed`) — `disabled/unknown/valid`. Идентификаторы v3-плагинов в списке — с точками, папки — `plugins/org.kadr.*`. Сканируются `SC_PLUGINS_DIR`, `<data_dir>/plugins`, `./plugins`; исполнения кода/WASM/sidecar нет — только реестр, валидация, вкл/выкл (`state.json`), логи, health-заглушка. По умолчанию все `disabled`. |
| Онлайн-источники и прокси (живой `:8788`, 19:00–19:18) | `GET /api/sources/providers` → 200 `available:true`, `providers:[org.kadr.archive-public-domain v1.0.0, capabilities catalog/search/stream, hosts ["archive.org"]]`, `maxItemsPerProvider:8`. `POST /api/sources/search {"q":"cuckoo"}` → `The Cuckoo Bird (1939)`, mp4 640×480; `POST /api/sources/resolve` → для MP4 `playUrl` = прямой `https://archive.org/download/...` (`direct:true`), плюс `proxyUrl`, `sid`, `candidates[i].proxyUrl`; для **HLS** `playUrl` = `/api/proxy?u=<base64url>&sid=<candidate_id>&p=<pluginId>` (`direct:false`), фронт с 19:39:49 играет его через hls.js в текущем `<video>` (attachMedia). **Прокси (task-53, F2):** `GET/HEAD/OPTIONS /api/proxy` — сессии `sid` TTL 30 мин (≤ 512), allowlist хостов плагина ∪ глобальный + правило `archive.org → dnNNN.archive.org`, DNS-проверка каждого хопа, редиректы вручную ≤ 5, private/loopback/link-local запрещены; HLS-плейлисты переписываются на прокси, `EXT-X-KEY` только NONE/AES-128, DRM → 422 `policy_violation`; Range/206/HEAD, потоковое тело; только безопасные заголовки; CORS для loopback-origin; кэш VOD/master 30 с, live 1 с, субтитры 20 мин; ≤ 16 соединений (503 `too_many_connections`); без параметров → 400 `bad_request`. `POST /api/sources/probe {candidate_id}` → `{ok, protocol, ttfb_ms, rtt_ms, throughput_kbps, variants, height, width, bitrate_kbps, cached, error, candidate_id}` (Prober: HLS-варианты, Range 512 КиБ для MP4/WebM/DASH, cap 1500 мс, кэш 300/45 с; неизвестная сессия → 404 `unknown_session`). `GET/POST /api/sources/metrics` — как раньше (фронт шлёт события hls.js: manifest_parsed, first_frame, frag_loaded, level_switched, downshift, stalled, failover, playback_ended). Включён один провайдер (Archive). **Живой онлайн-плеер Archive (18:05–18:15):** `currentTime` 0 → 10.1 с, `duration` 305 с. `SC_SOURCES_DEV_LOOPBACK=1` — только dev. |
| Живой API: проверено вживую (19:00–19:04, 19:18, 19:28, 19:34 и 19:40, read-only) | `/api/health` → `ok:true`, 54/0, `metadata.available:true (tmdb)`, `remote.enabled:false` (19:18: uptime 39 с; после перезапуска 19:39:52: 19:39:59 — uptime 5 с, 19:40:38 — uptime 47 с; бэкенд 19:33:29, на 19:40 отдаётся dist 19:39:49); `/api/plugins` → 4 (archive enabled/ok; iptv-public, watch-availability.tmdb, youtube.official — `valid:true, disabled, unknown`); `/api/sources/providers` → `available:true`, 1; `/api/calendar` → `{ok:true, available:true, from:"2026-12-22", to:"2027-01-21", today:"2026-12-22", days:[], items:[], total:0, upcoming_titles:18}`; `/api/titles/local-title:6733d5f6c52cf890/bookmarks` → `{items:[], title_id, total:0}`; `/api/titles/local-title:6733d5f6c52cf890/airing` → `{available:true, has_new_episode:false, is_favorite:true, is_started:true, kind:"series", next_episode:null, on_the_air:false, status:"Ended", tracked:true, upcoming:[], today:"2026-12-22"}`; `/api/play/nonexistent/timeline` → 404 `{"error":"media source not found"}`; `/api/proxy` без параметров → 400 `{"error":"bad_request","ok":false,"reason":"query parameters 'u' and 'sid' are required"}` + CORS-заголовки; `/api/collections` → `{collections:[], total:0}`, `/api/watchlist` → `{ids:[], items:[], total:0}`, `/api/ratings` → `{items:[], total:0}`, `/api/tags` → `{tags:[]}`; `/api/export` → `kadr.backup.v2`, settings 17 полей с `calendar_reminders:false` (bookmarks в бэкап v2 не входят — 12 ключей); БД `user_version 5`, `bookmarks` 0, `airing_schedule` 18. Ранее в 17:32–18:17: `/api/home/rails` → `next_up(3)`; `POST /api/mood/pick` (4 кандидата); `POST /api/mood/random`; `/api/titles/…/media` (трейлер `5syIzEKuef0`, 4 видео, 8+8 кадров); `/api/people/6384` (Киану Ривз, 50 работ, 2 в библиотеке); `/api/search?q=…` → 404 (глобального поиска нет). |
| Тесты (волна 18:59–19:39; прогон на сборке 18:59:48; для 19:33:29 отдельной сводки нет — в `hls.rs` регресс-тест на кавычки/`BYTERANGE`; фронт 19:39:49 — `tsc` 0 по сводке лида) | **sc-cli — 121 passed, 0 failed** (лог `ui/showcase/design-review/lead/cli-tests-1900c.log`: `test result: ok. 121 passed`; предыдущий прогон `cli-tests-1900b.log` был 120 passed, 1 failed — перед фиксом); **sc-source-engine — 74** (lib 41 + hub 13 + scorer_and_policy 9 + declarative_http 11; `crates/sc-source-engine/report.md`, task-53); **sc-store — 19**; **sc-subtitles — 37**. `sc-plugin-host` — **22** (6 unit + 15 manager + 1 v3; после v3 в `report.md` §6 зафиксировано 37 вместе с `sc-plugins`: 5 unit + 3 action_extensions + 1 doctest + 7 v3 в `tests/v3.rs` → sc-plugin-host 6+15+7=28, sc-plugins 8; на 18:59 в сводке лида указано 22 — цифра до v3-тестов, уточнить при следующем полном прогоне); **sc-metadata — 23** (не перепроверялось). Сводной цифры `cargo test --workspace` в доках нет. История: 106 (17:55), 54→74 (source-engine), 22/8, 14→19 (store). Smoke-ошибок на 18:59 нет (`smoke errors []` по сводке лида). |
| Плеер (финальный бандл 19:39:49, слой `visual.css`; живая проверка Archive 18:05–18:15) | Всё прежнее: автопереход, сохранение прогресса (`fetch PUT keepalive`), `#skipIntro` (сериал, `skip_intro=true`, первые 90 с), «Убрать из Продолжить», `PlayerParams` (скорость/качество/аудио/субтитры), `SubtitleMenu` с бейджами SDH/CC/AD и синхронизацией ±100 мс, `TranscriptPanel` с локальным поиском, задержка субтитров ±5000 мс, холодный deep-link (task-33b 25/25). **Новое:** панель «Статистика воспроизведения» (`Shift+I`: разрешение, кадры/дропы, буфер вперёд/назад, TTFB, HLS-уровень/битрейт/режим auto|manual — читает `video.hls` или `window.__kadrHls`), **A–B-повтор** (`ab-chip` в OSD: отметить A/B, сброс; защита от зацикливания), **закладки** (`Shift+K` добавить на текущем времени, панель списка, удаление; `GET/POST /api/titles/{id}/bookmarks`, `DELETE …/{bookmark_id}`), **timeline** (`PlayerTimeline`: главы на дорожке, пузырёк-подсказка с trickplay-спрайтом или таймкодом, полоса буфера, HUD-название главы; `GET /api/play/{id}/timeline`; при `pending` — опрос до 12 раз), при 404 старого бэкенда — пустые данные. **HLS-плеер (в финальном бандле 19:39:49):** `OnlinePlayback.tsx` (`mountOnlinePlayback`, `import Hls from "hls.js"` v1.7.5, 1073 строки) — для `protocol === "hls"` `SourcesPanel` отдаёт в плеер полный resolve-объект (`playUrl` прокси, `failover`-кандидаты, `startLevel`, `sid`); `App.tsx` монтирует `<video>` без `src` и создаёт hls.js-сессию (`attachMedia`, `loadSource(playUrl)`, `enableWorker`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `POST /api/sources/probe` или fallback, буферы 30/120 с / 60 МБ / backBuffer 30 с, `autoLevelCapping` по экрану, `startLevel` по `MANIFEST_PARSED`); ошибки `NETWORK` → `startLoad()` с backoff, `MEDIA` → `recoverMediaError()`/`swapAudioCodec()`, повторная фатальная — failover на следующий HLS-кандидат (`failover` из `candidates[].proxyUrl`) с сохранением `currentTime`; события (manifest_parsed, first_frame, frag_loaded, level_switched, downshift, stalled, failover, playback_ended) → `POST /api/sources/metrics`; OSD-плашка и диагностика (`useOnlineDiagnostics`, `PlaybackSnapshot.engine: "hls.js"|"native"|"none"`); `setManualLevel(index|null)` — ручной уровень/авто (`hls.currentLevel = -1`); если `video.canPlayType("application/vnd.apple.mpegurl")` непустой — `engine:"native"` (поток играет сам `<video>`, без hls.js). Для `dash` — «DASH пока не поддерживается» с показом ссылки; прямой MP4/WebM идёт прежним путём `src=playUrl` (Archive играет: 0→10.1 с). Адаптивный HLS в проде не проверялся — включён только Archive (MP4); бэкенд прокси и hls.js-интеграция проверены авторами на фикстурах. |
| LAN-пульт (UI + backend) | Backend: `remote.rs` + `remote_page.html`, по умолчанию **выключен** (`SC_REMOTE_ENABLED=1` включает LAN-слушатель на `SC_REMOTE_PORT`, по умолчанию 8790). На проде `:8788` — `remote.enabled:false`, поэтому панель «Пульт» показывает «Пульт выключен на сервере». Фронт хоста готов: кнопка «Пульт» в футере дровера → `.remote-panel` (код привязки, устройства, «Отвязать»), `src/remote.ts` (`useRemoteEnabled`, `useLanRemoteBridge` → `POST /api/remote/state` с текущим тайтлом/позицией, long-poll `/api/remote/commands`); на QA (биндж 17:03:32/17:23:32, бандл 17:13:30, `SC_REMOTE_ENABLED=1` на `:8795`/`:8797`) подтверждено: привязка телефона по коду, синхронизация названия/времени, пауза/играть/+10 с с телефона меняют `<video>` на хосте, Esc → idle, отвязка устройства. В v1 привязки в памяти (рестарт = перепривязка), каталог/файлы на LAN не отдаются. Уточнения task-78 (17:01): неверные типы в `POST /api/remote/state` → 400, `405 + Allow` на LAN-точках вместо 404, `total` = число команд в ответе, `timeout_ms` клампится к 30000. |
| Watchlist, оценки, коллекции, теги | **Watchlist** (`task-60`): `GET /api/watchlist` → `{ids, items:[{title_id, added_at, title?, rating?, watched?}], total}` (порядок `added_at DESC`); `PUT /api/watchlist/{title_id}` идемпотентно добавляет → `{ok, entry, title_id, added_at, in_watchlist:true}` (404 неизвестный тайтл); `DELETE` идемпотентно убирает (`removed`), не трогает избранное/оценки/прогресс. **Оценки** (`GET /api/ratings` — список `{title_id, rating, watched, updated_at}`; `GET/PUT/DELETE /api/ratings/{title_id}`; `PUT` частичный `{rating?: 1..10|null, watched?: bool}`, кривая оценка → 422, неизвестный тайтл → 404). В UI: «Смотреть позже» (вкладка в «Моё» + кнопка на карточках/деталке), «Ваша оценка от 1 до 10», «Смотрел». **Финальные фиксы (17:55–17:59):** фокус клавиатуры на звёздах оценки в `WatchlistUi` (стрелки/Home/End/цифры 1–10); свежесть коллекций — событие `kadr:collections-changed` + повторный `GET /api/collections` при возврате фокуса/вкладки (изменения из деталки видны в «Моих полках» без перезагрузки; в бандле `kadr:collections-changed` ×3). **Прод-состояние на 18:01 (read-only):** watchlist 0, ratings 0, collections 0, tags 0 — тестовые записи удалены; favorites 3; прогресс прежний. Хранится в БД (`watchlist`, `personal_rating`), попадает в `kadr.backup.v2` (`watchlist`, `personal_ratings`); старый `kadr.backup.v1` импортируется. **Коллекции** (`task-63`): `GET /api/collections` → `{ok, collections:[{id, name, description?, title_ids, count, created_at, updated_at}], total}`; `POST /api/collections {name, description?}` → 201 `{ok, collection}`; `GET /api/collections/{id}` → `{ok, collection, items:[полные Title], missing_ids}`; `PATCH {name?, description?}` (null очищает описание); `DELETE` → `{ok, deleted}`; `PUT /api/collections/{id}/items/{title_id}` → `{ok, added, collection}`; `DELETE …/items/{title_id}` → `{ok, removed, collection}`. **Теги**: `GET /api/tags` → `{ok, tags:[{…, count}]}`; `GET /api/titles/{id}/tags` → `{ok, title_id, tags}` (404 неизвестный тайтл); `PUT /api/titles/{id}/tags {tags:["семья",…]}` — полная замена, нормализация trim+lower. Коллекции/теги входят в `kadr.backup.v2` (`collections`, `tags`, `title_tags`), старые бэкапы без них импортируются. В UI: «Свои полки» в «Моё», кнопка «В коллекцию» в деталке, блок тегов `TitleTagsBlock`. |
| Умные полки и mood | `GET /api/home/rails` (task-61): локальная эвристика по прогрессу/эпизодам/библиотеке (`sc_core::build_smart_rails`), без сети; возможные `id`: `next_up` («Следующая серия»), `finish` («Досмотреть»), `start` («Начать» — сериалы в локальной библиотеке), `revisit` («Пересмотреть» после `SMART_RAIL_REVISIT_AFTER_DAYS`); пустые полки не отдаются, `rails:[]` при отсутствии сигналов. Старые `/api/bootstrap.continue` и `/api/progress/continue` не изменены. **Mood** (`task-64`, `mood_api.rs`): полностью локально, без AI/сети — `POST /api/mood/pick {mood?, duration_max_min?, with_whom?, include_watched?, exclude?}` → до 5 кандидатов `candidates/items:[{title_id, reason, why, score, title}]`, `matched`, `relaxed` (какие критерии ослабили), `message`; `mood`: лёгкое/серьёзное/страшное/смешное/романтика/научная фантастика (+англ. алиасы), `with_whom`: один/вдвоём/семья, `duration_max_min`: 15..600, `include_watched` по умолчанию false; неизвестные значения → 400. `POST /api/mood/random {exclude?, favorites_only?}` → `{ok, title_id, title, item, reset, message}` — случайный тайтл без немедленных повторов (если все показаны — `reset:true`), пустая библиотека/избранное → `title:null` с сообщением. В UI: `MoodDialog` («Что посмотреть вечером» / «Случайный фильм»). |
| Трейлеры, кадры, актёры | `GET /api/titles/{id}/media` (task-62): `{ok, available, provider:"tmdb"|null, reason, trailer, videos:[{key, site, type, name, official, language, published_at}], images:{backdrops, posters}, cast:[{name, character, tmdb_id}]}`; лучший трейлер выбирается на сервере (официальный YouTube Trailer, язык ru/en, иначе неофициальный ru/en с `official:false`), кэш 10 мин; проблемы провайдера → 200 `available:false` + `reason` (`demo_mode`/`missing_credential`/`not_matched`/`provider_error`); 404 — неизвестный тайтл. `GET /api/people/{person_id}`: `{ok, available, provider, reason, tmdb_id, name, biography, profile, filmography:[{tmdb_id, kind, title, year, character, poster, rating, library_title_id}], in_library, attribution}`; кэш 7 дней, `in_library` пересчитывается; нечисловой id → 400, ненайденный → 200 `available:false, reason:"not_found"`. В UI: `TrailerModal`/`TrailerGallery` (трейлер через YouTube-embed `https://www.youtube.com/embed/{key}` и ссылка «Открыть на YouTube», галерея кадров), `PeopleSheet` (биография и фильмография с отметкой «в библиотеке»). |
| Субтитры | Типы дорожек (`sc-subtitles::classify_subtitle_type`, поле `type` в ответе `/api/play/{source_id}/subtitles`): `subtitles` (обычные), `captions` (SDH/CC — для слабослышащих), `descriptions` (AD — аудиодескрипция/тифлокомментарий); бейдж `SDH`/`CC`/`AD`; `sdh`-флаг сохранён. Классификатор консервативный (по меткам `SDH`, `CC`, `AD`, «для слабослышащих», «тифлокомментарий» и т.п., не по названию фильма). Новый маршрут `GET /api/play/{source_id}/subtitles/{track_id}/search?q=…&limit=…` (поиск по тексту дорожки на сервере, для sidecar и `cached:<hash>`): 200 `{source_id, track_id, q, total, items:[{start_ms, end_ms, text}]}`, регистронезависимо с `ё→е`, `q` ≤ 200 символов (400), `limit` по умолчанию 100, максимум 500; 404 — неизвестный source/track, 422 — битая дорожка. В UI: `SubtitleMenu` (список дорожек с бейджами типов и синхронизацией), `TranscriptPanel` — панель текста субтитров с локальным поиском по репликам (`ё = е`, без учёта регистра; серверный маршрут `…/search` для автоматизации/удалённых клиентов, веб-панель фильтрует уже полученный WebVTT сама). OpenSubtitles (внешний поиск/скачивание) по-прежнему opt-in API без UI. |
| Оценки/теги в API-таблице | Полная таблица маршрутов — ниже («HTTP API сервера»). Отдельного `GET /api/search` нет; `GET /api/titles/{id}/media`, `/api/people/{id}`, `/api/home/rails`, `/api/mood/*`, `/api/watchlist*`, `/api/ratings*`, `/api/collections*`, `/api/tags`, `/api/titles/{id}/tags`, `/api/plugins*`, `/api/sources/*` добавлены в 17:00–17:44. |
| Новые крейты | `sc-plugin-host` (host плагинов: строгий парсер `kadr.plugin.json` v2, `PluginManager`: сканирование `SC_PLUGINS_DIR` / `<data>/plugins` + `./plugins`, enable/disable с `state.json`, кольцевые логи `RingLog`, health-заглушка; без исполнения кода, без WASM/sidecar) и `sc-source-engine` (движок онлайн-источников: `SourceProvider`, `DeclarativeProvider` поверх манифестов v1/v1.1, `Hub` с бюджетом времени/отменой/кэшем, `Policy` (http/https, allowlist хостов, без кредов в URL), скоринг кандидатов, `EngineMetrics`/`playback-metrics.json`). `sc-plugins` расширен аддитивно (v1.1: `url_template`, `url_select`, `file_name_pointer`, `width_pointer`). Дизайн-документы: [`docs/plugins-architecture.md`](docs/plugins-architecture.md), [`docs/sources-engine.md`](docs/sources-engine.md); ADR `docs/adr/0002-plugin-provenance-trust.md`, `0003-watch-availability-contract.md`; примеры в `plugins/` (`org.kadr.archive-public-domain`, `_registry/`). |
| Здоровье/данные | Прод `:8788` — 54 тайтла / 0 файлов, все 54 привязаны к TMDB (666 эпизодов; бэкапы `data\superpupercinema.db.bak-20261222-1556-pre-enrich`, `…-1633-postcrash`). QA-инстансы: `:8794` (плеер, `qa-player/test.db`), `:8793` (dev, LAN на 8796), `:8795` (QA `remote.db`, LAN на 8797). Мутирующие проверки — только на QA-копиях; на `:8788` в 17:32–17:45 выполнялись read-only GET и два POST mood (без записи в БД). |
| В работе / не сделано | **task-87 закрыт в бандле 19:39:49** (баннер «Следующая серия» `.kadr-next` — над треком по `--pe-next-bottom`, `pointer-events:none` у корня, кликабельны только кнопки действий, фокус на «Смотреть сейчас»/возврат на Play-Pause; см. «Прод-фронт»). Открытый P3-хвост из `ux/verify.md` (в этой сборке не перепроверялся): `.kadr-hooks` на 390 px шире экрана (горизонтальный скролл ~195 px до Stats/Bookmarks, кнопки 36 px); впрочем слой `visual.css` теперь делает `.kadr-hooks` плотным чипом при reduced-transparency — на ширину это не влияет. Плагины v3 (`org.kadr.iptv-public`, `org.kadr.watch-availability.tmdb`, `org.kadr.youtube.official`) валидны, но выключены и не исполняются: нет рантайма/WASM/sidecar, только декларативные манифесты и контракты embed/availability. Онлайн-источники: включён один (Archive, MP4); **HLS-плеер на hls.js в бандле 19:39:49 есть**, но в проде HLS-кандидатов нет — прокси проверен на фикстуре Apple BipBop; **фикс `hls.rs` 19:33:22** (кавычки/`BYTERANGE` в `EXT-X-MAP`/`EXT-X-KEY`) не даёт приклеивать хвостовые атрибуты к прокси-URL; живой HLS в браузере на `:8788` не проверялся; DASH не поддерживается. **Закладки (`bookmarks`) и календарь в `kadr.backup.v2` не входят** — известное ограничение (экспорт: 12 ключей: `favorites, progress, settings, search_history, watchlist, personal_ratings, collections, tags, title_tags` + `schema, app, exported_at`). Timeline/trickplay: спрайты генерирует ffmpeg по требованию (`pending` → опрос → `ready`, фикс 19:14:50); без ffmpeg — `unavailable`; эвристический звуковой детектор интро (`detected`) — задел. Календарь: `days/items` пусты на боевой БД (`upcoming_titles:18`), `POST /api/calendar/refresh` на `:8788` не гонялся. LAN-пульт на проде выключен (`SC_REMOTE_ENABLED=1` не задан, `remote.enabled:false`). OpenSubtitles в UI нет; серверные фильтры `/api/catalog` UI не использует; `App.tsx` 9029 строк (19:36:37; 447 664 Б) — рефакторинг в планах. |

## Быстрый старт (Windows)

Нужны Rust 1.80+ (с Cargo) и Node.js с npm. Команды выполняются из корня репозитория
(`D:\superpupercinema`) в PowerShell.

```powershell
# 1. Собрать бэкенд: отладочный бинарь target\debug\sc.exe
cargo build -p sc-cli

# 2. Собрать продовый фронтенд в один файл ui\dist\index.html (зависимости ставятся один раз)
cd ui
npm ci
npm run build
cd ..

# 3. Запустить сервер и открыть http://127.0.0.1:8788
.\target\debug\sc.exe serve --port 8788 --db data\superpupercinema.db --ui ui\dist\index.html
```

Порт по умолчанию у `sc serve` — `8787`, у лаунчера `run.ps1` — `8788`. База по умолчанию —
`data\superpupercinema.db` относительно текущего каталога (её можно задать `--db`, `SC_DB` или
`SC_DATA_DIR`); если файла нет, он будет создан. `--ui` указывает на собранный бандл; без
указания берётся `ui/dist/index.html`.

> В PowerShell `sc` — встроенный алиас `Set-Content`, поэтому вызывайте `.\target\debug\sc.exe`,
> `sc.exe` или `cargo run -p sc-cli -- …`.

Альтернатива — лаунчер `run.ps1`: он сам проверит порт, при необходимости соберёт бэкенд и UI,
запустит `sc serve` в фоне, дождётся `/api/health`, покажет URL и PID и откроет браузер.

```powershell
.\run.ps1 -NoBrowser                               # порт 8788, БД data\superpupercinema.db
.\run.ps1 -MediaPath "D:\Movies" -Port 8788 -NoBrowser   # + сразу просканировать папку
```

### Первый запуск и наполнение библиотеки

1. Откройте <http://127.0.0.1:8788>. В рабочей базе сейчас только метакаталог (54 тайтла без
   файлов), поэтому при нажатии «Смотреть» на афише откроется лист источника с подсказкой
   `library_empty` и кнопкой «Добавить папку»; также в футере Главной есть **«Добавить фильмы»**,
   а в Настройках — форма «Добавить папку» (если каталог пуст вовсе, hero сам предложит
   «Добавить папку»).
2. Укажите путь к папке с фильмами в **Настройки → Добавить папку → Сканировать** (Enter в поле
   запускает скан) или запустите `.\run.ps1 -MediaPath "D:\Movies"`. Также подходит
   `POST /api/library/scan` с телом `{ "path": "D:\\Movies" }`.
3. Скан индексирует видеофайлы, создаёт тайтлы и серии, привязывает к ним файлы и (если задан
   ключ TMDB) подтягивает метаданные. Подробности — в разделах «Что умеет сейчас» и «Скан папок».

### Режим разработки фронтенда

```powershell
# Vite dev-сервер на http://127.0.0.1:5180 (strictPort), горячая перезагрузка,
# /api проксируется на запущенный бэкенд http://127.0.0.1:8788
cd ui
npx vite --config vite.dev.config.ts
```

`npm run dev` в `ui` пользуется обычным `vite.config.ts`: это другой dev-сервер (порт Vite по
умолчанию), который проксирует `/api` на `127.0.0.1:8787`. Для работы с бэкендом на 8788
используйте именно `vite.dev.config.ts`. Лаборатория прототипов `ui/src/lab` исключена из
`tsconfig.json` и в прод-сборку не входит. Перед проверкой правок полезно прогнать
`cd ui; npx tsc --noEmit` и `npm run build`.

### Лаунчер `run.ps1`

| Параметр | По умолчанию | Назначение |
| --- | --- | --- |
| `-Port` | `8788` | Порт на `127.0.0.1` (1–65535). |
| `-MediaPath <папка>` | нет | После старта вызвать `POST /api/library/scan` для этой папки и напечатать итог импорта. Для нескольких папок используйте скан из интерфейса. |
| `-DbPath <файл>` | `data\superpupercinema.db` | Файл SQLite. Относительный путь считается от корня репозитория; отсутствующий каталог создаётся. |
| `-NoBrowser` | выкл. | Не открывать браузер после запуска. |
| `-NoBuild` | выкл. | Не собирать: использовать существующие бинарник и бандл. Если они устарели, скрипт предупредит; если отсутствуют — завершится с ошибкой. |
| `-StartupTimeoutSeconds` | `30` | Сколько секунд ждать `/api/health` (5–300). |

Как ведёт себя лаунчер:

- Занятый порт (включая другой экземпляр `sc.exe`) — ошибка с кодом выхода 1; лаунчер печатает,
  что ничего не остановлено, и предлагает соседний порт. Чужие процессы он не останавливает.
- Без `-NoBuild` бэкенд собирается через `cargo build -p sc-cli`, если `target\debug\sc.exe`
  отсутствует или старше `Cargo.toml`/`Cargo.lock`/исходников `crates` (`.rs`, `.toml`); UI
  собирается через `npm run build` в `ui`, если `ui\dist\index.html` отсутствует или старше
  файлов `ui` (`src`, `public`, конфиги). Это проверка по времени изменения, без инкрементального
  анализа зависимостей.
- `npm ci` лаунчер не запускает: без `ui\node_modules` он завершится с подсказкой установить
  зависимости вручную.
- Логи сервера пишутся в `%TEMP%\superpupercinema-run-<порт>-<время>.out.log` и `.err.log`.
- Сервер запускается в фоне; PID в выводе — это PID процесса `sc.exe`. Остановить его:
  `Stop-Process -Id <PID>`. Если `-MediaPath` упал, лаунчер останавливает запущенный им сервер.
- Лаунчер работает в Windows PowerShell 5.1 и новее. В `serve --demo` он не запускается.

### Демо-библиотека (сид)

Для показа и проверки плеера есть скрипт
[`ui/showcase/real-audit/demo-media/seed_legal_library.py`](ui/showcase/real-audit/demo-media/seed_legal_library.py).
Он наполняет указанную SQLite-базу легальной демо-библиотекой: **17 фильмов в общественном
достоянии** (Kodi NFO в `demo-media/nfo`, импорт через настоящий `sc.exe import-nfo`, постеры —
hot-link на Wikimedia Commons), **4 вымышленных сериала KADR Originals** (20 эпизодов,
вставляются напрямую в SQLite — CLI не умеет импортировать сериалы из NFO) и **37 синтетических
роликов** ffmpeg (`1280×720`, H.264 + AAC, по умолчанию 360 с: анимированный градиент, титр и
тон; реальные фильмы не скачиваются). Затем `sc.exe scan` индексирует ролики, скрипт привязывает
их к тайтлам, добавляет 6 записей «Избранное» и 6 точек «Продолжить просмотр». Нужны Python 3 и
`ffmpeg` в `PATH`; пишет в боевую базу, поэтому сначала сделайте копию файла БД.

```powershell
# из корня репозитория; бэкенд уже собран (--sc по умолчанию target\debug\sc.exe)
Copy-Item data\superpupercinema.db "data\superpupercinema.db.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
python ui\showcase\real-audit\demo-media\seed_legal_library.py --db data\superpupercinema.db --jobs 8
```

- Существующие тайтлы сид не удаляет и не дублирует: в засеянной с нуля базе получается
  **75 тайтлов** (54 из метакаталога + 21 демо) и **37 файлов** в `library_files`; 54 старых
  остаются без файлов.
- Полезные ключи: `--clip-seconds 120` (короче и быстрее, но тогда точки «Продолжить просмотр»
  не покажутся: просмотр считает хвост < 300 с уже просмотренным), `--media-dir <папка>`,
  `--sc <путь к sc.exe>`, `--jobs N`, `--force` (перекодировать существующие ролики),
  `--no-progress`, `--no-favorites`, `--poster-base <URL>` (локальные копии постеров вместо
  Wikimedia), `--dry-run`. Повторный запуск не перекодирует уже существующие mp4.
- После сида можно привязать метакаталог к TMDB: `POST /api/library/metadata` (идемпотентно).
- **Статус на вечер 22.12.2026:** рабочий прогон сида в `data\superpupercinema.db` был прерван и
  отменён решением пользователя, база откатана из бэкапа `bak-20261222-145223` — в ней снова
  54 тайтла и 0 файлов, сгенерированные демо-ролики удалены. Для проверки плеера есть отдельный
  тестовый инстанс `:8794` с двумя свободными CC-роликами (Big Buck Bunny, Sintel Trailer) в
  `ui/showcase/design-review/qa-player/test.db`; рабочая база и `:8788` не затронуты. Хронология — в
  [`ui/showcase/design-review/ops/report.md`](ui/showcase/design-review/ops/report.md).

## Архитектура

```
┌──────────────────────────── браузер (127.0.0.1:8788) ────────────────────────────┐
│  KADR UI: ui/dist/index.html (один файл; исходники ui/src/*.tsx, *.css)          │
│  Главная · Фильмы/Сериалы · Деталка · Поиск · Моё · Настройки · Плеер <video>     │
└───────────────────────────────┬──────────────────────────────────────────────────┘
             JSON /api/*       │ fetch, Range-запросы видео и WebVTT-дорожек
                               ▼
┌────────────────────── sc.exe serve (crates/sc-cli/src/server.rs) ────────────────┐
│ axum-роутер: маршруты /api/* + статика бандла; только 127.0.0.1, без CORS;        │
│ origin_guard (Host/Origin), лимит тела 64 КБ, кэш каталога 60 с, кэш discover 5 мин │
└───────┬───────────────────────────────┬──────────────────────────────┬───────────┘
        ▼                               ▼                              ▼
 sc-services                      sc-metadata (TMDB v3, NFO)       sc-sources
 CatalogService, SourceService    опционально: SC_TMDB_KEY/TOKEN  скан папок, URL-политика,
        │                                                          Jellyfin-клиент
        ▼                               ▼
 sc-store (SQLite, rusqlite bundled, WAL, одна Mutex<Connection>, schema v1)
 titles · episodes · library_files · favorites · progress · settings · search_history
 source_health · subtitle_cache
        ▲
 sc-subtitles: SRT/VTT/ASS → WebVTT (экранирование), кодировки, sidecar, кэш, клиент OpenSubtitles
 sc-core: доменные типы, политика прогресса (15 с / 90 % / 300 с), настройки, CatalogQuery, URL-политика
 sc-plugins: строгая валидация JSON-манифеста плагина (только данные, без рантайма)
```

### Ящики (crates)

| Ящик | Назначение |
| --- | --- |
| `sc-core` | Доменные типы (`Title`, `Episode`, `WatchProgress`, `AppSettings`, `CatalogQuery`), правила прогресса, политика URL. Не знает о UI, сети и SQLite. |
| `sc-plugins` | Валидация декларативных JSON-манифестов плагинов v1; с 17:18 — аддитивные v1.1-поля действий (`url_template`, `url_select`, `file_name_pointer`, `width_pointer`); рантайма и исполняемого кода нет. |
| `sc-plugin-host` | **Новый (17:09); v3 с 18:5x.** Хост плагинов: строгий парсер `kadr.plugin.json` v2 (`schema_version: 2`, hard deny для `script/exec/drm/torrent/p2p/filesystem/eval`, `magnet:`/`torrent:`), с вечера — **`manifest_v3`** (`schema_version: 3`: kinds `source-provider/availability/embed/metadata/subtitles/filter/integration/ui-extension`, capabilities v3, провенанс `source_kind`/`rights_basis`/`region_allowlist`/`reviewed_at`, `permissions{network,storage,secrets}`, `configSchema`, `limits`; политика `SOURCE_KIND_POLICY`: `public_domain`, `official_embed`, `official_api`, `own_server`, `availability_only`; MAJOR≥0 и prerelease разрешены, размер ≤ 512 КиБ), `PluginManager` (скан `SC_PLUGINS_DIR` / `<data>/plugins` + `./plugins`, `list/get/enable/disable/rescan/health`, `state.json`), `RingLog` (200 записей + JSONL-файл ≤ 64 КиБ), health-заглушка. WASM/sidecar не исполняются. |
| `sc-source-engine` | **Новый (17:11); F2 с 18:44–18:53.** Движок онлайн-источников: `SourceProvider`/`ProviderError`, `DeclarativeProvider` поверх манифестов v1/v1.1, `Hub` (поиск по провайдерам с дедлайнами и отменой, кэш, нормализация кандидатов), `Policy` (только http/https, без кредов, allowlist хостов плагина ∪ глобальный; `SC_SOURCES_DEV_LOOPBACK=1` — только для dev), `scorer`, `EngineMetrics`. **Новое (task-53):** `upstream.rs` (`UpstreamPolicy`, DNS-проверка каждого хопа, ручной follow ≤ 5, SSRF-защита), `hls.rs` (`rewrite_hls`: варианты, `EXT-X-MEDIA`, `EXT-X-MAP`, `EXT-X-KEY` только NONE/AES-128, лимит 4 МиБ), `probe.rs` (`Prober`: TTFB/throughput/variants, Range 512 КиБ, cap 1500 мс, кэш 300/45 с), `cache.rs` (`TtlCache`), `subtitles.rs` (SRT→VTT). Тесты 74. |
| `sc-store` | SQLite-хранилище (**`user_version 5`**): каталог, файлы библиотеки, эпизоды, прогресс, избранное, настройки, история поиска, здоровье источников, кэш субтитров; с 17:07–17:13 — `watchlist`, `personal_rating`, `collections`, `collection_items`, `tags`, `title_tags`; с 18:3x–18:5x — **`bookmarks`** (миграция v4) и **`airing_schedule`** (миграция v5, кэш расписания премьер). Тесты 19. |
| `sc-metadata` | TMDB v3 (поиск, детали, сезоны, рекомендации, discover, watch providers, с 17:1x — `videos/images` для `/media` и `combined_credits` для персон; с 18:59 — расписания эфира `airing`/`air_date` для календаря), парсер NFO. |
| `sc-subtitles` | SRT/VTT/ASS → WebVTT, кодировки (UTF-8/BOM, UTF-16, CP1251, CP1252), sidecar-поиск, кэш, клиент OpenSubtitles; с 17:12 — `classify_subtitle_type` (`subtitles`/`captions`(SDH/CC)/`descriptions`(AD)) и `search_cues` (поиск по тексту с `ё→е`). |
| `sc-sources` | `LocalLibrarySource` (рекурсивный скан, `SxxExx`/`1x02`, год), `ManualStreamSource` (HTTP/HLS с политикой URL), `JellyfinClient`. |
| `sc-services` | `CatalogService` (строгое обогащение TMDB, локальные «похожие»), `SourceService` (кандидаты, health, circuit breaker). |
| `sc-cli` | Бинарь `sc`: команды CLI и HTTP-сервер `serve` (axum, `server.rs`); HTTP-модули `collections_api.rs`, `mood_api.rs`, `watchlist_api.rs`, `rails_api.rs`, `trailers_api.rs`, `plugins_api.rs`, `sources_api.rs`, `subtitles_api.rs`, **`proxy_api.rs`**, **`calendar_api.rs`**, **`timeline_api.rs`**, **`bookmarks_api.rs`** (18:39–18:57), `remote.rs` + `remote_page.html`. |

Полный отчёт бэкенд-аудита — [`ui/showcase/design-review/backend/report.md`](ui/showcase/design-review/backend/report.md).

### Фронтенд (`ui/src`)

- `App.tsx` — состояние приложения, загрузка данных через `/api/*`, hash-маршруты
  (`pushState`/`popstate`, `hashchange`), диспетчер клавиатуры (`applyContentArrow`), «Дымка»
  (меню), шиты «Выбор источника»/«Настройки», плеер и OSD.
- `motion.ts` (с 22.12, 15:16; в проде с 15:27) — runtime Motion 2026 для View Transitions API:
  `motionAllowed()` (есть API, не reduced-motion, не ручной класс `kadr-reduced-motion`, вкладка
  видима), `manualReducedMotion()`, `runViewTransition(update)` → `{ started, finished }`
  (класс `kadr-vt` на `<html>` на время перехода, счётчик вложенности, снятие по `finished.finally`,
  безопасный fallback), hero-кроссфейд в `HomeView` (`.hero-ghost`/`.hero-frame`), fade вкладок
  `.dv-body`, OSD-анимации через `transform: scaleX/scaleY`. Стили — в конце `redesign.css`
  («Motion 2026»), глобальный `prefers-reduced-motion` отключает всё.
- `useDelayedFlag.ts` (с 16:12) — `useDelayedFlag(active, delay = 150)`: `true` только если `active`
  держится дольше `delay`; при снятии сбрасывается сразу в том же рендере. Применяется для
  скелетонов поиска (`showSearchSkeleton`) и серий (`showEpisodesSkeleton`) — быстрый ответ без
  мигания, медленный (> 150 мс) — скелетон с `kadr-skel-in 160ms`, reduced-motion — без анимации.
  **Хуки вызываются безусловно до ранних `return`** (после инцидента 16:08–16:17, см. changelog).
- `components/MatchDialog.tsx` (с 16:26) — модалка «Уточнить метаданные»: вкладки «По названию»
  (`GET /api/discover/search`, поля название/тип/год/язык, список кандидатов с постером и
  описанием) и «По номеру TMDB» (ручной ввод id с явным выбором movie/tv); текущее совпадение
  (`external_ids.tmdb`), `PATCH /api/titles/{id}/match`, показ ошибок (`not_found`,
  `kind_mismatch`, `missing_credential`, `provider_error`), `role=dialog aria-modal`, `Tab`-цикл.
- `components/Onboarding.tsx` — первый запуск (3 шага, «Пропустить», `localStorage["kadr.onboarded"]`).
- **Новое в волне 17:05–17:40** (в финальном бандле 17:59:22): `components/WatchlistUi.tsx`/`WatchlistShelf.tsx`/`Watchlist.tsx` («Смотреть позже», «Ваша оценка от 1 до 10», «Смотрел»; `watchlistFetch`, `apiSetWatchlist`, `apiPutRating`), `components/PluginsView.tsx` + `plugins-api.ts` (экран «Плагины» `#/plugins`: список, статус/валидность/health, вкл/выкл, логи, rescan, вкладка/панель онлайн-источников — `SourcesPanel.tsx`, `POST /api/sources/search|resolve`, `metrics`), `components/Rails.tsx` (умные полки `GET /api/home/rails` на Главной: «Продолжить/Следующая серия», «Досмотреть», «Начать», «Пересмотреть»), `components/MoodPicker.tsx` (`MoodDialog`: 6 настроений, компания, длительность → `POST /api/mood/pick`, «Случайный фильм» → `/api/mood/random`), `components/CollectionsPanel.tsx` + `CollectionsDetail.tsx` + `collectionsApi.ts` («Свои полки», создание/переименование/удаление, «В коллекцию», теги `TitleTagsBlock`), `components/TrailerModal.tsx` + `TrailerGallery.tsx` + `TrailerMedia.ts` (трейлер/кадры, `GET /api/titles/{id}/media`), `components/PeopleSheet.tsx` (персона: `GET /api/people/{id}`), `components/KidsPinDialog.tsx` + `KidsModeBlocked.tsx` + `KidsSettingsSection.tsx` + `kidsPolicy.ts` (детский режим: PIN родителя, «Только детское», блокировка недоступного), `components/RemotePairing.tsx` + `remote.ts` (LAN-пульт хоста: статус, код привязки, устройства, отвязка, публикация состояния, приём команд), `components/PlayerParams.tsx` (меню плеера: скорость/качество/аудио/субтитры), `components/SubtitleMenu.tsx` + `subtitleUtils.ts` (список дорожек с бейджами SDH/CC/AD и синхронизация ±100 мс), `components/TranscriptPanel.tsx` (панель текста/поиск), `components/Kids*`; слои `watchlist.css`, `plugins.css`, `trailers.css`, `kids.css`, `collections.css`, `rails.css`, `player-extras.css`, `subtitles.css`, `polish.css`.

- **Новое в волне 18:40–19:37 (всё в финальном бандле 19:39:49):** `OnlinePlayback.tsx` (`mountOnlinePlayback`, `import Hls from "hls.js"` 1.7.5: `attachMedia`, `loadSource`, `enableWorker`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `/api/sources/probe`, `autoLevelCapping`, `startLevel` по `MANIFEST_PARSED`, восстановление `NETWORK`/`MEDIA`, `swapAudioCodec`, failover по `stream.failover` (кандидаты из `candidates[].proxyUrl`) с сохранением `currentTime`, `setManualLevel` — ручной уровень/авто, `canPlayType` — нативный HLS (`engine:"native"`), метрики в `/api/sources/metrics`, `useOnlineDiagnostics`), `components/PlayerHooks.tsx` (панель «Статистика воспроизведения» по `Shift+I`, полоса «Для гиков: повтор A–B и закладки» — `kadr-hooks`, `data-hook`-атрибуты, «Добавить закладку на текущее время (Shift+K)»), `components/PlayerTimeline.tsx` (главы на дорожке, bubble-превью с trickplay-спрайтом/таймкодом, полоса буфера, HUD главы), `components/Calendar.tsx` + `calendar.css` (секция «Расписание»: «Новые серии», группы today/tomorrow/this_week/later, «Новая серия»/«в расписании», локальные напоминания `calendar_reminders`; **фикс task-86:** `CalendarNote` принимает `ru` и печатает дату следующего эпизода по-русски — «22 декабря, вт · сегодня»/«… · завтра» вместо английской «Tue, 22 Dec»; в финальном бандле 19:39:49 есть), `components/KidsSettingsGate.tsx` (PIN-гейт шита настроек и страницы «Плагины» — контент не рендерится до верного PIN), обновлённые `plugins-api.ts` (`proxyUrl`, `sid`, `direct`, `probeSourceCandidate`, v3-плагины, `kindText` для embed/availability), `SourcesPanel.tsx`, `HomeView.tsx` (hero-мета: рейтинг · год · сезоны/минуты, task-73), `Cards.tsx` (`CardProgress` — `role="progressbar"` на `.pcard-progress`/`.scard-track`, task-74), `motion.ts` (`shared`-переход VT, классы `kadr-vt-share`/`kadr-vt-share-back`, task-75 — в финальном бандле 19:39:49 есть: `kadr-vt-share` 4, `kadr-vt-share-back` 2; task-87: возврат на Play/Pause, `kadr-vt-share-back` для перехода «назад» деталка → полка), `settingsPrefs.ts` (`calendarReminders`), слои `bookmarks.css` (776 строк), `calendar.css` (413), `player-extras.css` (497 строк, 15 212 Б, 19:31:52 — блок `.player .kadr-next` task-87: `bottom: var(--pe-next-bottom, …)`, `pointer-events:none`, `z-index:23`, кнопки `pointer-events:auto`), `polish.css` (+ P2-фиксы task-80/81), `collections.css`, `kids.css`, `redesign.css` (визуальные правки task-72/76, hero-мета task-73), **`visual.css`** (20-й слой, 14 771 Б / 216 строк, 19:37:26, task-76: `prefers-reduced-transparency`/`prefers-contrast` — OSD, поповеры/модалки, «Программа вечера», boot-экраны; статичные скелетоны `.ep-skeleton`/`.cal-skel span`), `index.css` (шкала `--display-1..4`, task-72). В бандле 19:39:49 всё это есть (маркеры — в строке «Прод-фронт»).
- `components/WatchProviders.tsx` — блок «Где смотреть» в деталке (TMDB/JustWatch, группы
  площадок, ссылка, атрибуция; модульный кэш ответов).
- `components/ShortcutsHelp.tsx` — оверлей «Клавиши и пульт» (`?`), `searchA11y.ts` — история
  поиска (до 5 уникальных запросов из серверной `recent_searches`/локальной) и альтернативы при
  нуле результатов, `settingsPrefs.ts` — мгновенное зеркало настроек воспроизведения в
  `localStorage["kadr.prefs"]` (до/вместе с `PUT /api/settings`), `titleHints.ts` — разбор
  «грязных» имён нерусских локальных файлов без TMDB (имя/год), `search-a11y.css`, `settings.css`,
  `player.css`, `ux-tail.css` (бейдж «Новинка», полка «Новое в библиотеке», пустой синопсис —
  в исходниках, в бандле 16:40 не подтверждены) — отдельные слои стилей (подключаются в `main.tsx`).
- `views/HomeView.tsx` — Главная-афиша: hero «Выбор редакции» с пикером, умные полки `SmartRails` («Следующая серия»/«Досмотреть»/«Начать»/«Пересмотреть»), ряды «Продолжить просмотр», рекомендации, «Коллекция» (полки «Фильмы»/«Сериалы»), «Новое в библиотеке», «Сейчас обсуждают» (TMDB), вход в «Настроение вечера» (`onOpenMood`), пустое состояние с кнопкой «Добавить папку».
- `views/BrowseView.tsx` — «Фильмы»/«Сериалы» (сетка, `MenuSelect` жанра и сортировки, блок «Ещё в каталоге TMDB»), «Моё» (4 вкладки: «Продолжить»/«Избранное»/«История»/«Смотреть позже»; в «Продолжить» — «×»/`Delete` «Убрать из Продолжить»), «Поиск-справочная».
- `views/DetailView.tsx` — деталка-досье: hero с действиями («Смотреть», «Смотреть позже», оценка, «В коллекцию»), вкладки «О фильме/О сериале», «Актёры и команда», «Серии», «Похожие», «Онлайн-источники»; для сериала по умолчанию открываются «Серии»; блок `WatchProviders` «Где смотреть», трейлер/кадры (`TrailerModal`, `TrailerGallery`), теги (`TitleTagsBlock`), кнопка «Уточнить метаданные» (`MatchDialog`).
- `components/` — `Cards` (постер, стил-карточка, тренд-карточка), `Rail`, `QuickLook`, `Bits`,
  `Artwork`/`artworkUrls`.
- Стили (**20 слоёв**, порядок в `main.tsx` на 19:36:45): `index.css` → `responsive.css` → `gallery.css` → `redesign.css` → `settings.css` → `player.css` → `subtitles.css` → **`bookmarks.css`** → `search-a11y.css` → `ux-tail.css` → `polish.css` → `collections.css` → `rails.css` → `player-extras.css` → `kids.css` → `trailers.css` → `plugins.css` → `watchlist.css` → **`calendar.css`** → **`visual.css`**. `index.css` — база, токены движения и **шкала заголовков `--display-1..4`** (task-72: `clamp(40px,3.9vw,60px)` / `clamp(34px,3.3vw,46px)` / `clamp(23px,1.95vw,30px)` / `clamp(18px,1.05vw,19px)` + letter-spacing `--display-1-ls..4-ls`; мобильные ступени теми же токенами на ≤980/≤640/≤380; `--display-h2 = calc(var(--display-2) * .78)`), `gallery.css` — старый слой и «Дымка», `redesign.css` — «Тихий зал» и `my-*` (+ визуальные правки task-72/76 и hero-мета task-73). Шрифты — Prata (заголовки) и Manrope (текст) через `@fontsource`. `hls.js ^1.7.5` добавлен в `ui/package.json` (18:37). **`visual.css`** (14 771 Б, 216 строк, 19:37:26, task-76) — последним, после `calendar.css`: 1) `prefers-reduced-transparency: reduce` снимает `backdrop-filter` у OSD-панелей плеера (`.my-osd*`, `.pe-*`, `.kadr-hud*`), у поповеров/модалок (`.tr-backdrop`, `.tr-lb-backdrop`, `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.match-layer`, `.ob-layer`, `.remote-layer`, `.shortcuts-layer`, `.sheet-layer`, `.menu-select-list`, `.kadr-conn.is-local`, `.cal-note-detail`, `.tr-lb-nav`) и у мелких бейджей поверх постеров (`.pcard-tag`, `.tcard-tag`, `.scard-episode`, `.srail-badge`, `.srail-pct`, `.srail-playbutton`, `.scard-play`, `.kids-badge`, `.pcard-fresh`/`.scard-fresh`, `.kadr-hooks`, `.kadr-stats`, `.kadr-bm`, `.wl-block`) — они становятся непрозрачными тёмными (`rgba(6,6,9,.94)`/`#151519`/`#101014`); 2) `prefers-contrast: more` — контраст подписей и рамок OSD, «Программы вечера» и boot-карточек; 3) **статичные скелетоны**: `.ep-skeleton` и `.cal-skel span` получают `background:#131316; background-image:none; animation:none !important` — бесконечный shimmer серий и расписания убран, единый язык с `.skel-art`/`.skel-card`; 4) **boot/recovery-экраны** — `.boot-screen` (padding 20px), `.boot-card` (width 100%, не выходит за вьюпорт на 390), `.boot-mark` 22px, заголовок Prata `var(--display-3)`, нейтральный графит без старой янтарной ауры, кнопки `.boot-card button` 46px/r8/13px, `.boot-scan` (input 46px, focus-visible белая обводка), `.boot-refresh`, `.scan-error`/`.scan-ok`. В бандле 19:39:49 подтверждено: `prefers-reduced-transparency` 3, `prefers-contrast` 3, `backdrop-filter:none` 12, `boot-screen` 5, `boot-card` 39, `boot-mark` 4, `boot-scan` 12, `scan-error` 9, `.ep-skeleton` 11, `.cal-skel span` 4, `background:#131316` 5, `animation:none!important` 14, `tr-backdrop` 6, `menu-select-list` 7, `pcard-tag` 9, `srail-badge` 4.
- Сборка: `ui/vite.config.ts` + `vite-plugin-singlefile` → один `ui/dist/index.html` (JS, CSS,
  шрифты инлайном). `ui/src/lab` и `ui/lab-mockups` — лаборатория прототипов, в прод не входят.
- Папка `ui/showcase` — только артефакты дизайн-ревью, скриншоты и скрипты проверок; на работу
  приложения не влияет.

### Поток данных

1. **Старт:** браузер получает `index.html`, приложение запрашивает `/api/bootstrap` (каталог,
   «Продолжить», избранное, настройки), `/api/health` (доступность TMDB), `/api/discover` по
   пяти разделам (если есть ключ TMDB) и `/api/titles/{id}/recommendations` для карточки.
2. **Каталог и поиск:** `/api/catalog?q=&kind=&limit=` читает снапшот тайтлов из SQLite (кэш в
   памяти 60 с). С 15:14 поиск режет `q` по пробелам: каждый токен должен встретиться (без учёта
   регистра, кириллица включена) в названии (ru/en/original), жанрах (ru/en), актёрах или
   режиссёрах; `%` — обычный символ. Непустой `q` записывается в историю поиска (UPSERT, до 50
   последних). `genre` сравнивает целый жанр (токен, `драма` не цепляет `мелодраму`), `year_from`/
   `year_to` включительно (обратный порядок меняется местами), `min_rating` 0..10 включительно.
   Сортировка `title_asc` — полноценная Unicode-сортировка кириллицы (`ё` сразу после `е`).
   Неизвестный `sort` → 400 JSON.
3. **Скан:** `POST /api/library/scan` → проверка пути → рекурсивный обход папок `sc-sources` →
   файлы попадают в `library_files`, новые тайтлы/серии — в `titles`/`episodes`. Затем
   `CatalogService` пытается строго сматчить тайтл с TMDB (нормализованное название или
   оригинал + тип + год ±1); локальные непустые поля побеждают, id `local-title:*` сохраняются.
   Пропавшие внутри просканированного корня файлы удаляются из `library_files`.
4. **Деталка:** `/api/titles/{id}` (метаданные, серии, прогресс), `/api/titles/{id}/related`
   (локальные по общим жанрам), `/api/titles/{id}/recommendations` (TMDB по `external_ids.tmdb`;
   если привязки нет — `reason: "not_matched"`). Кнопка «Смотреть» запрашивает
   `/api/titles/{id}/sources`, который отдаёт только локальные привязанные файлы, проверенные на
   диске, плюс машинный `code`.
5. **Воспроизведение:** `<video src="/api/play/{source_id}">`; сервер отдаёт байты файла с
   `Accept-Ranges: bytes` (200/206/416), без транскодинга и проксирования. Дорожки субтитров —
   `/api/play/{source_id}/subtitles` и `…/subtitles/{track_id}` (WebVTT).
6. **Прогресс и избранное:** позиция каждые 5 с во время воспроизведения, при паузе, перемотке
   и завершении уходит в `PUT /api/progress/{item_id}`; «Продолжить просмотр» — из
   `/api/progress/continue` (и `GET /api/progress/{item_id}` при старте с возобновлением);
   избранное — `PUT/DELETE /api/favorites/{title_id}` (полный список — `GET /api/favorites`);
   настройки — `PUT /api/settings`. С 15:14 `/api/bootstrap` дополнительно отдаёт
   `recent_searches`, а `/api/play` и `/sources` ищут файл SQL-выборкой по хэшу пути, а не
   перебором всего индекса.

## Что умеет сейчас

### Каталог, метаданные и рекомендации

- **Главная-афиша:** один крупный hero «Выбор редакции» с пикером из 2–3 тайтлов (номер,
  название, год/тип/хронометраж), кнопки «Смотреть»/«Продолжить», «В мой список», «Подробнее»,
  полоса прогресса. Ниже — «Продолжить просмотр», «Рекомендации» (только при наличии
  рекомендаций), «Коллекция» из полок «Фильмы» и «Сериалы» со счётчиками, «Сейчас обсуждают»
  (тренды TMDB) и футер с атрибуцией TMDB.
- **Каталог:** «Фильмы» и «Сериалы» — сетка постеров, счётчик найденного, меню жанра
  (`MenuSelect`, один контрол вместо стены чипов) и меню сортировки: «По оценке», «По году», «По
  названию», «Недавно добавленные»; блок «Ещё в каталоге TMDB». Серверный `/api/catalog` с 15:14
  умеет фильтры `genre`, `year_from`, `year_to`, `min_rating` и `sort` (см. таблицу API);
  веб-интерфейс по-прежнему запрашивает каталог целиком и фильтрует/сортирует его на клиенте.
- **Метаданные TMDB (опционально):** включаются, если в окружении сервера задан `SC_TMDB_KEY`
  или `SC_TMDB_TOKEN` (ключ в аргументы командной строки не передаётся). `GET /api/health`
  показывает `metadata: { available, provider: "tmdb", reason }`. Обогащение запускается при
  скане папок, точечно `POST /api/titles/{id}/metadata` и массово `POST /api/library/metadata`
  (все тайтлы каталога, идемпотентно: уже привязанные пропускаются, повторный вызов возвращает
  `matched=0`). Статусы ответа: `metadata.status: ok | partial | unavailable`, `matched`,
  `unmatched`, `skipped`, `failed`, `episodes_imported`, `titles[]`. Без ключа массовый запрос
  отвечает 200 `available:false, reason:"missing_credential"` и ничего не меняет.
- **Discover:** `GET /api/discover?section=…` — `trending`, `movies`, `series`,
  `top_rated_movies`, `top_rated_series`; ответы кэшируются на 5 минут; ошибки TMDB не роняют
  сервер, а дают 200 `available:false` с причиной (`missing_credential`, `provider_error` и т. п.).
- **Рекомендации:** `GET /api/titles/{id}/recommendations` обращается к TMDB по привязанному id
  (`external_ids.tmdb`). Если тайтл ещё не сматчен, ответ — `available:true, reason:"not_matched",
  items:[]` (это причина «не привязан», а не «нет рекомендаций»): сначала обогатите каталог.
  На копии БД после `POST /api/library/metadata` 53 из 54 старых тайтлов получили привязки, у
  «Во все тяжкие» появились русские названия серий и 12 рекомендаций.
- **Похожие:** `GET /api/titles/{id}/related` — локальные тайтлы по общим жанрам.

### Поиск-справочная

- Поле ввода в одну линию с лупой, без громоздкой шапки. Ввод фильтрует локальный каталог через
  `/api/catalog?q=…&limit=500` с задержкой 250 мс; под полем — до 5 мгновенных подсказок по
  названию/оригинальному названию (клавиатура: `↓`/`↑`, `Enter`, `Esc`).
- Пустой запрос: подсказка «Начните вводить…» и ряд «Лучшее на ваших полках» (лучшие по оценке),
  без вываливания всего каталога.
- Ничего не найдено: «По запросу «…» — ничего…» и кнопка «Очистить». Ошибка сети: одно
  сообщение с `role="alert"` и кнопкой «Повторить». Скелетон показывается только при задержке
  дольше 250 мс.

### Избранное, прогресс, «Моё», настройки

- **Избранное:** `PUT/DELETE /api/favorites/{title_id}` (UI оптимистичен и откатывает изменение
  при ошибке); с 15:14 есть и `GET /api/favorites` (`items`, `ids`, `total`). Вкладки «Моё»:
  «Продолжить», «Избранное», «История», **«Смотреть позже»** (с 17:05; `GET/PUT/DELETE /api/watchlist*`).
  «Смотреть позже» — отдельный список, не избранное; личные оценки 1–10 и отметка «Смотрел» —
  `GET/PUT/DELETE /api/ratings*` (хранятся в `watchlist` и `personal_rating`, попадают в бэкап v2).
  Всё это — `WatchlistUi`/`WatchlistShelf`/`Watchlist.tsx`. История поиска хранится на сервере
  (`GET/DELETE /api/search/history`, поле `recent_searches` в `/api/bootstrap`) и локально;
  с 15:47 веб-интерфейс показывает её (история поиска в поиске, до 5 записей, объединяется с
  серверной; `search-a11y-dev` доводит). Площадки «Где смотреть» отрисованы в деталке
  (`components/WatchProviders.tsx` → `GET /api/titles/{id}/watch-providers`, JustWatch через TMDB).
- **Прогресс просмотра:** `WatchProgress` в SQLite. С 15:51 «Просмотрено» = позиция ≥ 90 %
  длительности (допуск `min(300 с, 10 % длительности)`); прежний фиксированный хвост 300 с больше
  не помечает короткие видео просмотренными с первой секунды, legacy-флаги в БД пересчитываются
  при старте сервера. «Продолжить» показывается, если позиция ≥ 15 с и запись не помечена
  просмотренной. `PUT /api/progress/{item_id}` строго проверяет цель:
  для фильма `item_id == title.id`; для сериала прогресс по фильму запрещён (400), принимается
  только существующий эпизод с совпадающими `episode_id`, `season`, `episode` (иначе 400),
  неизвестный `title_id` → 404. Дополнительно принимаются и хранятся `audio_track`,
  `subtitle_track` (≤ 120 символов, без управляющих символов) и `subtitle_offset_ms`
  (± 3 600 000 мс); веб-интерфейс их пока не заполняет.
- **Настройки (шит):** язык интерфейса RU/EN, субтитры вкл/выкл, «Продолжать с места
  остановки» (`resume_from_position`), автозапуск следующей серии (`autoplay_next`), «Пропускать
  интро» (`skip_intro`), скорость по умолчанию 1×/1,25×/1,5× (`playback_speed`), субтитры S/M/L
  (`subtitle_size`) и фон (`subtitle_background`), «Уменьшить движение» (`reduced_motion`, вкл.
  класс `kadr-reduced-motion`), «Добавить папку» (поле пути + «Сканировать»), предупреждение, если
  TMDB недоступен; панель «Данные» — «Экспортировать данные» (`GET /api/export`), «Импортировать»
  (`POST /api/import`), «Сбросить прогресс просмотра» (`DELETE /api/progress`), оффлайн-индикатор
  при потере связи с сервером. С 17:15 в шите — секция **«Детский режим»** (`KidsSettingsSection`):
  PIN родителя (4 цифры, хэш + соль в `localStorage`), «Только детское» — фильтр каталога;
  попытка открыть недоступное даёт `KidsModeBlocked` («Доступно только в детском режиме»),
  смена/сброс PIN — через `KidsPinDialog`. В API также есть `theme`, `density`, `preferred_audio_language`,
  `preferred_subtitle_language`, `plugin_lan_access`; неизвестное поле в `PUT/PATCH /api/settings`
  → 400/422. Часть переключателей дополнительно зеркалируется в `localStorage["kadr.prefs"]`
  (`settingsPrefs.ts`) для мгновенной реакции UI.
- **Hash-маршруты:** `#/`, `#/films`, `#/series`, `#/mine/continue` (и `/favorites`, `/history`,
  `/watchlist`), `#/search`, `#/plugins` (6-й пункт nav, с 17:39), `#/settings`,
  `#/t/<titleId>/<about|episodes|cast|similar|source|play>` плюс query `?from=films|series|mine|search`,
  `&tab=…`, `#/films?genre=…&sort=rating|year|title|fresh`.
  Адрес синхронизируется с состоянием, переживает F5 и работает с кнопкой «Назад» браузера
  (`popstate`); после «Назад» фокус возвращается на исходную карточку/контрол.

### Скан папок с защитой

- Рекурсивный обход папок, видео по расширению: `mkv, mp4, avi, mov, webm, m4v, ts, m2ts, mpg,
  mpeg, wmv, flv`. Из имён файлов извлекаются название и год; файлы вида
  `Show.Name.S01E02.mkv` или `Show 1x02` группируются в сериал с номерами сезона и эпизода.
- **Защита HTTP-эндпоинта `POST /api/library/scan`:** до канонизации отклоняются «голые» корни
  дисков (`D:`, `D:\`, `c:/`); после канонизации — любые пути с сегментами `windows`,
  `program files`, `program files (x86)`, `programdata`, `perflogs`, `recovery`,
  `system volume information`, `$recycle.bin`, `boot`, `config.msi`, `msocache`, `$windows.~bt`,
  `$windows.~ws`, `windows.old`, `appdata`, `application data`, `node_modules`, сам профиль
  `C:\Users\<имя>` и сетевые UNC-пути. Ответ — 400 с JSON `{"error": "this folder is protected…"}`.
  Пользовательские папки (`D:\Movies`, `…\Videos`, `…\Downloads`, подпапки профиля) разрешены.
- **Честные счётчики скана:** `imported_titles` и `imported_episodes` — только реально созданные
  за этот проход (при повторном скане 0); `existing_episodes` — сколько эпизодов уже было;
  `linked_files` — сколько файлов папки привязано; `added_files` — новые строки `library_files`;
  `removed_files` — вычищенные пропавшие файлы. После скана удаляются записи `library_files`
  только для исчезнувших файлов **внутри просканированного корня**; сами тайтлы, эпизоды и
  прогресс не удаляются.
- CLI `sc scan <корни…>` по-прежнему только индексирует файлы в `library_files` без создания
  тайтлов и сериалов и без HTTP-ограничений — для наполнения каталога он не подходит, используйте
  скан через UI, `run.ps1 -MediaPath` или `POST /api/library/scan`.

### Воспроизведение, плеер и OSD

- `<video>` получает локальный файл через `GET /api/play/{source_id}` с поддержкой `Range`
  (206 Partial Content, seek без скачивания целиком; `Accept-Ranges: bytes`). Сервер не
  транскодирует и не проксирует: воспроизводимость определяется браузером и кодеками файла
  (надёжнее всего MP4/M4V H.264 + AAC и WebM; MKV/AVI/MOV зависят от браузера).
- **OSD плеера** (слой `my-osd-*`): верхняя строка — «Назад», название с подписью серии, бейдж
  «Локальный файл»/качество; центр — «−10 с», пуск/пауза, «+10 с»; низ — кликабельный таймлайн,
  время, mute/громкость, кнопка субтитров (цикл: выкл → дорожки по кругу), «Источник»,
  полноэкранный режим, с 17:14 — «Скорость/Качество/Аудио/Субтитры» (`PlayerParams`,
  `player-extras.css`), субтитры открываются меню `SubtitleMenu` (все играбельные дорожки с подписью языка и типа
  (RU · SDH, EN · CC, RU · AD — «Субтитры для слабослышащих» / «Closed captions (CC)» /
  «Аудиодескрипция (тифлокомментарий)»), отметка активной, «Выкл» и синхронизация ±100 мс/«Сброс»;
  по умолчанию выбирается обычная дорожка `subtitles`, не AD и не SDH), панель текста
  `TranscriptPanel` (текст субтитров + локальный поиск по репликам). Автоскрытие OSD через 3,5 с во время воспроизведения; на паузе OSD
  остаётся. Показ 180 мс, скрытие 240 мс; при `prefers-reduced-motion` анимации выключены.
- **Пропуск интро (task-16б, с 17:06):** настройка `skip_intro` теперь работает: у сериала в
  первые 90 с воспроизведения (позиция ≥ 0,5 с, до конца > 5 с) при `skip_intro=true` появляется
  кнопка `#skipIntro` «Пропустить интро 1:30» (`polish-skip-intro` в OSD); клик/Enter — `seek` на
  `min(duration, max(pos+5, 90))`, воспроизведение продолжается, уведомление «Интро пропущено».
  У фильма и при выключенной настройке кнопки нет. Подтверждено QA 17:12 на бандле 17:30:18
  (`47-skip-intro-b17_30.stdout.txt`): `currentTime` 4.16 → 90.15 с, повторно для той же серии
  не показывается.
- **«Убрать из Продолжить» (polish-dev, с 17:06):** на карточках вкладки «Продолжить» — кнопка `×`
  (и клавиша `Delete` при фокусе на карточке) → `DELETE /api/progress/{item_id}`, карточка
  исчезает, остальной прогресс не затрагивается (QA: 6/6 PASS, `48-remove-continue-b17_30.stdout.txt`).
- **Холодный вход в плеер:** `#/t/{id}/player`, `/play`, `?from=…` после фикса task-33b работают и
  для тайтлов вне первых 40 каталога (QA: 25/25 player-входов, 20/20 source/about); тайтл без
  источника (например, «Матрица») открывает шит «Выбор источника» с подсказкой вместо тупика
  «Открываем видео…».
- Ошибки воспроизведения показываются понятным текстом (файл пропал/диск отключён, формат не
  поддерживается, декодирование не удалось, прервано). Пока видео грузится — «Открываем видео…».
- При включённой настройке «Продолжать с места остановки» плеер запрашивает
  `GET /api/progress/{item_id}` и стартует с сохранённой позиции; при выключенной — с начала.
- **Поток онлайн-источника (с 17:11; прокси/HLS с 18:59, hls.js-плеер в финальном бандле 19:39:49):**
  в деталке вкладка «Онлайн-источники» → `POST /api/sources/search` → кандидаты (`playUrl` через
  `POST /api/sources/resolve`) → прямой MP4/WebM в текущем `<video>` (проверено на Archive:
  0 → 10.1 с, duration 305 с). Бэкенд с 18:59 умеет больше: для HLS `resolve` возвращает
  `playUrl = /api/proxy?u=…&sid=…&p=…` (`direct:false`), прокси переписывает плейлисты и ключи
  AES-128, есть `POST /api/sources/probe` (TTFB/throughput/variants) и `proxyUrl` у всех
  кандидатов. **Фронт (финальный бандл 19:39:49):** `OnlinePlayback.tsx` (`import Hls from
  "hls.js"`, v1.7.5) — `SourcesPanel` для `hls` отдаёт в плеер полный resolve-объект (`playUrl`
  прокси, `failover`-кандидаты, `startLevel`, `sid`), `App.tsx` монтирует `<video>` без `src` и
  создаёт hls.js-сессию (`attachMedia`, `loadSource(playUrl)`, `enableWorker`,
  `startFragPrefetch`, `abrEwmaDefaultEstimate` из `probe` или fallback, буферы 30/120 с / 60 МБ /
  backBuffer 30 с, `autoLevelCapping` по экрану, `startLevel` по `MANIFEST_PARSED`); ошибки
  `NETWORK` → `startLoad()` с backoff, `MEDIA` → `recoverMediaError()`/`swapAudioCodec()`,
  повторная фатальная — failover на следующий HLS-кандидат (`candidates[].proxyUrl`) с сохранением
  `currentTime`; события (`manifest_parsed`, `first_frame`, `frag_loaded`, `level_switched`,
  `downshift`, `stalled`, `failover`, `playback_ended`) → `POST /api/sources/metrics`; OSD-плашка и
  диагностика (`useOnlineDiagnostics`); `setManualLevel(index|null)` — ручной выбор уровня/авто; при
  `canPlayType("application/vnd.apple.mpegurl")` — нативный HLS-движок `engine:"native"` без hls.js.
  Для `dash` — «DASH пока не поддерживается» с показом ссылки. В проде включён только Archive (MP4), адаптивный HLS на живом `:8788` не проверялся —
  бэкенд-прокси и hls.js-интеграция проверены авторами на фикстурах. Пока все плагины выключены,
  `GET /api/sources/providers` → `available:false, reason:"no_enabled_sources"`, UI показывает
  пустое состояние. Прогресс — по тем же правилам (по `title_id`), источник записывается в
  `last_source_by_title` настроек.
- **«Для гиков» в плеере (в бандле с 18:59:05, в финале 19:39:49; task-87 — баннер «Следующая серия» над треком, см. «Прод-фронт»):** `Shift+I` — панель
  «Статистика воспроизведения» (разрешение видео/элемента, кадры всего/дропы/повреждённые, буфер
  вперёд/назад в секундах и байтах, TTFB, HLS-уровень/битрейт/режим из hls.js-сессии); `A–B`-повтор
  (кнопки «A», «B», сброс — `ab-chip` в OSD, зацикливание отрезка, горячие клавиши `Shift+A/B/X`);
  закладки — «Добавить закладку на текущее время» (`Shift+K`), список закладок тайтла (текущий
  source/episode подсвечивается, чужие приглушены), удаление, метки на таймлайне; хранятся в SQLite
  (`bookmarks`, миграция v4), **в `kadr.backup.v2` не входят** (известное ограничение).
  `GET /api/titles/{id}/bookmarks` / `POST` / `DELETE …/{id}`.
- **Timeline и trickplay (бэкенд 19:33:29 с фиксом trickplay; UI в бандле 19:39:49):**
  `GET /api/play/{id}/timeline` → `{chapters, segments, trickplay, warnings}`; `PlayerTimeline`
  рисует главы на дорожке, подсказку-превью (спрайт trickplay или таймкод), полосу буфера, HUD
  названия главы, маркеры A–B и закладок. При `trickplay.status:"pending"` фронт опрашивает до 12
  раз; без ffprobe/ffmpeg — `unavailable`. Фикс 19:14:50 (`crates/sc-services/src/timeline.rs`,
  `timeline_api.rs`) — корректная генерация/отдача спрайтов. У live-потоков/без глав — пустые
  списки, UI деградирует молча (404 старого бэкенда → пусто).
- **Календарь премьер (task-65):** бэкенд `GET /api/calendar`, `POST /api/calendar/refresh`,
  `GET /api/titles/{id}/airing`; UI `CalendarSection` («Расписание», «Новые серии», «Новая серия»/
  «в расписании», напоминания `calendar_reminders`) — **в финальном бандле 19:39:49 есть**
  (`/api/calendar`, «Расписание», `/airing`, `has_new_episode` — маркеры в файле подтверждены).
  На боевой БД `days`/`items` пусты (`upcoming_titles:18`, `total:0`).
  **task-86 (исправлено, бандл 19:39:49):** в `CalendarNote` добавлен проп `ru` (передаётся из
  `App.tsx`: `<CalendarNote airing={…} t={t} today={calendarToday} ru={ru} />`) — дата следующего
  эпизода в бейдже «Новая серия» на деталке теперь форматируется по языку интерфейса:
  `formatAirDate(day, ru, today)` → «22 декабря, вт · сегодня» / «… · завтра» для русского UI
  (раньше всегда было `en`: «Tue, 22 Dec · today»). Подписи «Новая серия»/«Следующая: SxxEyy —»/
  «в расписании» и раньше были двуязычными; менялся только формат даты. `formatAirDate` —
  чистая функция по строковым частям `YYYY-MM-DD` → локальная дата (без UTC-сдвигов).
- Пример достоверного smoke-прогона плеера — в отчёте QA (`ui/showcase/design-review/qa-player`).

### Субтитры (sidecar → WebVTT)

- Сервер ищет файлы субтитров рядом с видео (`Movie.ru.srt`, `.forced`, `.sdh`, папка `Subs/` и
  т. п.), поддерживает SRT, VTT и ASS, кодировки UTF-8 (с BOM и без), UTF-16, CP1251, CP1252, и
  конвертирует дорожку в WebVTT для `<track>`.
- **Экранирование WebVTT:** при выводе `&`, `<`, `>` заменяются на `&amp;`, `&lt;`, `&gt;`;
  пустые строки внутри текста cue отбрасываются (они рвали бы реплику), нумерация cue
  последовательная, пустые после чистки пропускаются. Это исправлено 22.12.2026 и покрыто
  тестами `vtt_output_escapes_markup_and_round_trips`,
  `vtt_output_survives_cp1251_and_ass_inputs`.
- В плеере дорожки включаются/переключаются кнопкой «Субтитры»; предпочтение «Субтитры вкл/выкл»
  хранится в настройках (`subtitles_enabled`). Встроенные в контейнер дорожки не извлекаются;
  размер субтитров (`subtitle_size`: small/medium/large) и фон (`subtitle_background`:
  none/translucent/solid) выбираются в настройках (с 22.12).
- **Устойчивость (с 15:14, этап 1: `report-p2.md` §3).** `GET /api/play/{id}/subtitles` больше не
  роняет весь список из-за одного битого файла: каждая дорожка проверяется (размер ≤ 4 МиБ, чтение,
  парсинг, конвертация) и получает `ok: true|false`, `cues`, `format`, `cached`; битые и слишком
  большие лежат в `items` с `ok:false`, `error` и дублируются в `skipped` (опциональный заголовок
  запроса `X-Kadr-Skip-Broken-Subtitles: 1` убирает их из `items`); ответ также содержит
  `playable_count` и `source_id`. **Клиент обязан фильтровать `ok !== false`** (прод-фронт уже
  это делает). `GET …/subtitles/{track}` для валидной дорожки → 200 `text/vtt; charset=utf-8` с
  заголовком `X-Kadr-Subtitle-Cache: hit|miss` (кэш разбора в памяти по `(mtime, len)` файла;
  правка sidecar → `miss` и перечитывание); битый/гигантский трек → **422** JSON
  `subtitle track is broken: …` (было 500); неизвестный id → 404. Экранирование WebVTT сохранено.
- **OpenSubtitles (с 15:51, этап 2; только opt-in).** По умолчанию клиент не создаётся и сетевых
  вызовов нет: включение — переменная окружения `SC_OPENSUBTITLES_KEY` (опционально
  `SC_OPENSUBTITLES_USER`/`SC_OPENSUBTITLES_PASSWORD` для входа, `SC_OPENSUBTITLES_USER_AGENT`,
  `SC_SUBTITLE_CACHE_DIR` — по умолчанию `<папка БД>/subtitles-cache`). Без ключа
  `GET /api/play/{source_id}/subtitles/search` → 200 `available:false, provider:"opensubtitles",
  reason:"missing_credential", items:[]`; `POST …/subtitles/download` → 503. С ключом поиск отдаёт
  кандидатов (без внешних ссылок на скачивание), скачивание проверяет файл (≤ 8 МБ, HTML/мусор
  отклоняются 422), сохраняет оригинал в `SubtitleCache` и возвращает `track_id: "cached:<hash>"`;
  такие дорожки затем видны в общем списке субтитров и отдаются как WebVTT. Реальный внешний API
  с ключом не проверялся — только loopback-мок; в UI поиск и скачивание ещё не подключены.

### Машинно-читаемые состояния источников

`GET /api/titles/{id}/sources` кроме `items` и `hint` возвращает:

| Поле | Значение |
| --- | --- |
| `code` | `ok` — есть привязанные и читаемые файлы; `library_empty` — ни одной папки ещё не сканировали; `no_matching_files` — файлы в библиотеке есть, но к этому тайтлу ничего не подходит; `files_missing` — привязанные файлы в индексе есть, но на диске их нет или это не видео; `demo` — режим `--demo`. |
| `total` | Сколько строк-кандидатов привязано к тайтлу. |
| `playable_count` | Сколько из них реально воспроизводимы (файл существует + поддерживаемое расширение). |
| `hint` | Человекочитаемая подсказка, различает `no_matching_files` и `files_missing`. |

Поля `code`, `total` и `playable_count` предназначены для программных клиентов; текущий
веб-интерфейс читает только `items` и `hint` (показывает локализованную подсказку и, если
источников нет, кнопку «Добавить папку»). После отката сида в рабочей БД нет тайтлов `pd:…`:
например, `GET /api/titles/local-title:6733d5f6c52cf890/sources` отдаёт
`code:"library_empty"`, `total:0`, `playable_count:0`, `items:[]`.

## API-эндпоинты

Базовый URL — `http://127.0.0.1:8788`. Все ответы — JSON; тела запросов — `application/json`.
Изменяющие методы (`POST/PUT/DELETE`) принимаются только с loopback `Host` и `Origin`
(loopback или без `Origin`), иначе 403. Лимит тела — 64 КБ (исключение: `POST /api/import` —
2 МБ). Ниже — маршруты, реально отвечающие на живой сборке 22.12.2026 (**финальный деплой
волны — бэкенд 19:33:29, 25 349 120 Б; фронт 19:39:49, 1 974 842 Б**): этапы 0–3, волна
плагинов/источников/полок/коллекций, прокси/HLS, календарь, timeline, закладки. В `server.rs`
`build_app` смонтированы `collections_api.rs`, `mood_api.rs`, `watchlist_api.rs`, `rails_api.rs`,
`trailers_api.rs`, `plugins_api.rs`, `sources_api.rs`, `subtitles_api.rs`, `remote.rs`, а с 18:59 —
`proxy_api.rs`, `calendar_api.rs`, `timeline_api.rs`, `bookmarks_api.rs` (через `.merge(...)` /
`sources_api::router`).

| Метод | Путь | Назначение |
| --- | --- | --- |
| `GET` | `/api/health` | `ok`, `demo`, `catalog_titles`, `library_files`, `metadata {available, provider, reason}`, `uptime_secs`. |
| `GET` | `/api/bootstrap` | Каталог, «Продолжить просмотр», избранное, настройки, `api_ms`; с 15:14 ещё `recent_searches` (до 8). |
| `GET` | `/api/catalog?q=&kind=&genre=&year_from=&year_to=&min_rating=&sort=&limit=` | Список тайтлов. `q` — каждый токен ищется в названиях, жанрах, актёрах, режиссёрах; `kind=movie\|series`; `genre` — целый жанр (ru/en, без регистра); `year_from`/`year_to`/`min_rating` включительно; `sort=rating_desc\|year_desc\|year_asc\|title_asc\|added_desc` (алиасы `rating`, `newest`, `oldest`, `name`, `added` и др.; по умолчанию `title_asc` с кириллицей; неизвестный → 400 JSON); `limit` 1–500 (по умолчанию 40). Ответ: `items`, `total` (после фильтров, до лимита), `sort`, `api_ms`. С 16:52:28 каждый элемент `items[]` содержит аддитивное поле `added_at` (RFC 3339 UTC из `titles.added_at`, например `"2026-12-22T10:50:03.714Z"`; `null` при отсутствии метки) — для полки «Новое в библиотеке»; `sort=added_desc` идёт по реальной дате добавления (не по году релиза и не по дате метаданных). Непустой `q` пишется в историю поиска. |
| `GET` | `/api/search/history?limit=` | История поиска: `{ "items": [...] }`, свежие сверху, до 50 (по умолчанию 8). |
| `DELETE` | `/api/search/history` | Очистить историю поиска → `{ "ok": true, "removed": N }`. |
| `DELETE` | `/api/history` | Алиас `DELETE /api/search/history` (та же семантика: история поиска, не просмотры). |
| `GET` | `/api/discover?section=&limit=` | Разделы TMDB: `trending` (по умолчанию), `movies`, `series`, `top_rated_movies`, `top_rated_series`. `limit` по умолчанию 20. При ошибке/без ключа — 200, `available:false`, `reason`. |
| `GET` | `/api/discover/search?q=&kind=movie\|tv&year=&limit=&language=` | Кандидаты TMDB для ручного сопоставления (с 16:20:56). `q` — название (пустой → 200 `items:[]` без сети; ≤ 100 символов, иначе 400); `kind` — `movie`/`tv` (синонимы `film`/`movies`/`series`/`show`; пусто/`multi` — оба); `year` 1888..2100 — жёсткий фильтр; `limit` 1..25 (по умолчанию 12); `language=ru\|en` (по умолчанию из настроек). Ответ 200: `available`, `provider:"tmdb"`, `reason`, `items:[{tmdb_id, kind:"movie"\|"tv", title, original_title, year, poster, overview}]`, `total`, `truncated`, `attribution:"Metadata by TMDB (themoviedb.org)"`. Кэш 5 мин; без ключа/при ошибке — 200 `available:false`, `reason` (`missing_credential`, `invalid_credential`, `provider_error`, `demo_mode`). |
| `GET` | `/api/titles/{id}` | `title`, `episodes`, `progress` (серии и прогресс сериала). |
| `GET` | `/api/titles/{id}/related?limit=` | Локальные «похожие» по жанрам (по умолчанию 12). |
| `GET` | `/api/titles/{id}/recommendations?limit=` | Рекомендации TMDB (по умолчанию 12); `available`, `provider`, `reason` (`not_matched`, `missing_credential`, …), `items`. |
| `GET` | `/api/titles/{id}/media` | Трейлеры, кадры и состав из TMDB (с 17:23): `ok, available, provider, reason, trailer{key, site, type, name, official, language, published_at}|null, videos[{key, site, type, name, official, language, published_at}], images{backdrops[], posters[]}, cast[{name, character, tmdb_id}]`. Лучший трейлер выбирается на сервере (официальный YouTube Trailer, язык ru/en, иначе неофициальный ru/en с `official:false`). Кэш 10 мин, в БД не пишется. Без TMDB/не привязан/ошибка → 200 `available:false` + `reason` (`demo_mode`, `missing_credential`, `not_matched`, `provider_error`); 404 — неизвестный тайтл. |
| `GET` | `/api/people/{person_id}` | Киноперсона TMDB (с 17:23): `ok, available, provider, reason, tmdb_id, name, biography, profile, filmography[{tmdb_id, kind, title, year, character, poster, rating, library_title_id}], in_library[], attribution`. Кэш 7 дней; `in_library` (какие работы есть в локальном каталоге) пересчитывается на каждый запрос. Нечисловой/нулевой id → 400; ненайденный → 200 `available:false, reason:"not_found"`. |
| `GET` | `/api/home/rails` | Умные полки Главной (с 17:23, локально, без сети): `{ok:true, rails:[{id, items[]}], generated_at}`. Возможные `id`: `next_up` (следующая серия), `finish` (досмотреть), `start` (начать сериал из локальной библиотеки), `revisit` (пересмотреть); пустые полки не отдаются (`rails:[]`). Элемент: `title_id, title, kind, year, poster, backdrop, rating, action, episode?, progress?, remaining_min?, updated_at, name_en?`. `/api/bootstrap.continue` и `/api/progress/continue` не изменены. |
| `POST` | `/api/mood/pick` | «Что посмотреть вечером» (с 17:23, локальная эвристика, без AI/сети). Тело `{mood?, duration_max_min?, with_whom?, include_watched?, exclude?}`: `mood` — `лёгкое\|серьёзное\|страшное\|смешное\|романтика\|научная фантастика` (+англ. алиасы), `with_whom` — `один\|вдвоём\|семья`, `duration_max_min` 15..600, `include_watched` по умолчанию false, `exclude` — id исключаемых тайтлов. 200 → `{ok, mood, with_whom, duration_max_min, candidates, items, total, matched, relaxed[], message}`; `candidates/items` — до 5 `{title_id, reason, why, score, title}`; `relaxed` — какие критерии пришлось ослабить. Неизвестные значения → 400. |
| `POST` | `/api/mood/random` | «Случайный фильм» (с 17:23): `{exclude?: [ids], favorites_only?: bool}` (пустое тело допустимо) → 200 `{ok, title_id, title, item, reset, message}`; без повторов из `exclude`, когда все варианты показаны — `reset:true` и круг начинается заново; пустая библиотека/избранное → `title:null` и подсказка в `message`. |
| `POST` | `/api/titles/{id}/metadata` | Обогатить один тайтл из TMDB. |
| `POST` | `/api/titles/{id}/match` | Ручное сопоставление с TMDB (с 15:51). Тело `{ "tmdb_id": 1396, "kind": "tv", "language": "ru" }` (`tmdb_id` — число или строка `"movie:603"`/`"tv:1396"`; альтернатива `provider_item_id`). 200 → `ok, title_id, tmdb_id, kind, changed, already_matched, previous_tmdb_id, episodes {total, renamed, created, failed}, episodes_count, title`; смена id заменяет описательные поля и обновляет эпизоды в существующих сезонах, локальный `id`/`kind` и прогресс сохраняются; `kind_mismatch`/`not_found` → 422, кривой id → 400, нет тайтла → 404, без creds → 503. `PATCH` — тот же обработчик. |
| `GET` | `/api/titles/{id}/sources` | `items`, `hint`, `code`, `total`, `playable_count` (см. выше). |
| `GET` | `/api/progress/continue` | Список «Продолжить просмотр». |
| `GET/DELETE` | `/api/progress` | Все сохранённые позиции (`{ items: [WatchProgress…], total }`, новые сверху, включая watched и < 15 с) / очистить все позиции (`{ ok: true, removed: N }`; избранное, история поиска и настройки не трогаются). |
| `GET/PUT/POST/PATCH/DELETE` | `/api/progress/{item_id}` | Позиция просмотра. `PUT` (и `PATCH`-алиас): `title_id`, `episode_id?`, `season?`, `episode?`, `position_secs`, `duration_secs`, `speed?`, `audio_track?`, `subtitle_track?`, `subtitle_offset_ms?`. `POST` (с 16:52:28) — полный алиас `PUT` для `navigator.sendBeacon`: разбирает JSON из сырого тела независимо от `Content-Type` (в т.ч. `text/plain`), валидация/ответ (200 `WatchProgress`) те же; `item_id` в теле должен совпадать с URL (иначе 400), неизвестный тайтл → 404, битый/неполный JSON → 400, чужой `Origin` → 403. `DELETE` — удалить запись. Порог «Просмотрено» с 15:51: `position ≥ 90 %` длительности (`watched_at` с допуском `min(300 с, 10 % duration)`; 52-секундный ролик watched с 46,8 с, а не с первой секунды, legacy-флаги при старте сервера пересчитываются). В «Продолжить» попадает по-прежнему с 15 с. |
| `GET/PUT/PATCH` | `/api/settings` | Настройки приложения. `PUT` (и `PATCH`-алиас) принимает полный объект или частичный патч; неизвестное поле/неверное значение → 400/422. С 15:51 в `GET`/ответе: `language, theme, reduced_motion, density, autoplay_next, resume_from_position, preferred_audio_language, preferred_subtitle_language, subtitles_enabled, subtitle_size (small\|medium\|large), subtitle_background (none\|translucent\|solid), playback_speed (число 1.0\|1.25\|1.5), skip_intro, plugin_lan_access, last_source_by_title` (старые JSON без новых полей получают дефолты). |
| `POST` | `/api/data/reset` | `{ "progress": bool, "history": bool }` (по умолчанию оба false — пустое тело ничего не меняет) → `{ ok: true, removed: { progress: N, history: M } }`. Избранное и настройки не трогает. |
| `GET` | `/api/export` | Резервная копия пользовательских данных: `{ ok: true, backup: { schema: "kadr.backup.v2", app: "KADR", exported_at, favorites: [id…], progress: [WatchProgress…], settings, search_history: [запрос…], watchlist, personal_ratings, collections, tags, title_tags } }` (v2 — строгое надмножество v1, добавлено с 17:09; на 19:00 — 12 ключей, **закладки `bookmarks` и календарь в бэкап не входят**). Пути к файлам, креды и индекс библиотеки не входят. |
| `POST` | `/api/import` | Импорт бэкапа (`{ backup: {…} }` или сам объект; лимит тела 2 МБ). Принимаются `kadr.backup.v1` и `kadr.backup.v2`; старые файлы без новых ключей (`watchlist`, `personal_ratings`, `collections`, `tags`, `title_tags`) импортируются как раньше. `favorites?`, `progress?` (обязательны `title_id`, `position_secs`, `duration_secs`; `item_id` вычисляется заново), `settings?` (частично; `schema_version`, `plugin_lan_access`, `last_source_by_title` не перезаписываются), `search_history?`, `replace?` (по умолчанию true — замена списков; false — слияние). Сначала валидируется всё; ошибка → 400 и ничего не меняется. 200 → `ok, replace, favorites {imported, removed, skipped_unknown}, progress {imported, removed, failed}, settings {applied}, search_history {imported}` + счётчики персональных списков. |
| `GET` | `/api/favorites` | `{ "items": [<полный Title>…], "ids": […], "total": N }`. |
| `PUT/DELETE` | `/api/favorites/{title_id}` | Добавить/убрать из избранное. |
| `GET` | `/api/watchlist` | «Смотреть позже» (с 17:11): `{items:[{title_id, added_at, title?, rating?, watched?}], ids:[…], total}` — `added_at DESC`; для «осиротевших» записей `title:null`, чтобы клиент мог предложить удаление. |
| `PUT/DELETE` | `/api/watchlist/{title_id}` | `PUT` — идемпотентно добавить (повторный сохраняет исходный `added_at`) → `{ok, entry, title_id, added_at, in_watchlist:true}`; неизвестный тайтл → 404. `DELETE` — идемпотентно убрать → `{ok, removed, title_id, in_watchlist:false}`; избранное, оценки и прогресс не затрагиваются. |
| `GET` | `/api/ratings` | Личные оценки/отметки «Смотрел» (с 17:13): `{items:[{title_id, rating, watched, updated_at}], total}` (свежие сверху). |
| `GET/PUT/DELETE` | `/api/ratings/{title_id}` | `GET` → `{title_id, rating, watched, updated_at}` (null-поля, если не задано). `PUT` — частичный upsert `{rating?: 1..10\|null, watched?: bool}`; оценка вне 1..10 или неверный тип → 422, неизвестный тайтл → 404, идемпотентно. `DELETE` → `{ok, removed}`. |
| `GET/POST` | `/api/collections` | `GET` → `{ok:true, collections:[{id, name, description?, title_ids[], count, created_at, updated_at}], total}`. `POST {name, description?}` → 201 `{ok:true, collection}`; без `name` → 400. |
| `GET/PATCH/DELETE` | `/api/collections/{id}` | `GET` → `{ok, collection, items:[полные Title…], missing_ids[]}` (404 — нет коллекции). `PATCH {name?, description?}` (`description:null` очищает) → `{ok, collection}`. `DELETE` → `{ok, deleted}` (тайтлы библиотеки не трогаются). Нечисловой/неизвестный id → 404. |
| `PUT/DELETE` | `/api/collections/{id}/items/{title_id}` | `PUT` → `{ok, added:bool, collection}` (идемпотентно; неизвестный тайтл → 404); `DELETE` → `{ok, removed:bool, collection}` — тайтл убирается из коллекции, сама коллекция остаётся. |
| `GET` | `/api/tags` | Справочник тегов: `{ok:true, tags:[{…, count}]}` (нормализация trim+lower). |
| `GET/PUT` | `/api/titles/{id}/tags` | `GET` → `{ok, title_id, tags:[…]}` (404 — неизвестный тайтл). `PUT {tags:["семья","Новый год"]}` — полная замена тегов тайтла (новые создаются) → `{ok, title_id, tags}`; не массив строк → 400. |
| `GET` | `/api/titles/{id}/watch-providers?region=RU` | Легальные площадки: данные JustWatch через TMDB. `region` — две латинские буквы (по умолчанию `RU`); ответ: `available`, `provider`, `reason` (`not_matched`, `missing_credential`, `provider_error`, …), `region`, `link`, `groups {flatrate, free, ads, rent, buy}`, `total`, `attribution: "JustWatch"`, `attribution_text`, `terms`. Кэш 24 ч, ошибки не кэшируются; всегда 200 (404 — неизвестный тайтл, 400 — кривой регион). |
| `POST` | `/api/library/scan` | Тело `{ "path": "D:\\Movies" }` — защищённый скан папки, импорт и привязка файлов, честные счётчики. С 18:17:09 инвалидирует кэш каталога сразу после скана — новый тайтл сразу виден в `/api/catalog` и `/api/bootstrap` (раньше до ~60 с/перезапуска). |
| `POST` | `/api/library/metadata` | Массовое обогащение каталога из TMDB (идемпотентно; без ключа — `available:false`). |
| `GET` | `/api/play/{source_id}` | Байты локального файла: `Accept-Ranges: bytes`, 200/206/416, `Content-Range`. |
| `GET` | `/api/play/{source_id}/subtitles` | `items` (каждая дорожка с `ok`, `cues`, `format`, `cached`, `sdh`, **`type`**: `subtitles` — обычные, `captions` — SDH/CC для слабослышащих, `descriptions` — аудиодескрипция/тифлокомментарий), `skipped` (`id`, `language`, `reason`), `playable_count`, `source_id`. Битые не ломают ответ; `X-Kadr-Skip-Broken-Subtitles: 1` убирает их из `items`. Классификация — `sc_subtitles::classify_subtitle_type` по меткам дорожки (`SDH`, `CC`, `AD`, «для слабослышащих», «тифлокомментарий»). |
| `GET` | `/api/play/{source_id}/subtitles/{track_id}` | Валидная дорожка — 200 `text/vtt; charset=utf-8` (экранированный текст) + `X-Kadr-Subtitle-Cache: hit\|miss`; битая — 422 JSON; неизвестный id — 404. |
| `GET` | `/api/play/{source_id}/subtitles/search?lang=ru,en&query=&season=&episode=&limit=` | OpenSubtitles (opt-in): без ключа — 200 `available:false, reason:"missing_credential", items:[]`; с ключом — `available:true, provider:"opensubtitles", query, items` (кандидаты) или 200 `available:false, reason:"invalid_credential\|rate_limited\|provider_unreachable\|provider_error\|not_found"`. Неизвестный source → 404, кривые параметры → 400. |
| `POST` | `/api/play/{source_id}/subtitles/download` | Тело `{ file_id, language?, season?, episode? }`. Без ключа → 503; с ключом скачивает и кэширует → 200 `{ ok, provider, attribution, content_hash, language, format, cues, size_bytes, track_id: "cached:<hash>", source_id, file_name }`. Ошибки: 422 (провайдер/политика/невалидный файл), 403/429/404/502. |
| `GET` | `/api/play/{source_id}/timeline` | Таймлайн источника (task-70, с 18:59): `{source_id, chapters:[{start_ms, title, end_ms?}], segments:[{kind, start_ms, end_ms, source, title?}], trickplay:{status:"ready"\|"pending"\|"unavailable", vtt_url, sheets[], tiles[{sheet,start_ms,end_ms,x,y,w,h}], reason?, …}, warnings[]}`. Главы — JSON-sidecar/NFO/ffprobe; `kind` сегментов `intro\|recap\|credits\|preview\|commercial`, `source` `manual\|nfo\|chapters\|file\|detected`; trickplay — WebP-спрайты 160×90, 5×5 на лист, плитка на 10 с (ленивая фоновая генерация ffmpeg: первый ответ `pending`, опрос до `ready`). Кэш — `SC_TIMELINE_CACHE_DIR` или `<папка БД>/trickplay`. Без ffprobe/ffmpeg → пустые главы и `trickplay.status:"unavailable"` с причиной; неизвестный source → 404 `media source not found`; в demo — пусто/404. |
| `GET` | `/api/play/{source_id}/timeline/trickplay.vtt` · `/api/play/{source_id}/timeline/trickplay/{file}` | WebVTT со спрайтами (`sprite-N.webp#xywh=x,y,w,h`) и сам WebP-лист (`sprite-N.webp`) из кэша; 404, пока не сгенерировано. |
| `GET` | `/api/titles/{id}/bookmarks` | Закладки тайтла (task-71, с 18:59): `{title_id, items:[{id, title_id, source_id?, episode_id?, time_ms, note?, created_at}], total}` — по `time_ms`; 404 для неизвестного тайтла. |
| `POST` | `/api/titles/{id}/bookmarks` | Создать закладку: `{time_ms, source_id?, episode_id?, note?}` → **201** `{ok:true, bookmark, item}` (оба — созданная запись); кривое тело → 400, неизвестный тайтл → 404, невалидные поля → 422. |
| `DELETE` | `/api/titles/{id}/bookmarks/{bookmark_id}` | Удалить закладку → `{ok:true, removed:bool, id, title_id}`; нечисловой/неизвестный id → 404 `bookmark not found`. |
| `GET` | `/api/calendar?today=&from=&to=&refresh=` | Календарь премьер сериалов (task-65, с 18:59, `calendar_api.rs`): `{ok:true, available:true, reason:null, today, from, to, days:[CalendarDay…], items:[CalendarItem…], total, upcoming_titles, timezone:null}` — окно по локальным датам клиента (`today` `YYYY-MM-DD`, по умолчанию локальная дата сервера; `from` не раньше today; `to` по умолчанию from+30); читает кэш `airing_schedule` (миграция v5) + локальный фолбэк по будущим `episodes.air_date`. Без TMDB — 200 `available:false, reason:"missing_credential", items:[]`. На `:8788` (19:00): `from:"2026-12-22", to:"2027-01-21", days:[], items:[], total:0, upcoming_titles:18`. |
| `POST` | `/api/calendar/refresh` | Принудительное обновление расписаний из TMDB: тело `{title_ids?: string[]}` (или пустое `{}`) → итог обновления (фоновый refresh также запускается при чтении `/api/calendar`, не чаще `AIRING_REFRESH_INTERVAL_HOURS` = 6 ч). |
| `GET` | `/api/titles/{id}/airing` | Расписание одного сериала для деталки: `{ok:true, available:true, reason:null, title_id, kind, today, tracked, is_favorite, is_started, has_new_episode:bool, on_the_air:bool, status:"Ended"\|…, next_episode\|null, upcoming[], release_group:null}` — бейдж «Новая серия», если эпизод выходит сегодня/в будущем. На `:8788` для «Во все тяжкие» (19:00): `status:"Ended", has_new_episode:false, upcoming:[], tracked:true`. |
| `GET` | `/api/play/{source_id}/subtitles/{track_id}/search?q=&limit=` | Поиск по тексту дорожки на сервере (с 17:14; работает для sidecar и `cached:<hash>`): 200 `{source_id, track_id, q, total, items:[{start_ms, end_ms, text}]}`; без учёта регистра, `ё→е`, пробелы схлопываются. `q` длиннее 200 символов → 400, `limit` по умолчанию 100, максимум 500; 404 — неизвестный source/track, 422 — битая дорожка. |
| `GET` | `/api/plugins` | Реестр плагинов (с 17:17): `{ok:true, plugins:[PluginSummary], count, scannedAt}`. `PluginSummary`: `id, name, version, apiVersion, schemaVersion, runtime, kinds[], capabilities[], enabled, valid, state, health, healthCheckedAt, description, homepage, license, icon, permissions{…}`; невалидные пакеты тоже попадают в список (`valid:false, state:"invalid"`). Сканируются `SC_PLUGINS_DIR`, `<data_dir>/plugins` и `./plugins`. **С 18:59 (`manifest_v3`, хост понимает schema_version 1, 2 и 3):** v3-плагины валидны — `org.kadr.youtube.official` (embed/official_embed), `org.kadr.watch-availability.tmdb` (availability_only), `org.kadr.iptv-public` (source-provider/official_api, community, prerelease разрешён); строгая политика `source_kind` (`public_domain`, `official_embed`, `official_api`, `own_server`, `availability_only`), `SOURCE_KIND_POLICY`/`V3_CAPABILITIES` сверяются тестом с `schemas/plugins/*.json`. На `:8788` (19:00): `count:4`, `valid:true` у всех, `enabled:true, health:"ok"` только у `org.kadr.archive-public-domain`. |
| `POST` | `/api/plugins/rescan` | Пересканить папки плагинов → `{ok, added[], total, …}`. |
| `GET` | `/api/plugins/{id}` | Карточка плагина + сырой JSON манифеста: `{ok:true, plugin:{…PluginSummary, manifest:{…}}}`; неизвестный id → 404 `{ok:false, error:"not_found", reason}`. |
| `POST` | `/api/plugins/{id}/enable` · `/disable` | Идемпотентно включить/выключить (без тела) → `{ok, changed, state, health, …}`; состояние пишется в `state.json` на диске. Enable невалидного/карантинного → 409 `invalid_plugin`; неизвестный → 404; внутренняя ошибка → 500. |
| `GET` | `/api/plugins/{id}/logs` | Кольцевой лог плагина: `{ok, count, capacity:200, records:[{ts, level, message}]}` (в памяти + файл `logs/<id>.log` JSONL ≤ 64 КиБ). |
| `POST` | `/api/plugins/{id}/health` | Health-check-заглушка MVP → `ok` у включённого валидного, `unknown` у выключенного/невалидного (реальной сетевой проверки нет). |
| `GET` | `/api/sources/providers` | Активные онлайн-источники (с 17:11): `{ok:true, available:bool, providers:[{id, name, version, capabilities[], hosts[]}], reason, maxItemsPerProvider:8}`; при отсутствии включённых плагинов — `available:false, reason:"no_enabled_sources", providers:[]`. На `:8788` (18:01): `available:true`, `providers:[org.kadr.archive-public-domain]`. |
| `POST` | `/api/sources/search` | `{q, page?, kind?}` (q — строка ≤ 200 символов; пустой/пробельный → 200 `{ok:true, candidates:[], took_ms:0}` без вызова провайдеров; отсутствует/не строка → 400) → 200 `{ok:true, candidates:[{id, provider, item_id, title, protocol(hls/dash/mp4/webm/other), quality{height,width,bitrate_kbps,video_codec,codec,hdr,audio_langs,…}, score, playable, expires_at, …}], took_ms, cached, available}`. Ошибки `{ok:false, error, reason}`: 400 `bad_request`, 422 `policy_violation`, 504 `timeout`, 502 `upstream_error`, 403 `forbidden`, … Всегда только http/https, без учётных данных, allowlist хостов плагина ∪ глобальный. |
| `POST` | `/api/sources/resolve` | `{pluginId?, itemId, candidate_id?}` (также `item_id`/`provider`) → 200 `{ok:true, playUrl, direct, proxyUrl, sid, protocol, pluginId, candidate_id, headers, hls_js, startLevel, candidates:[…], took_ms}`; 404 `plugin_not_found`/`item_not_found`/`no_candidate`/`candidate_not_found`, 422 `policy_violation`, 504 `timeout`, 502 `upstream_error`. **С 18:59 (task-53)** регистрирует `ProxySession` для всех кандидатов и добавляет `proxyUrl`, `sid`, `candidates[i].proxyUrl`; для HLS/DASH `playUrl` = прокси-URL (`direct:false`), для MP4/WebM `playUrl` остаётся прямым (`direct:true`), `proxyUrl` доступен для форсированного прокси (`SourcesState::with_force_proxy`). С 17:55:58 (allowlist Archive в `sc-source-engine`): `resolve` отдаёт поток только для item из выдачи провайдера — для Archive это 22 разрешённых пункта каталога; любой другой `itemId` → 404 `no_candidate`. |
| `POST` | `/api/sources/probe` | Пробы кандидата (task-53, с 18:59): тело `{candidate_id}` (или `candidateId`) — только для `sid`, зарегистрированного `POST /api/sources/resolve` → 200 `{ok, protocol, ttfb_ms, rtt_ms, throughput_kbps, variants:[{bandwidth,width,height,codecs,frame_rate}], height, width, bitrate_kbps, cached, error, candidate_id}`; HLS — по `EXT-X-STREAM-INF` плейлиста, MP4/WebM/DASH — `Range: bytes=0-524287`; cap 1500 мс, кэш 300 с (ошибки 45 с). 400 без `candidate_id`, 404 `unknown_session` (не резолвили/истекла 30-мин сессия), 403 `host_not_allowed`, 422 `policy_violation`, 502 `upstream_error`. |
| `ANY/OPTIONS` | `/api/proxy?u=<base64url>&sid=<candidate_id>&p=<pluginId>` | Локальный медиапрокси (task-53/F2, с 18:59, `proxy_api.rs`; `GET`/`HEAD`/`OPTIONS`): `u` — base64url без padding абсолютного upstream-URL, `sid` — id кандидата из `resolve`, `p` — pluginId. Каждый запрос: URL проверяется политикой хостов сессии (хосты плагина + `*.`-wildcard ∪ глобальный allowlist ∪ узкое правило `archive.org → dnNNN.{ca,us}.archive.org`), DNS-проверка (private/loopback/link-local/CGNAT запрещены), ручной follow редиректов ≤ 5 с перепроверкой **каждого** хопа; HLS-плейлисты переписываются на прокси (дочерние URI, `EXT-X-KEY` только `NONE`/`AES-128` — ключ тоже через прокси, любой DRM/`SAMPLE-AES` → 422 `policy_violation`), SRT→VTT, Range/206/HEAD пробрасываются потоком, только безопасные заголовки (без `Set-Cookie`/hop-by-hop/upstream CORS), CORS для loopback-origin, `x-kadr-proxy: 1`, `x-kadr-proxy-cache: hit\|miss`; кэш VOD/master 30 с, live 1 с, субтитры 20 мин; ≤ 16 соединений (503 `too_many_connections`); нет `u`/`sid` → 400 `bad_request`, неизвестная сессия → 404 `unknown_session`, не-HLS на `.m3u8` → 502 `bad_playlist`. В окружении `SC_SOURCES_DEV_LOOPBACK=1` — только для dev. |
| `GET/POST` | `/api/sources/metrics` | `GET` → `{ok, searches, candidates, errors, avg_ms, cache_hits, resolves, policy_rejections, playback:{sessions, max_sessions, starts, startup_ms{avg,p50,p95}, rebuffer_ratio{avg}, avg_bitrate…}}`. `POST` — событие/сессия воспроизведения `{provider?, candidate_id?, startup_ms?, ttfb_ms?, rebuffer_ratio?, avg_bitrate_kbps?, switch_count?, playtime_ms?, events?}` → `{ok, stored, sessions}`; хранится в `data/playback-metrics.json` (≤ 100 сессий). Только loopback (`loopback_guard`). |

> **Хронология прод-сборок бэкенда.** 15:51:53 (18 976 256 Б) — этапы 0–2: `/api/favorites`,
> `/api/search/history`, `watch-providers`, фильтры `/api/catalog`, устойчивые субтитры,
> `POST/PATCH /api/titles/{id}/match`, OpenSubtitles opt-in, новые поля настроек, `/api/progress`,
> `/api/history`, `/api/data/reset`, `/api/export`/`/api/import`, порог `watched ≥ 90 %`.
> 16:20:56 — `GET /api/discover/search`. 16:52:28 — `added_at` в `/api/catalog`,
> `POST /api/progress/{item_id}` (алиас PUT для `sendBeacon`), код LAN-пульта. 17:23:32 —
> коллекции/теги, mood, умные полки, watchlist/оценки, трейлеры/актёры, типы субтитров,
> плагины и онлайн-источники. 17:44:10 — та же волна с починкой mojibake в ответах плагинов/источников; вручную включён `org.kadr.archive-public-domain`. 17:55:27 — промежуточная сборка. 17:55:58 (23 339 520 Б, allowlist Archive: `resolve` вне 22 разрешённых пунктов → 404 `no_candidate`); **18:17:09 (23 339 520 Б, финальная, `:8788`/`:8794` перезапущены 18:17:11)** — инвалидация кэша каталога сразу после `/api/library/scan` (новый тайтл виден без ожидания ~60 с/перезапуска). Фронт: 17:39:48 (1 244 747 Б) → 17:51:00 (1 247 193 Б) → 17:55:27 (промежуточная) → **17:59:22 (1 248 208 Б, gzip 436.66 kB, финальная)** — фикс фокуса клавиатуры звёзд оценки и свежести коллекций (`kadr:collections-changed` + refetch по focus).

> **LAN-пульт (backend в проде с 16:47:40; на `:8788` выключен).** Без `SC_REMOTE_ENABLED=1`
> `/api/remote/pairing/start` → 503, `/api/remote/status` → `enabled:false`, LAN-сокет не создаётся.
> При включении (`SC_REMOTE_ENABLED=1`, `SC_REMOTE_PORT` по умолчанию 8790, `SC_REMOTE_BIND` —
> только `0.0.0.0`/приватные/loopback): `/api/remote/status | pairing/start | devices/{id}/revoke |
> devices/revoke-all | commands` (long-poll `after`, `wait`, `timeout_ms` ≤ 30000) `| state |
> state/clear` на loopback + LAN-слушатель с WebSocket `/remote/ws`, страницей пульта `/remote`,
> pairing-кодом и токеном устройства (привязки в памяти — рестарт = перепривязка; без изменений
> схемы БД); v1 — команды `play/pause/toggle/seek/seek_by/next/prev/stop` + state.
> Фронт хоста («Пульт» в дровере → `RemotePairing`, `remote.ts`) в прод-бандле (финал 17:59:22) есть;
> на `:8788` панель показывает «Пульт выключен на сервере». Подробно — `backend/report-lan.md`.

> **Глобального `GET /api/search` нет** — поиск идёт через `GET /api/catalog?q=…` (клиентская
> фильтрация в `BrowseView`); `/api/discover/search` — только кандидаты TMDB для ручного
> сопоставления в `MatchDialog`.

## CLI (`sc`)

Глобальная опция `--db <путь>` (`SC_DB`) задаёт файл SQLite; если она не задана, используется
`SC_DATA_DIR\superpupercinema.db` (по умолчанию `.\data\superpupercinema.db` от текущего
каталога). Запуск из корня: `.\target\debug\sc.exe <команда>` или `cargo run -p sc-cli -- <команда>`.

| Команда | Назначение |
| --- | --- |
| `scan <корни...> [--id] [--name] [--json]` | Проиндексировать видеофайлы папок в `library_files` (без создания тайтлов; для каталога — скан в UI/`run.ps1 -MediaPath`). |
| `list [--query] [--kind movie\|series] [--limit] [--json]` | Каталог тайтлов. |
| `search <запрос> [--kind] [--limit] [--json]` | Поиск по локальному каталогу. |
| `import-nfo <путь> --id <id> [--json]` | Импортировать один фильм или сериал из Kodi NFO (по этому пути работает сид PD-фильмов). |
| `plugin validate <файл> [--json]` | Строго проверить декларативный JSON-манифест плагина. |
| `source check [--kind local\|manual\|jellyfin] …` | Проверить источник без сохранения состояния (локальные корни, URL, Jellyfin). |
| `metadata search <запрос>` / `import <item_id>` / `episodes <title_id> --season N` | TMDB (только с `SC_TMDB_KEY`/`SC_TMDB_TOKEN`). |
| `subtitles sidecar <видео> [--json]` | Список субтитров рядом с видео. |
| `progress set <item_id> <title_id> --position --duration …` / `list` / `clear` | Позиция просмотра и «Продолжить просмотр». |
| `settings show` / `settings set [--language ru\|en] [--theme] [--reduced-motion] …` | Настройки приложения. |
| `health list [--json]` | Сохранённое здоровье источников. |
| `serve [--port 8787] [--ui ui/dist/index.html] [--demo]` | Браузерный UI + HTTP API на `127.0.0.1` (`--demo` — вымышленный каталог в памяти, пользовательская база не открывается). |

Переменные окружения:

| Переменная | Назначение |
| --- | --- |
| `SC_DB` | Путь к файлу SQLite (приоритетнее `SC_DATA_DIR`; можно задать и через `--db`). |
| `SC_DATA_DIR` | Каталог данных по умолчанию (`<SC_DATA_DIR>\superpupercinema.db`). |
| `SC_TMDB_KEY` / `SC_TMDB_TOKEN` | API-ключ или Bearer-токен TMDB. Без них каталог, скан, поиск, прогресс, локальное видео и субтитры работают, а обогащение, discover и рекомендации сообщают `missing_credential`. |
| `SC_JELLYFIN_URL` / `SC_JELLYFIN_KEY` / `SC_JELLYFIN_USER_ID` | Jellyfin (для `source check --kind jellyfin`). |
| `SC_OPENSUBTITLES_KEY` / `SC_OPENSUBTITLES_USER` / `SC_OPENSUBTITLES_PASSWORD` / `SC_OPENSUBTITLES_USER_AGENT` / `SC_SUBTITLE_CACHE_DIR` | OpenSubtitles — только при наличии ключа (opt-in); иначе `search` отвечает `available:false, reason:"missing_credential"`. |
| `SC_REMOTE_ENABLED` / `SC_REMOTE_PORT` / `SC_REMOTE_BIND` / `SC_REMOTE_TOKEN_TTL_SECS` / `SC_REMOTE_MAX_DEVICES` | LAN-пульт (task-37, `report-lan.md`): по умолчанию выключен; `1/true/yes/on` включает отдельный LAN-слушатель (порт по умолчанию 8790, bind по умолчанию `0.0.0.0` — принимаются только `0.0.0.0`, приватные RFC1918, link-local и loopback; TTL токена 86400 с; максимум 5 устройств). Без флага LAN-сокет не создаётся, `/api/remote/status` → `enabled:false`, `pairing/start|state|clear` → 503. В проде выключен. |
| `SC_SOURCES_DEV_LOOPBACK` | `1` разрешает прокси/движку обращаться к loopback-адресам (только для dev и тестов; в проде не задавать). |
| `SC_TIMELINE_CACHE_DIR` | Каталог кэша trickplay-спрайтов (`<папка>/<key>/sprite-N.webp` + `meta.json`); по умолчанию `<папка БД>/trickplay`. |
| `SC_PLUGINS_DIR` | Каталог плагинов; если задан — вместо `<data_dir>/plugins` и `./plugins` сканируется только он. |

Секреты не печатаются в справке; передавайте ключи только через окружение, не аргументами.
URL-кандидаты в выводе сокращаются.

## Управление: клавиатура, пульт, мышь

Единая карта ввода для клавиатуры и USB-пульта (стрелки, `Enter`, `Esc`, `Backspace`,
`PageUp/PageDown`, `Home/End`); мышь и тач работают параллельно. Управляемые элементы имеют
`data-row`, а обход сеток идёт по геометрии (`getBoundingClientRect`), поэтому сохраняется на
любом числе колонок.

### Меню «Дымка» (навигация)

- **Мышь:** наведите курсор на левый край (зона 12 px) — откроется превью панели; оно не забирает
  фокус и закрывается, когда курсор уходит из панели. Клик по кнопке `≡ МЕНЮ` или по пункту/пустой
  области панели закрепляет меню; клик по затемнению, крестику или повторный клик по кнопке
  закрывает его. На узких экранах есть тач-кнопка «Меню».
- **Клавиатура/пульт:** `←` с первого элемента ряда, чипа, кнопки hero или карточки открывает
  меню и ставит фокус на текущий раздел (`nav0…`). В открытом меню: `↑`/`↓` — по пунктам,
  `Enter` — перейти, `→` — закрыть и вернуть фокус на контент, `Esc`/`Backspace` — закрыть и
  вернуться на исходный элемент, `Tab`/`Shift+Tab` — цикл внутри панели (не выходит в фон).
  При превью, открытом наведением, первый осознанный ввод (`Tab`, `Enter`, `Space`, `↑`, `↓`)
  закрепляет меню и переводит фокус внутрь. `aria-modal` выставляется только закреплённому
  меню, не превью.
- Крайние случаи: в поле поиска `↑` или `←` при карете в самом начале строки открывает меню
  (пока каретка не в нуле, `←` двигает её); на вкладках `←`/`→` переключают вкладки, а с первой
  вкладки страницы («Моё») `←` открывает меню; в открытом `MenuSelect` `←`/`→` двигают выделение
  по пунктам. После закрытия меню по `Esc`/`→` фокус возвращается на исходный элемент.

### Контент и шиты

- `↑/↓/←/→` — перемещение по строкам и колонкам; в сетках каталога/«Моё» — визуально по ближайшей
  карточке. Если в направлении больше нет элементов, список/деталка плавно прокручиваются.
- `Enter` — активировать карточку/кнопку (открыть деталку, запустить и т. д.).
- `PageDown`/`PageUp` — прокрутка активной панели (деталка, шит, основная область) на ~82 %
  высоты; `Home`/`End` — к началу/концу. В поле ввода (например, путь к папке) `Home`/`End`
  работают как обычно, а `Backspace` не закрывает шит; `Esc` закрывает шит/деталку и возвращает
  фокус на элемент, откуда пришли.
- **Деталка:** `←/→` на вкладках переключают «О фильме/О сериале», «Актёры и команда», «Серии»,
  «Похожие»; `↓` с вкладок ведёт к контенту и эпизодам или прокручивает вниз. Сериал открывается
  сразу на «Серии». Длинный список серий листается `↓`/`↑` (фокус по строкам), `PageDown`/`End`.
- **`MenuSelect` (Жанр, Сортировка):** `Enter`/`Space` на закрытой кнопке открывают список с
  фокусом на активном пункте; стрелки с закрытой кнопки уходят в spatial-обход страницы (`↓` — к
  карточкам, `↑`/`←`/`→` — по соседним контролам/вкладкам, `←` с первого контрола открывает
  «Дымку»). В открытом списке `↑`/`↓`, `Home`/`End`, `PageUp`/`PageDown` перемещают фокус;
  `Enter`/`Space` применяют выбор и переводят фокус на первую карточку; `Esc`/`Tab` закрывают без
  изменения; `↑` с первого пункта закрывает список и возвращает фокус на кнопку, `↓` с последнего
  пункта закрывает список и переводит фокус на первую карточку.
- **Поиск:** фокус в поле `#query`; `↓`/`↑` ходят по подсказкам (`Esc` из подсказок возвращает в
  поле), `Enter` открывает подсказку, единственное совпадение или (при нуле совпадений) переводит
  фокус на первую карточку. `↑` или `←` при карете в самом начале строки открывает «Дымку» на
  разделе «Поиск»; `Esc` из меню возвращает фокус в поле.
- **Настройки:** `↑`/`↓` по строкам доходят до поля «Путь к папке» и кнопки «Сканировать»;
  `Enter` в поле запускает скан.

### Плеер

- `Space` — пауза/воспроизведение; `Enter` при скрытом OSD — тоже пауза/воспроизведение
  (просто показать OSD без переключения — `Enter` на видимом OSD).
- При скрытом OSD `←`/`→` — перемотка на ±10 с. Клик по видео показывает OSD; повторный клик,
  когда OSD виден, — пауза/воспроизведение.
- На видимом OSD кнопки достижимы `Tab`/стрелками: «Назад», «−10 с», «Пуск/Пауза», «+10 с»,
  таймлайн (клик по полосе перематывает), «Звук» (mute; `↑`/`↓` при фокусе на регуляторе
  меняют громкость шагом 5 %), «Субтитры» (цикл), «Источник» (назад к выбору источника),
  «Во весь экран».
- `Esc`/`Backspace` — выйти из плеера (позиция сохраняется). Воспроизведение стартует с места
  остановки при включённой настройке «Продолжать с места остановки».

## Известные ограничения

- **Браузерный плеер, не libmpv.** Сервер отдаёт исходные байты без транскодинга; форматы,
  которые не умеет декодировать браузер (часть MKV/AVI/MOV, экзотические кодеки), не
  воспроизводятся — UI честно сообщает об ошибке. HDR/4K-гарантий нет.
- **Локальные файлы + один онлайн-провайдер.** Ручные HTTP/HLS-ссылки и Jellyfin проверяются
  CLI/сервисами, но в `/api/play` и UI не подключены. С 17:11–17:44 работает цепочка
  `POST /api/sources/search|resolve` → прямой MP4/WebM в текущем `<video>` для включённых
  плагинов-провайдеров (на `:8788` включён один — `org.kadr.archive-public-domain`, Internet
  Archive, общественное достояние; `mp4 640×480`). По умолчанию плагины выключены
  (`no_enabled_sources`). **Бэкенд с 18:59 (task-53/F2):** `/api/proxy` (сессии, allowlist,
  DNS-проверка хопов, HLS-rewrite, только NONE/AES-128, Range/206, потоковое тело, CORS для
  loopback), `POST /api/sources/probe`, `resolve` → `proxyUrl`/`sid`/`direct`; HLS-плейлист
  переписан и проверен на фикстуре (Apple BipBop, 24 варианта; сегменты идут через прокси).
  **В финальном бандле 19:39:49 hls.js подключён** (`OnlinePlayback.tsx`, `import Hls from
  "hls.js"` 1.7.5: `mountOnlinePlayback` → `attachMedia`/`loadSource(playUrl прокси)`,
  `enableWorker`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `probe`, `autoLevelCapping`,
  `startLevel` по `MANIFEST_PARSED`, восстановление `NETWORK`/`MEDIA`, failover по
  `candidates[].proxyUrl` с сохранением `currentTime`, метрики в `/api/sources/metrics`);
  `SourcesPanel` для `hls` отдаёт поток в плеер, для `dash` — «DASH пока не поддерживается».
  В проде по-прежнему включён один провайдер Archive (MP4), поэтому живой HLS-поток в
  браузере не наблюдался — HLS проверен тестами/фикстурами авторов и сборкой `tsc` 0.
  Плагины — только декларативные манифесты v1/v2/v3, без исполнения кода, WASM и sidecar;
  `schema_version 3` хост читает с 18:59, v3-плагины валидны, но выключены (`disabled/unknown`).
- **Timeline/trickplay:** спрайты генерируются ffmpeg по требованию (WebP 160×90, 5×5, плитка 10 с; первый ответ `pending`, затем `ready`; фикс отдачи спрайтов — бэкенд 19:33:29); без ffprobe/ffmpeg — `unavailable` с причиной. Главы — из JSON-sidecar/NFO/встроенных глав ffprobe; эвристических сегментов «intro/recap/credits» детектором звука пока нет (`detected` зарезервирован). `GET /api/play/{id}/timeline` работает для локальных файлов; для онлайн-потоков/пустой библиотеки — пустые данные.
- **Календарь премьер (task-65):** бэкенд и кэш `airing_schedule` (18 записей на 19:00) готовы, `days`/`items` пусты, пока у отслеживаемых сериалов нет будущих эпизодов в TMDB (на `:8788` — `upcoming_titles:18`, `total:0`); UI «Расписание» (`CalendarSection`, `CalendarToast`, `CalendarNote`, `calendar.css`) **в финальном бандле 19:39:49 есть** (`/api/calendar`, `/api/calendar/refresh`, `/api/titles/{id}/airing` — маркеры подтверждены). `POST /api/calendar/refresh` ходит в TMDB (на `:8788` не гонялся). `calendar_reminders` — в `/api/settings` (17 полей).
- **Субтитры:** внешние sidecar-файлы (+ опционально OpenSubtitles, только при
  `SC_OPENSUBTITLES_KEY`; в UI поиск/скачивание ещё не подключены); встроенные дорожки контейнера
  не извлекаются. Битые/слишком большие (> 4 МиБ) sidecar больше не ломают список:
  `/api/play/{id}/subtitles` отдаёт `ok`/`skipped`, битый трек — 422 (было 500), кэш разбора —
  `X-Kadr-Subtitle-Cache`. Клиент обязан фильтровать `ok !== false` (веб-фронт это делает).
  С 17:15–17:17 — меню субтитров с типами (обычные / SDH-CC / AD, бейджи и подписи), панель
  текста (`TranscriptPanel`) с локальным поиском по репликам; серверный поиск
  `GET /api/play/{source_id}/subtitles/{track_id}/search` доступен для автоматизации/удалённых
  клиентов (веб-панель его не вызывает). Задержка `subtitle_offset_ms` применяется в UI
  (task-69; ±5000 мс, шаг ±100 мс, зеркалируется в `kadr.prefs.subtitleOffsetMs` и прогресс).
- **Метаданные без ключа TMDB** не обогащаются: постеры, описания и рекомендации остаются
  пустыми, discover недоступен; локальные функции работают. Атрибуция TMDB обязательна при
  публичном показе.
- **Рабочая база — метакаталог без файлов:** 54 тайтла (36 фильмов, 18 сериалов, 659 эпизодов),
  0 записей `library_files`, 3 избранных, 5 записей прогресса. Демо-сид отменён, поэтому
  «Смотреть» на этих тайтлах показывает `library_empty` («Добавить папку»), пока вы не подключите
  реальную папку с видео или не засеете демо-библиотеку в отдельную БД.
- **Клавиатура/пульт: что исправлено и что осталось.** Task-13 и task-14 закрыты и в проде
  (фронт 15:16): `MenuSelect` больше не перехватывает `↓`/`↑` на закрытой кнопке (стрелки уходят
  в сетку), `←` с первого контрола «Фильмов»/«Сериалов» открывает «Дымку», `←`/`↑` из поля
  поиска при карете в начале и `←` с первой вкладки «Моё» открывают меню. Код серии в строках без
  кадра больше не дублируется. Остаточный хвост (P3, см. `ux/verify*.log`): длинный список серий
  (62 эпизода) — один высокий скролл без сезонных групп; в логе `verify16-prod` `←` с карточки на
  вкладке «Моё» меню не открыла (с вкладки — открывает); `Esc` после hover+`Tab`-пина при
  курсоре в 12-пиксельной зоне закрывал превью по idle-таймеру; после прямой загрузки некоторых
  hash-ссылок фокус мог остаться на `BODY`. Историческую картину см. в
  [ux/verify.md](ui/showcase/design-review/ux/verify.md).
- **Техдолг фронта:** `App.tsx` остаётся крупным монолитом с tuple-моделью карточек; слои CSS
  (17 файлов: `index`, `responsive`, `gallery`, `redesign`, `settings`, `player`, `subtitles`,
  `search-a11y`, `ux-tail`, `polish`, `collections`, `rails`, `player-extras`, `kids`, `trailers`,
  `plugins`, `watchlist`) сосуществуют, есть дубли правил и мёртвые классы;
  часть анимаций — на CSS, часть — через `motion.ts` (View Transitions API, hero-кроссфейд);
  в исходниках уже ~30 компонентов/модулей (`MatchDialog`, `MoodPicker`, `CollectionsPanel`,
  `CollectionsDetail`, `TrailerModal`, `TrailerGallery`, `PeopleSheet`, `Rails`, `WatchlistUi`,
  `WatchlistShelf`, `PluginsView`, `SourcesPanel`, `RemotePairing`, `PlayerParams`, `SubtitleMenu`,
  `TranscriptPanel`, `KidsPinDialog`, `KidsModeBlocked`, `KidsSettingsSection`, `plugins-api.ts`,
  `remote.ts`, `kidsPolicy.ts` и др.), но `App.tsx` по-прежнему держит всё состояние и оркестрацию
  (~7600 строк на 17:41, ~380 КБ).
  План выноса компонентов/хуков — [`components/architecture-research.md`](ui/showcase/design-review/components/architecture-research.md)
  (волны A–C: `lib/api.ts`, `useHashRoute`, `Overlay`, `PlayerView`, `Navigation`, `SettingsSheet`,
  `SourceSheet`, `usePlayer`, `useSearch`, `useFocusReturn`; волна D — что не выносим).
- **Плеер:** автопереход к следующей серии (`.kadr-next`, отсчёт 5 с, «Отмена»), сохранение
  прогресса при `Esc`/`beforeunload`/`pagehide`/`visibilitychange`, клавиша `M`, интерактивная
  громкость, клик=OSD, пропуск интро (`#skipIntro`, первые 90 с сериала при `skip_intro=true`),
  меню плеера (скорость/качество/аудио/субтитры), меню субтитров с типами SDH/CC/AD, панель текста,
  задержка субтитров, «Убрать из Продолжить». **Исправлено в волне 17:05–17:30 (QA, часть V
  `qa-player/report.md`):** холодный deep-link плеера (task-33b, 25/25; тайтл без источника →
  шит выбора источника) и сохранение прогресса (task-59: корректный `item_id`, без 400/405).
  Остаточное: hls.js/DASH для онлайн-источников, извлечение встроенных дорожек контейнера.
- **Только один локальный пользователь.** Нет авторизации и синхронизации между устройствами,
  watch party. LAN-пульт (task-37) имеет backend и фронт хоста (`RemotePairing`, `remote.ts`,
  страница телефона `/remote` на LAN-порту) — на проде выключен флагом `SC_REMOTE_ENABLED=1`,
  подтверждён на QA-инстансе; привязки в памяти, QR генерирует клиент/телефон по `pair_url + code`.
  `serve --demo` — 5 вымышленных тайтлов в памяти без видео и без записи в пользовательскую базу.
- **Нативный UI и libmpv** не собраны: это цель v1 по `docs/project-context.md`; текущий
  браузерный KADR — проверенный прототип ядра и сценариев.

## Идеи и что дальше (P2–P3)

Из [docs/ideas.md](docs/ideas.md) (черновик, не утверждённый скоуп) и очередей отчётов аудита.
Сделано 22.12 в этапах 0–3 и волне 17:05–17:44: кириллическая сортировка `title_asc`, серверные фильтры и сортировки
`/api/catalog`, SQL-выборка файлов по хэшу пути, кэш разбора субтитров и пропуск битых sidecar,
`/api/favorites`, история поиска по HTTP, `/api/titles/{id}/watch-providers` (+ UI «Где смотреть»),
ручное сопоставление (API `POST/PATCH /api/titles/{id}/match` + UI `MatchDialog` «Уточнить
метаданные» и `/api/discover/search`), OpenSubtitles за фича-флагом `SC_OPENSUBTITLES_KEY` (API;
UI ещё нет), экспорт/импорт данных, сброс прогресса, новые поля настроек, онбординг, шорткаты
`?`/`/`, Motion 2026, P7-скелетоны через `useDelayedFlag`, холодный deep-link любого слоя (task-49),
фиксы hero ≤ 980 px (task-41) и 320 px overflow (task-42), порог `watched ≥ 90 %` и ремонт
legacy-флагов, обогащение боевой БД TMDB (54/666), watchlist и личные оценки (UI+API), умные полки
`/api/home/rails`, mood-подбор и «Случайный фильм», коллекции и теги, трейлеры/кадры/актёры,
типы субтитров и поиск по дорожке, `kadr.backup.v2`, хост плагинов (`sc-plugin-host`, `/api/plugins*`)
и движок онлайн-источников (`sc-source-engine`, `/api/sources/*`, включён и проверен
`org.kadr.archive-public-domain`), детский режим, LAN-пульт (фронт хоста + backend, opt-in),
исправления task-33(b), task-59, пропуск интро.
Остаётся:

- **Плеер (P2–P3):** UI поиска/скачивания OpenSubtitles, извлечение встроенных дорожек;
  нативный плеер libmpv с аппаратным декодом, выбор аудиовыхода HDMI; **DASH-плеер** (hls.js
  играет только HLS; для DASH пока «не поддерживается»); живая проверка HLS на проде (сейчас
  включён только Archive MP4); включение `bookmarks`/календаря в `kadr.backup.v2`; звуковой
  детектор интро (`detected`-сегменты).
- **Каталог и метаданные (P3):** свои обложки/ручное редактирование полей, локальный кэш постеров,
  `/api/version` и диагностика; P7-скелетоны распространены на поиск и серии.
- **Источники и официальные сервисы:** «Где смотреть» в деталке уже есть (API + `WatchProviders`);
  кнопка «Открыть в сервисе» — по ссылке из ответа; без встраивания DRM-плеера;
  подключение ручных HTTPS/HLS-потоков и Jellyfin к HTTP API; легальные открытые источники
  (Internet Archive, open movies, RSS/подкасты, IPTV-плейлисты пользователя) как декларативные
  плагины после v1.5.
- **Управление и форматы:** LAN-пульт (opt-in `SC_REMOTE_ENABLED=1`, `remote.rs`, pairing-код +
  device-токен, команды `play/pause/toggle/seek/seek_by/next/prev/stop` + state, LAN-слушатель
  по умолчанию на 8790, страница `/remote`) — backend, страница телефона и фронт хоста готовы и
  подтверждены на QA, на проде **выключен**; осталось включить по решению лида, экранная
  клавиатура для пульта, QR-рендер на хосте, единая карта горячих клавиш; watch party (синхронизация событий от хоста, без передачи
  видео через relay, комнаты только по инвайту) — отдельный проект, не v1.
- **Производительность и надёжность:** вынос блокирующего rusqlite из async-хендлеров
  (`spawn_blocking`); диагностика hwdec/GPU/температуры, профилирование 60 fps на старом железе.
- **Фронтенд:** рефакторинг компонентов по `components/architecture-research.md` (волны A–C),
  подключение серверных фильтров `/api/catalog` (сейчас каталог фильтруется на клиенте),
  UI поиска/скачивания OpenSubtitles; серверные фильтры и пост-фильтры; новые ресёрчи
  `docs/research/{design,features,player,sources}-2026.md` (task-55..65+).
- **Онлайн-источники и плагины (MVP готов, F0):** `sc-plugin-host` + `sc-source-engine` и
  HTTP-API (`/api/plugins*`, `/api/sources/*`); на `:8788` включён `org.kadr.archive-public-domain`
  (Internet Archive, общественное достояние). Осталось: исполнение плагинов (WASM/sidecar),
  реестр по URL, подписи, установка/удаление (v3-манифесты ядро уже читает: `youtube.official`,
  `watch-availability.tmdb`, `iptv-public` — valid, disabled); включение v3-плагинов (рантайма
  нет); живая проверка HLS-плеера на реальном HLS-кандидате (интеграция hls.js + failover
  готовы, но включён только Archive MP4);
  [`docs/plugins-architecture.md`](docs/plugins-architecture.md) и
  [`docs/sources-engine.md`](docs/sources-engine.md). Только легальные источники и официальные API.
- **Не делаем:** торренты/P2P/magnet, TorrServer/Lampac, встроенный браузер/Electron/WebView в
  основном UI, DRM-обход, прокси/парсеры контента, офлайн-кэш потоков, многопользовательский
  сервер в v1, неофициальные стриминги.

## Сборка и тесты

```powershell
cargo build --workspace
cargo test --workspace                              # снимки 22.12: 236 → 237 (LAN-пульт) → новые крейты; на 18:59: sc-cli 121, sc-source-engine 74, sc-store 19, sc-subtitles 37; сводного лога workspace нет
cargo clippy --workspace --all-targets -- -D warnings
cd ui; npx tsc --noEmit; npm run build; cd ..
```

- Тесты Rust не требуют сети: TMDB-провайдер подменяется мок-сервером, БД — временными файлами.
- Результаты на финале 22.12.2026 (сборка 17:55:58, после allowlist Archive; пересборка 18:17:09 — тот же набор тестов; по крейтам):
  **sc-cli — 106 passed, 0 failed**; **sc-plugin-host — 22**; **sc-plugins — 8**;
  **sc-source-engine — 54** (ранее 53 + 1 новый тест allowlist Archive); **sc-store — 14**;
  **sc-metadata — 23**; **sc-subtitles — 37**. Сводная цифра `cargo test --workspace` в доках не
  зафиксирована; по сумме известных крейтов ≈ 323 (sc-core/sc-services/sc-sources в этой волне
  не менялись). История: 237 (17:02, полный workspace до новых крейтов), 236 (этап 3, 16:52),
  235 (LAN-пульт, 16:42), 215 (кандидаты TMDB, 16:10), этап 2 — 210, этап 1 — 190, этап 0 — 174.
- **Результаты на позднем вечере 22.12.2026 (волна 18:59–19:39; тесты на сборке 18:59:48; для бэкенда 19:33:29 — тот же набор + фикс trickplay + фикс `hls.rs` с регресс-тестом `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`, отдельной сводки прогона нет; фронт 19:39:49 — `tsc` 0 по сводке лида; сводка лида + отчёты):**
  **sc-cli — 121 passed, 0 failed** (`ui/showcase/design-review/lead/cli-tests-1900c.log`;
  предыдущий `cli-tests-1900b.log` — 120 passed, 1 failed до фикса); **sc-source-engine — 74**
  (lib 41 + hub 13 + scorer_and_policy 9 + declarative_http 11, `report.md` task-53);
  **sc-store — 19**; **sc-subtitles — 37**; sc-plugin-host/sc-plugins — в сводке лида 22/8 (до
  v3-тестов), в `report.md` §6 после `tests/v3.rs`: 6 unit + 15 manager + 7 v3 = 28 и 8 (36 вместе с doctest),
  метаданные — 23 (не перепроверялись). Сводной цифры `cargo test --workspace` нет. Smoke на
  18:59 — ошибок нет (`smoke errors []`); отдельного полного прогона всех крейтов на 19:33:29 в
  доках нет (пересборки после фикса trickplay 19:14:50 и после фикса `hls.rs` 19:33:22; в `hls.rs`
  есть регресс-тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`, итоговая
  цифра sc-source-engine с ним не переснималась).
  История: 106 → 121 (sc-cli), 54 → 74 (source-engine), 14 → 19 (store).
- Регрессионные smoke API на копии БД: `smoke_candidates.py --port 8793` (реальный TMDB) →
  **34/34 PASS** (`smoke_candidates-results.txt`); `smoke_p2b.py --port 8793` → **97/97 PASS**
  (`smoke_p2b-results.txt`), `smoke_progress.py` → API 16/16 + legacy 2/2; `smoke_remote.py` (LAN-пульт
  на `:8793`/`:8796` + выключенные `:8797`/`:8798`) → **71/71 PASS** (`smoke_remote-results.txt`);
  этап 1 — `smoke_p2.py --port 8793` → **65/65 PASS**; этап 0 — `smoke.py --port 8792` → 48/48 PASS.
  Скрипты рассчитаны на копию БД и отказываются работать на боевом `:8788`.
- Живой API проверен на `:8788` (read-only; 17:32–17:45, 18:01, 19:00–19:04 на сборке 18:59:48,
  повторно 19:18 на бэкенде 19:17:16 и 19:40 на сборке 19:33:29 (19:39:59 uptime 5 с, 19:40:38 — 47 с)
  — `/api/health` ok 54/0, `/api/plugins` 4 все valid, `/api/calendar` 200, `/api/export` 12 ключей без
  `bookmarks`, `/api/settings` 17 полей, `:8788` отдаёт dist 19:39:49 побайтно — 1 974 842 Б):
  `/api/health` → `ok:true`, 54 тайтла, 0 файлов, `remote.enabled:false`; `/api/plugins` → 4,
  **все `valid:true`** (`org.kadr.archive-public-domain` enabled/ok; `org.kadr.iptv-public`,
  `org.kadr.watch-availability.tmdb`, `org.kadr.youtube.official` — schema 3, disabled/unknown);
  `/api/sources/providers` → `available:true`, 1 провайдер (Archive); `/api/calendar` →
  `{ok:true, available:true, today:"2026-12-22", from:"2026-12-22", to:"2027-01-21", days:[],
  items:[], total:0, upcoming_titles:18, timezone:null}`; `/api/titles/local-title:6733d5f6c52cf890/bookmarks`
  → `{items:[], total:0}`; `…/airing` → `{available:true, has_new_episode:false, status:"Ended",
  tracked:true, upcoming:[], today:"2026-12-22"}`; `/api/play/nonexistent/timeline` → 404
  `{"error":"media source not found"}`; `/api/proxy` без параметров → 400 `bad_request`
  (`query parameters 'u' and 'sid' are required`) с CORS-заголовками; `/api/export` →
  `kadr.backup.v2` (12 ключей; настройки — 17 полей с `calendar_reminders:false`); БД
  `user_version 5`, `airing_schedule` 18 строк, `bookmarks` 0; `/api/watchlist` → `{ids:[],
  items:[], total:0}`, `/api/ratings` → `{items:[], total:0}`, `/api/collections` → `{collections:[],
  total:0}`, `/api/tags` → `{tags:[]}`. Ранее (17:32–18:17): `/api/home/rails` → `next_up(3)`;
  `/api/mood/pick` (4 кандидата с `reason`/`why`), `/api/mood/random`; `/api/titles/…/media`
  (`available:true`, трейлер `5syIzEKuef0`, 4 видео, 8+8 кадров, состав); `/api/people/6384`
  (Киану Ривз, 50 работ, 2 в библиотеке); `GET /api/search` → 404 (маршрута нет);
  `/api/discover/search` → TMDB-кандидаты (`tmdb_id:603`); `/api/catalog?limit=500` → 54 с
  `external_ids.tmdb` и `added_at`; `/api/remote/status` → `enabled:false`; `/api/remote/pairing/start`
  → 503; `/api/remote/commands` → пусто. Цифры 237/236/215/235/34/97/16/71 — из отчётов агентов и
  smoke на dev-инстансах; полный smoke на боевом `:8788` не гонялся.
- Скриншоты и замеры дизайн-ревью — `ui/showcase/design-review/{benchmark,motion,visual,ux,components}/report.md`;
  хронология операций с базой — `ui/showcase/design-review/ops/report.md`.

## Документация

- [docs/project-context.md](docs/project-context.md) — принятые решения и цель продукта (нативный
  Rust UI + libmpv, ограничения, открытые вопросы).
- [docs/ideas.md](docs/ideas.md) — чек-лист идей и non-goals.
- [docs/architecture-frontend.md](docs/architecture-frontend.md) — карта фронтенда: файлы `ui/src`,
  потоки данных, навигация и ввод, Motion 2026, границы рефакторинга.
- [docs/changelog-2026-12-22.md](docs/changelog-2026-12-22.md) — итог дня: редизайн, «Дымка»,
  фиксы бэкенда, сид, тесты, эфир 15:14–17:45 (этапы 0–3 бэкенда, Motion 2026, плеер, настройки,
  онбординг, MatchDialog, P7-скелетоны, инцидент 16:08–16:17 и его урок; §10 — волна 17:05–17:44:
  watchlist/оценки, полки, mood, коллекции, трейлеры/актёры, плагины и онлайн-источники, детский
  режим, LAN-пульт-фронт, исправления task-33b/59, пропуск интро; §11 — поздний вечер 18:20–19:00:
  прокси/HLS/probe, schema_version 3 плагинов, календарь премьер, timeline/trickplay, закладки,
  A–B-повтор и статистика плеера, hero-мета, прогресс-бар карточек, VT-shared, фиксы коллекций и PIN-гейта).
- [docs/plugins-architecture.md](docs/plugins-architecture.md) и
  [docs/sources-engine.md](docs/sources-engine.md) — дизайн и реализованный MVP плагинной системы
  (`sc-plugin-host`, `/api/plugins*`) и движка онлайн-источников (`sc-source-engine`, `/api/sources/*`)
  — только легальные источники; отчёты `crates/sc-plugin-host/report.md`, `crates/sc-source-engine/report.md`.
- [docs/adr/0001-non-ui-architecture.md](docs/adr/0001-non-ui-architecture.md) — архитектурное
  решение о независимости ядра от UI.
- [docs/adr/0002-plugin-provenance-trust.md](docs/adr/0002-plugin-provenance-trust.md),
  [docs/adr/0003-watch-availability-contract.md](docs/adr/0003-watch-availability-contract.md) — ADR
  о происхождении/доверии плагинов и контракте watch-availability.
- `docs/research/` — исследования плагинов, движков и болей сообществ.
- `ui/README.md` — заметка о временном браузерном прототипе (частично устарела; актуальный
  README — этот файл).
