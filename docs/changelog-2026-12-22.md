# 22 декабря 2026 — changelog дня

Итог дня разработки KADR (Superpuper Cinema). Время, если указано, — локальное
(Europe/Berlin, UTC+1). Источники фактов: отчёты
`ui/showcase/design-review/{benchmark,motion,visual,ux,components,backend}/report.md`,
`ux/verify.md`, `ops/report.md`, живая сборка `:8788`, `cargo test --workspace` и smoke бэкенда.
Подробности и скриншоты — в самих отчётах; этот файл — сводка для команды и пользователя.

## Коротко

- **KADR переодет в «частную синематеку»**: новая Главная-афиша, деталка-досье, каталог с
  меню жанров и сортировкой, поиск-справочная, тихие настройки, плеер-OSD «стекло и титры»,
  hash-маршруты для каждого экрана и единый пространственный обход с клавиатуры/пульта.
- **«Дымка»** прошла путь от полупрозрачной стеклянной капсулы к **непрозрачной тихой
  типографской панели**: выезд 240 мс, уезд 180 мс, тонкая белая риска у активного пункта,
  без `opacity`-старта и без таймера закрытия по уходу мыши; hover-превью больше не крадёт фокус.
- **Бэкенд закрыл 6 дыр и 1 продуктовый тупик**: строгая валидация цели прогресса, защита
  `/api/library/scan` от системных/чужих каталогов, честные счётчики скана и чистка пропавших
  файлов, `reason:"not_matched"` + массовое обогащение `POST /api/library/metadata`,
  WebVTT-экранирование субтитров, машинные поля `code`/`total`/`playable_count` у `/sources`.
- **Сид легальной демо-библиотеки:** скрипт `seed_legal_library.py` (17 фильмов общественного
  достояния + 4 вымышленных KADR Originals + 37 синтетических роликов ffmpeg) готов и на
  тестовой копии доводил каталог до 75 тайтлов и 37 файлов. **В рабочую базу `:8788` сид не
  попал:** прогон был прерван и отменён решением пользователя, база откатана из бэкапа
  (`bak-20261222-145223` → 54 тайтла, 0 файлов), сгенерированные демо-ролики удалены. Для
  проверки плеера использованы два свободных CC-ролика (Big Buck Bunny, Sintel Trailer) на
  отдельном тестовом инстансе `qa-player :8794`.
- **Проверки:** этап 0 — `cargo test --workspace` **174 passed, 0 failed**, API smoke на копии
  БД **48/48 PASS**; этап 1 (с 15:14 в проде) — **190 passed**, smoke `smoke_p2.py` на копии БД
  (`:8793`) **65/65 PASS**, clippy 0; `tsc --noEmit` (0 ошибок) и `npm run build` — зелёные.
- **В проде с 15:14:** `target\debug\sc.exe` 18 103 296 Б собран в 15:14:13; прод-фронт
  пересобран в 15:16:21 (`ui/dist/index.html`, 712.37 kB, `tsc` 0); task-13/task-14 закрыты.
- **В проде с 15:27:18:** прод-фронт `ui/dist/index.html` 723.27 kB (723 272 Б), `tsc` 0 —
  правки benchmark (sticky-фиксы, skip-link, `↑` из сетки, OSD-растяжение, фильтр субтитров
  `ok !== false`) и Motion 2026 (см. §7).
- **В проде с 15:51:53:** бэкенд `target\debug\sc.exe` 18 976 256 Б — этап 2: ручное
  сопоставление `POST/PATCH /api/titles/{id}/match`, OpenSubtitles search/download за
  `SC_OPENSUBTITLES_KEY` (opt-in, по умолчанию выключено), `/api/export`, `/api/import`,
  `/api/progress` GET/PATCH/DELETE, `/api/data/reset`, `DELETE /api/history`, новые поля
  `/api/settings`, порог `watched ≥ 90 %` + ремонт legacy-флагов (task-31). Тесты этапа 2:
  **210 passed**, clippy 0, `smoke_p2b.py` **97/97**, `smoke_progress.py` 16/16 + legacy 2/2
  (см. §8).
- **В проде с 15:54:33:** прод-фронт dist **792.86 kB (792 855 Б)**, `tsc` 0 — плеерные фиксы
  `player-dev` (автопереход к следующей серии, сохранение прогресса при `Esc`/`beforeunload`/
  `pagehide`, `M`, интерактивная громкость), настройки/данные, поиск/«?»/история, онбординг,
  WatchProviders.
- **В проде с 16:40:46:** прод-фронт dist **828.93 kB (828 932 Б)**, `tsc` 0 — `MatchDialog`
  «Уточнить метаданные» (task-38, вкладки «По названию» → `/api/discover/search` и «По номеру
  TMDB» → `PATCH /match`), холодный deep-link для любого слоя (task-49), плеерные фиксы
  `player-dev`, фикс фокуса после VT (task-35) и под reduced-motion (task-40), P7-скелетоны
  через `useDelayedFlag(active, 150)`, фикс hero ≤ 980 px (task-41), 320 px overflow
  (task-42), онбординг при пустом каталоге (task-39), «?»/«/»/история/`aria-live`/причины
  подборок (task-17/19), настройки/данные (task-18/20). См. §9.
- **В проде с 16:52:28:** бэкенд `target\debug\sc.exe` 19 660 288 Б — `GET /api/discover/search`
  (кандидаты TMDB, со сборки 16:20:56), код LAN-пульта `remote.rs` (выключен по умолчанию,
  `SC_REMOTE_ENABLED=1`), этап 3: `added_at` в `/api/catalog` и `POST /api/progress/{item_id}`
  (алиас PUT/PATCH для `sendBeacon`). Тесты **236 passed**, clippy 0; `smoke_candidates.py`
  34/34 на реальном TMDB, `smoke_remote.py` 71/71, `smoke_p2b.py` 97/97. Боевая БД обогащена
  TMDB (54 matched, 666 эпизодов); бэкапы `…bak-20261222-1556-pre-enrich` и `…-1633-postcrash`.
  См. §9–§10.
- **Инцидент 16:08–16:17 (task-46):** после сборок с P7-скелетонами прод отдавал белый экран —
  React #310 (хук `useDelayedFlag` стоял после ранних `return` в `App.tsx`, число хуков между
  рендерами менялось). Исправлено переносом хуков в безусловную зону; урок — в §9.4.
- **Финальный деплой вечера: фронт 19:39:49 (dist 1 974 842 Б, gzip 660.07 kB, `tsc` 0), бэкенд
  19:33:29 (25 349 120 Б); `:8788`/`:8794` перезапущены в 19:39:52 (PID 48204/54464), smoke errors
  [].** В финальном бандле есть всё из волны 19:00, включая то, чего не было в промежуточной
  сборке 18:59:05 (1 324 830 Б, gzip 457.85 kB, 18:59:48): **календарь «Расписание»**
  (`CalendarSection`/`CalendarToast`/`CalendarNote`, `/api/calendar`, `/api/calendar/refresh`,
  `/api/titles/{id}/airing`, `has_new_episode`, `calendar_reminders`), **HLS-плеер на hls.js**
  (`OnlinePlayback.tsx`: `mountOnlinePlayback` — `import Hls from "hls.js"` 1.7.5, `attachMedia`,
  `loadSource` с прокси-URL, `enableWorker`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из
  `/api/sources/probe`, `autoLevelCapping`, `startLevel` по `MANIFEST_PARSED`, восстановление
  `NETWORK`/`MEDIA`, `swapAudioCodec`, failover по `candidates[].proxyUrl` с сохранением
  `currentTime`, `setManualLevel`/`manualLevel` (ручной уровень/авто), нативный HLS при
  `canPlayType("application/vnd.apple.mpegurl")` (`engine:"native"`), метрики → `/api/sources/metrics`,
  диагностика `useOnlineDiagnostics`; в отдаваемом файле 19 вхождений `hls.js` (в 19:27:54 было 22; код
  библиотеки на месте — строка «hls.js version 1.7.5», `attachMedia` 13, `loadSource` 13,
  `recoverMediaError` 6, `swapAudioCodec` 5); `SourcesPanel`
  для `hls` отдаёт поток в плеер, для
  `dash` — «DASH пока не поддерживается»), **фикс trickplay** (бэкенд 19:33:29:
  `crates/sc-services/src/timeline.rs` и `timeline_api.rs` 19:14:50; правки `bookmarks.rs` 19:10,
  `calendar_api.rs`/`server.rs` 19:07, `enrichment.rs` 19:02), **VT-shared** (task-75:
  `kadr-vt-share` в бандле), hero-мета, прогресс-бар карточек, «Для гиков» (`PlayerHooks`:
  статистика `Shift+I`, A–B, закладки), `PlayerTimeline`. Волна 19:00 целиком: **прокси/HLS/probe**
  (`proxy_api.rs`: `/api/proxy`, `POST /api/sources/probe`; `resolve` → `proxyUrl`/`sid`/`direct`;
  HLS-rewrite, AES-128 через прокси, DRM → 422), **`schema_version 3` плагинов**
  (`sc-plugin-host/src/manifest_v3/`: в `/api/plugins` все четверо `valid:true` —
  `archive-public-domain` enabled/ok, `iptv-public`, `watch-availability.tmdb`, `youtube.official`
  — schema 3, disabled/unknown), **календарь премьер** (`calendar_api.rs`, `airing_schedule` v5),
  **timeline/trickplay** (`timeline_api.rs`: `/api/play/{id}/timeline` + `trickplay.vtt`/спрайты),
  **закладки** (`bookmarks_api.rs`: `/api/titles/{id}/bookmarks`, `bookmarks` v4; **в
  `kadr.backup.v2` не входят** — известное ограничение), **визуальные правки** task-72/76,
  фиксы коллекций (P3: дубликаты имён, пустая мозаика, SPA-актуальность) и детского PIN-гейта
  (`KidsSettingsGate`). Тесты (на сборке 18:59:48; для 19:33:29 — тот же набор + фикс trickplay + фикс `hls.rs` с новым регресс-тестом, отдельной сводки прогона нет):
  **sc-cli 121 passed, 0 failed**, **sc-source-engine 74**, **sc-store 19**, **sc-subtitles 37**
  (+ sc-plugin-host/sc-plugins 22/8 по сводке лида до v3-тестов; в отчёте §6 — 28/8 с `tests/v3.rs`,
  36 вместе с doctest). В проде включён только Archive (MP4 — живой плеер 0 → 10.1 с, duration
  305 с); адаптивный HLS в браузере на `:8788` не проверялся (проверен на фикстурах авторов),
  DASH не поддерживается. **ФИНАЛЬНЫЙ деплой итерации: бэкенд 19:33:29 (25 349 120 Б, тот же
  размер; `+фикс hls.rs`), фронт 19:39:49 (dist 1 974 842 Б, gzip 660.07 kB, `tsc` 0); `:8788`/
  `:8794` перезапущены в 19:39:52 (PID 48204/54464), `/api/health` 19:40:38 → ok, 54/0, uptime 47 с,
  `:8788` отдаёт dist побайтно.** В бэкенде 19:33:29 — **фикс `hls.rs`** (19:33:22, 576 строк):
  при переписывании `EXT-X-MAP`/`EXT-X-KEY`/`EXT-X-MEDIA`/`EXT-X-I-FRAME-STREAM-INF` с `URI="…"`
  заменяется только содержимое кавычек, хвостовые атрибуты (например `,BYTERANGE="719@0"` в
  `#EXT-X-MAP:URI="main.mp4",BYTERANGE="719@0"` у Apple BipBop) остаются отдельными кавычковыми
  атрибутами и не приклеиваются к прокси-URL (раньше в `p=pluginId,BYTERANGE="…"` → 403
  `host_not_allowed`/`fragLoadError`); добавлен регресс-тест
  `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`. Отдельной сводки тестов на
  19:33:29 нет. Во фронте 19:39:49 — **фикс task-87 (закрыт):** баннер «Следующая серия»
  `.kadr-next` теперь над треком перемотки (`--pe-next-bottom` = `player.bottom − seekTrack.top
  + 10px`, пересчёт по `ResizeObserver`/`resize`), корень `pointer-events:none`, кликабельны
  только `.kadr-next-actions`/`.kadr-next-btn` (`pointer-events:auto`), фокус при показе — на
  «Смотреть сейчас», после отмены/закрытия — обратно на Play/Pause, Space/Enter на кнопках
  баннера — нативный клик; `motion.ts` (117 строк, 19:32:32) — `shared:"back"` с классом
  `kadr-vt-share-back`. Также в финальном бандле 19:39:49: **обновлённый 20-й слой `visual.css`** (14 771 Б, 216 строк,
  19:37:26, task-76: `prefers-reduced-transparency` 3, `prefers-contrast` 3, `backdrop-filter:none` 12;
  помимо OSD/«Программы вечера»/hero — непрозрачные поповеры/модалки (`.tr-backdrop`, `.ps-backdrop`,
  `.kids-pin-layer`, `.mood-layer`, `.sheet-layer`, `.menu-select-list`, `.cal-note-detail` и др.),
  плотные чипы-бейджи (`.pcard-tag`, `.srail-badge`, `.kadr-hooks`, `.kadr-stats` и др.),
  **статичные скелетоны** `.ep-skeleton`/`.cal-skel span` (`background:#131316; animation:none!important`
  вместо бесконечного shimmer), **boot/recovery-экраны** в языке `.empty-panel` — `.boot-screen`
  padding 20px, `.boot-card` width 100%, заголовок Prata `var(--display-3)`, нейтральный графит без
  янтарной ауры, кнопки 46px/r8/13px, `.boot-scan`/`.boot-refresh`/`.scan-error`/`.scan-ok`);
  **шкала заголовков `--display-1..4`** (task-72, токены в `index.css` 19:21:20: `clamp(40px,3.9vw,60px)`
  / `clamp(34px,3.3vw,46px)` / `clamp(23px,1.95vw,30px)` / `clamp(18px,1.05vw,19px)`, mobile-ступени
  на ≤980/≤640/≤380; в бандле `--display-1` 14, `--display-2` 15, `--display-3` 12, `--display-4` 7);
  **фикс task-86** (русская дата в `CalendarNote`: «22 декабря, вт · сегодня»/«… · завтра»);
  `OnlinePlayback.tsx`/`plugins-api.ts` от 19:20:48 (`setManualLevel`, `manualLevel`, `canPlayType`,
  `getSnapshot`). В бандле 19:39:49: `boot-screen` 5, `boot-card` 39, `boot-mark` 4, `boot-scan` 12,
  `background:#131316` 5, `animation:none!important` 14, `.ep-skeleton` 11, `kadr-hooks` 91,
  `kadr-next-btn` 16. Предыдущие сборки волны: 19:33:49 (1 970 887 Б), 19:27:54 (1 968 410 Б),
  19:23:12 (1 963 727 Б), 19:16:58 (1 963 345 Б), 18:59:05 (1 324 830 Б) — заменены; бэкенд
  19:17:16 заменён на 19:33:29 (в финале не менялся). Подробно — §11.
- **Сборки 18:17:09 (бэкенд, 23 339 520 Б) и 17:59:22 (фронт, dist 1 248 208 Б, gzip 436.66 kB);
  `:8788`/`:8794` перезапущены ~18:17:11.** Пересборка 18:17:09 (фронт не менялся) —
  **фикс «новый тайтл после `/api/library/scan` виден сразу»**: `library_scan` инвалидирует кэш
  каталога сразу после скана (раньше `titles_changed` вызывался только при мутации метаданных, и
  новый тайтл не появлялся в `/api/catalog`/`bootstrap` до ~60 с или перезапуска). Предыдущая
  вечерняя сборка — бэкенд 17:55:58 (23 339 520 Б, allowlist Archive), фронт 17:59:22. Промежуточные: бэкенд 17:23:32 /
  17:31:48 (23 320 064 Б), 17:44:10 (23 324 160 Б) и 17:55:27; фронт 17:39:48 (1 244 747 Б,
  gzip 435.89 kB), 17:51:00 (1 247 193 Б) и 17:55:27. В финале: **фикс фокуса клавиатуры звёзд
  оценки** (`WatchlistUi`), **фикс свежести коллекций** (`kadr:collections-changed` + refetch
  `GET /api/collections` по focus), **backend-allowlist Archive** в `sc-source-engine` (`resolve`
  только для item из выдачи провайдера — 22 разрешённых пункта; вне списка → 404 `no_candidate`).
  Тесты после allowlist: **sc-cli 106 passed, 0 failed**, **sc-plugin-host 22**, **sc-plugins 8**,
  **sc-source-engine 54** (ранее 53 + 1), **sc-store 14**, **sc-metadata 23**, **sc-subtitles 37**.
  Прод-состояние (read-only 18:01): 54 тайтла / 0 файлов, 666 эпизодов; **watchlist 0, ratings 0,
  collections 0, tags 0** (тестовые записи удалены), favorites 3; `/api/plugins` → 4
  (`org.kadr.archive-public-domain` enabled/valid, 3 invalid), `/api/sources/providers` →
  `available:true`, 1 провайдер; `/api/home/rails` → `next_up(3)`; `remote.enabled:false`.
  **Проверено live на финале:** онлайн-плеер Archive играет — `currentTime` 0 → **10.1 с**,
  `duration` **305 с**. Подробно — §10.
- **Волна 17:05–17:45 (промежуточные сборки 17:23:32 / 17:31:48 / 17:39:48 / 17:44:10):** большая волна «умного каталога и плеера» — **watchlist и личные оценки 1–10**
  (`/api/watchlist*`, `/api/ratings*`, «Смотреть позже» и «Ваша оценка» в UI), **умные полки**
  `/api/home/rails`, **mood-подбор и «Случайный фильм»** (`/api/mood/pick|random`, `MoodDialog`),
  **коллекции и теги** (`/api/collections*`, `/api/tags`, `/api/titles/{id}/tags`,
  `CollectionsPanel`/`AddToCollectionButton`/`TitleTagsBlock`), **трейлеры, кадры и актёры**
  (`/api/titles/{id}/media`, `/api/people/{id}`, `TrailerModal`/`TrailerGallery`/`PeopleSheet`),
  **типы субтитров** (`subtitles`/`captions` SDH-CC/`descriptions` AD) и поиск по дорожке,
  **плагины и онлайн-источники** (`/api/plugins*`, `/api/sources/*`; новые крейты
  `sc-plugin-host`, `sc-source-engine`; 6-й пункт nav «Плагины» `#/plugins`, вкладка
  «Онлайн-источники» в деталке), **детский режим** (PIN), **LAN-пульт** (фронт хоста
  `RemotePairing` + `remote.ts`, страница телефона `/remote`), **пропуск интро** (`#skipIntro`),
  **меню плеера** (`PlayerParams`), «Убрать из Продолжить», бэкап `kadr.backup.v2`. QA части V
  подтвердил исправления task-33(b) (25/25) и task-59; `skip_intro` работает (4.16 → 90.15 с).
  Бэкенд **17:44:10** (23 324 160 Б, после починки mojibake): на `:8788` вручную включён
  `org.kadr.archive-public-domain`, `/api/sources/providers` → `available:true`, 1 провайдер;
  `POST /api/sources/search {"q":"cuckoo"}` → `The Cuckoo Bird (1939)`, mp4 640×480, `took_ms`
  ≈ 958; `resolve` → `archive.org/download/.../The Cuckoo Bird (1939).mp4`, CDN 206 `video/mp4`.
  Плагины по умолчанию выключены; `/api/plugins` → 4 (`archive-public-domain` enabled/valid/health
  ok; `iptv-public` — нет манифеста; `youtube-official`, `watch-availability` — `schema_version 3`
  не поддерживается). Это состояние волны на 17:44–17:51; финальные цифры и фиксы — в верхнем
  буллете и §10.7.

## 1. Редизайн интерфейса

Отправная точка — бенчмарк премиальных кино-/стриминговых интерфейсов
([benchmark/report.md](../ui/showcase/design-review/benchmark/report.md)): не догонять Netflix по
фичам, а стать «частной синематекой» — меньше служебного текста, крупнее типографика (Prata для
заголовков, Manrope для данных), цвет только в кадре, один сильный жест на экран. Внедрён новый
слой `ui/src/redesign.css` («Тихий зал») плюс правки `HomeView`, `BrowseView`, `DetailView`,
`App.tsx`, `index.css`, `gallery.css`, `responsive.css`, `Cards`, `Rail`, `QuickLook`.

### Главная-афиша (`HomeView.tsx`)

- Один крупный hero «Выбор редакции»: кадр-фон, название Prata, оригинальное название, мета,
  синопсис, действия «Смотреть/Продолжить», «В мой список» (ghost-кнопка с состоянием
  «В моём списке»), «Подробнее» (текстовая), полоса прогресса, если тайтл смотрят.
- Пикер афиши переосмыслен как «программа»: вместо мелких капсул — вертикальный список тайтлов
  с номером `01/02/03`, названием и подписью `год · тип · хронометраж`; активный пункт — белый
  текст с тонкой риской слева.
- Ниже: «Продолжить просмотр», «Рекомендации» (из TMDB, показываются только когда есть),
  «Коллекция» — полки «Фильмы» и «Сериалы» со счётчиками и веером постеров, «Сейчас обсуждают»
  (тренды TMDB), футер с атрибуцией. Для пустой библиотеки — hero «Ваш кинотеатр начинается
  здесь» с кнопкой «Добавить папку».

### Деталка-досье (`DetailView.tsx`)

- В hero осталась одна главная кнопка (динамическая: «Смотреть» или «Продолжить · N мин»),
  иконочная кнопка выбора источника, «В мой список» и полоса прогресса; убраны дубли
  («Сериал» трижды, лишний логотип, дублирующий процент).
- Вкладки «О фильме/О сериале», «Актёры и команда», «Серии», «Похожие»: активная — белый текст
  с тонкой риской, видимый фокус. Синопсис и факты (режиссёры, в ролях, год, рейтинг, жанры,
  длительность и т. п.) оформлены как титры/досье — `<dl>` с колонками. Для сериала деталка
  открывается сразу на «Серии».
- Строка эпизода стала трёхколоночной сеткой (кадр · текст · круглая кнопка) вместо переноса
  кнопки на третью строку; заглушка кадра — тёплая, с хайрлайном и иконкой вместо холодного
  синего градиента. Актёры выводятся маркированным списком по одному имени (без склейки
  «01Тим Роббинс»), режиссёры — отдельной строкой через «·».

### Каталог: меню жанров и сортировка (`BrowseView.tsx`)

- «Фильмы» и «Сериалы»: компактная шапка, сетка карточек, счётчик «Найдено: N».
- Жанры и сортировка — не стена пилюль и не `<select>`, а один типографический контрол
  `MenuSelect` с `[role=listbox]`: «Жанр: Все N / перечень с количествами», «Сортировка: По
  оценке / По году / По названию / Недавно добавленные». Управление с клавиатуры: `Enter`/
  `Space`/`↓`/`↑` открывают список с фокусом на активном или соседнем пункте, `↑`/`↓`/`Home`/
  `End`/`PageUp`/`PageDown` перемещают фокус, `Enter`/`Space` применяют выбор и возвращают фокус
  на кнопку, `Esc`/`Tab` закрывают без изменения. Выбор жанра и сортировки хранится в hash
  (`#/films?genre=…&sort=…`).
- Блок «Ещё в каталоге TMDB» — то, чего нет в вашей библиотеке, но есть в каталоге TMDB.

### Поиск-справочная (`BrowseView.tsx` + `App.tsx`)

- Вместо отдельной editorial-шапки — крупное поле в одну линию с лупой. Ввод идёт в локальный
  каталог (`/api/catalog?q=…&limit=500`) с задержкой 250 мс; скелетон появляется только если
  ожидание реально (250+ мс).
- Под полем — до 5 мгновенных подсказок по названию и оригинальному названию (`role=listbox`,
  `aria-activedescendant`; `↓`/`↑` по подсказкам, `Enter` открывает выбранную, `Esc` возвращает
  фокус в поле).
- Пустой запрос — не 54 карточки вразнобой, а подсказка «Начните вводить…» и ряд «Лучшее на
  ваших полках» (7 лучших по оценке). Нет совпадений — эхо запроса и кнопка «Очистить». Сетевая
  ошибка — одно сообщение с `role="alert"` и кнопкой «Повторить» (раньше было два дубля без
  выхода).

### Настройки и шиты

- `source` и `settings` — настоящие модальные диалоги: `role="dialog"`, `aria-modal="true"`,
  `aria-labelledby`, фокус при открытии переходит внутрь (`#sourceclose` / `#setting0`), `Tab`/
  `Shift+Tab` циклично ходят внутри шита, `↑`/`↓` проходят по всем строкам включая поле пути и
  «Сканировать», `Esc` закрывает и возвращает фокус на видимый элемент-источник (`primary` /
  `homePrimary`). `Backspace` в поле ввода больше не закрывает шит.
- Настройки приведены к «тихому» виду: строки-действия без иконок-плашек и без Prata в
  значениях, нет отладочной строки «Локальный API: N мс»; язык RU/EN, «Субтитры вкл/выкл»,
  «Продолжать с места остановки», «Добавить папку» с предупреждением о недоступном TMDB и
  кредитом TMDB.
- «Выбор источника»: при пустом списке — кнопка «Добавить папку»; тексты подсказок различают
  «библиотека пуста» и «файлы не найдены».

### Плеер-OSD «стекло и титры» (`my-osd-*`)

- Верх — градиентная шапка с «Назад», названием и подписью серии, бейджем «Локальный файл»/
  качество, без рамок-коробок. Центр — «−10 с», круглая стеклянная кнопка пуск/пауза, «+10 с».
  Низ — тонкий таймлайн (по фокусу толще), время табличными цифрами, mute/громкость,
  «Субтитры» (цикл дорожек), «Источники», «Во весь экран».
- Автоскрытие через 3,5 с во время воспроизведения; на паузе OSD не исчезает. Показ
  `opacity 180ms`, скрытие `opacity 240ms var(--k-ease-exit)`. Ошибки воспроизведения и состояние
  «Открываем видео…» оформлены текстом поверх кадра. OSD разобран по коду и стилям; живой
  прогон с реальным видео — зона QA-плеера (`qa-player/`).

### Hash-маршруты

- Адрес экрана синхронизируется с состоянием через `history.pushState` и восстанавливается из
  `location.hash` на старте и по `popstate` (`App.tsx`, блок «hash routes»):
  `#/`, `#/films`, `#/series`, `#/mine/continue` (а также `/favorites`, `/history`),
  `#/search`, `#/settings`, `#/t/<titleId>/<about|episodes|cast|similar|source|play>`,
  `#/films?genre=…&sort=rating|year|title|fresh`. `?from=films|series|mine|search` и `&tab=…`
  возвращают на исходную полку; `#/my` нормализуется в `#/mine/continue`.
- F5 посреди деталки/вкладки/настроек больше не выбрасывает на Главную; кнопка «Назад» браузера
  работает как «Назад» приложения и возвращает фокус на исходную карточку/контрол (а не на
  `BODY`).

### Клавиатура и spatial-навигация

- Отказ от жёстких `data-row`-групп для сеток: `applyContentArrow` в `App.tsx` обходит
  видимые управляемые элементы по геометрии (`getBoundingClientRect`), поэтому `↓`/`↑`/`←`/`→`
  ведут по ближайшей карточке на любом числе колонок (2/4/5/6/7), а на краю списка плавно
  прокручивают панель, а не застревают.
- Вкладки (`tablist`) — `←`/`→` переключают, `↓` уходит к контенту; сетки каталога и «Моё» —
  визуальный обход; ряд кнопок/чипов/пунктов меню — по `data-row`; прокрутка `PageDown`/
  `PageUp`/`Home`/`End` — для деталки, шитов и основной области; поля ввода, `MenuSelect` и
  подсказки поиска обрабатывают свои клавиши сами.
- Видимый фокус: кольца/подчёркивания для кнопок, карточек, табов, пунктов «Дымки»; активные
  состояния отличаются от фокуса. `prefers-reduced-motion` в глобальном блоке обнуляет
  анимации/переходы и прокрутку.

## 2. «Дымка»: от стеклянной капсулы к тихой типографской панели

Эволюция за день (отчёты `motion`, `visual`, `ux`, `benchmark`, `components`, `verify.md`):

1. **Было (утро):** полупрозрачная «капсула на стекле» шириной 236 px с градиентной активной
   строкой, blur(30px) saturate(160%), `opacity`-стартом 260 мс и выездом 380 мс по кривой с
   длинным хвостом; кнопка `≡ МЕНЮ` гасла 220 мс и просвечивала сквозь панель; при уходе мыши
   закрытие ждало 180 мс таймера, `visibility` гасла на 260 мс — суммарно до ~560 мс. Меню
   открывалось наведением с `inert` на контенте, фокус молча падал на `BODY`, `Tab` уходил на
   невидимую кнопку, в открытом меню не было фокус-ловушки.
