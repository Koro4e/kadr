# ua-resolver-rs: Rust-порт `tools/ua_resolver.py`

Дата: 26.12.2026. Крейт: `crates/ua-resolver` (бинарь `ua-resolver`, пакет `ua-resolver`).
Оригинал на Python (`tools/ua_resolver.py`, http://127.0.0.1:8790) остаётся рабочим и не изменялся.

## Что это

Автономный HTTP-резолвер для медиа-провайдеров KADR: отдаёт те же JSON-ответы и те же
прокси-URL, что и Python-версия, но без Playwright и `curl_cffi`. Зависимости:
`axum 0.8`, `tokio`, `reqwest 0.12` (rustls-tls, stream), `regex`, `serde_json`
(с `preserve_order`, чтобы порядок ключей совпадал с Python), `url`, `futures-util`.

## CLI

```
ua-resolver [--port 8790] [--host 0.0.0.0]
ua-resolver --help
```

- `--port` по умолчанию `8790`, `--host` по умолчанию `0.0.0.0`; принимаются формы `--port=N`, `--host=H`.
- Некорректные аргументы: сообщение в stderr, код выхода 2.
- Self-proxy URL (`url` в ответах и ссылки в переписанных плейлистах) строятся от
  фактически заданного порта (`http://127.0.0.1:{port}`). Python жёстко использует 8790,
  поэтому на тестовом порту URL отличаются только портом.
- Поддерживаются `GET` и `HEAD`; прочие методы — `501 text/plain`.
- Ответы JSON: `content-type: application/json; charset=utf-8`, `Access-Control-Allow-Origin: *`,
  компактный JSON (Python печатает с пробелами; структура и значения совпадают).

## Маршруты

| Маршрут | Параметры | Что делает |
| --- | --- | --- |
| `/health` | — | `{ok, providers:[ashdi,hdvbua], search:[ashdi,eneyida,kinoukr,uafilm,uakino]}` |
| `/search` | `provider`, `q` | `all` (или пусто) — агрегатор eneyida/ashdi/uafilm/uakino; `dailymotion` — DM; иначе один из `search`-провайдеров |
| `/resolve` | `provider,id` или `page` (+`any`) | ID-провайдеры (hdvbua, ashdi) или страница (eneyida/uafilm/uakino/kinoukr, `any=1` — перебор) |
| `/dm` | `id` | Dailymotion metadata → проксированный master |
| `/rt-search` | `q` | Поиск Rutube |
| `/rt` | `id` | Rutube options → `video_balancer.m3u8` |
| `/kb-search` | `q` | Поиск Kinobase (TTL 180 c, до 8 элементов) |
| `/kb` | `page` (`page\|s=N\|e=N`) | Kinobase: страница → balancer → catalog-api → master |
| `/kb-episodes` | `page` | Сезоны/серии/озвучки/длительности Kinobase |
| `/kstream` | `u`, `Range` | Прокси потока Kinobase (`*.tazaromikaz.link`), rewrite HLS, HEAD, 206 |
| `/lf-search` | `q` | Поиск LordFilm (JS-challenge решается без браузера) |
| `/lf` | `page` (`page\|s=N\|e=N`) | LordFilm фильм/серия → master через datavex/corevia embed |
| `/lf-episodes` | `page` | Сезоны/серии/озвучки/субтитры LordFilm |
| `/lfstream` | `u`, `Range` | Прокси потока LordFilm (`*.interkh.com` и др. из манифеста) |
| `/dmstream` | `u`, `Range` | Прокси Dailymotion CDN (`*.dailymotion.com`, `*.dmcdn.net`) |
| `/astream` | `u`, `Range` | Прокси Ashdi |
| `/rstream` | `u`, `Range` | Прокси Rutube (`rutube.ru`, `rtbcdn.ru`) |
| `/vstream` | `u`, `h`, `Range` | Прокси VidLink |
| `/vidlink` | `id, kind, s, e` | **Заглушка**: `no_browser` (см. деградации) |
| `/vidlink-search` | `q, kind, s, e` | Эвристика для ID (`tt…`/число): 1 элемент с label |
| любой другой | — | `404 {"ok":false,"error":"not_found","path":"..."}` |

Ошибки валидации (400) и их тексты совпадают с Python: `provider and id required`,
`id must be numeric`, `q required`, `page required`, `u required`, `id required`,
`unknown_provider`. Пустой `q` у `*-search` возвращает `{ok:true,count:0,items:[]}`.

## Архитектура

- `src/main.rs` — CLI, axum `Router::fallback` (ручной разбор пути/query как в Python),
  JSON/bytes/stream-ответы, HEAD, маршрутизация.
- `src/util.rs` — константы, `quote`/`quote_plus`, `urljoin`, `host_of`, `origin_of`,
  `py_str`/`truthy`/`py_int_*` (семантика приведения типов Python), `FetchError`,
  `Http` с клиентами `plain`, `lf` (без авто-редиректов), `kb_proxy` (env `SC_KINOBASE_PROXY`),
  `request_ok`, `header_ci`, кэши.
- `src/resolvers.rs` — таблица провайдеров `PLAYERS`, `resolve`/`resolve_page`/`resolve_any`,
  `search`/`search_all` (чередование, релевантность, `MAX_ITEMS`), `uakino_search`,
  каталоги eneyida/ashdi/uafilm, `dm_search`, `dm_resolve`, `dm_refresh_token`.
- `src/streams.rs` — общий `proxy_generic` (HLS rewrite), `dm_stream` (кэш 1200 c),
  `rt_search`/`rt_resolve`/`rt_stream`, `at_stream`, `lf_stream` (метки аудиодорожек),
  `vl_stream`, rewrite-хелперы.
- `src/kinobase.rs` — поиск, `_kb_pick_master` (JSON `.json` метаданные, выбор качества),
  загрузка эпизодов через catalog-api (кэши 300/120/180 c), `kinobase_resolve`,
  `rewrite_kinobase` (префикс `/content-router/r`), `ks_stream` (HEAD с fallback на
  `Range: bytes=0-0`, стриминг `bytes_stream()`).
- `src/lordfilm.rs` — собственная cookie-jar (по хостам), ручные редиректы (до 10),
  решение JS-challenge `get_jhash` (1 677 696 итераций) с cookie `__js_p_`/`__jhash_`/`__jua_`,
  до 4 раундов; парсинг iframe datavex/corevia, embed-HTML, `seasons: [...]` сканером
  скобок, аудио-метки, кэши страницы/резолва/эпизодов/поиска. При интерстишиале без
  iframe страница перезапрашивается до 3 раз.

### Прокси-окружение

Как и Python `urllib`, клиенты уважают `HTTPS_PROXY`/`https_proxy`/`HTTP_PROXY`/`http_proxy`/
`ALL_PROXY`/`all_proxy` и `NO_PROXY`. Это обязательно: `cdndirector.dailymotion.com`
отдаёт токен, привязанный к прокси-выходу; напрямую CDN отвечает 403 (`E030`).
`SC_KINOBASE_PROXY` (если задан) используется отдельным клиентом только для kinobase-хостов.

## Отличия и честные деградации

| Область | Python | Rust | Статус |
| --- | --- | --- | --- |
| uakino: поиск и `resolve?page=uakino...` | `curl_cffi` с TLS-имперсонацией, 200 | обычный reqwest/rustls → `403 Forbidden` | **деградация**: `{"ok":false,"error":"upstream","reason":"HTTP Error 403: Forbidden"}`; в `/search?provider=all` попадает в `errors`, элементов на 7 меньше |
| kinoukr | 0 результатов на живых запросах | 0 результатов, `ok:true` | совпадает (сайт пуст/блокирован для обоих) |
| VidLink `/vidlink` | Playwright headless | `{"ok":false,"error":"no_browser","reason":"vidlink requires headless browser (Playwright), unavailable in ua-resolver-rs","id":...,"kind":...}` | **деградация**: без браузера; `/vidlink-search` и `/vstream` работают |
| Dailymotion `/dm` | metadata + priming манифеста; `primed:true` | metadata ок, но манифест CDN для rustls через прокси → `403` (`E005`), priming не удаётся: `primed:false` | **частичная деградация**: поиск и метаданные работают, `/dmstream` upstream отдаёт 403 |
| LordFilm `/lf-search` | Playwright; на момент проверки для «матриця» 0 элементов | JS-challenge решается нативно; для русских запросов («во все тяжкие», «игра престолов», «интерстеллар», «матрица») находит реальные фильмы/сериалы | **улучшение**; на «матриця» оба возвращают 0 (совпадает) |
| LordFilm `/lf`, `/lf-episodes` | Playwright | без браузера, challenge + парсинг embed | совпадает; отличаются только подписанные параметры `fckz2/ha/hi/ht/hu/hui` (выдаются на запрос) |
| Тексты ошибок upstream | Python-исключения (`HTTP Error 403: Forbidden`, `timed out`, …) | ошибки reqwest в похожем формате (`HTTP Error 403: Forbidden`, `timed out: …`, либо текст reqwest) | формулировки могут отличаться |
| JSON | `json.dumps` с пробелами, порядок ключей вставки | компактный, порядок ключей сохранён (`preserve_order`) | семантически идентично |
| Self-proxy URL | всегда порт 8790 | фактический порт процесса | на 8790 идентично |
| Динамические подписи | `tazaromikaz` id, `guids`, `ha/hi`, `sec` и т.п. | другие значения | ожидаемо: выдаются upstream на каждый запрос |

## Сборка

Windows (release):

```powershell
cargo build -p ua-resolver --release --manifest-path D:\superpupercinema\Cargo.toml
# -> D:\superpupercinema\target\release\ua-resolver.exe
```

Android arm64 (NDK 27.2.12479018, API 26, 16 KB page-size, size-optimised, stripped):

```powershell
$ndk='D:\Android\Sdk\ndk\27.2.12479018'
$tc="$ndk\toolchains\llvm\prebuilt\windows-x86_64\bin"
$clang="$tc\aarch64-linux-android26-clang.cmd"
$env:CC_aarch64_linux_android=$clang
$env:AR_aarch64_linux_android="$tc\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$clang
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS='-C link-arg=-Wl,-z,max-page-size=16384'
$env:CARGO_PROFILE_RELEASE_OPT_LEVEL='s'
$env:CARGO_PROFILE_RELEASE_LTO='thin'
$env:CARGO_PROFILE_RELEASE_STRIP='symbols'
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS='1'
cargo build -p ua-resolver --release --manifest-path D:\superpupercinema\Cargo.toml --target aarch64-linux-android
# -> D:\superpupercinema\target\aarch64-linux-android\release\ua-resolver
```

Артефакты (26.12.2026):

| Файл | Размер | Примечание |
| --- | --- | --- |
| `target\release\ua-resolver.exe` | 7 209 984 Б (6,88 МиБ) | Windows x86_64 |
| `target\aarch64-linux-android\release\ua-resolver` | 4 481 968 Б (4,27 МиБ) | ELF64 AArch64 PIE, stripped, сегменты LOAD выровнены на `0x4000` (16 КиБ) |

## Проверка

Rust запускался на `127.0.0.1:8796` (debug) и `127.0.0.1:8797` (release) рядом с живым
Python на 8790; продакшн-порты 8788/8791/8790 не трогались. Сравнение ответов (JSON
и побайтово плейлисты/сегменты):

Совпало (структура и значения, с точностью до динамических подписей и порта):
`/health`; `/kb-search?q=матриця` (8); `/kb?page=…матриця` (master, duration 8225, voice «Оригинал»);
`/kb-episodes` (фильм и `|s=0|e=0`); `/lf?page=…` (фильм, сериал, `|s=1|e=2`, `|s=2|e=1`);
`/lf-episodes` (сезоны, озвучки, субтитры); `/rt-search?q=матриця` (22); `/rt?id=f58502c5be5a8e1ed0f270672a10cac2`;
`/search` по eneyida (5), ashdi (7), uafilm (7), kinoukr (0); `/search?provider=all&q=матриця`
(12 против 19 у Python: те же eneyida/ashdi/uafilm, ошибка uakino в `errors`);
`/resolve?provider=hdvbua&id=74574`; `/resolve?provider=ashdi&id=312627`; `/resolve?page=…eneyida` (и `any=1`);
ошибки 400/404; HEAD для JSON и потоков; `/kstream` (master/child/сегмент 206, тела идентичны),
`/lfstream`, `/rstream`, `/astream` (master/child/Range 206); отказ по хосту 400 на всех
стрим-роутах; `/search?provider=dailymotion&q=documentary` (ID/названия/длительности совпадают;
шард постера `s1/s2` у CDN случайный); `/vidlink-search` (tt0816692 → 1, tt0903747 tv s1e1 → 1, hello → 0).

Не совпало / не проверено:
- uakino (поиск, `/resolve?provider=all` через uakino, `any=1` со страницы uakino) — 403, см. выше.
- `/dmstream` — upstream 403 для rustls; `/dm` отдаёт `primed:false`.
- `/vidlink` — заглушка `no_browser`.
- Android-бинарь не запускался (нет устройства/эмулятора под рукой); проверены ELF-заголовок,
  AArch64, отсутствие symtab/debug-секций и выравнивание LOAD `0x4000`.
- Windows release проверен дымовыми запросами: `/health`, `/kb-search`, `/kb`, `/kstream`
  (GET/HEAD), `/lf` (фильм и серия, холодный старт), `/rt-search`, `/resolve?provider=hdvbua`,
  `/nope`.
