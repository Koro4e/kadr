# KADR — движок онлайн-источников: качество и скорость без лагов

> Дизайн v0.1 (2026-12-22), architect-plugins. Код не изменён. Связан с task-47 и
> `docs/plugins-architecture.md`. **Только легальные потоки:** открытые HLS/DASH/MP4 от
> правообладателя, публичных каталогов (общественное достояние, FA(S)TV/гос. архивы,
> свой Jellyfin/Plex без DRM). **Запрещено:** пиратские источники, торренты/P2P, обход
> DRM (Widevine/PlayReady/FairPlay, `licenseUrl`, ключи), подмена клиента и гео-обход.
> Кандидат с DRM-признаками или `magnet:`/`.torrent` отвергается (`policy_violation`).

## 1. Цели и метрики

«Смотреть» → минимальное время до кадра, лучшее доступное качество, без буферизации.
Это не «один самый быстрый сервер», а конвейер: параллельный опрос провайдеров →
кандидаты → стартовый уровень → адаптивный подъём качества → быстрое переключение.

| Метрика | Определение | Цель (норма) |
|---|---|---|
| Startup time (TTFF) | от «Смотреть» до первого кадра (`video.currentTime > 0` + `playing`) | p50 ≤ 1.5 с, p95 ≤ 3 с (проводной интернет, VOD) |
| Rebuffer ratio | суммарное время stall / суммарное время просмотра | < 1% (p95) |
| Average bitrate | средний битрейт показанных сегментов | ≥ 80% от битрейта лучшего доступного уровня при отсутствии столов |
| Switch count | число смен уровня за 10 минут | 1–4 (плавные повышения), без «пинг-понга» |
| Failed candidate ratio | доля кандидатов, умерших при probe/resolve | < 10% |
| Proxy overhead | добавленная задержка локального прокси | < 25 мс на сегмент (keep-alive) |

Считаются на клиенте (hls.js/dash.js события) + на прокси, пишутся локально в
`data/playback-metrics.json` без URL/токенов (решение лида, §12); в UI — опция «Диагностика».

## 2. Архитектура

```text
 UI «Смотреть» ─▶ POST /api/sources/search {tmdbId, title, year, kind, season?, episode?}
                      ┌───────▼───────────── sc-source-engine ─────────────────────────────┐
                      │ Source Hub: tokio::select! по провайдерам (declarative/wasm/sidecar)│
                      │  ранний ответ: ≥1 валидный кандидат → отдаём, остальное фоном ≤6 с │
                      │ Normalize: провайдер-специфичное → StreamCandidate (+политика)     │
                      │ Resolver: resolve(item) → прямые URL (только по действию)          │
                      │ Prober: GET/range, TTFB, throughput, разбор манифеста (паралл.)    │
                      │ Scorer: скорость×качество×свежесть×здоровье×предпочтения           │
                      │ PlaybackDecision: startLevel, hls.js/dash.js config, proxy/headers │
                      └───────┬─────────────────────┬───────────────────────┬──────────────┘
                              │ resolve             │ /api/proxy?u=…        │ events/metrics
                      ┌───────▼──────┐     ┌────────▼────────┐      ┌───────▼────────┐
                      │ UI:<video> + │◀───▶│ Local Proxy     │◀────▶│ Cache/Prefetch │
                      │ hls.js/dash  │     │ rewrite, Range, │      │ manifest, VTT, │
                      └──────────────┘     │ whitelist, CORS │      │ keyframes      │
                                           └────────┬────────┘      └────────────────┘
                                                    │ HTTPS (allowlist hosts)
                                            Легальные CDN/API (HLS/DASH/MP4)
```

Принципы: параллельный опрос с общим дедлайном (первый кандидат ≤ 2.5–3 с, total 6 с,
остальные — фоном); `search` ничего не резолвит и не качает; `resolve` — только по кнопке;
каждый шаг имеет таймаут и `CancellationToken` (смена тайтла/закрытие плеера отменяют работы).

## 3. Candidate model

