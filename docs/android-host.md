# KADR на Android: самостоятельный хост и автообновление

Актуальная версия приложения — в `android/app/build.gradle.kts` (см. также `android-release/latest.json`).
В APK встроен Rust-резолвер `libua_resolver.so` (см. `docs/ua-resolver-rs.md`).
APK: `android/app/build/outputs/apk/debug/app-debug.apk`; размер и SHA-256 — в `latest.json`.
Релиз: `android-release/kadr.apk` + `android-release/latest.json`, Cloudflare Pages
`kadr-app` → **https://kadr-app-a2i.pages.dev/**.

> Ниже — журнал проверок прошлых версий (1.5.x/1.4.x/1.3.x): числа, размеры APK и хеши в
> разделах «Что проверено», «Живой релиз» и примерах манифеста относятся к тем версиям,
> а не к текущей. Актуальные значения всегда берутся из `latest.json` и `build.gradle.kts`.

## Архитектура

```
MainActivity (Kotlin, WebView)
  ├─ режим «На этом телефоне» (по умолчанию)
  │    ├─ KadrCastService (foreground, connectedDevice) ─ держит уведомление и процесс
  │    │     └─ LocalServer.startAndWatch() (рабочий поток на всё время жизни сервера)
  │    │           ├─ [опционально] nativeLibraryDir/libua_resolver.so --port 8790 --host 127.0.0.1
  │    │           │      health-poll http://127.0.0.1:8790/health (до 15 с); если файла нет —
  │    │           │      в logs/resolver.log пишется «не вшит в APK», хост стартует без него
  │    │           └─ ProcessBuilder: nativeLibraryDir/libsc.so serve --port <p>
  │    │                --db filesDir/kadr.db --ui filesDir/ui/index.html
  │    │                env: SC_DATA_DIR, SC_DB, HOME, TMPDIR,
  │    │                     SC_PLUGINS_DIR=filesDir/plugins, SC_SOURCES_DEV_LOOPBACK=1,
  │    │                     SC_HOST_PLATFORM=android,
  │    │                     SC_REMOTE_ENABLED=1, SC_REMOTE_PORT=8791,
  │    │                     SC_REMOTE_BIND=0.0.0.0, [SC_TMDB_TOKEN]
  │    │           └─ health-poll http://127.0.0.1:<p>/api/health → Running
  │    └─ WebView.loadUrl("http://127.0.0.1:<p>/")
  └─ режим «Другой KADR в LAN» (fallback)
       └─ WebView.loadUrl("http://<IP-ПК>:8791/...") + KadrCastService (external)
```

- **Rust-ядро в APK.** `sc` кросс-компилируется под `aarch64-linux-android` и
  `x86_64-linux-android` и кладётся как `jniLibs/<abi>/libsc.so`. В манифесте
  `extractNativeLibs="true"` + `packaging.jniLibs.useLegacyPackaging = true`, поэтому
  PackageManager распаковывает библиотеку в `applicationInfo.nativeLibraryDir` с правом на
  исполнение (Android 10+ запрещает `exec` из записываемых каталогов приложения).
  Файл — ELF64 `DYN` (PIE) с интерпретатором `/system/bin/linker64`, `NEEDED` только
  `libdl.so`, `libm.so`, `libc.so`; сегменты `LOAD` выровнены на `0x4000` (16 КиБ, Android 15+).
- **UI-бандл.** Задача Gradle `syncKadrAssets` копирует `ui/dist/index.html` в
  `assets/ui/index.html` (сгенерированные ассеты в `app/build/generated/kadrAssets`; `.gz`
  не включается — AAPT считает `index.html` и `index.html.gz` дубликатами). При каждом
  старте `LocalServer.prepareUi()` перезаписывает `filesDir/ui/index.html` из ассетов.
