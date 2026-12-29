# KADR ТВ в облаке Cloudflare: постоянная страница + relay

Статус: **развёрнуто и проверено вживую** (26.12.2026). Постоянная страница KADR ТВ —
`https://koro4e.eu.cc/tv/` (и `/`) — это настоящая ES5-страница KADR ТВ в облачном режиме, а не
лаунчер: она показывает «Ожидание подключения телефона» и 6-значный код, принимает подключение
телефона и играет видео напрямую с HTTPS-источника. Control-plane (регистрация ТВ, код, привязка
телефона, команды, состояние) идёт через Worker `kadr-cloud` с Durable Object `Hub` на том же
домене. **Видео через Cloudflare не передаётся.**

LAN-режим (`sc.exe serve` → `http://<ПК>:8791/tv`, `/tv/api/register`, `/tv/ws`, `/api/cast/*`)
не изменился; страница `/tv` собирается из тех же `ui/tv/*` и работает в обоих режимах.

**Быстрый пульт по QR (26.12.2026):** на экране ожидания ТВ показывает QR и адрес
`…/r/<32hex>` (облако — `https://koro4e.eu.cc/r/<key>`, LAN — `http://<ПК>:8791/r/<key>`).
Телефон сканирует QR → сразу открывается лёгкий веб-пульт (без установки, каталога и 6-значного
кода): play/pause, ±10 с, серия/озвучка, громкость, стоп, статус «Сейчас на ТВ» и время. Подробности
— раздел «Быстрый пульт по QR» ниже.

## Компоненты

| Что | Где | Исходники |
| --- | --- | --- |
| Страница ТВ (облако) | `https://koro4e.eu.cc/tv/`, `/` (Pages `kadr-tv`) | `ui/tv/*` → `tools/build-tv-page.mjs` → `cloudflare/index.html`, `cloudflare/tv/index.html` |
| Страница ТВ (LAN) | `http://<ПК>:8791/tv` | тот же билд → `crates/sc-cli/assets/tv_page.html` (вшивается в `sc.exe`) |
| Быстрый пульт по QR | `https://koro4e.eu.cc/r/<key>` (облако), `http://<ПК>:8791/r/<key>` (LAN) | `ui/quick/remote.html` → `tools/build-quick-remote.mjs` → `cloudflare-worker/src/quick-page.js`, `crates/sc-cli/assets/quick_remote.html` |
| Relay HTTP + WS | `https://koro4e.eu.cc/api/cloud/*`, `wss://koro4e.eu.cc/ws/cloud`, `wss://koro4e.eu.cc/r/<key>/ws` | `cloudflare-worker/src/index.js`, `cloudflare-worker/wrangler.toml` |
| Запасной адрес relay | `https://kadr-cloud.koro4e.workers.dev` | CORS `*`, тот же Worker |
| Телефонный UI | KADR UI, раздел «На ТВ» → переключатель `LAN` / `Облако KADR` | `ui/src/cast/{cast.ts,useTvCast.ts,TvCastLayer.tsx}`, `ui/src/App.tsx` |

Worker задеплоен с zone routes `koro4e.eu.cc/api/cloud/*` и `koro4e.eu.cc/ws/cloud*` в зоне
`koro4e.eu.cc`. Проверено: маршруты перехватывают запросы поверх Pages-домена, поэтому страница
ТВ ходит на relay same-origin (`KADR_TV_CONFIG = { cloud: true, apiBase: "", wsBase: "" }`).

## Как это работает

1. Страница ТВ открывается без параметров. `POST /api/cloud/tv/register` создаёт (или по
   сохранённому в `localStorage` `kadr.tv.token` находит) комнату `r<12 hex>` и возвращает
   6-значный `code` и `tv_token`. ТВ открывает `wss://koro4e.eu.cc/ws/cloud?role=tv&token=<tv_token>`.