```rust
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StreamCandidate {
    pub id: String,            // uuid v7 / хэш provider+item+url
    pub provider: String,      // id плагина: "org.example.archive"
    pub item_id: String,       // id материала у провайдера
    pub url: String,           // прямой URL манифеста/файла (в UI целиком не отдаётся)
    pub protocol: Protocol,    // Hls | Dash | Mp4 | Webm
    pub quality: Quality,      // resolution, bitrate, codecs, hdr, audio_langs
    pub headers: HeaderSet,    // свои/публичные Referer/UA/Origin из манифеста плагина
    pub subtitles: Vec<SubtitleTrack>, // url, lang, label, kind, format vtt|srt
    pub expires_at: Option<u64>,       // unix ms; после — re-resolve
    pub drm: DrmKind,          // None | Detect(...) — Detect ⇒ движок отвергает
    pub attestation: SourceAttestation, // legal=true + provider id/version
    pub score: f32,            // заполняет Scorer (не провайдер)
    pub probe: Option<ProbeResult>,    // TTFB, throughput, variants
}
// Quality { height: u16, width: Option<u16>, bitrate_kbps: u32,
//           video_codec: Option<String> /* avc1.640028 | hvc1… | av01… */,
//           hdr: HdrKind /* Sdr | Hdr10 | Hlg | DolbyVision */,
//           audio_langs: Vec<String> /* ru, en */, audio_codecs: Vec<String>, segments: Option<u32> }
```

Правила: провайдер обязан заполнить `provider`, `url`, `protocol`, `quality` (или
`quality=unknown`, тогда качество определит Prober по манифесту); `score` и `probe`
выставляются движком; `expires_at` — из ответа API, если есть; URL с `#fragment`/
учётными данными нормализуются. Дубликаты (один `url` от двух провайдеров) схлопываются,
объединяя `provider`s.

## 4. Source Hub: параллельный опрос, таймауты, отмена

```rust
pub struct Hub { providers: Vec<Arc<dyn SourceProvider>>, budget: Budget }
pub struct Budget { pub first_candidate_ms: u64 /*2500*/, pub search_total_ms: u64 /*6000*/,
                    pub per_provider_ms: u64 /*4000*/, pub resolve_ms: u64 /*5000*/, pub probe_cap_ms: u64 /*1500*/ }
// псевдо-код: JoinSet + tokio::select! с cancel.cancelled(), join_next(), дедлайнами
let mut set = JoinSet::new();
for p in eligible(&providers, &query) {     // фильтр по kinds/capabilities/idPrefixes
    let cx = CallCtx::with_timeout(per_provider_ms, cancel.clone());
    set.spawn(async move { (p.id(), timeout(cx.deadline, p.search(&q, &cx)).await) });
}
loop { tokio::select! { biased;
    _ = cancel.cancelled() => break,        // пользователь ушёл — всё отменяется
    r = set.join_next() => if let Some(Ok((id, Ok(items)))) = r {
        out.extend_normalize(id, items);    // → StreamCandidate + политика
        if out.has_candidate() && !early_sent { emit(out.clone()); early_sent = true; } },
    _ = sleep_until(deadline(first_candidate_ms)) => if out.has_candidate() { break; },
    _ = sleep_until(deadline(search_total_ms)) => break,
}}
```

- **Нормализация**: поля провайдера → `StreamCandidate`; `validate_url` + allowlist хостов
  (включая CDN-хосты из манифеста), отсев DRM/P2P.
- **Отмена** — в WASM (epoch interruption / deadline) и HTTP (`RequestBuilder::timeout` + abort).
- **Rate limit/кэш**: `search` — 15–60 с по ключу; `resolve` — TTL до `min(expires_at, now+10 мин)`,
  повтор при игре/истечении; stale-while-revalidate для каталога. Провайдеры `down`
  исключаются, `degraded` — множитель к кандидатам.

## 5. Resolver, Prober, Scorer, Playback decision

### 5.1 Resolver
Провайдер (декларативный `actions[url_pointer]` или `resolve()`) превращает `CatalogItem`
в прямые URL; движок валидирует: HTTPS (HTTP — только `local_network`), нет учётных данных
в URL, нет DRM-маркеров (`licenseUrl`, `widevine`, `playready`, `fairplay`, `<ContentProtection>`).
Истёкший `expires_at` не играем — повторный resolve.

