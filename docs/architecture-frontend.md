# Архитектура фронтенда KADR

Карта `ui/src` на 22.12.2026, **19:42**. Прод-бандл `ui/dist/index.html` — **19:39:49, 1 974 842 Б**,
gzip 660.07 kB (`tsc` 0); `:8788` отдаёт его побайтно (sha256 сверен 19:40; served bytes = dist
bytes 1 974 842). Бэкенд — **19:33:29, 25 349 120 Б** (тот же размер, что у 19:17:16; пересобран
с фиксом `hls.rs` — кавычки/`BYTERANGE` в `EXT-X-MAP`/`EXT-X-KEY`; в финале 19:39:49 не менялся;
процессы `:8788`/`:8794` подняты заново в 19:39:52). Исходники `ui/src` на 19:42: `App.tsx`
447 664 Б / 9029 строк (19:36:37 — последняя правка; 19:31:51 — task-87: геометрия баннера
`.kadr-next` по `--pe-next-bottom`, фокус, Space/Enter; 19:25:58 — фикс task-86: `ru={ru}` для
`CalendarNote`), `motion.ts` 5938 Б / 117 строк (19:32:32 — `shared:"back"`, класс
`kadr-vt-share-back`), `player-extras.css` 497 строк / 15 212 Б (19:31:52 — `.player .kadr-next`),
**`visual.css` 14 771 Б / 216 строк (19:37:26 — обновлённый слой task-76; в сборке 19:24:36 было
8345 Б)**, `main.tsx` 803 Б / 30 строк (19:36:45 — 20 слоёв, последним `visual.css`),
`components/Calendar.tsx` 18 937 Б / 399–400 строк (19:25:54 — проп `ru`, русская дата в бейдже
«Новая серия»), `OnlinePlayback.tsx` (hls.js-плеер, 42 236 Б, 19:20:48), `plugins-api.ts` (29 457 Б,
19:20:48), `index.css` (73 039 Б, 2617 строк, 19:21:20 — шкала `--display-1..4`), `redesign.css`
(108 991 Б, 19:21:12). Всё перечисленное вошло в финальную сборку **19:39:49**; правок в `ui/src`
позже 19:37:26 не было (сверено 19:40). Добавлены `Calendar.tsx`, `calendar.css`,
`KidsSettingsGate.tsx`, `PlayerHooks.tsx`, `PlayerTimeline.tsx`, `bookmarks.css`; в `motion.ts` —
VT-shared (task-75) и `shared:"back"`. В отличие от промежуточной сборки 18:59:05 (1 324 830 Б),
**в бандле 19:39:49 присутствуют календарь «Расписание», HLS-плеер на hls.js,
`kadr-vt-share`/`kadr-vt-share-back`, 20-й слой `visual.css` (обновлённый), шкала `--display-1..4`,
фиксы task-86 и task-87** — см. раздел «Финальный бандл и его состав». Описывает, **как устроено
сейчас**; целевой рефакторинг — в
[`components/architecture-research.md`](../ui/showcase/design-review/components/architecture-research.md).

## Сборка и доставка

- Vite 7 + React 19 + `vite-plugin-singlefile`: `ui/vite.config.ts` инлайнит JS, CSS и шрифты
  (`@fontsource` Prata, Manrope, PT Serif) в **один файл** `ui/dist/index.html`; его раздаёт
  `sc serve` с `127.0.0.1`. Иконки — `lucide-react`.
- **`hls.js ^1.7.5`** — в `ui/package.json`/`package-lock.json` (18:37), в `ui/node_modules`.
  Интеграция — `ui/src/OnlinePlayback.tsx` (`import Hls from "hls.js"`, `mountOnlinePlayback`,
  19:1x): для `protocol === "hls"` плеер создаёт hls.js-сессию (`attachMedia`, `loadSource` с
  прокси-URL из `resolve`), восстанавливает `NETWORK`/`MEDIA`-ошибки, делает failover по
  `candidates[].proxyUrl`, шлёт метрики в `/api/sources/metrics`. В финальном бандле 19:39:49
  встроен код библиотеки (строка «hls.js version 1.7.5», `attachMedia` 13, `loadSource` 13,
  `recoverMediaError` 6, `swapAudioCodec` 5, `abrEwmaDefaultEstimate` 14, `autoLevelCapping` 31);
  литералов `new Hls`/`Hls.isSupported` в минифицированном теле нет — локальные привязки
  переименованы, `Hls.isSupported()` вызывается внутри `mountOnlinePlayback`. `App.tsx` кладёт
  в `<video>` только прямой `playUrl` для MP4/WebM (`direct:true`), для HLS — `<video>` без `src`,
  поток отдаёт hls.js; `SourcesPanel` для `hls` отдаёт поток в плеер, для `dash` показывает
  «DASH пока не поддерживается». Бэкенд: `/api/proxy`, `resolve` → `proxyUrl`/`sid`/`direct`,
  `/api/sources/probe`. В проде включён только Archive (MP4), поэтому живой HLS в браузере на
  `:8788` не проверялся — проверено `tsc` 0, наличием в бандле и фикстурами авторов.
- Dev: `npx vite --config vite.dev.config.ts` → `127.0.0.1:5180` (strictPort), HMR, `/api`
  проксируется на `http://127.0.0.1:8788`.
