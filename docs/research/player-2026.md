# KADR · Плеер 2026: UX и технологии

> Research-артефакт от 2026-12-22 (`research-player`). `ui/src` и `crates` не изменялись — только чтение.
> **Легенда.** `[код]` — прочитано в репозитории (номера строк App.tsx на момент чтения; файл в это время правится параллельно, поэтому якоря — имена функций/классов). `[док]` — официальная справка вендора или README/доки библиотеки (в т.ч. через Context7). `[снипет]` — только сниппет поисковой выдачи, страницу целиком не открывал. `[не проверено]` — по памяти; нужен замер или проверка на устройстве.
> **Честная рамка.** Личных замеров на YouTube/Netflix/Apple TV/телевизоре/мобильном устройстве я не делал; выводы по продуктам — из их справок и релиз-нотов. KADR проверен **чтением кода**, не запуском.

---

## 1. Что уже есть у KADR `[код]`

| Возможность | Где | Замечание |
|---|---|---|
| Нативный `<video src="/api/play/{id}">`, `playsInline`, `preload="auto"` | App.tsx, JSX `<video>` (~4717–4807) | Только прогрессивный файл; `poster` не задан, над ним `HeroBackdrop` |
| Восстановление позиции в `onLoadedMetadata` | там же | `resumeAt < total − 0.5`, иначе с 0 |
| OSD: назад/тайтл/бейдж качества сверху; ±10 с и play по центру; время, трек перемотки, громкость, субтитры, «Источник», fullscreen снизу | App.tsx (~4829–5039), `player.css` | Трек перемотки — `transform: scaleX`; клик по треку — seek |
| Автоскрытие OSD через 3500 мс на воспроизведении; движение мыши не вызывает ререндер | `osdTick` / `wakeOsd`, App.tsx ~535–575 | Пауза таймер не запускает |
| Клавиатура: Space/Enter — play/pause, M/Shift+M — mute, ←/→ — ±10 с, Esc/Backspace — назад, `?` — оверлей подсказок | обработчик `keydown`, App.tsx ~2591–2726; task-17 | **←/→ работают только при скрытом OSD** (`playing && !visible`); J/K/L, 0–9, F, C — нет |
| Мышь: клик по поверхности показывает/прячет OSD; двойной клик — play, если пауза/конец, иначе fullscreen | App.tsx ~4699–4713 | Fullscreen — на `document.documentElement`, не на контейнере плеера |
| Громкость 0–100 %: слайдер (hit 24 px), колесо, клавиши Home/End/PageUp/PageDown внутри слайдера | `player.css` 6–52, App.tsx ~4901–4960 | Выше 100 % (boost) нет |
| «Громкость» и прочие предпочтения переживают перезапуск | `settingsPrefs.ts`, серверные настройки | Скорость — только `1 \| 1.25 \| 1.5` (`SPEEDS`, `PlaybackSpeed`) |
| Скорость применяется через `defaultPlaybackRate` + `playbackRate` | эффект, App.tsx ~1943–1953 | Индикатора скорости на экране нет; `preservesPitch` явно не задаётся |
| Субтитры sidecar/VTT (`<track kind="subtitles">`), цикл вкл→N→выкл | `cycleSubtitles`, App.tsx ~1561–1570; `<track>` ~4808–4817 | Все дорожки — `kind="subtitles"`; выбора языка списком нет |
| Стили субтитров: размер S/M/L, фон нет/полупрозрачный/плотный, тень; `video.player-video::cue` | `settings.css` 8–23, `settingsPrefs.ts` | Сдвига (offset) и позиции нет, хотя API прогресса уже хранит `subtitle_offset_ms` |
| Автопереход: `onEnded` → отсчёт 5 с, регион `.kadr-next`, кнопки; pref `autoplayNext` | App.tsx ~4765–4780, 2335–2350; `player.css` 54–220 | `prefers-reduced-motion` и `html.kadr-reduced-motion` учтены (анимации выключены) |
| Прогресс: каждые 3 с + `visibilitychange` (keepalive) + `pagehide` + `beforeunload` | эффект, App.tsx ~2314–2333 | Сильная сторона, трогать не нужно |
| Сервер: Range/206/416, `Accept-Ranges` | `crates/sc-cli/src/server.rs` ~2414–2441 | База для MSE-перемотки уже есть |
| Сервер: субтитры `text/vtt; charset=utf-8`, кэш распарсенных sidecar-дорожек | `server.rs` ~2747, 2809, 2495 | Парсер уже есть — поиск по репликам дёшев |

**Чего нет (по grep по `ui/src` и `ui/package.json`):** `skipIntro` — только переключатель в настройках (App.tsx ~4368–4378, `settingsPrefs.ts`), в плеере **не используется**; нет выбора аудиодорожки (`audioTracks`), качества/ABR, статистики, глав, превью на треке, A-B, PiP, кастинга, Media Session, полноценных жестов (double-tap ±10 с, свайпы, pinch) и `long-press 2×`. В зависимостях нет ни hls.js, ни dash.js, ни Shaka, ни Video.js. Серверный прогресс хранит `audio_track`, `subtitle_offset_ms`, `speed` (`sc-core/src/progress.rs`, `server.rs` ~3270–3320), но UI их не отправляет и не читает (кроме `position_secs`).

