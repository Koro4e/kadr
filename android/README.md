# KADR для Android

Самостоятельный хост KADR на телефоне: внутри APK работает Rust-сервер `sc serve`
(`libsc.so`), UI открывается с `http://127.0.0.1:8788/`, а LAN-шлюз на `0.0.0.0:8791`
позволяет ТВ и второму пульту в Wi‑Fi пользоваться телефоном как сервером.
Второй режим — старый пульт к KADR на ПК/другом устройстве в LAN.
Пакет: `org.kadr.app`, `minSdk 26`, `targetSdk 35`, версия **1.6.15 (versionCode 25)**.

Статус: debug-APK **собран** (см. `android-release/latest.json` для актуального размера и
SHA-256; файл `android-release/kadr.apk`, подпись — постоянный debug-keystore этого ПК),
unit-тесты **21/21** (`ServerUrlTest` 7, `LocalHostTest` 8, `UpdateManifestTest` 6),
релиз опубликован в Cloudflare Pages `kadr-app` → <https://kadr-app-a2i.pages.dev/>
(живой `latest.json` и `/kadr.apk` проверяются по SHA-256; актуальная версия — в
`android/app/build.gradle.kts`).
На реальном Android-устройстве или эмуляторе приложение **не запускалось** (ADB-устройств и
эмулятора нет); подробности проверок и ограничений — в `docs/android-host.md`.

## Что умеет

- **Локальный хост (по умолчанию).** `KadrCastService` (foreground service) запускает
  `nativeLibraryDir/libsc.so serve --port <8788+> --db filesDir/kadr.db --ui filesDir/ui/index.html`
  с окружением `SC_DATA_DIR`, `SC_PLUGINS_DIR=filesDir/plugins`, `SC_SOURCES_DEV_LOOPBACK=1`,
  `SC_HOST_PLATFORM=android`, `SC_REMOTE_ENABLED=1`, `SC_REMOTE_PORT=8791`,
  `SC_REMOTE_BIND=0.0.0.0`; ждёт
  `GET /api/health` (до 30 с), затем WebView открывает `http://127.0.0.1:<port>/`.
  Свободные порты подбираются автоматически (8788…8797, 8791…8800). UI-бандл
  (`ui/dist/index.html`) лежит в `assets/ui/` и распаковывается в `filesDir/ui/` при каждом
  старте.
- **Без сканирования локальной библиотеки на телефоне.** Поиск видео через `MediaStore`
  и импорт через `POST /api/library/scan` из Android-хоста удалены. Приложение не
  запрашивает разрешения на чтение видео/файлов (`READ_MEDIA_VIDEO`,
  `READ_MEDIA_VISUAL_USER_SELECTED`, `READ_EXTERNAL_STORAGE`) и не регистрирует JS-мост
  `window.KadrAndroid` / `rescan()`. Локальный Rust-хост, плагины (включая
  `POST /api/plugins/rescan`), LAN-шлюз, пульт, обновления и загрузки работают как прежде.
- **Мобильный UI (с 1.5.3).** На телефоне и в Android-приложении:
  - страница фильма — компактный hero без пустой «дыры» под кнопками (высота по контенту,
    ~280 px вместо `68vh`), мета-строка переносится с отступом, без висячей «·» в начале строки;
  - «Смотреть на ТВ» при выключенном шлюзе — короткая человеческая подсказка («Включите
    „Открывать LAN-шлюз для ТВ и пульта“ в настройке сервера…») и кнопка «Проверить снова»
    вместо стены текста про `SC_REMOTE_ENABLED`/`SC_REMOTE_PORT`/`docs/android-tv.md`
    (на широком десктопе dev-подсказка осталась);
  - пустая главная — без вечных серых скелетонов «Рекомендуем для вас» и без блока «Вечер в
    KADR», hero по контенту, подвал «…на этом телефоне»;
  - «Моё» — все вкладки в одну строку без обрезки и горизонтального скролла, меньше пустого
    зазора до «Расписания», подвал «Избранное и прогресс остаются только у вас»;
  - тексты «на этом компьютере» заменены на «на этом телефоне» (V9-настройки, главная) или
    нейтральные («на этом устройстве» — коллекции).