- `ui/src/lab` и `ui/lab-mockups` исключены из `tsconfig.json` и прод-сборки.
- Анимации — на CSS и на нативном View Transitions API через собственный `motion.ts`.
- **Стили — 20 слоёв** (добавлены `bookmarks.css`, `calendar.css` и `visual.css`), подключаются
  в `ui/src/main.tsx` (19:36:45, 803 Б) в порядке импорта (числа строк на 19:06–19:37):
  1. `index.css` (2617 строк, 73 039 Б, 19:21:20) — база, токены движения (`--k-dur-1…4`, `--k-ease`,
     `--k-ease-exit`, `--k-ease-frame`), типографика, `prefers-contrast`; **шкала заголовков
     `--display-1..4` (task-72)**: `--display-1: clamp(40px, 3.9vw, 60px)` (герой главной, H1
     деталки), `--display-2: clamp(34px, 3.3vw, 46px)` (заголовки страниц/разделов), `--display-3:
     clamp(23px, 1.95vw, 30px)` (заголовки рядов/шитов), `--display-4: clamp(18px, 1.05vw, 19px)`
     («Программа вечера»), `--display-1-ls..4-ls` (`-.02em/-.015em/-.01em/0`), `--display-h2:
     calc(var(--display-2) * .78)`; мобильные ступени теми же токенами: `≤980px` `--display-1:
     clamp(36px, 5.4vw, 48px)`, `--display-4: 17px`; `≤640px` `--display-1: clamp(32px, 8.6vw, 40px)`,
     `--display-2: clamp(28px, 7.8vw, 34px)`, `--display-4: 16px`; `≤380px` `--display-4: 15px`;
  2. `responsive.css` (1502) — брейкпоинты, touch-targets;
  3. `gallery.css` (1140) — старый слой и блок «Дымки» `.kadr-*`;
  4. `redesign.css` (~1158 строк, 108 990 Б, 19:15:01) — «Тихий зал», `my-*`, `--my-ease = --k-ease`,
     «Motion 2026» (включая P7 `kadr-skel-in`), `.rail-title`, хвост после `.remote-*`:
     hero-мета (task-73: `.hero .hero-meta`, `.hero-rating`), визуальные правки task-72/76;
  5. `settings.css` (359) — настройки, панель «Данные», `kadr-confirm`;
  6. `player.css` (217) — плеер и OSD (`.kadr-next` и др.);
  7. `subtitles.css` (1010, 17:28) — меню субтитров `SubtitleMenu`, панель текста
     `TranscriptPanel`, уведомления синхронизации;
  8. **`bookmarks.css` (776 строк, 20 807 Б, 19:07:21)** — «Для гиков»: панель статистики, A–B-полоса и
     чипы `kadr-ab-chip-*`, список закладок (`data-testid="kadr-hooks"`), bubble-меню;
  9. `search-a11y.css` (400) — поиск/доступность;
  10. `ux-tail.css` (78) — бейдж «Новинка» (`.pcard-art .pcard-fresh`), полка «Новое в
      библиотеке», пустой синопсис локального тайтла;
  11. `polish.css` (239, 9591 Б, 18:41) — `#skipIntro`/`.polish-skip-intro`/`.polish-osd-row`,
      тосты, P2-фиксы task-80/81 (`.continue-remove` хит-зона 44×44, нормализация полосы
      прогресса `.pcard-progress`/`.scard-track` — 3px, `pointer-events:none`, без transition);
  12. `collections.css` (650, 25 526 Б, 18:39) — «Свои полки», панель коллекций, теги, P3-фиксы
      (`.kcol-empty-mark`, «Пусто — добавьте тайтлы»);
  13. `rails.css` (222) — умные полки `SmartRails`;
  14. `player-extras.css` (497 строк, 15 212 Б, 19:31:52) — меню параметров плеера `PlayerParams`,
      уведомления/подсказки «Для гиков», OSD-плашка hls.js-диагностики, **task-87**: баннер
      «Следующая серия» `.player .kadr-next` — `bottom: var(--pe-next-bottom, calc(112px + 44px +
      12px))` (на ≤760px — `calc(108px + 44px + 10px)`), `pointer-events:none`, `z-index:23`;
      `.kadr-next-actions`/`.kadr-next-btn` — `pointer-events:auto`, `.kadr-next-timer` —
      `pointer-events:none`, `:focus-visible` с белой обводкой;
  15. `kids.css` (315, 13 707 Б, 18:48) — диалог PIN, блокировка, секция настроек «Детский
      режим», PIN-гейт `.kids-gate`/`.kids-gate-page` (`KidsSettingsGate`);
  16. `trailers.css` (544) — модалка трейлера, галерея кадров, шит персоны;
  17. `plugins.css` (2553, 17:29) — экран «Плагины», панель/вкладка онлайн-источников;
  18. `watchlist.css` (598, 17:38) — «Смотреть позже», оценки, полка;
  19. **`calendar.css` (413 строк, 9669 Б, 19:09:22)** — «Расписание» (`CalendarSection`, `.cal-*`,
      группы дней, бейджи «Новая серия»/«в расписании», тосты-напоминания);
  20. **`visual.css` (14 771 Б, 216 строк, 19:37:26; обновлённый, task-76)** — импортируется
      **последним** (после `calendar.css`): 1) `@media (prefers-reduced-transparency: reduce)` —
      без `backdrop-filter` у OSD плеера (`.my-osd*`, `.pe-hud*`, `.pe-chapter-hud`, `.pe-preview-meta`,
      `.kadr-next`, `.kadr-subs-menu`, `.kadr-transcript`), у поповеров/модалок (`.tr-backdrop`,
      `.tr-lb-backdrop`, `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.match-layer`, `.ob-layer`,
      `.remote-layer`, `.shortcuts-layer`, `.sheet-layer`, `.tr-lb-nav`, `.menu-select-list`,
      `.kadr-conn.is-local`, `.cal-note-detail`, `.ob-panel`) и у мелких бейджей поверх постеров
      (`.pcard-tag`, `.tcard-tag`, `.scard-episode`, `.srail-badge`, `.srail-pct`, `.srail-playbutton`,
      `.scard-play`, `.kids-badge`, `.pcard-fresh`, `.scard-fresh`, `.kadr-hooks` и его кнопки,
      `.kadr-stats`, `.kadr-bm`, `.tr-lb-nav`, `.wl-block`, `.kadr-conn.is-local`) — непрозрачные
      тёмные подложки `rgba(6,6,9,.94)`/`#151519`/`#101014`/`rgba(10,10,13,.9)`; 2) `@media
      (prefers-contrast: more)` — контраст подписей и рамок OSD, «Программы вечера» и boot-карточек;
      3) **статичные скелетоны**: `.ep-skeleton, .cal-skel span { background:#131316 !important;
      background-image:none !important; animation:none !important }` — бесконечный shimmer серий
      (`kadr-shimmer 1.7s`) и расписания (`cal-shimmer 1.3s`) убран, единый язык с `.skel-art`/`.skel-card`
      (аудит `visual/states-inventory.md`); 4) **boot/recovery-экраны** («Каталог пока пуст», «Бэкенд
      недоступен», «Загружаем кинотеатр») в языке `.empty-panel` без старой янтарной ауры:
      `.boot-screen` padding 20px, `.boot-card` width 100% (на ≤640 padding 24px 20px 20px),
      `.boot-mark` 22px, заголовок Prata `var(--display-3)`, графит `#f5f5f7`/`#c7c7cc`,
      `.boot-card button` 46px/r8/13px/600 `#f5f5f7` на `#101012`, `.boot-scan` (input 46px,
      `:focus-visible` белая обводка, кнопка width 100% на ≤640), `.boot-refresh` ≥44px,
      `.scan-error`/`.scan-ok`. В бандле 19:39:49: `prefers-reduced-transparency` (3), `prefers-contrast`
      (3), `backdrop-filter:none` (12), `boot-screen` (5), `boot-card` (39), `boot-mark` (4),
      `boot-scan` (12), `scan-error` (9), `scan-ok` (9), `.ep-skeleton` (11), `.cal-skel` (6),
      `background:#131316` (5), `animation:none!important` (14), `tr-backdrop` (6), `menu-select-list`
      (7), `pcard-tag` (9), `srail-badge` (4), `kadr-stats` (51). Визуально в браузере на `:8788`
      слой не перепроверялся — сверка по коду и маркерам бандла.

## Карта файлов `ui/src`

