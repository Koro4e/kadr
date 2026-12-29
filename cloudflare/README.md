# Cloudflare Pages: постоянная страница KADR ТВ

`https://koro4e.eu.cc/tv/` (и `/`) — настоящая страница KADR ТВ в облачном режиме: показывает
«Ожидание подключения телефона», 6-значный код и QR быстрого пульта, принимает подключение
телефона по этому коду через облачный relay (`/api/cloud/*`, `/ws/cloud`) и проигрывает видео
напрямую с HTTPS-источника. Видео через Cloudflare не идёт: Worker/Durable Object передают только
регистрацию, команды и состояние.

**Быстрый пульт по QR:** телефон сканирует QR с экрана ожидания → открывает
`https://koro4e.eu.cc/r/<key>` (лёгкая ES5-страница из Worker-а, без установки и кода) и сразу
управляет этим ТВ: play/pause, ±10 с, серия/озвучка, громкость, стоп, статус «Сейчас на ТВ».
Ключ 32 hex, TTL 12 ч, хранится только SHA-256, ротируется при каждой регистрации ТВ/перезагрузке
страницы, отзывается при `forget`; пульт не видит 6-значный код и не умеет `load`. Протокол,
безопасность и проверка — в `docs/tv-cloud.md` (раздел «Быстрый пульт по QR»).

Этот каталог — **артефакт сборки**, а не исходники. `index.html` и `tv/index.html` генерирует
`tools/build-tv-page.mjs` из `ui/tv/tv.html`, `ui/tv/tv.css`, `ui/tv/tv.js`, `ui/tv/polyfills.js`
и ES5-сборки hls.js (конфиг облачного режима — `window.KADR_TV_CONFIG = { cloud: true }`).
Руками `index.html` не править: после изменений в `ui/tv/*` пересобрать и задеплоить.

## Деплой

```powershell
# если менялся пульт по QR (ui/quick/remote.html):
cd D:\superpupercinema
node tools\build-quick-remote.mjs
cd cloudflare-worker
npx -y wrangler@latest deploy

# страница ТВ и Pages:
cd D:\superpupercinema
node tools\build-tv-page.mjs
npx -y wrangler@latest pages deploy cloudflare --project-name kadr-tv --branch main
```

- Проект Pages: `kadr-tv` (аккаунт Cloudflare `4407b7e11de5dfe74ba7f33bac3e27e6`).
- Адреса: `https://koro4e.eu.cc/tv/` (кастомный домен), `https://kadr-tv.pages.dev/tv/`.
- API и WebSocket relay живут на том же домене: `https://koro4e.eu.cc/api/cloud/*`,
  `wss://koro4e.eu.cc/ws/cloud` и быстрый пульт `https://koro4e.eu.cc/r/<key>` (исходники Worker-а
  в `cloudflare-worker/`, zone routes `api/cloud/*`, `ws/cloud*`, `r/*`). Страница ходит на них
  same-origin, `KADR_TV_CONFIG.apiBase/wsBase` пустые. Запасные адреса Worker-а:
  `https://kadr-cloud.koro4e.workers.dev` (CORS `*`).

## Файлы

- `index.html`, `tv/index.html` — собранная ES5-страница KADR ТВ (облачный режим); `/tv` отдаёт
  редирект на `/tv/`. Один и тот же файл для `/` и `/tv/`; QR рисует встроенный `ui/tv/qr.js`
  (`qrcode-generator@1.4.4`, SVG, без сети) по `quick_path` из регистрации.
- `../cloudflare-worker/src/quick-page.js` — сгенерированная страница пульта по QR
  (`export const QUICK_PAGE_HTML` из `ui/quick/remote.html` через `tools/build-quick-remote.mjs`);
  её отдаёт Worker по `GET /r/<key>` (тот же исходник вшит в `sc.exe` для LAN).
- `_headers` — CSP: скрипты/стили инлайн (страница самодостаточна), `img-src`/`media-src` разрешают
  `https:`, `connect-src` — `https://koro4e.eu.cc`, `wss://koro4e.eu.cc` и
  `kadr-cloud.koro4e.workers.dev`; `worker-src 'self' blob:` (hls.js worker), `nosniff`,
  `no-referrer`, запрет фреймов, `Cache-Control: no-cache` для HTML.
- `favicon.svg` — иконка.

## Что нужно знать

- Страница открывается по HTTPS: `http://`-потоки и относительные `/api/play/...`/`/api/proxy`
  заблокированы браузером (mixed content) и отклоняются relay с ошибкой `cloud_https_only`.
  В облачном режиме работают только абсолютные `https://` MP4 (H.264/AAC) и HLS (для hls.js нужен
  CORS на источнике). Локальная библиотека и LAN-потоки — только в LAN-режиме `http://<ПК>:8791/tv`.
- Chromium 47 на реальном ТВ: TLS к Cloudflare, hls.js и HTTPS-видео нужно проверить вживую.
- Подробности архитектуры, протокола, лимитов и деплоя Worker-а — `docs/tv-cloud.md`.