- **Автопоиск видео на телефоне (1.5.0, исправлено в 1.5.1–1.5.3).** Папку для скана на телефоне добавлять не нужно.
  `MediaLibrary` (Kotlin) запрашивает у MediaStore видеофайлы (`MediaStore.Video.Media`,
  все тома) и отправляет их пути одним `POST /api/library/scan` с `files: [...]` на
  `127.0.0.1:<port>` (до 20 000 файлов; фильтр расширений тот же, что у Rust-сканера).
  Хост импортирует переданные файлы через `describe_local_file` без обхода папок —
  scoped storage может запрещать листинг каталогов, но сами медиафайлы с правом доступа
  читаются напрямую (Rust-процесс работает под тем же UID приложения). Права:
  `READ_MEDIA_VIDEO` (Android 13+), `READ_MEDIA_VISUAL_USER_SELECTED` (Android 14+,
  частичный доступ «выбрать видео»), `READ_EXTERNAL_STORAGE` (Android 12−, `maxSdkVersion=32`);
  запрашиваются один раз при первом запуске локального хоста (флаг
  `ServerPrefs.wasMediaPermissionRequested`), при отказе можно повторить из UI. Автоскан
  запускается при подключении хоста и при возврате в приложение после выдачи права; если
  он добавил/удалил файлы, корневая страница WebView перезагружается. `MainActivity`
  регистрирует JS-мост `window.KadrAndroid.rescan()` (кнопка «Найти видео» в пустом
  каталоге, в настройках и на пустых полках); результат приходит в
  `window.__kadrOnMediaScan(added, scanned, error)`, и при `added > 0` страница обновляется.
  Хост сообщает `"host_platform":"android"` в `/api/bootstrap` и `/api/health`
  (env `SC_HOST_PLATFORM=android`); UI считает приложение Android-хостом по этой метке
  **или** по наличию `window.KadrAndroid` (страховка от старого/не передавшего env хоста).
  В Android-режиме UI не открывает онбординг (и сразу ставит `kadr.onboarded=1`) и нигде не
  показывает поле «путь к папке»/«Сканировать»: старый settings sheet — «Видео на телефоне» +
  кнопка; V9-раздел «Библиотека и источники» — «Видео на телефоне» + кнопка (без
  `input#setting3`); пустые полки «Фильмов»/«Сериалов» — «Найти видео на телефоне». С 1.5.2
  пустой каталог на Android **не блокирует приложение**: ранний boot-screen с «На телефоне пока
  нет видео» для `androidHost` отключён, открывается обычный главный экран (онлайн-поиск,
  плагины, настройки, рекомендации); в пустом hero HomeView — большая кнопка «Найти видео»,
  которая показывает «Ищем…», а под ней — результат скана или ошибку доступа. Сообщения: нет
  поддерживаемых видео / все найденные уже в каталоге / нет доступа. С 1.5.3 мобильный UI
  почищен: шестерёнка в нижнем доке на телефоне/Android открывает полные V9-настройки
  (старый `.my-settings` на ширине ≤880px больше не открывается); пустая главная — без
  скелетонов «Рекомендуем для вас» (`recs.status === "idle"` теперь завершённое состояние) и
  без блока «Вечер в KADR», hero по контенту, подвал «…на этом телефоне» + «Найти видео»;
  detail — hero по контенту (~280 px вместо `height: min(660px, 68vh)` из `kadr-v9-strict.css`)
  и мета-строка без висячей «·»; «Смотреть на ТВ» при `enabled:false` на Android показывает
  короткую подсказку про LAN-шлюз и «Проверить снова» (без env/`docs/android-tv.md`); «Моё» —
  все вкладки в одну строку без счётчиков-«пузырьков», меньше зазор до «Расписания»; тексты
  «на этом компьютере» → «на этом телефоне» / «на этом устройстве».
- **Плагины и конфиг источников.** `syncKadrAssets` кладёт в APK чистый набор из 11
  манифестов `plugins/*/kadr.plugin.json` (без README/скриптов/фикстур), два файла данных
  (`org.kadr.archive-public-domain/curation.json`, `org.kadr.youtube-official/allowlist.json`),
  сгенерированный `plugins/state.json` и `sources-config.json`. По умолчанию включены 7
  v1-источников (`archive-public-domain`, `dailymotion`, `kinobase`, `lordfilm`, `rutube`,
  `ua-official`, `vidlink`), выключены `iptv-public`, `watch-availability.tmdb`,
  `youtube.official`, `lampac`. При старте `preparePlugins()` копирует дерево в
  `filesDir/plugins` (существующий `state.json` сохраняется, недостающие плагины
  добавляются из дефолтов), `sources-config.json` пишется один раз, чтобы правки
  переживали обновления. Шесть резолверных v1-источников (`dailymotion`, `kinobase`,
  `lordfilm`, `rutube`, `ua-official`, `vidlink`) прописаны в `sources-config.json` на
  `http://127.0.0.1:8790`; `org.kadr.archive-public-domain` резолвер не использует и
  работает напрямую с archive.org (каталог, поиск, прямой MP4).
- **Резолвер.** `LocalHost.resolverArgs()` = `--port 8790 --host 127.0.0.1`;
  `LocalServer.startResolver()` запускает `nativeLibraryDir/libua_resolver.so` из APK и ждёт
  `/health` до 15 с, затем стартует `sc`, а при остановке гасит оба процесса. Начиная с 1.4.0
  в APK лежит Rust-порт Python-резолвера (`crates/ua-resolver`, см. `docs/ua-resolver-rs.md`):
  `jniLibs/arm64-v8a/libua_resolver.so` (4 481 968 Б) и `x86_64` (4 989 464 Б). Он закрывает
  `/health`, `/kb-search`, `/kb`, `/kb-episodes`, `/lf-search`, `/lf`, `/lf-episodes`,
  `/rt-search`, `/rt`, `/dm`, `/search`, `/resolve`, `/vidlink-search` и стрим-прокси
  `/kstream`, `/lfstream`, `/rstream`, `/astream`; если файла нет — `logs/resolver.log`
  пишет причину, хост стартует без него (работает Internet Archive). Деградации: `uakino`
  и CDN Dailymotion (`/dmstream`) за Cloudflare требуют TLS-имперсонации — отвечают 403,
  `/vidlink` без Playwright — `no_browser`.
- **TMDB.** Эффективный токен = значение из настроек (`SharedPreferences`), иначе
  `BuildConfig.DEFAULT_TMDB_TOKEN` — литерал, вшитый при сборке из env `SC_TMDB_TOKEN` или
  `-PkadrTmdbToken=...` (пустая строка, если не задан; значение не печатается). На телефоне
  без токена health сообщает `metadata.available=false, reason=missing_credential`.