| Файл | Строк (19:42) | Роль |
| --- | ---: | --- |
| `App.tsx` | 9029 (447 664 Б, 19:36:37) | Всё состояние приложения и оркестрация: загрузка (`/api/bootstrap`, `/api/catalog`, `/api/health`, `/api/discover`, рекомендации, `GET /api/home/rails`, `GET /api/calendar?today=&from=&to=`), hash-маршруты (`applyHash`, холодный deep-link любого слоя, `#/plugins` → страница 5), диспетчер клавиатуры (`applyContentArrow` + `/`, `?`, `M`, `Delete` на «Продолжить», `Shift+I` — статистика, `Shift+K` — закладка, A/B — точки повтора), «Дымка», шиты «Выбор источника»/«Настройки» (в детском режиме — `KidsSettingsGate` вместо содержимого), онбординг, `MatchDialog`, `MoodDialog`, `RemotePairing`, `KidsPinDialog`, `TrailerModal`/`PeopleSheet`, `CalendarSection`/`CalendarToast`/`CalendarNote` (19:00+), плеер `<video>` и OSD (автопереход, сохранение прогресса, громкость, `skipIntro`, `PlayerParams`/`SubtitleMenu`/`TranscriptPanel`, задержка субтитров ±5000 мс, **timeline** `GET /api/play/{id}/timeline`, **закладки** `/api/titles/{id}/bookmarks` (`bmItems`, `hooksSourceId`), **A–B-повтор** (`abA`/`abB`, rAF-страж зацикливания), **статистика** `PlayerStatsSnapshot` с rAF ~500 мс, **онлайн-поток** `pluginsStream`/`playingStreamRef`/`watchOnline(stream)` → для MP4/WebM `<video src={onlineStream ? onlineStream.url : "/api/play/…"}>`; **для HLS (task-53, с 19:1x)** полный resolve-объект хранится в `onlineSpecRef`/`onlineHandleRef` (`failover`, `startLevel`, `sid`), `<video>` монтируется без `src`, поток отдаёт hls.js через `mountOnlinePlayback(video, spec, callbacks)` из `OnlinePlayback.tsx`; фатальные ошибки HLS приходят из `Hls.Events.ERROR` (а не `onError` элемента), `play()` до готовности MSE может отклониться `NotSupportedError` — не ошибка; длительность HLS в OSD — после `MANIFEST_PARSED`/`LEVEL_LOADED`), watchlist/оценки, коллекции/теги, прогресс/избранное/настройки/история поиска. |
| **`OnlinePlayback.tsx`** | **1073 строки, 42 236 Б (19:20:48; сборка 19:39:49 уже содержит `setManualLevel`, `manualLevel`, `canPlayType`, `application/vnd.apple.mpegurl`, `hls.js version 1.7.5`) (новый)** | **task-53 (F2): адаптивное HLS-воспроизведение через `hls.js` внутри существующего плеера.** `import Hls from "hls.js"` (1.7.5), `mountOnlinePlayback(video, stream, opts)` → `OnlinePlaybackHandle`; типы `OnlinePlayback` (`playUrl`, `protocol`, `provider`, `itemTitle`, `qualityText`, `titleId`, `candidateId`, `sid?`, `startLevel?`, `failover?: OnlineFailoverCandidate[]`), `PlaybackPhase` (`idle\|unsupported\|probing\|loading-manifest\|buffering\|playing\|paused\|recovering\|failover\|ended`), `PlaybackLevelInfo`, `PlaybackSnapshot` (`engine: "hls.js" \| "native" \| "none"`, `manualLevel`, `levels`, `events`, `failoverIndex`…), `OnlinePlaybackOptions`; `OnlinePlaybackHandle` — `setManualLevel(index \| null)` (ручной выбор уровня: `hls.currentLevel = index`, `null`/`-1` — авто-ABR `-1`), `destroy()`, `getSnapshot()`. **Нативный HLS:** если `video.canPlayType("application/vnd.apple.mpegurl")` непустой (Safari/iOS или нативные сборки), `engine = "native"` — поток играет сам `<video>` с прокси-URL (`loadedmetadata`/`canplay` → `nativePlay()`), без hls.js; иначе `engine = "hls.js"` и создаётся hls.js-инстанс (`Hls.isSupported()` проверяется внутри `mountOnlinePlayback`; если не поддерживается — фаза `unsupported` с сообщением «HLS playback is not supported by this browser.»). Общие нативные слушатели `<video>` — для обоих движков. `buildHlsConfig(estimateBps)` — `enableWorker`, `lowLatencyMode:false`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `probeSourceCandidate`/fallback, `abrBandWidthFactor 0.9`, `abrBandWidthUpFactor 0.7`, буферы 30/120 с, 60 МБ, backBuffer 30 с, frag/manifest LoadPolicy; `autoLevelCapIndex` (потолок по высоте экрана), `chooseStartLevel` (из resolve `startLevel`, иначе по probe/скорости; применяется на `MANIFEST_PARSED`). ERROR: `NETWORK` → `startLoad()` с backoff; `MEDIA` → `recoverMediaError()`/`swapAudioCodec()`+`recoverMediaError()`; повторная фатальная/«неизлечимая» → failover на следующий HLS-кандидат из `stream.failover` (собран `SourcesPanel` из `candidates[].proxyUrl`) с сохранением `currentTime`. События `manifest_parsed`, `first_frame`, `frag_loaded`, `level_switched`, `downshift`, `stalled`, `failover`, `playback_ended`… → `POST /api/sources/metrics` (локальный JSON, без URL и наружу). Снимок для UI: `subscribeOnlineDiagnostics`/`getOnlineDiagnostics`/`useOnlineDiagnostics` (`useSyncExternalStore`) → OSD-плашка «адаптивный поток · hls.js» и блок «Диагностика воспроизведения». Прокси-URL (`proxyUrl`/`playUrl`) используются как есть — hls.js сам URI не переписывает (rewrite на бэкенде). |
| `motion.ts` | 117 (5938 Б, 19:32:32) | Motion 2026 runtime: `manualReducedMotion()`, `motionAllowed()` (API есть, не reduced-motion, вкладка не hidden), `runViewTransition(update, {shared?: true})` → `{ started, finished }`; класс `kadr-vt` на `<html>` снимается по `finished`; **task-75:** при `shared` — счётчик `activeShared`, класс `kadr-vt-share` (глушит fade `.main-pane`), общий элемент получает `view-transition-name: kadr-share` inline в `App.tsx` (постер полки → арт деталки). В финальном бандле 19:39:49 `kadr-vt-share` есть (2 вхождения) — task-75 в проде. |
| `settingsPrefs.ts` | 192 | Зеркало настроек воспроизведения в `localStorage["kadr.prefs"]`: `autoplayNext, skipIntro, reducedMotion, playbackSpeed, subtitleSize, subtitleBackground`, `subtitleOffsetMs` (±5000, шаг 100), с 18:58 — `calendarReminders` (синк с `calendar_reminders` сервера), синк с серверными полями, событие `kadr:prefs`. |
| `plugins-api.ts` | 616 (29 457 Б, 19:20:48) | Клиент API плагинов/источников: `/api/plugins`, `…/rescan`, `/api/plugins/{id}`, `enable|disable|health|logs`, `POST /api/sources/search|resolve`, `GET /api/sources/providers`, **`POST /api/sources/probe`** (`probeSourceCandidate(candidateId)` → `SourceProbeResponse`); `normalizePlugin`/`normalizeHealth` (v3-поля), `resolveSource` теперь нормализует `proxyUrl`, `sid`, `direct`, `playUrl`; `SourceProtocol` включает `hls`/`dash`; `kindText` — embed/availability. С 19:14: `resolveSource` нормализует `proxyUrl`/`sid`/`direct`/`startLevel`/`candidates[]` (список `failover` собирает `SourcesPanel` из `res.candidates`: тот же `item_id`/провайдер, протокол `hls`, URL из `playUrl`/`proxyUrl`, выбранный кандидат первым), `probeSourceCandidate` используется hls.js-сессией для оценки скорости (`abrEwmaDefaultEstimate`), `postPlaybackMetrics` — для событий hls.js. |
| `useDelayedFlag.ts` | 27 | P7 «загрузка без мигания»: `useDelayedFlag(active, delay = 150)`; для скелетонов поиска и серий; вызовы — в безусловной зоне до ранних `return` (урок инцидента 16:08–16:17). |
| `searchA11y.ts`, `titleHints.ts` | 138 / 133 | История поиска (`kadr.searchHistory.v1`, до 5) и подсказки при нуле; разбор «грязных» имён файлов без TMDB. |
| `data.ts`, `model.ts` | 145 / 53 | Типы API, `displayTitle`, `formatRuntime`; `RailCard`; в `SortMode` дубль `fresh` удалён (task-81), старые `?sort=fresh` мапятся на `added`. |
| `discovery.ts`, `Artwork.tsx`, `artworkUrls.ts` | 176 / 80 / 59 | `useDiscovery`, `useRecommendations`; `HeroBackdrop`, `PosterArt`, `resolveArtwork`. |
| `remote.ts` | 302 | LAN-пульт хоста: `useRemoteEnabled`, `useLanRemoteBridge` (публикация `POST /api/remote/state`, long-poll `/api/remote/commands`, исполнение команд на `<video>`). |
| `views/HomeView.tsx` | ~494 (23–25 КБ, 19:05) | Главная-афиша: hero «Выбор редакции» + **hero-мета** (task-73: рейтинг · год · сезоны/длительность из `heroPicks[].meta`, до 2 жанров, пустые не показываются), `SmartRails` (умные полки), «Продолжить», рекомендации с `.rail-why`, «Коллекция», «Новое в библиотеке», «Сейчас обсуждают», вход в «Настроение вечера», футер. |
| `views/BrowseView.tsx` | ~879 | «Фильмы»/«Сериалы» (сетка, `MenuSelect`, сортировки без дубля «Недавно добавленные» → «Сначала новые» `sort=added`), «Моё» — 4 вкладки («Продолжить» с `×`/`Delete` и восстановлением фокуса `restoreContinueFocus`, «Избранное», «История», «Смотреть позже»), «Поиск-справочная». |
| `views/DetailView.tsx` | ~645 | Деталка-досье: hero-действия, вкладки «О фильме/О сериале», «Актёры и команда», «Серии», «Похожие», «Онлайн-источники» (`SourcesPanel`); `WatchProviders`, трейлеры/кадры, теги, «В коллекцию», `MatchDialog`; **бейдж «Новая серия» / `CalendarNote`** по `GET /api/titles/{id}/airing` (в `ui/src` с 19:00; в бандле нет). |
| `components/Cards.tsx` | ~183 (7835 Б, 18:41) | `PosterCard` (бейдж «Новинка» `.pcard-fresh`), `StillCard`, `TrendCard`; **`CardProgress`** (task-74): `role="progressbar"`, `aria-label` «Просмотрено»/`Watched`, `aria-valuemin/max/now`, `aria-valuetext="NN%"` на `.pcard-progress`/`.scard-track`, только при `0 < pct < 100`; один узел на карточку. |
| `components/Rail.tsx`, `Bits.tsx`, `QuickLook.tsx` | 89 / 23 / 172 | Горизонтальная полка с `reason`; `TmdbCredit`; быстрый просмотр. |
| `components/MatchDialog.tsx` | ~495 | «Уточнить метаданные»: `GET /api/discover/search`, `PATCH /api/titles/{id}/match`, `role=dialog aria-modal`. |
| `components/Onboarding.tsx` | 188 | Первый запуск: 3 шага, `kadr.onboarded`, `inert` на `.app-shell`. |
| `components/WatchProviders.tsx` | 142 | «Где смотреть»: `/api/titles/{id}/watch-providers`, группы `flatrate|free|ads|rent|buy`, атрибуция JustWatch/TMDB. |
| `components/ShortcutsHelp.tsx` | 153 | Оверлей «Клавиши и пульт» (`?`), `role=dialog`, `Tab`-цикл, `Esc` возвращает фокус (строки про `Shift+I`/`Shift+K`/A–B — в финальном бандле 19:39:49). |
| `components/WatchlistUi.tsx` | ~206 (8851 Б, 17:57) | **С 17:25.** `WatchlistToggle` («Смотреть позже»), `PersonalRatingControl` («Ваша оценка от 1 до 10», «Смотрел», «Сбросить вашу оценку», клавиатура 1–10: стрелки/Home/End/цифры без потери фокуса на звёздах — фикс 17:59:22), `PersonalRatingBlock`, `useRatingReveal`; оптимистичные состояния с откатом. |
| `components/WatchlistShelf.tsx`, `Watchlist.tsx` | 189 / 135 | Полка «Смотреть позже» (`added_at DESC`, пустое состояние); `watchlistFetch`, `apiSetWatchlist`, `apiPutRating`. |
| `components/Rails.tsx` | 232 | `SmartRails`: `next_up`/`finish`/`start`/`revisit`, `RailShelfCard`. |
| `components/MoodPicker.tsx` | 665 | `MoodDialog`: 6 настроений, компания, длительность → `POST /api/mood/pick`; «Случайный фильм» → `POST /api/mood/random {exclude, favorites_only}`. |
| `components/CollectionsPanel.tsx` | 624 (28 481 Б, 18:38) | **С 17:23; P3-фиксы 18:38–18:46.** `CollectionsSection` для «Моё»: `GET /api/collections`, создание/переименование/удаление, состав; **антидубликаты имён** (`collectionNameKey`/`findCollectionByName`: trim + схлопывание пробелов + lower; предпроверка + свежий `GET` перед `POST`; `role=alert` «Коллекция «…» уже есть…», `aria-invalid`, ввод сохраняется; переименование в существующее имя запрещено); **SPA-актуальность**: слушает `kadr:collections-changed` и `focus` окна → `loadList()` + перезагрузка состава раскрытой коллекции, чистка обложек удалённых, игнор устаревших ответов по `coversSeq`/`detailSeq`; пустая карточка — «Пусто — добавьте тайтлы» без «0 тайтлов». |
| `components/CollectionsDetail.tsx` | 518 (20 631 Б, 18:38) | Детали коллекции + `AddToCollectionButton` (в деталке: `PUT/DELETE /api/collections/{id}/items/{title_id}`), `TitleTagsBlock`; `createAndAdd` при совпадении имени добавляет в существующую коллекцию (не создаёт дубль), защита от двойного submit; перечитывает список по `kadr:collections-changed`/`focus` при открытом попапе. |
| `components/collectionsApi.ts` | 144 | Клиент `/api/collections*`, `/api/tags`, `/api/titles/{id}/tags`; `COLLECTIONS_CHANGED_EVENT = "kadr:collections-changed"`, `notifyCollectionsChanged()` (диспатчит после create/patch/delete); `collectionNameKey`/`findCollectionByName`. |
| `components/TrailerModal.tsx`, `TrailerGallery.tsx`, `TrailerMedia.ts` | 145 / 223 / 48 | Трейлер (`https://www.youtube.com/embed/{key}`), галерея кадров/постеров, `GET /api/titles/{id}/media`. |
| `components/PeopleSheet.tsx` | 317 | Шит персоны: `GET /api/people/{tmdb_id}`, фильмография с `library_title_id`/`in_library`. |
| `components/PluginsView.tsx` | 1290 | Экран «Плагины» (`#/plugins`, 6-й пункт nav): `GET /api/plugins` (v3-плагины с `valid:true`), вкл/выкл, health, логи, rescan; `kindText`/`healthMeta` для embed/availability/source-provider; при детском режиме страница закрыта `KidsSettingsGate` (в `ui/src` с 18:52). |
| `components/SourcesPanel.tsx` | 1225 (62 549 Б, 19:14:15) | Вкладка «Онлайн-источники»: `GET /api/sources/providers` (пустое состояние при `no_enabled_sources`), `POST /api/sources/search`, «Смотреть» → `POST /api/sources/resolve` → `onWatch(OnlinePlayback {playUrl, protocol, provider, itemTitle, qualityText, titleId, candidateId})` → `App.tsx` `watchOnline` → `<video src=playUrl>`; с 19:14 для `hls` собирает полный объект `OnlinePlayback` (`playUrl` — прокси-URL из `resolve`, `failover` — резервные HLS-кандидаты того же item/провайдера с `proxyUrl`, выбранный первым, `startLevel`, `sid`, `candidateId`, `titleId`) и отдаёт его в `onWatch` → `watchOnline` → `OnlinePlayback.mountOnlinePlayback` (hls.js); для `dash` — «DASH пока не поддерживается» с показом ссылки, в плеер не отдаётся. `proxyUrl`/`sid`/`direct` используются (`probeSourceCandidate` — оценка скорости для `abrEwmaDefaultEstimate` в hls.js-сессии); `PlaybackDiagnostics`/`useOnlineDiagnostics` — панель диагностики, `POST /api/sources/metrics`. |
| `components/RemotePairing.tsx` | 326 | Модалка «Пульт» (`.remote-panel`): статус, «Пульт выключен на сервере», код привязки, устройства, отвязка. |
| `components/PlayerParams.tsx` | 270 | Панель параметров плеера: скорость, качество (по `quality` кандидата для онлайн-потоков), аудио, субтитры. |
| `components/SubtitleMenu.tsx`, `subtitleUtils.ts` | 440 / 243 | Меню CC: дорожки с бейджами SDH/CC/AD и подписями, «Выключены», синхронизация ±100 мс/«Сброс» (удержание ускоряет), ±5000 мс. |
| `components/TranscriptPanel.tsx` | 535 | Панель «Текст»: реплики дорожки, `aria-current` по `subActiveIndex`, локальный поиск (`ё = е`). |
| `components/KidsPinDialog.tsx`, `KidsModeBlocked.tsx`, `KidsSettingsSection.tsx`, `kidsPolicy.ts` | 476 / 49 / 71 / 143 | Детский режим: PIN из 4 цифр (`hashPin`, `newSalt`, `readKidsState`/`writeKidsState` в `localStorage`), «Только детское» — эвристика по жанрам TMDB, блокировка, секция настроек. `KidsPinDialog` обновлён под гейт (18:54). |
| **`components/KidsSettingsGate.tsx`** | **74 (4505 Б, 18:52)** | **Новое (P3-доработка task-45).** PIN-гейт шита настроек (`variant="sheet"`, «Настройки для родителей») и страницы «Плагины» (`variant="page"`, «Только для родителей»): пока гейт активен, содержимое (язык, субтитры, папки, экспорт/импорт/сброс, смена PIN, подключение источников) не рендерится вовсе — вместо него `.kids-gate`-карточка с кнопками «Ввести PIN родителя» (`onUnlock` → `askSettingsParents`/`openPluginsPage`) и «Назад в каталог»/назад; меняется только сам PIN-диалог до верного PIN. В бандле: `kids-gate` ×31, «Только для родителей» ×2. |
| **`components/PlayerHooks.tsx`** | **559 (26 332 Б, 19:06:24)** | **Новое (task-71, R14 «Для гиков»).** Чистые презентационные компоненты: панель «Статистика воспроизведения» (`PlayerStatsSnapshot`: ширина/высота видео и элемента, fps, `getVideoPlaybackQuality()` — всего/дропы/повреждённые, буфер вперёд/назад в секундах и байтах, TTFB, `hlsLevel/hlsLevels/hlsWidth/hlsHeight/hlsBitrateKbps/hlsAuto/hlsMode` из `video.hls`/`window.__kadrHls`), полоса `data-testid="kadr-hooks"` `role="toolbar"` «Для гиков: повтор A–B и закладки» с кнопками `data-hook` (A, B, сброс, «Добавить закладку на текущее время (Shift+K)», список закладок со счётчиком, статистика `Shift+I`), чипы `kadr-ab-chip-a/b`; данные читаются императивно из `App.tsx` (rAF ~500 мс), чтобы 60 fps воспроизведения не перерисовывали файл. |
| **`components/PlayerTimeline.tsx`** | **307 (14 494 Б, 19:11:50)** | **Новое (task-70, R11–R13).** Презентация таймлайна: `TimelineChapter`, `TimelineSegment`, `TrickplayInfo`/`TrickplayTile`, `BufferedRange`, `fmtClock`, `bufferedAhead`; главы на seek-дорожке, bubble-превью (trickplay-спрайт плитки или таймкод), полоса буфера впереди, HUD-название главы. Рантайм-гард ответа `GET /api/play/{id}/timeline` (старый сервер → 404 → пусто). |
| **`components/Calendar.tsx`** + `calendar.css` | **399–400 (18 937 Б, 19:25:54)** + 413 (9669 Б) | **Новое (task-65/F6), 19:00–19:02.** «Расписание»: `CalendarItem`/`CalendarPayload`/`AiringInfo`/`ReminderToast`, `CALENDAR_GROUP_ORDER = today/tomorrow/this_week/later`, `CalendarSection` (секция в «Моём»/на Главной), `CalendarToast` (напоминание при `calendar_reminders`), `CalendarNote` (бейдж «Новая серия»/«в расписании» на деталке; **task-86:** проп `ru: boolean`, дата следующего эпизода форматируется `formatAirDate(day, ru, today)` → «22 декабря, вт · сегодня»/«… · завтра» в русском UI, английский — «Tue, 22 Dec · today»; `App.tsx`: `<CalendarNote airing={airingInfo.info} t={t} today={calendarToday} ru={ru} />`), `formatAirDate` (`YYYY-MM-DD` → локальная дата; `MONTHS_RU`/`WEEKDAYS_RU`, `MONTHS_EN`/`WEEKDAYS_EN`; суффикс «сегодня/завтра» по `dayDiff`; чистая функция), хуки групп; в бандле 19:39:49 есть (см. раздел «Финальный бандл и его состав»). |
| `ux-tail.css`, `settings.css`, `player.css`, `search-a11y.css` | 78 / 359 / 217 / 400 | Отдельные слои (см. «Сборка и доставка»). |