2. **Спецификация motion-аудита:** выезд `transform: translate3d` **240 мс**
   `cubic-bezier(0.2, 0, 0, 1)`, уезд **180 мс** (`--k-dur-2`) той же кривой; `opacity` панели и
   слоя убран совсем — панель по пикселям непрозрачна с первого кадра, «проявление» делают
   градиент стекла и `backdrop-filter`; кнопка `≡ МЕНЮ` скрывается мгновенно; `visibility`
   принадлежит только слою `.kadr-drawer-layer` (появление 0s, исчезновение
   `0s linear 240ms`); hover-закрытие — без таймера, в том же тике, что уход указателя.
   Введены локальные токены `--k-dur-1…3` / `--k-ease` и глобальные `--k-dur-1…4`, `--k-ease`,
   `--k-ease-exit`, `--k-ease-frame`; база `button` и карточки переведены на 120/180/240 мс
   вместо 300–420 мс.
3. **Новый характер (benchmark + visual):** «Дымка» стала **тихой типографской панелью** вплотную
   к левому краю, без затемнения в превью (затемнение только у закреплённого меню), без иконок
   и «капсул»: нумерация `01…05`, названия разделов шрифтом Prata, активный пункт — белый текст
   и **тонкая белая риска** слева (`.kadr-drawer-link.is-active::before`, 2 px, 120 мс), строка
   «Настройки» внизу и тихий статус «N тайтлов · на этом компьютере». В `gallery.css` остались
   перекрытия `!important` старых слоёв, поэтому внешний вид задаёт сочетание нового блока
   «Дымки» и правок `index.css`/`redesign.css`.
4. **Поведение (UX + benchmark):**
   - Наведение на зону 12 px у левого края открывает **превью**: контент не становится `inert`,
     фокус остаётся на месте, `aria-modal` не выставляется; уход курсора из панели закрывает
     превью сразу. Случайный `pointerdown` по пустому месту панели больше не закрепляет её.
   - Любой осознанный ввод при превью (`Tab`, `Shift+Tab`, `Enter`, `Space`, `↑`, `↓`) закрепляет
     меню и переносит фокус на текущий раздел; `aria-modal="true"` появляется только у
     закреплённого меню; фон (`main-pane`) уходит в `inert`.
   - В закреплённом меню `Tab`/`Shift+Tab` циклично ходят по пунктам (включая «Настройки»,
     логотип и крестик) и не выходят в фон; скрытая кнопка `menuToggle` имеет `tabIndex=-1`.
     `↑`/`↓` — по пунктам, `Enter` — переход, `→` или `Esc`/`Backspace` — закрыть и вернуть
     фокус на исходный элемент. После `Esc`/`→` превью больше не «висит» до таймера, даже если
     курсор остался в зоне.
   - Закрепление мышью — по клику на кнопку `≡ МЕНЮ` или по нажатию на интерактивный элемент
     панели; клик по фону закрывает и возвращает фокус на видимую кнопку.
   - Ширина панели выросла до `clamp(272px, 24vw, 336px)` (на узких экранах — до 320 px), чтобы
     вмещать крупную типографику; статус и подписи стали читаемыми (контраст проверен
     visual-аудитом).
5. **Проверка:** замеры в `motion/report.md` §9 (240 мс последний кадр вместо 387; `op/lop=1.00`
   всё время; `visibility hidden` на 253 мс; `prefers-reduced-motion` — появление на следующем
   кадре); `ux/verify.md` — прод 14:26: `verify4` 11/11 PASS (`←` → `nav0`, `Tab×11` полный цикл,
   `Shift+Tab×9` обратный, `Esc` → `homePrimary`, hover-превью сохраняет фокус), `verify6` —
   `MenuSelect` и hash-маршруты, `verify7` — «Серии» с `PageDown`/`End`/`Home`. Более поздние
   прогоны (`ux/verify9`–`verify12`) нашли остаточные P2-дефекты — они перечислены ниже.

## 3. Фиксы бэкенда

Подробно — в [backend/report.md](../ui/showcase/design-review/backend/report.md) (§4–§5).

### 3.1 Валидация прогресса (`PUT /api/progress/{item_id}`)

- Прогресс фильма принимается только с `item_id == title.id`. Сериал не принимает
  «фильмовый» прогресс: 400 `series progress requires an episode…`. Для серии нужен
  существующий эпизод этого тайтла с совпадающими `episode_id`, `season`, `episode`; иначе 400
  `episode does not belong to this title`. Неизвестный `title_id` → 404, неполный набор полей
  эпизода → 400.
- Дополнительно (обратно совместимо) принимаются `audio_track`, `subtitle_track` (≤ 120
  символов, без управляющих) и `subtitle_offset_ms` (± 3 600 000). Старые «осиротевшие» записи в
  БД не переписывались.
- Тесты: `progress_put_accepts_only_existing_catalog_targets`; в smoke — 6 проверок (мусорные id,
  фильм-стайл на сериале, выдуманный эпизод → 400; валидная серия → 200 с дорожками).

### 3.2 Безопасность скана (`POST /api/library/scan`)

