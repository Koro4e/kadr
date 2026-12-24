# Продуктовые фичи KADR 2026: что реально повышает вовлечённость и удобство

**Дата:** 22.12.2026. **Роль:** research-features. **Вопрос:** какие функции медиатек и стримингов (Plex, Jellyfin, Emby, Kodi, Infuse, Stremio, MUBI, Letterboxd, Netflix, YouTube, Spotify и open-source плагины) стоит добавить в KADR — локальную кинотеку на Rust + React/TS — и в каком порядке.
**Границы:** только легально — локальные файлы, открытые API метаданных (TMDB), официальные ссылки «Где смотреть». Никаких торрентов, P2P, DRM-обхода и офлайн-кэширования чужих потоков.

---

## 1. Метод и оговорки о доказательствах

- **Проверено:** релиз-ноуты и блоги 2025–2026 (Jellyfin 10.11.0 / 12.0, Plex «What we shipped in 2026», Stremio Tech Update #92, Netflix AI Discover, YouTube Made On YouTube 2026, Spotify 2025–2026), описания open-source плагинов (Jellyfin Enhanced, JellyNext, KefinTweaks, Mind the Gaps, Jellyscribe, WatchState, Kodi 22 «Piers», Infuse, Emby 4.9), обсуждения Reddit через поисковые сниппеты, документация TMDB, живой API KADR `:8788` и исходники (`ui/src/App.tsx`, `crates/sc-cli/src/server.rs`, `crates/sc-metadata/src/tmdb.rs`).
- **НЕ проверено напрямую:** Letterboxd Journal и kodi.tv отдали 403 при fetch — факты о них из поисковых сниппетов и вторичных СМИ; Reddit-треды доступны только сниппетами (качественный сигнал, не статистика); GitHub-страницы открылись оболочкой без README — детали плагинов из описаний в выдаче.
- **Про числа:** ни один источник не даёт измеримого прироста «фича → retention» для домашней медиатеки — такие цифры не установлены и не приводятся. Все Impact — **экспертная оценка**, опирающаяся на то, какие фичи проекты выпускают и что сообщество возвращает годами (Plex вернул Watch Together после «сотен комментариев и тысяч голосов» — [Plex Blog, 15.12.2026](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/)).
- **Как мерить эффект:** локальный счётчик событий (открытие полки, старт, % досмотра, возврат на следующей серии, добавления в «Смотреть позже», оценки). Наружу ничего не отправлять (обещание «данные только на этом компьютере», task-20).

---

## 2. Что в KADR уже есть / в работе (не дублируем)

Проверено 22.12: README (состояние 16:00+), `GET :8788/api/health` → `catalog_titles:54, metadata.available:true`; `GET /api/catalog?limit=3` → поля `artwork, cast, external_ids, genres, id, kind, original_title, rating, seasons_count, synopsis, title, year`; `GET /api/titles/{id}` → `episodes[]` с `air_date`, `runtime_minutes` (18 эпизодов «Во все тяжкие» с датами); реестр задач task-1…53; grep `App.tsx` (watchlist, коллекции, трейлеры, статистика, mood, Trakt — 0 вхождений).

| Уже есть / в работе | Подтверждение | Примечание |
|---|---|---|
| Каталог, фильтры жанр/год/рейтинг, сортировки; `/api/catalog` умеет `genre`, `year_from`, `min_rating`, `sort` (RatingDesc, YearDesc, YearAsc, TitleAsc) | server.rs:685–693, 842–868; task-23 | UI фильтрует на клиенте (README) |
| Поиск с историей, `/` и `?`, объяснимые рекомендации, «Похожее» | task-17, task-43; `/api/titles/{id}/related` | причина рекомендации правится (task-43) |
| «Продолжить просмотр», прогресс, автопереход следующей серии с отсчётом, `autoplay_next`, `skip_intro` | task-16, 29, 30, 31; README | `skip_intro` сохраняется, реальный пропуск интро не подтверждён |
| Избранное `/api/favorites`, «Моё» (Продолжить/Избранное/История) | README; task-4/16 | — |
| Деталка: о/актёры/серии/похожее; «Где смотреть» (JustWatch→TMDB, RU, атрибуция) | task-22, 26; `WatchProviders.tsx` | — |
| Настройки (скорость, субтитры, автозапуск, reduced motion), экспорт/импорт `/api/export` `/api/import`, сброс прогресса, trust-панель, онбординг, a11y | task-15, 18, 19, 20 | — |
| «Новое в библиотеке» + бейдж «Новинка» + сортировка «Сначала новые» | task-44 (in_progress) | — |
| Ручное сопоставление TMDB (`MatchDialog`), OpenSubtitles (API, opt-in) | task-38, task-5 | — |
| Детский режим + PIN | task-45 (pending) | уже заведено, не дублируем |
| LAN-пульт / синхронизация устройств (WebSocket, токен/QR) | task-37 (in_progress) | идея «LAN-пульт» закрыта этой задачей |
| Плагины и онлайн-источники | task-47…53; docs/plugins-architecture.md, docs/sources-engine.md | KADR-специфика, не дублируем |

**Вывод:** базовое ядро медиасервера (полки, рекомендации, деталка, настройки, провайдеры, экспорт) уже покрыто. Следующий рычаг — **фичи поверх имеющихся данных**: «хочу посмотреть», оценки, коллекции, трейлеры/кадры, фильмография, расписание, статистика и умные полки из уже существующих сигналов.

---

## 3. Что показал рынок 2025–2026 (сжато)

- **Jellyfin.** 10.11 (19.10.2025): EF Core, внутренний backup/restore, Startup UI, кэш ([релиз](https://jellyfin.org/posts/jellyfin-release-10.11.0/)). 12.0 (07.09.2026): Modern layout по умолчанию, коллекции и плейлисты на всех экранах и на деталке, выбор источника «похожего», фильтры по языкам аудио/субтитров, ускорение Continue Watching/Next Up ([релиз](https://jellyfin.org/posts/jellyfin-release-12.0/)). Сообщество: открытый PR watchlist [jellyfin#17504](https://github.com/jellyfin/jellyfin/pull/17504); плагины [KefinTweaks](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md) (watchlist, прогресс сериалов, статистика, scrubber), [Jellyfin Enhanced](https://github.com/n00bcodr/Jellyfin-Enhanced/) (медиа-календарь, рецензии TMDB), [Mind the Gaps](https://github.com/IDisposable/jellyfin-plugin-mindthegaps) (незакрытые коллекции, фильмографии), [Jellyscribe](https://github.com/builtbyproxy/jellyfin-plugin-letterboxd) (Letterboxd/Serializd), [JellyNext](https://github.com/luall0/jellynext) (Trakt-рекомендации и новые сезоны).
- **Plex.** [Watch Together вернулся](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/) в TV-приложения; «Popular in Your Libraries» (самое пересматриваемое на сервере); правка метаданных с телефона/TV; серверные дашборды (история, топ пользователей); «Editions для сериалов»; [Plex Playback](https://www.plex.tv/blog/plex-playback-explained-how-your-year-on-plex-adds-up/) — годовой отчёт «что посмотрел, сохранил, оценил»; в мобильных релизах 2025 — auto skip intro/credits ([форум](https://forums.plex.tv/t/plex-for-mobile-android-ios-beta-release-notes/912796/1)).
- **Emby 4.9.** Group By в коллекциях, A-Z picker, отдельные сезоны/спешлы ([newreleases](https://newreleases.io/project/github/MediaBrowser/Emby.Releases/release/4.9.0.51)). **Kodi 22 «Piers»** — RC (10.10.2026), «большое число фич» ([kodi.tv](https://kodi.tv/article/kodi-22-piers-rc-1), сниппет). **Infuse** — Trakt Sync (история, прогресс, оценки, scrobbling) ([Firecore](https://support.firecore.com/hc/en-us/articles/4405098078743-Trakt-Sync)).
- **Stremio #92 (07.12.2026).** В плеере: **Estimated finish time** (общая длительность → осталось → время окончания с учётом скорости), часы, вторичный язык аудио/субтитров, фильтр «только предпочитаемые языки субтитров», авто-синхронизация субтитров ([блог](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/)).
- **Netflix AI Discover (03.11.2026, тест в США).** Старт с темы/настроения («Something Light», «Scare Me», «Family Movie Night», «Quick Watches»), уточнение, объяснение подборок словами; у каждого тайтла **«Tune Your Recommendations»** — оставить или «не рекомендовать снова» ([Newsroom](https://about.netflix.com/news/introducing-ai-discover)).
- **Letterboxd.** Video Store (11.2025): миссия — «добавлять фильмы в watchlist и, что важно, отмечать их просмотренными» ([Journal](https://letterboxd.com/journal/letterboxd-video-store), сниппет; [IndieWire](https://www.indiewire.com/news/general-news/letterboxd-video-store-pvod-1235161600/)); [Year in Review](https://letterboxd.com/journal/2026-year-in-review-faq) — персональная статистика киногода. Связка watchlist ↔ «просмотрено» ↔ оценки — ядро вовлечения.
- **YouTube (Made On YouTube 2026).** [Custom Feeds](https://blog.youtube/madeonyoutube/) — главная, перестраиваемая под настроение/интерес. **Spotify:** [Wrapped 2026](https://newsroom.spotify.com/2026-12-02/wrapped-listening-place-sound-status), [Prompted Playlist](https://newsroom.spotify.com/2026-01-22/prompted-playlists-expansion), [Shuffle против повторов](https://newsroom.spotify.com/2025-11-13/shuffle-update-fewer-repeats). **MUBI** — [тематические коллекции](https://mubi.com/en/us/collections/mubi-releases). **WatchState** — [двусторонний обмен прогрессом/отметками](https://github.com/arabcoders/watchstate/blob/master/guides/two-way-sync.md) Plex ↔ Jellyfin ↔ Emby.

**Пять паттернов:** (1) довести начатое до конца — next up, «Досмотреть», время окончания; (2) намерение отложить → watchlist, закрываемый с галочкой; (3) выбор по настроению/поводу/длительности вместо бесконечной ленты; (4) «объясни и дай поправить»; (5) персональная память/статистика и перенос состояния между серверами.

---

## 4. Каталог идей: 16 фич для KADR (Impact/Effort — оценка, 1–5)

**Impact** — польза для вовлечённости/удобства (5 — сильно меняет частоту возврата или снимает частый барьер); **Effort** — трудозатраты в текущем коде (5 — эпик с новыми сущностями, миграциями, внешними API). «Готовность данных» — то, что есть сейчас в БД/API.

| ID | Фича | Imp | Eff | Приоритет | Готовность данных |
|---|---|---|---|---|---|
| F1 | Watchlist «Смотреть позже» ↔ «Смотрел/Оценка» | 5 | 2 | **P1 (task-60)** | средняя: `favorites` есть, личных оценок нет |
| F2 | Умные полки «Досмотреть», «Начать», «Следующая серия» | 5 | 2 | **P1 (task-61)** | высокая: `progress`, `episodes`, `history` |
| F3 | Трейлеры, кадры/backdrops, фильмография актёра | 4 | 2 | **P1 (task-62)** | высокая: нужен `append_to_response=videos,images,credits` |
| F4 | Подборки/коллекции + теги | 4 | 3 | **P2 (task-63)** | средняя: нужна таблица коллекций |
| F5 | «Что посмотреть вечером» (mood/вдвоём/длительность) + случайный фильм | 4 | 2 | **P2 (task-64)** | высокая: жанры/длительность/рейтинг уже в БД |
| F6 | Расписание выхода серий + уведомления | 4 | 3 | **P2 (task-65)** | средняя: `air_date` есть; `on_the_air` — TMDB |
| F7 | Статистика просмотра (время, жанры, «итоги») | 3 | 2 | P3 | средняя: `history`, `progress`, `genres`, `runtime` |
| F8 | Рейтинги IMDb / Кинопоиск | 3 | 3 | P3 | низкая: TMDB rating + `external_ids.imdb`; Кинопоиск — нет открытого API |
| F9 | Языки аудиодорожек/субтитров, выбор по умолчанию | 3 | 3 | P3 | низкая: выбор аудио упирается в `<video>` браузера |
| F10 | Импорт watch-state Plex/Jellyfin/Emby (и экспорт KADR) | 3 | 3 | P3 | средняя: `/api/export` есть; нужна схема импорта |
| F11 | Интеграции: Trakt, Letterboxd, Telegram/Discord webhook, RSS | 3 | 4 | P3 | низкая: внешние OAuth/ключи пользователя |
| F12 | Гостевой режим (не портить вкусы и историю) | 2 | 1 | P3 | высокая |
| F13 | Достижения/бейджи | 2 | 2 | P4 | высокая |
| F14 | Персональные профили и вкусы «вдвоём» | 4 | 4 | P4 | низкая: одна БД, нет пользователей |
| F15 | «Настроить рекомендации»: нравится / не показывать | 3 | 2 | P3 | средняя |
| F16 | Умный шаффл / случайный без повторов | 2 | 2 | P4 | высокая |

> Детский режим/PIN — уже **task-45**; LAN-пульт — **task-37 (in_progress)**; плагины/онлайн-источники — task-47…53. Не переоткрываем.

### F1. Watchlist «Смотреть позже» + статусы «Смотрел / Оценка» — **P1**
- **Суть и польза:** отдельный список «Хочу посмотреть» (не избранное), ручная отметка «просмотрено», личная оценка 1–10, рядом TMDB-рейтинг и IMDb-ссылка по `external_ids.imdb`. Закрывает главный ритуал Letterboxd («добавить в watchlist → отметить просмотренным») и Plex Playback; «Избранное» сейчас смешивает «любимое» и «на потом».
- **Откуда идея:** [Letterboxd Video Store](https://letterboxd.com/journal/letterboxd-video-store), [Plex Playback Explained](https://www.plex.tv/blog/plex-playback-explained-how-your-year-on-plex-adds-up/), [KefinTweaks Watchlist](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md), [jellyfin#17504](https://github.com/jellyfin/jellyfin/pull/17504). **Сложность:** средняя — SQLite-миграция (`watchlist`, `personal_rating`), CRUD-маршруты, кнопки на карточке/деталке, вкладка в «Моём», учёт в `/api/export`/`/api/import` (v2, старый v1 читать).
- **Риски:** путаница с «Избранным» (две иконки/подписи); импорт старого бэкапа не должен ломать схему; не путать личную оценку с рейтингом TMDB в API.

### F2. Умные полки из существующих сигналов: «Досмотреть», «Начать», «Следующая серия», «Давно не смотрели» — **P1**
- **Суть и польза:** на Главной — «Досмотреть» (фильмы с прогрессом 30–89 %), «Начать сериал» (ни одного просмотренного эпизода), «Следующая серия» (SxxEyy + название + «осталось ~42 мин»), «Давно не смотрели» (≥30 дней), «Избранное на вечер». Jellyfin 12.0 отдельно ускорял Continue Watching и Next Up — самые кликабельные полки; в KADR «Продолжить» одно, а сериалу и фильму нужны разные действия; всё строится из уже имеющихся `progress`, `episodes`, `history`, `favorites`.
- **Откуда идея:** [Jellyfin 12.0](https://jellyfin.org/posts/jellyfin-release-12.0/), [KefinTweaks «Series Progress Page»](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md), Plex «Popular in Your Libraries» ([блог](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/)). **Сложность:** низкая-средняя — серверная функция `GET /api/home/rails`, UI на существующем `Rail.tsx`, без новых таблиц.
- **Риски:** дубли между полками (дедупликация, приоритет next_up → finish → start → revisit); согласовать порог «досмотреть» с `watched ≥ 90 %` (task-31); пустые полки не показывать; сериал без метаданных эпизодов не должен попадать в next_up.

### F3. Трейлеры (TMDB videos), кадры/backdrops, актёр → фильмография — **P1**
- **Суть и польза:** кнопка «Трейлер» на деталке (`videos`, type=Trailer, site=YouTube, ru→en); галерея кадров; в hero — мягкая смена backdrops; «В ролях» → фильмография персоны: что ещё есть в библиотеке + TMDB `person/{id}/combined_credits`. Трейлер снимает неопределённость «стоит ли начинать», кадры обогащают hero, фильмография превращает актёров в граф навигации (Mind the Gaps делает это плагином); `credits` и `external_ids` уже запрашиваются (`tmdb.rs:492`).
- **Откуда идея:** [TMDB Append To Response](https://developer.themoviedb.org/docs/append-to-response) (videos, images, credits), [Mind the Gaps](https://github.com/IDisposable/jellyfin-plugin-mindthegaps), Stremio #92 «Trailers play again», [Infuse](https://firecore.com/releases). **Сложность:** средняя — расширить `append_to_response` (`videos,images,content_ratings,release_dates,on_the_air`; ≤20 полей), миграция кэша, `GET /api/titles/{id}/trailer`, `GET /api/people/{id}`, модалка/внешняя ссылка (не в своём плеере).
- **Риски:** YouTube-embed трекает пользователя → iframe только по клику, по умолчанию ссылка «Открыть на YouTube»; русских трейлеров часто нет; кэшировать, чтобы не долбить TMDB; дубли персон.

### F4. Коллекции и подборки + теги — **P2**
- **Суть и польза:** свои подборки («Фильмы Нолана», «Новогоднее», «Кино по книге») с порядком и обложкой, добавление из меню карточки, блок «Входит в подборки» на деталке; теги как произвольные метки поверх жанров («для детей», «смотреть с женой»); позже — авто-подборки из TMDB `belongs_to_collection` (франшизы). Jellyfin 12.0 вынес коллекции на все экраны и на деталку, Emby добавил group-by, MUBI живёт кураторскими коллекциями — единственный способ «навести порядок в своём» без чужих рекомендаций.
- **Откуда идея:** [Jellyfin 12.0](https://jellyfin.org/posts/jellyfin-release-12.0/), [Emby 4.9](https://newreleases.io/project/github/MediaBrowser/Emby.Releases/release/4.9.0.51), [MUBI Collections](https://mubi.com/en/us/collections/mubi-releases), [KefinTweaks](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md). **Сложность:** средняя-высокая — `collections`, `collection_items`, `title_tags`, CRUD, сортировка, UI-менеджер, экспорт/импорт.
- **Риски:** перегруз Главной (уже много полок); конкуренция с «Избранным» и watchlist; теги без шаблонов превращаются в свалку.

### F5. «Что посмотреть вечером»: mood / «вдвоём» / длительность + «Случайный фильм» — **P2**
- **Суть и польза:** на Главной — чипы настроения («лёгкое и смешное», «напряжённое», «атмосферное»), компания («один», «вдвоём», «с детьми»), время («<90 мин», «≤120», «любая») → 3–5 тайтлов с причиной и «Ещё вариант»; плюс «Случайный фильм» без повторов в сессии. Netflix тестирует ровно это в AI Discover («Something Light», «Family Movie Night», «Quick Watches»), YouTube делает Custom Feeds под настроение. KADR не нужна AI-модель: фильтрация по жанрам + `runtime_minutes` + рейтингу, полностью локально.
- **Откуда идея:** [Netflix AI Discover](https://about.netflix.com/news/introducing-ai-discover), [YouTube Made On YouTube 2026](https://blog.youtube/madeonyoutube/), [Spotify daylist](https://newsroom.spotify.com/2023-09-12/ever-changing-playlist-daylist-music-for-all-day/). **Сложность:** низкая-средняя — фиксированная таблица «настроение → жанры TMDB» в `ui/src/discovery.ts` (он уже есть) и небольшой компонент; серверный `GET /api/moods` опционален.
- **Риски:** субъективность маппинга (комедия ≠ «смешно»); при 54 тайтлах легко получить пустой набор → всегда показывать ближайшие варианты и объяснять, какой критерий ослаблен; «вдвоём» без профилей — честно подписать как пересечение по жанрам.

### F6. Расписание выхода серий + уведомления о новых — **P2**
- **Суть и польза:** раздел «Расписание» (в «Моём» или на Главной): «Сегодня / Завтра / На этой неделе / Позже» для отслеживаемых сериалов (избранное/начатые), бейдж «Новая серия» и дата следующего эпизода на деталке; локальный тост/бейдж при наступлении даты. JellyNext делает «new seasons notifications», Jellyfin Enhanced — медиа-календарь; в KADR `episodes.air_date` уже есть в БД, нужен слой next/upcoming и UI.
- **Откуда идея:** [Jellyfin Enhanced](https://github.com/n00bcodr/Jellyfin-Enhanced/), [JellyNext](https://github.com/luall0/jellynext), [TMDB TV Details](https://developer.themoviedb.org/reference/tv-details) (`on_the_air`, `next_episode_to_air`). **Сложность:** средняя-высокая — `GET /api/calendar?from=&to=`, обновление TMDB по расписанию, UI-сетка по дням; напоминания внутри приложения; Web Push (VAPID, не во всех браузерах) — позже и по умолчанию выкл.
- **Риски:** «новая серия» без локального файла → только напоминание + «Где смотреть»; даты без времени и часовые пояса; завершённые сериалы без `next_episode_to_air`; push-спам → по умолчанию уведомления выключены.

### F7. Статистика просмотра: время, жанры, актёры, «итоги месяца/года» — **P3**
- **Суть и польза:** экран «Статистика» в «Моём»: часы за период, топ жанров/актёров/режиссёров, активность по дням, сериальный прогресс; карточка «Итоги года» в стиле Wrapped и PNG для шаринга. Plex выпустил Playback/Year on Plex, Spotify Wrapped — главный виральный момент, Letterboxd — Year in Review, KefinTweaks — User Statistics. Для локальной кинотеки дёшево: всё уже в `history`/`progress`.
- **Откуда идея:** [Plex Playback Explained](https://www.plex.tv/blog/plex-playback-explained-how-your-year-on-plex-adds-up/), [Spotify Wrapped 2026](https://newsroom.spotify.com/2026-12-02/wrapped-listening-place-sound-status), [Letterboxd Year in Review](https://letterboxd.com/journal/2026-year-in-review-faq), [KefinTweaks](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md). **Сложность:** низкая-средняя — агрегация `GET /api/stats?period=` из `history` и `progress`, карточки + bar-chart на CSS.
- **Риски:** точность (досмотрено vs частично, перемотки, порог 90 %); только локально (не телеметрия); пустой профиль → «нет данных», а не пустые графики.

### F8. Рейтинги IMDb и Кинопоиск — **P3**
- **Суть и польза:** рядом с TMDB-оценкой — IMDb-рейтинг и число голосов (OMDb API по `external_ids.imdb` или свой ingest); для Кинопоиска — только ссылка-поиск по названию/году. IMDb ID уже есть в БД; Plex в 2026 добавил рейтинги в NFO.
- **Откуда идея:** [OMDb API](https://www.omdbapi.com/) (бесплатный ключ, ~1000 запросов/день — [cors.dev](https://cors.dev/guides/free-movie-api)), [Plex Blog 2026](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/). **Сложность:** средняя-высокая — новый внешний провайдер + ключ пользователя, кэш 7–30 дней; открытого легального API Кинопоиска нет — скрейпинг не делаем.
- **Риски:** визуальный шум и путаница «чей рейтинг»; лимиты OMDb; ключ хранить безопасно и не светить в UI/логах.

### F9. Языки аудиодорожек и субтитров: предпочтения и быстрый выбор — **P3**
- **Суть и польза:** в плеере — панель «Аудио» (языки/названия дорожек из метаданных файла) рядом с субтитрами; в настройках — предпочитаемый и второй язык субтитров, фильтр «только предпочитаемые», запоминание выбора. Stremio #92 посвятил этому пол-релиза, Jellyfin 12.0 добавил фильтры по языкам; для русского зрителя с оригинальной дорожкой + субтитрами это ежедневный барьер.
- **Откуда идея:** [Stremio #92](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/), [Jellyfin 12.0](https://jellyfin.org/posts/jellyfin-release-12.0/), [Plex Blog 2026](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/) («smoother subtitles»). **Сложность:** высокая — в браузерном `<video>` одна аудиодорожка; выбор аудио требует ffprobe-инвентаризации/демуксинга и перезапуска с нужным треком → эпик нативного плеера. В web-first KADR реально только улучшить субтитры и их предпочтения.
- **Риски:** браузерная поддержка; старый ноутбук; не обещать «языки аудио» до нативного плеера.

### F10. Импорт watch-state из Plex/Jellyfin/Emby и экспорт KADR в их формате — **P3**
- **Суть и польза:** «Данные → Импорт из медиасервера»: Plex watch-history CSV / Jellyfin JSON, сопоставление по IMDb/TMDB ID, слияние прогресса по правилу «где дальше — та позиция»; экспорт KADR в совместимый CSV для WatchState/Trakt. Снимает страх «перееду — потеряю историю»; WatchState делает это для Plex/Jellyfin/Emby, а `/api/export` (`kadr.backup.v1`) у KADR уже есть.
- **Откуда идея:** [WatchState two-way-sync](https://github.com/arabcoders/watchstate/blob/master/guides/two-way-sync.md), [Jellyfin 10.11 backup/restore](https://jellyfin.org/posts/jellyfin-release-10.11.0/). **Сложность:** средняя — парсеры CSV/JSON, матчинг по `external_ids`, разрешение конфликтов «max position» или ручным выбором.
- **Риски:** форматы разных версий; часовые пояса; серии Plex без EID → матч по названию+сезону; файл импорта никуда не уезжает.

### F11. Интеграции: Trakt, Letterboxd/Serializd, Telegram/Discord webhook, RSS — **P3**
- **Суть и польза:** OAuth Trakt (scrobble, watchlist, ratings), авто-лог в Letterboxd/Serializd после досмотра, исходящий webhook «досмотрел X» в Telegram/Discord по URL пользователя, RSS «Новое в библиотеке». Jellyscribe уже делает Letterboxd/Serializd для Jellyfin, Infuse — Trakt; для KADR это «мост»: локальный просмотр живёт в любимом трекере, а webhook — основа семейных уведомлений и автоматизаций.
- **Откуда идея:** [Infuse Trakt Sync](https://support.firecore.com/hc/en-us/articles/4405098078743-Trakt-Sync), [Jellyscribe](https://github.com/builtbyproxy/jellyfin-plugin-letterboxd), [JellyNext](https://github.com/luall0/jellynext). **Сложность:** высокая — OAuth/токены, идемпотентность событий (`history.event_id`), ретраи, rate limits, UI привязки; всё вне локального контура → строго opt-in с предупреждением; канал реализации — декларативные плагины-нотификаторы (task-47).
- **Риски:** утечка токенов; повтор/потеря событий; нестабильность сторонних API; сложно тестировать без реальных аккаунтов.

### F12. Гостевой режим — **P3**
- **Суть и польза:** «Войти как гость» в «Дымке»: отдельная сессия не меняет основной профиль (Продолжить, рекомендации, избранное, оценки); после выхода — опционально «очистить историю гостя». Дешёвая альтернатива профилям: детский режим + PIN (task-45) — для детей, гостевой — для друзей/родственников.
- **Откуда идея:** [Plex Blog 2026](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/) (библиотеки по пользователям, топ пользователей), [Stremio #92](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/) (переключение профиля не переносит Continue Watching). **Сложность:** низкая — флаг `guest` в localStorage + серверное пространство ключей или клиентский режим «не сохранять прогресс».
- **Риски:** «гость смотрел до середины» vs «не сохранять»; пересечение с детским режимом; данные удаляются только явно.

### F13. Достижения / бейджи — **P4 (низкий приоритет)**
- **Суть и польза:** «Первый фильм», «10 фильмов за месяц», «Вся трилогия», «5 жанров», «Ночной киноман»; опираются на те же `history`/`progress`, что и F7. Геймификация иногда повышает возврат лёгких пользователей, но взрослую аудиторию может раздражать; делать после статистики.
- **Откуда идея:** паттерн потребительских приложений (вехи/достижения) в связке с [Wrapped](https://newsroom.spotify.com/2026-12-02/wrapped-listening-place-sound-status) и [Plex Playback](https://www.plex.tv/blog/plex-playback-explained-how-your-year-on-plex-adds-up/). **Сложность:** низкая — правила и SVG-иконки; лучше оформить как «вехи» в статистике, а не шумные бейджи.
- **Риски:** искусственность и игровой тон против тихой кинематографичности KADR.

### F14. Персональные профили и «кино вдвоём» — **P4**
- **Суть и польза:** несколько локальных профилей (имя, аватар) со своими избранным/прогрессом/оценками; режим «Смотрим вдвоём» — пересечение списков двух профилей. Решает корневую проблему «одна история на всех»; Plex/Jellyfin живут на пользователях, Stremio #92 отдельно чинит изоляцию Continue Watching.
- **Откуда идея:** [Plex Blog 2026](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/), [Stremio #92](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/). **Сложность:** высокая — `user_id` во всех таблицах состояния (favorites, progress, history, search_history, settings), миграции, переключатель, изоляция рекомендаций; начать проще с F12 и F5.
- **Риски:** миграция боевой БД; меняет контракты `/api/progress`, `/api/favorites`, `/api/export`; на одном ТВ без паролей это «вежливая» изоляция, не безопасность.

### F15. «Настроить рекомендации»: «не предлагать» / дизлайк жанра — **P3**
- **Суть и польза:** в меню карточки/деталки — «Не предлагать в рекомендациях» (скрыть из `/api/recommendations` и `/api/titles/{id}/related`), «Неинтересно: боевики/ужасы» по жанру, «Вернуть скрытое» в настройках. Netflix AI Discover даёт «Tune Your Recommendations» у каждого тайтла; в KADR уже есть объяснимые рекомендации — логичное продолжение.
- **Откуда идея:** [Netflix AI Discover](https://about.netflix.com/news/introducing-ai-discover), [Jellyfin 12.0](https://jellyfin.org/posts/jellyfin-release-12.0/) (настраиваемые источники рекомендаций). **Сложность:** низкая-средняя — таблица `recommendation_feedback` (или localStorage для MVP), фильтр в `/api/recommendations`, пункт меню.
- **Риски:** не прятать тайтл из каталога/поиска — только из рекомендаций; обратимость обязательна; согласовать с честными причинами (task-43).

### F16. Умный шаффл / «случайный без повторов» — **P4**
- **Суть и польза:** «Случайный фильм» в каталоге/избранном/подборке; «случайная непросмотренная серия»; память «что уже выпало» за неделю, чтобы не повторялось. Spotify обновил Shuffle именно против повторов; для 54 тайтлов ценность умеренная, зато почти бесплатно.
- **Откуда идея:** [Spotify Shuffle (13.11.2025)](https://newsroom.spotify.com/2025-11-13/shuffle-update-fewer-repeats), [KefinTweaks](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md). **Сложность:** низкая — чистая функция на клиенте + localStorage «недавно выпадали», воспроизводимый seed для тестов.
- **Риски:** на маленькой библиотеке быстро предсказуем; не подавать просмотренное как «новинку».

---

## 5. Сводная матрица приоритетов (Impact × Effort)

```
Impact ↑
  5 |            F2 ●   F1 ●
    |        F5 ○  F3 ●
  4 |        F6 ○       F4 ○
    |            F15 ○
  3 |   F12 ○      F7 ○   F10 ○  F11 ○
    |   F13 ○ F16 ○ F8 ○   F9 ○
  2 |                     F14 ○
    +-----------------------------------→ Effort
       1      2        3       4
  ● — P1 (делать первыми)   ○ — P2/P3/P4 (по очереди)
```

**Порядок и обоснование:**
1. **P1 — F2 (умные полки), F1 (watchlist + оценки), F3 (трейлеры/кадры/фильмография).** Максимальный impact при низкой/средней сложности; данные почти полностью есть; не требуют внешних аккаунтов и не ломают приватность — «последняя миля» поверх готового ядра.
2. **P2 — F5 (настроение/вдвоём/длительность), F4 (коллекции/теги), F6 (расписание).** Расширяют сценарии выбора и возврата; F5 почти целиком на клиенте; F4 и F6 требуют новых таблиц/эндпойнтов, но предсказуемы.
3. **P3 — F7 (статистика), F15 (тюнинг рекомендаций), F10 (импорт watch-state), F8 (IMDb), F11 (интеграции), F9 (языки аудио), F12 (гость).** Ценность есть, но ниже или выше зависимость от внешних сервисов/нативного плеера. F7 идёт пакетом с F15 и F1 (одни и те же сигналы `history`, оценки).
4. **P4 — F13 (бейджи), F14 (профили), F16 (шаффл)** — по остаточному принципу; F14 — большой эпик, частично закрывается F12 + F5.

---

## 6. Что НЕ рекомендуем (и почему)

- **Пиратские онлайн-кинотеатры, агрегаторы «бесплатных» потоков, торренты/P2P, парсеры пиратских каталогов** — вне правил проекта (README, «Правила»); онлайн-источники — только легальные пользовательские плагины (docs/sources-engine.md).
- **Встраивание официальных стримингов (Netflix и т.п.) в свой плеер, Widevine/PlayReady, офлайн-кэш чужих потоков** — нарушение лицензий/DRM; «Где смотреть» (JustWatch/TMDB с атрибуцией) — правильный слой.
- **Скрейпинг Кинопоиска/Иви/Okko ради рейтингов** — нет легального открытого API с приемлемыми условиями; безопаснее ссылка-поиск.
- **AI-рекомендатор с внешней LLM по умолчанию** — противоречит «частной кинотеке» и офлайн-первому режиму; mood-подбор (F5) решается прозрачной эвристикой.
- **Публичный трекинг пользователей** — внешней аналитики нет; статистика (F7) только локальная.
- **Дубли существующих задач:** «Продолжить»/автопереход (task-16/29), «Новое в библиотеке» (task-44), детский режим/PIN (task-45), LAN-пульт (task-37), рекомендации (task-43) — новые задачи их дополняют, а не заменяют.

---

## 7. Риски и ограничения обзора

- **Качество данных о влиянии:** публичных A/B-данных «фича → retention» для медиатек нет (Plex/Jellyfin/Emby их не публикуют); все Impact — оценка, не измерение. Проверять гипотезы локальными метриками (§1).
- **Волатильность источников:** релиз-ноуты 2026 (Jellyfin 12.0 от 07.09.2026, Plex от 15.12.2026, Stremio #92 от 07.12.2026, Netflix AI Discover от 03.11.2026) актуальны на 22.12.2026; функциональность сторонних сервисов регионозависима (AI Discover — тест в США на английском).
- **Не аудировалось:** лицензии и работоспособность сторонних плагинов (Jellyscribe, KefinTweaks и др.) — только референсы; совместимость с Jellyfin 12.0 (плагины 10.11 не загружаются — [релиз-ноут](https://jellyfin.org/posts/jellyfin-release-12.0/)) не проверялась.
- **Пробелы:** полнота `episodes.air_date` в боевой БД проверена на одном сериале (18 эпизодов с датами); `skip_intro` в плеере — настройка без подтверждённого пропуска (README); русские трейлеры и доступность IMDb-оценок не измерялись.

---

## 8. Ссылки (использованные источники)

- **Jellyfin:** [10.11.0](https://jellyfin.org/posts/jellyfin-release-10.11.0/) · [12.0](https://jellyfin.org/posts/jellyfin-release-12.0/) · [PR watchlists #17504](https://github.com/jellyfin/jellyfin/pull/17504) · [Enhanced](https://github.com/n00bcodr/Jellyfin-Enhanced/) · [KefinTweaks](https://github.com/ranaldsgift/KefinTweaks/blob/main/README.md) · [Mind the Gaps](https://github.com/IDisposable/jellyfin-plugin-mindthegaps) · [Jellyscribe](https://github.com/builtbyproxy/jellyfin-plugin-letterboxd) · [JellyNext](https://github.com/luall0/jellynext)
- **Plex:** [Watch Together is BACK! (15.12.2026)](https://www.plex.tv/blog/watch-together-is-back-what-else-did-we-ship-in-2026/) · [Playback Explained (09.12.2026)](https://www.plex.tv/blog/plex-playback-explained-how-your-year-on-plex-adds-up/) · [Mobile beta release notes (skip intro/credits)](https://forums.plex.tv/t/plex-for-mobile-android-ios-beta-release-notes/912796/1)
- **Emby / Kodi / Infuse:** [Emby 4.9](https://newreleases.io/project/github/MediaBrowser/Emby.Releases/release/4.9.0.51) · [Kodi 22 Piers RC 1](https://kodi.tv/article/kodi-22-piers-rc-1) · [Infuse Trakt Sync](https://support.firecore.com/hc/en-us/articles/4405098078743-Trakt-Sync) · [Infuse Release Notes](https://firecore.com/releases)
- **Stremio / Netflix / YouTube / Spotify / MUBI:** [Stremio #92](https://blog.stremio.com/stremio-tech-update-92-subtitle-auto-sync-and-many-other-features/) · [Netflix AI Discover](https://about.netflix.com/news/introducing-ai-discover) · [Made On YouTube 2026](https://blog.youtube/madeonyoutube/) · [Spotify Wrapped 2026](https://newsroom.spotify.com/2026-12-02/wrapped-listening-place-sound-status) · [Prompted Playlist](https://newsroom.spotify.com/2026-01-22/prompted-playlists-expansion) · [Spotify Shuffle 2025](https://newsroom.spotify.com/2025-11-13/shuffle-update-fewer-repeats) · [daylist](https://newsroom.spotify.com/2023-09-12/ever-changing-playlist-daylist-music-for-all-day) · [MUBI Collections](https://mubi.com/en/us/collections/mubi-releases)
- **Letterboxd / обмен данными / API:** [Video Store](https://letterboxd.com/journal/letterboxd-video-store) · [IndieWire о запуске](https://www.indiewire.com/news/general-news/letterboxd-video-store-pvod-1235161600/) · [Year in Review FAQ](https://letterboxd.com/journal/2026-year-in-review-faq) · [WatchState two-way sync](https://github.com/arabcoders/watchstate/blob/master/guides/two-way-sync.md) · [TMDB Append To Response](https://developer.themoviedb.org/docs/append-to-response) · [TMDB TV Details](https://developer.themoviedb.org/reference/tv-details) · [TMDB Watch Providers](https://developer.themoviedb.org/reference/movie-watch-providers) · [OMDb](https://www.omdbapi.com/) · [лимиты OMDb (cors.dev)](https://cors.dev/guides/free-movie-api)
- **Reddit (поисковые сниппеты):** [r/PleX «What do you wish you had more control over?»](https://reddit.com/r/PleX/comments/1q1hfas/) · [r/jellyfin «Letterboxd Watchlist Plugin»](https://reddit.com/r/jellyfin/comments/1qt066z/) · [r/JellyfinCommunity «Mind the Gaps plugin released»](https://reddit.com/r/JellyfinCommunity/comments/1wkwll8/) · [r/JellyfinCommunity «KefinTweaks v0.5»](https://reddit.com/r/JellyfinCommunity/s/4vNpfhnHiH)

---

## 9. Задачи, заведённые по итогам (P1–P3)

Созданы через `team_task_create` (описание, критерии приёмки, зоны файлов в каждой): **task-60** F1 Watchlist + «Смотрел/Оценка» (P1) · **task-61** F2 Умные полки (P1) · **task-62** F3 Трейлеры/кадры/фильмография (P1) · **task-63** F4 Коллекции/теги (P2) · **task-64** F5 «Что посмотреть вечером» + случайный фильм (P2) · **task-65** F6 Расписание серий (P2).
**Координация:** `ui/src/App.tsx`, `ui/src/views/*`, `ui/src/components/*`, `crates/sc-cli/src/server.rs`, `crates/sc-metadata/src/tmdb.rs` сейчас активно правятся другими (task-5, 16, 29–34, 37, 38, 43–45, 49–53) — перед стартом согласовать владение с лидом; новые серверные эндпойнты по возможности выносить в отдельные модули/файлы, а не в монолитный `server.rs`; боевую БД и `target/debug` не трогать.