## Потоки данных

```
mount ──► GET /api/bootstrap ──► films[], continue, favorites, settings, recent_searches, library_count
  │           └─► первый запуск: library_count === 0 && !isOnboarded() && !demo → Onboarding поверх boot-card
  ├─► useDiscovery() ──► GET /api/discover?section=…
  ├─► useRecommendations(id) ──► GET /api/titles/{id}/recommendations?limit=12
  ├─► GET /api/health ──► metadata.available (TMDB); remote.enabled (LAN-пульт)
  ├─► GET /api/home/rails ──► SmartRails на Главной (next_up / finish / start / revisit)
  ├─► GET /api/calendar?today=YYYY-MM-DD&from=&to= ──► CalendarSection («Расписание»), CalendarToast
  │        └─► POST /api/calendar/refresh (по кнопке/напоминании); при focus/visibility — повторное чтение
  ├─► прямой deep-link #/t/<id>/<layer> ──► тайтла нет в films[] → GET /api/titles/{id} → merge → applyHash() снова
  ├─► открытие деталки ──► GET /api/titles/{id}, /related, /watch-providers, /media
  │        └─► GET /api/titles/{id}/airing ──► CalendarNote «Новая серия»/«в расписании» (has_new_episode)
  ├─► MatchDialog ──► GET /api/discover/search → PATCH /api/titles/{id}/match → обновить title
  ├─► актёр в составе ──► PeopleSheet ──► GET /api/people/{tmdb_id} → filmography/in_library
  ├─► «Смотреть» ──► GET /api/titles/{id}/sources ──► items/hint/code
  │        └─► вкладка «Онлайн-источники» ──► GET /api/sources/providers → POST /api/sources/search → POST /api/sources/resolve
  │                 ├─► MP4/WebM: watchOnline(playUrl) → <video src="https://…"> (проверено на Archive: играет)
  │                 ├─► HLS: resolve вернёт playUrl=/api/proxy?u=…&sid=…&p=… (direct:false) + proxyUrl + candidates[].proxyUrl;
  │                 │      SourcesPanel собирает failover-список → watchOnline(полный объект) → OnlinePlayback:
  │                 │      mountOnlinePlayback(video, stream, opts) → hls.js (attachMedia/loadSource) либо native HLS;
  │                 │      probeSourceCandidate(candidateId) → POST /api/sources/probe (оценка скорости → abrEwmaDefaultEstimate);
  │                 │      события hls.js → postPlaybackMetrics → POST /api/sources/metrics; снимок → useOnlineDiagnostics (OSD/диагностика)
  │                 ├─► DASH: SourcesPanel → «DASH пока не поддерживается» + ссылка; плеер не запускается
  │        └─► локальный старт ──► GET /api/play/{id}/subtitles (items с type/sdh), GET /api/progress/{item_id}
  │                 └─► <video src="/api/play/{source_id}"> (Range/206)
  ├─► поиск (debounce 250 мс) ──► searchLoading → GET /api/catalog?q=…&limit=500
  │        ├─► история: localStorage["kadr.searchHistory.v1"] ∪ recent_searches; POST/DELETE /api/search/history
  │        └─► скелетон .skel-card только если запрос идёт > 150 мс (useDelayedFlag)
  ├─► прогресс ──► PUT /api/progress/{item_id} (каждые 5 с, пауза, перемотка, завершение, Esc)
  │                 └─► pagehide/beforeunload/visibilitychange → flushProgressBeacon (sendBeacon POST — сервер принимает POST-алиас) / fallback fetch keepalive PUT
  │                 └─► «×»/Delete в «Продолжить» → DELETE /api/progress/{item_id}; restoreContinueFocus — фокус на следующую/предыдущую карточку → вкладку → .scard → #mine-title → пустое состояние → main
  ├─► watchlist ──► GET /api/watchlist; PUT/DELETE /api/watchlist/{title_id}; ratings: GET/PUT/DELETE /api/ratings/{title_id}
  ├─► коллекции/теги ──► GET/POST /api/collections, GET/PATCH/DELETE /api/collections/{id}, PUT/DELETE …/items/{title_id}; GET /api/tags; GET/PUT /api/titles/{id}/tags
  │                 └─► мутации → notifyCollectionsChanged() → событие kadr:collections-changed → CollectionsPanel/CollectionsDetail перечитывают список (и состав раскрытой); плюс перечитывание по focus окна
  ├─► mood ──► POST /api/mood/pick; POST /api/mood/random
  ├─► плагины ──► GET /api/plugins (v3: 4 валидных), POST /api/plugins/rescan, GET /api/plugins/{id}, POST …/enable|disable|health, GET …/logs
  ├─► LAN-пульт (хост) ──► GET /api/remote/status; POST /api/remote/pairing/start, devices/{id}/revoke, devices/revoke-all; POST /api/remote/state; GET /api/remote/commands?after=&wait=true
  ├─► избранное ──► PUT/DELETE /api/favorites/{title_id}
  ├─► настройки ──► PUT/PATCH /api/settings (+ зеркало localStorage["kadr.prefs"], в т.ч. subtitleOffsetMs, calendarReminders)
  ├─► данные ──► GET /api/export (kadr.backup.v2: 12 ключей, без bookmarks), POST /api/import
  ├─► детский режим ──► localStorage (PIN-хэш+соль, флаг «только детское»); при активном режиме шит настроек и «Плагины» рендерят KidsSettingsGate
  └─► скан ──► POST /api/library/scan {path} (с 18:17:09 бэкенд инвалидирует кэш каталога — новый тайтл виден сразу)
```