- Раньше `{"path":"C:\\Windows"}` индексировал системную папку и раскрывал имена файлов.
- Теперь: «голые» корни дисков (`D:`, `D:\`, `c:/`) отклоняются до канонизации (важно на
  Windows: `D:` — drive-relative путь); после канонизации и снятия `\\?\` отклоняются пути с
  сегментами `windows`, `program files`, `program files (x86)`, `programdata`, `perflogs`,
  `recovery`, `system volume information`, `$recycle.bin`, `boot`, `config.msi`, `msocache`,
  `$windows.~bt`, `$windows.~ws`, `windows.old`, `appdata`, `application data`, `node_modules`,
  сам профиль `C:\Users\<имя>` и сетевые UNC-пути. Ответ — 400 с JSON
  `{"error":"this folder is protected and cannot be scanned through the API (…)"}`.
- Ограничение действует на HTTP-эндпоинт; CLI `sc scan` не затрагивается. Запрет
  `AppData` вскрыл нюанс: тесты с временными папками в `%LOCALAPPDATA%\Temp` пришлось перенести
  в `target/backend-test-tmp`.
- Smoke: 8 запрещённых корней → 400, каталог не изменился.

### 3.3 Честные счётчики скана и уборка пропавших файлов

- `imported_titles` / `imported_episodes` теперь считают только реально созданные за проход
  (повторный скан → 0, а не «2 тайтла» каждый раз). Добавлены `existing_episodes`, `added_files`,
  `removed_files`; `linked_files` и `catalog_total` сохранены. `upsert_library_file` возвращает
  `Result<bool>` («новая ли строка»).
- `prune_missing_files`: после скана из `library_files` удаляются строки, чей файл исчез с диска
  **внутри просканированного корня** (сравнение по канонизированному родителю,
  регистронезависимо); другие библиотеки не затрагиваются, тайтлы/эпизоды/прогресс не удаляются.
- `/api/health` и `/api/bootstrap` используют `COUNT(*)` вместо загрузки всех строк ради счётчика.
- Тест `scan_reports_only_real_imports_and_prunes_vanished_files`.

### 3.4 Рекомендации: `not_matched` и массовое обогащение `POST /api/library/metadata`

- `GET /api/titles/{id}/recommendations`: если у тайтла нет `external_ids.tmdb`, ответ теперь
  `{"available":true,"provider":"tmdb","reason":"not_matched","items":[]}` — видно, что провайдер
  работает, а тайтл просто не привязан (раньше `reason:null` было неотличимо от «нет
  рекомендаций»). Проверено на живой сборке: «Во все тяжкие» до обогащения —
  `not_matched`; после обогащения — 12 рекомендаций.
- Новый `POST /api/library/metadata`: прогоняет все тайтлы через строгое обогащение
  `CatalogService::enrich_scanned_titles` (совпадение по нормализованному названию/оригиналу,
  тип, год ±1; локальные непустые поля и постеры сохраняются; id `local-title:*` и id эпизодов
  `…:s01e01` не меняются — прогресс не ломается). Уже привязанные пропускаются (`skipped`),
  повторный вызов не ходит в сеть. Без ключа — 200 `available:false,
  reason:"missing_credential"`, в demo — 400; частичные ошибки провайдера дают
  `metadata.status:"partial"`, а не 5xx. Поля ответа: `metadata.status` (`ok|partial|
  unavailable`), `matched`, `unmatched`, `skipped`, `failed`, `episodes_imported`, `titles[]`.
- Живой прогон на копии БД: ~8 с → `matched=53, unmatched=0, skipped=2, failed=0,
  episodes_imported=666`; повторный вызов ~0 с → `matched=0, skipped=55`. Breaking Bad получил
  `external_ids {tmdb:1396, imdb:tt0903747, tvdb:81189}` и русские названия серий («Пилот» и
  др.). Тесты `bulk_metadata_refresh_enriches_unmatched_titles_and_skips_the_rest`,
  `bulk_metadata_refresh_without_provider_touches_nothing`.

### 3.5 WebVTT-экранирование субтитров

- `to_vtt` (`crates/sc-subtitles/src/parser.rs`) теперь экранирует `&`, `<`, `>` в
  `&amp;`, `&lt;`, `&gt;`, отбрасывает пустые строки внутри текста cue (раньше они рвали
  реплику) и нумерует cue последовательно. `parse_srt`/`parse_ass` по-прежнему снимают простые
  `<i>`-теги на входе, а вывод защищает остальные случаи (включая `-->` в тексте).
- Проверено на живом `/api/play/{id}/subtitles/{track}`: RU SRT (UTF-8 BOM, CRLF) →
  `Fish &amp; Chips today --&gt; next`, «Привет, мир»; EN SRT в CP1251 декодируется и
  экранируется; ASS (override-теги, `\N`) и VTT работают.
- Тесты `vtt_output_escapes_markup_and_round_trips`,
  `vtt_output_survives_cp1251_and_ass_inputs`, API-тест
  `subtitle_track_endpoint_emits_escaped_webvtt`.

### 3.6 Машинно-читаемые состояния источников (`GET /api/titles/{id}/sources`)

- Новые поля (старые `items`/`hint` сохранены): `code: ok | library_empty |
  no_matching_files | files_missing | demo`, `total` (сколько кандидатов привязано) и
  `playable_count` (сколько реально читаемых видео: файл существует + поддерживаемое
  расширение). `hint` различает «файлы есть, но к тайтлу не подходят» и «привязанные файлы
  пропали с диска».
- Проверено на живой сборке: `local-title:6733d5f6c52cf890` → `code:"library_empty"`,
  `total:0`, `playable_count:0`, `items:[]`. В smoke — переход `library_empty → ok (total 1,
  playable 1) → files_missing (total 1, playable 0)` после удаления файла. Веб-интерфейс
  по-прежнему читает только `items`/`hint`; `code`/`total`/`playable_count` — контракт для
  клиентов. Тест `sources_payload_explains_empty_and_missing_states`.

### 3.7 Тесты и проверки бэкенда (этап 0, отчёт `report.md`)

- `cargo test --workspace` — **174 passed** по пакетам: sc-cli 28, sc-core 50, sc-metadata 17,
  sc-plugins 5, sc-services 31, sc-sources 12, sc-store 3, sc-subtitles 28. Добавлено 9 новых
  тестов (7 в `server.rs`, 2 в `parser.rs`), обновлены 3 под новую семантику.
- `cargo clippy --workspace --all-targets` — 0 предупреждений/ошибок.
- API smoke на копии БД (`tmp/dev.db`): **48/48 PASS** — см.
  `ui/showcase/design-review/backend/smoke-results.txt`; включает Range 206/416, sidecar RU/EN/
  CP1251 → VTT, идемпотентность bulk-обогащения, forged Origin/Host → 403, неизвестное поле
  настроек → 422.
- Этап 0 проверялся в отдельном `CARGO_TARGET_DIR=target\backend-dev` и на копии БД, чтобы не
  затронуть боевые `:8788` и `target\debug\sc.exe`; затем этап 0 вошёл в сборку 14:52:37
  (живой `:8788` на 15:16 её и отдавал).
- Прежние 174 passed / 48/48 — это этап 0; числа выше обновлены в разделе 5 с учётом этапа 1.

### 3.8 Этап 1 (task-5, `report-p2.md`): в проде с 15:14

После отчёта backend-dev (этап 0) продолжилась задача task-5; её этап 1 вошёл в боевой
`sc.exe` — сборка **15:14:13** (`target\debug\sc.exe`, 18 103 296 Б, `cargo build -p sc-cli`
exit 0), живой `:8788` перезапущен на ней. По `backend/report-p2.md` и проверке лида на `:8788`
в 15:16:

- **`/api/catalog` — фильтры, сортировки, поиск, кэш.** Новые query-параметры: `genre` (точное
  совпадение целого жанра без учёта регистра по ru/en-названию; `драма` не цепляет
  `мелодраму`/`драмеди`), `year_from`/`year_to` (включительно; обратный порядок меняется
  местами; тайтлы без года не проходят), `min_rating` (включительно, 0..10),
  `sort=rating_desc|year_desc|year_asc|title_asc|added_desc` (+ алиасы `rating`, `newest`,
  `oldest`, `name`, `added`, `recent`; неизвестный → **400 JSON**). Дефолт HTTP — `title_asc`,
  теперь это полноценная Unicode-сортировка кириллицы в Rust (`ё` сразу после `е`, а не после
  `я`); `added_desc` сортирует по реальному `added_at`. `total` — число после фильтров, до
  лимита; в ответе есть эхо `sort`. Семантика `q` изменилась осознанно: запрос режется по
  пробелам, каждый токен ищется без учёта регистра (кириллица включена) в названиях
  (ru/en/original), жанрах (ru/en), актёрах и режиссёрах; `%` — обычный символ. Кэш заголовков
  и поисковых «стогов» в памяти (60 с) сбрасывается после скана/обогащения.
  Живая проверка: `GET /api/catalog?genre=драма&sort=title_asc` → `total: 37`, порядок
  сортируется; `sort=bogus` → 400.
- **`GET /api/favorites`** → `{items, ids, total}` (полные тайтлы; на `:8788` — `total: 3`).
- **История поиска:** `GET /api/search/history?limit=` (1..50, по умолчанию 8) → нормализованные
  запросы, свежие сверху; `DELETE` очищает (`{ok:true}`); каждый `GET /api/catalog?q=<непустой>`
  пишет запрос (UPSERT, до 50 последних, пишутся и нулевые результаты); `/api/bootstrap`
  дополнен полем `recent_searches` (до 8). На `:8788` — `items: 2`.
- **Субтитры (замена прежнего поведения «500 на весь трек»):**
  `GET /api/play/{id}/subtitles` возвращает `{items, playable_count, skipped, source_id}`; каждая
  дорожка проверяется (размер ≤ 4 МиБ, чтение, парсинг, конвертация) и получает `ok: true|false`,
  `cues`, `format`, `cached`; битые/слишком большие лежат в `items` с `ok:false`, `error` и
  дублируются в `skipped`; заголовок запроса `X-Kadr-Skip-Broken-Subtitles: 1` убирает их из
  `items` (остаются в `skipped`). **Фронт обязан фильтровать `ok !== false`** (сейчас это делает:
  `App.tsx`, фильтр `track.ok !== false`). `GET …/subtitles/{track}`: валидная → 200
  `text/vtt; charset=utf-8` + `X-Kadr-Subtitle-Cache: hit|miss`; битая/гигантская → **422** JSON
  `subtitle track is broken: …` (было 500); неизвестный id → 404. Кэш разбора — в памяти по
  `(mtime, len)`: повторное чтение `hit`, правка sidecar → `miss` и новый разбор. WebVTT-
  экранирование сохранено.
- **`GET /api/titles/{id}/watch-providers?region=RU`** — легальные площадки (данные JustWatch
  через TMDB): `region` — две латинские буквы (по умолчанию RU), ответ `available`, `provider`,
  `reason`, `region`, `link`, `groups {flatrate, free, ads, rent, buy}`, `total`,
  `attribution: "JustWatch"`, `attribution_text`, `terms`; кэш 24 ч, ошибки не кэшируются;
  200 всегда, кроме 404 (нет тайтла) и 400 (кривой регион); без привязки к TMDB —
  `available:false, reason:"not_matched"`. Для RU у «Во все тяжкие» TMDB отдаёт только `ads`.
  Это API; кнопка «Где смотреть» в UI ещё не отрисована.
- **SQL-выборка файлов:** `path_hash(path)` (скалярная SQL-функция через `rusqlite/functions`,
  без миграции схемы), `find_library_file_by_source_id` для `/api/play` и субтитров,
  `library_files_for_title` для `/sources` — вместо загрузки всего `library_files` на каждый
  запрос; единый `sc_core::stable_hash`.
- **Тесты этапа 1:** `cargo test --workspace` → **190 passed, 0 failed** (sc-cli 34, sc-core 54,
  sc-metadata 19, sc-subtitles 29, sc-store 6, sc-services 31, sc-plugins 5, sc-sources 12;
  +16 к этапу 0); `cargo clippy --workspace --all-targets` — 0 предупреждений; smoke
  `python ui/showcase/design-review/backend/smoke_p2.py --port 8793` на копии БД →
  **65/65 PASS** (`backend/smoke_p2-results.txt`).
- **Ещё не в проде (этап 2, в работе по `report-p2.md`):** ручное сопоставление
  (`POST /api/titles/{id}/match` или `PATCH /api/titles/{id}` с `tmdb_id`), подключение
  OpenSubtitles/кэша к HTTP за фича-флагом, LAN-пульт/WebSocket.
- **Чего пока нет в веб-интерфейсе:** `recent_searches`/история поиска, `watch-providers` и
  серверные фильтры `/api/catalog` фронт ещё не использует (каталог фильтруется и сортируется на
  клиенте); из этапа 1 фронт использует только фильтр `ok !== false` для дорожек субтитров.

### 3.9 Этап 2 (task-5, `report-p2.md` §2): в проде с 15:51:53

Боевой `target\debug\sc.exe` — сборка **15:51:53** (18 976 256 Б; `cargo build -p sc-cli`),
процессы `:8788` перезапущены в 15:51:54. `/api/health` → `ok:true`, 54 тайтла, 0 файлов,
`metadata.available:true (tmdb)`. Вошло:

- **Ручное сопоставление `POST /api/titles/{id}/match`** (и `PATCH` — тот же обработчик). Тело:
  `tmdb_id` (число или строка `"238"`, `"movie:603"`, `"tv:1396"`; альтернатива
  `provider_item_id`), `kind: "movie"|"tv"` (синонимы `film`/`series`/`show`; несовпадение вида →
  **422 `kind_mismatch`** без запроса к TMDB), `language: "ru"|"en"` (по умолчанию из настроек).
  Провайдер опрашивается всегда, подбор по имени/году не выполняется. Успех 200: `ok, title_id,
  tmdb_id, kind, changed, already_matched, previous_tmdb_id, episodes {total, renamed, created,
  failed}, episodes_count, title` — описательные поля заменяются данными TMDB, локальные `id`,
  `kind`, id эпизодов и прогресс сохраняются; эпизоды обновляются/создаются только в уже
  существующих локально сезонах. Ошибки: 422 `not_found`/`kind_mismatch`, 502 `provider_error`,
  503 `missing_credential`/`invalid_credential`/`demo_mode`, 400 — кривой id/JSON, 404 — нет
  тайтла. После реальной мутации сбрасываются кэши каталога и подборок/watch-providers.
  Живая проверка на `:8788` (15:53): `POST` и `PATCH` для несуществующего тайтла → 404
  `{"error":"title not found"}` (маршруты есть).
- **OpenSubtitles — только opt-in через env.** `SC_OPENSUBTITLES_KEY` (без ключа клиент не
  создаётся, сетевых вызовов нет), опц. `SC_OPENSUBTITLES_USER`/`SC_OPENSUBTITLES_PASSWORD`,
  `SC_OPENSUBTITLES_USER_AGENT` (по умолчанию `KADR/<версия>`), `SC_SUBTITLE_CACHE_DIR` (по
  умолчанию `<папка БД>/subtitles-cache`). `GET /api/play/{source_id}/subtitles/search?lang=ru,en&
  query=&season=&episode=&limit=` — без ключа 200 `available:false, provider:"opensubtitles",
  reason:"missing_credential", items:[]`; с ключом — кандидаты без внешних ссылок на скачивание.
  `POST /api/play/{source_id}/subtitles/download` `{file_id, language?, season?, episode?}` — без
  ключа 503; с ключом валидирует файл (≤ 8 МБ, HTML/мусор → 422, ничего не пишется), сохраняет
  оригинал в `SubtitleCache` (файл + строка `subtitle_cache`) и возвращает `track_id:
  "cached:<hash>"`; такие дорожки затем видны в `GET …/subtitles` (`source:"cache"`,
  `provider:"opensubtitles"`) и отдаются как WebVTT. Реальный внешний API с ключом не проверялся
  (ключа нет) — только loopback-мок; на QA `:8794` без ключа `search` вернул 200
  `available:false, reason:"missing_credential", items:[]`. **В UI поиск и скачивание пока не
  подключены.**
- **Настройки воспроизведения (sc-core/sc-cli):** в `AppSettings` и `SettingsPatch` добавлены
  `playback_speed` (число 1.0 | 1.25 | 1.5), `skip_intro` (bool), `subtitle_background`
  (`none | translucent | solid`); `autoplay_next`, `reduced_motion`, `subtitle_size`
  (`small|medium|large`) уже были. `PUT`/`PATCH /api/settings` — один обработчик, возвращает
  полный объект; неизвестное поле/неверное значение → 400/422, настройки не меняются; старые JSON
  без новых полей получают дефолты. На `:8788` `GET /api/settings` (15:52) вернул все 16 полей,
  в том числе `playback_speed:1.0`, `skip_intro:false`, `subtitle_background:"translucent"`,
  `subtitle_size:"medium"`, `reduced_motion:false`, `autoplay_next:true`.
- **Данные и прогресс:** `GET /api/progress` → `{items, total}` (все строки, включая watched и
  < 15 с; на `:8788` — 5 записей, все `watched:false`); `PATCH /api/progress/{item_id}` — алиас
  `PUT`; `DELETE /api/progress` → `{ok:true, removed:N}` (только позиции); `DELETE /api/history`
  → `{ok:true, removed:N}` — алиас `DELETE /api/search/history` (история поиска; теперь оба
  возвращают `removed`); `POST /api/data/reset` `{progress, history}` → `{ok:true, removed:
  {progress, history}}` (избранное и настройки не трогает); `GET /api/export` → `{ok:true,
  backup:{schema:"kadr.backup.v1", app:"KADR", exported_at, favorites, progress, settings,
  search_history}}`; `POST /api/import` (лимит тела 2 МБ; `{backup}` или сам объект; `replace`
  по умолчанию true; валидация всего до записи, ошибка → 400 без изменений; неизвестные id
  избранного → `favorites.skipped_unknown`; `plugin_lan_access`/`last_source_by_title`/
  `schema_version` не перезаписываются). На `:8788` (15:52): `GET /api/export` → favorites 3,
  progress 5, history 12; `POST /api/data/reset` с `{}` → 200 `removed:{progress:0, history:0}`;
  `POST /api/import` с пустым телом → 400 (валидация).
- **task-31 — короткие видео:** `watched = position ≥ 90 %` (`WATCHED_RATIO = 0.90`, допуск
  1e-9); фиксированный хвост 300 с заменён на `watched_tail_secs(duration) = min(300, 10 %
  duration)` (52-секундный ролик — watched с 46,8 с, а не с 0 с). `repair_watched_flags()` при
  старте сервера пересчитывает флаг у всех legacy-строк (позиции и `updated_at` не трогает).
  Порог попадания в «Продолжить» остался 15 с. Подтверждено `smoke_progress.py` (API 16/16:
  3,2 с/52 с и 20 с/52 с → `watched:false`, 46,8 с/52 с → `watched:true`; 45-минутная серия
  2400 с → false, 2430 с → true; legacy — 2/2) и qa-player на 8794.
- **Чего нет:** LAN-пульт/WebSocket/QR-токен — **не реализовано** (task-37; сервер строго
  loopback); ручное сопоставление в UI — **task-38 pending** (есть только API); OpenSubtitles
  в UI не подключён.
- **Тесты этапа 2:** `cargo test --workspace` → **210 passed, 0 failed** (sc-cli 43, sc-core 59,
  sc-metadata 19, sc-subtitles 29, sc-store 8, sc-services 35, sc-plugins 5, sc-sources 12);
  `cargo clippy --workspace --all-targets` → 0; dev-бинарь `target\backend-dev\debug\sc.exe`
  15:48:24 (18 976 256 Б); smoke на копии БД `:8793`: `smoke_p2b.py` → **97/97 PASS**
  (`backend/smoke_p2b-results.txt`), `smoke_progress.py` → 16/16 + legacy 2/2
  (`smoke_progress-results.txt`, `smoke_progress-legacy-results.txt`).

> Замечание о моей проверке: в 15:52 при проверке наличия `DELETE /api/history` я по ошибке
> выполнил этот запрос на боевом `:8788` — очищена история поиска (15 тестовых запросов,
> ответ `{"ok":true,"removed":15}`). Прогресс (5 записей), избранное (3), настройки и каталог не
> затронуты; лид подтвердил, что это были только тестовые запросы и восстанавливать их не нужно.
> Мутирующие запросы — только на QA-копии (`:8794`/`:8793`).

## 4. Сид легальной демо-библиотеки

- **Скрипт:** `ui/showcase/real-audit/demo-media/seed_legal_library.py` (Python 3 + `ffmpeg` в
  `PATH`, без скачивания медиа). Что делает: пишет Kodi NFO для **17 фильмов общественного
  достояния** (`pd:<slug>`) и импортирует их настоящим `sc.exe import-nfo`; генерирует **37
  синтетических роликов** (`1280×720`, H.264 + AAC, 360 с: анимированный градиент, титр,
  тон) — 17 фильмов и 20 эпизодов 4 вымышленных KADR Originals (`night-broadcast`,
  `silent-frames`, `the-film-archive`, `lab-35`); гоняет `sc.exe scan` по папке роликов;
  привязывает `library_files` к `pd:*`/`kadr-originals:*`; вставляет Originals с эпизодами
  напрямую в SQLite (CLI не импортирует сериалы); добавляет 6 избранных и 6 точек «Продолжить
  просмотр». Постеры PD-фильмов — hot-link на Wikimedia Commons (есть `--poster-base` для
  локальных копий). Опции: `--db`, `--media-dir`, `--sc`, `--jobs`, `--clip-seconds`, `--force`,
  `--no-progress`, `--no-favorites`, `--dry-run`.
- **Тестовый прогон (копия БД):** сид доводил каталог до 75 тайтлов (54 старых + 21), 37
  файлов в `library_files`; `POST /api/library/metadata` дал 53 `matched` из 54 старых, 12
  рекомендаций у «Во все тяжкие» и др. (цифры из backend/report.md §4.5 и §7).
- **Рабочий прогон — отменён.** Около 14:52 скрипт был запущен на `data\superpupercinema.db`
  (`--jobs 8`); бэкап `data\superpupercinema.db.bak-20261222-145223` снят до старта. Импорт
  17 NFO успел добавить `pd:*` (каталог показывал 71 тайтл), затем шла генерация роликов (37
  файлов, ~367 МБ, всё в `ui/showcase/real-audit/demo-media/library`). По решению пользователя
  около 15:01 процесс сида был остановлен, **боевая БД откатана из бэкапа** (снова 54 тайтла,
  0 `library_files`, 0 `pd:*`/`kadr-originals:*`, 659 эпизодов, 3 избранных, 5 записей
  прогресса — сверено read-only снапшотами), сервер `:8788` перезапущен на новом бинаре
  (14:52:37). В 15:02 сгенерированная папка `demo-media\library` с 37 mp4 удалена. Этапы
  `[3/5] scan + линковка`, `[4/5]`, `[5/5]` в рабочей БД не выполнялись; массовое обогащение
  рабочего каталога не запускалось. Хронология — `ui/showcase/design-review/ops/report.md`.
- **Что осталось для QA плеера:** в `demo-media\testvideo` лежат два свободных CC-ролика
  (Big Buck Bunny 720p 10 с, Sintel Trailer 2010), просканированных в отдельный тестовый
  инстанс `qa-player :8794` (`ui/showcase/design-review/qa-player/`); рабочая база не затронута.
- Вывод: рецепт сида воспроизводим и проверен на копии, но **по решению пользователя демо-медиа
  в боевой библиотеке нет** — пользователь подключит свои реальные источники; при желании сид
  можно повторить позже на отдельной БД через `--db`.

## 5. Тесты и проверки (сводка)

| Что | Результат | Где доказательство |
| --- | --- | --- |
| `cargo test --workspace --offline`, **этап 3** (в проде с 16:52:28) | **236 passed, 0 failed**: sc-cli 67, sc-core 59, sc-metadata 21, sc-subtitles 29, sc-store 8, sc-services 35, sc-plugins 5, sc-sources 12; clippy 0 | backend/report-p2.md «Этап 3», «Этап 2, дополнение» |
| `cargo test --workspace`, с LAN-пультом (16:42), затем с кандидатами (16:10) | **235 passed** (sc-cli 66), затем **215 passed** (sc-cli 46, sc-metadata 21) | backend/report-lan.md §6, report-p2.md |
| API smoke кандидатов TMDB (`smoke_candidates.py --port 8793`, реальный TMDB) | **34/34 PASS**; `kind`/`year`/`language`/`limit`, кэш 5 мин, деградация `available:false` | backend/smoke_candidates-results.txt |
| API smoke LAN-пульта (`smoke_remote.py`) | **71/71 PASS** (выключенный инстанс, включённый на loopback, WS-команды, pairing, отзыв устройств) | backend/smoke_remote-results.txt |
| Полный `cargo test --workspace --offline` после LAN-пульта (17:02, до новых крейтов) | **237 passed, 0 failed** (sc-cli 68 = 46 + 18 remote + 4 server; clippy 0) | backend/report-lan.md §7 |
| Новые крейты (17:17–17:30; промежуточные числа) | `sc-plugin-host` + `sc-plugins`: **30** (21 + 9, включая doctest); `sc-source-engine`: **51 тест**, 0 failed; `cargo check -p sc-cli` ok. К финалу: 22 / 8 и 54 | crates/sc-plugin-host/report.md, crates/sc-source-engine/report.md; финальные числа — сводка лида |
| **Финальный деплой волны: бэкенд 19:33:29 (25 349 120 Б) / фронт 19:39:49 (1 974 842 Б, gzip 660.07 kB, `tsc` 0); тесты — на сборке 18:59:48, для 19:33:29 тот же набор + фикс trickplay** | **sc-cli — 121 passed, 0 failed** (`lead/cli-tests-1900c.log`; предыдущий `cli-tests-1900b.log` — 120 passed, 1 failed); **sc-source-engine — 74** (lib 41 + hub 13 + scorer_and_policy 9 + declarative_http 11); **sc-store — 19**; **sc-subtitles — 37**; sc-plugin-host/sc-plugins — 22/8 по сводке лида (до v3); `crates/sc-plugin-host/report.md` §6: +7 тестов `tests/v3.rs` → 28/8 (37 вместе); sc-metadata 23 не перепроверялся; сводного `cargo test --workspace` нет. Smoke — ошибок нет (`smoke errors []`) | сводка лида 19:00–19:17; `crates/sc-source-engine/report.md` (task-53), `crates/sc-plugin-host/report.md` §6, `ui/showcase/design-review/lead/cli-tests-1900c.log` |
| Сборки 18:17:09 (тот же набор тестов, что 17:55:58) и 17:59:22 | **sc-cli — 106 passed, 0 failed**; **sc-plugin-host — 22**; **sc-plugins — 8**; **sc-source-engine — 54** (после allowlist Archive; ранее 53 + 1); **sc-store — 14**; **sc-metadata — 23**; **sc-subtitles — 37**. Сводная цифра `cargo test --workspace` в документах не зафиксирована (суммарно по крейтам ≈ 323 с учётом неизменённых sc-core/sc-services/sc-sources) | сводка лида 18:01; отчёты крейтов |
| `cargo test --workspace`, **этап 2** (в проде с 15:51:53) | **210 passed, 0 failed**: sc-cli 43, sc-core 59, sc-metadata 19, sc-subtitles 29, sc-store 8, sc-services 35, sc-plugins 5, sc-sources 12 | backend/report-p2.md §2 |
| `cargo test --workspace`, этап 1 (в проде с 15:14:13) | **190 passed, 0 failed**: sc-cli 34, sc-core 54, sc-metadata 19, sc-subtitles 29, sc-store 6, sc-services 31, sc-plugins 5, sc-sources 12 | backend/report-p2.md §1, §6 |
| `cargo test --workspace`, этап 0 (сборка 14:52:37) | 174 passed, 0 failed: sc-cli 28, sc-core 50, sc-metadata 17, sc-plugins 5, sc-services 31, sc-sources 12, sc-store 3, sc-subtitles 28 | backend/report.md §4.7, §5 |
| `cargo clippy --workspace --all-targets` | 0 warnings / 0 errors (все этапы) | backend/report.md §5, report-p2.md §1, §2 |
| API smoke этапа 2 (`smoke_p2b.py --port 8793`, копия БД) | **97/97 PASS**; `smoke_progress.py` — API **16/16** + legacy **2/2** | backend/smoke_p2b-results.txt, smoke_progress-results.txt, smoke_progress-legacy-results.txt |
| API smoke этапа 1 (`smoke_p2.py --port 8793`, копия БД) | **65/65 PASS** | backend/smoke_p2-results.txt |
| API smoke этапа 0 (`smoke.py --port 8792`, копия БД) | **48/48 PASS** | backend/smoke-results.txt |
| `cargo check --workspace --all-targets` | ok | backend/report.md §5 |
| `npx tsc --noEmit`, `npm run build` в `ui` | `tsc` 0 ошибок; `npm run build` exit 0; один файл `dist/index.html` | motion/report.md §9, §11, visual/report.md §14, components/report.md; прод-бандлы 15:27:18 (723.27 kB), 15:54:33 (792.86 kB), 16:00:42 (793.53 kB), 16:40:46 (828.93 kB) — проверка лида |
| UX-верификация на проде 14:26 | `verify4` 11/11, `verify6` MenuSelect + hash, `verify7` «Серии»; регрессий нет | ux/verify.md |
| `MenuSelect` и `←`-меню в проде (task-13, task-14) | **закрыты**; прод-фронт 15:16:21 (`dist/index.html`, 712.37 kB), `tsc` 0; с 15:27:18 в проде — 723.27 kB | отчёт лида 15:16; `ux/verify15*-prod.log`, `verify16-prod.log` |
| Живой `:8788` на сборке **15:14:13** | `catalog_titles:54`, `library_files:0`, `metadata.available:true (tmdb)`; `GET /api/favorites` → `total: 3`; `/api/search/history` → `items: 2`; `/api/catalog?genre=драма&sort=title_asc` → `total: 37`, сортировка работает; `sort=bogus` → 400; `watch-providers` отвечает через TMDB с атрибуцией JustWatch; `sources.code:"library_empty"`, `recommendations.reason:"not_matched"`; `/api/discover` 200 `available:true` | проверка лида 15:16; GET-проверки на `:8788` |
| Живой `:8788` на сборке **15:51:53** (этап 2) | `ok:true`, 54 тайтла / 0 файлов, `metadata.available:true (tmdb)`; `GET /api/settings` → 16 полей, включая `playback_speed:1.0, skip_intro:false, subtitle_background:"translucent", subtitle_size:"medium", reduced_motion:false`; `GET /api/progress` → `total:5` (все `watched:false`); `GET /api/export` → favorites 3, progress 5, history 12, schema `kadr.backup.v1`; `POST /api/titles/nonexistent-title/match` и `PATCH` → 404 `{"error":"title not found"}`; `POST /api/data/reset` с `{}` → 200 `removed:{progress:0, history:0}`; `POST /api/import` с пустым телом → 400; `GET /api/play/x/subtitles/search` → 404 `{"error":"media source not found"}` (маршрут есть); `GET /api/search/history` → 200 | curl/GET-проверки на `:8788` (15:52–15:53) |
| Живой `:8788` на сборке **16:52:28** (этап 3) | `ok:true`, 54 тайтла / 0 файлов, `metadata.available:true (tmdb)`, `remote:{devices:0, enabled:false, port:null}`; `GET /api/discover/search?q=матрица&kind=movie&limit=2` → 200 `available:true`, `tmdb_id:603`, `original_title:"The Matrix"`, `year:1999`, атрибуция TMDB; `GET /api/catalog?limit=500` → `total:54`, все 54 с `external_ids.tmdb`, элемент каталога содержит `added_at:"2026-12-22T10:50:03.714Z"`; деталка BB → 62 эпизода, `external_ids {imdb, tmdb:1396, tvdb}`; `GET /api/remote/status` → `enabled:false, lan_url:false, pair_url:null`; `POST /api/remote/pairing/start` → 503 `remote is disabled: set SC_REMOTE_ENABLED=1 and restart the server`; `GET /api/remote/commands?after=0&wait=false` → 200 `{items:[], latest_seq:0, total:0}`; `OPTIONS /api/progress/nonexistent-item` → `Allow: GET,HEAD,PUT,POST,PATCH,DELETE` (POST-алиас зарегистрирован) | read-only проверки на `:8788` (16:48–16:55) |
| Живой `:8788` на сборке **17:31:48 / 17:44:10** (волна 3) | `ok:true`, 54 тайтла / 0 файлов, `remote.enabled:false`; `/api/plugins` → `count:4`: `org.kadr.archive-public-domain` `enabled:true, valid:true, state:"enabled", health:"ok"`; `org.kadr.iptv-public` invalid («нет манифеста»), `org.kadr.youtube-official` и `org.kadr.watch-availability` invalid (`schema_version 3`); `/api/sources/providers` → `available:true, reason:null, providers:[{id:"org.kadr.archive-public-domain", name:"Internet Archive — общественное достояние (KADR)", version:"1.0.0", capabilities:["catalog","search","stream"]}]`, `maxItemsPerProvider:8`; `/api/home/rails` → `rails:[{id:"next_up", items:3}]`; `POST /api/mood/pick {"mood":"страшное","with_whom":"вдвоём","duration_max_min":200}` → `total:4, matched:4, relaxed:[]`, кандидат с `reason`/`why`/`score`; `POST /api/mood/random` → `{ok:true, title_id, title, item, reset:false}`; `/api/titles/local-title:6733d5f6c52cf890/media` → `available:true, provider:"tmdb", trailer.key:"5syIzEKuef0", videos:4, images:{backdrops:8, posters:8}, cast[3+]`; `/api/titles/local-title:984f4ee721cf17e5/media` → `videos:11, backdrops:8`; `/api/people/6384` → `name:"Киану Ривз", filmography:50, in_library:2`; `/api/export` → `backup.schema:"kadr.backup.v2"` (12 ключей); `/api/watchlist` → 200 (после UI-проверок 1 запись), `/api/ratings` → `{items:[],total:0}`, `/api/collections` → 200 (в 17:43 была 1 коллекция «Вечер с друзьями», к 17:45 пусто), `/api/tags` → `{ok:true,tags:[]}`, `/api/titles/{id}/tags` → `{ok:true,tags:[]}`; `GET /api/search?q=…` → 404 (общего поиска нет); `/api/discover/search` (`tmdb_id:603`) и `/api/catalog?limit=500` (54, `added_at`) — без изменений | read-only GET/POST mood на `:8788` (17:32–17:45); `POST /api/sources/search|resolve` и 206 CDN — проверка лида (17:45+) |
| Субтитры этапа 1 (smoke на копии) | список с `ok`/`skipped`/`playable_count`; битый трек → 422; `X-Kadr-Subtitle-Cache: hit` на повторе, `miss` после правки файла; `X-Kadr-Skip-Broken-Subtitles: 1` убирает битые из `items` | backend/smoke_p2-results.txt |
| Сид в рабочую БД | отменён, БД откатана (54 / 0); демо-ролики удалены; тестовый инстанс `:8794` (`qa-player/test.db`) — 2 CC-ролика, прод не тронут | ops/report.md |

## 6. Состояние на 16:55+ и что дальше

> Этот раздел отражает состояние на **16:55** (исторический срез; актуальное на 17:45+ — в §10).
> Более ранние срезы (15:27, 15:54) — §7–§8.

- **Живой сервер `:8788`** — сборка `sc.exe` от **16:52:28** (`target\debug\sc.exe`, 19 660 288 Б),
  перезапущен в 16:52:30, база 54 тайтла / 0 файлов, `metadata.available:true (tmdb)`. В проде
  этапы 0, 1 (§3, §3.8), 2 (§3.9) и 3 (§10): ручное сопоставление `POST/PATCH
  /api/titles/{id}/match`, поиск кандидатов `GET /api/discover/search`, OpenSubtitles
  search/download за `SC_OPENSUBTITLES_KEY` (opt-in, по умолчанию выключено), `/api/export`,
  `/api/import`, `/api/progress` GET/PUT/POST/PATCH/DELETE, `/api/data/reset`, `DELETE /api/history`,
  новые поля `/api/settings`, порог `watched ≥ 90 %` и ремонт legacy-флагов (task-31), `added_at`
  в `/api/catalog`, код LAN-пульта `remote.rs` (выключен по умолчанию; `SC_REMOTE_ENABLED=1`,
  `/api/remote/pairing/start` → 503 без флага). Тесты: **236 passed**, clippy 0, `smoke_p2b.py`
  97/97, `smoke_candidates.py` 34/34, `smoke_remote.py` 71/71, `smoke_progress.py` 16/16 + legacy
  2/2 (§5, §9). **Не сделано:** LAN-пульт включён только как opt-in backend — фронт хоста
  (экран привязки, приём команд) ещё не готов (task-37 в работе); OpenSubtitles в UI не подключён.
- **Фронтенд:** прод-бандл `ui/dist/index.html` от **16:40:46**, **828.93 kB (828 932 Б)**, `tsc` — 0.
  Внутри: `MatchDialog` «Уточнить метаданные» (task-38), холодный deep-link любого слоя (task-49;
  плеерный cold-start — task-33(b), чинится), плеерные фиксы `player-dev` (автопереход с
  отсчётом/«Отмена»/«Смотреть сейчас», сохранение при Esc/pagehide/visibilitychange + beacon,
  M/Shift+M, интерактивный `.my-vol-bar`, клик по видео = OSD), фикс фокуса после VT (task-35) и
  под reduced-motion (task-40), P7-скелетоны через `useDelayedFlag(active, 150)`, hero ≤ 980 px
  (task-41), 320 px overflow/episode-row/cast-list (task-42), онбординг при пустом каталоге
  (task-39), «?»/«/»/история/aria-live/причины подборок (task-17/19), настройки/данные (18/20).
  Подробности — §9.
- **Моушн:** Motion 2026 в проде с 15:27:18, расширен к 15:47–16:40 (§7, §8, §9): hero-кроссфейд,
  View Transitions страниц, fade вкладок, OSD/rails через transform, focus-zoom карточек,
  P7-скелетоны (`kadr-skel-in 160ms` только для медленных ответов), reduced-motion
  (`prefers-reduced-motion` и ручной класс `kadr-reduced-motion`) отключает всё.
- **В работе (16:45–16:55):** `player-dev` — task-59 (на сервере POST-алиас уже есть с 16:52:28;
  на фронте — устаревший `playbackItem` при закрытии/перезагрузке → PUT 400) и task-33(b)
  (ненадёжный холодный deep-link плеера: 3/15 и 3/5 успехов по QA); `skip_intro` — настройка
  сохраняется, кнопки пропуска в плеере пока нет (polish-dev); `ux-tail-dev` — task-34/43/44/45
  (`ux-tail.css` и `App.tsx`: бейдж «Новинка», полка «Новое в библиотеке» по порядку
  `GET /api/catalog?sort=added_desc`, пустой синопсис — в исходниках на 16:54–16:57, в бандле
  16:40 не подтверждены; `added_at` с сервера 16:52:28 в TS-типах и рендере на 16:57 ещё не
  задействован); `backend-dev` — LAN-пульт (task-37, код в проде
  выключен). QA-открытыми остаются task-33(b), task-59 и мелочи вроде длинного списка серий (62
  эпизода) одним скроллом без сезонных групп (P3).
- **Сделано и закрыто:** task-17/19 (поиск, «?», история, aria-live, причины подборок — 31/31
  PASS), task-29/30/32/33(a) (плеер), task-31 (watched), task-35/40 (фокус), task-38 (MatchDialog),
  task-39 (онбординг), task-41/42 (адаптив), task-46 (белый экран), task-49 (deep-link).
- **Новые дизайн-документы и ресёрчи (код не менялся):** [`docs/plugins-architecture.md`](../docs/plugins-architecture.md)
  (архитектура плагинной системы: SDK, манифесты, изоляция, доверие; task-47) и
  [`docs/sources-engine.md`](../docs/sources-engine.md) (движок онлайн-источников, Source Hub;
  task-48) — только легальные источники и официальные API; `docs/research/{design,features,player,sources}-2026.md`
  (новые ресёрчи, task-55..65+). Задачи task-50..58 (плагины/движок источников), task-60..71
  (фичи) — pending.
- **Дальше по бэклогу:** включить LAN-пульт после готовности фронта хоста (task-37); починить
  task-59/33(b); подключить к UI поиск/скачивание OpenSubtitles и серверные фильтры `/api/catalog`;
  начать плагинную систему и движок источников по дизайн-документам; выбор источника/fallback для
  сетевых источников; в перспективе — нативный UI (Slint/egui) и libmpv in-process по
  `docs/project-context.md`. Полный чек-лист — `docs/ideas.md`.

## 7. Вечерняя волна (15:14–15:27+): Motion 2026 и правки benchmark в проде

Прод-фронт `ui/dist/index.html` от **15:27:18** (723.27 kB = 723 272 Б, `tsc --noEmit` — 0
ошибок) собрал правки двух агентов. Источник по моушну — `motion/report.md` §11 (замеры на dev
5180, Edge 159, 1440×900; живую проверку прогресса OSD на `:8794`/`:8788` ведёт benchmark).

- **Motion 2026 (`ui/src/motion.ts`, `HomeView.tsx`, `DetailView.tsx`, `redesign.css`,
  `App.tsx`):**
  - hero-кроссфейд: старый кадр остаётся в `.hero-ghost` и гаснет 320 мс `--k-ease-frame`
    (opacity 1→0), новый — в `.hero-frame`, подпись `.hero-content` проявляется 180 мс
    (`kadr-hero-copy`), ghost удаляется по `animationend`; при reduced-motion ghost не создаётся;
  - View Transitions страниц: `.main-pane` получает `view-transition-name: kadr-page`, `go(p)`
    оборачивает commit в `runViewTransition(() => flushSync(commit))`; old 140 мс, new 220 мс,
    класс `kadr-vt` на `<html>` до `finished.finally`; без API/в фоновой вкладке/reduced-motion —
    прямой commit без анимации (в headless-прогонах VT недетерминирован из-за
    `visibilityState === "hidden"`, в видимой вкладке — работает);
  - fade контента вкладок деталки: `.dv-body` с `key={activeTab}` проигрывает `kadr-body-in`
    160 мс `--k-ease` (opacity 0→1), повторный клик перезапускает;
  - OSD: `.my-seek-fill` и заполнение громкости `.my-vol-bar i` анимируются через
    `transform: scaleX` (не width), круглая ручка `.my-seek-knob` (12 px) позиционируется отдельно
    по `left %`, рельсы `.my-seek-rail` — `scaleY(1.5)` на hover/focus за 120 мс; автоскрытие OSD
    (3,5 с) переведено на refs (`osdTimer`/`osdAwake`, `wakeOsd`) без setState на каждое движение
    мыши; имена `.my-osd-*`/`.my-seek-*`/`.my-vol-*` не менялись;
  - `prefers-reduced-motion` (глобальный блок в `redesign.css`) отключает ghost, copy, body,
    rails и VT-псевдоэлементы.
  - Осталось по §11.3: focus-zoom карточек, shared-element карточка→деталка (после стабилизации
    VT), Ken Burns на hero — опционально.
- **Правки benchmark (в том же бандле 15:27:18):** sticky-фиксы, skip-link, `↑` из сетки,
  OSD-растяжение, фильтр субтитров `ok !== false`.
- **На 15:33 было в работе** и вошло в бандл **15:47:09** (775.37 kB): Motion 2026 + focus-zoom
  карточек (`.pcard`/`.scard`/`.tcard` `scale(1.03)` + `translateY(-2px)`), `Onboarding`,
  `WatchProviders`, `ShortcutsHelp`, настройки (`settings.css`), `player.css`, токены visual
  (`--display-1..4`, `--w-body/label/accent/active`, `--t-floor`, `prefers-contrast`,
  `--my-ease = --k-ease`), `.rail-title` — один источник в `redesign.css`; правки benchmark
  (skip-link `.my-skip`, sticky-фиксы, `↑` из сетки, OSD-растяжение). QA-инстансы `:8794`/`:8795`
  (копия `qa-player/test.db`: 58 тайтлов, 6 файлов). `task-31`, `player-dev` (task-29/30/32/33),
  `settings-data-dev`, `search-a11y-dev` — см. §8.

## 8. Волна 15:27–15:54: этап 2 бэкенда, плеерные фиксы, настройки/поиск/онбординг в проде

Кратко, по факту на 15:57 (подробности — §3.9, §7, `report-p2.md`, `qa-player/report.md`).

- **Бэкенд 15:51:53 (18 976 256 Б):** этап 2 в проде — `POST/PATCH /api/titles/{id}/match`,
  OpenSubtitles search/download за `SC_OPENSUBTITLES_KEY` (по умолчанию выключено; без ключа
  `search` → 200 `available:false, reason:"missing_credential"`, `download` → 503; реальный API не
  проверялся, только loopback-мок), новые поля `/api/settings`, `GET/DELETE /api/progress`,
  `PATCH /api/progress/{item_id}`, `DELETE /api/history`, `POST /api/data/reset`, `GET /api/export`,
  `POST /api/import`, `task-31` (`watched ≥ 90 %`, ремонт legacy). Тесты 210 passed, clippy 0,
  `smoke_p2b.py` 97/97, `smoke_progress.py` 16/16 + legacy 2/2.
- **Фронтенд 15:54:33 (792.86 kB, 792 855 Б, `tsc` 0):** плеерные фиксы `player-dev` — автопереход
  к следующей серии (`.kadr-next`, обратный отсчёт 5 с, «Отмена», при `autoplay_next`), сохранение
  прогресса при `Esc`/`beforeunload`/`pagehide`/`visibilitychange` (`sendBeacon`/`keepalive`),
  `M` (mute), интерактивная громкость; настройки и данные (`settings.css`: автозапуск, интро,
  скорость, субтитры S/M/L + фон, «Уменьшить движение», сброс прогресса, экспорт/импорт, оффлайн-
  индикатор); поиск/история/«?»/«/» (`ShortcutsHelp`, `search-a11y.css`, `searchA11y.ts`);
  онбординг (`Onboarding`, `kadr.onboarded`); «Где смотреть» (`WatchProviders` в деталке);
  Motion 2026 + focus-zoom; токены visual. QA на 8794 подтвердил в бандле `KeyM`, `beforeunload`,
  `sendBeacon`, `kadr-next`, `ok!==false`, сохранение прогресса при `Esc` (2,68 с → 2,91 с/52 с),
  применение настроек (reduced_motion, autoplay_next, skip_intro, playback_speed=1.25,
  subtitle_size=large, subtitle_background=solid — сохранились на сервере).
- **Осталось:** LAN-пульт/WebSocket/QR — task-37 (не сделан, сервер loopback); ручное
  сопоставление в UI — task-38 pending; OpenSubtitles в UI не подключён; task-39 (онбординг при
  пустом каталоге); фактический пропуск интро в плеере (настройка сохраняется, поведения в
  `App.tsx` на 15:57 не найдено); рефакторинг компонентов (волны A–C) — в планах.
- **Мои проверки и замечание:** 15:52–15:53 на `:8788` (сборка 15:51:53) read-only проверены
  `GET /api/settings` (16 полей с новыми значениями), `GET /api/progress` (5, все `watched:false`),
  `GET /api/export` (3/5/12), `GET /api/favorites` (3), `POST/PATCH match` → 404 на несуществующем
  тайтле, `GET /api/play/x/subtitles/search` → 404 `{"error":"media source not found"}` (маршрут
  есть), `POST …/download` → 422 валидации тела; на QA `:8794` `subtitles/search` без ключа → 200
  `available:false, reason:"missing_credential"`. По ошибке выполненный на `:8788`
  `DELETE /api/history` очистил только тестовую историю поиска (15 запросов, `removed:15`);
  прогресс, избранное, настройки и каталог не пострадали, лид подтвердил, что восстанавливать
  не нужно; мутирующие запросы — только на QA-копии (`:8794`/`:8793`).

## 9. Волна 16:05–16:55: MatchDialog, холодный deep-link, P7-скелетоны, фиксы адаптива и инцидент 16:08–16:17

Прод-фронт `ui/dist/index.html` от **16:40:46** (828 932 Б = 828.93 kB, `tsc` 0). Бэкенд в проде
с **16:52:28** (19 660 288 Б). Кратко по факту на 16:55 (источники: `qa-player/report.md`,
`qa-visual/report.md`, `motion/report.md` §11.6–11.14, `ux/verify.md` §12–15, `player/report.md`,
`backend/report-p2.md` «Этап 2, дополнение» и «Этап 3», `backend/report-lan.md`).

### 9.1 Фронтенд (в проде с 16:40:46)

- **`MatchDialog` «Уточнить метаданные» (task-38, `benchmark-audit`; в прод-фронте с 16:40:46).**
  В деталке — действие «Уточнить метаданные»: модалка `role=dialog aria-modal` (`.match-panel`,
  `Tab`-цикл, `Esc`/клик по фону закрывают, фокус возвращается). Две вкладки: **«По названию»** —
  `GET /api/discover/search?q=…&kind=…&year=…&language=…` с debounce, выбор типа (фильм/сериал),
  список кандидатов (постер, название, `original_title`, год, описание); **«По номеру TMDB»** —
  ручной ввод id с явным выбором `movie`/`tv`. Показывает текущее совпадение (`external_ids.tmdb`),
  отправляет `PATCH /api/titles/{id}/match` `{tmdb_id, kind, language}`, после 200 перерисовывает
  деталку из `title` ответа и показывает счётчики эпизодов (`renamed`/`created`) / «Уже
  сопоставлено» при `changed:false, already_matched:true`; ошибки `not_found`/`kind_mismatch`/
  `missing_credential`/`invalid_credential`/`demo_mode`/`provider_error` — человекочитаемо, с
  предложением ввести номер вручную. Файл `ui/src/components/MatchDialog.tsx` (~495 строк, 16:26).
- **Холодный deep-link для любого слоя (task-49, `benchmark-audit`; закрыт).** Симптом: прямой
  заход/обновление вкладки на `#/t/<id>/<layer>` тайтла, которого нет в первых 40
  `/api/bootstrap.catalog`, молча открывал Главную с подменённым hash `#/` (14 из 54 тайтлов).
  Причина: догрузка `/api/titles/{id}` была только для слоёв `player`/`play`. Фикс: `applyHash`
  при `index < 0` догружает тайтл и повторяет маршрут для любого слоя (`about`/`episodes`/`cast`/
  `similar`/`source`/`play`), с guard `resolvingDeepLinkRef` и ожиданием загрузки (без мигания
  Главной); работает и с encoded `%3A`. Плеерный cold-start (`#/t/{id}/player`) остаётся
  нестабильным — **task-33(b)**, `player-dev` чинит (QA 16:47: 3/15 и 3/5 успехов).
- **Плеерные фиксы `player-dev` (в проде; QA на `:8794`):** автопереход к следующей серии
  (`.kadr-next` «Следующая серия через 5 с» + «Смотреть сейчас»/«Отмена», отсчёт только при
  `autoplay_next` и наличии следующей воспроизводимой строки; QA: Night Broadcast S01E01 → S01E02);
  сохранение прогресса при `Esc`/«Назад» до первого тика, `visibilitychange` (hidden),
  `pagehide`/`beforeunload` (`sendBeacon`/`keepalive`); `M`/`Shift+M` (mute вне полей ввода);
  интерактивный `.my-vol-bar` (`role=slider`, drag/клик/колесо/`↑`/`↓`, `aria-valuenow`; QA: клик
  на 30 % → 0.3); клик по видео = пауза/продолжить при видимом OSD / показать OSD (task-33(a)).
  **Открыто:** **task-59** (P2, найден QA 16:38–16:42) — `sendBeacon` шлёт `POST` на
  `/api/progress/{id}` → 405, а `playbackItem` может отставать → `PUT` с чужим `title_id` → 400;
  в части случаев теряется последний автосейв. На бэкенде с 16:52:28 `POST` — полноценный алиас
  `PUT` (см. §10), на фронте остаётся правка `playbackItem`/отправки (в работе `player-dev`).
  `skip_intro` — переключатель работает и сохраняется, но кнопки/логики пропуска интро в плеере
  на 16:55 ещё нет (исправлено в волне 17:06 — см. §10.3).
- **Фикс фокуса после VT (task-35, `motion-audit`; в проде).** `runViewTransition` возвращает
  `{ started, finished }`; `go()` сажает фокус rAF-циклом `land()`/`tick()` до и после
  `vt.finished`, т.к. Chrome может сбросить фокус на `BODY` в момент снятия снимков. Проверено
  на проде 16:00–16:02 и 16:25:36: мышь (все 4 пункта «Дымки») → `genreSelect`/`mine-tab`/`query`/
  `homePrimary` к +300 мс, `Enter` → `genreSelect` на +110 мс, `↓` после посадки → `browse-0`,
  `console errors []`; VT при этом идёт (`vt=true`). Прежняя ветка reduced-motion не сломана.
- **Фикс «Дымки» под reduced-motion (task-40, `motion-audit`; в проде).** Под
  `prefers-reduced-motion: reduce` (и ручным `kadr-reduced-motion`) один rAF не успевал посадить
  фокус в ещё невидимый слой. `focusDrawerWhenReady(origin)` делает до 6 rAF-попыток: `←` →
  `nav0` `fv=true`, `↓` → `nav1`/`nav2`, `Tab` → `nav3`, `Shift+Tab` → `nav2`, `Esc` →
  `homePrimary`; обычный режим не изменён. Подтверждено на проде 16:20:15/16:25:36.
- **P7 «загрузка без мигания» (`useDelayedFlag`, `motion-audit`; в проде).** Новый
  `ui/src/useDelayedFlag.ts` (1424 Б, 16:12): `useDelayedFlag(active, delay = 150)` — `true`
  только если `active` держится дольше `delay`; при снятии сбрасывается сразу в том же рендере,
  таймер очищается. В `App.tsx`: `showSearchSkeleton = useDelayedFlag(searchLoading, 150)` и
  `showEpisodesSkeleton = useDelayedFlag(extraLoadingEarly, 150)` — **в безусловной зоне после
  всех `useEffect` и до ранних `return`** (`loading`, `bootError`, `!films.length`). Скелетоны
  `.skel-card`/`.ep-skeleton-grid`: `kadr-skel-in 160ms var(--k-ease)`, отключается в
  reduced-motion/`kadr-reduced-motion`. Быстрый ответ — скелетон не появляется ни в одном кадре;
  медленный (> 150 мс) — появляется через ~150 мс после старта fetch (поиск: 250 мс debounce +
  150 мс; QA: ~424–436 мс от ввода, ушёл с ответом) и остаётся до ответа. Reduced — скелетон
  есть, но `animation: none`.
- **Hero ≤ 980 px (task-41, `lead`; закрыто).** На ≤ 980 px `.hero` схлопывался до ~96–156 px
  из-за конфликта `gallery.css !important` и `redesign.css @media (max-width:980px)` (контент
  `absolute` с `bottom` уходил за `overflow:hidden`). После фикса: 768 → **610 px**, 640/600/480 →
  **560**, 390 → **580**, 360 → **505**, 320 → **559**; контент и пикер видимы, `scrollTop` больше
  не прячет их. Проверено `qa-visual/report.md` (`probe-hero320.mjs`, `raw/hero320.json`).
- **320 px overflow/episode-row/cast-list (task-42, `qa-visual`; закрыто).** На 320×568 строки
  эпизодов «Во все тяжкие» (62 серии) и список актёров были шире панели (`.episode-facts` с
  `nowrap` и конфликт `responsive.css`/`redesign.css` по `grid-template-columns`) и давали
  горизонтальный оверскролл; исправлено, проверено на 320 px (`probe-overflow320.mjs`,
  `probe-cast320.mjs`).
- **Онбординг при пустом каталоге (task-39, `lead`; в проде).** Первый запуск показывается
  поверх `boot-card` (`ob-layer`, `inert` на `.app-shell`), «Добавить папку» в диалоге фокусирует
  поле пути boot-карточки; проверено `probe-onboard.mjs` на 1440/390/320.
- **Поиск, «?», история, aria-live, причины подборок (task-17/19, `search-a11y-dev`; готово).**
  `search-a11y/report.md`: 31/31 PASS на проде (dist 15:54:33) и dev; «Недавние запросы» (до 5
  уникальных из `kadr.searchHistory.v1` ∪ `recent_searches`), запись после паузы 900 мс или
  Enter/клика, очистка → `DELETE /api/search/history`; `?` — `ShortcutsHelp` (11 строк,
  `role=dialog aria-modal`, `inert` на фон, `Tab`-цикл, `Esc` возвращает фокус), `/` — поиск и
  фокус в `#query`; `aria-live`/`role=status`/`role=alert`; объяснимые причины подборок
  (`.rail-why`: «Последний раз вы смотрели…», «Потому что вы смотрели… — по жанрам…», локальная
  подборка вместо пустой TMDB).
- **Настройки и данные (task-18/20, `settings-data-dev`; в проде).** `settings/report.md`;
  QA `30-settings-functional`/`39-prefs-effects-2`: каждое нажатие мгновенно меняет UI, пишет
  `localStorage["kadr.prefs"]` и `PUT /api/settings`; в плеере `video.playbackRate = 1.25`,
  `--kadr-cap-size: 28px`, `--kadr-cap-bg`, на `<html>` `data-speed`/`data-subtitle-size`/
  `data-subtitle-bg` и класс `kadr-reduced-motion`; подтверждены сброс прогресса (`.kadr-confirm`),
  экспорт `GET /api/export` → 200, оффлайн-индикатор `.kadr-conn` («Нет связи с локальным
  сервером» + «Повторить»). Кнопки «Импортировать»/«Экспортировать» в UI QA не нажимал (скачивание
  файла), подтверждён API-контракт. `skip_intro` сохраняется, но потребителя в плеере нет
  (в работе `polish-dev`).
- **В исходниках, но в бандле 16:40 не подтверждено:** `ui/src/ux-tail.css` (2849 Б, 16:44) —
  бейдж «Новинка» на постере (`.pcard-art .pcard-fresh`), полка «Новое в библиотеке» (по
  `added_at`), пустой синопсис локального тайтла (`ux-tail-dev`, task-44); `App.tsx` на 16:49
  ~5300 строк.

### 9.2 Бэкенд (в проде с 16:20:56, затем 16:47:40 и 16:52:28)

- **`GET /api/discover/search`** (реализовано 16:08–16:10, в проде со сборки 16:20:56, 19 075 584 Б):
  кандидаты TMDB для `MatchDialog` (см. §3.9/README — параметры, ответ, кэш 5 мин, деградация).
  Тесты: 215 passed (sc-cli 46, sc-metadata 21); `smoke_candidates.py --port 8793` на реальном
  TMDB → 34/34 PASS; регрессия `smoke_p2b.py` → 97/97.
- **LAN-пульт (task-37, `backend-dev`; код в проде с 16:47:40, выключен по умолчанию).**
  `crates/sc-cli/src/remote.rs` (~2400 строк с тестами) + `remote_page.html`; в `server.rs` поле
  `remote: Arc<RemoteHub>`, маршруты `/api/remote/status|pairing/start|devices/{id}/revoke|
  devices/revoke-all|commands|state|state/clear`, поле `remote` в `/api/health`. Решения лида:
  v1 — только транспортные команды + состояние (`play/pause/toggle/seek/seek_by/next/prev/stop`),
  каталог/файлы на LAN не отдаются, QR на бэкенде не делается (`pair_url` + `code`), привязки в
  памяти (рестарт = перепривязка), long-poll `GET /api/remote/commands?after=seq&wait=…`, без
  изменений схемы БД. Включение: `SC_REMOTE_ENABLED=1` (+ `SC_REMOTE_PORT` по умолчанию 8790,
  `SC_REMOTE_BIND` по умолчанию `0.0.0.0` — только `0.0.0.0`/приватные/link-local/loopback,
  `SC_REMOTE_TOKEN_TTL_SECS` 86400, `SC_REMOTE_MAX_DEVICES` 5). Без флага LAN-сокет не создаётся,
  `pairing/start` → 503. На проде (16:48–16:55): `/api/health.remote.enabled=false`, `/api/remote/
  status` → `enabled:false, lan_url:false, pair_url:null`, `POST /api/remote/pairing/start` → 503,
  `GET /api/remote/commands` → 200 `{items:[], latest_seq:0, total:0}`. Dev-проверка
  (`report-lan.md` §6): `cargo test --workspace --offline` → **235 passed** (sc-cli 66 = 46 + 18
  `remote` + 2 `server`, sc-metadata 21), clippy 0, `smoke_remote.py` → **71/71 PASS**
  (`smoke_remote-results.txt`); live с `SC_REMOTE_BIND=0.0.0.0` — `pair_url=http://192.168.178.26:
  8796/remote`, привязка с LAN-IP работает, основной порт с LAN недоступен. **Фронт хоста (экран
  привязки, приём команд, публикация состояния) и экранная клавиатура ещё не сделаны** — в
  прод-бандле 16:40:46 UI пульта/привязки нет; задача в работе.
- **Этап 3 — мелкие аддитивные изменения (16:51–16:52, в проде с 16:52:28).**
  `added_at` (RFC 3339 UTC из `titles.added_at`, например `"2026-12-22T10:50:03.714Z"`; `null`
  без метки) в каждом элементе `GET /api/catalog` при любом `sort` — аддитивное поле для полки
  «Новое в библиотеке» (task-44; фронт на 16:57 порядок полки по-прежнему берёт из
  `sort=added_desc`, а `added_at` ещё не читает); `sort=added_desc` по-прежнему по реальной дате добавления, upsert/матч
  `added_at` не меняют. `POST /api/progress/{item_id}` — полный алиас PUT/PATCH для
  `navigator.sendBeacon` (task-59): разбирает JSON из сырого тела независимо от `Content-Type`
  (`text/plain;charset=UTF-8` и без заголовка), валидация и ответ 200 `WatchProgress` те же;
  `item_id` в теле обязан совпадать с URL (иначе 400), неизвестный тайтл → 404, битый/неполный
  JSON → 400, чужой `Origin` → 403, лимит тела 64 КБ. Роутер вынесен в `build_app(state)` для
  тестов. Проверка 16:52: `cargo test --workspace --offline` → **236 passed, 0 failed** (sc-cli 67),
  clippy 0, `smoke_candidates.py` 34/34, `smoke_p2b.py` 97/97, `smoke_remote.py` 71/71; live на
  `:8793` — `added_at` у 54 элементов, `POST` с `text/plain` → 200.
- **Боевая БД обогащена TMDB:** 54 matched, 666 эпизодов (на 16:25/16:34; бэкапы
  `data\superpupercinema.db.bak-20261222-1556-pre-enrich` и `…-1633-postcrash`; до обогащения —
  `…-145223`). На `:8788` (16:48–16:55): `/api/health` → `ok:true`, 54 тайтла, 0 файлов,
  `metadata.available:true (tmdb)`; `/api/catalog?limit=500` → 54, все с `external_ids.tmdb`;
  деталка «Во все тяжкие» (`local-title:6733d5f6c52cf890`) → 62 эпизода, `external_ids {imdb,
  tmdb:1396, tvdb}`, рейтинг 9.0, жанры; `watch-providers`-блок в UI на обогащённой БД показывает
  площадки («Матрица»). На QA-копии `qa-player/test.db` — те же 54 matched / 666 эпизодов, 58
  тайтлов / 6 файлов в `:8794` (инстанс перезапущен на бэкенде 16:20:56; `:8795` на 16:46 не
  отвечал). Мутирующие проверки — только на QA-копиях (`:8794`/`:8793`); на боевом `:8788` в
  16:48–16:55 выполнялись только read-only GET/OPTIONS.

### 9.3 Новые документы (дизайн и ресёрч; код не менялся)

- [`docs/plugins-architecture.md`](../docs/plugins-architecture.md) (35 314 Б, 16:22, `architect-plugins`,
  task-47) — архитектура плагинной системы KADR: SDK, манифесты, изоляция, доверие. Дизайн v0.1.
- [`docs/sources-engine.md`](../docs/sources-engine.md) (37 486 Б, 16:29, task-48) — движок
  онлайн-источников: Source Hub, разрешение и проверка потоков, качество/скорость. Дизайн v0.1.
- `docs/research/design-2026.md` (50 201 Б), `features-2026.md` (50 447 Б), `player-2026.md`
  (48 396 Б), `sources-2026.md` (40 897 Б) — новые ресёрчи 22.12 (16:43–16:46), только чтение;
  вместе с прежними `plugins.md`, `engines.md`, `community-pain-points.md`. Жёсткая рамка —
  только легальные источники и официальные API, без торрентов/P2P/DRM-обхода.
- Задачи: `task-50..58` (плагины/онлайн-источники, MVP-этапы — pending), `task-55..65+` (фичи,
  плеер, субтитры — pending), `task-46` (инцидент — completed), `task-38/39/41/42/49` — completed;
  в работе `task-37` (LAN-пульт), `task-59` (прогресс/beacon на фронте), `task-16`/`task-34`/
  `task-43`/`task-44` (polish/ux-tail).

### 9.4 Инцидент 16:08–16:17 (task-46): белый экран из-за хука после ранних `return` — урок

- **Симптом.** На `http://127.0.0.1:8788/` (и на `:8794`) после сборок с P7-скелетонами
  (16:08:03, 16:13–16:15:27 — 813 625 Б) приложение не рендерилось: `#root` пуст,
  `document.body.innerText === ""`, ни шапки, ни экрана загрузки; `reload` не помогал
  (QA: `ux/verify48b.log`, `verify49.log`, `verify50.log`; `qa-player/report.md`).
- **Диагностика.** В product-сборке — `Uncaught Error: Minified React error #310`
  («Rendered more/fewer hooks than expected»), на dev 5180 неминифицированно —
  `ReferenceError: Cannot access 'extraLoading' before initialization at App`. Причина: первая
  версия P7-хука `useDelayedFlag` (и вычисление `extraLoadingEarly`) стояла в `App.tsx` **после
  ранних `return`** (`if (loading) …`, `if (bootError) …`, `if (!films.length) …`). При
  переходе `loading → false` число и порядок хуков между рендерами менялись → React #310 (в
  минифицированном бандле — TDZ-ошибка на сжатом имени `ss`/`extraLoading`).