- **Порты.** Локальный сервер слушает только `127.0.0.1`; предпочтительный порт 8788,
  при занятости берутся 8788…8797. LAN-шлюз (`SC_REMOTE_*`) — отдельный слушатель
  `0.0.0.0:8791` (при занятости 8791…8800), проксирующий на локальный порт; его
  включает/выключает пользователь в настройках. При смене порта шлюза в UI/уведомлении
  показывается фактический адрес `http://<IP-телефона>:<port>/`.
- **Жизненный цикл.** Activity стартует `KadrCastService.startLocal()`; сервис держит
  foreground-уведомление (статус: запуск → `127.0.0.1:<p> · LAN-шлюз: <ip>:<port>` или
  ошибка). `onTaskRemoved` (свайп из недавних, `stopWithTask=false`) и `onDestroy`
  вызывают `LocalServer.stop()`: `destroy()` → через 1,5 с `destroyForcibly()`.
  `LocalServer` публикует `Starting`/`Stopped` под тем же lock, под которым меняет
  `generation`/`starting`/`process`; каждый шаг стартера/наблюдателя сверяет `gen` с
  `generation`, поэтому запоздавший `stop()` старого поколения не затирает новое состояние.
  `KadrCastService.startLocalWorker()` всегда создаёт новый поток (дедупликация — внутри
  `startAndWatch` по lock/`starting`), поэтому быстрый перезапуск не теряет хост.
  В Rust в начале `server::serve` под `#[cfg(target_os = "android")]` вызывается
  `prctl(PR_SET_PDEATHSIG, SIGKILL)`: до вызова и после него читается `getppid()`; если
  `prctl` вернул ошибку, родитель уже мёртв (`<= 1`) или сменился (гонка fork/prctl),
  процесс печатает `android host: parent process is gone; exiting` и выходит, поэтому
  при падении/force-stop приложения сирот не остаётся.
- **Настройки.** `ServerPrefs` (`SharedPreferences`): режим (`local`/`external`), адрес
  внешнего шлюза, вкл/выкл и порт LAN-шлюза, необязательный TMDB-токен, флаги запроса прав
  (`notification_permission_requested`, `media_permission_requested`). `LocalHost.env`
  вычищает унаследованные `SC_PLUGINS_DIR`, `SC_SOURCES_DEV_LOOPBACK`, `SC_HOST_PLATFORM`,
  `SC_TMDB_KEY`, `SC_TMDB_TOKEN`, `SC_OPENSUBTITLES_*`, `SC_DB`, `SC_DATA_DIR`, затем ставит
  свои (включая `SC_HOST_PLATFORM=android`).
- **Self-update.** `UpdateManifest` (строгий разбор JSON, `MiniJson` без org.json),
  `UpdateManager` (HTTPS-манифест, загрузка в `filesDir/updates`, SHA-256, проверка
  packageName/versionCode/подписи, PackageInstaller Session), `UpdateInstallReceiver`
  (системное подтверждение или уведомление с тем же `PendingIntent`, если приложение в
  фоне; русские тосты по терминальным статусам), UI в `MainActivity` (автопроверка при
  старте в фоне, кнопка «Проверить обновления» в настройках, диалоги «Обновить/Позже»,
  прогресс, запрос «Установка неизвестных приложений», сохранение ожидающего APK/флага
  разрешения в `onSaveInstanceState`).

## Сборка

Инструменты на этой машине: JDK 21 (`C:\Program Files\Eclipse Adoptium\jdk-21.0.2.13-hotspot`),
Android SDK `D:\Android\Sdk` (Platform 35, Build-Tools 35.0.0, cmdline-tools), Gradle 8.9
(`D:\Android\tools\gradle-8.9`), Rust/cargo 1.100.1, NDK `27.2.12479018` (установлен через
`sdkmanager "ndk;27.2.12479018"`), таргеты `rustup target add aarch64-linux-android x86_64-linux-android`.

```powershell
# 1. Rust под Android (opt-level=s, LTO thin, strip, 16K page); резолвер — если есть crates/ua-resolver
cd D:\superpupercinema\android
.\build-rust.ps1                     # -> app\src\main\jniLibs\{arm64-v8a,x86_64}\libsc.so

# 2. APK + тесты (TMDB-токен по умолчанию — только если задан SC_TMDB_TOKEN или -PkadrTmdbToken)
$env:ANDROID_HOME = "D:\Android\Sdk"
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.2.13-hotspot"
& "D:\Android\tools\gradle-8.9\bin\gradle.bat" :app:assembleDebug :app:testDebugUnitTest --no-daemon
```

`build-rust.ps1` подставляет `CC_<target>`, `AR_<target>` (`llvm-ar.exe`),
`CARGO_TARGET_<TARGET>_LINKER` = `aarch64-linux-android26-clang.cmd` /
`x86_64-linux-android26-clang.cmd` (API 26 = `minSdk`) и
`RUSTFLAGS=-C link-arg=-Wl,-z,max-page-size=16384`. Правок `Cargo.toml` не потребовалось:
`rusqlite` (bundled SQLite), `reqwest`/`rustls`/`ring`/`webpki-roots` собираются под Android
как есть. Единственная правка Rust-кода — блок `prctl`/`getppid` в `crates/sc-cli/src/server.rs`
под `cfg(target_os = "android")`; Windows-сборка проверена `cargo check -p sc-cli`.