- **Плагины и TMDB.** В APK лежат чистые манифесты 11 плагинов (`assets/plugins/`,
  7 v1-источников включены по умолчанию, `iptv-public`/`watch-availability.tmdb`/
  `youtube.official`/`lampac` выключены) и `assets/sources-config.json`; при старте они
  копируются в `filesDir/plugins` и `filesDir/sources-config.json` (`state.json` и конфиг
  сохраняют пользовательские правки). С 1.4.0 `libua_resolver.so` (Rust-порт
  `tools/ua_resolver.py`, см. `docs/ua-resolver-rs.md`) лежит в APK для `arm64-v8a` и
  `x86_64`: приложение поднимает его на `127.0.0.1:8790` и ждёт `/health` до 15 с; если
  файла нет — стартует без резолвера (см. «Ограничения»). TMDB-токен: значение из настроек важнее; если оно
  пустое, используется литерал, вшитый при сборке из env `SC_TMDB_TOKEN` или
  `-PkadrTmdbToken=...` (`BuildConfig.DEFAULT_TMDB_TOKEN`).
- **LAN-шлюз.** Включается/выключается в настройках (порт по умолчанию 8791). В уведомлении
  и верхней панели показывается адрес `http://<IP-телефона>:8791/` (ТВ — `/tv`, привязка
  пульта — `/remote`).
- **Жизненный цикл.** Сервис стартует из Activity, держит процесс-хост, пока задача жива;
  свайп из недавних (`onTaskRemoved`) и «Сменить адрес» останавливают сервер и сервис.
  `LocalServer` меняет `generation`/`Starting`/`Stopped` под одним lock, так что гонка
  запуска и остановки не оставляет UI на панели «Запуск»; поток сервиса создаётся заново
  при каждом старте (дедупликация внутри `LocalServer.startAndWatch`). Rust-хост на Android
  выставляет `PR_SET_PDEATHSIG=SIGKILL` и проверяет `getppid()` до/после: при гонке
  fork/prctl или падении приложения процесс выходит, а не остаётся сиротой.
- **Экран запуска и ошибки.** Во время старта — панель «Запуск KADR на телефоне», при сбое —
  причина и хвост `filesDir/logs/server.log` (резолвер пишет в `logs/resolver.log`), кнопки
  «Повторить» и «Настройки».
- **Настройки.** Режим «На этом телефоне» / «Другой KADR в LAN», чекбокс LAN-шлюза и порт,
  необязательный TMDB-токен (хранится в `SharedPreferences`, переопределяет встроенный;
  передаётся дочернему процессу как `SC_TMDB_TOKEN`), адрес внешнего шлюза для режима
  «Другой KADR».
- **Режим «Другой KADR в LAN».** Прежнее поведение: нормализация адреса (`ServerUrl`),
  WebView с cookies/localStorage, fullscreen-видео, внешние ссылки в браузере, экран ошибок.
- **Автообновление.** При старте (в фоне, не блокирует запуск) и по кнопке «Проверить
  обновления» в настройках приложение читает HTTPS-манифест, сравнивает `versionCode`,
  предлагает «Обновить / Позже», качает APK в `filesDir/updates`, проверяет SHA-256,
  `versionCode`, packageName и подпись, затем в фоновом потоке ставит через PackageInstaller
  Session API (`REQUEST_INSTALL_PACKAGES`). Подробности и публикация — ниже.
- **WebView.** JavaScript, DOM storage, cookies, media playback, fullscreen; `file://` и
  произвольный контент запрещены, внешние ссылки открываются в браузере.

## Обновления

- Манифест по умолчанию: **<https://kadr-app-a2i.pages.dev/latest.json>**
- APK: **<https://kadr-app-a2i.pages.dev/kadr.apk>**
- Проект Cloudflare Pages: `kadr-app`; production-домен `kadr-app-a2i.pages.dev`.
  **Не используйте `kadr-app.pages.dev`** — этот домен принадлежит другому владельцу
  (отдаёт чужой HTML); Cloudflare выдал проекту имя с суффиксом `-a2i`.