- **Исправление.** Лид (task-46) перенёс оба хука в безусловную зону — после всех `useEffect` и
  **до** первого раннего `return`; вычисления `extraLoadingEarly`/`extraLoadingCurrent` —
  обычные `const` до хуков. Пересобрано: 16:17:47 → 16:20:15 → 16:25:36 → 16:40:46; смоук на
  `:8788` (16:20–16:21, `verify51b-prod.log`): `#root` 33,5 КБ на Главной, `h1` «Во все
  тяжкие», фокус `homePrimary` `fv=true`; `#/films` → `genreSelect`, `#/series` → `genreSelect`,
  `#/mine/continue` → h1 «Моё»; 390×844 и 320×640 — без горизонтального оверскролла; ошибок
  консоли нет.
- **Уроки (в практику фронта):**
  1. **Хуки — только безусловно, до любых ранних `return`.** Если новое состояние/скелетон
     зависит от `loading`/`bootError`/пустого каталога, сам хук всё равно вызывается вверху
     компонента, а «показывать ли» решается после return по уже вычисленному значению.
  2. Любая правка `App.tsx` (монолит ~5300 строк, несколько агентов одновременно) проходит
     `npx tsc --noEmit` + `npm run build` + **дымовой прогон в браузере** (`#/`, `#/films`,
     `#/t/…/about`, `#/search`: `#root` непуст, h1 есть, `console errors = []`). Сборка без
     ошибок TypeScript не гарантирует отсутствие #310: правило хуков — рантайм-инвариант.
  3. Сначала поднимать неминифицированный dev 5180 (понятная ошибка TDZ с именем переменной),
     потом сверять с минифицированным стеком прода.
  4. Несколько агентов правят один `App.tsx` — координировать вставки (узкая зона вставки,
     перечитывать файл перед правкой) и проверять прод сразу после каждой пересборки: белый
     экран — блокер (P0), откат/фикс — немедленно, до продолжения приёмки.

## Изменённые и добавленные файлы (основное)

- Бэкенд: `crates/sc-cli/src/server.rs`, `crates/sc-store/src/{lib.rs,library.rs,catalog.rs}`,
  `crates/sc-subtitles/src/parser.rs`, `crates/sc-metadata/src/{provider.rs,tmdb.rs,lib.rs}`
  и др. по task-5; новые `crates/sc-cli/src/remote.rs` (~100 КБ, LAN-пульт task-37) и
  `crates/sc-cli/src/remote_page.html` (страница пульта); `discover/search` и `added_at`/`POST
  /api/progress/{item_id}` — в `server.rs`, `sc-metadata`.
- Фронтенд: `ui/src/App.tsx`, `ui/src/views/{HomeView,BrowseView,DetailView}.tsx`,
  `ui/src/components/{Cards,Rail,QuickLook,Bits,Onboarding,WatchProviders,ShortcutsHelp,MatchDialog}.tsx`,
  `ui/src/{index,gallery,redesign,responsive,settings,player,search-a11y,ux-tail}.css`,
  `ui/src/{motion,settingsPrefs,searchA11y,titleHints,useDelayedFlag}.ts`, `ui/tsconfig.json`,
  пересобранный `ui/dist/index.html`.
- Документация и артефакты: `README.md` (обновлён), этот файл, отчёты и скрипты в
  `ui/showcase/design-review/**` (новые: `backend/report-lan.md`, `qa-player/report.md`,
  `qa-visual/report.md`, `player/report.md`, `settings/report.md`, `search-a11y/report.md`,
  `motion/report.md` §11.6–11.14, `ux/verify.md` §12–15), `ui/showcase/real-audit/demo-media/seed_legal_library.py`,
  `docs/architecture-frontend.md`, `docs/plugins-architecture.md`, `docs/sources-engine.md`,
  `docs/research/{design,features,player,sources}-2026.md`.
- База: `data/superpupercinema.db` — сид демо-библиотеки отменён (54 тайтла / 0 файлов), но
  **обогащение TMDB выполнено** (54 matched, 666 эпизодов); бэкапы
  `data\superpupercinema.db.bak-20261222-145223` (до обогащения),
  `…-1556-pre-enrich` (до вечернего обогащения) и `…-1633-postcrash` (после краха 16:08–16:17).

## 10. Волна 17:05–17:59: watchlist/оценки, умные полки, mood, коллекции и теги, трейлеры/актёры, типы субтитров, плагины и онлайн-источники, детский режим, LAN-пульт-фронт, фиксы task-33b/59/16б; финальные сборки

Состояние на 22.12.2026, **18:17** (финальные сборки; история пересборок — в §10.7). **Бэкенд:**
`target\debug\sc.exe` — **финальная 18:17:09, 23 339 520 Б**; `:8788`/`:8794` перезапущены в
18:17:11 (фронт не менялся — 17:59:22, 1 248 208 Б). В пересборке 18:17:09 — **инвалидация кэша
каталога сразу после `/api/library/scan`** (`library_scan` вызывает `titles_changed`): новый тайтл
виден в `/api/catalog`/`bootstrap` сразу, а не через ~60 с/после перезапуска. Предыдущая сборка —
17:55:58 (23 339 520 Б, allowlist Archive). Промежуточные: 17:23:32 (23 292 416 Б, волна 3),
17:44:10 (23 324 160 Б, та же волна + починка mojibake в ответах плагинов/источников, перезапуск
17:44:46) и 17:55:27. В 17:55:58 — allowlist Archive в `sc-source-engine` (`resolve` только для item
из выдачи провайдера: 22 разрешённых пункта, вне списка → 404 `no_candidate`). **Фронт:** `ui/dist/index.html` —
**финальная 17:59:22, 1 248 208 Б** (gzip 436.66 kB), `:8788` отдаёт её побайтно (sha256 сверен
в 18:01; маркеры: `/api/watchlist` 2, `/api/home/rails` 1, `/api/mood/pick` 1, `/api/collections` 7,
`/api/plugins` 8, `/api/sources/search` 3, `/api/titles/…/media` 1, `/api/people/` 1,
`/api/remote/status` 1, `polish-skip-intro` 6, `kadr:collections-changed` 3, `added_at` 13).
Предшественники: 17:39:48 (1 244 747 Б, gzip 435.89 kB — первый задеплоенный бандл волны),
17:51:00 (1 247 193 Б), 17:55:27 (промежуточная). В финале — фикс фокуса клавиатуры звёзд оценки
(`WatchlistUi`) и фикс свежести коллекций (`kadr:collections-changed` + refetch по focus).
`App.tsx` в исходниках ~7600 строк (17:41). Схема БД — `user_version 3`. Каталог — 54 тайтла, 0 файлов, все 54 с TMDB
(666 эпизодов). Источники фактов: `crates/sc-plugin-host/report.md`,
`crates/sc-source-engine/report.md`, `qa-player/report.md` часть V (V-1…V-8),
`backend/report-lan.md` §7, `polish/report.md`, `ux-tail/report.md`, `player/report.md`,
`docs/adr/0002-plugin-provenance-trust.md`, `docs/adr/0003-watch-availability-contract.md`,
`docs/research/sources-review.md`, `docs/research/youtube-official-channels.md`, живой `:8788`
и чтение `crates/sc-cli/src/{server,collections_api,mood_api,watchlist_api,rails_api,trailers_api,plugins_api,sources_api,subtitles_api}.rs`.

### 10.1 Бэкенд: новые HTTP-модули (сборки 17:23:32, 17:44:10; allowlist Archive — 17:55:58; финальная 18:17:09 — §10.7)

Все маршруты смонтированы в `build_app` (`server.rs`): `.merge(collections_api::routes())`,
`.merge(mood_api::routes())`, `.merge(watchlist_api::routes())`, `.merge(plugins_api::router())`,
`.merge(sources_api::router(sources_state))`; `rails_api::home_rails`, `trailers_api::title_media|
person_detail`, `subtitles_api::search_subtitle_track` — прямыми `.route(...)`. Наследуют
loopback-`origin_guard` (POST/PUT/PATCH/DELETE с чужим `Origin` → 403), лимит тела 64 КБ
(`/api/import` — 2 МБ). Ошибки — JSON `{error}` или `{ok:false, error, reason}`.

- **Watchlist и личные оценки (`watchlist_api.rs`, task-60/F1, 17:11–17:13).**
  `GET /api/watchlist` → `{items:[{title_id, added_at, title?, rating?, watched?}], ids, total}`
  (порядок `added_at DESC`; для «осиротевших» строк `title:null`); `PUT /api/watchlist/{title_id}`
  идемпотентно добавляет (повтор сохраняет исходный `added_at`) → `{ok, entry, title_id, added_at,
  in_watchlist:true}`, неизвестный тайтл → 404; `DELETE` идемпотентно → `{ok, removed, title_id,
  in_watchlist:false}`, не трогает избранное/оценки/прогресс. Оценки: `GET /api/ratings` →
  `{items:[{title_id, rating, watched, updated_at}], total}`; `GET /api/ratings/{title_id}` →
  строка или null-поля; `PUT` — частичный upsert `{rating?: 1..10|null, watched?: bool}`
  (вне диапазона/неверный тип → 422, неизвестный тайтл → 404, идемпотентно); `DELETE` →
  `{ok, removed}`. Хранение — таблицы `watchlist`, `personal_rating` (миграция v3);
  `watchlist_http_tests.rs` покрывает HTTP-контракт. Бэкап: `GET /api/export` теперь
  `schema:"kadr.backup.v2"` (строгое надмножество v1: `+watchlist, +personal_ratings`), `POST
  /api/import` принимает v1 и v2, старые файлы без новых ключей — как раньше; личные списки
  восстанавливаются атомарно с остальными данными (`export_personal`/`prepare_personal_import`,
  лимит 5000 записей на список).
- **Умные полки (`rails_api.rs` + `sc_core::build_smart_rails`, task-61/F2, 17:14).**
  `GET /api/home/rails` → `{ok:true, rails:[{id, items[]}], generated_at}` — чисто локальная
  эвристика над прогрессом, эпизодами, тайтлами и локальной библиотекой, без сети. Возможные
  `id`: `next_up` («Следующая серия»), `finish` («Досмотреть»), `start` («Начать» — сериалы
  локальной библиотеки по свежести файлов), `revisit` («Пересмотреть» после
  `SMART_RAIL_REVISIT_AFTER_DAYS`). Пустые полки не отдаются; на живой БД (54 метатайтла, 0 файлов,
  5 записей прогресса) — `rails:[{id:"next_up", items:3}]`. Элемент: `title_id, title, kind,
  year, poster, backdrop, rating, action, episode?, progress?, remaining_min?, updated_at,
  name_en?`. `/api/bootstrap.continue` и `/api/progress/continue` не изменены.
- **Mood (`mood_api.rs`, task-64/F5, 17:24).** Полностью локальная эвристика без AI и сети:
  фиксированная таблица «настроение → жанры TMDB» + компания + длительность + рейтинг +
  разносортица по `getrandom`-соли. `POST /api/mood/pick {mood?, duration_max_min?, with_whom?,
  include_watched?, exclude?}`: `mood` ∈ `лёгкое|серьёзное|страшное|смешное|романтика|научная
  фантастика` (+англ. алиасы и синонимы), `with_whom` ∈ `один|вдвоём|семья` (для «вдвоём»/«семья»
  исключаются ужасы/триллер/криминал/боевик/военное), `duration_max_min` 15..600,
  `include_watched` по умолчанию false (просмотренные `watched` исключаются), `exclude` — id.
  Ответ 200: `{ok, mood, with_whom, duration_max_min, candidates, items, total, matched,
  relaxed[], message}`; до 5 кандидатов `{title_id, reason, why, score, title}`; `relaxed` —
  какие критерии пришлось ослабить, с человекочитаемым `message`; неизвестные значения → 400
  с русским текстом. `POST /api/mood/random {exclude?, favorites_only?}` (пустое тело — `{}`):
  `{ok, title_id, title, item, reset, message}` — случайный тайтл без немедленных повторов
  (клиент передаёт `exclude`); когда все показаны — `reset:true` и круг начинается заново;
  пустая библиотека/избранное → `title:null` + подсказка. Проверено вживую: `pick` с
  `{"mood":"страшное","with_whom":"вдвоём","duration_max_min":200}` → `total:4, matched:4,
  relaxed:[]`; `random` → тайтл. (На dev `:8793` со старым бинарём 17:01 эти маршруты → 405.)
- **Коллекции и теги (`collections_api.rs` + `sc_store::collections`, task-63/F4, 17:09–17:22).**
  `GET /api/collections` → `{ok, collections:[{id, name, description?, title_ids[], count,
  created_at, updated_at}], total}`; `POST {name, description?}` → 201 `{ok, collection}` (без
  `name` → 400); `GET /api/collections/{id}` → `{ok, collection, items:[полные Title],
  missing_ids[]}`; `PATCH {name?, description?}` (`description:null` очищает, отсутствие ключа —
  не меняет); `DELETE` → `{ok, deleted}`; `PUT /api/collections/{id}/items/{title_id}` →
  `{ok, added, collection}`; `DELETE …/items/{title_id}` → `{ok, removed, collection}`.
  Теги: `GET /api/tags` → `{ok, tags:[{…, count}]}`; `GET /api/titles/{id}/tags` → `{ok,
  title_id, tags}` (404 неизвестный тайтл); `PUT {tags:["семья","Новый год"]}` — полная замена,
  нормализация trim+lower, новые создаются; не массив строк → 400. Нечисловой/неизвестный id
  коллекции → 404 `collection '<id>' not found`. Ошибки стора: NotFound → 404, InvalidInput → 422.
  Коллекции и теги экспортируются в `kadr.backup.v2` аддитивными полями `collections`, `tags`,
  `title_tags`; старые бэкапы без них импортируются, старые читатели новых полей не видят.