Результаты сборки:
- `libsc.so` (arm64-v8a): ~10,6 МиБ; `libsc.so` (x86_64): ~11,8 МиБ (после strip AGP).
  `libua_resolver.so`: arm64-v8a 4 481 968 Б, x86_64 4 989 464 Б (оба в APK 1.4.0).
- APK debug (1.4.0): **20 415 990 байт (~19,47 МиБ)**, versionCode 5, versionName 1.4.0,
  `native-code: arm64-v8a x86_64`, `extractNativeLibs=true`,
  `REQUEST_INSTALL_PACKAGES`, receiver `org.kadr.app.UpdateInstallReceiver`, сервис
  `KadrCastService` (`connectedDevice`, `stopWithTask=false`). Внутри: `lib/arm64-v8a/libsc.so`,
  `lib/x86_64/libsc.so`, `assets/ui/index.html` (3 726 285 байт), `assets/plugins/*` (11
  манифестов + `state.json` + файлы данных), `assets/sources-config.json`. Подпись:
  Android Debug, SHA-256
  `08:77:0D:5E:C3:96:9F:BE:79:E9:91:52:DB:B1:2F:CD:59:FF:B6:B7:30:12:EF:BA:A0:19:2E:F9:D4:05:37:80`.
- Unit-тесты: **20/20** — `ServerUrlTest` 7, `LocalHostTest` 7 (аргументы/env хост-процесса и
  резолвера, плагины, порты, URL, health, лог), `UpdateManifestTest` 6
  (парсинг/валидность манифеста, сравнение версий, SHA-256).

## Проверено

0. **1.4.0 (versionCode 5):** `build-rust.ps1 -RequireResolver` собрал `libua_resolver.so` под
   arm64-v8a и x86_64, `publish-release.ps1` — APK 20 415 990 Б (19,47 МиБ < 25 МиБ),
   sha256 `68dfe5b186bb7f380a22aac1d03e01fa84cd8eb31ffd2e7db6770121d1d2c557`; в APK оба
   `libua_resolver.so`, `assets/plugins/state.json` и прочее; unit-тесты 20/20; живой
   `latest.json` → versionCode 5/1.4.0, скачанный APK совпал по SHA-256. Резолвер проверен на
   Windows против Python на всех маршрутах (см. `docs/ua-resolver-rs.md`). На реальном
   Android-устройстве по-прежнему не запускалось (ADB-устройств нет): не проверены запуск
   `libua_resolver.so`/`libsc.so` из `nativeLibraryDir`, WebView-видео, LAN-ТВ и цикл
   обновления через PackageInstaller; деградации резолвера — в `docs/ua-resolver-rs.md`.
1. Кросс-компиляция `sc-cli` под `aarch64-linux-android` и `x86_64-linux-android` (release,
   `opt-level=s`, thin LTO, strip): успешно, `llvm-readelf` подтверждает AArch64/X86-64 ELF64
   `DYN`, `/system/bin/linker64`, выравнивание `LOAD` `0x4000`, зависимости только libc/libm/libdl.
2. APK: `aapt2 dump badging/xmltree`, `apksigner verify --print-certs`, распаковка `jar`:
   внутри `lib/arm64-v8a/libsc.so`, `lib/x86_64/libsc.so`, `assets/ui/index.html`,
   `assets/plugins/*`, `assets/sources-config.json`; `extractNativeLibs=true`,
   `useLegacyPackaging=true` (libs сжаты в APK и распаковываются при установке); сертификат
   совпадает с `C:\Users\Koro4\.android\debug.keystore`.
3. Поведение `sc serve` без плагинов/резолвера/токена проверено ранее на Windows-бинарнике
   `target\debug\sc.exe` на отдельных портах (8793 локальный, 8796 LAN; прод 8788/8791/8790
   не трогался): с рабочей папкой во временном каталоге, `SC_DATA_DIR=<tmp>`,
   `SC_REMOTE_ENABLED=1`, `SC_REMOTE_PORT=8796`, `SC_REMOTE_BIND=0.0.0.0`, без
   `SC_PLUGINS_DIR` и без TMDB-токена; аргументы `serve --port 8793 --db <tmp>\kadr.db
   --ui <tmp>\ui\index.html`.
   - `GET /api/health` → 200 `{"ok":true,...,"metadata":{"available":false,"reason":"missing_credential"},"remote":{"enabled":true,"port":8796},"uptime_secs":3}`;
   - `GET /` → 200, 3 726 285 байт (UI-бандл); `GET /api/bootstrap` → 200; `GET` LAN-порта
     `/` → 200, 115 479 байт (страница `/remote`); в логе `remote: LAN remote listening on
     http://<LAN-IP>:8796/remote`, ошибок в stderr нет; процесс после теста остановлен.