### Плеер: подробности (19:37, `App.tsx` + `OnlinePlayback.tsx`)

- `<video>` c `src={onlineStream && !onlineStream.hls ? onlineStream.url : …}`: для локального
  файла — `/api/play/{source_id}` (`Range`-поток), для онлайн MP4/WebM — прямой URL из `resolve`
  (`watchOnline({playUrl, candidateId, protocol, …})` → `pluginsStream = {id: "online:"+candidateId,
  url}` → `playingStreamRef`; для MP4 `hls` не выставляется). **Для HLS** `onlineStream.hls` —
  `OnlinePlayback`-объект: `<video>` монтируется без `src`, полный resolve-объект хранится в
  `onlineSpecRef`/`onlineHandleRef` (`failover`, `startLevel`, `sid`), hls.js-сессию создаёт
  `mountOnlinePlayback(video, spec, callbacks)` (обработчик изменений → `setOnlineHlsSnap` для
  OSD/диагностики); `setManualLevel` доступен из меню качества (ручной уровень/авто). При входе
  в плеер для онлайн-потока прогресс/автопереход по эпизодам отключаются (`if (onlineStream) return`).
  `OnlinePlayback.tsx` (1073 строки): `buildHlsConfig` (`enableWorker`, `lowLatencyMode:false`,
  `startFragPrefetch`, `abrEwmaDefaultEstimate` из probe/fallback, `abrBandWidthFactor 0.9`,
  `abrBandWidthUpFactor 0.7`, буферы 30/120 с / 60 МБ / backBuffer 30 с), `autoLevelCapIndex`
  (потолок по высоте экрана), `chooseStartLevel` (`startLevel` из resolve, иначе по probe/скорости,
  применяется на `MANIFEST_PARSED`); ошибки `NETWORK` → `startLoad()` с backoff, `MEDIA` →
  `recoverMediaError()`/`swapAudioCodec()+recoverMediaError()`, неиcлечимые/повторные фатальные →
  failover на следующий HLS-кандидат из `stream.failover` с сохранением `currentTime` и
  `failoverIndex`; события метрик (`manifest_parsed`, `first_frame`, `frag_loaded`, `level_switched`,
  `downshift`, `stalled`, `failover`, `playback_ended`…) → `POST /api/sources/metrics`;
  `PlaybackSnapshot` (`engine: "hls.js"|"native"|"none"`, `phase`, `levelIndex`, `levels[]`,
  `manualLevel`, `failoverIndex`, `events[]`…); при `video.canPlayType("application/vnd.apple.mpegurl")`
  — `engine = "native"` (сам `<video>` играет проксированный HLS, без hls.js).
- **`shift+I` → «Статистика воспроизведения»**: `hooksStatsTick` rAF-цикл ~500 мс собирает
  `videoWidth/videoHeight`, размер элемента, `getVideoPlaybackQuality()`, буфер (`video.buffered`
  вперёд/назад от `currentTime`), PerformanceResourceTiming для текущего URL (TTFB), HLS-данные
  из `(video as any).hls` или `window.__kadrHls` (`levels`, `currentLevel`, `loadLevel`,
  `autoLevelEnabled`). `PlayerHooks` рендерит таблицу; при отсутствии HLS-инстанса строка «hls»
  = «нет (локальный файл или поток не через hls.js)».
- **A–B**: `abA`/`abB` (сек), кнопки в полосе «Для гиков» и `data-hook`; в rAF-цикле при
  `pos >= abB - 0.05` → `seek(abA)`; сброс; чипы `kadr-ab-chip-a/b` в OSD.
- **Закладки**: `bmItems` грузятся `GET /api/titles/{titleId}/bookmarks` при входе/смене тайтла;
  `hooksSourceId = pluginsStream ? "online:"+id : activeSource.id`; `visibleBookmarks` —
  закладки текущего source/episode ярко, чужие приглушены; «Добавить закладку» (`Shift+K`/кнопка) →
  `POST {time_ms: Math.round(pos*1000), source_id, episode_id?, note?}` → 201 `{bookmark, item}` →
  добавить в список; удаление → `DELETE /api/titles/{id}/bookmarks/{id}` → `{ok, removed}`.
