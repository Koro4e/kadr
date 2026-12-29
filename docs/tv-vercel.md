# KADR ТВ на Vercel: постоянная страница и путь к облачному control-plane

> **Устарело (26.12.2026).** Актуальное облачное направление — Cloudflare Pages: постоянная
> страница `https://koro4e.eu.cc/tv/` теперь сама является KADR ТВ (не лаунчер) и работает через
> облачный relay Worker + Durable Object `/api/cloud/*` и `/ws/cloud`; см. `docs/tv-cloud.md`.
> Артефакты `vercel/` и этот документ оставлены как история/альтернатива и в работе не используются.

Статус: **LAN-режим работает** (локальный сервер KADR раздаёт `/tv` и `/api/proxy`), **статическая
страница для Vercel готова** (`vercel/`), **облачный control-plane на Vercel и сервер на телефоне
пока не сделаны**. Этот документ фиксирует, что уже готово, что нужно изменить в `/tv` и протоколе
для работы с HTTPS-страницы Vercel и что осталось.

## 1. Что готово сейчас

### LAN-режим (не меняется)
- `sc.exe serve` (ПК) отдаёт `/tv` (`crates/sc-cli/assets/tv_page.html`), `/tv/api/register`, `/tv/ws`,
  шлюз 8791 с same-origin `/api/proxy` и `/api/play/...`; телефон открывает UI с того же шлюза и
  управляет ТВ по WebSocket. Всё по HTTP в локальной сети, видео через `/api/proxy` или напрямую.
- Страница `/tv` — ES5 + plain CSS, без React, с полифиллами Chrome 47 (включая `URL.searchParams`),
  hls.js ES5, статическими woff2.

### Страница для Vercel (`vercel/`)
- `vercel/index.html` — постоянная домашняя страница «KADR · ТВ»: ES5, инлайн-CSS (без `var()`,
  Grid, flex-gap, `clamp()`), без внешних запросов и секретов. Запоминает LAN-адрес KADR
  (`localStorage`, `?server=`/`#server=`), показывает кнопку «Открыть KADR»; блок «Облачный режим»
  честно помечен «скоро».
- `vercel/vercel.json` — заголовки безопасности (CSP с `connect-src 'self' https: wss:`,
  `nosniff`, `no-referrer`, `X-Frame-Options: DENY`), cleanUrls.
- `vercel/README.md` — деплой (`npx vercel deploy --prod` из `vercel/`, токен из KeePass /
  `VERCEL_TOKEN`), подключение домена, настройка домашней страницы ТВ.
- Проверено: файл открывается как статика; совместимость с живым Chromium 47 и TLS Vercel —
  **не проверялась** (см. раздел 5).

## 2. Почему нельзя просто положить текущий `/tv` на Vercel

Текущая страница `/tv` жёстко завязана на same-origin HTTP-хост KADR:

| Что делает `/tv` | Где | Почему не работает с HTTPS-Vercel |
| --- | --- | --- |
| `POST /tv/api/register`, `GET /tv/health` | `ui/tv/tv.js` `httpJson` → относительные URL | На Vercel этих функций нет; относительный путь уйдёт в Vercel |
| `new WebSocket('ws(s)://' + location.host + '/tv/ws?token=…')` | `connectWS` | Нужен `wss://` control-plane; к `http://192.168.x.x` с HTTPS-страницы браузер не подключится (mixed content) |
| `GET /api/proxy?...`, `/api/play/...` | `playSource`, `/api/cast*` payload | Медиа и прокси должны быть HTTPS и на том же origin или с CORS; mixed content блокирует `http`-медиа |
| `kadr_tv` cookie, `/tv/ws?token=` | регистрация/WS | Cookie стороннего домена (Vercel ↔ LAN) не уйдёт; нужен токен в заголовке/сообщении |
| `localStorage` | `kadr.tv.token`, `kadr.tv.id` | На Vercel своё хранилище — привязка к Vercel-домену, а не к LAN |

Вывод: **страница на Vercel может быть только статикой/точкой входа**, а весь рантайм (регистрация,
привязка, команды, прокси медиа) должен быть доступен по HTTPS с того адреса, который указан в
настройках страницы.

## 3. Варианты архитектуры (без ПК, сервер на телефоне)

### A. Vercel-страница + HTTPS-туннель к телефону (минимальные изменения)
- На телефоне работает тот же сервер KADR (`/tv`, `/tv/api/register`, `/tv/ws`, `/api/proxy`,
  `/api/play`), наружу публикуется через HTTPS-туннель: Cloudflare Tunnel (`cloudflared`),
  Tailscale Funnel или аналог с собственным сертификатом.
- Страница Vercel хранит в `localStorage` базовый URL туннеля (`https://xxxx.trycloudflare.com`
  или свой поддомен) и либо открывает `<tunnel>/tv` (переход, не mixed content), либо внедряет
  ES5-рантайм `/tv` с `controlBase = <tunnel>`.