2. Телефон в «На ТВ» включает «Облако KADR» и вводит код: `POST /api/cloud/claim { code }`.
   Hub отдаёт телефону `token` контроллера (показывается один раз), ротирует код (код одноразовый),
   шлёт на ТВ `{ type: "claim", by }`, ТВ показывает «Телефон подключён: …».
3. Телефон отправляет `POST /api/cloud/receivers/:id/load` с потоком (только `https://`),
   получает `{ delivered, now, state }`; ТВ получает по WS `{ type: "load", load }` и запускает
   hls.js/нативный `<video>` **напрямую с источника**. ТВ шлёт по WS `state`/`episode`/`request`,
   Hub складывает их в комнату и рассылает подписчикам контроллера (WS `role=ctl`); телефон
   опрашивает `GET /api/cloud/status`.
4. После перезагрузки/обрыва ТВ берёт комнату из `localStorage`, получает в `hello` сохранённый
   `load` и `state`, продолжает с позиции хаба и остаётся на паузе, если на паузе был телефон.
5. `release` — ТВ возвращается на экран ожидания с новым кодом, нагрузка и владелец очищаются.
   `forget` — комната удаляется, ТВ получает `forget`, его WS закрывается с кодом `4001`, страница
   регистрирует новую комнату.

## Протокол relay (`cloudflare-worker/src/index.js`)

Все ответы JSON, CORS `*`, без cookie; авторизация — `Authorization: Bearer <token контроллера>`.
Токены — 64 hex (32 случайных байта), в Durable Object хранятся только SHA-256-хеши; сырые токены
выдаются один раз (`tv_token` при регистрации, `token` при первом `claim`).

| Метод и путь | Тело / авторизация | Ответ |
| --- | --- | --- |
| `GET /api/cloud/health` | — | `{ ok, service: "kadr-cloud", rooms, online }` |
| `POST /api/cloud/tv/register` | `{ token?, name? }` | `{ ok, id, name, code, claimed, owner_name, tv_token, resumed, ws_path, quick_path, quick_expires_at }` |
| `POST /api/cloud/claim` | `{ code, name? }`, Bearer необязателен | `{ ok, device, receiver, token? }` (`token` — только если контроллер новый) |
| `POST /api/cloud/receivers/:id/claim` | `{ code }` | то же для конкретного ТВ |
| `GET /api/cloud/status` (`/receivers`) | Bearer | `{ ok, enabled, cloud: true, gateway: true, device, receivers[] }`; без валидного токена — `200` с пустым списком |
| `POST /api/cloud/receivers/:id/load` | Bearer владельца, тело `CastLoad` | `{ ok, delivered, now, state }` |
| `POST /api/cloud/receivers/:id/command` | Bearer владельца, `{ command, … }` | `{ ok, delivered, command }` |
| `POST /api/cloud/receivers/:id/request/clear` | Bearer владельца | `{ ok }` |
| `POST /api/cloud/receivers/:id/release` | Bearer владельца | `{ ok, receiver }` (код ротирован) |
| `POST /api/cloud/receivers/:id/forget` | Bearer владельца | `{ ok }` |
| `GET /ws/cloud?role=tv&token=<tv_token>` | WebSocket | `hello { receiver, load, state }`, `load`, `command`, `claim`, `release`, `forget` |
| `GET /ws/cloud?role=ctl&token=<token>` | WebSocket | `ready { device }`, `state`, `episode`, `request`, `receiver`, `forgotten` |

Команды (`command`): `play`, `pause`, `toggle`, `seek { position }`, `seek_by { delta }`, `next`,
`prev`, `next_episode`, `episode { season?, episode?, delta? }`, `audio { index }`, `stop`,
`volume { volume: 0..1 }`, `mute { muted: boolean }`. `stop` очищает `load`/`now`/`pending` и
переводит состояние в `idle`.

Кадры ТВ → Hub: `state { status, position, duration, playing, volume, muted, engine, error,
audio_tracks, audio_index }`, `episode { season, episode, title, subtitle }`,
`request { request: "next"|"prev"|"episodes"|"episode", season?, episode? }`, `ping`.

### Валидация `load` и ограничения