- **Timeline**: `GET /api/play/{sourceId}/timeline` при смене источника/серии; `PlayerTimeline`
  получает `{chapters, segments, trickplay}`; при `trickplay.status === "pending"` — до 12
  повторных запросов (интервальный таймер), затем `ready`/`unavailable`; сегменты
  `intro|recap|credits|preview|commercial` — данные для кнопок пропуска (с 17:06 есть и
  захардкоженная кнопка `#skipIntro` по настройке `skip_intro` и окну 90 с — оба механизма
  сосуществуют).
- **Пропуск интро**: при `prefs.skipIntro`, сериале, `0.5 ≤ pos < 90` и остатке > 5 с — кнопка
  `#skipIntro` «Пропустить интро 1:30» (`.polish-skip-intro`), клик → `seek(min(duration,
  max(pos+5, 90)))`, тост «Интро пропущено», `introSkippedRef` по источнику/серии.
- **Субтитры**: свой оверлей реплик с задержкой `subtitleOffsetMs` (±5000, шаг 100; зеркалится
  в `progress.subtitle_offset_ms`), `SubtitleMenu` с бейджами SDH/CC/AD и подписями типов, по
  умолчанию — первая обычная дорожка `type === "subtitles" && !sdh`; `TranscriptPanel` с
  локальным поиском; `ok === false` отфильтровываются.
- **Автопереход**: `onEnded` → `.kadr-next` с отсчётом 5 с → `startNext`; для онлайн-потока не
  применяется. **task-87 (закрыт в бандле 19:39:49):** баннер `.kadr-next` позиционируется над
  треком по `--pe-next-bottom` (`player.bottom − track.top + 10px`; `ResizeObserver`/`resize`/rAF,
  нижняя панель растёт при «Пропустить интро»), корень `pointer-events:none`, кликабельны только
  `.kadr-next-actions`/`.kadr-next-btn` (`pointer-events:auto`), таймер — `pointer-events:none`;
  при показе фокус → «Смотреть сейчас», при отмене/закрытии/автопереходе → обратно на Play/Pause;
  Space/Enter на кнопках баннера — нативный клик (глобальный `toggle()` пропускает события из
  `.kadr-next`), `K` — play/pause.
- **Меню параметров** (`PlayerParams`): скорость `playbackRate`, качество (список по
  `quality.height` кандидатов), аудио (язык/дорожка), субтитры.

## Навигация, ввод, фокус

- **Hash-маршруты** (`#/`, `#/films`, `#/series`, `#/mine/<continue|favorites|history|watchlist>`,
  `#/search`, `#/plugins` → страница 5, `#/settings`, `#/t/<id>/<about|episodes|cast|similar|source|play>`),
  query `?from=…&tab=…`, `#/films?genre=…&sort=rating|year|title|added` (`fresh` → `added`).
- **Холодный deep-link (task-33b):** `applyHash()` для `parts[0] === "t"` при `index < 0`
  догружает `/api/titles/{id}` и повторяет маршрут для любого слоя; тайтл без источника →
  `#/t/…/source` (шит «Выбор источника»). QA: 25/25 player-входов + 20/20 source/about.
- **Глобальные шорткаты:** `/` → поиск; `?` → `ShortcutsHelp`; `M` — mute в плеере; `Delete` на
  «Продолжить» — убрать запись (фокус переносится `restoreContinueFocus`, task-80); в плеере
  `Shift+I` — статистика, `Shift+K`/`Shift+D` — закладка, `Shift+A`/`Shift+B`/`Shift+X` — A–B-повтор,
  кнопки A/B/сброс в полосе `kadr-hooks`.
- **Клавиатура/пульт:** единый `keydown`-обработчик в `App.tsx`; первый `Tab` показывает
  skip-link `.my-skip`; обход контента по геометрии (`data-row`); `MenuSelect` с roving focus.
- **«Дымка»:** hover-превью без `inert`; `←` открывает меню, `Esc` возвращает фокус на `origin`.
- **Фокус после VT (task-35):** `go(p)` → `runViewTransition(() => flushSync(commit))`, затем
  `land()`/`tick()` rAF-циклом до и после `vt.finished`; учитывается `inert` (онбординг) и
  закрывающаяся «Дымка»; `focusDrawerWhenReady` — под reduced-motion.

## Motion 2026 и загрузка

- **VT страниц** (`.main-pane { view-transition-name: kadr-page }`, old 140 мс / new 220 мс),
  **hero-кроссфейд** (`.hero-ghost`/`.hero-frame`), **fade вкладок** (`.dv-body` `kadr-body-in 160ms`),
  **OSD** через `transform: scaleX/scaleY`, **focus-zoom карточек** — как раньше.
- **task-75 (VT-shared, `motion.ts`/`App.tsx` с 18:59; в финальном бандле 19:39:49 `kadr-vt-share`
  присутствует — 4 вхождения, `kadr-vt-share-back` — 2):** `runViewTransition(update, { shared:
  true | "back" })` → класс `kadr-vt-share` на `<html>` глушит fade `.main-pane` на время перехода;
  общий элемент (постер полки → арт деталки) получает `view-transition-name: kadr-share` inline;
  счётчик `activeShared` снимает класс в `release()` по `finished`; `motionAllowed()` уже отсекает
  `visibilityState === "hidden"`, reduced-motion (системный и ручной `kadr-reduced-motion`) и
  отсутствие API — тогда обычный `update()`. **С 19:32:32 (task-87):** третий вид — `shared:"back"`
  (возврат деталка → полка): на время перехода дополнительно вешается `kadr-vt-share-back`, чтобы
  под летящим постером сразу была видна полка; снимается тем же `release()` при `activeShared === 0`.
  `motion.ts` — 117 строк, 5938 Б, 19:32:32.
- **P7 «загрузка без мигания»:** `useDelayedFlag(active, 150)`; скелетоны `.skel-card`/
  `.ep-skeleton-grid` с `kadr-skel-in 160ms`, отключаются в reduced; быстрый ответ (< 150 мс) —
  без скелетона.
- `prefers-reduced-motion` **и** класс `kadr-reduced-motion` отключают ghost/VT/focus-zoom;
  в финальном бандле 19:39:49 `kadr-reduced-motion` — 64 вхождения.
- Волна 19:00: анимации появления шитов/модалок, тосты `polish.css`, подсветка активной реплики
  `TranscriptPanel`, hero-meta без анимаций, полоса прогресса карточек статична (`animation:none`,
  `transition:none`).
- **Слой `visual.css` (20-й, task-76; обновлённая версия с 19:39:49 — 14 771 Б, 216 строк, 19:37:26):**
  не анимации, а системные предпочтения доступности и состояния загрузки — `@media
  (prefers-reduced-transparency: reduce)` снимает `backdrop-filter` у OSD-панелей плеера, у
  поповеров/модалок (`.tr-backdrop`, `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.sheet-layer`,
  `.menu-select-list`, `.cal-note-detail` и др.) и у мелких бейджей поверх постеров/в плеере
  (`.pcard-tag`, `.srail-badge`, `.kadr-hooks`, `.kadr-stats` и др.), делая подложки непрозрачными
  (`rgba(6,6,9,.94)`/`#151519`/`#101014`); `@media (prefers-contrast: more)` повышает контраст
  подписей и рамок; **статичные скелетоны**: `.ep-skeleton` и `.cal-skel span` получают
  `background:#131316; animation:none !important` вместо бесконечного shimmer (`kadr-shimmer 1.7s`
  у серий, `cal-shimmer 1.3s` у расписания) — единый язык с `.skel-art`/`.skel-card`; **boot/recovery-
  экраны** — `.boot-screen`/`.boot-card`/`.boot-mark`/`.boot-scan`/`.boot-refresh`/`.scan-error`/
  `.scan-ok` в языке `.empty-panel`: заголовок Prata `var(--display-3)`, нейтральный графит без
  янтарной ауры, кнопки 46px/r8/13px, карточка width 100% (не выходит за вьюпорт на 390). Слой идёт
  последним, чтобы перекрывать `redesign.css`/`player-extras.css`/`subtitles.css`/`polish.css`/
  `calendar.css`; базовый вид без предпочтений не меняется. В бандле 19:39:49: `prefers-reduced-transparency`
  3, `prefers-contrast` 3, `backdrop-filter:none` 12, `boot-screen` 5, `boot-card` 39,
  `animation:none!important` 14. Визуально в браузере на `:8788` не перепроверялся.

## Поиск, история и доступность

- `searchA11y.ts`: локальная история `kadr.searchHistory.v1` (до 5), слияние с
  `recent_searches`, `DELETE /api/search/history`; debounce 250 мс, скелетон > 150 мс.