- **Трейлеры, кадры, персоны (`trailers_api.rs`, task-62/F3, 17:15).**
  `GET /api/titles/{id}/media` → `{ok:true, available, provider:"tmdb"|null, reason, trailer,
  videos:[{key, site, type, name, official, language, published_at}], images:{backdrops, posters},
  cast:[{name, character, tmdb_id}]}`. Ничего не персистится: TMDB-запрос `videos,images`
  (для персоны — `combined_credits`), кэш в памяти `DiscoveryCache` (медиа — 10 мин, персона —
  7 дней). Лучший трейлер выбирается на сервере: официальный YouTube `Trailer`, язык ru/en →
  другой из ru/en → без языка; если официального нет — лучший неофициальный ru/en с
  `official:false`; видео другого типа и прочий шум отбрасываются. Проблемы провайдера → 200
  `available:false` + `reason` (`demo_mode`, `missing_credential`, `not_matched`,
  `provider_error`…), как у `watch-providers`; 404 — неизвестный тайтл. `GET /api/people/{id}` →
  `{ok, available, provider, reason, tmdb_id, name, biography, profile, filmography:[{tmdb_id,
  kind, title, year, character, poster, rating, library_title_id}], in_library, attribution}`;
  `invalid`/нулевой id → 400, ненайденный → 200 `available:false, reason:"not_found"`;
  `in_library` пересчитывается на каждый ответ (совпадение по TMDB id/имени в составе).
  Вживую: «Во все тяжкие» — трейлер `5syIzEKuef0`, 4 видео, 8+8 кадров; «Матрица»
  (`local-title:984f4ee721cf17e5`) — 11 видео, 8+8; `/api/people/6384` — Киану Ривз, 50 работ,
  2 в библиотеке.
- **Типы субтитров и поиск по дорожке (`sc-subtitles::classify_subtitle_type`, `search_cues`;
  `subtitles_api.rs`, 17:13–17:14).** В списке `GET /api/play/{source_id}/subtitles` у каждой
  дорожки (и sidecar, и `cached:<hash>`) появились `type` ∈ `subtitles` (обычные), `captions` (SDH/CC — субтитры для слабослышащих),
  `descriptions` (AD — аудиодескрипция/тифлокомментарий), а также `sdh`; бейдж `SDH`/`CC`/`AD`. Классификатор
  консервативный: английские флаги — отдельными токенами (`cc`, `sdh`, `ad`) или полными фразами,
  русские — по меткам «для слабослышащих», «тифлокомментарий» и т.п.; имя фильма вроде «Success»
  не превращается в captions (для sidecar анализируется только суффикс после основы видео и,
  опционально, имя родительской папки). Новый маршрут `GET /api/play/{source_id}/subtitles/
  {track_id}/search?q=&limit=` — зеркало локального поиска `TranscriptPanel` на сервере
  (регистронезависимо, `ё→е`, пробелы схлопываются): 200 `{source_id, track_id, q, total,
  items:[{start_ms, end_ms, text}]}`; `q` > 200 символов → 400, `limit` по умолчанию 100, максимум
  500; 404 — неизвестный source/track, 422 — битая/нечитаемая дорожка. Удалённый OpenSubtitles
  поиск/скачивание — по-прежнему opt-in (`SC_OPENSUBTITLES_KEY`), без UI.
- **Плагины (`plugins_api.rs` + `sc-plugin-host`, task-50, 17:17–17:18).**
  `GET /api/plugins` → `{ok:true, plugins:[PluginSummary], count, scannedAt}`; `PluginSummary`:
  `id, name, version, apiVersion, schemaVersion, runtime, kinds[], capabilities[], enabled, valid,
  state, health, healthCheckedAt, description, homepage, license, icon, permissions{…}`. В список
  попадают и невалидные пакеты (`valid:false, state:"invalid"`). `POST /api/plugins/rescan` →
  `{ok, added[], total, …}`; `GET /api/plugins/{id}` → `{ok:true, plugin:{…, manifest:{…}}}`;
  `POST /api/plugins/{id}/enable|disable` (без тела, идемпотентно) → `{ok, changed, state, health,
  …}` — состояние пишется в `state.json`; enable невалидного/карантинного → 409 `invalid_plugin`,
  неизвестный → 404 `not_found`, внутренние → 500; `GET /api/plugins/{id}/logs` → `{ok, count,
  capacity:200, records:[{ts, level, message}]}`; `POST /api/plugins/{id}/health` — заглушка MVP:
  включённый валидный → `ok`, выключенный/невалидный → `unknown` (реальной сетевой проверки нет).
  `sc-plugin-host`: строгий парсер `kadr.plugin.json` v2 (`schema_version: 2`,
  `deny_unknown_fields` на всех узлах, `PluginId`-валидация, строгий semver 2.0.0); политика —
  `script/exec/drm/torrent/p2p/filesystem/eval` в capability (в т.ч. `x.drm`), одноимённые
  JSON-ключи на любой глубине и URL-схемы `magnet:`/`torrent:` — hard parse error; хосты
  проверяются по allowlist. `PluginManager::new(root)` / `from_env` / `for_tests`; сканируются
  `SC_PLUGINS_DIR` (если задан — только он), иначе `<data_dir>/plugins` и `./plugins` (cwd).
  `RingLog`: кольцо 200 записей + файл `<root>/logs/<id>.log` (JSONL, ≤ 64 КиБ, при переполнении
  атомарная перезапись хвостом). Без исполнения кода, без WASM/sidecar, без реестра по URL,
  подписей, установки/удаления в MVP. `sc-plugins` аддитивно расширен v1.1 (`url_template`,
  `url_select`, `file_name_pointer`, `width_pointer`).
- **Онлайн-источники (`sources_api.rs` + `sc-source-engine`, task-51/F0, 17:11–17:17).**
  `GET /api/sources/providers` → `{ok:true, available, providers:[{id, name, version,
  capabilities[], hosts[]}], reason, maxItemsPerProvider:8}`; при пустом списке включённых —
  `available:false, reason:"no_enabled_sources", providers:[]`. `POST /api/sources/search
  {q, page?, kind?}` (q — строка ≤ 200 символов; отсутствует/не строка → 400 `bad_request`;
  пустой/пробельный → 200 `{ok:true, candidates:[], took_ms:0}` без обращения к провайдерам) →
  200 `{ok:true, candidates:[{id, provider, item_id, title, protocol(hls|dash|mp4|webm|other),
  quality{height,width,bitrate_kbps,video_codec,codec,hdr,audio_langs,audio_languages,…}, score,
  playable, expires_at, providers?/year?/subtitle?/poster?}], took_ms, cached, available,
  failures?[], cancelled?}`. `POST /api/sources/resolve {pluginId|plugin_id|provider?, itemId|
  item_id, candidate_id?}` → 200 `{ok:true, playUrl, protocol, pluginId, candidate_id, headers,
  direct:true, hls_js, startLevel, candidates:[…], took_ms}`; ошибки `{ok:false, error, reason}`:
  400 `bad_request`, 404 `plugin_not_found`/`item_not_found`/`no_candidate`/`candidate_not_found`,
  422 `policy_violation`/`host_not_allowed`, 504 `timeout`, 502 `upstream_error`, 403
  `forbidden`. `GET /api/sources/metrics` → `{ok, searches, candidates, errors, avg_ms,
  cache_hits, resolves, policy_rejections, playback:{sessions, max_sessions, starts,
  startup_ms{avg,p50,p95}, rebuffer_ratio{avg}, avg_bitrate…}}`; `POST /api/sources/metrics`
  `{provider?, candidate_id?, startup_ms?, ttfb_ms?, rebuffer_ratio?, avg_bitrate_kbps?,
  switch_count?, playtime_ms?, events?}` → `{ok, stored, sessions}`, хранение —
  `data/playback-metrics.json` (≤ 100 сессий, ≤ 64 событий на сессию, секреты не пишутся).
  `sc-source-engine`: `SourceProvider` trait (`descriptor, search, resolve, health, resolve_id`)
  с `CallCtx` (дедлайн + `CancellationToken`); `DeclarativeProvider` поверх манифестов v1/v1.1;
  `Hub` (`JoinSet`, `tokio::select!`, бюджеты 2500/6000/4000/5000/1500 мс, first-candidate,
  кэш, нормализация); `Policy::validate` — только http/https, без учётных данных в URL,
  allowlist хостов плагина ∪ глобальный (`GLOBAL_ALLOWLIST`: archive.org, CDN-хосты публичных
  образцов и т.п.), `SC_SOURCES_DEV_LOOPBACK=1` — только для dev; `scorer::score_candidate`
  (0.40*speed + 0.35*quality + 0.10*health + 0.10*pref + 0.05*ttfb_pen, ×freshness);
  `registry` читает папки (`SC_PLUGINS_DIR` или `<data_dir>/plugins` + `./plugins`) и `state.json`
  plugin-host (`enabled && !quarantined`). Prober/TTFB/throughput — заглушка, hls.js — только
  подсказка `hls_js`, прокси/prefetch — F1–F2. Живой прогон автора (порт 8811, Archive v2 на
  реальном archive.org): поиск «cuckoo bird» → `the-cuckoo-bird-1939`, mp4 480/640, `audio_langs
  ["eng"]`, `took_ms` 428; resolve → `https://archive.org/download/the-cuckoo-bird-1939/The%20
  Cuckoo%20Bird%20%281939%29.mp4`; HLS-фикстура через v1-манифест → `hls`, 1080, `score:0.93`;
  `POST /api/sources/metrics` → `{ok:true, stored:1, sessions:1}`.
- **Проверки новых крейтов.** `cargo test -p sc-plugin-host -p sc-plugins --offline` → **30
  passed** (sc-plugin-host: unit 6 + `tests/manager.rs` 15; sc-plugins: unit 5 + `tests/
  action_extensions.rs` 3 + doctest 1); `cargo test -p sc-source-engine --offline` → **51 тест,
  0 failed** (lib 20, `tests/hub.rs`, `tests/scorer_and_policy.rs`, `tests/declarative_http.rs`);
  `cargo check -p sc-cli` → exit 0. Полный `cargo test --workspace` на сборке 17:44:10 в
  документах не зафиксирован; последний зафиксированный полный прогон workspace — **237 passed**
  (17:01:17, `report-lan.md` §7, до появления этих крейтов). Тесты `plugins_api::tests` в
  `sc-cli` написаны, но отдельный `cargo test -p sc-cli` на 17:30 не запускался (крейт правили
  несколько агентов) — проверено живым прогоном на 8810/8811 и на `:8788`. Это промежуточные
  числа волны; **финальные** (после allowlist Archive, сборка 17:55:58) — в §10.7: sc-cli 106,
  sc-plugin-host 22, sc-plugins 8, sc-source-engine 54, sc-store 14, sc-metadata 23, sc-subtitles 37.

### 10.2 Живой `:8788` (17:45; финальные проверки — §10.7): плагины и источники включены вручную

- `/api/plugins` → `count:4`: `org.kadr.archive-public-domain` — `enabled:true, valid:true,
  state:"enabled", health:"ok"` (включён вручную через «Плагины»/`POST /api/plugins/{id}/enable`;
  **по умолчанию все плагины disabled**); `org.kadr.iptv-public` — `invalid` (пустая папка без
  `kadr.plugin.json`); `org.kadr.youtube-official` и `org.kadr.watch-availability` — `invalid`
  (`неподдерживаемая schema_version 3 (хост понимает 1 и 2)`; это новые манифесты с
  `kinds:["embed"]`/`["availability"]` и capabilities `embed`/`availability.query`, которые
  хост v1/v2 пока не читает — ADR 0002/0003, ресёрчи `youtube-official-channels.md`,
  `sources-review.md`). `_registry/` — метаданные реестра, не плагин.
- `/api/sources/providers` → `available:true, reason:null`, один провайдер
  `org.kadr.archive-public-domain` («Internet Archive — общественное достояние (KADR)», v1.0.0,
  `capabilities:["catalog","search","stream"]`, maxItemsPerProvider 8). Пока плагин выключен —
  `available:false, reason:"no_enabled_sources"`, `providers:[]`.
- Цепочка (проверка лида): `POST /api/sources/search {"q":"cuckoo"}` → `The Cuckoo Bird (1939)`,
  mp4 640×480, `took_ms` ≈ 958; `POST /api/sources/resolve` → `archive.org/download/.../
  The Cuckoo Bird (1939).mp4`; CDN отвечает 206 `video/mp4`.
- **Исправление mojibake (17:44:10):** в сборке 17:23:32/17:31:48 описания и сообщения плагинов
  в `/api/plugins` приходили с битой кодировкой (UTF-8, прочитанный как cp1251); в 17:44:10
  пересобрано и перезапущено — ответы в UTF-8.
- **Финальный allowlist Archive (17:55:58, `sc-source-engine`, тест 54 = 53 + 1):** `resolve`
  у DeclarativeProvider/Archive отдаёт поток только для `item_id` из выдачи провайдера — 22
  разрешённых пункта курации; запрос по любому другому id → **404 `no_candidate`** (раньше
  ограничение было только на стороне row-запроса манифеста; теперь и в движке). После перезапуска
  17:59:27–30 на `:8788` проверено: `/api/plugins` → 4 (archive enabled/valid, три invalid),
  `/api/sources/providers` → `available:true` / 1 провайдер, `/api/watchlist` → 0, `/api/ratings`
  → 0, `/api/collections` → 0, `/api/tags` → 0, `/api/favorites` → 3, `/api/home/rails` →
  `next_up(3)`, `/api/health` → `ok:true`, 54/0, `remote.enabled:false`. **Онлайн-плеер Archive
  играет (живая проверка на финале):** `currentTime` 0 → **10.1 с**, `duration` **305 с**.
- **Фикс кэша каталога после скана (18:17:09, `library_scan`).** Раньше `titles_changed`
  вызывался только при мутации метаданных, поэтому после `POST /api/library/scan` новый тайтл
  оказывался в SQLite, но `/api/catalog`/`bootstrap` отдавали его только через ~60 с (TTL кэша)
  или после перезапуска процесса (наблюдение QA, V-1). Теперь `library_scan` инвалидирует кэш
  каталога сразу после скана — **новый тайтл виден сразу**. Фронт не менялся (17:59:22).
- Политика: только легальные источники и официальные API (Internet Archive — общественное
  достояние, YouTube official embed, IPTV-плейлисты пользователя), без торрентов/magnet/P2P/DRM.

### 10.3 Фронтенд (задеплоен 17:39:48, 1 244 747 Б, gzip 435.89 kB; пересборки 17:51:00 и 17:55:27 — промежуточные, финальная 17:59:22 — §10.7)

- **Плагины (`#/plugins`, 6-й пункт nav, `PluginsView.tsx` + `plugins-api.ts`, 17:20–17:29).**
  Экран со списком плагинов из `GET /api/plugins`: карточка (id, имя, версия, виды, capabilities,
  состояние — `enabled`/`disabled`/`invalid`, health, описание, права), кнопки «Включить»/
  «Выключить» (`POST /api/plugins/{id}/enable|disable`), «Проверить» (`…/health`), просмотр
  логов (`…/logs`), «Пересканировать» (`POST /api/plugins/rescan`); у невалидных — текст ошибки
  (например, «schema_version 3 не поддерживается»). Вкладка/панель «Онлайн-источники» в деталке
  (`SourcesPanel.tsx`, ~1050 строк, 17:29): `GET /api/sources/providers` → если `available:false`
  («Источников пока нет / включите плагин»), иначе `POST /api/sources/search` → список
  кандидатов (название, провайдер, протокол, качество/высота, `score`, язык) → «Смотреть» →
  `POST /api/sources/resolve` → прямой MP4/WebM в текущем `<video>`; предупреждение для HLS/DASH
  (плеер-подсказка `hls_js`, без hls.js). Метрики — `POST /api/sources/metrics` по событиям
  воспроизведения, диагностика `PlaybackDiagnostics`. На 17:39:48 в бандле есть `/api/plugins`
  (8 вхождений), `/api/plugins/rescan`, `/api/sources/search` (3), `/api/sources/resolve`.
- **Watchlist и оценки (`WatchlistUi.tsx`, `WatchlistShelf.tsx`, `Watchlist.tsx`, `watchlist.css`,
  17:25–17:38).** В «Моё» — 4-я вкладка «Смотреть позже» (полка `added_at DESC`, карточки с
  кнопкой удаления; пустое состояние «В „Смотреть позже“ пока пусто» → «Перейти к фильмам»);
  на карточках/деталке — «Смотреть позже» (toggle → `PUT/DELETE /api/watchlist/{id}`), «Ваша
  оценка от 1 до 10» (`PUT /api/ratings/{id} {rating}`), «Смотрел» (`{watched:true}`), «Сбросить
  вашу оценку»; оптимистичные обновления с откатом при ошибке; `rating`/`watched` из
  `GET /api/watchlist` и `/api/bootstrap`. Полка подгружает тайтлы вне bootstrap-среза поштучно.
- **Умные полки (`Rails.tsx`, `rails.css`, 17:27–17:28).** На Главной под hero — полки
  `SmartRails` из `GET /api/home/rails`: «Продолжить/Следующая серия» (`next_up`), «Досмотреть»
  (`finish`), «Начать» (`start`), «Пересмотреть» (`revisit`); карточка `RailShelfCard` с
  прогрессом/остатком (`remainingPhrase`), кодом эпизода (`episodeCode`), действием
  («Смотреть серию»/«Продолжить»). Пустой ответ → полок нет.
- **Mood (`MoodPicker.tsx`~614 строк, 17:26).** `MoodDialog` открывается с Главной: 6 настроений
  (лёгкое/серьёзное/страшное/смешное/романтика/научная фантастика), компания (один/вдвоём/семья),
  длительность (до 60/90/120/150/180+ мин); `POST /api/mood/pick` → до 5 карточек с причиной
  (`reason`, `why`) и предупреждением `relaxed`/`message`; «Случайный фильм» → `POST
  /api/mood/random {exclude}` (повторное нажатие исключает показанные), `favorites_only` — по
  избранному; пустая библиотека → сообщение сервера.
- **Коллекции и теги (`CollectionsPanel.tsx`, `CollectionsDetail.tsx`, `collectionsApi.ts`,
  `collections.css`, 17:21–17:25).** «Свои полки» в «Моё»: список коллекций (`GET
  /api/collections`), создание/переименование/удаление (`POST/PATCH/DELETE`), просмотр состава
  (`GET /api/collections/{id}` → `items`), удаление тайтла из коллекции; в деталке —
  `AddToCollectionButton` (добавить/убрать через `PUT/DELETE /api/collections/{id}/items/{title_id}`)
  и `TitleTagsBlock` (`GET/PUT /api/titles/{id}/tags`, справочник `GET /api/tags`).
- **Трейлеры, кадры, актёры (`TrailerModal.tsx`, `TrailerGallery.tsx`, `TrailerMedia.ts`,
  `PeopleSheet.tsx`, `trailers.css`, 17:15–17:27).** В деталке — кнопка «Трейлер» → модалка с
  YouTube-embed `https://www.youtube.com/embed/{key}` и ссылкой «Открыть на YouTube»; галерея
  кадров/постеров (`GET /api/titles/{id}/media`, клавиши `←/→`, `Esc`); имена актёров в составе
  кликабельны → `PeopleSheet` (`GET /api/people/{tmdb_id}`): фото, биография, фильмография с
  отметкой «в библиотеке» (`in_library`/`library_title_id`) и быстрым переходом к локальному
  тайтлу; ошибки — человекочитаемо («В демо-режиме фильмография недоступна», «Человек не найден
  в TMDB», «Тайтл не привязан к TMDB»).
- **Детский режим (`KidsPinDialog.tsx`, `KidsModeBlocked.tsx`, `KidsSettingsSection.tsx`,
  `kidsPolicy.ts`, `kids.css`, 17:10–17:38; task-45).** В настройках — секция «Детский режим»:
  «Только детское» (эвристика по жанрам TMDB: запрещённые `horror/thriller/crime/action/war/
  drama/…` и обязательные «якорные» `animation/family/adventure/comedy/…`), включение/смена/
  сброс PIN родителя из 4 цифр; настройки — в `localStorage` с хэшем и солью (`hashPin`,
  `newSalt`), а не на сервере. При включённом режиме недоступные разделы/фильтры блокируются
  (`KidsModeBlocked`: «ДЕТСКИЙ РЕЖИМ · Недоступно в детском режиме»), выход — по PIN. Это
  фильтр-эвристика, не возрастные рейтинги/сертификаты.
- **LAN-пульт: фронт хоста (`RemotePairing.tsx`, `remote.ts`, 17:05–17:09; подтверждено на QA).**
  В футере дровера — кнопка «Пульт» (`.kadr-drawer-remote`, «Пульт в телефоне», точка-индикатор
  при включённом remote) → модалка `.remote-panel`: статус (`GET /api/remote/status`), при
  enabled — «Подключить телефон» → `POST /api/remote/pairing/start` → код из 6 цифр + `pair_url`
  (`http://<LAN-IP>:<порт>/remote`), список привязанных устройств с «Отвязать» (`POST
  /api/remote/devices/{id}/revoke`) и «Отвязать все»; при `enabled:false` — «Пульт выключен на
  сервере». `useLanRemoteBridge` в плеере (17:11) публикует `POST /api/remote/state {title,
  subtitle, playing, position, duration}` ~раз в секунду и слушает `GET /api/remote/commands?
  after=seq&wait=true&timeout_ms=20000`, исполняя `play/pause/toggle/seek/seek_by/next/prev/stop`
  на `<video>`; `useRemoteEnabled` — разовый статус. На проде `:8788` remote выключен, поэтому
  панель показывает выключенное состояние. QA (биндж 17:03:32, `SC_REMOTE_ENABLED=1` на
  `:8795`/`:8797`, бандл 17:13:30, `49-lanfront`/`50-lanbridge`/`51-panel-revoke`): привязка
  телефона по коду (страница `/remote`, «KADR — пульт»), синхронизация «Sintel Trailer 0:17/0:52»,
  «Пауза» и «Играть» с телефона меняют `video.paused` на хосте, «+10 с» → `t 19.3 → 30.76`,
  Esc → idle на телефоне, отвязка убирает устройство. Наблюдение QA: в idle клик «Пауза» на
  телефоне ставит команду в очередь — не баг, но кнопки в idle можно дизейблить.
- **Плеер-меню и субтитры (`PlayerParams.tsx`, `SubtitleMenu.tsx`, `subtitleUtils.ts`,
  `TranscriptPanel.tsx`, `player-extras.css`, `subtitles.css`, 17:14–17:28).** `PlayerParams` —
  панель параметров в OSD: «Скорость» (0.5×…2×), «Качество» (для онлайн-источников — по
  `quality.height`/кодеку), «Аудио» (дорожки/язык), «Субтитры» (открывает `SubtitleMenu`).
  `SubtitleMenu` — поповер по кнопке CC: «Выключены» + все играбельные дорожки с подписью языка
  и типа (`RU · SDH`, `EN · CC`, `RU · AD` — «Субтитры для слабослышащих», «Closed captions
  (CC)», «Аудиодескрипция (тифлокомментарий)»), отметка активной, синхронизация «−100 мс»/«+100
  мс»/«Сброс» (удержание ускоряет; диапазон ±5000 мс, значение — в `kadr.prefs.subtitleOffsetMs`
  и `progress.subtitle_offset_ms`, task-69). По умолчанию выбирается первая обычная дорожка
  `subtitles` (не AD и не SDH) с учётом предпочитаемого языка, AD никогда не включается молча.
  `TranscriptPanel` — панель «Текст»: текст всех реплик по текущей дорожке, подсветка текущей
  реплики по `<video>`-часу, поиск по репликам локально (без учёта регистра, `ё = е`).
  `player-extras.css` — стили меню/панели/уведомлений.
- **Пропуск интро (`polish.css` + `App.tsx`, 17:06; task-16б).** Кнопка `#skipIntro`
  («Пропустить интро 1:30», `.polish-skip-intro` в `.polish-osd-row`) — только сериал,
  `skip_intro=true`, `0.5 ≤ pos < 90` и до конца > 5 с; цель — `min(duration, max(pos+5, 90))`;
  после клика — `seek(90)`, `play()`, уведомление «Интро пропущено · 00:01:30» (`role=status`
  `aria-live=polite`, 2.4 с); для источника/серии запоминается (`introSkippedRef`), повторно
  не показывается. QA (бандл 17:30:18, `47-skip-intro-b17_30.stdout.txt`): кнопка видна через
  ~0.6 с, `currentTime` 4.16 → 90.15, `paused:false`, t растёт; при `skip_intro=false` и у
  фильма кнопки нет.
- **«Убрать из Продолжить» (17:06).** Вкладка «Продолжить»: у карточек `.continue-item` кнопка
  `×` «Убрать из Продолжить», а также `Delete` при фокусе на карточке → `DELETE
  /api/progress/{item_id}`; карточка исчезает после успешного удаления, прогресс остальных не
  тронут; после `reload` не возвращается (QA: 6/6 PASS, `48-remove-continue-b17_30.stdout.txt`).
- **Прочее в бандле 17:39:48 (перешло в финальный 17:59:22):** `added_at` теперь читается фронтом (13 вхождений; полка «Новое в
  библиотеке»), бейдж «Новинка» (`pcard-fresh`), `MatchDialog`, P7-скелетоны, `kadr-reduced-motion`,
  прежний Motion 2026. В `main.tsx` — 17 CSS-слоёв (добавлены `subtitles`, `polish`,
  `collections`, `rails`, `player-extras`, `kids`, `trailers`, `plugins`, `watchlist`).
  В `ui/src` — новые компоненты (см. `architecture-frontend.md`): `WatchlistUi/Shelf/Watchlist`,
  `PluginsView`, `SourcesPanel`, `Rails`, `MoodPicker`, `CollectionsPanel`, `CollectionsDetail`,
  `TrailerModal`, `TrailerGallery`, `TrailerMedia`, `PeopleSheet`, `KidsPinDialog`,
  `KidsModeBlocked`, `KidsSettingsSection`, `kidsPolicy`, `RemotePairing`, `remote.ts`,
  `PlayerParams`, `SubtitleMenu`, `subtitleUtils`, `TranscriptPanel`, `plugins-api.ts`,
  `collectionsApi.ts`, слои CSS.

### 10.4 Исправления QA (часть V `qa-player/report.md`, сборки 17:05–17:30)

| Задача | Итог | Доказательство |
| --- | --- | --- |
| task-33(b) холодный deep-link плеера | **ИСПРАВЛЕНО**: 25/25 player-входов (`/player` encoded/raw, `?from=search`, `/play`, `/source`) + 20/20 source/about + 5/5 episodes на бандлах 871725, 879242, 1124157; `#/t/<Матрица>/player` без источника → шит «Выбор источника» с подсказкой | V-2, V-3; `40-url-strip-deeplink-b17_30.stdout.txt`, `40-…log`, `45-wave3-detail.log` |
| task-59 сохранение прогресса | **ИСПРАВЛЕНО**: reload Sintel и SPA-переход Sintel → Esc → Night Broadcast → S01E01 → Esc шлют `PUT /api/progress/<свой item_id>` с корректным `title_id`, без 400/405; фронт использует `fetch PUT keepalive`, не `sendBeacon`; серверный POST-алиас (16:52:28) остаётся | V-4; `45-wave3-detail-b17_30.stdout.txt` |
| task-16б пропуск интро | **РАБОТАЕТ** (см. 10.3) | V-5; `47-skip-intro-b17_30.stdout.txt` |
| «Убрать из Продолжить» | **РАБОТАЕТ**, 6/6 PASS | V-6; `48-remove-continue-b17_30.stdout.txt` |
| LAN-пульт-фронт | **РАБОТАЕТ на QA** (enabled на `:8795`/`:8797`): привязка, синхронизация, пауза/играть/+10 с с телефона, Esc → idle, отвязка; на проде выключен | V-7; `49-lanfront.stdout.txt`, `50-lanbridge.stdout.txt`, `51-panel-revoke.stdout.txt` |
| task-78 (backend 17:01) | 405 + `Allow` на LAN-точках, 400 на неверных типах `/api/remote/state`, `total = items.length`, `timeout_ms` клампится к 30000, pairing после рестарта чист — подтверждено/исправлено | IV-4; `qa-lan4.stdout.txt` |
| task-31/30/32/29/33(a)/39, настройки/шорткаты/WatchProviders/оффлайн | подтверждены ранее, без регрессий в проверенных сценариях | `qa-player/report.md` части II–III |
| Онлайн-плеер Archive (живая проверка лида на финале 17:55:58/17:59:22) | **ИГРАЕТ**: включённый `org.kadr.archive-public-domain` → `search {"q":"cuckoo"}` → `resolve` → прямой mp4 в `<video>`: `currentTime` 0 → **10.1 с**, `duration` **305 с** | сводка лида 18:01; §10.7 |

Наблюдение QA (V-1): после `POST /api/library/scan` новый тайтл появился в SQLite, но
`/api/catalog` и `/api/bootstrap` отдавали его только после перезапуска процесса (~60 с) —
кэш каталога в памяти, а `titles_changed` вызывался только при мутации метаданных.
**Исправлено в сборке 18:17:09:** `library_scan` инвалидирует кэш каталога сразу после скана —
новый тайтл виден сразу.

### 10.5 Что осталось / риски