- Размер тела ≤ 64 КиБ; `item.title` обязателен; `sources` ≤ 8, `episodes` ≤ 600,
  `audio_tracks` ≤ 32; строки обрезаются (заголовок 200 символов и т.п.).
- **Только `https://`-источники.** `http://` и относительные `/api/...` отклоняются с
  `400 { error: "cloud_https_only" }`: на HTTPS-странице они всё равно были бы заблокированы как
  mixed content, а LAN-прокси `/api/proxy`, `/api/play` на облачном домене не существует.
  В `episodes` источники с не-HTTPS URL просто отбрасываются.
- Комнаты: ≤ 128; пустые офлайн-комнаты живут 2 ч, привязанные офлайн — 14 дней (чистка при
  HTTP-запросах). `code` — 6 цифр, только у непривязанной комнаты, ротируется при `claim` и
  `release`; чужому контроллеру `code` не отдаётся (`code: null`, `mine: false`).
- Rate limit (в памяти экземпляра DO): `claim` — 12/мин на IP, `register` — 40/10 мин на IP.
- `load`/`command` доступны только владельцу комнаты (`403`), без/с чужим Bearer — `401`.

## Быстрый пульт по QR (`/r/<key>`)

Один и тот же протокол и одна и та же страница для облака и LAN; отличается только origin
(`https://koro4e.eu.cc` / `http://<ПК>:8791`).

### Как работает

1. Экран ожидания ТВ (`#screen-wait` → `#tvQuickCard`) показывает адрес и QR-код. QR рисует
   `tv.js` (`renderQuick()`) из вшитого генератора `ui/tv/qr.js` (`qrcode-generator@1.4.4`, ES5,
   SVG, без сети); адрес — `location.origin + data.quick_path`. `quick_path` и `quick_expires_at`
   приходят в ответе `POST /tv/api/register` и `POST /api/cloud/tv/register` (и при новой
   регистрации, и при resume).
2. Телефон сканирует QR → `GET /r/<key>` → лёгкая самодостаточная страница (≈24 КБ, inline
   CSS/JS, ES5, без внешних запросов, `noindex`; CSP `default-src 'none'`, `connect-src 'self' ws:
   wss:` в облаке и `'self' ws:` в LAN). Страница открывает WS `…/r/<key>/ws` (`ws://` на LAN,
   `wss://` в облаке). Неизвестный/просроченный/ротированный ключ отдаёт `410` со страницей
   «QR-пульт устарел»; путь не вида `/r/<32hex>` в облаке — `404`.
3. Пульт показывает «Сейчас на ТВ» (название, серия/источник), статус (`Играет`/`Пауза`/…),
   время и прогресс, онлайн ли ТВ; кнопки: play/pause, −10 с / +10 с, пред./след. серия,
   озвучка (если дорожек > 1), громкость −/+, mute, стоп. После перезагрузки страница
   переподключается с тем же ключом; при `revoked` показывает непроходимую плашку «Пульт отключён».
4. Команды пульта уходят в тот же `CastHub` (LAN) / Durable Object `Hub` (облако), что и команды
   обычного контроллера: те же 14 команд и та же валидация (`buildCommandFrame` в Worker,
   санитайзер команд в Rust), событие получает ТВ.

### Кадры WS пульта

- Сервер → пульт: `hello { receiver: { id, name, online, claimed, owner_name }, state, now,
  expires_at }` — **без 6-значного `code`** и без токенов; `status { receiver, state, now }`,
  `state { state }`, `now { now }` — обновления комнаты; `revoked { reason }` — ключ больше не
  действует (`rotated`, `forgotten`, `tv_offline`, `expired`); `ack { ok: true, delivered, command }`
  на принятую команду; `error { error }` на невалидную команду/превышение лимита.
- Пульт → сервер: `{ type: "command", command, … }` (аргументы как у
  `POST /api/cloud/receivers/:id/command`: `seek_by { delta }`, `volume { volume }`,
  `mute { muted }`, `audio { index }`, `episode { season?, episode?, delta? }` и т.д.) и
  `{ type: "ping" }` → `{ type: "pong" }`.