- Объяснимые рекомендации: `.rail-why` — «вы смотрели» только при реальном прогрессе, «в вашем
  списке» при избранном/«Смотреть позже», иначе «Похожие по жанрам…».
- **Доступность (новое):** `CardProgress` — `role="progressbar"`, `aria-label="Просмотрено"`,
  `aria-valuemin=0`, `aria-valuemax=100`, `aria-valuenow`, `aria-valuetext="NN%"` (task-74);
  `.continue-remove` — хит-зона 44×44 при видимом кружке 36×36 (task-80); `KadrAB`/hooks-полоса —
  `role="toolbar"`, `aria-label` «Для гиков: повтор A–B и закладки»; кнопки добавлять/убирать
  закладку с `aria-label`; модалки/шиты (`MatchDialog`, `MoodDialog`, `TrailerModal`,
  `RemotePairing`, `PeopleSheet`, коллекции, `KidsPinDialog`, `KidsSettingsGate`) — `role=dialog`/
  `group aria-labelledby`, фокус-ловушка, возврат фокуса; `aria-live` у тостов и подсказок.

## Настройки, детский режим и данные

- Панель настроек в `App.tsx` + `settings.css`: строки `#setting*`, `role=switch`, циклические
  кнопки; мгновенное состояние — `settingsPrefs` (`localStorage["kadr.prefs"]`), затем
  `PUT /api/settings`; при загрузке серверные значения перекрывают локальные. В API настроек с
  18:59 — `calendar_reminders` (17 полей на 19:00), в `settingsPrefs` — `calendarReminders`.
- **Детский режим:** `KidsSettingsSection` в шите настроек («Детский режим», «Только детское»,
  «Сменить PIN»), `KidsPinDialog` (4 цифры, хэш + соль в `localStorage`, не на сервере),
  `KidsModeBlocked` («ДЕТСКИЙ РЕЖИМ · Недоступно в детском режиме»), эвристика жанров
  (`kidsPolicy.ts`: заблокированные `horror/thriller/crime/action/war/drama/mystery/romance`,
  якорные `animation/family/adventure/comedy/fantasy/sci-fi/documentary/music`), **с 18:52–18:55
  — `KidsSettingsGate`:** при активном режиме шит настроек и страница «Плагины» не рендерят
  содержимое (язык, субтитры, папки, экспорт/импорт/сброс, смена PIN, подключение источников) —
  только гейт с «Ввести PIN родителя» / «Назад в каталог» / «Только для родителей»; после
  верного PIN открывается сам шит/страница. Не возрастные рейтинги, а фильтр-эвристика.
- Панель «Данные»: экспорт `GET /api/export` → `kadr.backup.v2` (12 ключей: `favorites, progress,
  settings, search_history, watchlist, personal_ratings, collections, tags, title_tags`; закладки
  и календарь не входят), импорт `POST /api/import` (v1/v2), сброс прогресса `DELETE /api/progress`,
  `.kadr-conn` — оффлайн-индикатор.

## Финальный бандл и его состав (19:42)

- **Задеплоен `ui/dist/index.html` 19:39:49 — 1 974 842 Б (gzip 660.07 kB, `tsc` 0), `:8788` отдаёт
  побайтно (sha256 19:40; served bytes = dist bytes 1 974 842); бэкенд `target\debug\sc.exe`
  19:33:29 — 25 349 120 Б** (тот же размер, что у 19:17:16; пересобран с фиксом `hls.rs`; в финале
  19:39:49 не менялся; процессы `:8788`/`:8794` перезапущены в 19:39:52, PID 48204/54464;
  `/api/health` 19:39:59 → ok, uptime 5 с; 19:40:38 → ok, 54/0, uptime 47 с). Это последний деплой
  итерации. В бандл вошли: `OnlinePlayback.tsx`/`plugins-api.ts` от 19:20:48 (`setManualLevel`/
  `manualLevel`, нативный HLS `engine:"native"`), `index.css` 19:21:20 (шкала `--display-1..4`,
  task-72), `main.tsx` 803 Б / 30 строк (19:36:45) и **обновлённый `visual.css`** 14 771 Б / 216 строк
  (19:37:26 — 20-й слой: reduced-transparency/contrast для OSD, поповеров, модалок и бейджей;
  статичные скелетоны `.ep-skeleton`/`.cal-skel span`; boot/recovery-экраны), `App.tsx` 447 664 Б /
  9029 строк (19:36:37), `Calendar.tsx` 18 937 Б / 399–400 строк (19:25:54 — фикс task-86),
  `player-extras.css` 497 строк / 15 212 Б (19:31:52), `motion.ts` 5938 Б / 117 строк (19:32:32) —
  фикс task-87. Заменены все предыдущие сборки вечера: 18:59:05 (1 324 830 Б, бэкенд 18:59:48 —
  25 343 488 Б), 19:16:58 (1 963 345 Б), 19:23:12 (1 963 727 Б), 19:27:54 (1 968 410 Б), 19:33:49
  (1 970 887 Б; бэкенд 19:17:16). Правок в `ui/src` позже 19:37:26 не было (сверено 19:40).
  Бэкенд 19:33:29 = 19:17:16 (волна 18:59:48 + фикс trickplay `crates/sc-services/src/timeline.rs`/
  `timeline_api.rs` 19:14:50 + правки `bookmarks.rs` 19:10, `calendar_api.rs`/`server.rs` 19:07,
  `enrichment.rs` 19:02) + **фикс `hls.rs`** (19:33:22, 576 строк, 27 033 Б: `replace_uri_attr`
  заменяет только содержимое кавычек `URI="…"`, хвостовые атрибуты вроде `,BYTERANGE="719@0"` у
  `EXT-X-MAP`/`EXT-X-KEY`/`EXT-X-MEDIA`/`EXT-X-I-FRAME-STREAM-INF` остаются отдельными кавычковыми
  атрибутами и не попадают в прокси-URL; регресс-тест
  `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`).
- **В бандле 19:39:49 подтверждено** (поиск по отдаваемому телу, 19:39–19:40):
  - **`visual.css` (обновлённый 20-й слой):** `prefers-reduced-transparency` (3), `prefers-contrast`
    (3), `backdrop-filter:none` (12), `boot-screen` (5), `boot-card` (39), `boot-mark` (4),
    `boot-scan` (12), `scan-error` (9), `scan-ok` (9), `.ep-skeleton`/`ep-skeleton` (11/13),
    `.cal-skel` (6), `background:#131316` (5), `animation:none!important` (14), `tr-backdrop` (6),
    `menu-select-list` (7), `pcard-tag` (9), `srail-badge` (4), `kadr-stats` (51);
  - **шкала `--display-1..4` (task-72):** `--display-1` (14), `--display-2` (15), `--display-3` (12),
    `--display-4` (7), `--display-1-ls` (6), `--display-3-ls` (5);
  - **task-87 (закрыт):** `--pe-next-bottom` (3), `.player .kadr-next` (6), `kadr-next-actions` (6),
    `kadr-next-btn` (16), `kadr-next-timer` (8), `pointer-events:none` (61 по файлу),
    `pointer-events:auto` (23), `kadr-vt-share-back` (2), `kadr-vt-share` (4);
  - **task-86:** ветка `formatAirDate` для `ru` — «· сегодня» (1) и «· завтра» (1), `ru-RU` (4),
    «Следующая: » (1), «в расписании» (1), `airing-note` (1), `data-tracked` (1);
  - календарь: `/api/calendar` (2), `/api/calendar/refresh` (1), «Расписание» (2), «Новые серии» (1),
    `has_new_episode` (2), `/airing` (1), `calendar_reminders` (4);
  - hls.js-плеер: `hls.js` (19 вхождений; в 19:27:54 было 22; строка «hls.js version 1.7.5» — 1),
    `attachMedia` (13), `loadSource` (13), `recoverMediaError` (6), `swapAudioCodec` (5),
    `failover` (14), `manifest_parsed` (2), `first_frame` (2), `level_switched` (1), `downshift` (5),
    `abrEwmaDefaultEstimate` (14), `autoLevelCapping` (31), `startFragPrefetch` (8),
    `postPlaybackMetrics` (1), `setManualLevel` (1), `manualLevel` (22), `canPlayType` (1),
    `application/vnd.apple.mpegurl` (1), `getSnapshot` (14), «адаптивный поток · hls.js» (1), «DASH пока не
    поддерживается» (1), `/api/sources/probe` (1), `/api/sources/metrics` (2);
  - прочее: `trickplay` (11), `/timeline` (1), `/bookmarks` (3), `ab-chip`/`kadr-ab` (21),
    `hlsLevel`/`hlsAuto` (17), `hero-meta` (26), `pcard-progress` (16), `kadr:collections-changed` (5),
    `kids-gate` (31), `kadr-hooks` (91), `chapter` (45), `bufferAhead` (6), `proxyUrl` (10),
    `progressbar` (5; `role:"progressbar"` 3 — минифицированные имена), `kadr-reduced-motion` (64).
  - Литералов `new Hls`/`Hls.isSupported`/`mountOnlinePlayback` в минифицированном теле нет —
    имена локальных привязок переименованы; присутствие подтверждается встроенным кодом самой
    библиотеки hls.js 1.7.5 и строками модуля.