4. Полный хост с плагинами и TMDB проверен на Windows-бинарнике (свежая сборка
   `cargo build -p sc-cli --target-dir target\host-verify-build`, 26.12.2026) на тестовых
   портах 8797 (локальный) и 8798 (LAN-шлюз, `127.0.0.1`), отдельная БД в `tmp\host-verify`;
   резолвер — Python `tools/ua_resolver.py` на 8790 (прод не трогался). Окружение как у
   Android-хоста: `SC_PLUGINS_DIR=<копия assets/plugins>`, `SC_SOURCES_DEV_LOOPBACK=1`,
   `SC_TMDB_TOKEN` из User-env, `SC_DATA_DIR=<tmp>\data`; `sources-config.json` — из
   `assets/sources-config.json`; UI — `ui/dist/index.html`.
   - `GET /api/health` → 200, `metadata.available=true, provider=tmdb`, `catalog_titles=3`
     после импорта трёх тайтлов `sc metadata import --db <tmp> --language ru movie:603
     movie:27205 tv:1396` (на чистой БД каталог пуст: `/api/catalog` читает локальную БД,
     плагины каталог в неё не загружают);
   - `GET /api/plugins` → `count=11`, `valid=true` у всех, включены 7 v1-источников
     (archive-public-domain, dailymotion, kinobase, lordfilm, rutube, ua-official, vidlink);
     `/api/sources/providers` отдаёт эти 7 провайдеров;
   - `GET /api/catalog` → `total=3`; `GET /api/bootstrap` → 200;
   - `POST /api/sources/search`: `cuckoo` → 9 кандидатов (archive + kinobase + lordfilm),
     `Duck and Cover` → archive `DuckandC1951`, `interstellar` → kinobase + ua-official
     (Kinobase/LordFilm/UA отвечают через резолвер на 8790);
   - `POST /api/sources/resolve`: archive `DuckandC1951` → `playUrl` прямого MP4 с
     archive.org; kinobase `…/film/308350-the-fanimatrix-run-program` → `playUrl` через
     прокси хоста (`127.0.0.1`) после резолва Python-резолвером на 8790;
   - `GET /` → 200, 3 726 285 байт; `GET http://127.0.0.1:8798/` → 200, 115 479 байт;
     процесс остановлен, порты 8797/8798 свободны, временные каталоги удалены.
5. Публикация: `latest.json` → 200 `application/json`; `kadr.apk` → 200
   `application/vnd.android.package-archive`; скачанный APK 15 950 103 байт, SHA-256
   `575b4849b46247645c09f5bed10866dd974085e44667215d3a746f0bf2e00a6e` совпал с
   `latest.json` и локальным `android-release/kadr.apk`; `versionCode=4`, `versionName=1.3.0`;
   `notes` в манифесте — корректный UTF-8 из `android/release-notes.txt`. `versionCode 4 > 1`
   и `> 3` — старые APK 1.0.0 и 1.2.0 увидят обновление (логика покрыта тестами; на
   устройстве — нет).

## Не проверено (нет устройства/эмулятора)

ADB-устройств нет, эмулятор/системные образы не устанавливались (нет `emulator` и
`system-images` в SDK; виртуализация не проверялась). Поэтому **не проверены вживую**:

- запуск `libsc.so` из `nativeLibraryDir` на Android 10–15 (SELinux/W^X), `prctl`/`getppid`,
  работа `sc serve` на Bionic, чтение/запись `filesDir/kadr.db`, `filesDir/ui`,
  `filesDir/plugins`;
- старт foreground-сервиса на Android 14/15, уведомление и запрос `POST_NOTIFICATIONS`;
- WebView: загрузка UI с `127.0.0.1`, cookies/localStorage, воспроизведение видео,
  fullscreen, поворот, поведение кнопки «Назад»;
- LAN-доступ с ТВ/второго устройства к `http://<IP-телефона>:8791/` и определение IP;
- self-update на устройстве: диалоги, загрузка в `filesDir/updates`, проверка
  подписи/версии, экран «Разрешить установку из этого источника», PackageInstaller-
  подтверждение (включая уведомление, когда приложение в фоне), установка поверх 1.3.0,
  а также сценарий обновления старых APK 1.0.0 / 1.2.0 → 1.3.0;
- остановка хоста при свайпе из недавних и отсутствие осиротевших процессов;
- работа включённых по умолчанию плагинных источников на телефоне (без резолвера они
  недоступны; см. ниже).

## Обновления (self-update)

- Манифест: **https://kadr-app-a2i.pages.dev/latest.json** (константа
  `UpdateManifest.DEFAULT_MANIFEST_URL`), APK: **https://kadr-app-a2i.pages.dev/kadr.apk**.
- Проект Cloudflare Pages `kadr-app` создан 26.12.2026 в аккаунте wrangler (OAuth).
  Cloudflare выдал production-домен `kadr-app-a2i.pages.dev`; `kadr-app.pages.dev` занят
  другим владельцем и возвращает чужой HTML — **использовать только `kadr-app-a2i.pages.dev`**.
  Первичное создание: `npx --yes wrangler@4.177.0 pages project create kadr-app
  --production-branch main --force` (без `--force` wrangler 4.177 делегирует команду в
  Workers и падает); дальше деплой идёт без `--force`.
- Формат `latest.json` (текущий релиз):

```json
{
  "versionCode": 4,
  "versionName": "1.3.0",
  "apkUrl": "https://kadr-app-a2i.pages.dev/kadr.apk",
  "sha256": "575b4849b46247645c09f5bed10866dd974085e44667215d3a746f0bf2e00a6e",
  "minVersionCode": 0,
  "notes": "Локальный хост KADR на телефоне ... (из android/release-notes.txt)"
}
```

`sha256` обязателен (64 hex), `apkUrl` — только `https://`; `notes` и `minVersionCode`
опциональны. Приложение принимает обновление, только если `versionCode` манифеста больше
установленного, SHA-256 совпал, packageName = `org.kadr.app`, versionCode внутри APK
совпадает с манифестом и подпись APK совпадает с подписью установленного приложения.