### 5.2 Prober
Цель — узнать скорость и валидность до старта, не тратя секунды.
- **Манифест**: GET (ETag/Last-Modified, TTL 30–120 с), парсинг HLS `#EXT-X-STREAM-INF`
  (BANDWIDTH, RESOLUTION, CODECS) / DASH `Representation` (bandwidth, height, codecs, mimeType).
  Не уложился в `probe_cap_ms` (1.5 с) → `probe=unknown`, score по метаданным.
- **TTFB**: до первого байта манифеста/сегмента (`connect + tls + 1 RTT`).
- **Throughput**: по первому сегменту или range-запросу 256 КБ–1 МБ: `bytes*8/elapsed` с
  поправкой на padding; `BANDWIDTH` манифеста — лишь верхняя оценка. 1–2 range-запроса на
  кандидата, уважать `Accept-Ranges`.
- **Пинг/стабильность**: `range bytes=0-0` ×2 (min); CDN-хост и история успешности
  `(provider, host)` как EWMA для повторных сессий.
- **Кэш probe**: ключ `url` без query-токенов + provider; TTL 5–10 мин, отрицательный 30–60 с;
  параллельно не более 3–4 проб (топ по манифест-качеству).

### 5.3 Scorer
Детерминированная формула, настраиваемая профилем пользователя:

```text
speed      = clamp(throughput_mbps / (bitrate_mbps * SAFETY 1.3), 0, 1.5)   // запас на ABR
quality    = height_norm(2160→1.0, 1080→0.8, 720→0.55, 480→0.3, 360→0.15)
freshness  = 1.0 if expires_at в будущем (≥10 мин), 0.5 при <10 мин, 0.2 при истёкшем
health     = EWMA успешных сессий провайдера/хоста (0.3..1.0)
pref       = фильтры пользователя: audio_lang? codec? hdr? max_bitrate? (множитель 0.6–1.2)
ttfb_pen   = 1 / (1 + max(0, ttfb_ms - 300) / 1500)
score      = (0.40*speed + 0.35*quality + 0.10*health + 0.10*pref + 0.05*ttfb_pen) * freshness
```

- Старт — максимум `score`; при равенстве — меньше TTFB, затем рейтинг провайдера. Смена:
  `score > текущий*1.15`. Профили: «Баланс» (выше), «Качество» (quality 0.5, speed 0.3),
  «Скорость» (speed 0.6, quality 0.15). Ручной выбор в UI закреплён до конца сессии;
  авто-переключение — только при ошибке/сталле или по кнопке «Переключить».

### 5.4 Playback decision
1. Мультивариантный `hls`/`dash` — **один** кандидат + подсказка `startLevel` (ABR внутри).
   Дубли и оригинал — отдельные `audio`-дорожки того же кандидата, не разные источники.
2. Стартовый уровень: уровни по height↑; если `probe.throughput` известен — максимальный с
   `bitrate ≤ throughput*0.8` и `height ≤ min(selected, display_height*dpr)`, но **не выше
   1080p на старте** при TTFB > 800 мс; на медленном канале — 480p/720p с быстрым подъёмом.
   Без замера — с 720p-эквивалента (или самого низкого при очень медленном TTFB) и подъём
   ABR за 2–4 сегмента.
3. MP4 без ABR: лучший по score; смена уровня возможна только сменой кандидата.
4. Клиенту: `{ playUrl: /api/proxy?u=…&sid=…, protocol, startLevel, hlsConfig, dashConfig, subtitles[] }`.

## 6. Плеер и ABR

### 6.1 hls.js (Chromium/Firefox/desktop; MSE) — конкретные поля