- Текущую версию и SHA-256 смотрите в [`android-release/latest.json`](../android-release/latest.json)
  (он же отдаётся по <https://kadr-app-a2i.pages.dev/latest.json>); после публикации
  версия и хеш в манифесте совпадают с `android-release/kadr.apk`.
- Любой APK с меньшим `versionCode`, чем в манифесте, получает предложение обновиться
  (логика покрыта тестами; установка на физическом устройстве не проверялась).

### Как выпустить новую версию

1. Поднять `versionCode` (обязательно!) и `versionName` в `android/app/build.gradle.kts`.
2. При необходимости обновить текст в `android/release-notes.txt` (UTF-8, попадёт в `notes`).
3. Запустить из корня репозитория:

```powershell
.\android\publish-release.ps1
# то же вручную:
cd android
$env:ANDROID_HOME = "D:\Android\Sdk"
$env:JAVA_HOME  = "C:\Program Files\Eclipse Adoptium\jdk-21.0.2.13-hotspot"
& "D:\Android\tools\gradle-8.9\bin\gradle.bat" :app:assembleDebug :app:testDebugUnitTest --no-daemon
cd ..
Copy-Item android\app\build\outputs\apk\debug\app-debug.apk android-release\kadr.apk -Force
# latest.json: versionCode, versionName, apkUrl, sha256 (Get-FileHash -Algorithm SHA256), minVersionCode, notes
$env:WRANGLER_HIDE_BANNER = "true"; $env:NO_COLOR = "1"
npx wrangler pages deploy android-release --project-name kadr-app --branch main
```

Скрипт `publish-release.ps1` сам собирает APK и гоняет тесты, копирует APK в
`android-release/kadr.apk`, считает SHA-256, пишет `android-release/latest.json` и делает
`npx --yes wrangler@4.177.0 pages deploy android-release --project-name kadr-app --branch main
--commit-dirty=true`. Флаги: `-SkipBuild`, `-NoDeploy`, `-Notes`, `-MinVersionCode`,
`-BaseUrl`. Скрипт намеренно в ASCII (PowerShell 5 читает файлы без BOM как ANSI), а
русские заметки по умолчанию берёт из `release-notes.txt` как UTF-8. Проект `kadr-app` уже
создан (при первом создании из-за делегирования wrangler 4.177 в Workers понадобился
`pages project create kadr-app --production-branch main --force`; повторно `--force` не
нужен). Папки `cloudflare/**` и `cloudflare-worker/**` не затрагиваются.

### Подпись

- Используется постоянный debug-keystore этого ПК: `C:\Users\Koro4\.android\debug.keystore`
  (alias `androiddebugkey`, CN=Android Debug, действителен до 2056 г., SHA-256 сертификата
  `08:77:0D:5E:C3:96:9F:BE:79:E9:91:52:DB:B1:2F:CD:59:FF:B6:B7:30:12:EF:BA:A0:19:2E:F9:D4:05:37:80`).
- Все сборки на этом ПК (включая прежние APK 1.0.0 и 1.2.0) подписаны этим ключом, поэтому
  обновление поверх старой версии ставится без переустановки. **Не удаляйте и не
  пересоздавайте этот keystore** — иначе Android отклонит обновление
  (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`).
- Ключи и пароли в репозиторий не добавляются; APK — debug-сборка (`android:debuggable=true`).
- Если перейти на собственный release-keystore, пользователям старых debug-сборок придётся
  один раз удалить приложение и поставить APK заново (данные при этом потеряются).

### Как работает установка обновления

1. `UpdateManager.check()` (фон): HTTPS GET манифеста (до 64 КиБ), строгий разбор
   (`UpdateManifest`/`MiniJson`), `versionCode` манифеста > установленного → «Доступно».
2. Диалог «Доступно обновление X.Y.Z» с заметками; кнопки «Обновить» / «Позже».
3. `downloadAndVerify()`: HTTPS-загрузка в `filesDir/updates/` (не в `cacheDir`: система
   может вытеснить кэш, пока открытая сессия PackageInstaller дочитывает APK; удаляются
   только старые `*.part`), прогресс в диалоге, затем проверки: SHA-256 (constant-time),
   packageName = `org.kadr.app`, `versionCode` в APK совпадает с манифестом и больше
   установленного, подпись APK совпадает с подписью установленного приложения
   (`GET_SIGNING_CERTIFICATES`).
4. Если не выдано «Установка неизвестных приложений» (`canRequestPackageInstalls()`), диалог
   отправляет в `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`; после возврата установка
   продолжается. Ожидающий APK и флаг ожидания разрешения сохраняются в
   `onSaveInstanceState`, поэтому переживают пересоздание Activity (смена шрифта/языка,
   «не оставлять активности»). Без разрешения — понятное сообщение по-русски.
5. `PackageInstaller` Session API (`MODE_FULL_INSTALL`) в фоновом потоке (копирование APK и
   `commit()` не на главном потоке). `UpdateInstallReceiver` на `STATUS_PENDING_USER_ACTION`
   открывает системное подтверждение, если приложение на переднем плане, а из фона
   (Android 10+ запрещает фоновый `startActivity`) показывает уведомление с тем же
   `PendingIntent` — тап по нему открывает подтверждение. Терминальные статусы —
   русские тосты, при успехе `filesDir/updates` очищается.

Ограничения: обновление проверяется только при старте и по кнопке (без фоновой проверки);
`minVersionCode` в манифесте носит информационный характер (показывает предупреждение, но
не блокирует «Позже»); для подтверждения установки из фона нужно разрешение на уведомления
(иначе тост «Откройте KADR и подтвердите установку обновления»); APK весит 19,47 МиБ и
укладывается в лимит Cloudflare Pages 25 МиБ на файл — при росте (>25 МиБ) понадобится R2
или сборка только под `arm64-v8a`.

## Требования для сборки

- JDK 17/21 (`JAVA_HOME`), Android SDK Platform 35, Build-Tools 35.0.0
  (`ANDROID_HOME`), Gradle 8.9, AGP 8.7.3, Kotlin 2.0.21.
- Android NDK `27.2.12479018` (`sdkmanager "ndk;27.2.12479018"`).
- Rust (`cargo 1.100.1`) с таргетами `rustup target add aarch64-linux-android x86_64-linux-android`.
- Локальный `D:\Android\tools\gradle-8.9\bin\gradle.bat` (или Android Studio).
- Опционально `SC_TMDB_TOKEN` (или `-PkadrTmdbToken=...`) при сборке — иначе TMDB-токен
  вводится в настройках приложения.

## Сборка

```powershell
# 1. Rust-ядро под Android -> app/src/main/jniLibs/<abi>/libsc.so
#    и Rust-резолвер (crates/ua-resolver) -> libua_resolver.so
cd android
.\build-rust.ps1                      # arm64-v8a + x86_64; можно -Abis arm64-v8a

# 2. APK + unit-тесты (UI-бандл ui/dist/index.html и чистое подмножество plugins/
#    копируются в assets задачей syncKadrAssets автоматически)
$env:ANDROID_HOME = "D:\Android\Sdk"
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.2.13-hotspot"
& "D:\Android\tools\gradle-8.9\bin\gradle.bat" :app:assembleDebug :app:testDebugUnitTest --no-daemon

# 3. Публикация обновления (сборка, latest.json, Cloudflare Pages kadr-app)
cd ..
.\android\publish-release.ps1
```

В репозитории нет `gradlew`/`gradle-wrapper.jar`; `gradle/wrapper/gradle-wrapper.properties`
указывает на Gradle 8.9. В Android Studio открывать папку `android/` как проект.
APK: `android/app/build/outputs/apk/debug/app-debug.apk`. Установка вручную:
`adb install -r app\build\outputs\apk\debug\app-debug.apk` или разрешить установку из
неизвестных источников на телефоне.

## Использование

1. Запустить приложение — оно само поднимет локальный хост и откроет UI с `127.0.0.1`.
2. Для ТВ/второго пульта в той же Wi‑Fi открыть `http://<IP-телефона>:8791/tv`
   (привязка пульта — `/remote`); IP виден в уведомлении и в верхней панели.
3. «Сменить адрес» → настройки: LAN-шлюз, порт, TMDB-токен, «Проверить обновления» или
   переключение на режим «Другой KADR в LAN» с адресом `http://<IP-ПК>:8791/`.
4. Кнопка «Назад»: выход из fullscreen → история WebView → сворачивание задачи в фон
   (сервер и сервис остаются). Свайп из недавних останавливает сервер.

## Ограничения на телефоне

- **Плагины и резолвер.** Манифесты 11 плагинов и `sources-config.json` в APK есть; 7
  v1-источников включены по умолчанию. `org.kadr.archive-public-domain` работает без
  резолвера (поиск и прямой MP4 с archive.org). Остальные шесть (`dailymotion`, `kinobase`,
  `lordfilm`, `rutube`, `ua-official`, `vidlink`) обращаются к встроенному резолверу
  `libua_resolver.so` на `127.0.0.1:8790` (`crates/ua-resolver`, порт `tools/ua_resolver.py`).
  Работают Kinobase, LordFilm, RUTUBE, UA-поиск/`resolve` (eneyida, ashdi, ua.film — без
  uakino) и поиск Dailymotion. Не работают: `uakino` и CDN Dailymotion (`/dmstream`) — за
  Cloudflare нужна TLS-имперсонация (403), `/vidlink` — `no_browser` без Playwright;
  подробности в `docs/ua-resolver-rs.md`.
- **Каталог.** `/api/catalog` и `catalog_titles` в `/api/health` — локальная БД
  (`filesDir/kadr.db`). Автоматического сканирования памяти телефона нет; плагины её не
  заполняют (онлайн-поиск идёт через `POST /api/sources/search` и `POST /api/sources/resolve`).
  Дополнительно — импорт метаданных (`sc metadata import`). Ручные источники и прямые ссылки
  работают. TMDB-метаданные — при токене в настройках или вшитом при сборке
  (`SC_TMDB_TOKEN`/`-PkadrTmdbToken`); вшитый токен извлекаем из APK, поэтому не публикуйте
  APK с секретным токеном.
- Воспроизведение в WebView ограничено кодеками WebView (H.264/AAC — ок; HEVC/MKV и т.п.
  могут не играть).
- `x86_64`-библиотека добавлена для эмулятора и увеличивает APK примерно на 5,8 МиБ.

## Файлы

- `app/src/main/java/org/kadr/app/MainActivity.kt` — WebView, запуск локального хоста,
  настройки, диалоги обновления.
- `.../LocalServer.kt` — запуск/остановка `libsc.so` и `libua_resolver.so`,
  health-check, распаковка UI/плагинов, логи, LAN IP.
- `.../LocalHost.kt` — чистые аргументы/окружение/URL хоста и резолвера (тестируется на JVM).
- `.../KadrCastService.kt` — foreground service (`connectedDevice`), уведомление, остановка
  при свайпе из недавних.
- `.../UpdateManifest.kt`, `.../UpdateManager.kt`, `.../UpdateInstallReceiver.kt` — манифест,
  SHA-256, загрузка в `filesDir/updates`, PackageInstaller и уведомление-подтверждение.
- `.../ServerPrefs.kt`, `.../ServerUrl.kt` — настройки (режим, шлюз, TMDB, флаги запроса
  прав) и нормализация внешнего адреса.
- `app/src/main/jniLibs/arm64-v8a/libsc.so`, `x86_64/libsc.so` — Rust-хост; рядом
  `libua_resolver.so` — Rust-резолвер (оба собираются `build-rust.ps1`; `-RequireResolver`
  требует резолвер).
- `app/src/main/assets/` — генерируется Gradle-задачей `syncKadrAssets`: `ui/index.html`,
  `plugins/*` (11 манифестов + `state.json` + данные), `sources-config.json` (в исходниках
  не хранится).
- `app/src/test/java/org/kadr/app/*Test.kt` — 20 JVM-тестов (`ServerUrlTest` 7,
  `LocalHostTest` 7, `UpdateManifestTest` 6).
- `build-rust.ps1`, `publish-release.ps1`, `release-notes.txt`, `README.md`.
- `../docs/android-host.md` — архитектура, проверки, ограничения, обновления.
- `../docs/ua-resolver-rs.md` — Rust-резолвер: маршруты, отличия от Python, сборка.
- `../crates/ua-resolver/` — исходники резолвера.

## Что проверить на устройстве

Установить APK, убедиться, что локальный хост стартует и UI открывается с `127.0.0.1:8788`,
приложение не запрашивает доступ к видео/медиафайлам и не сканирует память телефона;
затем — `http://<IP-телефона>:8791/remote` с другого устройства; воспроизведение,
fullscreen, поворот; работу в фоне и остановку свайпом (процесс `libsc.so` не остаётся);
разрешение POST_NOTIFICATIONS и FGS на Android 14/15; «Проверить обновления» (диалог,
загрузка, запрос «Установка неизвестных приложений», подтверждение установки, установка
поверх v1.4.0, в том числе из фона через уведомление); перезапуск после обновления.