- **Тесты на финале (после allowlist Archive, сборка 17:55:58; пересборка 18:17:09 — тот же набор):** sc-cli — **106 passed, 0 failed**;
  sc-plugin-host — **22**; sc-plugins — **8**; sc-source-engine — **54** (ранее 53 + 1 тест
  allowlist); sc-store — **14**; sc-metadata — **23**; sc-subtitles — **37**. Сводная цифра
  `cargo test --workspace` в документах не зафиксирована (≈ 323 по сумме известных крейтов с
  учётом неизменённых sc-core/sc-services/sc-sources). Промежуточные числа (17:17–17:44) — в §5.
  `clippy --workspace` после новых крейтов отдельно не перепроверялся (по отчётам авторов: в
  `sc-plugin-host`/`sc-source-engine` предупреждений нет; одно предупреждение
  `sc-core::progress::in_progress`).
- Плагины: `org.kadr.youtube-official` и `org.kadr.watch-availability` (`schema_version 3`,
  embed/availability) хостом не читаются — нужна поддержка v3 или конвертация манифестов;
  `org.kadr.iptv-public` — пустая папка; исполнения кода, WASM/sidecar, реестра по URL, подписей
  и установки/удаления нет. Онлайн-источники: hls.js/DASH-плеер, пробы (TTFB/throughput),
  автовыбор/fallback — F1–F2; `DeclarativeProvider::resolve` не проверяет членство `item_id` в
  курации (ограничение на стороне row-запроса).
- LAN-пульт на проде выключен флагом (`SC_REMOTE_ENABLED=1`) — включение за лидом; привязки в
  памяти (рестарт = перепривязка), QR-рендер на хосте не делается (клиент показывает `pair_url`
  + `code`); экранная клавиатура и QR — в планах.
- OpenSubtitles — только API (opt-in); в UI поиск/скачивание не подключены. Серверные фильтры
  `/api/catalog` UI по-прежнему не использует (фильтрация на клиенте). `App.tsx` вырос до
  ~7600 строк — рефакторинг по `components/architecture-research.md` в планах.
- `GET /api/search` — глобального маршрута нет (404); поиск — `/api/catalog?q=`, кандидаты
  TMDB — `/api/discover/search`.

### 10.6 Изменённые и новые файлы волны

- Бэкенд: новые `crates/sc-plugin-host/{Cargo.toml,src/{lib,manager,manifest_v2,logs}.rs,tests/manager.rs,report.md}`,
  `crates/sc-source-engine/{Cargo.toml,src/{lib,models,provider,policy,scorer,hub,registry,declarative}.rs,tests/{hub,scorer_and_policy,declarative_http}.rs,report.md}`,
  `crates/sc-cli/src/{collections_api,mood_api,watchlist_api,watchlist_http_tests,rails_api,trailers_api,plugins_api,sources_api,subtitles_api}.rs`,
  `crates/sc-cli/src/server.rs` (мердж роутеров, backup v2, typed subtitles), `crates/sc-cli/Cargo.toml`,
  `crates/sc-store/src/{migrations,watchlist,collections,lib}.rs`, `crates/sc-core/src/progress.rs`
  (умные полки), `crates/sc-subtitles/src/{classify,lib}.rs`, `crates/sc-metadata/src/tmdb.rs`
  (`videos/images`, `combined_credits`), `crates/sc-plugins` (v1.1), `Cargo.toml`/`Cargo.lock`.
- Фронтенд: `ui/src/App.tsx`, `ui/src/main.tsx` (17 CSS-слоёв), `ui/src/plugins-api.ts`,
  `ui/src/remote.ts`, `ui/src/components/{Watchlist,WatchlistUi,WatchlistShelf,PluginsView,SourcesPanel,Rails,MoodPicker,CollectionsPanel,CollectionsDetail,TrailerModal,TrailerGallery,TrailerMedia,PeopleSheet,KidsPinDialog,KidsModeBlocked,KidsSettingsSection,kidsPolicy,RemotePairing,PlayerParams,SubtitleMenu,subtitleUtils,TranscriptPanel,collectionsApi}.tsx|ts`,
  `ui/src/views/{HomeView,BrowseView,DetailView}.tsx`, `ui/src/settingsPrefs.ts`,
  CSS `watchlist,plugins,trailers,kids,collections,rails,player-extras,subtitles,polish` + правки
  `redesign.css`, пересобранный `ui/dist/index.html` (финал 17:59:22, 1 248 208 Б; предыдущие — 17:39:48/17:51:00/17:55:27). В финале правились `components/WatchlistUi.tsx` (фокус клавиатуры звёзд оценки), `components/CollectionsPanel.tsx`/`collectionsApi.ts`/`App.tsx` (событие `kadr:collections-changed` + refetch `GET /api/collections` по `focus`/visibility) и `crates/sc-source-engine` (allowlist Archive в `resolve`).
- Документы: `README.md`, `docs/changelog-2026-12-22.md`, `docs/architecture-frontend.md`,
  `docs/plugins-architecture.md`, `docs/sources-engine.md` (обновлены), `docs/adr/0002-plugin-provenance-trust.md`,
  `docs/adr/0003-watch-availability-contract.md`, `docs/research/sources-review.md`,
  `docs/research/youtube-official-channels.md`, `docs/plugins/examples/internet-archive/README.md`,
  `plugins/{org.kadr.archive-public-domain,org.kadr.watch-availability,org.kadr.youtube-official,_registry}/…`.

### 10.7 Финальные сборки (бэкенд 18:17:09 / фронт 17:59:22) и прод-состояние на 18:01–18:17

| Что | Факт |
| --- | --- |
| Бэкенд | `target\debug\sc.exe` — **18:17:09, 23 339 520 Б** (финальная; та же длина), `:8788`/`:8794` перезапущены в 18:17:11 (PID 28780/44916; `/api/health` на 18:17:46 → `ok:true`, 54 тайтла / 0 файлов, `remote.enabled:false`). Пересборка 18:17:09 (фронт не менялся): **`library_scan` инвалидирует кэш каталога сразу после скана** — новый тайтл после `/api/library/scan` виден сразу (раньше `titles_changed` вызывался только при мутации метаданных, и тайтл появлялся в `/api/catalog`/`bootstrap` лишь через ~60 с или после перезапуска). Тесты — тот же набор, что 17:55:58. Предыдущие: **17:55:58, 23 339 520 Б** (allowlist Archive в `sc-source-engine`: `resolve` отдаёт поток только для item из выдачи провайдера — 22 разрешённых пункта; любой другой `itemId` → **404 `no_candidate`**; тест `sc-source-engine` 54 = 53 + 1), 17:23:32 (23 292 416 Б), 17:44:10 (23 324 160 Б, mojibake-фикс), 17:55:27. |
| Фронт | `ui/dist/index.html` — **17:59:22, 1 248 208 Б, gzip 436.66 kB** (финальная), `:8788` отдаёт её побайтно (sha256 сверен 18:01). Промежуточные: 17:39:48 (1 244 747 Б, gzip 435.89 kB), 17:51:00 (1 247 193 Б), **17:55:27**. В финале: **фикс фокуса клавиатуры звёзд оценки** (`WatchlistUi`) и **фикс свежести коллекций** — событие `kadr:collections-changed` (диспатчится `notifyCollectionsChanged` после create/patch/delete/операций с составом) + повторный `GET /api/collections` по `focus` окна (`CollectionsPanel` слушает `kadr:collections-changed` и `focus`), чтобы изменения состава коллекций из деталки сразу отражались в «Моих полках»; в бандле `kadr:collections-changed` ×3. |
| Тесты (финал) | **sc-cli — 106 passed, 0 failed**; **sc-plugin-host — 22**; **sc-plugins — 8**; **sc-source-engine — 54** (ранее 53 + 1); **sc-store — 14**; **sc-metadata — 23**; **sc-subtitles — 37**. Сводная цифра `cargo test --workspace` в документах не зафиксирована (≈ 323 по сумме известных крейтов с учётом неизменённых sc-core/sc-services/sc-sources). |
| Прод-состояние (read-only 18:01) | `:8788` — `/api/health` → `ok:true`, `catalog_titles:54`, `library_files:0`, `metadata.available:true (tmdb)`, `remote:{devices:0, enabled:false, port:null}`, uptime 139 с. `/api/watchlist` → `{ids:[], items:[], total:0}`; `/api/ratings` → `{items:[], total:0}`; `/api/collections` → `{collections:[], ok:true, total:0}`; `/api/tags` → `{ok:true, tags:[]}` — **тестовые записи удалены**; `/api/favorites` → `{ids:[3], items:[3], total:3}`. `/api/plugins` → `count:4`: `org.kadr.archive-public-domain` `enabled:true, valid:true, state:"enabled"`; `org.kadr.iptv-public` (нет манифеста), `org.kadr.youtube-official` и `org.kadr.watch-availability` (`schema_version 3`) — `invalid`. `/api/sources/providers` → `available:true, reason:null`, 1 провайдер (`org.kadr.archive-public-domain`). `/api/home/rails` → `rails:[{id:"next_up", items:3}]`. |
| Онлайн-плеер (живая проверка на финале) | Включённый плагин Archive: `POST /api/sources/search {"q":"cuckoo"}` → кандидат `The Cuckoo Bird (1939)` (mp4 640×480) → `POST /api/sources/resolve` → прямой mp4 в `<video>` — **играет: `currentTime` 0 → 10.1 с, `duration` 305 с**. |

Итог дня: KADR в проде на `:8788` — бэкенд 18:17:09 (фронт 17:59:22); 54 тайтла метакаталога
без локальных файлов, 3 избранных, чистые персональные списки (watchlist/ratings/collections/tags
= 0), 4 плагина (1 включён — Internet Archive, 3 invalid из-за `schema_version 3`/пустой папки),
1 активный онлайн-провайдер (Archive, allowlist 22 пункта), LAN-пульт выключен флагом,
умные полки `next_up(3)`, OpenSubtitles только как opt-in API. Все основные сценарии вечера
(watchlist, оценки, коллекции/теги, полки, mood, трейлеры/кадры/актёры, субтитры и поиск по
репликам, skip-intro, «Убрать из Продолжить», онлайн-плеер Archive, холодный deep-link) — в проде.

## 11. Поздний вечер 18:20–19:00: прокси/HLS/probe (task-53), плагины schema_version 3, календарь премьер (task-65), timeline/trickplay (task-70), закладки + A–B + статистика (task-71), hero-мета (task-73), прогресс-бар карточек (task-74), визуальные правки (task-72/76), VT-shared (task-75), фиксы коллекций и детского PIN-гейта

Состояние на 22.12.2026, **19:41 (финальный деплой итерации: бэкенд 19:33:29 / фронт 19:39:49)**.
**Фронт:** `ui/dist/index.html` — **19:39:49, 1 974 842 Б** (gzip **660.07 kB** по сводке лида;
локальный `gzip -6` даёт 658.36 kB, `gzip -9` — 656.16 kB; `tsc` 0), `:8788` отдаёт его побайтно
(sha256 19:40; served bytes = dist bytes 1 974 842). Это последняя пересборка волны — поверх
19:33:49 (1 970 887 Б, где был закрыт task-87) и 19:27:54 (1 968 410 Б, где появился task-86).
В сборку 19:39:49 вошли: **обновлённый 20-й слой `ui/src/visual.css`** (14 771 Б, 216 строк,
19:37:26 — в сборке 19:27:54/19:33:49 был `visual.css` на 8345 Б, 19:24:36), `main.tsx` (803 Б,
30 строк, 19:36:45), `App.tsx` (447 664 Б, 9029 строк, 19:36:37). Что в бандле 19:39:49
подтверждено поиском по отдаваемому телу (19:39–19:40):
- `visual.css` (task-76): `prefers-reduced-transparency` 3, `prefers-contrast` 3,
  `backdrop-filter:none` 12, `boot-screen` 5, `boot-card` 39, `boot-mark` 4, `boot-scan` 12,
  `scan-error` 9, `.ep-skeleton` 11, `.cal-skel span` 4, `background:#131316` 5,
  `animation:none!important` 14, `tr-backdrop` 6, `menu-select-list` 7, `pcard-tag` 9,
  `srail-badge` 4, `kadr-stats` 51. Состав слоя: 1) `@media (prefers-reduced-transparency: reduce)` —
  без `backdrop-filter` у OSD плеера (`.my-osd*`, `.pe-*`, `.kadr-hud*`, `.kadr-next`,
  `.kadr-subs-menu`, `.kadr-transcript`), у поповеров/модалок (`.tr-backdrop`, `.tr-lb-backdrop`,
  `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.match-layer`, `.ob-layer`, `.remote-layer`,
  `.shortcuts-layer`, `.sheet-layer`, `.menu-select-list`, `.kadr-conn.is-local`, `.cal-note-detail`,
  `.tr-lb-nav`) и у мелких бейджей поверх постеров (`.pcard-tag`, `.tcard-tag`, `.scard-episode`,
  `.srail-badge`, `.srail-pct`, `.srail-playbutton`, `.scard-play`, `.kids-badge`, `.pcard-fresh`,
  `.scard-fresh`, `.kadr-hooks`, `.kadr-stats`, `.kadr-bm`, `.wl-block`) — непрозрачные тёмные
  подложки `rgba(6,6,9,.94)`/`#151519`/`#101014`; 2) `@media (prefers-contrast: more)` — контраст
  подписей и рамок OSD, «Программы вечера» и boot-карточек; 3) **статичные скелетоны**:
  `.ep-skeleton, .cal-skel span { background:#131316 !important; background-image:none !important;
  animation:none !important }` — бесконечный shimmer серий (`kadr-shimmer 1.7s`) и расписания
  (`cal-shimmer 1.3s`) убран, единый язык с `.skel-art`/`.skel-card` (визуальный аудит
  `visual/states-inventory.md`); 4) **boot/recovery-экраны** («Каталог пока пуст», «Бэкенд
  недоступен», «Загружаем кинотеатр»): `.boot-screen` padding 20px, `.boot-card` width 100%
  (не выходит за вьюпорт на 390), `.boot-mark` 22px, заголовок Prata `var(--display-3)`, графит
  `#f5f5f7`/`#c7c7cc` без старой янтарной ауры, `.boot-card button` 46px/r8/13px/600, `.boot-scan`
  (input 46px, focus-visible белая обводка), `.boot-refresh` ≥44px, `.scan-error`/`.scan-ok`;
  на ≤640 `.boot-card` padding 24px 20px 20px, `.boot-scan button` width 100%.
- **Шкала `--display-1..4` (task-72)** — в `ui/src/index.css` (73 039 Б, 2617 строк, 19:21:20; файл
  входил уже в 19:23:12, в 19:39:49 — тот же): `--display-1: clamp(40px, 3.9vw, 60px)` (герой
  главной, H1 деталки), `--display-2: clamp(34px, 3.3vw, 46px)` (заголовки страниц и разделов),
  `--display-3: clamp(23px, 1.95vw, 30px)` (заголовки рядов/шитов, «Фолиант»),
  `--display-4: clamp(18px, 1.05vw, 19px)` (имена «Программы вечера»), `--display-1-ls: -.02em`,
  `--display-2-ls: -.015em`, `--display-3-ls: -.01em`, `--display-4-ls: 0em`,
  `--display-h2: calc(var(--display-2) * .78)`; мобильные ступени теми же токенами: `@media
  (max-width: 980px)` `--display-1: clamp(36px, 5.4vw, 48px)`, `--display-4: 17px`; `≤640px`
  `--display-1: clamp(32px, 8.6vw, 40px)`, `--display-2: clamp(28px, 7.8vw, 34px)`, `--display-4: 16px`;
  `≤380px` `--display-4: 15px`. В бандле 19:39:49: `--display-1` 14, `--display-2` 15, `--display-3` 12,
  `--display-4` 7, `--display-1-ls` 6, `--display-3-ls` 5.
- **task-87 (закрыт, с 19:33:49):** `--pe-next-bottom` 3, `.player .kadr-next` 6, `kadr-next-actions` 6,
  `kadr-next-btn` 16, `kadr-vt-share-back` 2, `kadr-vt-share` 4; **task-86:** «· сегодня» 1,
  «· завтра» 1, `ru-RU` 4, `airing-note` 1, `data-tracked` 1; **hls.js-плеер:** `hls.js` 19 (в
  19:27:54 было 22), «hls.js version 1.7.5» 1, `attachMedia` 13, `loadSource` 13, `recoverMediaError`
  6, `swapAudioCodec` 5, `failover` 14, `abrEwmaDefaultEstimate` 14, `autoLevelCapping` 31,
  `startFragPrefetch` 8, `setManualLevel` 1, `manualLevel` 22, `canPlayType` 1,
  `application/vnd.apple.mpegurl` 1, `getSnapshot` 14; **календарь:** `/api/calendar` 2,
  `/api/calendar/refresh` 1, «Расписание» 2, «Новые серии» 1, `has_new_episode` 2, `/airing` 1,
  `calendar_reminders` 4; **прочее:** `kadr-hooks` 91, `kids-gate` 31, `hero-meta` 26,
  `pcard-progress` 16, `chapter` 45, `progressbar` 5, `trickplay` 11, `/timeline` 1, `/bookmarks` 3,
  `ab-chip`/`kadr-ab` 21, `hlsLevel`/`hlsAuto` 17, `proxyUrl` 10, `bufferAhead` 6,
  `kadr-reduced-motion` 64.