```ts
new Hls({
  enableWorker: true,
  lowLatencyMode: false,                 // VOD; для live — true (см. §6.4)
  startLevel: -1,                        // сначала авто, затем по MANIFEST_PARSED выставить наш уровень
  autoStartLoad: true,
  startFragPrefetch: true,               // prefetch первого фрагмента параллельно с манифестом
  abrEwmaDefaultEstimate: probedBitrateBps, // из probe (мс→бит/с), не оставлять 500k по умолчанию
  abrEwmaDefaultEstimateMax: 10_000_000,
  abrEwmaFastVoD: 3.0, abrEwmaSlowVoD: 9.0,
  abrBandWidthFactor: 0.9,               // консервативнее дефолтных 0.95 → меньше ребуферов
  abrBandWidthUpFactor: 0.7,             // не прыгать вверх при пограничной оценке
  maxBufferLength: 30,                   // целевой буфер в секундах (быстрый старт)
  maxMaxBufferLength: 120,               // верхний предел при длинных сегментах/быстрой сети
  maxBufferSize: 60 * 1000 * 1000,       // 60 МБ — потолок для слабых устройств
  backBufferLength: 30,                  // освобождать память позади (30–60)
  maxBufferHole: 0.5,                    // допускать дырки <0.5 с вместо ожидания
  maxStarvationDelay: 4, maxLoadingDelay: 4, // watchdog загрузки
  fragLoadPolicy: { default: { maxTimeToFirstByteMs: 8000, maxLoadTimeMs: 20000,
      timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 } } },
  manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 8000, maxLoadTimeMs: 15000,
      timeoutRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
      errorRetry: { maxNumRetry: 2, retryDelayMs: 1000, maxRetryDelayMs: 4000 } } },
  // если CDN не даёт CORS/нужен Referer — грузим через локальный прокси; иначе напрямую:
  xhrSetup: (xhr, url) => { /* при direct: xhr.withCredentials = false; кастомные заголовки не выставлять */ },
  // loader: кастомный класс для retry/редиректа через прокси (только при необходимости)
})
```

- После `MANIFEST_PARSED`: `hls.startLevel = chooseStartLevel(hls.levels, probe, prefs)`; уровни
  `hls.levels` отсортированы по bitrate, startLevel — индекс. `hls.currentLevel = -1` — ABR
  включён; `hls.nextLevel` — ручной выбор в UI; `hls.autoLevelCapping = maxIdx` — потолок
  (1080p на слабом ПК, проверка `FRAME-RATE` и разрешения экрана).
- Почему так: дефолты hls.js осторожны для «среднего» интернета. `abrBandWidthFactor/UpFactor`
  снижают пинг-понг; `maxBufferLength 30` — быстрый старт, `maxMaxBufferLength 120` — запас,
  `backBuffer 30` — память. `abrEwmaDefaultEstimate` из probe сразу выбирает верный стартовый
  уровень — главный рычаг TTFF.
- Аудио/субтитры: hls.js рендерит дорожки `EXT-X-MEDIA` сам; VTT — через субтитры hls.js,
  SRT конвертировать на прокси в WebVTT; дубль предпочитать по `audio_langs`.
- Ошибки: `Hls.Events.ERROR`; `fatal NETWORK_ERROR` → `hls.startLoad()` с backoff, при 2
  фейлах подряд — failover; `MEDIA_ERROR` → `hls.recoverMediaError()`, `swapAudioCodec()`,
  затем failover.

### 6.2 dash.js
```js
player.updateSettings({ streaming: {
  abr: { ABRStrategy: 'abrDynamic', // throughputRule + BOLA (дефолт dash.js)
         bandwidthSafetyFactor: 0.9, bufferTimeAtTopQuality: 30,
         bufferTimeAtTopQualityLongForm: 60, initialBitrate: { video: probedKbps } },
  buffer: { fastSwitchEnabled: true, stableBufferTime: 30, bufferToKeep: 30,
            bufferPruningInterval: 10, longFormContentDurationThreshold: 600 },
  delay: { liveDelay: 3, liveCatchup: { maxDrift: 0.2, playbackRate: 0.1 } },
  retryAttempts: { MPD: 2, MediaSegment: 3, InitializationSegment: 3 }
}});
```
- `abrDynamic`: при малом буфере решает throughput-правило, при росте — BOLA (учитывает и
  скорость, и уровень буфера → меньше осцилляций). `fastSwitchEnabled` ускоряет переключение
  качества на DRM-free потоках. Ручной выбор: `setAutoSwitchQualityFor('video', false)` +
  `setQualityFor`; имена настроек сверять с `Settings.js` при обновлении версии.

### 6.3 Нативный HLS (Safari/iOS) и low latency (live)
- Safari: `<video src=…>` + AirPlay; ручного ABR нет → прокси отдаёт мастер-плейлист с
  отфильтрованными 2–3 вариантами под устройство. Проверять
  `video.canPlayType('application/vnd.apple.mpegurl')`; на Safari — `hvc1`, на Chrome/Windows —
  `avc1`, `av01`/`hvc1` при поддержке MSE; `VideoDecoder.isConfigSupported()` для проб.