- Выпуск новой версии:
  1. Увеличить `versionCode`/`versionName` в `android/app/build.gradle.kts`.
  2. Обновить `android/release-notes.txt` (UTF-8, попадает в `notes`).
  3. `powershell -File android\publish-release.ps1` — собирает APK и тесты, копирует в
     `android-release/kadr.apk`, пишет `android-release/latest.json` (SHA-256, версия,
     notes) и деплоит `npx --yes wrangler@4.177.0 pages deploy android-release
     --project-name kadr-app --branch main --commit-dirty=true` с
     `WRANGLER_HIDE_BANNER=true`, `NO_COLOR=1`. Флаги `-SkipBuild`, `-NoDeploy`, `-Notes`,
     `-MinVersionCode`, `-BaseUrl`. Никакие другие проекты/папки (`cloudflare/**`,
     `cloudflare-worker/**`) не затрагиваются.
- **Что изменилось в 1.3.0 (стабильность).**
  - `LocalServer`: `Starting`/`Stopped` публикуются под lock вместе с `generation`, поэтому
    гонка `start()`/`stop()` больше не оставляет UI навсегда на панели «Запуск».
  - `KadrCastService`: поток локального хоста создаётся всегда, быстрый перезапуск после
    остановки не теряет сервер.
  - Rust `sc serve`: проверка результата `prctl` и `getppid()` до/после — если родитель
    исчез в гонке fork/prctl, процесс выходит, а не остаётся сиротой.
  - Обновление: APK качается в `filesDir/updates` (не в `cacheDir`, который система может
    вытеснить, пока сессия PackageInstaller дочитывает файл), удаляются только `*.part`;
    копирование в сессию и `commit()` вынесены в фоновый поток (нет ANR на главном);
    `UpdateInstallReceiver` при фоне вместо блокируемого Android 10+ `startActivity`
    показывает уведомление с тем же `PendingIntent` подтверждения; `pendingUpdateFile` и
    флаг ожидания разрешения сохраняются в `onSaveInstanceState`.
- **Подпись.** Стабильность обеспечивает постоянный debug-keystore этого ПК
  `C:\Users\Koro4\.android\debug.keystore` (alias `androiddebugkey`, CN=Android Debug,
  срок до 2056, SHA-256 `08:77:0D:5E:C3:96:9F:BE:79:E9:91:52:DB:B1:2F:CD:59:FF:B6:B7:30:12:EF:BA:A0:19:2E:F9:D4:05:37:80`).
  Прежние APK 1.0.0/1.2.0 собирались на этом же ПК с тем же keystore, поэтому подпись та же
  и обновление ставится поверх. Keystore и пароли в репозиторий не коммитятся и не логируются.
  При потере keystore или переходе на отдельный release-ключ обновление поверх старой
  установки невозможно (Android: конфликт подписей) — нужна однократная переустановка
  (удалить старое приложение, поставить новый APK).
- **Ограничения обновления.** Проверка только при старте (в фоне, не блокирует UI) и по
  кнопке «Проверить обновления» в настройках; `minVersionCode` выводит предупреждение
  «обновление обязательно», но не убирает кнопку «Позже»; установка требует разрешения
  `REQUEST_INSTALL_PACKAGES` («Установка неизвестных приложений» → KADR) и подтверждения
  системного установщика; если приложение в фоне и уведомления запрещены, показывается
  тост «Откройте KADR и подтвердите установку обновления»; APK — debug-сборка
  (`android:debuggable=true`), не подписан release-ключом; нет delta-обновлений и отката.
- **Лимит Cloudflare Pages 25 МиБ на файл.** APK 1.5.3 — 19,50 МиБ (20 446 986 байт) — влезает с
  запасом. Если APK вырастет больше 25 МиБ (26 214 400 байт), Pages отклонит файл: варианты —
  выложить APK в Cloudflare R2 (или другой HTTPS-хостинг) и указать его в `apkUrl`/`BaseUrl`,
  либо собирать только `arm64-v8a` (убрать `x86_64/libsc.so`, экономия ~5,8 МиБ в APK).

## Ограничения хоста на телефоне

- **Плагины и резолвер.** Манифесты 11 плагинов и `state.json`/`sources-config.json` лежат в
  APK и копируются в `filesDir/plugins`; 7 v1-источников включены по умолчанию. Шесть из них
  (`dailymotion`, `kinobase`, `lordfilm`, `rutube`, `ua-official`, `vidlink`) обращаются к
  резолверу на `127.0.0.1:8790` — с 1.4.0 это встроенный Rust-бинарник `libua_resolver.so`
  (`crates/ua-resolver`), который приложение поднимает рядом со `sc`. Работают Internet
  Archive (напрямую), Kinobase, LordFilm, RUTUBE, UA-поиск/`resolve` (eneyida, ashdi, ua.film
  — без uakino), Dailymotion-поиск/`resolve` без CDN-прокси. Не работают из-за Cloudflare без
  TLS-имперсонации: uakino (поиск/резолв) и CDN Dailymotion (`/dmstream`); VidLink `/vidlink` —
  `no_browser` без Playwright. Каталог (`/api/catalog`) — локальная БД (`filesDir/kadr.db`);
  с 1.5.0 на телефоне он наполняется автоматически найденными видео (MediaStore → `files`
  в `/api/library/scan`), дополнительные видео подхватываются при следующем запуске/кнопке
  «Найти видео»; онлайн-плагины каталог не заполняют, для их тайтлов — поиск/`resolve`.