- `stop` дополнительно очищает `load`/`now`/`pending` и переводит состояние в `idle`.
- Пульт не умеет `load`, `claim`, `release`, `forget`: через него нельзя запустить свой поток,
  назначить владельца или узнать код привязки.

### Ключ, TTL, отзыв, лимиты

- Ключ — 32 hex (128 бит, `randomHex(16)` в Worker, `random_hex(16)` в Rust), передаётся только в
  пути `/r/<key>`; на сервере хранится только SHA-256 (`room.quick_hash`, `Receiver.quick_hash`).
  TTL — 12 ч (`QUICK_TTL_MS` / `QUICK_TTL_SECS`), `quick_expires_at` отдаётся ТВ и пульту.
- Ротация: каждый `POST /api/cloud/tv/register` (включая resume) и каждый успешный
  `POST /tv/api/register` с существующим ключом выпускает новый ключ. Старый QR отдаёт `410`,
  открытые WS старого ключа получают `revoked { reason: "rotated" }`; сервер вызывает
  `close 4001`, а пульт закрывает WS сам по кадру `revoked`; в Worker обработчик quick-сокета
  дополнительно сверяет `att.keyHash` с текущим `room.quick_hash`.
- Отзыв: `forget` удаляет комнату/приёмник и шлёт `revoked` (`forgotten`); в LAN `tv_disconnect`
  (закрытие WS ТВ) очищает ключ и шлёт `revoked { reason: "tv_offline" }`. `release` ключ не
  отзывает: ТВ остаётся на экране ожидания с тем же QR, но владелец/код сброшены, `load` очищен.
  В облаке при обрыве WS ТВ ключ сохраняется (ТВ может переподключиться), пульт видит `online: false`.
- Лимиты: облако — страница `/r/<key>` 120 запросов/мин на IP, WS 60/мин на IP, команды 40 за 10 с
  на комнату (`quickcmd:<roomId>`), при превышении `429`/`error`; LAN — команды 40 за 10 с на
  приёмник (`QUICK_COMMAND_RATE`), WS-heartbeat 25 с / обрыв после 60 с тишины.