- Live: `lowLatencyMode: true`, `liveSyncDurationCount: 2–3`, `liveMaxLatencyDurationCount: 5–7`,
  `maxLiveSyncPlaybackRate: 1.5`, `maxBufferLength: 10`, `backBufferLength: 10`,
  `abrEwmaFastLive: 3.0`, `abrEwmaSlowLive: 9.0`. Для легальных эфиров важнее стабильность
  задержки, чем пиковый битрейт: отдельный профиль скоринга, без prefetch серий.

## 7. Локальный прокси (`/api/proxy`)

Нужен, чтобы легальный CDN с Referer/UA-проверкой или без CORS работал в браузере;
переписывает HLS, считает метрики, отдаёт SRT→VTT. **Не** обходит DRM/лицензии/гео.

- `GET /api/proxy?u=<base64url>&sid=<session>&p=<plugin-id>`; сырые URL не логировать.
- **Whitelist**: только хосты `permissions.network.hosts` **активного** плагина `p` или
  глобальный allowlist; проверка каждого запроса и редиректа (`validate_url` + DNS без
  private/loopback, кроме `local_network`); 403 `host_not_allowed`. Запрещены `magnet:`,
  `*.torrent`, DRM license-URL. `sid`→`candidate`→hosts, loopback-биндинг :8788.
- **Заголовки**: `Referer`/`Origin`/`User-Agent`/`Authorization` из `candidate.headers`
  (собственные/публичные); `Set-Cookie`/hop-by-hop не пробрасываются. **Range**: прозрачно
  `206`/`Content-Range`/`Accept-Ranges`/`HEAD`, один upstream на запрос, потоковая отдача.
- **HLS rewrite**: URI сегментов, `EXT-X-MEDIA`, `EXT-X-MAP` → прокси той же сессии с
  сохранением относительной базы; `EXT-X-KEY` — только `NONE`/`AES-128` (открытое
  шифрование; иначе `policy_violation`). `.mpd` — как есть; для Safari — фильтр уровней.
- **CORS**: `Access-Control-Allow-Origin` = origin UI, `Vary: Origin`, `OPTIONS`. CDN с `*` —
  играем напрямую. Лимит 16 соединений, лимит заголовков, connect/read-таймауты.

## 8. Кэш и prefetch

- **Манифесты**: ETag + TTL 30–120 с (live 1–2 с, без stale). **VTT/SRT** — 10–30 мин по
  `(candidate, track)`, SRT→VTT один раз, включая субтитры плагинов.
- **Init-сегменты/keyframes**: fMP4 `map` и первый сегмент текущего уровня в памяти 1–2 МБ;
  на диск не пишем. LRU 32 МБ, чистится при выходе из плеера.
- **Prefetch**: (1) фрагменты качают сами hls.js/dash.js — не дублировать, лишь тёплое
  HTTP/2-соединение к CDN и `preconnect` субтитров; (2) *next source* — Prober фоново
  проверяет второго по score кандидата (1 раз, rate-limited) → мгновенный failover;
  (3) *next episode* — после 60% просмотра `search` + `resolve` следующей серии (opt-in,
  только легальные провайдеры; видео не качаем); (4) ru-субтитры — параллельно манифесту.

## 9. Аппаратное декодирование и кодеки

- Браузерный MSE: hw-декод зависит от ОС/браузера. `avc1` (H.264 High) — максимально
  совместим; `hvc1` (HEVC) — аппаратно в Safari/части Edge/Windows; `hev1` часто не
  декодируется hw в MSE → прокси-фильтр мастера предпочитает `hvc1`; `av01` (AV1) — по
  `MediaSource.isTypeSupported`.
- Перед стартом: `MediaSource.isTypeSupported('video/mp4; codecs="…"')`, отсев неподдержанных
  уровней (`autoLevelCapping`/фильтр уровней/прокси-фильтр мастера). HDR10/HLG/Dolby Vision:
  SDR-вариант, если `matchMedia('(dynamic-range: high)')` ложно, иначе HDR выше по score;
  Dolby Vision профилей 5/8 в браузере часто нет → H.264 SDR/HDR10.