- **Исходники и сборка:** на 19:42 `App.tsx` 447 664 Б / 9029 строк (19:36:37 — финальная правка;
  19:31:51 — task-87: `useLayoutEffect` c `ResizeObserver`/`resize` считает `--pe-next-bottom =
  Math.round(player.bottom − track.top) + 10px` и пишет в `banner.style`, при показе фокус на
  «Смотреть сейчас», при скрытии — возврат на Play/Pause, Space/Enter на кнопках баннера — нативный
  клик без глобального `toggle()`, K — play/pause; 19:25:58 — фикс task-86), `motion.ts` 5938 Б /
  117 строк (19:32:32), `player-extras.css` 497 строк / 15 212 Б (19:31:52 — `.player .kadr-next
  { bottom: var(--pe-next-bottom, …); pointer-events:none; z-index:23 }`, кнопки/контейнер действий —
  `pointer-events:auto`), `components/Calendar.tsx` 18 937 Б / 399–400 строк (19:25:54 — проп `ru`,
  ветка русского формата даты), `OnlinePlayback.tsx` 42 236 Б (19:20:48), `plugins-api.ts` 29 457 Б
  (19:20:48), `main.tsx` 803 Б / 30 строк и **`visual.css` 14 771 Б / 216 строк (19:37:26 — обновлён)**,
  `index.css` 73 039 Б / 2617 строк (19:21:20 — шкала `--display-1..4`), `redesign.css` 108 991 Б
  (19:21:12). Все перечисленные правки вошли в сборку 19:39:49; правок позже 19:37:26 в `ui/src` не
  было (сверено 19:40). **Проверка task-87 авторами:** `player-extras/t87.log` (19:32:58), 1440×900
  и 390×844 — `notIntersectTrack:true`, `transportClean:true`, `allTrackSamplesAreTrack:true`,
  `focusOnWatch:true`, `gapAboveTrack:10`, баннер в пределах вьюпорта на 390; клик по правому краю
  трека при видимом баннере перематывает (179.47 → 54.44 с; 390: 177.37 → 91.45 с); Space на
  «Отмена» закрывает баннер и возвращает фокус на трек; Space на «Смотреть сейчас» запускает
  следующий эпизод; `errors []`. Флаг `notIntersectActions:false` — не дефект: кнопки вложены в
  контейнер действий. P3-хвосты из `ux/verify.md` (`.kadr-hooks` на 390 px шире экрана —
  горизонтальный скролл ~195 px до Stats/Bookmarks, кнопки 36 px) в task-87 не входили и в этой
  сборке не перепроверялись.
- **Что не проверено вживую:** адаптивный HLS в браузере на `:8788` — включён только Archive
  (прямой MP4; живой плеер 0 → 10.1 с, duration 305 с, проверка 18:05–18:15, путь `src=playUrl`
  не менялся); HLS-прокси проверен тестами/фикстурой Apple BipBop (24 варианта, сегмент 200
  `video/mp4`), hls.js-интеграция — `tsc` 0, наличием в бандле, но не живым воспроизведением HLS
  в проде. **Фикс `hls.rs` 19:33:22** закрывает приклеивание `,BYTERANGE="…"` к прокси-URL
  (в `p=pluginId,BYTERANGE="…"` → 403 `host_not_allowed`/`fragLoadError` на init-сегменте);
  отдельного лога прогона тестов в доках нет — фикс заявлен лидом. `POST /api/calendar/refresh`
  на `:8788` не гонялся; `days`/`items` пусты (`upcoming_titles:18`, `total:0`). Мутационные
  сценарии закладок/календаря проверялись на QA/dev-копиях агентов.

## Принятые границы и долг (на 19:42)

- Состояние — в `App.tsx` (useState + refs), без Redux/Zustand; компоненты получают пропсы;
  «для гиков»-данные читаются императивно из rAF-циклов, чтобы не перерисовывать плеер на 60 fps;
  hls.js-сессия инкапсулирована в `OnlinePlayback.tsx` (`mountOnlinePlayback` → handle/destroy,
  снимок через `useSyncExternalStore`). `App.tsx` 9029 строк — рефакторинг по
  `components/architecture-research.md` в планах.
- **Инвариант React:** новые хуки — только безусловно, до любых ранних `return` (React #310 /
  белый экран, инцидент 16:08–16:17, task-46).
- **hls.js:** `^1.7.5` в `package.json`; `OnlinePlayback.tsx` — `import Hls from "hls.js"`,
  `Hls.isSupported()` внутри `mountOnlinePlayback`, `attachMedia`/`loadSource(playUrl прокси)`,
  `buildHlsConfig`, `chooseStartLevel`, `autoLevelCapIndex`, восстановление `NETWORK`/`MEDIA`,
  failover по `stream.failover`, `setManualLevel` (ручной уровень/авто), `destroy()`; нативный
  HLS — через `canPlayType("application/vnd.apple.mpegurl")`. **DASH не поддерживается** (hls.js
  играет только HLS; `SourcesPanel` показывает «DASH пока не поддерживается»).
- **Онлайн-источники:** включён только Archive (MP4); HLS-кандидатов в проде нет. HLS-прокси
  (`/api/proxy`: сессии, allowlist, DNS-хопы, HLS-rewrite, только NONE/AES-128, Range/206,
  потоковое тело, CORS для loopback) проверен на фикстуре Apple BipBop; `resolve` для HLS даёт
  `playUrl` = прокси-URL (`direct:false`), `proxyUrl`/`sid`, `candidates[].proxyUrl`. **Фикс
  `hls.rs` 19:33:22** (бэкенд 19:33:29): `URI="…"` переписывается только внутри кавычек,
  хвостовые атрибуты (`BYTERANGE="719@0"`, `IV=…`) не приклеиваются к URI прокси; регресс-тест
  `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`.
- **Календарь:** в финальном бандле 19:39:49 есть (`CalendarSection`, `CalendarToast`, `CalendarNote`
  с пропом `ru`, `calendar.css`); бэкенд отдаёт `total:0, upcoming_titles:18` (нет будущих эпизодов
  в кэше TMDB); `POST /api/calendar/refresh` на `:8788` не гонялся. **task-86 исправлен:** русский
  UI в бейдже «Новая серия» показывает русскую дату («22 декабря, вт · сегодня»/«… · завтра»),
  английский — «Tue, 22 Dec · today».
- **Плеер / task-87 (закрыт в бандле 19:39:49):** баннер «Следующая серия» `.kadr-next` позиционируется
  над треком перемотки по реальной геометрии (`--pe-next-bottom` = `player.bottom − track.top + 10px`,
  пересчёт `ResizeObserver`/`resize`/rAF); корень `pointer-events:none`, кликабельны только
  `.kadr-next-actions`/`.kadr-next-btn` (`pointer-events:auto`), таймер — `pointer-events:none`;
  фокус при показе — «Смотреть сейчас», после закрытия/отмены — обратно на Play/Pause; Space/Enter
  на кнопках — нативный клик; `motion.ts` — `shared:"back"`/`kadr-vt-share-back`. Проверка —
  `player-extras/t87.log` (артефакты QA, на боевом `:8788` заново не перепроверялась).
- **Timeline/trickplay:** нужен ffmpeg/ffprobe; без них — `unavailable`; `detected`-сегменты
  (звуковой детектор интро) — задел; спрайты кэшируются в `SC_TIMELINE_CACHE_DIR`/`<БД>/trickplay`;
  фикс отдачи спрайтов — в бэкенде 19:17:16 (`sc-services/src/timeline.rs`, `timeline_api.rs`), в
  19:33:29 сохранён.
- **Закладки и календарь не входят в `kadr.backup.v2`** — известное ограничение (экспорт на
  19:18–19:40: 12 ключей). В проде — только read-only GET (0 записей закладок); мутации — на
  QA/dev-копиях.
- Плагины: 4 в `/api/plugins`, все `valid:true`; включён только `org.kadr.archive-public-domain`
  (health ok); `org.kadr.iptv-public`, `org.kadr.watch-availability.tmdb`, `org.kadr.youtube.official`
  — `disabled`, `health:"unknown"`, рантайма нет (только декларативные манифесты v3).
- LAN-пульт на проде выключен (`enabled:false`); OpenSubtitles — только API; серверные фильтры
  `/api/catalog` UI не использует; `GET /api/search` отсутствует (поиск — `/api/catalog?q=`).
- **Тесты:** sc-cli 121, sc-source-engine 74, sc-store 19, sc-subtitles 37 — на сборке 18:59:48;
  после фиксов trickplay (19:14:50) и `hls.rs` (19:33:22) полного прогона в доках нет (в `hls.rs`
  регресс-тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`, итоговая цифра
  sc-source-engine с ним не переснималась); `clippy` не перепроверялся; smoke на волне —
  `smoke errors []`; QA task-87 (`t87.log`) — `errors []`; фронт 19:39:49 — `tsc` 0 по сводке лида.