- Страница пульта не использует cookie и не пишет ключ в хранилище (он остаётся в адресной строке);
  заголовки отдачи: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`.

### Файлы

- `ui/quick/remote.html` — исходник страницы пульта (ES5, inline CSS/JS).
- `tools/build-quick-remote.mjs` — ES5-проверка, запись `crates/sc-cli/assets/quick_remote.html` и
  `cloudflare-worker/src/quick-page.js` (`export const QUICK_PAGE_HTML`).
- `cloudflare-worker/src/index.js` — маршруты `/r/*` (top-level fetch), `quickPage`/`quickWs`,
  `issueQuick`/`quickGrant`/`quickRoom`/`revokeQuick`, `broadcastQuick` (безопасные кадры в
  quick-сокеты `quick:<roomId>`), rate limit `quickcmd:*`; `wrangler.toml` — route
  `koro4e.eu.cc/r/*`.
- `crates/sc-cli/src/cast.rs` — `quick_hash`/`quick_expires_at`/`quick_cmd_times`, `quick_tx`
  (broadcast), `rotate_quick`, `quick_valid`, `quick_subscribe`, `quick_command_for`,
  `tv_disconnect`/`forget` → `revoked`.
- `crates/sc-cli/src/remote.rs` — `GET /r/<key>` (страница или `410`) и `GET /r/<key>/ws`
  (WebSocket, `run_quick_ws_session`) в `handle_gateway`; `QUICK_PAGE_HTML`/`QUICK_EXPIRED_HTML`.
- `ui/tv/qr.js`, `ui/tv/tv.js` (`renderQuick()`), `ui/tv/tv.html` (`#tvQuickCard`), `ui/tv/tv.css`,
  `tools/build-tv-page.mjs` — QR на экране ожидания ТВ (вшивается в `tv_page.html` и Pages).

## Страница ТВ в облачном режиме (`ui/tv/tv.js`)

- `var CFG = window.KADR_TV_CONFIG || {}; var CLOUD = Boolean(CFG.cloud);` — LAN-сборка получает
  пустой конфиг, облачная `{ cloud: true, apiBase: "", wsBase: "" }`.
- Регистрация: `POST /api/cloud/tv/register` (LAN: `/tv/api/register`), токен берётся из
  `token` или `tv_token`, хранится в `localStorage` (`kadr.tv.token`, `kadr.tv.id`).
- WS: `(CFG.wsBase || ws(s)://location.host) + '/ws/cloud?role=tv&token=…'` (LAN: `/tv/ws?token=…`).
- `absUrl` в облаке возвращает пустую строку для относительных URL; для `http://`-потока на
  HTTPS-странице — пропуск источника или ошибка «Источник не HTTPS» (`mixed_content`).
- Экран ожидания: «Ожидание подключения телефона», плашка `KADR · Облако`, подсказка про
  «Облако KADR» на телефоне; после привязки — «Подключено к KADR · телефон …» / «Телефон подключён: …».
- `hello` с сохранённым `load`: позиция берётся из `state.position`, при `state.status === "paused"`
  видео остаётся на паузе (не запускается самопроизвольно после перезагрузки ТВ).
- Совместимость с Chromium 47 сохранена: ES5, без `var()`/Grid/flex-gap/`clamp()`, `polyfills.js`
  (включая `URL.prototype.searchParams`) → `hls.js` (ES5) → `tv.js`, статические woff2.

## Телефон (`ui/src/cast/*`, «На ТВ»)

- В `cast.ts`: ключи `kadr.cast.mode` (`cloud`|`lan`), `kadr.cloud.token`, `kadr.cloud.base`
  (по умолчанию `https://koro4e.eu.cc`), активный ТВ — `kadr.cast.active.cloud` (LAN:
  `kadr.cast.active`). На доменах `koro4e.eu.cc` / `*.pages.dev` / `*.workers.dev` облако
  включается само; на LAN-адресе по умолчанию LAN, пока пользователь не переключит.
- В облачном режиме `castFetch` заменяет `/api/cast/*` на `/api/cloud/*`, шлёт
  `Authorization: Bearer`, `credentials: "omit"`, сохраняет `token` из ответа `claim`.
- `onlineCastSources` в облаке разворачивает `/api/proxy?u=<base64url>` в исходный `https://`-URL
  (чтобы ТВ качал поток напрямую); при ошибке `cloud_https_only` UI показывает понятный текст:
  «Облако KADR воспроизводит только HTTPS-видео (MP4/HLS)…».
- `useTvCast` отдаёт `cloud` и `setCloudMode`; `TvCastLayer` рисует переключатель `LAN | Облако KADR`
  (`#tvCastLanBtn`, `#tvCastCloudBtn`) в форме ввода кода и меняет подсказку.

### Ограничение этапа 1

Полноценный UI KADR на телефоне (каталог, плагины-резолверы, локальная библиотека) по-прежнему
требует LAN-хоста KADR: облако заменяет только связку «телефон ↔ ТВ» (relay). Поэтому «Облако KADR»
включается в UI, открытом с ПК/телефона в LAN. Локальные файлы и LAN-потоки из облака недоступны
(см. `cloud_https_only`); онлайн-источники с абсолютными `https://` URL (или развёрнутыми из
`/api/proxy`) отправляются на ТВ, при этом источник обязан отдавать видео по HTTPS (для HLS hls.js
на ТВ нужен CORS на источнике). Этап 2 — хостинг самого UI/каталога в облаке — не делался.

## Сборка и деплой

```powershell
# 0. Если менялся ui/quick/remote.html — страница быстрого пульта (LAN-ассет + Worker)
cd D:\superpupercinema
node tools\build-quick-remote.mjs

# 1. Relay (Worker + Durable Object, zone routes api/cloud/*, ws/cloud*, r/*)
cd D:\superpupercinema\cloudflare-worker
npx -y wrangler@latest deploy

# 2. Страница ТВ: LAN-ассет + облачные артефакты (QR вшивается из ui/tv/qr.js)
cd D:\superpupercinema
node tools\build-tv-page.mjs

# 3. Pages (kadr-tv)
npx -y wrangler@latest pages deploy cloudflare --project-name kadr-tv --branch main

# 4. Если менялся ui/tv/* или ui/quick/*: пересобрать sc.exe (вшивает LAN-страницы) и UI
cargo build -p sc-cli
cd ui; node node_modules\typescript\bin\tsc --noEmit; node node_modules\vite\bin\vite.js build; node scripts\gzip-dist.mjs
```

Проверка: `GET https://koro4e.eu.cc/api/cloud/health` → `200 {"ok":true,"service":"kadr-cloud",…}`;
`GET https://koro4e.eu.cc/tv/` → страница с `cloud: true`, текстом «Ожидание подключения телефона»
и QR-карточкой; `POST /api/cloud/tv/register` возвращает `quick_path` вида `/r/<32hex>`, а
`GET https://koro4e.eu.cc/r/<key>` — `200` (страница пульта) или `410` для устаревшего ключа.
Wrangler: `npx -y wrangler@latest` (OAuth в `%APPDATA%\xdg.config\.wrangler\config\default.toml`;
прав `dns_records:write` нет — DNS-записи не менялись, кастомный домен уже работал).

## Что проверено

- `cloud-e2e` (живой `https://koro4e.eu.cc/tv/` в headless Chrome + API relay): **32/32** —
  экран ожидания и код, регистрация комнаты, health, `status` без токена, неверный код, `claim`
  (в т.ч. одноразовость кода), `status` владельца/чужого, кадр `claim` на ТВ, отказ `load` для
  `http://` и `/api/play` (`cloud_https_only`), чужой контроллер (`401`), доставка и реальное
  воспроизведение HTTPS MP4 (`flower.mp4`, движок `native`), `state` в хабе, `pause`/`play`/`seek`/
  `volume`/`mute`, неизвестная команда (`400`), перезагрузка ТВ (та же комната, позиция хаба,
  пауза сохранена), `release` (новый код, старый не работает, старый токен без прав), `forget`
  (новая комната, удаление из хаба).
- `cloud-phone-e2e` (UI KADR на тестовом LAN-инстансе 8792/8793 + живой облачный ТВ): **21/21** —
  переключатель `LAN | Облако KADR`, LAN по умолчанию, облачный режим, ввод кода, привязка
  (токен, `kadr.cast.active.cloud`), кадр `claim`, `status` владельца, отказ локального фильма с
  понятным текстом, доставка HTTPS MP4 токеном телефона, пульт (статус «Играет»/«Пауза», кнопка
  play/pause), отвязка (ТВ на экране ожидания с новым кодом, форма ввода кода в облачном режиме).
- LAN-регрессии на пересобранном `sc.exe`: `cdp-tv` 47/47, `cdp-phone` 28/28,
  `cdp-pair-tvcode` 10/10, `cdp-tv-online` 8/8, `cast-e2e` 36/36; `cargo test -p sc-cli`:
  `cast::tests::` 9, `remote::tests::` 20, `proxy_` 7; `tsc --noEmit` без ошибок.
- `quick-proto-test` (живой Worker + DO `https://koro4e.eu.cc`, Node HTTP/WebSocket): **45/45** —
  `POST /api/cloud/tv/register` отдаёт `quick_path` `/r/<32hex>` и TTL ≈12 ч; `GET /r/<key>` →
  200 (самодостаточная страница, CSP), неизвестный WS-ключ → 401, мусорный путь → 404;
  `hello` пульта называет ТВ и не содержит 6-значного `code`;события online/offline при
  WS ТВ; 6-значный `claim` + `load` работают как раньше; `hello`/`state`/`now` пульта; все
  команды пульта (`toggle`, `seek_by`, `volume`, `mute`, `next`, `prev`, `audio`,
  `next_episode`, `episode`, `stop`) доходят до ТВ и получают `ack`; `nuke` и `delta: 99999`
  отклоняются; смена серии ТВ → `now`; `stop` → `idle`/`now: null`; повторный `register`
  ротирует ключ (старая страница 410, старый сокет получает `revoked rotated`); реконнект ТВ
  даёт offline/online; `forget` → `revoked forgotten`, старая страница 410, отозванный сокет
  не может доставить команду.
- `quick-cloud-e2e` (два реальных headless Chrome: ТВ на `https://koro4e.eu.cc/tv/` и чистый
  «телефон» 390×844, без Playwright): **37/37** — экран ожидания ТВ, QR-SVG из вшитого
  генератора, `#tvQuickUrl` = `https://koro4e.eu.cc/r/<32hex>`, 6-значный код на месте; пульт
  открывается в чистом контексте по URL из QR, WS «на связи», без внешних запросов и без
  горизонтального скролла; `claim` + `load` тестового HTTPS H.264 MP4 (`sintel/trailer.mp4`),
  реальное воспроизведение; пульт показывает «Сейчас на ТВ», серию, «Играет», время, иконку
  паузы, дорожки озвучки; toggle (пауза/возобновление), ±10 с, громкость −, mute/unmute,
  переключение озвучки (индекс 1), next → S01E02 (видео играет заново), prev → S01E01,
  стоп → экран ожидания ТВ и `idle`/`now: null` в хабе; перезагрузка пульта переподключается;
  перезагрузка ТВ ротирует ключ (старая страница 410, новая 200), новый QR открывает рабочий
  пульт; `forget` → плашка «Пульт отключён», URL → 410.
- `quick-lan-e2e` (LAN-инстанс `sc.exe serve` на отдельных портах 8789/8795 со свежей БД,
  реальные headless Chrome ТВ и телефон): **30/30** — `/tv` на LAN показывает QR без внешних
  ресурсов, URL `http://127.0.0.1:8795/r/<32hex>`; пульт подключается по `ws://`; загрузка
  тестового HTTPS MP4 через loopback `host` `/api/cast/receivers/:id/load` и воспроизведение;
  «Сейчас на ТВ», статус, время, озвучка; все кнопки (toggle/±10 с/громкость/mute/озвучка/
  next/prev/stop) применены на ТВ и в `CastHub`; перезагрузка пульта; перезагрузка ТВ ротирует
  ключ, старый пульт получает `revoked` и плашку, старый URL 410, новый работает; старый ключ
  WS → 401 (raw HTTP); `forget` → `revoked`, URL 410.
- Rust: `cargo test -p sc-cli -- cast remote` — **33 passed, 0 failed**; `cargo build -p sc-cli` —
  успешно (пересобран `target\debug\sc.exe`, на нём гонялся LAN-инстанс).
- Не проверено вживую: реальный Chromium 47 на ТВ (TLS к Cloudflare, `wss://`, hls.js, HTTPS-видео
  и SVG-QR на нём); сканирование QR камерой реального телефона (URL брался из QR-карточки
  `#tvQuickUrl`, сформированной из того же `quickUrl`, что кодируется в QR) и LAN с другого
  устройства по Wi-Fi (тест на `127.0.0.1:8795`; в LAN адрес QR строится из `location.origin`);
  наблюдение серверного `close 4001` после `revoked` в облачном DO со стороны Node-клиента
  (кадр `revoked` доставляется, пульт закрывает WS сам, команды отозванного сокета отклоняются);
  отправка онлайн-потока из телефонного UI в облако на реальном плагине (разворачивание
  `/api/proxy?u=…` и CORS у CDN); игнорирование `PUBLIC_ORIGIN` в `wrangler.toml` (переменная
  справочная); счётчики rate limit в памяти экземпляра DO (не распределённые).