- Аудио: `ec-3`/AC-3 — Safari; без поддержки в Chrome → AAC `mp4a.40.2`; дубли через
  `EXT-X-MEDIA`, при смене дорожки сохранять `currentTime`. 4K/60fps — только при достаточном
  throughput и дисплее. Нативные плееры (mpv `hwdec=auto-safe`, VLC, ExoPlayer MediaCodec) —
  будущий fallback; сейчас приоритет — MSE-совместимость HTML5 `<video>`.

## 10. Минимизация TTFB (задержка до первого кадра)

1. Никаких лишних RTT: `search` кэшируется, `resolve` один раз, probe и сегменты идут по
   уже открытому keep-alive; `Cache-Control: private, max-age=…`.
2. HTTP-клиент: пул соединений, HTTP/2 (мультиплекс манифест+сегменты+субтитры по одному
   TLS), HTTP/3/QUIC где CDN его поддерживает (не принудительно); DNS/TLS preconnect
   к известным хостам; переиспользование TLS-сессии.
3. Ранний старт: `startFragPrefetch: true`, стартовый уровень, который точно успеет (по
   probe), параллельно init-сегмент и первый фрагмент; `autoplay` + muted-фолбэк при
   `NotAllowedError`. Fallback: нет первого кадра за `startup_timeout` (4 с) → следующий
   кандидат (тот же протокол предпочтительно); пустой `resolve` → «источник недоступен».

## 11. Переключение и гистерезис (failover / ABR-переключения)

| Триггер | Действие | Гистерезис |
|---|---|---|
| `stalled`/`waiting` > 2 с при буфере < 2 с | downshift (`hls.nextLevel = min(level, cur-1)`), сброс EWMA | не чаще 1 раза в 4 с; upshift только после 3 успешных сегментов |
| ABR-апскейл | штатный (hls.js/dash.js) | `abrBandWidthUpFactor 0.7`, BOLA при буфере ≥ 10 с |
| 2 фатальных сетевых ошибки подряд или TTFB сегмента > 8 с | failover на следующий кандидат | 1 попытка retry на уровне сегмента, затем switch |
| Нет первого кадра 4 с | failover | один раз на кандидата |
| `expires_at` прошёл или CDN отдал 403/410 | re-resolve у того же провайдера, затем следующий | 1 re-resolve |
| Пользователь выбрал источник вручную | источник закреплён; failover только при ошибке | — |

При failover сохраняем позицию (`currentTime`), аудиодорожку/субтитры по возможности;
в метриках помечаем `cause` (startup_timeout, network, stall, expired, manual).

## 12. Метрики и телеметрия

События клиента: `manifest_parsed`, `first_frame` (TTFF), `frag_loaded` (duration, bytes,
ttfb, level), `level_switched` (from→to), `stalled` (duration), `playback_ended`. Агрегаты
сессии: startup_ms, rebuffer_ratio, avg_bitrate_kbps, switch_count, downshift_count,
failover_count, bytes_total. Батч на `/api/sources/metrics` при паузе/завершении; хранение —
локальный JSON/JSONL `data/playback-metrics.json` в dataDir (`SC_DATA_DIR`), ротация/лимит
размера (≈ последние 100 сессий), без телеметрии наружу; SQLite не трогаем (решение лида).
Привязка к провайдеру — для `health`. UI «Диагностика»: провайдер, кандидат, уровень, буфер,
`hls.bandwidthEstimate`, история переключений.

## 13. Псевдо-структуры Rust (модули движка)

```rust
pub struct Hub { providers: Vec<Arc<dyn SourceProvider>>, prober: Prober, scorer: Scorer, cache: Arc<EngineCache> }
impl Hub {
    pub async fn search(&self, q: SearchQuery, cancel: CancellationToken) -> SearchOutcome; // ранние + фон
    pub async fn prepare(&self, c: StreamCandidate, prefs: UserPrefs) -> PreparedPlayback; // resolve+probe+score+decision
    pub async fn re_resolve(&self, sid: SessionId) -> Result<PreparedPlayback, EngineError>;
    pub async fn failover(&self, sid: SessionId, cause: FailoverCause) -> Option<PreparedPlayback>;
}
pub struct ProbeResult { ttfb_ms: u32, rtt_ms: u32, throughput_kbps: u32, variants: Vec<VariantInfo>, ok: bool }
pub struct VariantInfo { bandwidth: u32, width: u16, height: u16, codecs: String, frame_rate: Option<f32> }
pub struct HlsHints { start_level: i32, abr_ewma_default_estimate: u32, max_buffer_length: u8,
    max_max_buffer_length: u16, back_buffer_length: u8, abr_bandwidth_factor: f32,
    abr_bandwidth_up_factor: f32, low_latency_mode: bool }
// EngineCache: moka-кэши manifests/subtitles/probes; Proxy: DashMap<SessionId, ProxySession> + reqwest::Client
```