- Что меняется в `/tv` и протоколе:
  1. `var CFG = window.KADR_TV_CONFIG || {}` → `apiBase`, `wsBase`, `mediaBase` (по умолчанию
     `''` = same-origin: LAN-режим не ломается).
  2. `httpJson` ходит на `apiBase + path`; `WebSocket` — на `wsBase` (для HTTPS-страницы —
     `wss://<tunnel>`); медиа `/api/proxy` — на `mediaBase` (только `https://`).
  3. Токен ТВ передаётся не cookie, а в заголовке `Authorization: Bearer` / `Sec-WebSocket-Protocol`
     (Chrome 47 не умеет `Sec-WebSocket-Protocol` в конструкторе WebSocket — остаётся `?token=` по
     `wss://` или короткоживущий одноразовый тикет).
  4. CORS на сервере телефона: `Access-Control-Allow-Origin: https://<домен Vercel>`,
     `Access-Control-Allow-Headers: Authorization, Content-Type, Range`, preflight для `OPTIONS`;
     для `/api/proxy` — те же заголовки и `Range`.
  5. CSP Vercel: `connect-src 'self' https://<tunnel> wss://<tunnel>`; `media-src https:` (для HLS
     через прокси-`fetch` hls.js нужен `connect-src`, а не `media-src`).
- Плюсы: один сервер, LAN-режим и облачный — один код; медиа не идёт через Vercel.
- Минусы: телефон должен держать сервер и туннель запущенными; бесплатные туннели меняют домен;
  видео идёт через туннель (трафик/скорость); TLS-сертификат туннеля должен приниматься Chromium 47.

### B. Облачный control-plane на Vercel (serverless + внешний KV)
- Vercel Functions + KV (Upstash Redis / Vercel KV) хранят: ресиверы (id, хэш токена, код, владелец,
  online, `state`, `load`, `now`, `pending`), команды, пары.
- WebSocket-хаба на Vercel нет → на странице ТВ и в UI телефона транспорт меняется на:
  - **long-polling** (`GET /api/cp/poll?since=<seq>&wait=25`) — надёжнее для Chrome 47 и лимитов
    Vercel Functions; или короткий polling `1–2 с` в фоне; SSE (`EventSource`) в Chrome 47 есть, но
    функции Vercel ограничены по времени, поэтому не основной вариант;
  - команды/состояния — обычные `POST /api/cp/...` с `Authorization: Bearer <token>`.
- Протокол `cast.rs` (типы кадров `hello`/`load`/`command`/`state`/`release`/`forget`/`claim`) остаётся
  тем же — меняется только транспорт (WS → очередь событий с `seq` и long-poll). Логику `CastHub`
  можно переиспользовать как библиотеку/порт на TypeScript для Vercel Functions.
- Медиа через Vercel не идёт: HLS/MP4 отдаёт либо CDN напрямую (CORS + HTTPS), либо прокси на
  телефоне/домашнем сервере (тогда телефон должен быть доступен по HTTPS — тот же туннель, что в A).
  Для источников без CORS/HTTPS на телефоне остаётся `/api/proxy`; при постоянно выключенном
  телефоне облачный CP без прокси-сервера не сможет отдавать HLS-потоки, которые требуют CORS.
- Что нужно для B: Vercel-функции (register/poll/command/claim/release/load/state), KV-схема с
  TTL и хэшами токенов, rate limit, UI телефона с настраиваемым API-базисом (сейчас относительные
  `/api/cast/*`), страница ТВ на Vercel с транспортом long-poll, при необходимости — прокси-медиа
  на HTTPS-хосте.

### Рекомендация
- Сейчас и до появления облачного CP: **A + `vercel/index.html`** (домашняя страница ведёт на LAN-адрес
  KADR; после туннеля — на HTTPS-адрес туннеля).
- Для цели «без ПК, телефон как сервер»: **A** (сервер KADR внутри Android-приложения + туннель),
  **B** — если нужна работа ТВ без включённого телефона (тогда медиа-прокси придётся вынести на
  внешний хост).

## 4. Что нужно изменить в текущем `/tv` и протоколе (сводно)

1. **Конфиг базовых URL** в `tv.js`: `window.KADR_TV_CONFIG = { apiBase, wsBase, mediaBase, controlMode }`;
   по умолчанию пусто — LAN-режим без изменений.
2. **Транспорт**: `wsBase` для `connectWS`; для облачного CP — `poll`-транспорт с `seq`/`since` рядом
   с WS (выбор по `controlMode`).
3. **Авторизация без cookie**: токен в `Authorization: Bearer` для `/api/*` и в `?token=` для `wss://`
   (Chromium 47 не поддерживает subprotocol-токен); `CORS` + `OPTIONS` на сервере/функциях.
4. **Медиа только HTTPS**: `mediaBase` обязателен при `https:`-странице; прямые `http://` источники
   отклонять с понятным сообщением; HLS — через same-origin/CORS-прокси.
5. **Vercel**: `vercel.json` + статика (готово); `CSP connect-src` под конкретный туннель/CP.
6. **Проверка Chromium 47**: TLS-стек Vercel (современные шифры/сертификат), `fetch` к HTTPS с
   `Access-Control-Allow-Origin`, `EventSource`/long-poll, воспроизведение HLS через HTTPS-прокси.

## 5. Что осталось (не сделано)

- Облачный control-plane на Vercel (функции + KV, long-poll, токены) — **не реализован**.
- Сервер KADR на телефоне (Android-приложение как хост) и встроенный HTTPS-туннель — **не реализованы**
  (см. `docs/android-tv.md`; сборка APK пока требует Android SDK/Gradle).
- `KADR_TV_CONFIG` и CORS/poll-транспорт в `/tv` — **не добавлены** (LAN-режим работает как раньше).
- Проверка на живом Chromium 47: TLS Vercel и `https://`-медиа — **не проверялась** (нет реального ТВ).
- Деплой на Vercel и подключение домена — за пользователем (токен из KeePass / `VERCEL_TOKEN`).