- **TMDB.** Метаданные работают, если задан токен в настройках или при сборке был передан
  `SC_TMDB_TOKEN`/`-PkadrTmdbToken` (тогда он вшит в `BuildConfig.DEFAULT_TMDB_TOKEN` и
  извлекаем из APK — не публикуйте такой APK, если токен секретный). Пользовательский
  токен из настроек хранится только в `SharedPreferences` и переопределяет встроенный.
- **Источники и медиа.** Доступны «Локальная библиотека» — видео, найденные MediaStore в
  общих папках (`Movies`, `Download`, `DCIM`, галерея, `Android/media/...`), плюс ручные
  источники, прямые ссылки и Jellyfin (если настроен в UI). Выбор произвольных папок через
  SAF не реализован и на телефоне не нужен. Если пользователь выбрал частичный доступ
  Android 14+ («Выбрать фото и видео»), видны и импортируются только отмеченные ролики;
  при отказе в доступе — пустой экран с кнопкой «Найти видео». Воспроизведение идёт через WebView, поэтому
  поддерживаются кодеки WebView (H.264/AAC; HEVC/MKV и экзотика могут не воспроизводиться).
  Приватные сертификаты для HTTPS-источников не принимаются (только системные CA).
- **LAN-доступ.** Шлюз слушает `0.0.0.0:<8791>` без TLS (HTTP в домашней сети) и использует
  штатную привязку/токены KADR; при выключенном шлюзе наружу открыт только `127.0.0.1`.
  Android может ограничивать фоновую работу Wi‑Fi; foreground-сервис и уведомление
  продлевают жизнь, но политики производителей (OEM) могут убивать сервис — проверять на
  устройстве. IP телефона берётся из первого интерфейса `wlan*/eth*/swlan*`, иначе любого
  не-loopback IPv4 (может быть VPN-адрес, если Wi‑Fi выключен).
- **Права.** `INTERNET`, `ACCESS_NETWORK_STATE`, `CHANGE_NETWORK_STATE` (необходимое
  предусловие FGS типа `connectedDevice`), `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_CONNECTED_DEVICE`, `POST_NOTIFICATIONS` (запрашивается один раз на
  Android 13+; также нужно для уведомления-подтверждения установки из фона),
  `REQUEST_INSTALL_PACKAGES` (только для самообновления), `READ_MEDIA_VIDEO` (Android 13+),
  `READ_MEDIA_VISUAL_USER_SELECTED` (Android 14+), `READ_EXTERNAL_STORAGE` (только до
  Android 12, `maxSdkVersion=32`). Запись в общие хранилища не запрашивается.
- **Размер.** APK 1.5.3 — размер/хеш см. в `android/README.md` и `latest.json`;
  при росте >25 МиБ (лимит Cloudflare Pages на файл) — R2/другой хостинг или сборка только
  `arm64-v8a` (убрать `x86_64`, нужен только эмулятору). UI-бандл ~3,7 МиБ лежит в
  `assets/ui/index.html` и распаковывается в `filesDir/ui/`.

## Изменённые файлы

- **Что проверено в 1.5.3:** `tsc --noEmit` — 0 ошибок, сборка UI — 3 736 209 Б, Gradle
  `assembleDebug` + `testDebugUnitTest` — BUILD SUCCESSFUL, тесты 24/24 (`MediaLibraryTest` 4,
  `LocalHostTest` 7, `ServerUrlTest` 7, `UpdateManifestTest` 6). Rust-ядро и тесты `sc-cli`
  в 1.5.3 не менялись (актуальны 133/133 из 1.5.2). UI проверен в headless Chrome (CDP,
  411×914, `SC_HOST_PLATFORM=android`, JS-мост `KadrAndroid`):
  - пустая главная: нет онбординга, серых скелетонов и «Рекомендуем для вас», нет блока
    «Вечер в KADR», hero по контенту (400 px; «Сейчас обсуждают» на 434 px), подвал 192 px —
    «…на этом телефоне» + кнопка «Найти видео» (вызывает `KadrAndroid.rescan()`), слов
    «Добавить фильмы»/«на этом компьютере» нет, JS-ошибок нет;
  - шестерёнка `#topSettings` открывает `.v9-settings` (9 вкладок), старого `.my-settings` нет;
    в «Обзоре» «…на этом телефоне», во вкладке «Библиотека и источники» есть
    `#v9AndroidRescan` и нет `#setting3`/поля пути; закрытие возвращает на главную;
  - detail (по `#trend-0`): hero 281 px, от кнопок до вкладок 20 px, мета в 2 строки без
    псевдоэлементов-«·» (`6.6 рейтинг / 2026 / 150 мин / фантастика / боевик / приключения`);
  - «Моё»: 4 вкладки помещаются в 373 px без скролла (`scrollWidth == clientWidth`), зазор до
    «Расписания» 75 px, в тексте нет «компьютер», есть «остаются только у вас» и «на этом устройстве»;
  - «Смотреть на ТВ» при `enabled:false`: сниппет «ТВ-режим выключен … настройке сервера
    («Сменить адрес») … Проверить снова», без `SC_REMOTE_ENABLED` и `docs/android-tv`;
  - desktop-регрессия (1296×847, без `SC_HOST_PLATFORM`): на чистом профиле показывается
    онбординг; `openSettings()` на широком десктопе не менялся (V9 только при `androidHost`
    или ширине ≤880px).
  Живой релиз: `latest.json` versionCode 9/1.5.3, `/kadr.apk` 20 446 986 Б, sha256
  `0d95b7efd374da9e342843562aef350deae5f171e9a164fbac91d2b76402484a` совпал с загруженным;
  `assets/ui/index.html` в APK (3 736 209 Б) побайтно совпадает с `ui/dist/index.html`
  (sha256 равны). Прод 8788/8791 отвечают 200, резолвер 8790 `/health` — 200. Эмулятор
  Android на этой машине не загружается (нет аппаратной виртуализации, TCG завершается без
  загрузки гостя), реального устройства нет: на телефоне по-прежнему не проверены выдача прав
  и автоскан MediaStore, чтение файлов под тем же UID, JS-мост в WebView, рендер WebView,
  установка обновления через PackageInstaller и подъём LAN-шлюза (почему у пользователя
  ТВ-режим был «выключен» — вероятно, шлюз не поднялся: нет LAN IP или занят порт).