Зависимости: `axum`, `reqwest` (HTTP/2, rustls), `tokio`, `moka`/`dashmap`, `url`, `serde`;
парсеры HLS/DASH — минимальные свои или `m3u8-rs`/`quick-xml`, без тяжёлых медиа-библиотек.

## 14. Сочетание с плагинами

- Провайдер возвращает только **кандидатов** (URL + метаданные); probe, score, proxy,
  ABR-профили, failover и метрики — забота движка.
- `SourceProvider::search` → `CatalogItem`; `resolve` → `Vec<StreamCandidate>` (trait —
  `plugins-architecture.md` §5.3). Декларативный v1 отдаёт кандидата через
  `actions[].url_pointer` + `height_pointer`/`audio_languages_pointer` без WASM.
- Политика — на входе движка (нормализация): чужой хост, DRM, P2P, HTTP не-local —
  отбрасываем, инцидент в лог плагина. `filter`-плагины (v1.5) меняют только `pref` в
  Scorer (язык/кодек/HDR), не `speed` и не проверки безопасности.

## 15. Дорожная карта

| Фаза | Содержание | Результат / критерий приёмки |
|---|---|---|
| **F0 — MVP (1 нед.)** | `sc-source-engine`: модели, Hub (параллельно, бюджеты, отмена), адаптер декларативных v1, `/api/sources/search|resolve` без прокси (CORS-ok потоки) | демо-плагин с легальным HLS: кандидаты ≤ 2.5 с; выбор стартового уровня по quality (+probe-заглушка) |
| **F1 — быстрый старт (1–2 нед.)** | Prober (TTFB/throughput/манифест), Scorer, PlaybackDecision, hls.js в `App.tsx`/новом `Player.tsx`, метрики, failover | TTFF p50 ≤ 1.5 с; rebuffer < 1%; авто-переключение при throttle в DevTools |
| **F2 — прокси и кэш (1 нед.)** | `/api/proxy` (whitelist, headers, Range, HLS rewrite, CORS), кэш манифестов/VTT, SRT→VTT, фильтр Safari | поток без CORS играет через прокси; overhead < 25 мс; Safari/iOS играет |
| **F3 — удобство (1–2 нед.)** | dash.js, аудио/субтитры, hw-кодеки/HDR, prefetch next source/episode, UI выбора кандидата/профиля, диагностика | ru/original без рестарта; HDR/SDR корректно; next episode подготовлен |
| **F4 — v2** | sidecar-провайдеры, Trakt/уведомления, здоровье провайдеров, live low-latency | по согласованию после F3 |

Порядок F0 → F1 (F1 можно параллелить с F2). Всё — за фича-флагом `online-sources`.

## 16. Риски и меры