Предыдущие сборки волны: 19:33:49 (1 970 887 Б), 19:27:54 (1 968 410 Б), 19:23:12 (1 963 727 Б),
19:16:58 (1 963 345 Б) и 18:59:05 (1 324 830 Б) — заменены.
**Бэкенд:** `target\debug\sc.exe` — **19:33:29, 25 349 120 Б** (тот же размер, что у 19:17:16;
в финале 19:39:49 не менялся; пересобран с фиксом `hls.rs`: при переписывании `URI="…"` в
`EXT-X-MAP`/`EXT-X-KEY`/`EXT-X-MEDIA`/`EXT-X-I-FRAME-STREAM-INF` заменяется только содержимое
кавычек — хвостовые атрибуты (`,BYTERANGE="719@0"`) остаются отдельными кавычковыми атрибутами и
не приклеиваются к прокси-URL; раньше в URL попадало `p=pluginId,BYTERANGE="…"` → 403
`host_not_allowed`/`fragLoadError`; `crates/sc-source-engine/src/hls.rs` 576 строк / 27 033 Б,
19:33:22, регресс-тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`).
`:8788`/`:8794` подняты заново в **19:39:52** (PID 48204/54464; `/api/health` на 19:39:59 → `ok:true`,
uptime 5 с; на 19:40:38 → `ok:true`, `catalog_titles:54`, `library_files:0`,
`metadata.available:true (tmdb)`, `remote:{devices:0, enabled:false, port:null}`, uptime 47 с).
Бэкенд 19:33:29 = 19:17:16 (волна 18:59:48 + фикс trickplay `sc-services/src/timeline.rs` /
`timeline_api.rs` 19:14:50 + правки `bookmarks.rs` 19:10, `calendar_api.rs`/`server.rs` 19:07,
`enrichment.rs` 19:02) + фикс `hls.rs` 19:33:22.
Схема БД — **`user_version 5`** (`bookmarks` — миграция v4, `airing_schedule` — v5; `bookmarks` 0
строк, `airing_schedule` 18 строк на 19:00). Smoke на волне — ошибок нет (`smoke errors []` по
сводке лида); фронт 19:39:49 — `tsc` 0 по сводке лида. Источники фактов:
`crates/sc-source-engine/report.md` (раздел «task-53»), `crates/sc-source-engine/src/hls.rs`
(тест от 19:33:22), `crates/sc-plugin-host/report.md` §6, `plugins/org.kadr.iptv-public/README.md`,
`docs/research/iptv-allowlist.md`, `ui/showcase/design-review/polish/report.md` (task-74, task-80/81),
`ui/showcase/design-review/collections/report.md` (P3-фиксы 18:37–18:46),
`ui/showcase/design-review/benchmark/hero-meta-task73.md`, `.../benchmark/redesign-log.md`,
`ui/showcase/design-review/player-extras/t87.log` (проверка task-87 на 1440×900 и 390×844, errors []),
`ui/showcase/design-review/ux/verify.md` (дефекты task-86/87 волны 7), `visual/states-inventory.md`
(аудит состояний загрузки), `ui/showcase/design-review/lead/cli-tests-1900c.log`, исходники
`crates/sc-cli/src/{proxy_api,calendar_api,timeline_api,bookmarks_api,sources_api,plugins_api}.rs`,
`crates/sc-services/src/timeline.rs`, `ui/src/{App.tsx,OnlinePlayback.tsx,motion.ts,main.tsx,plugins-api.ts,visual.css,index.css}`,
`ui/src/components/{Calendar,PlayerHooks,PlayerTimeline,KidsSettingsGate,Cards,SourcesPanel}.tsx`,
живой `:8788` (read-only, 19:00–19:04, 19:18, 19:28, 19:34 и 19:40) и поиск маркеров по отдаваемому
`ui/dist/index.html` (19:39–19:41).

### 11.1 Бэкенд: прокси/HLS, пробы, плагины v3, календарь, timeline, закладки

- **Прокси и HLS (`proxy_api.rs` + `sc-source-engine` F2, task-53; 18:09–18:57).**
  `GET/HEAD/OPTIONS /api/proxy?u=<base64url без padding>&sid=<candidate_id>&p=<pluginId>` —
  локальный медиапрокси: `u` — абсолютный upstream-URL, `sid` — id кандидата из `resolve`,
  `p` — pluginId. `resolve` (`sources_api.rs`) регистрирует `ProxySession` для всех кандидатов
  (TTL 30 мин, ≤ 512) и добавляет в ответ `proxyUrl`, `sid`, `direct:bool`,
  `candidates[i].proxyUrl`; для HLS/DASH `playUrl` = прокси-URL (`direct:false`), для MP4/WebM
  `playUrl` остаётся прямым (`direct:true`), `proxyUrl` — для форсированного прокси
  (`SourcesState::with_force_proxy`, в проде false). Каждый запрос: URL проверяется политикой
  хостов сессии (хосты плагина, включая `*.wildcard`, ∪ глобальный allowlist ∪ узкое правило
  `archive.org → dnNNN.{ca,us}.archive.org`), DNS-проверка (private/loopback/link-local/CGNAT
  запрещены), ручной follow редиректов ≤ 5 с перепроверкой каждого хопа; HLS-плейлисты
  переписываются на прокси (варианты, `EXT-X-MEDIA`/`EXT-X-I-FRAME-STREAM-INF` `URI=`,
  `EXT-X-MAP`, `EXT-X-KEY`/`EXT-X-SESSION-KEY` только `NONE`/`AES-128` — ключ тоже через прокси;
  `SAMPLE-AES*`/`WIDEVINE`/неизвестный метод → 422 `policy_violation`, DRM не проксируется;
  неизвестные `*URI=`-теги дропаются; лимит 4 МиБ; VOD/`ENDLIST` → TTL 30 с, live → 1 с);
  SRT→VTT для субтитров (TTL 20 мин); `Range`/206/HEAD пробрасываются потоком (`PermitStream`),
  только безопасные заголовки (без `Set-Cookie`/hop-by-hop/upstream CORS), `x-kadr-proxy: 1`,
  `x-kadr-proxy-cache: hit|miss`, CORS только для loopback-origin (`Vary: Origin`); ≤ 16
  соединений (503 `too_many_connections`). Ошибки — JSON `{ok:false,error,reason}`: нет `u`/`sid`
  → 400 `bad_request`; неизвестная/истёкшая сессия → 404 `unknown_session`; не-HLS на `.m3u8` →
  502 `bad_playlist`. Новые модули движка: `upstream.rs` (`UpstreamPolicy`, `UpstreamClient`,
  `upstream_headers`, `resolve_checked`), `hls.rs` (`rewrite_hls`, `looks_like_playlist`,
  `parse_variants`, `MapKind`, `MAX_PLAYLIST_BYTES`), `cache.rs` (`TtlCache`), `subtitles.rs`,
  `probe.rs`.
  `POST /api/sources/probe {candidate_id|candidateId}` → 200 `{ok, protocol, ttfb_ms, rtt_ms,
  throughput_kbps, variants[], height, width, bitrate_kbps, cached, error, candidate_id}`;
  HLS — по `EXT-X-STREAM-INF` (TTFB/throughput), MP4/WebM/DASH — `Range: bytes=0-524287`,
  cap 1500 мс, кэш 300 с / ошибки 45 с, только для `sid` из `resolve` (иначе 404 `unknown_session`).
  `SC_SOURCES_DEV_LOOPBACK=1` — только dev. Проверено автором (`report.md`): `cargo test -p
  sc-source-engine` → **74 теста** (lib 41 + hub 13 + scorer_and_policy 9 + declarative_http 11),
  `sc-cli` `proxy_http_tests` 6 + `sources_api` 5; живой прогон на `:8811` (свой tmp): HLS-кандидат
  фикстуры → `playUrl=/api/proxy?u=…&sid=…&p=org.test.openhls.fixture`, `direct=false`; `GET`
  плейлиста → 200 `application/vnd.apple.mpegurl`, реальный Apple BipBop master (12 680 байт,
  24 варианта) со всеми URI, переписанными на прокси; дочерний media-плейлист 309 строк / 100
  проксированных URI; сегмент → 200 `video/mp4`. Archive MP4: `direct=true`, `playUrl` = прямой
  `archive.org/download/...`. В проде `:8788` включён только Archive (MP4), HLS-кандидатов нет;
  `GET /api/proxy` без параметров → 400 `bad_request` (проверено 19:06).
- **Плагины `schema_version 3` (`crates/sc-plugin-host/src/manifest_v3/`, вечер 18:3x–18:5x).**
  Строгий `ManifestV3` (`deny_unknown_fields` на всех узлах): `$schema`, `schema_version=3`,
  `apiVersion` 1.x, `id` (3–6 сегментов), semver с MAJOR ≥ 0 и prerelease, `kinds[]` ∈
  `{source-provider, availability, embed, metadata, subtitles, filter, integration, ui-extension}`,
  `capabilities[]` из закрытого словаря v3 (`catalog, search, resolve, stream, availability.query,
  embed.official, meta.*, subs.*, filter.*, events.subscribe, http.request, ui.slot`), описание
  (строка или `{ru?,en?}`), `permissions{network{hosts,local_network}, storage{kv,quotaKb},
  secrets{read}}`, `configSchema` (секретоподобные имена запрещены), `limits{timeoutMs 100..8000,
  maxRequests 1..30, maxMemoryMb 4..128, maxResponseBytes, maxOutputBytes}`, провенанс
  `source_kind` (5 значений), `rights_basis`, `terms_url`/`takedown_url`, `region_allowlist`,
  `reviewed_at`, `reviewed_by`, `evidence_urls`, `comments`, `availability{dataset,
  region_source, link_policy, attribution}`; размер ≤ 512 КиБ. Политика `SOURCE_KIND_POLICY`:
  `public_domain` (только archive.org), `official_embed` (kind `embed`, хосты YouTube,
  без local_network/secrets/wasm), `official_api` (source-provider/metadata; локальный
  неподписанный пакет → trust `community`, не `verified`), `own_server` (пустые хосты в манифесте,
  local_network/секреты можно), `availability_only` (kind `availability`, caps
  `[availability.query]`, хосты TMDB, dataset `tmdb_watch_providers`, link_policy
  `tmdb_watch_page_only`, атрибуция JustWatch/TMDB, без потоковых признаков в структурных полях).
  `SOURCE_KIND_POLICY` и `V3_CAPABILITIES` сверяются тестом с `schemas/plugins/*.json`.
  Реальные пакеты: `org.kadr.youtube.official` (v3, `embed`, `official_embed`, capability
  `embed.official`), `org.kadr.watch-availability.tmdb` (v3, `availability_only`),
  `org.kadr.iptv-public` (v3, `source-provider`/`official_api`, community prerelease; в папке
  появились манифест и README, 18:49). После 18:59 `/api/plugins` → 4: все `valid:true`;
  `archive-public-domain` enabled/ok, три v3-плагина disabled/unknown (по умолчанию не включены;
  рантайма/WASM/sidecar для них нет — только декларация и валидация).
  Тесты в отчёте §6: `sc-plugin-host` 6 unit + 15 manager + **7 `tests/v3.rs`** = **28**,
  `sc-plugins` 5 + 3 + doctest 1 = 8; в сводке лида на 18:59 — 22/8 (без v3-тестов). В отчёте же: мутации
  v3 (неизвестные поля, запрещённые capability/kinds, хосты вне allowlist, wildcard/IP/localhost,
  local_network/secrets/wasm для embed, неверные регионы/даты/длины, >512 КиБ, потоковые признаки
  в availability) и 10 фикстур реестра.
- **Календарь премьер (task-65/F6, `calendar_api.rs`, 18:3x–18:56; `sc-store` миграция v5).**
  `GET /api/calendar?today=&from=&to=&refresh=` → `{ok, available, reason, today, from, to,
  days:[CalendarDay…], items:[CalendarItem…], total, upcoming_titles, timezone:null}`; все
  сравнения — по локальным календарным датам клиента `YYYY-MM-DD` (`today` по умолчанию —
  локальная дата сервера; `from` не раньше today; `to` по умолчанию from + 30 дней). Источник —
  кэш `airing_schedule` (таблица миграции v5, пишет `CatalogService::refresh_airing_schedules`)
  + локальный фолбэк по будущим `episodes.air_date`. Фоновый refresh при чтении (троттлинг
  `AIRING_REFRESH_INTERVAL_HOURS` = 6 ч) или `GET …&refresh=1`; `POST /api/calendar/refresh`
  (`{title_ids?: string[]}`) — принудительный. Без TMDB — 200 `available:false,
  reason:"missing_credential", items:[]`. `GET /api/titles/{id}/airing` → `{ok, available,
  reason, title_id, kind, today, tracked, is_favorite, is_started, has_new_episode, on_the_air,
  status, next_episode|null, upcoming[], release_group, …}` — для бейджа «Новая серия» в деталке.
  Живьём 19:00: `/api/calendar` → `available:true, from:"2026-12-22", to:"2027-01-21",
  today:"2026-12-22", days:[], items:[], total:0, upcoming_titles:18`; «Во все тяжкие» →
  `status:"Ended", has_new_episode:false, is_favorite:true, is_started:true, tracked:true,
  upcoming:[]`; в БД `airing_schedule` 18 строк. UI `CalendarSection`/`CalendarToast`/
  `CalendarNote` — см. 11.3 и оговорку о бандле.
- **Timeline и trickplay (task-70, `timeline_api.rs`, 18:46–18:52; `sc-cli`).**
  `GET /api/play/{source_id}/timeline` → `{source_id, chapters:[{start_ms, title, end_ms?}],
  segments:[{kind, start_ms, end_ms, source, title?}], trickplay:{status:"ready"|"pending"|
  "unavailable", vtt_url, sheets[], tiles:[{sheet,start_ms,end_ms,x,y,w,h}], reason?, tile_w,
  tile_h, cols, rows}, warnings[]}`. Главы — ручной JSON-sidecar / NFO / встроенные главы
  ffprobe; `kind` сегментов `intro|recap|credits|preview|commercial`, `source`
  `manual|nfo|chapters|file|detected` (`detected` зарезервирован под будущий звуковой детектор).
  Trickplay: WebP-спрайты 160×90, 5×5 плиток на лист, плитка на 10 с; первый запрос для
  некэшированного файла запускает ленивую фоновую генерацию ffmpeg и отвечает `pending`, дальше
  опрос до `ready`. `GET /api/play/{source_id}/timeline/trickplay.vtt` → WebVTT со спрайтами
  (`sprite-N.webp#xywh=x,y,w,h`), `GET …/timeline/trickplay/sprite-{N}.webp` → лист (404, пока
  не готов). Кэш — `SC_TIMELINE_CACHE_DIR` или `<папка БД>/trickplay`, ключ по path+mtime+size.
  Без ffprobe/ffmpeg — пустые главы и `trickplay.status:"unavailable"` с причиной; demo — пусто/404;
  неизвестный source → 404 `{"error":"media source not found"}`, 200 `{source_id, chapters:[],
  segments:[], trickplay:{status:"unavailable", reason:"source_not_found"}, warnings:[…]}`.
  В `server.rs` смонтирован `.merge(timeline_api::routes())`.
- **Закладки (task-71, `bookmarks_api.rs`, 18:39; `sc-store` миграция v4).** `Bookmark = {id,
  title_id, source_id?, episode_id?, time_ms, note?, created_at}`. `GET /api/titles/{title_id}/bookmarks`
  → `{title_id, items:[…], total}` (по `time_ms`, 404 неизвестный тайтл); `POST /api/titles/{title_id}/bookmarks`
  `{time_ms, source_id?, episode_id?, note?}` → **201** `{ok:true, bookmark, item}` (оба — запись;
  404 неизвестный тайтл проверяется раньше валидации времени; кривое тело → 400; невалидные
  поля → 422); `DELETE /api/titles/{title_id}/bookmarks/{bookmark_id}` → `{ok:true, removed:bool,
  id, title_id}`, нечисловой/неизвестный id → 404 `bookmark not found`. В `kadr.backup.v2`
  закладки **не входят** (на 19:00 экспорт — те же 12 ключей). Живьём: список для BB → `{items:[],
  title_id, total:0}`.
- **Прочие правки бэкенда:** настройка `calendar_reminders` в `/api/settings` (на 19:00 — 17
  полей, `calendar_reminders:false`); `remote.rs` (18:57), `plugins_api.rs` (18:55),
  `sources_api.rs` (18:52) обновлены под прокси/пробы/v3; `main.rs` — `mod calendar_api;`;
  `sc-store` — миграции v4/v5, тесты 19; `sc-metadata` — расписания эфира, тесты 23 (не
  перепроверялись); `sc-subtitles` — 37 без изменений.
- **Тесты (18:57–18:59):** `sc-cli` — **121 passed, 0 failed** (`cli-tests-1900c.log`; предыдущий
  прогон `cli-tests-1900b.log` — 120 passed, 1 failed); `sc-source-engine` — **74**;
  `sc-store` — **19**; `sc-subtitles` — **37**; `sc-plugin-host`/`sc-plugins` — 22/8 по сводке
  лида, в отчёте §6 — 28/8 с v3-тестами. Сводного `cargo test --workspace` на 18:59 нет.

### 11.2 Живой `:8788` (19:00–19:04, 19:18, 19:28, 19:34 и 19:40, read-only) и финальный бандл 19:39:49

| Проверка | Результат |
| --- | --- |
| `/api/health` | `ok:true`, `catalog_titles:54`, `library_files:0`, `metadata.available:true (tmdb)`, `remote:{devices:0, enabled:false, port:null}`; uptime 43–44 с на 19:00:45 (сборка 18:59:48), 39 с на 19:18:03 (бэкенд 19:33:29) 5 с на 19:39:59 и 47 с на 19:40:38 (тот же бэкенд 19:33:29 после перезапуска 19:39:52 с фронтом 19:39:49) |
| `/api/plugins` | `count:4`, все `valid:true`: `org.kadr.archive-public-domain` (schema 1) `enabled:true, state:"enabled", health:"ok"`; `org.kadr.iptv-public` (schema 3) `valid:true, enabled:false, state:"disabled", health:"unknown"`; `org.kadr.watch-availability.tmdb` (schema 3) — то же; `org.kadr.youtube.official` (schema 3) — то же |
| `/api/sources/providers` | `available:true, reason:null, maxItemsPerProvider:8`, один провайдер `org.kadr.archive-public-domain` v1.0.0, capabilities `["catalog","search","stream"]`, hosts `["archive.org"]` |
| `/api/calendar` | `200 {ok:true, available:true, reason:null, today:"2026-12-22", from:"2026-12-22", to:"2027-01-21", days:[], items:[], total:0, upcoming_titles:18, timezone:null}` |
| `/api/titles/local-title:6733d5f6c52cf890/airing` | `200 {available:true, has_new_episode:false, is_favorite:true, is_started:true, kind:"series", next_episode:null, on_the_air:false, status:"Ended", tracked:true, upcoming:[], today:"2026-12-22", release_group:null}` |
| `/api/titles/…/bookmarks` | `200 {items:[], title_id:"local-title:6733d5f6c52cf890", total:0}` |
| `/api/play/nonexistent/timeline` | `404 {"error":"media source not found"}` |
| `/api/proxy` (без параметров) | `400 {"error":"bad_request","ok":false,"reason":"query parameters 'u' and 'sid' are required"}`; CORS: `access-control-allow-origin: *`, `access-control-allow-methods: GET, HEAD, OPTIONS`, `access-control-expose-headers: Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag, Last-Modified`, `Vary: Origin` |
| `/api/export`, `/api/settings` | `backup.schema:"kadr.backup.v2"`, 12 ключей (`bookmarks` нет); настройки — 17 полей, добавлено `calendar_reminders:false` |
| БД (read-only) | `user_version 5`; таблицы `bookmarks` (0), `airing_schedule` (18), `collections`/`watchlist`/`personal_rating`/`tags`/`title_tags` — 0; `favorites` 3 |
| Персональные списки | `/api/watchlist` → `{ids:[], items:[], total:0}`; `/api/ratings` → `{items:[], total:0}`; `/api/collections` → `{collections:[], total:0}`; `/api/tags` → `{tags:[]}`; `/api/home/rails` → `next_up(3)` (проверено 18:01–18:17, без изменений) |
| Бандл `ui/dist/index.html` 18:59:05 (промежуточный, исторически) | 1 324 830 Б (gzip 457.85 kB), побайтно равен отдаваемому на 19:00–19:11. **Было:** `kadr-hooks` (85), «Для гиков: повтор A–B и закладки», `ab-chip`/A–B (20), «Добавить закладку на текущее время (Shift+K)», `/bookmarks` (3), «Статистика воспроизведения» (2), `Shift+I` (3), `trickplay` (11), `/timeline` (1), `chapter` (42), `bufferAhead` (6), `hero-meta` (24), `pcard-progress` (16), `role="progressbar"` (5), `kadr:collections-changed` (5), `kids-gate` (31), «Только для родителей» (2), `proxyUrl` (4), `/api/sources/probe` (1), `hls.js` (2 — только тексты статистики). **Не было:** `/api/calendar` (0), «Расписание» (0), `/airing` (0), `/api/proxy` (0), `new Hls` (0), `Hls.isSupported` (0), `loadSource` (0), `MediaSource` (0), `kadr-vt-share` (0), `kadr-share` (0). В 19:39:49 заменён финальной сборкой. |
| Бандл `ui/dist/index.html` **19:39:49 (финальный)** | **1 974 842 Б** (gzip **660.07 kB** по сводке лида; локально `gzip -6` — 658.36 kB; `tsc` 0), побайтно равен отдаваемому (sha256 19:40; served bytes = dist bytes 1 974 842); **20 CSS-слоёв — включая обновлённый `visual.css`** (14 771 Б, 216 строк, 19:37:26). Последняя пересборка волны; заменены 19:33:49 (1 970 887 Б), 19:27:54 (1 968 410 Б), 19:23:12 (1 963 727 Б), 19:16:58 (1 963 345 Б) и 18:59:05 (1 324 830 Б). Вошли: `OnlinePlayback.tsx`/`plugins-api.ts` от 19:20:48, `main.tsx` (803 Б, 19:36:45), `App.tsx` (447 664 Б, 19:36:37), `visual.css` (19:37:26, обновлён), `motion.ts` (19:32:32), `player-extras.css` (19:31:52), `Calendar.tsx` (19:25:54). **Подтверждено в файле (поиск по отдаваемому телу, 19:39–19:40):** **`visual.css` (task-76):** `prefers-reduced-transparency` (3), `prefers-contrast` (3), `backdrop-filter:none` (12), `boot-screen` (5), `boot-card` (39), `boot-mark` (4), `boot-scan` (12), `scan-error` (9), `scan-ok` (9), `.ep-skeleton`/`ep-skeleton` (11/13), `.cal-skel` (6), `background:#131316` (5), `animation:none!important` (14), `tr-backdrop` (6), `menu-select-list` (7), `pcard-tag` (9), `srail-badge` (4), `kadr-stats` (51); **шкала `--display-1..4` (task-72):** `--display-1` (14), `--display-2` (15), `--display-3` (12), `--display-4` (7), `--display-1-ls` (6), `--display-3-ls` (5); **task-87:** `--pe-next-bottom` (3), `.player .kadr-next` (6), `kadr-next-actions` (6), `kadr-next-btn` (16), `kadr-next-timer` (8), `pointer-events:none` (61 по файлу), `pointer-events:auto` (23), `kadr-vt-share-back` (2), `kadr-vt-share` (4); **task-86:** ветка `formatAirDate` для `ru` — «· сегодня» (1), «· завтра» (1), `ru-RU` (4), «Следующая: » (1), «в расписании» (1), `airing-note` (1), `data-tracked` (1); `/api/calendar` (2), «Расписание» (2), «Новые серии» (1), `has_new_episode` (2), `/api/calendar/refresh` (1), `/airing` (1), `calendar_reminders` (4); `hls.js` (**19** вхождений; в 19:27:54 было 22; строка «hls.js version 1.7.5» — 1), `attachMedia` (13), `loadSource` (13), `recoverMediaError` (6), `swapAudioCodec` (5), `failover` (14), `manifest_parsed` (2), `first_frame` (2), `level_switched` (1), `downshift` (5), `abrEwmaDefaultEstimate` (14), `autoLevelCapping` (31), `startFragPrefetch` (8), `postPlaybackMetrics` (1), `setManualLevel` (1), `manualLevel` (22), `canPlayType` (1), `application/vnd.apple.mpegurl` (1), `getSnapshot` (14), «адаптивный поток · hls.js» (1), «DASH пока не поддерживается» (1), `/api/sources/probe` (1), `/api/sources/metrics` (2); `trickplay` (11), `/timeline` (1), `/bookmarks` (3), `ab-chip`/`kadr-ab` (21), `hlsLevel`/`hlsAuto` (17); `hero-meta` (26), `pcard-progress` (16), `progressbar` (5; `role:"progressbar"` 3 — минифицированные имена), `kadr:collections-changed` (5), `kids-gate` (31), `kadr-hooks` (91), `chapter` (45), `bufferAhead` (6), `proxyUrl` (10), `kadr-reduced-motion` (64). Литералов `new Hls`/`Hls.isSupported`/`mountOnlinePlayback` в минифицированном теле нет — имена локальных привязок переименованы; присутствие hls.js подтверждается встроенным кодом библиотеки (`hls.js version 1.7.5`, `attachMedia`, `recoverMediaError`, `abrEwmaDefaultEstimate` и др.) и строками `OnlinePlayback.tsx` (7 из 7). |

- **Живой онлайн-плеер Archive** (проверка лида 18:05–18:15 на бандле 17:59:22/бэкенде 18:17:09):
  `search {"q":"cuckoo"}` → `The Cuckoo Bird (1939)` → `resolve` → прямой mp4 в `<video>` играет:
  `currentTime` 0 → **10.1 с**, `duration` **305 с**. Это прямой MP4 (`direct:true`, путь
  `src=playUrl` не изменился и в 19:39:49). HLS через прокси в браузере на `:8788` не проверялся
  (включён только Archive MP4); интеграция hls.js проверена сборкой `tsc` 0 и наличием в бандле,
  бэкенд-прокси — тестами и фикстурой Apple BipBop.

### 11.3 Фронтенд: что в финальном бандле 19:39:49

- **«Для гиков» — статистика, A–B, закладки (`components/PlayerHooks.tsx` 535 строк + `bookmarks.css`
  760 строк + правки `App.tsx` и `player-extras.css`).** В OSD — полоса `data-testid="kadr-hooks"`
  `role="toolbar"` «Для гиков: повтор A–B и закладки»: кнопки `data-hook` (A, B, сброс, «Добавить
  закладку на текущее время (Shift+K)», список закладок со счётчиком, статистика). **A–B-повтор:**
  отметка A/B на текущем времени, чипы `kadr-ab-chip-a`/`kadr-ab-chip-b` с таймкодами, по
  достижении B — возврат на A (защита от бесконечного цикла A≈B). **Статистика** (`Shift+I`,
  `PlayerStatsSnapshot`): разрешение видео и элемента, fps, `getVideoPlaybackQuality()` (всего
  кадров/дропы/повреждённые), буфер вперёд/назад (секунды и байты), TTFB, при наличии
  `video.hls`/`window.__kadrHls` — HLS-уровень `N/M`, режим `auto|manual`, битрейт; для локальных
  файлов — «нет (локальный файл или поток не через hls.js)». **Закладки:** `GET /api/titles/{id}/bookmarks`
  при входе в плеер и при смене тайтла; `POST {time_ms, source_id, episode_id?, note?}` по
  `Shift+K`/кнопке; `DELETE /api/titles/{id}/bookmarks/{id}`; в списке видны все закладки тайтла,
  чужие source/episode приглушены (`visibleBookmarks`), клик — переход к времени. Также
  `Shift+A`/`Shift+B`/`Shift+X` (A–B) и `Shift+D` (алиас `Shift+K`) — закладка; метки A–B и
  закладок рисуются на дорожке таймлайна; оверлеи статистики/списка вне `.player-chrome`, чтобы
  оставаться доступными при скрытом OSD. Всё это есть и в финальном бандле 19:39:49 (см. 11.2).
- **Timeline (`components/PlayerTimeline.tsx` 291 строка; `App.tsx` ~3742 — `GET /api/play/{id}/timeline`).**
  Главы на seek-дорожке, bubble-превью: trickplay-спрайт нужной плитки или просто таймкод, полоса
  уже загруженного буфера (`bufferedAhead`), HUD с названием текущей главы; при
  `trickplay.status:"pending"` опрос до 12 раз; при 404 старого бэкенда/пустом ответе — тихо без
  глав; HUD-глава при скраббинге/прыжках между главами — top-left (не занимает центр HUD).
  В финальном бандле: `trickplay` 11, `/timeline` 1, `bufferAhead` 6. Серверный фикс 19:14:50
  (бэкенд 19:33:29) устранил проблему с отдачей спрайтов trickplay; фронт `PlayerTimeline.tsx`
  (14 494 Б, 19:11:50) к 19:11 получил правки под фикс. (SPRITE URL в рантайме собирается из
  `trickplay.vtt_url`/`sheets` с бэкенда — в статике бандла строки `trickplay.vtt` нет.)
- **Hero-мета (task-73, `HomeView.tsx` + `redesign.css`, 18:59–19:05).** Под заголовком hero —
  строка метаданных «рейтинг · год · сезоны (для сериала) / длительность (для фильма)» из
  `heroPicks[].meta` (вариант B лида, без `App`/`model`), до 2 уникальных жанров, пустые поля не
  показываются. В финальном бандле `hero-meta` 26. Отчёт: `ui/showcase/design-review/benchmark/hero-meta-task73.md`
  (высоты hero 504/480/610/580/582; аудит «Программы вечера»: на 1440 все 3 пункта целиком, на
  1024 «Побег из Шоушенка» обрезается 184>160 — известное ограничение, не регресс).
- **Прогресс-бар карточек (task-74, `Cards.tsx` + `polish.css`, 18:41).** `CardProgress` —
  единый узел `role="progressbar"` `aria-label="Просмотрено"`/`Watched`, `aria-valuemin=0`,
  `aria-valuemax=100`, `aria-valuenow={pct}`, `aria-valuetext="NN%"` на `.pcard-progress`
  (постеры) и `.scard-track` (стил-карточки «Продолжить»); рендерится только при `pct>0`
  (`0<ratio<1`, т.е. `inProgress`). Стили: высота 3px, дорожка `rgba(8,8,10,.6)`, заливка
  `#f5f5f7`, `pointer-events:none`, без transition/animation (не участвует в hover/focus-
  трансформациях арта). Проверено в `polish/report.md`: 1440×900 и 390×844, AX-дерево Chrome —
  три узла `progressbar` со значениями 84/7/38, у `inProgress`-карточек один узел на карточку.
- **Визуальные правки task-72/76, шкала `--display-1..4` и обновлённый 20-й слой `visual.css`.**
  `redesign.css` (108 991 Б, 19:21:12) — «Тихий зал» по visual-audit (отступы/типографика/состояния
  hero, полок, карточек, шита настроек, хвост после `.remote-*`, hero-мета task-73); `gallery.css`/
  `responsive.css` 19:11–19:12; `index.css` (73 039 Б, 2617 строк, 19:21:20); `player-extras.css`
  (19:31:52), `bookmarks.css` (19:07:21), `calendar.css` (19:09:22), `polish.css`, `kids.css`,
  `collections.css`. **Шкала заголовков `--display-1..4` (task-72)** — в `index.css`: `--display-1:
  clamp(40px, 3.9vw, 60px)` (герой главной, H1 деталки), `--display-2: clamp(34px, 3.3vw, 46px)`
  (заголовки страниц и разделов), `--display-3: clamp(23px, 1.95vw, 30px)` (заголовки рядов/шитов,
  «Фолиант»), `--display-4: clamp(18px, 1.05vw, 19px)` (имена «Программы вечера»), letter-spacing
  `-.02em/-.015em/-.01em/0`, `--display-h2: calc(var(--display-2) * .78)`; мобильные ступени теми же
  токенами: `≤980px` `--display-1: clamp(36px, 5.4vw, 48px)`, `--display-4: 17px`; `≤640px`
  `--display-1: clamp(32px, 8.6vw, 40px)`, `--display-2: clamp(28px, 7.8vw, 34px)`, `--display-4: 16px`;
  `≤380px` `--display-4: 15px`. В бандле 19:39:49: `--display-1` (14), `--display-2` (15),
  `--display-3` (12), `--display-4` (7), `--display-1-ls` (6), `--display-3-ls` (5); `hero-meta` 26,
  `pcard-progress` 16.
  **`ui/src/visual.css` — обновлённый слой (14 771 Б, 216 строк, 19:37:26; в сборке 19:24:36 было
  8345 Б), последний импорт в `main.tsx` (803 Б, 30 строк, 19:36:45, 20-й слой):**
  1) `@media (prefers-reduced-transparency: reduce)` — блок 1 (OSD плеера: `.my-osd*`, `.pe-hud*`,
  `.pe-chapter-hud`, `.pe-preview-meta`, `.kadr-next`, `.kadr-subs-menu`, `.kadr-transcript` и
  вложенные `*` получают `backdrop-filter:none`, непрозрачные тёмные подложки `#101014`/`#151519`,
  `!important`; кнопки/пилюли — без blur, hover-состояния явные), блок 4 (поповеры/модалки:
  `.tr-backdrop`, `.tr-lb-backdrop`, `.ps-backdrop`, `.kids-pin-layer`, `.mood-layer`, `.match-layer`,
  `.ob-layer`, `.remote-layer`, `.shortcuts-layer`, `.sheet-layer`, `.tr-lb-nav`, `.menu-select-list`,
  `.kadr-conn.is-local`, `.cal-note-detail`, `.ob-panel` — `backdrop-filter:none` и
  `rgba(6,6,9,.94)`/`#151519`/`#111114`), блок 4b (мелкие «стеклянные» бейджи: `.pcard-tag`,
  `.tcard-tag`, `.scard-episode`, `.srail-badge`, `.srail-pct`, `.srail-playbutton`, `.scard-play`,
  `.kids-badge`, `.pcard-fresh`/`.scard-fresh`, `.kadr-hooks` и его кнопки, `.kadr-stats`, `.kadr-bm`,
  `.tr-lb-nav`, `.wl-block`, `.kadr-conn.is-local` — плотные чипы `rgba(10,10,13,.9)`/`#101014`/`#131316`);
  2) `@media (prefers-contrast: more)` — контраст подписей и рамок OSD, «Программы вечера» и
  boot-карточек (`.boot-card border-color rgba(255,255,255,.42)`, `p/refresh/scan-ok #f5f5f7`);
  3) **статичные скелетоны**: `.ep-skeleton, .cal-skel span { background:#131316 !important;
  background-image:none !important; animation:none !important }` — бесконечный shimmer серий
  (`kadr-shimmer 1.7s`) и расписания (`cal-shimmer 1.3s`) убран, единый язык с `.skel-art`/`.skel-card`
  (аудит состояний `visual/states-inventory.md`); `@media (prefers-reduced-motion: reduce)` дублирует
  `animation:none !important`;
  4) **boot/recovery-экраны** («Каталог пока пуст», «Бэкенд недоступен», «Загружаем кинотеатр»):
  язык `.empty-panel` без старой янтарной ауры — `.boot-screen { padding: 20px }`, `.boot-card`
  width 100%, padding 32px/24px 20px 20px на ≤640, `.boot-card .boot-mark` 22px, заголовок Prata
  `var(--display-3)`/`--display-3-ls`, `#f5f5f7`, `.boot-card p` 15px/1.65 `#c7c7cc` max-width 560px,
  `.boot-card button` 46px/r8/13px/600 `#f5f5f7` на `#101012`, hover `#fff`, `.boot-scan` (input 46px,
  `:focus-visible` белая обводка 2px, `.boot-scan button` width 100% на ≤640), `.boot-refresh` ≥44px,
  `.scan-error` `#f5f5f7` 14px, `.scan-ok` `#c7c7cc` 14px.
  **В бандле 19:39:49 подтверждено:** `prefers-reduced-transparency` 3, `prefers-contrast` 3,
  `backdrop-filter:none` 12, `boot-screen` 5, `boot-card` 39, `boot-mark` 4, `boot-scan` 12,
  `scan-error` 9, `background:#131316` 5, `animation:none!important` 14, `.ep-skeleton` 11,
  `.cal-skel span` 4, `tr-backdrop` 6, `menu-select-list` 7, `pcard-tag` 9, `srail-badge` 4,
  `kadr-stats` 51. (Значения из обновлённого `visual.css`; на боевом `:8788` визуально в браузере
  не перепроверялись — сверка по коду и бандлу.)
- **VT-shared (task-75; `motion.ts` 104 строки, 18:59).** `runViewTransition(update, {shared?: true})`:
  на время перехода вешается `kadr-vt-share` (глушит fade `.main-pane`/`kadr-page`, не трогая
  root), общий элемент получает `view-transition-name: kadr-share` inline в `App.tsx`
  (постер полки → арт деталки), `activeShared`-счётчик снимает класс по `finished`. **С 19:32:32
  (`motion.ts` 117 строк, 5938 Б):** `shared` может быть `"back"` — на время обратного перехода
  (деталка → полка) вешается ещё и `kadr-vt-share-back`, снимается по `finished` при `activeShared === 0`.
  **В финальном бандле 19:39:49: `kadr-vt-share` 4 вхождения, `kadr-vt-share-back` 2** — task-75 и
  task-87 (часть с motion) в проде. При
  `prefers-reduced-motion`/ручном `kadr-reduced-motion`/скрытой вкладке/отсутствии API —
  обычный `update()` без анимации.
- **Календарь премьер (task-65; `components/Calendar.tsx` 400 строк, 18 937 Б, 19:25:54;
  `calendar.css` 9669 Б, 19:09:22; `App.tsx`: `CalendarSection`, `CalendarToast`, `CalendarNote`,
  `CalendarPayload`, `calendarRaw`, `calendarToday`).** `GET /api/calendar?today=&from=&to=`
  (окно 30 дней по локальной дате), `POST /api/calendar/refresh`, `GET /api/titles/{id}/airing`
  (бейдж «Новая серия»/«в расписании» на деталке — `CalendarNote`, `has_new_episode`), секция
  «Расписание» («Новые серии», «Премьеры сериалов из вашей библиотеки. Даты — по вашему локальному
  календарю.») с группами `today/tomorrow/this_week/later`, локальные напоминания при
  `calendar_reminders` (`CalendarToast`, по умолчанию выключены), переключатель в настройках
  (`settingsPrefs.calendarReminders`, `calendar_reminders` на сервере). **В финальном бандле
  19:39:49 есть:** `/api/calendar` (2), `/api/calendar/refresh` (1), «Расписание» (2), «Новые
  серии» (1), `has_new_episode` (2), `calendar_reminders` (4); кириллические строки `Calendar.tsx`
  и `App.tsx` присутствуют в бандле. На боевой БД `days`/`items` пусты (`upcoming_titles:18`).
  **Фикс task-86 (P2, 19:25:54, в бандле 19:39:49):** `CalendarNote` получил проп `ru: boolean`
  (`App.tsx`: `<CalendarNote airing={airingInfo.info} t={t} today={calendarToday} ru={ru} />`,
  строка ~7519) — в бейдже «Новая серия» на деталке дата следующего эпизода теперь форматируется
  `formatAirDate(day, ru, today)` по языку интерфейса. Раньше `formatAirDate` вызывался без
  языкового аргумента и всегда отдавал английский формат («Tue, 22 Dec · today» в русском UI —
  дефект из `ux/verify.md`, волна 7); теперь русский UI показывает «22 декабря, вт · сегодня»
  (или «… · завтра» / «22 декабря, вт»), английский — «Tue, 22 Dec · today». `formatAirDate`
  (`Calendar.tsx` стр. 97) — чистая функция: `YYYY-MM-DD` → локальная дата, месяцы/дни недели из
  `MONTHS_RU/WEEKDAYS_RU`, суффикс «сегодня/завтра» по `dayDiff(today, day)`. В бандле: ветка `ru`
  с «· сегодня»/«· завтра» (по 1 вхождению), `ru-RU` (4), «Следующая: »/«в расписании»/
  `airing-note`/`data-tracked` присутствуют; подписи «Новая серия»/«Следующая: SxxEyy —» и раньше
  были двуязычными.
- **HLS-плеер на hls.js (`OnlinePlayback.tsx` — новый модуль, 1073 строки, 42 236 Б, 19:20:48; в сборке 19:39:49 уже есть).**
  `mountOnlinePlayback(video, stream, opts)` — для `protocol === "hls"`; `import Hls from
  "hls.js"` (1.7.5) + `useSyncExternalStore` для диагностики. Конфиг: `enableWorker`,
  `lowLatencyMode:false`, `startFragPrefetch`, `abrEwmaDefaultEstimate` из `POST /api/sources/probe`
  (или разумный fallback), `abrBandWidthFactor 0.9`, `abrBandWidthUpFactor 0.7`, буферы 30/120 с /
  60 МБ / backBuffer 30 с, frag/manifest LoadPolicy; `startLevel` по `MANIFEST_PARSED` (из
  resolve `startLevel`, иначе по probe/оценке скорости), `autoLevelCapping` — потолок по высоте
  экрана/устройству (`buildHlsConfig`, `autoLevelCapIndex`, `chooseStartLevel`). Ошибки: `NETWORK`
  → `startLoad()` с backoff; `MEDIA` → `recoverMediaError()` / `swapAudioCodec()` +
  `recoverMediaError()`; повторная фатальная/«неизлечимая» (манифест/ключи) — failover на
  следующий HLS-кандидат из resolve (`candidates[].proxyUrl`) с сохранением `currentTime`.
  События (`manifest_parsed`, `first_frame`, `frag_loaded`, `level_switched`, `downshift`,
  `stalled`, `failover`, `playback_ended`…) → `POST /api/sources/metrics` (локальный JSON, без URL
  и наружу). Фазы `PlaybackPhase`: `idle|unsupported|probing|loading-manifest|buffering|playing|
  paused|recovering|failover|ended`; живой снимок — `PlaybackSnapshot`, `subscribeOnlineDiagnostics`/
  `getOnlineDiagnostics`/`useOnlineDiagnostics` — OSD-плашка «адаптивный поток · hls.js» и блок
  «Диагностика воспроизведения». Прокси-URL приходят из `resolve` (`proxyUrl`/`playUrl`) и
  используются как есть (hls.js сам URI не переписывает; прокси-rewrite — на бэкенде). `App.tsx`:
  `onlineHandleRef`/`onlineSpecRef` — полный resolve-объект (`failover`, `startLevel`, `sid`);
  для HLS `<video>` монтируется без `src`, поток отдаёт hls.js (`attachMedia`); до готовности MSE
  `play()` может отклониться с `NotSupportedError` — это не ошибка (hls.js сам запустит
  воспроизведение); длительность HLS в OSD — после `MANIFEST_PARSED`/`LEVEL_LOADED`; фатальные
  ошибки HLS приходят из `Hls.Events.ERROR`, а не из `onError` элемента. `SourcesPanel.tsx`
  (1225 строк, 62 549 Б, 19:14:15) для `hls` отдаёт поток в существующий плеер (полный объект
  `OnlinePlayback`: `playUrl`/`proxyUrl`, `failover` — резервные HLS-кандидаты того же item и
  провайдера, выбранный первым, `startLevel`, `sid`); для `dash` — «DASH пока не поддерживается»
  с показом ссылки; `probeSourceCandidate` и `proxyUrl`/`sid`/`direct` используются
  (`plugins-api.ts` 616 строк, 29 457 Б, 19:20:48). **Ручной выбор уровня и нативный HLS:**
  `OnlinePlaybackHandle.setManualLevel(index|null)` — `hls.currentLevel = index` (авто — `-1`),
  в снимке `manualLevel`/`engine: "hls.js"|"native"|"none"`; при
  `video.canPlayType("application/vnd.apple.mpegurl")` поток играет сам `<video>` (`engine:"native"`,
  нативные слушатели `loadedmetadata`/`canplay` → `nativePlay()`), иначе создаётся hls.js-инстанс
  (`Hls.isSupported()` внутри `mountOnlinePlayback`, при отсутствии — фаза `unsupported`,
  «HLS playback is not supported by this browser.»). Правки `OnlinePlayback.tsx`/`plugins-api.ts`
  от 19:20:48 уже отражены в бандле 19:39:49 (`setManualLevel` 1, `manualLevel` 22, `canPlayType` 1,
  `application/vnd.apple.mpegurl` 1, `getSnapshot` 14 — проверено по отдаваемому телу). В бандле 19:39:49: `hls.js` 19 (в 19:27:54 было 22), `hls.js version 1.7.5`,
  `attachMedia` 13, `loadSource` 13, `recoverMediaError` 6, `swapAudioCodec` 5, `failover` 14,
  `abrEwmaDefaultEstimate` 14, `autoLevelCapping` 31, `startFragPrefetch` 8, `manifest_parsed` 2,
  `first_frame` 2, `postPlaybackMetrics` 1, «DASH пока не поддерживается» 1.

- **task-87 — баннер «Следующая серия» `.kadr-next` (закрыт в бандле 19:39:49; `ux/verify.md`
  волна 7, P3).** Дефект: баннер по окончании эпизода перекрывал верх трека скраббера на 9–17 px
  и перехватывал клики по перемотке, фокус оставался на play. Исправление:
  `ui/src/player-extras.css` (497 строк, 15 212 Б, 19:31:52) — `.player .kadr-next { bottom:
  var(--pe-next-bottom, calc(112px + 44px + 12px)); pointer-events:none; z-index:23 }`,
  `.player .kadr-next .kadr-next-actions` и `.kadr-next-btn` — `pointer-events:auto`,
  `.kadr-next-btn:focus-visible` — белая обводка 2px + тень, `.kadr-next-timer` — `pointer-events:none`;
  в `@media (max-width:760px)` fallback `calc(108px + 44px + 10px)`; `ui/src/App.tsx` (447 664 Б,
  9029 строк, 19:31:51) — `nextBannerRef`/`nextBannerWasShownRef`; `useLayoutEffect` вычисляет
  `--pe-next-bottom` как `Math.round(player.bottom − track.top) + 10px` по фактическим
  `getBoundingClientRect()` и обновляет через `ResizeObserver` на OSD-панель/плеер + `resize` + rAF
  после подгрузки шрифтов/заголовка (нижняя панель растёт при строке «Пропустить интро/пересказ» —
  баннер всегда ровно на 10 px выше трека); при показе баннера фокус переходит на «Смотреть сейчас»
  (основное действие), после закрытия/«Отмена»/автоперехода возвращается на Play/Pause (только на
  границе «показан ↔ скрыт», тики таймера фокус не крадут); Space/Enter на кнопках баннера —
  нативный клик, глобальный `toggle()` его не перехватывает, `K` — по-прежнему play/pause;
  `ui/src/motion.ts` (117 строк, 5938 Б, 19:32:32) — `runViewTransition(update, {shared:"back"})`:
  класс `kadr-vt-share-back` на время обратного shared-перехода (постер деталки → полка), счётчик
  `activeShared` снимает оба класса по `finished`. В бандле 19:39:49 подтверждено: `--pe-next-bottom` 3,
  `.player .kadr-next` 6, `pointer-events:none` 61 по файлу, `pointer-events:auto` 23, `kadr-next-actions` 6, `kadr-next-btn` 16,
  `kadr-vt-share-back` 2, `kadr-vt-share` 4. Проверка авторов — `player-extras/t87.log` (19:32:58),
  скрипт `pe-t87.mjs`: на 1440×900 и 390×844 баннер выше трека на 10 px (`notIntersectTrack:true`,
  `gapAboveTrack:10`), `transportClean:true`, `allTrackSamplesAreTrack:true`, `focusOnWatch:true`,
  на 390 `bannerInsideViewport:true`; клик мышью/тапом по правому краю трека при видимом баннере
  перематывает (179.47 → 54.44 с; 390: 177.37 → 91.45 с); Space на «Отмена» закрывает баннер и
  возвращает фокус (`activeElement` — кнопка seek-трека/плеера), Space на «Смотреть сейчас» запускает
  следующий эпизод; `errors []`. Показатель `notIntersectActions:false` в логе дефектом не является:
  кнопки баннера вложены в его контейнер действий. На боевом `:8788` в браузере живой сценарий не
  перепроверялся; P3-хвост `.kadr-hooks` на 390 px шире экрана (скролл ~195 px до Stats/Bookmarks,
  кнопки 36 px) в task-87 не входил.
- **Фиксы коллекций (P3, 18:37–18:46; `collections/report.md`).** `collectionNameKey`/
  `findCollectionByName` (trim + схлопывание пробелов + lower): дубликаты имён коллекций не
  создаются — предпроверка + повторный `GET /api/collections` перед `POST` (гонка из другой
  вкладки), `role=alert` «Коллекция «…» уже есть…», `aria-invalid`, строка ввода сохраняет текст;
  переименование в существующее имя запрещено; `CollectionsDetail.createAndAdd` при совпадении
  имени добавляет тайтл в существующую коллекцию (или сообщает, что он уже там), защита от
  двойного submit; пустая карточка-мозаика — без «0 тайтлов», подпись «Пусто — добавьте тайтлы»,
  тонкий знак `.kcol-empty-mark`; SPA-актуальность — `CollectionsPanel` по
  `kadr:collections-changed`/`focus` перезапрашивает список **и** состав раскрытой коллекции,
  чистит обложки удалённых/опустевших, игнорирует устаревшие ответы по `coversSeq`/`detailSeq`,
  `CollectionsDetail` перечитывает список при открытом попапе. Проверка `ui_p3.mjs`: 23/23 PASS.
- **Фиксы детского PIN-гейта (`KidsSettingsGate.tsx` 74 строки + `KidsPinDialog.tsx` 476 строк +
  `kids.css` 315 строк, 18:48–18:55; `App.tsx` `askSettingsParents`/`openPluginsPage`).**
  Пока активен детский режим, шит настроек (`variant="sheet"`, «Настройки для родителей») и
  страница «Плагины» (`variant="page"`, «Только для родителей») не рендерят содержимое вовсе —
  вместо языка/субтитров/папок/экспорта/импорта/сброса/смены PIN/подключения источников
  показывается гейт с кнопками «Ввести PIN родителя» и «Назад в каталог»/назад; меняется только
  сам PIN-диалог до верного PIN. В бандле: `kids-gate` 31, «Только для родителей» 2.
- **Прочее в волне:** `plugins-api.ts` (616 строк, 29 457 Б, 19:20:48; на 18:58 было 555): `normalizePlugin` для v3,
  `proxyUrl`/`sid`/`direct` в `resolve`, `probeSourceCandidate` (`POST /api/sources/probe`),
  `SourceProtocol` включает hls/dash; `SourcesPanel.tsx` (62 549 Б, 19:14:15) — с 19:14 отдаёт
  `hls` в плеер (`OnlinePlayback`), для `dash` — «DASH пока не поддерживается», использует
  `probeSourceCandidate`/`proxyUrl`/`sid`; `settingsPrefs.ts` (192) — `calendarReminders`;
  `BrowseView.tsx`/`DetailView.tsx` (19:01) — правки под task-72/76 и календарь; `polish.css`
  (239) — P2-фиксы task-80/81: фокус после «Убрать из Продолжить» (`restoreContinueFocus`:
  следующая → предыдущая карточка → активная вкладка → первый `.scard` → `#mine-title` → кнопка
  пустого состояния → `main`; `.continue-remove` хит-зона 44×44 при видимом кружке 36×36),
  убран дубль сортировки `fresh` (осталось «Сначала новые» `sort=added`, старые ссылки
  `?sort=fresh` мапятся на `added`).

### 11.4 Что осталось / риски (после финального деплоя 19:39:49 / 19:33:29)

- **Финальный деплой: фронт 19:39:49 (1 974 842 Б, gzip 660.07 kB), бэкенд 19:33:29 (25 349 120 Б,
  тот же размер, что у 19:17:16).** `:8788`/`:8794` перезапущены в 19:39:52 (PID 48204/54464);
  `/api/health` 19:39:59 → ok, uptime 5 с; 19:40:38 → ok, 54/0, uptime 47 с; `:8788` отдаёт dist
  побайтно (1 974 842 Б). В этой последней пересборке обновлён `visual.css` (14 771 Б, 19:37:26:
  reduced-transparency/contrast для OSD, поповеров и бейджей; статичные скелетоны; boot/recovery-
  экраны), вошла шкала `--display-1..4` (task-72, `index.css`), сохранены фиксы task-86 и task-87.
  Заменены все предыдущие сборки вечера: 18:59:05/18:59:48, 19:16:58, 19:23:12, 19:27:54, 19:33:49
  (и бэкенд 19:17:16; бэкенд 19:33:29 в финале не менялся).
  В финале есть всё: календарь «Расписание», HLS-плеер на hls.js (`OnlinePlayback.tsx`:
  `hls.js version 1.7.5`, `attachMedia` 13, `loadSource` 13, `recoverMediaError` 6,
  `swapAudioCodec` 5, `failover` 14, `abrEwmaDefaultEstimate` 14, `autoLevelCapping` 31,
  `setManualLevel` 1, `manualLevel` 22, `canPlayType` 1), `kadr-vt-share`/`kadr-vt-share-back`
  (task-75), **20-й слой `visual.css`** (`prefers-reduced-transparency` 3, `prefers-contrast` 3,
  `backdrop-filter:none` 12, `boot-screen` 5, `animation:none!important` 14), **шкала
  `--display-1..4`** (task-72), **фикс task-86** (русская дата в `CalendarNote`) и **фикс task-87**
  (закрыт). Оговорок
  «есть в src, нет в бандле» и «после сборки» не осталось.
- **task-87 — ЗАКРЫТ в бандле 19:39:49** (был P3 из `ux/verify.md`: баннер «Следующая серия»
  `.kadr-next` перекрывал верх трека скраббера на 9/17 px и перехватывал клики; фокус не
  переходил на баннер). Что сделано: `player-extras.css` (497 строк, 19:31:52) — `.player .kadr-next
  { bottom: var(--pe-next-bottom, calc(112px + 44px + 12px)); pointer-events:none; z-index:23 }`,
  `.kadr-next-actions`/`.kadr-next-btn` — `pointer-events:auto`, `.kadr-next-timer` —
  `pointer-events:none`, `:focus-visible` у кнопок; `App.tsx` (19:31:51) — `useLayoutEffect`
  считает `--pe-next-bottom = Math.round(player.bottom − track.top) + 10px` и пересчитывает через
  `ResizeObserver` на панель/плеер + `resize` + rAF после шрифтов; при показе фокус переходит на
  «Смотреть сейчас» (основное действие), при отмене/закрытии/автопереходе возвращается на
  Play/Pause (только на границе «показан ↔ скрыт», тики таймера фокус не крадут); Space/Enter на
  кнопках баннера — нативный клик без перехвата глобальным `toggle()`, `K` по-прежнему play/pause;
  `motion.ts` (117 строк, 5938 Б, 19:32:32) — `runViewTransition(..., {shared:"back"})`:
  `kadr-vt-share-back` на время обратного shared-перехода (постер деталки → полка), счётчик
  `activeShared` снимает оба класса по `finished`. Проверка авторов: `player-extras/t87.log`
  (19:32:58) — 1440×900 и 390×844: `notIntersectTrack:true`, `transportClean:true`,
  `allTrackSamplesAreTrack:true`, `focusOnWatch:true`, `gapAboveTrack:10` (на 390 ещё
  `bannerInsideViewport:true`), клик мышью по правому краю трека при видимом баннере перематывает
  (t 179.47 → 54.44 с, на 390 — 177.37 → 91.45 с), Space на «Отмена» закрывает баннер и возвращает
  фокус на трек, Space на «Смотреть сейчас» запускает следующий эпизод; `errors []`. Флаг
  `notIntersectActions:false` в логе — это норма (кнопки баннера и его actions-контейнер вложены
  друг в друга); на боевом `:8788` в браузере живой сценарий не перепроверялся.
  P3-хвосты из `ux/verify.md`, не входившие в task-87 и в этой сборке не перепроверявшиеся:
  `.kadr-hooks` на 390 px шире экрана (горизонтальный скролл ~195 px до Stats/Bookmarks, кнопки
  36 px). `clippy` не перепроверялся.
- **Что не проверено вживую:** адаптивный HLS в браузере на `:8788` (включён только Archive —
  MP4; прямой плеер 0 → 10.1 с, duration 305 с); HLS-прокси проверен тестами/фикстурой Apple
  BipBop (24 варианта, сегмент 200 `video/mp4`), hls.js-интеграция — `tsc` 0 и наличием в бандле,
  но не живым воспроизведением HLS в проде. **Фикс `hls.rs` 19:33:22** (бэкенд 19:33:29):
  переписывание `URI="…"` сохраняет кавычки и хвостовые атрибуты (`BYTERANGE="719@0"` остаётся
  отдельным атрибутом, а не частью прокси-URL); добавлен регресс-тест
  `uri_attributes_with_trailing_attributes_stay_quoted_and_separate` (проверяет `EXT-X-MAP` и
  `EXT-X-KEY`/`EXT-X-SESSION-KEY` с `IV`/`BYTERANGE`); отдельного лога прогона в доках нет —
  фикс заявлен лидом. Причина фикса: в прокси-URL попадало `p=pluginId,BYTERANGE="…"` → 403
  `host_not_allowed`/`fragLoadError` на init-сегменте. **Обновлённый `visual.css`** (19:37:26) и
  шкала `--display-1..4` сверены только по коду и по маркерам в бандле 19:39:49 — визуально в
  браузере на боевом `:8788` (reduced-transparency/reduced-motion/contrast, boot-экраны на 390)
  не перепроверялись; `states-inventory.md` — аудит состояний загрузки. `POST /api/calendar/refresh`
  на `:8788` не гонялся (сеть к TMDB), `days`/`items` на боевой БД пусты (`upcoming_titles:18`,
  `total:0`).
- **`hls.js`:** пакет `^1.7.5` (18:37); интеграция — `import Hls from "hls.js"` в
  `OnlinePlayback.tsx`, `mountOnlinePlayback`; в `PlayerParams` качество для онлайн-потока —
  по-прежнему по `quality` кандидата; в hls.js-сессии стартовый уровень — `startLevel` из resolve
  или `chooseStartLevel` по probe, потолок — `autoLevelCapIndex` по экрану; ручной выбор уровня
  доступен через `OnlinePlaybackHandle.setManualLevel(index|null)` (`hls.currentLevel = index`,
  авто `-1`; снимок `manualLevel`), отдельного списка уровней в `PlayerParams` нет — качество
  переключается автоматикой ABR hls.js. **DASH** не поддерживается (hls.js играет только HLS;
  `SourcesPanel` показывает «DASH пока не поддерживается»).
- **Timeline/trickplay:** генерация спрайтов требует ffmpeg/ffprobe в PATH; в проде локальных
  медиафайлов нет (0 файлов), спрайты проверялись на QA-копии (`qa-player/trickplay/…/meta.json`
  с 19:02); фикс 19:14:50 в `sc-services/src/timeline.rs`/`timeline_api.rs`. Для онлайн-потоков
  глав нет; `detected`-сегменты (звуковой детектор интро) — задел.
- **Закладки (`bookmarks`) и календарь в `kadr.backup.v2` не входят** — известное ограничение
  (экспорт на 19:18: 12 ключей: `app, exported_at, schema, favorites, progress, settings,
  search_history, watchlist, personal_ratings, collections, tags, title_tags`). UI-сценарии
  (Shift+K/список/удаление, напоминания календаря) на боевом `:8788` — только read-only GET;
  мутационные проверки — на QA/dev-копиях агентов. `bookmarks` 0 строк, `airing_schedule` 18.
- **Плагины v3:** валидны, но не включены и без рантайма; `org.kadr.iptv-public` — community
  prerelease, доверие `community`; IPTV-официальные API — по `docs/research/iptv-allowlist.md`
  и README плагина; `org.kadr.archive-public-domain` остаётся единственным включённым. Тесты
  `sc-plugin-host`/`sc-plugins`: 22/8 по сводке лида (до v3), 28/8 в отчёте §6 с `tests/v3.rs`
  (36 вместе с doctest) — сверить при следующем полном прогоне.
- **Тесты:** sc-cli 121, sc-source-engine 74, sc-store 19, sc-subtitles 37 — на сборке 18:59:48;
  после фиксов trickplay (19:14:50) и `hls.rs` (19:33:22) полного прогона всех крейтов в доках
  нет — в `hls.rs` есть регресс-тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`,
  но итоговая цифра sc-source-engine (74) с ним не переснималась;
  `clippy` не перепроверялся. Smoke на волне — `smoke errors []`; QA task-87 — `t87.log`, errors [].
- **Прочее:** `App.tsx` 447 664 Б / 9029 строк (19:36:37 — последняя правка; размер и число строк
  не изменились: task-87 — геометрия баннера, фокус, клавиатура; 19:31:51 / 19:25:58 — фиксы
  task-87/86), `motion.ts` 5938 Б / 117 строк (19:32:32 — `shared:"back"`), `player-extras.css`
  497 строк / 15 212 Б (19:31:52 — `.kadr-next`), **`visual.css` 14 771 Б / 216 строк (19:37:26 —
  обновлённый слой task-76)**, `main.tsx` 803 Б / 30 строк (19:36:45), `components/Calendar.tsx`
  18 937 Б / 399–400 строк (19:25:54), `OnlinePlayback.tsx`/`plugins-api.ts` (19:20:48),
  `index.css` 73 039 Б / 2617 строк (19:21:20). Всё это вошло в финальную сборку 19:39:49; правок
  позже 19:37:26 в `ui/src` не было (сверено 19:40). `App.tsx` 9029 строк — рефакторинг в планах.
  LAN-пульт выключен (`remote.enabled:false`,
  `SC_REMOTE_ENABLED=1` не задан). OpenSubtitles в UI нет. `redesign-log.md`/`hero-meta-task73.md` —
  рабочие отчёты агентов.

### 11.5 Изменённые и новые файлы волны 18:20–19:40 (финальный деплой)

- **Бэкенд:** новые `crates/sc-cli/src/{proxy_api,proxy_http_tests,calendar_api,timeline_api,bookmarks_api}.rs`;
  правки `crates/sc-cli/src/{server,sources_api,plugins_api,remote,main,watchlist_api}.rs`,
  `crates/sc-cli/src/{timeline_api,calendar_api}.rs` (19:07–19:14:50), `crates/sc-cli/Cargo.toml`;
  `crates/sc-source-engine/src/{upstream,hls,cache,probe,subtitles,hub,lib,scorer,policy}.rs`
  (**`hls.rs`** 576 строк / 27 033 Б, 19:33:22 — фикс кавычек/`BYTERANGE` в `replace_uri_attr`,
  регресс-тест `uri_attributes_with_trailing_attributes_stay_quoted_and_separate`),
  `crates/sc-source-engine/report.md` (30 112 Б, 18:57:42); `crates/sc-plugin-host/src/manifest_v3/mod.rs`
  (+ `lib.rs`, `manager.rs`), `tests/v3.rs`, `report.md` (35 268 Б, 18:52:27);
  `crates/sc-store/src/{migrations,bookmarks,lib}.rs` (v4/v5, тесты 19; `bookmarks.rs` 19:10:05);
  `crates/sc-services/src/{timeline,enrichment}.rs` (timeline.rs 42 517 Б, 19:14:50 — фикс
  trickplay; enrichment.rs 19:02:34); `crates/sc-metadata` (airing); `schemas/plugins/*`
  сверяются тестами; `plugins/org.kadr.{iptv-public,youtube-official,watch-availability}/…`
  (README/manifest), `plugins/org.kadr.iptv-public/report.md` (17 742 Б, 18:49:20),
  `docs/research/iptv-allowlist.md` (35 918 Б, 18:46:35). Финальный бинарь `target\debug\sc.exe` —
  19:33:29, 25 349 120 Б.
- **Фронтенд:** `ui/package.json`, `ui/package-lock.json` (`hls.js ^1.7.5`, 18:37);
  `ui/src/App.tsx` (447 664 Б, 9029 строк, 19:36:37 — финальная правка; 19:31:51 — task-87:
  `--pe-next-bottom`, фокус баннера, Space/Enter; 19:25:58 — фикс task-86: `ru={ru}` для
  `CalendarNote`), `ui/src/motion.ts` (5938 Б, 117 строк, 19:32:32 — `shared:"back"`/`kadr-vt-share-back`),
  `ui/src/components/Calendar.tsx` (18 937 Б, 19:25:54 — проп `ru`, русская дата в бандле),
  `ui/src/main.tsx` (803 Б, 30 строк, 19:36:45 — 20 слоёв, последним `visual.css`);
  **новый `ui/src/OnlinePlayback.tsx`** (1073 строки, 42 236 Б, 19:20:48 — hls.js-сессия,
  `mountOnlinePlayback`, `setManualLevel`, нативный HLS через `canPlayType`, failover, метрики,
  диагностика); `ui/src/motion.ts` (VT-shared); новые
  `ui/src/components/{PlayerHooks,PlayerTimeline,Calendar,KidsSettingsGate}.tsx`; правки
  `ui/src/components/{KidsPinDialog,CollectionsPanel,CollectionsDetail,collectionsApi,Cards,SourcesPanel,WatchlistUi}.tsx`, `ui/src/plugins-api.ts`
  (`SourcesPanel.tsx`/`plugins-api.ts` 19:14:15; `PlayerTimeline.tsx` 19:11:50; `Calendar.tsx`/`calendar.css` 19:09:22;
  `PlayerHooks.tsx` 19:06:24; `bookmarks.css` 19:07:21); `ui/src/views/{HomeView,BrowseView,DetailView}.tsx`;
  `ui/src/settingsPrefs.ts`; CSS `bookmarks.css`, `calendar.css`, `player-extras.css` (497 строк,
  15 212 Б, 19:31:52 — task-87 `.kadr-next`), `index.css` (73 039 Б, 2617 строк, 19:21:20 — шкала
  `--display-1..4` task-72),
  `polish.css`, `kids.css`, `collections.css`, `redesign.css` (108 991 Б, 19:21:12), `index.css`
  `gallery.css`/`responsive.css` (19:11–19:12), **новый `visual.css`** (14 771 Б, 216 строк,
  19:37:26 — обновлённый task-76: `prefers-reduced-transparency`/`prefers-contrast` для OSD,
  поповеров, модалок и бейджей; статичные скелетоны `.ep-skeleton`/`.cal-skel span`; boot/recovery-
  экраны `.boot-screen`/`.boot-card`/`.boot-scan`/`.boot-refresh`/`.scan-*`; в бандле 19:39:49 есть);
  пересобранный `ui/dist/index.html` — **19:39:49, 1 974 842 Б, gzip 660.07 kB** (ранее 19:33:49 —
  1 970 887 Б, 19:27:54 — 1 968 410 Б, 19:23:12 — 1 963 727 Б, 19:16:58 — 1 963 345 Б;
  промежуточный 18:59:05, 1 324 830 Б — заменён). Финальный бинарь `target\debug\sc.exe` —
  19:33:29, 25 349 120 Б (в финале не менялся; `hls.rs` 19:33:22).
- **Отчёты/логи:** `ui/showcase/design-review/player-extras/t87.log` (19:32:58 — QA task-87 на
  1440×900/390×844, errors []; скрипт `pe-t87.mjs`), `ui/showcase/design-review/visual/states-inventory.md`
  (аудит состояний загрузки), `ui/showcase/design-review/ux/verify.md`
  (19:25 — описание дефектов task-86/87 волны 7),
  `ui/showcase/design-review/polish/report.md` (18:46),
  `.../collections/report.md` (18:46), `.../benchmark/hero-meta-task73.md`,
  `.../benchmark/hero-meta-audit.json`, `.../benchmark/redesign-log.md`,
  `.../lead/cli-tests-1900c.log` (18:57), `.../player-extras/report.md` (19:18), `.../ux/verify119-prod.log` (19:18),
  `.../plugins-ui/report.md`, `.../watchlist/report.md`, `.../qa-player/report.md`,
  `crates/sc-plugin-host/report.md` §6, `crates/sc-source-engine/report.md` (раздел task-53),
  `plugins/org.kadr.iptv-public/{README,report}.md`.
- **Документы (эта волна):** `README.md`, `docs/changelog-2026-12-22.md`, `docs/architecture-frontend.md`.