- `crates/sc-cli/src/server.rs` — `#[cfg(target_os = "android")]` блок `prctl(PR_SET_PDEATHSIG, SIGKILL)` + проверка `getppid()`; `host_platform` в `/api/health`/`/api/bootstrap`; импорт явных `files` в `/api/library/scan` (`import_explicit_files`).
- `android/app/build.gradle.kts` — versionCode 9 / 1.5.3, `syncKadrAssets` (UI + чистое подмножество плагинов + `state.json` + `sources-config.json`), `DEFAULT_TMDB_TOKEN` из env/`-PkadrTmdbToken`, `useLegacyPackaging`, `assets` srcDir, `buildConfig = true`; тестовая зависимость `org.json:json:20231013`.
- `ui/src/App.tsx` (1.5.3) — `openSettings()` на `androidHost`/≤880px открывает V9-настройки, фокус-фолбэк `closeV9Settings`, `recsSettled` считает `idle` завершённым, проп `androidHost` в `TvCastLayer`; `ui/src/views/HomeView.tsx` — `hasMood` скрыт на Android при пустой библиотеке, подвал «на этом телефоне» + «Найти видео»; `ui/src/views/BrowseView.tsx` — подвал «Моё» без «компьютера»; `ui/src/components/V9Settings.tsx` — «на этом телефоне»; `ui/src/components/CollectionsPanel.tsx` — «на этом устройстве»; `ui/src/cast/TvCastLayer.tsx` — короткая Android-подсказка при `!enabled` и «Проверить снова»; `ui/src/next/detail.css`, `ui/src/next/home.css`, `ui/src/v9/kadr-v9-cinema-responsive.css` — компактные hero и мета на телефоне, вкладки «Моё» в одну строку.
- `android/app/src/main/AndroidManifest.xml` — `extractNativeLibs`, `REQUEST_INSTALL_PACKAGES`, права `READ_MEDIA_VIDEO`, `READ_MEDIA_VISUAL_USER_SELECTED`, `READ_EXTERNAL_STORAGE` (maxSdk 32), receiver, `stopWithTask=false`.
- `android/app/src/main/res/layout/activity_main.xml`, `res/values/strings.xml` — экран запуска, настройки режима/шлюза/TMDB, кнопка обновлений, строки обновлений/уведомления.
- `android/app/src/main/java/org/kadr/app/`: `MainActivity.kt` (автоскан, права, JS-мост), `MediaLibrary.kt` (новый: MediaStore → `files`), `KadrCastService.kt`, `ServerPrefs.kt`, `LocalHost.kt`, `LocalServer.kt`, `UpdateManifest.kt`, `UpdateManager.kt`, `UpdateInstallReceiver.kt`.
- `android/app/src/test/java/org/kadr/app/`: `LocalHostTest.kt` (7), `UpdateManifestTest.kt` (6), `MediaLibraryTest.kt` (новый), `ServerUrlTest.kt` (7).
- `android/app/src/main/jniLibs/{arm64-v8a,x86_64}/libsc.so`, `libua_resolver.so` — собранные ядра и резолвер.
- `crates/ua-resolver/**` — Rust-порт `tools/ua_resolver.py` (см. `docs/ua-resolver-rs.md`).
- `ui/src/App.tsx`, `ui/src/data.ts`, `ui/src/components/V9Settings.tsx`, `ui/src/views/HomeView.tsx` — Android-хост: пропуск онбординга (метка хоста или JS-мост `window.KadrAndroid`), пустой экран/настройки/V9-настройки/пустые полки/главная без поля папки, кнопка «Найти видео», `window.__kadrOnMediaScan`.
- `android/build-rust.ps1`, `android/publish-release.ps1`, `android/release-notes.txt`, `android/README.md`.
- `android-release/kadr.apk`, `android-release/latest.json` — опубликованный релиз 1.5.2 (versionCode 8; sha256 — в `latest.json`).
- `docs/android-host.md` — этот файл.
- Не трогались: `cloudflare/**`, `cloudflare-worker/**`, `ui/tv/**`, `crates/sc-cli/src/remote.rs`, `docs/android-tv.md`, прод-процессы 8788/8791/8790.