| Риск | Мера |
|---|---|
| CORS/Referer/UA у CDN | прокси §7; direct-режим, если CDN отдаёт `Access-Control-Allow-Origin:*` и не проверяет Referer |
| Токены/expiry в URL | `expires_at`, короткий TTL resolve-кэша, re-resolve при 401/403/410, query не логировать |
| Гео-ограничения легального сервиса | честно: «недоступно в вашем регионе»; **не обходить** (без VPN-прокси) |
| DRM | не поддерживаем: детект и `policy_violation`; ключи/лицензии не запрашиваем |
| Пиратские потоки через плагин | политика провайдеров + подписанный реестр + allowlist; движок не помогает их искать/обходить |
| Медленный CDN → лаги | probe до старта + failover (§11) + prefetch следующего источника |
| Память/CPU браузера; битый манифест | `maxBufferSize 60 МБ`, `backBufferLength 30`, `enableWorker`, 1080p на слабых; валидация парсером, лимит размера, fallback |
| Версии `hls.js`/`dash.js` | зафиксировать в `ui/package.json`; поля сверять с [config.ts](https://github.com/video-dev/hls.js/blob/master/src/config.ts) при обновлении |
| Safari без ручного ABR | прокси-фильтр уровней в мастере; приёмка на реальном Safari/iOS |

## 17. Закон «фичи с GitHub»: что берём и почему

| Проект | Что берём | Почему / чего не берём |
|---|---|---|
| [hls.js](https://github.com/video-dev/hls.js) · [API](https://github.com/video-dev/hls.js/blob/master/docs/API.md) · [config.ts](https://github.com/video-dev/hls.js/blob/master/src/config.ts) | ABR EWMA, `startLevel`, `startFragPrefetch`, буферы, `fragLoadPolicy`, `loader`/`xhrSetup`, события метрик | зрелый, активный, MIT; HLS в Chromium/Firefox, дефолты под быстрый старт |
| [dash.js](https://github.com/Dash-Industry-Forum/dash.js) · [ABR settings](https://dashif.org/dash.js/pages/usage/abr/settings.html) | `abrDynamic` (throughput+BOLA), buffer/live-delay | стандарт DASH-IF; MPEG-DASH |
| [video.js](https://github.com/videojs/video.js) · [Plyr](https://github.com/sampotts/plyr) | плагинная UI-обвязка, контролы, a11y, клавиатура | не движки; в MVP свои контролы, берём идеи доступности |
| [mpv](https://github.com/mpv-player/mpv) · [VLC](https://github.com/videolan/vlc) · [ExoPlayer/Media3](https://github.com/androidx/media) | `hwdec=auto-safe`, кэш-настройки, ABR/LoadControl-буферы ExoPlayer, внешний плеер как fallback | отдельные процессы/платформы; сейчас берём паттерны |
| [Kodi inputstream.adaptive](https://github.com/xbmc/inputstream.adaptive) | HLS/DASH-демультиплексор | манифест-манипуляция (прокси-фильтр для Safari), профили буферов | GPL-код не встраиваем, только подходы |
| [Stremio addon SDK](https://github.com/Stremio/stremio-addon-sdk) | контракт провайдеров | `manifest.catalogs/types/idPrefixes`, поток `catalog→stream`, early-return агрегация | только идеи; JS-аддоны и торренты — нет |
| [Jellyfin](https://github.com/jellyfin/jellyfin) · Plex (закрытый) | легальные медиасерверы | инвентарь своей библиотеки по API/ключу, не DRM | только легальный API пользователя |
| [Cloudstream](https://github.com/recloudstream/cloudstream) | «провайдеры + экстракторы» | разделение провайдер/резолвер | пиратские расширения не подключаем и не документируем |
| [Extism](https://github.com/extism/extism) · [wasmtime](https://github.com/bytecodealliance/wasmtime) | хостинг провайдеров | WASM с ограниченными host-функциями | см. [plugins-architecture.md](plugins-architecture.md) |
| [TMDB API](https://www.themoviedb.org/documentation/api) · JustWatch (через TMDB watch-providers) | легальные метаданные | уже в KADR; discovery, а не стрим-линки | атрибуция TMDB; watch-providers — только ссылки на легальные сервисы |

Общие подходы: ранний возврат (streaming UI), «сначала манифест — потом сегменты»,
адаптивный буфер по устройству, failover с сохранением позиции, метрики как first-class,
whitelist/политика на уровне хоста.

**Решения лида (2026-12-22):** (1) `/api/proxy` — **не в F0**, а в F2 (task-53); F0 работает
только с CORS-совместимыми легальными демо-потоками напрямую. (2) Метрики — **не SQLite**, а
локальный JSON/JSONL в dataDir: `data/playback-metrics.json` (агрегаты: старты, TTFF,
rebuffer, bitrate; ротация/лимит размера), без телеметрии наружу; SQLite — только если позже
понадобятся SQL-запросы. (3) Секреты — отложенное решение v1.5 (`data/secrets/<plugin-id>.json`
с Windows DPAPI либо явный plain-файл с предупреждением в UI; в v1 декларативным плагинам
секреты не нужны, `x-kadr-secret` — только маскирование); подробнее — `plugins-architecture.md` §16.
Открыт вопрос: потолок 1080p на старте при TTFB > 800 мс — согласовать с UX (профиль «Качество» → 4K).