---

## 2. Что делают лучшие: краткий обзор (только проверенные факты)

### YouTube `[док]`
- Горячие клавиши: `k` play/pause, `m` mute, `j`/`l` ±10 с, `←/→` (когда выбран трек) ±5 с, `c` субтитры, `f` fullscreen, `Shift+N/P` следующий/предыдущий ролик, `0–9` — переход к 0–90 % длительности, `,`/`.` — покадрово на паузе, `>`/`<` — быстрее/медленнее, `i` — мини-плеер, `Ctrl+→/←` — следующая/предыдущая глава. При наведении на кнопку показывается её клавиша. ([справка](https://support.google.com/youtube/answer/7631406?hl=en))
- Субтитры: настройки **Font, color, opacity, size; Background color/opacity; Window color/opacity; Character edge style** + Reset. ([справка](https://support.google.com/youtube/answer/100078?hl=en&co=GENIE.Platform%3DDesktop))
- **Транскрипт**: панель «Show transcript», строки кликабельны — переход к моменту, текущая реплика подсвечивается. ([справка](https://support.google.com/youtube/answer/15930243?hl=en))
- Мобильные жесты (double-tap ±10 с с накоплением, свайп вверх на fullscreen) — по вторичным источникам `[снипет]`, официальной таблицы не нашёл → реализуем как у Infuse (ниже) с оглядкой на то, что привычка массовая.

### Netflix `[док]`
- Внешний вид субтитров и CC: шрифт, размер, тень, цвет фона — настраивается по устройствам. ([справка](https://help.netflix.com/en/node/100267); аналогично выбор языка CC и аудио — [node/372](https://help.netflix.com/en/node/372))
- Скорость воспроизведения: кнопка скорости на паузе/во время просмотра; работает в вебе и в приложениях Android/iPhone/iPad; **недоступна при кастинге/зеркалировании и в веб-браузере на тарифе с рекламой** — то есть скорость зависит от контекста, а не «всегда включена». ([справка](https://help.netflix.com/en/node/116584))
- Есть отдельные дорожки **аудиоописания** (Audio Description) — тип дорожки, а не просто язык. ([справка](https://help.netflix.com/en/node/25079))
- Устройства/пульт Netflix TV в этой сессии не проверял — не привожу деталей `[не проверено]`.

### Apple TV+ `[док/снипет]`
- Официальная справка описывает управление воспроизведением с пульта, субтитры/языки и переключение аудио в транспортной панели ([Control playback](https://support.apple.com/guide/tvapp/control-playback-atvb5e386e66/web)). WWDC21 «Deliver a great playback experience on tvOS»: редизайн транспортной панели ради обнаружимости субтитров/языков `[снипет]`.
- Вывод: на TV **обычные действия не прячутся в глубокие меню**; язык/субтитры — в один-два шага с пульта.

### Plex `[док]`
- Скорость: **0.5×, 0.75×, Normal, 1.25×, 1.5×, 1.75×, 2×**; держится всю сессию очереди (сериал, плейлист); **остановка воспроизведения сбрасывает на Normal**; не работает в Watch Together и Live TV. ([справка](https://support.plex.tv/articles/video-playback-speed-controls/))
- **Skip Intro** — серверная детекция интро + кнопка пропуска в плеере (Plex Pass). ([справка](https://support.plex.tv/articles/skip-content/))
- **Auto-Sync Subtitles** — автосинхронизация субтитров (Plex Pass). ([справка](https://support.plex.tv/articles/auto-sync-subtitles/))
- Автоплей «Up Next»: пост-плей экран с коротким обратным отсчётом, можно выключить (настройки Plex для Roku / Android TV) `[снипет]`; в HTPC — опция показывать время окончания. `[снипет]`
- **Watch Together вернулся 15.12.2026** — совместный просмотр с синхронизацией. ([блог Plex](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/), [справка](https://support.plex.tv/articles/watch-together/))

### Jellyfin `[док]`
- **Media segments** (с 10.10): типизированные интервалы `begin`–`end` с типами `Intro`, `Commercial`, `Outro` (пример на их странице: 16-минутный эпизод: 00:00:00–00:03:08 Intro, 08:03–08:59 Commercial, 14:30–16:00 Outro). Плагины-провайдеры сегментов, фоновая задача сканирования; **что делать с сегментом — решает клиент**. ([документация](https://jellyfin.org/docs/general/server/metadata/media-segments/))
- Intro Skipper — сторонний плагин аудио/видеоанализа, ищет интро; влит в экосистему, wiki обновлена 30.09.2026. ([wiki](https://github.com/intro-skipper/intro-skipper/wiki))
- **Trickplay** — сервер сам генерирует тайлы превью для перемотки (функциональность переехала из плагина Jellyscrub в Jellyfin 10.9.0). ([README Jellyscrub](https://github.com/nicknsy/jellyscrub/blob/main/README.md), [PR](https://github.com/jellyfin/jellyfin/pull/9554)) `[снипет]`

### Infuse (Firecore) `[док]` — эталон тач-жестов
- iPhone/iPad: **2 пальца — play/pause; double-tap слева/справа — ±10 с (повторные тапы накапливаются); тап/драг влево-вправо — перемотка (длиннее драг — дальше); вертикальный драг по левой половине — яркость, по правой — громкость**. ([Playback Controls, обновлено 06.05.2026](https://support.firecore.com/hc/en-us/articles/215090987-Playback-Controls))
- Mac: `←/→` ±15 с, `⌘←/→` глава, `⌃⌘P` PiP, `Shift+[ / ]` скорость, `⌃⌘A` цикл аудио, `⌃⌘G` вкл/выкл субтитры. Apple TV: края тач-панели — ±10 с **или** глава (настройка), удержание — ускоренная перемотка, «jog-wheel» на паузе, свайп вниз — параметры. (там же)

### mpv (osc) и IINA `[док]`
- mpv: `Ctrl+←/→` — к предыдущему/следующему субтитру, `Ctrl+Shift+←/→` — **подстройка задержки субтитров**, `[`/`]` — скорость ±10 %, `{`/`}` — вдвое, `Backspace` — вернуть 1×, `Shift+Backspace` — **отменить последний seek** (после `Shift+Ctrl+Backspace` — вернуться к помеченной позиции). ([руководство mpv](https://mpv.io/manual/master/))
- IINA: построен на mpv; заявляет PiP, настраиваемый OSC, главы, превью-миниатюры, **поиск субтитров онлайн и интеллектуальное сопоставление локальных**, настраиваемые клавиши/жесты, историю. ([README IINA](https://github.com/iina/iina/blob/develop/README.md), [iina.io](https://iina.io/))

### Stremio `[док]` — свежие релизы, самый близкий ориентир по объёму «фишек»
- Обновление ПО v6.2.0 (07.12.2026): **вторичный язык субтитров и вторичный аудиоязык** (предпочтительные языки фильтруют список); **автосинхронизация субтитров** (платно, «Auto-Sync Subtitle», находит лучший тайминг и помечает дорожку); **время окончания** по клику на время рядом с треком — с учётом скорости; на телефонах меню субтитров — bottom sheet с языковыми чипами, видео приподнимается, чтобы субтитры были видны; скрытие непредпочтительных языков; стилевые теги `{\an8}`/`{\i1}` больше не показываются как текст. ([блог #92](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/))
- Обновление (23.09.2026): язык субтитров/аудио **переносится на следующую серию** при запойном просмотре; при наведении на трек — **превью с таймкодом**; при смене скорости — **индикатор на экране**; задержка субтитров шагами по 100 мс с ускорением при удержании и **сохраняется при выключении/включении субтитров**; `Escape` выходит из плеера, только если не fullscreen; превью следующей серии размыто для непросмотренных (антиспойлер); стилизованные ASS-субтитры могут сохранять оформление. ([блог #85](https://blog.stremio.com/stremio-tech-update-85-stremio-desktop-and-stremio-web-update/))

### VLC, PotPlayer, MX Player `[снипет/док]`
- VLC: открытый мультиформатный плеер; iOS-версия имеет документацию по жестам/базовому использованию ([docs.videolan.me](https://docs.videolan.me/vlc-user/ios/3.X/en/basic/index.html), [официальный сайт](https://www.videolan.org/vlc/download-ios.php)). В рамках этого ресёрча детальные настройки VLC 4 не проверялись.
- PotPlayer: официальная страница акцентирует аппаратное декодирование и поддержку множества форматов ([potplayer.daum.net](https://potplayer.daum.net/)); это Windows-эталон «всеядности», которую веб-плеер без транскодирования не повторит.
- MX Player: аппаратное декодирование «HW+», настраиваемые жесты (яркость/громкость/перемотка свайпами, блокировка сенсора) — по обзорам `[снипет: XDA, mx.j2inter.com/features]`. Вывод для веба: **жесты экономии глаз/ушей (яркость/громкость) — норма мобильных плееров**, но в браузере яркость — только программная (CSS-фильтр/оверлей), системную не изменить.

### Открытые библиотеки `[док]`
| Библиотека | Что важно в 2026 |
|---|---|
| **hls.js** | MSE + **Managed Media Source** там, где MSE нет (Safari iOS 17.1+); fMP4/CMAF-сегменты идут в MSE без ремукса, MPEG-2 TS/аудио — ремукс в fMP4 в Web Worker; VOD, live, LL-HLS; альтернативные аудио/субтитры, `audioPreference` для аудиоописания; `isSupported()` → MSE-путь, иначе `canPlayType('application/vnd.apple.mpegurl')` → нативный src. ([README](https://github.com/video-dev/hls.js)) |
| **dash.js** | Reference-клиент DASH через MSE/EME; `MediaPlayer().create()`, `initialize(video, url, autoplay)`, `updateSettings({streaming:{abr:{autoSwitchBitrate:{video:false}}}})` — ручной битрейт; LL-настройки `delay.liveDelay`, `liveCatchup`. ([wiki](https://github.com/dash-industry-forum/dash.js/wiki/Low-Latency-streaming), Context7: примеры `abr.html`, `initial-bitrate.html`) |
| **Shaka Player** | DASH + HLS (+ экспериментально MKV/офлайн в IndexedDB); буфер: `streaming.bufferingGoal`, `rebufferingGoal`, `bufferBehind`; в доках прямо сказано, что дефолты консервативны и подбираются под контент. ([README](https://github.com/shaka-project/shaka-player), [buffering config](https://github.com/shaka-project/shaka-player/blob/main/docs/tutorials/network-and-buffering-config.md)) |
| **Video.js 10** | Вышел стабильный v10: «modern, modular, composable media player framework for Web and React»; в changelog — релизы вплоть до 10.9/10.10 (декабрь 2026), фичи вроде меню настроек в live-скинах. ([репозиторий](https://github.com/videojs/video.js), [changelog](https://github.com/videojs/video.js/blob/master/CHANGELOG.md)) |
| **Plyr, Vidstack, Media Chrome** | В README — объединение команд и **только security-обновления**: Plyr доступен для поддержания, Vidstack — до января 2028, Media Chrome рекомендует Video.js 10. ([Plyr](https://github.com/sampotts/plyr), [Vidstack](https://github.com/vidstack/player), [Media Chrome](https://github.com/muxinc/media-chrome)) |
| **ArtPlayer / DPlayer** | ArtPlayer: `.vtt/.ass/.srt`, плагины hls/dash-control, vtt-thumbnail, данмаку, горячие клавиши. ([README](https://github.com/zhw2590582/ArtPlayer)) DPlayer: данмаку, скриншоты, горячие клавиши, переключение качества, превью, HLS/FLV/DASH. ([README](https://github.com/DIYgod/DPlayer)) Оба хороши как источник идей-плагинов; для KADR — не основа (данмаку не нужен, стиль свой). |

---

## 3. Рекомендации «делать так» (16 штук)

| # | Рекомендация | Тема | Effort | Impact | Зоны файлов |
|---|---|---|---|---|---|
| R01 | **Шестерёнка «Параметры» в OSD** — одна точка входа (Speed · Quality · Audio · Subtitles), сгруппированные списки с текущими значениями, фокус-ловушка, Esc закрывает меню, а не плеер | 1,3,4 | M | Высокий | `ui/src/App.tsx`, `player.css` |
| R02 | **Скорость 0.25–2× + явный pitch preserve + HUD-индикатор**; временные `[`/`]` и сброс `Backspace`; удержание `>`/`<` | 4 | S | Высокий | `ui/src/App.tsx`, `settingsPrefs.ts`, `player.css` |
| R03 | **Онлайн-ветка: hls.js для `.m3u8`, dash.js для `.mpd`, «Авто» + ручной уровень**; не тащить оба радикально — выбирать по расширению/кандидату | 4,7 | L | Высокий | `ui/src/App.tsx`, `player.css`, `crates/sc-cli` (task-53) |
| R04 | **Аудио: выбор дорожки + persist; нормализация/boost — сдержанно** (hls.js `audioTracks`, серверный выбор трека для локальных файлов; громкость native ≤1, boost — WebAudio с лимитером, по умолчанию выкл.) | 3 | L | Средний | `ui/src/App.tsx`, `player.css`, `crates/sc-services`, `sc-cli` |
| R05 | **Субтитры: типы дорожек (subtitles/captions/SDH/descriptions), offset ±100 мс с удержанием-ускорением, позиция/шкала XL, запоминание offset** | 2 | M | Высокий | `ui/src/App.tsx`, `settingsPrefs.ts`, `player.css`, `settings.css` |
| R06 | **Поиск по субтитрам (транскрипт)**: сервер ищет по уже распарсенным VTT, UI — панель с таймкодами и переходом по клику | 2 | M | Средний | `crates/sc-cli`, `sc-subtitles`; `ui/src/App.tsx`, `player.css` |
| R07 | **Клавиатура и пульт: YouTube-совместимый набор** — J/K/L, 0–9, F, C, Shift+N/P, ←/→ ±10 с **всегда** (и при видимом OSD), `Escape` из fullscreen не выходит из плеера; подсказки в `title`/`aria-keyshortcuts` | 1 | S–M | Высокий | `ui/src/App.tsx` |
| R08 | **Media Session API**: play/pause/seekbackward/seekforward/seekto, позиция, метаданные | 1 | S | Средний–Высокий | `ui/src/App.tsx` |
| R09 | **Тач-жесты как в Infuse/YouTube**: double-tap по половинам ±10 с с накоплением, вертикальный свайп: левая половина — яркость (оверлей), правая — громкость; горизонтальный драг — seek с превью; 44 px и `touch-action` | 6 | M | Высокий (моб.) | `ui/src/App.tsx`, `player.css` |
| R10 | **PiP + кастинг + фолбэки fullscreen**: `requestPictureInPicture`, Remote Playback, `video.webkitEnterFullscreen()` для iPhone; кнопки скрывать, если API недоступен | 1,6,7 | S–M | Средний | `ui/src/App.tsx`, `player.css` |
| R11 | **Сегменты intro/outro/recap и главы**: модель + API `/timeline`, кнопка «Пропустить интро» по данным (а не «после 30–60 с»), наконец подключить `prefs.skipIntro`; главы — метки на треке и переход `Ctrl+←/→` | 5 | L | Высокий | `crates/sc-core`, `sc-store`, `sc-cli`, `sc-services`; `ui/src/App.tsx`, `player.css` |
| R12 | **Автопереход серии — отполировать**: тизер следующей серии (номер, название), старт отсчёта в титрах при наличии сегмента, «Смотреть сразу/Отмена» уже есть — добавить отложить на 30 с и предзагрузку метаданных следующей | 5 | S–M | Средний | `ui/src/App.tsx`, `player.css` |
| R13 | **Превью-скраббер**: спрайт-лист + WebVTT `#xywh=`, ленивая загрузка, пузырёк с таймкодом при hover/focus, полоса буфера `video.buffered` и метки глав на треке | 5,7 | M–L | Средний | `crates/sc-services` (новая генерация), `sc-cli`; `ui/src/App.tsx`, `player.css` |
| R14 | **«Для гиков» (P3): статистика воспроизведения** (разрешение, уровень/битрейт, буфер вперёд, dropped frames, TTFB, скорость), **A-B повтор**, **закладки** | 4,5 | M | Средний/Низкий | `ui/src/App.tsx`, `player.css`, `crates/sc-store`, `sc-cli` |
| R15 | **Производительность**: `preload="metadata"` по умолчанию (только активный `<video>` — `auto`), `poster`, `MediaCapabilities.decodingInfo` для выбора кодека, `requestVideoFrameCallback` для покадровых оверлеев, MSE+Worker только для онлайн | 7 | S–M | Средний | `ui/src/App.tsx` |
| R16 | **Библиотечная стратегия**: не начинать новое на Plyr/Vidstack/Media Chrome; UI плеера оставить своим (стиль «Дымки» и ТВ-фокус уже готовы), транспорт брать точечно: hls.js (+dash.js при реальной нужде) — поток, Video.js 10 — кандидат, только если понадобится готовый скин/меню | — | — | Стратег. | `ui/package.json` (только при решении) |

**Порядок внедрения (предложение).** Волна 1 (дни, низкий риск): R02, R07, R08, R10, R15-preload. Волна 2 (неделя): R01, R05, R09, R12. Волна 3 (зависит от бэкенда/онлайна): R03, R11, R13, R04, R06. Позже: R14, watch-party.

### Короткие шпаргалки (не готовый код; API сверены с доками)

**R02 · скорость.** Расширить союз `PlaybackSpeed` до `0.25|0.5|0.75|1|1.25|1.5|1.75|2`, нормализацию в `normalizeSpeed` и серверную схему настроек обновить согласованно.
```ts
type PlaybackSpeed = 0.25 | 0.5 | 0.75 | 1 | 1.25 | 1.5 | 1.75 | 2;
const v = videoRef.current!;
v.defaultPlaybackRate = v.playbackRate = rate;
v.preservesPitch = true; // современный стандарт; старые Safari — webkitPreservesPitch [не проверено]
```
Как у YouTube/Plex: при удержании `>`/`<` — циклическая скорость 1→1.25→1.5→2 и обратно; `Backspace` возвращает 1×. При смене скорости показывать HUD 1.2 с (`role="status"`), как в Stremio v6.2.0.

**R03 · hls.js (VOD).** Дефолты из `docs/API.md`: `enableWorker: true`, `lowLatencyMode: true` (для VOD стоит `false`), `maxBufferLength: 30`, `maxMaxBufferLength: 600`, `backBufferLength: Infinity`, `capLevelToPlayerSize: false`.
```ts
const hls = new Hls({ enableWorker: true, lowLatencyMode: false, capLevelToPlayerSize: true,
                      maxBufferLength: 30, backBufferLength: 30 });
hls.loadSource(src); hls.attachMedia(video);
hls.currentLevel = -1; // «Авто»: ABR; ручное качество: hls.currentLevel = index по hls.levels[i].height
hls.on(Hls.Events.ERROR, (_e, d) => { if (!d.fatal) return;
  if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError(); // не чаще раза в ~5 с по докам
  /* NETWORK_ERROR после исчерпания retry-политик → следующий кандидат (см. task-53) */
});
```
Ветвление как в примере hls.js: `Hls.isSupported()` → MSE/Worker-путь; иначе `video.canPlayType("application/vnd.apple.mpegurl")` → нативный HLS (Safari/iOS). Для DASH: `dashjs.MediaPlayer().create().initialize(video, mpdUrl, false)`, ручной уровень — `abr.autoSwitchBitrate.video: false` + `setQualityFor("video", idx)` (индекс, а не высота). В меню качества показывать: `Авто · 1080p ~6.0 Мбит/с` и ручные уровни из `hls.levels` (`height`, `bitrate`, `videoCodec`).

**R05 · субтитры.** Сейчас все `<track>` — `kind="subtitles"`. Ввести маппинг по метаданным sidecar (имя файла/язык → тип): `sdh|cc|для слабослышащих` → `captions`, `audio description|комментарий` → `descriptions`, иначе `subtitles`; подпись в списке — `RU · SDH`, `EN · CC`. `::cue` принимает ограниченный набор свойств (комментарий в `settings.css` 16–17), поэтому позиция/шрифт/зазор сверх текущего — только собственным рендером cues (`track.mode = "hidden"`, рисовать `cues` в `div` с `aria-live` выключенным) — делать, когда понадобится ASS/позиция; пока — CSS-переменные + шкала S/M/L/XL.
```ts
// offset хранить в prefs.subtitleOffsetMs (поле уже есть в прогрессе: sc-core/src/progress.rs)
// шаг 100 мс; при удержании кнопки — ускорять (Stremio v6.2); применить к активной дорожке и запомнить
```

**R07 · клавиши.** Сейчас `←/→` работают только при скрытом OSD; `if (playing && !visible && k.startsWith("Arrow"))`. Сделать таблицу диспетчера единой и не трогать поля ввода:
```ts
if (e.target instanceof HTMLElement && e.target.closest("input,textarea,[contenteditable],.seek-track")) return;
// Space/K — toggle; J/L — ±10 с; 0..9 — доля длительности; M — mute; F — fullscreen; C — субтитры;
// Shift+N/P — след./пред. серия; [ / ] — шаг скорости; Esc — сначала закрыть меню/fullscreen, затем выйти
```
`?`-оверлей (task-17) дополнить разделом «В плеере». На кнопках OSD — `title="… (f)"` / `aria-keyshortcuts="F"`.

**R08 · Media Session** `[док: MDN]` (ограниченная доступность — проверять наличие):
```ts
if ("mediaSession" in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title, artist: showName ?? "KADR", album: "KADR" });
  navigator.mediaSession.setActionHandler("seekbackward", (d) => seek(pos - (d.seekOffset ?? 10)));
  navigator.mediaSession.setActionHandler("seekto", (d) => { if (d.seekTime != null) seek(d.seekTime); });
  try { navigator.mediaSession.setPositionState({ duration, playbackRate: video.playbackRate, position: pos }); } catch {}
}
```
Не забыть `play`, `pause`, `seekforward`, `nexttrack`/`previoustrack` (Series). Обновлять `setPositionState` на `ratechange`/`seeked`/`loadedmetadata`.

**R09 · жесты (эскиз).** Двойной клик сейчас занят fullscreen'ом на `onDoubleClick` — на тач-устройствах его нужно развести с double-tap. Логика в `pointerup` для `pointerType !== "mouse"`, порог сдвига ~10 px, окно ~300 мс, накопление серии тапов (Infuse: «multiple taps can be used»): `dir = x < rect.width/2 ? -1 : 1; seek(pos + dir * 10);` + HUD «−10 с / +10 с». Вертикальный свайп: правая половина — `volume = clamp(startVol − dy / height)`, левая — `brightness` оверлея (`filter`/`opacity` слоя поверх видео; системную яркость iOS/Android веб не меняет). `touch-action: none` на зоне жеста, `user-select: none`; во время свайпа не переключать OSD.

**R11 · сегменты.** Модель по образцу Jellyfin Media segments + главы:
```rust
pub enum SegmentKind { Intro, Recap, Credits, Preview, Commercial }
pub struct MediaSegment { pub kind: SegmentKind, pub start_ms: u64, pub end_ms: u64, pub source: String } // "manual|nfo|detected"
// GET /api/play/{source_id}/timeline -> { chapters:[{start_ms,title}], segments:[...], trickplay:{vtt,sprite} }
```
Источники: главы из контейнера/`.nfo`/`ffprobe -show_chapters` (если решим добавить зависимость ffmpeg на сервере — сейчас в `crates` вызовов ffmpeg/ffprobe нет) `[код]`; ручные маркеры; позже — детекция в духе Intro Skipper. UI: кнопка «Пропустить интро» появляется при `start_ms ≤ pos < end_ms − 2000`, клик → `seek(end_ms/1000)`; для `credits` — «Следующая серия»/отсчёт; глава — `seek` по метке. `prefs.skipIntro` наконец начинает управлять автопоказом/автопропуском.

**R13 · превью.** WebVTT-спрайт (подход, который поддерживают Jellyfin Trickplay, плагин ArtPlayer, DPlayer thumbnails):
```vtt
WEBVTT
00:00:00.000 --> 00:00:10.000
sprite-001.webp#xywh=0,0,160,90
00:00:10.000 --> 00:00:20.000
sprite-001.webp#xywh=160,0,160,90
```
```css
.my-seek-thumb { width: 160px; height: 90px; background: url(sprite-001.webp) no-repeat;
  background-position: -160px 0; background-size: 800px 450px; } /* тайл 5×5 */
```
Генерировать лениво при первом «намерении скроллить» (`pointerenter` + 150–200 мс задержка), интервал 10 с, WebP, кэш по `hash(путь, mtime, size)` в `data/`; для 2-часового фильма это 720 кадров = ~29 тайлов 5×5. Команда-эскиз: `ffmpeg -skip_frame nokey -i in.mkv -vf "fps=1/10,scale=160:-2,tile=5x5" -q:v 4 sprite-%03d.webp` — **схема, проверить на реальных файлах** (частота ключевых кадров влияет на точность). Пока серверной генерации нет — куб с таймкодом + полоса буфера `video.buffered` и метки глав уже полезны.

**R15 · производительность.** `preload="metadata"` на `<video>` (у KADR один активный `<video>` с `auto` — для локального файла это ок, но для каталога/мобильного интернета не отдавать лишний диапазон). `poster` = кадр из каталога; нативный decode аппаратный, его нельзя «включить» из JS, но можно подсказать выбор кодека:
```ts
const dec = await navigator.mediaCapabilities.decodingInfo({ type: "media-source", // или "file"
  video: { contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"', width: 1920, height: 1080, bitrate: 6e6, framerate: 24 },
  audio: { contentType: 'audio/mp4; codecs="mp4a.40.2"', channels: "2", bitrate: 128000, samplerate: 48000 } });
// dec.powerEfficient — кандидат для аппаратного декодирования; в Safari API ограничен [не проверено]
```
- **Вывод по WebCodecs** `[док: MDN, "Limited availability"]`: не заменять им `<video>` в основном воспроизведении — это низкоуровневый декодер (нужен свой рендерер/синхронизация/звук). Применение в KADR: генерация превью/кадров для скраббера на клиенте (опционально), покадровая обработка. `requestVideoFrameCallback` — Baseline с октября 2024, годится для покадровых оверлеев/статистики (meta: `mediaTime`, `presentedFrames`, `expectedDisplayTime`).
- **MSE**: hls.js на fMP4 передаёт CMAF без ремукса, TS ремуксит в Worker — для онлайн-источников это база (task-53). Для локальных файлов MSE не нужен: прогрессивный Range/206 уже работает.
- **iOS**: `ManagedMediaSource` — ограниченная доступность, iOS 17.1+ (MDN/hls.js README); iPhone Safari и Fullscreen API — известная боль: `documentElement.requestFullscreen` на iPhone недоступен, нужен `video.webkitEnterFullscreen()` `[не проверено — нужен тест на устройстве]`. PiP: `requestPictureInPicture` — limited availability (MDN), в Safari исторически свои вебкит-хуки; проверять `document.pictureInPictureEnabled` и наличие метода, иначе кнопку не показывать.

**R14 · статистика/A-B/закладки (P3).** Статистика: `videoWidth/Height`, `video.getVideoPlaybackQuality()` (`totalVideoFrames`, `droppedVideoFrames`), текущий уровень из hls.js, `buffered` (секунды вперёд), `performance.getEntriesByType("resource")` для TTFB манифеста/сегмента, `playbackRate`. A-B: две метки `[a,b]`, по `timeupdate` при `pos ≥ b` → `seek(a)`; индикатор на треке. Закладки: `{titleId, sourceId, timeMs, note, createdAt}` в `sc-store` + UI-маркеры. Watch-party: Plex вернул Watch Together 15.12.2026 — значит спрос есть, но для локального KADR это поздняя функция; технически можно оттолкнуться от существующего `/api/remote/*` (pairing/state/commands), нужен транспорт с малой задержкой (WebSocket) и ведущий (host) с периодической сверкой позиции `[идея, не проверялось]`.

---

## 4. Темы (1)–(7): сжатый вывод

1. **OSD и контролы.** Тренд — крупные тач-зоны и минимум хрома поверх видео; второстепенное (скорость, качество, аудио, субтитры) прячется за одной шестерёнкой, но первоуровневые вещи (play/±10/трек/звук/субтитры/fullscreen) остаются на панели. KADR уже близок к этому по составу; не хватает шестерёнки, индикатора скорости и честной клавиатуры. Reduced-motion у KADR уже системный (`.kadr-next`).
2. **Субтитры.** Планка: 4–5 ступеней размера, фон/тень/обводка, частичная прозрачность, выбор языка списком (а не только циклом), отметки SDH/CC/audio-description, ручная задержка. Автосубтитры (речь→текст) — отдельный ML-проект, в KADR не нужен; поиск по репликам возможен уже сейчас, т.к. VTT парсится на сервере.
3. **Аудио.** Выбор дорожки — обязательный минимум для фильмов с дубляжом/оригиналом; нормализация громкости — серверная при транскодировании; boost выше 100 % — спорная функция, делать только с компрессором-лимитером и предупреждением (клиппинг), по умолчанию выкл. `createMediaElementSource` работает для same-origin (наш `/api/play`), но «перехватывает» аудиовыход элемента — нужно тщательно подключать к `AudioContext.destination` `[док: MDN]`.
4. **Качество.** «Авто» по умолчанию + ручной выбор + показ текущего и доступных уровней; скорость 0.5–2× — индустриальный стандарт, у KADR пока 3 ступени до 1.5×; pitch preserve по умолчанию включён в современных браузерах, но полагаться на дефолт без явной установки не стоит. Статистика — не для всех, но незаменима для отладки буферизации онлайн-источников.
5. **Удобство.** Главы, типизированные сегменты intro/outro/recap (Jellyfin), превью-скраббер (Jellyfin/ArtPlayer/DPlayer/Stremio), A-B, закладки, продолжение с места (у KADR уже есть), skip intro/outro (кнопка), автопереход с отсчётом (есть), watch-party (Plex; поздно). «Продолжить» уже надёжно сохраняется — сохранить это при рефакторинге.
6. **Мобильный веб и тач.** Жесты Infuse/YouTube: double-tap по половинам ±10 с, свайпы, удержание; у KADR сейчас тап по поверхности только показывает/скрывает OSD. Крупные тач-цели (≥44 px), `playsInline` уже есть, нужно позаботиться о fullscreen/PiP на iOS и о safe-area.
7. **Производительность.** `<video>` + аппаратный декодер — основной путь; MSE/Worker — для HLS/DASH; WebCodecs — вспомогательно (превью/кадры). fMP4/CMAF предпочтительнее TS для онлайн. Беречь: Range/206, кэширование, `preload`, постер, `Transform`-анимации (уже). Для локальной библиотеки главный резерв производительности не в WebCodecs, а в серверной подготовке (ffmpeg-транскодирование/ремукс, превью, сегменты), которой в `crates` сейчас нет `[код]`.

---

## 5. Что не проверено / ограничения

- Динамических замеров KADR (Lighthouse, буферизация на реальном MKV/4K, TTFB) в этой задаче не было — только чтение кода.
- Поведение iPhone Safari (`requestFullscreen` vs `webkitEnterFullscreen`, PiP) и Remote Playback/Cast — по памяти + MDN-статусам «limited availability»; требуется проверка на устройствах.
- Netflix/YouTube TV-пульт, детальные настройки VLC 4, PotPlayer — не открывались/не проверялись; по ним выводов сверх очевидного нет.
- Числа дефолтов hls.js и названия опций Shaka/dash.js — из документации библиотек на дату ресёрча; перед реализацией сверить с версией в `package.json` (после добавления зависимости).

## 6. Ключевые источники

- YouTube: [клавиши](https://support.google.com/youtube/answer/7631406?hl=en), [Captions options](https://support.google.com/youtube/answer/100078?hl=en&co=GENIE.Platform%3DDesktop), [транскрипт](https://support.google.com/youtube/answer/15930243?hl=en)
- Netflix: [вид субтитров](https://help.netflix.com/en/node/100267), [языки аудио/субтитров](https://help.netflix.com/en/node/372), [скорость](https://help.netflix.com/en/node/116584), [Audio Description](https://help.netflix.com/en/node/25079)
- Apple: [ТВ-плеер: управление](https://support.apple.com/guide/tvapp/control-playback-atvb5e386e66/web)
- Plex: [скорость](https://support.plex.tv/articles/video-playback-speed-controls/), [Skip Intro](https://support.plex.tv/articles/skip-content/), [Auto-Sync Subtitles](https://support.plex.tv/articles/auto-sync-subtitles/), [Watch Together возвращается](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/)
- Jellyfin: [Media segments](https://jellyfin.org/docs/general/server/metadata/media-segments/), [Intro Skipper wiki](https://github.com/intro-skipper/intro-skipper/wiki), [Jellyscrub README](https://github.com/nicknsy/jellyscrub/blob/main/README.md)
- Firecore Infuse: [Playback Controls](https://support.firecore.com/hc/en-us/articles/215090987-Playback-Controls)
- mpv: [руководство](https://mpv.io/manual/master/); IINA: [README](https://github.com/iina/iina/blob/develop/README.md), [сайт](https://iina.io/)
- Stremio: [Tech Update #85 (23.09.2026)](https://blog.stremio.com/stremio-tech-update-85-stremio-desktop-and-stremio-web-update/), [Tech Update #92 (07.12.2026)](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/)
- VLC: [iOS docs](https://docs.videolan.me/vlc-user/ios/3.X/en/basic/index.html); MX Player: [features](https://mx.j2inter.com/features), [FAQ](https://mxplayer.net/faq.html); PotPlayer: [сайт](https://potplayer.daum.net/)
- Библиотеки: [hls.js](https://github.com/video-dev/hls.js) (+ [API.md](https://github.com/video-dev/hls.js/blob/master/docs/API.md)), [dash.js](https://github.com/dash-industry-forum/dash.js) (+ [wiki LL](https://github.com/dash-industry-forum/dash.js/wiki/Low-Latency-streaming)), [Shaka Player](https://github.com/shaka-project/shaka-player), [Video.js](https://github.com/videojs/video.js), [Plyr](https://github.com/sampotts/plyr), [Vidstack](https://github.com/vidstack/player), [Media Chrome](https://github.com/muxinc/media-chrome), [ArtPlayer](https://github.com/zhw2590582/ArtPlayer), [DPlayer](https://github.com/DIYgod/DPlayer)
- MDN: [MediaSession.setActionHandler](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setActionHandler), [MediaSession.setPositionState](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setPositionState), [Picture-in-Picture API](https://developer.mozilla.org/en-US/docs/Web/API/Picture-in-Picture_API), [WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API), [requestVideoFrameCallback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback), [ManagedMediaSource](https://developer.mozilla.org/en-US/docs/Web/API/ManagedMediaSource), [createMediaElementSource](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaElementSource)
