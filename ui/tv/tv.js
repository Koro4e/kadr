/* KADR TV Lite — страница-приёмник для браузера телевизора (Chromium 47).
   Чистый ES5: только var/function, без class/let/const/стрелок/шаблонных строк.
   Связь: /tv/api/register (токен) + WebSocket /tv/ws (приём load/command, отчёт state). */
(function () {
  'use strict';

  var REPORT_MIN_MS = 800;
  var AUTONEXT_SECONDS = 8;
  var STORE_TOKEN = 'kadr.tv.token';
  var STATUS_LABEL = { idle: 'Ожидание', loading: 'Загрузка', buffering: 'Буферизация', playing: 'Играет', paused: 'Пауза', ended: 'Завершено', error: 'Ошибка', unsupported: 'Не поддерживается' };

  // Cloud mode: the same page is deployed on Cloudflare (https://koro4e.eu.cc/tv/)
  // and speaks to the cloud relay (/api/cloud/*, /ws/cloud) instead of the LAN
  // server (/tv/api/register, /tv/ws). LAN build has an empty KADR_TV_CONFIG.
  var CFG = window.KADR_TV_CONFIG || {};
  var CLOUD = Boolean(CFG.cloud);
  function apiPath(p) { return CLOUD ? (CFG.apiBase || '') + p : p; }

  var el = {};
  var video = null;
  var S = {
    name: 'Телевизор', token: '', receiverId: '', code: '', claimed: false, ownerName: '',
    quickUrl: '', quickExpires: '',
    ws: null, wsOpen: false, wsRetry: 0, wsTimer: null,
    load: null, episodes: [], entryIndex: -1, currentStream: null, currentItem: null, sourceLabel: '',
    hls: null, engine: 'none', sourceIdx: 0, recovering: false, levelFallback: -1,
    status: 'idle', errorText: '', duration: 0, position: 0,
    pendingStart: -1, resumeAt: -1, resetting: false, errProbe: 0,
    // Autoplay policy: the browser may refuse video.play() with sound until
    // the TV gets a real user gesture. soundNeedsGesture is a LOCAL workaround
    // flag (muted picture), not the viewer's mute choice (userMuted).
    playIntent: false, playAttempt: 0, soundNeedsGesture: false, userMuted: false, soundHintShown: false, pauseRequested: false, pendingResumeStart: 0,
    tokenResetTried: false, regFails: 0,
    // Old-TV playback watchdog + diagnostics: a stalled stream must never spin
    // forever; the phone gets the real reason (network / codec / memory).
    stallTimer: null, stallKind: '', lastAdvanceAt: 0, lastAdvancePos: 0, lastProgressAt: 0,
    hlsNetErrors: 0, lastHlsError: '',
    mediaSeq: 0, readyState: 0, bufferedSec: 0, decodedFrames: -1, hlsLevels: 0,
    audioTracks: [], audioIndex: -1, hlsAudio: [], hlsAudioIndex: -1,
    lastReport: 0, lastEpisodeReport: '', loadSeq: 0, lastPingSent: 0,
    autoNextIndex: -1, autoNextLeft: 0, autoNextTimer: null,
    toastTimer: null, bannerTimer: null, clockTimer: null
  };

  /* ------------------------------ утилиты ------------------------------ */
  function $(id) { return document.getElementById(id); }
  function text(node, value) { if (node) node.textContent = value == null ? '' : String(value); }
  function toggleClass(node, cls, on) { if (!node) return; if (on) node.classList.add(cls); else node.classList.remove(cls); }
  function storageGet(key) { try { return window.localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function storageSet(key, value) { try { if (value) window.localStorage.setItem(key, value); else window.localStorage.removeItem(key); } catch (e) {} }
  function isFiniteNumber(v) { return typeof v === 'number' && isFinite(v); }
  function pad2(n) { n = Math.floor(Number(n) || 0); return n < 10 ? '0' + n : String(n); }
  function fmtTime(sec) {
    if (!isFiniteNumber(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h > 0) return h + ':' + pad2(m) + ':' + pad2(s);
    return m + ':' + pad2(s);
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function seasonEpLabel(ep) {
    if (!ep) return '';
    if (ep.season != null && ep.episode != null) return 'S' + pad2(ep.season) + 'E' + pad2(ep.episode);
    if (ep.episode != null) return 'E' + pad2(ep.episode);
    return '';
  }
  function absUrl(u) {
    if (!u) return '';
    if (u.charAt(0) === '/') {
      // The cloud page has no LAN proxy: relative /api/... URLs do not exist there.
      if (CLOUD) return '';
      return window.location.protocol + '//' + window.location.host + u;
    }
    return u;
  }
  function httpJson(method, url, body, cb) {
    var done = false;
    function finish(status, data) { if (done) return; done = true; cb(status, data); }
    var xhr;
    try { xhr = new XMLHttpRequest(); } catch (e) { finish(0, null); return; }
    try {
      xhr.open(method, url, true);
      xhr.timeout = 15000;
      if (body !== null && body !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        var data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) {}
        finish(xhr.status || 0, data);
      };
      xhr.ontimeout = function () { finish(0, null); };
      xhr.onerror = function () { finish(0, null); };
      xhr.send(body === null || body === undefined ? null : JSON.stringify(body));
    } catch (e) { finish(0, null); }
  }
  function wsSend(obj) {
    if (!S.ws || !S.wsOpen) return false;
    try { S.ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  /* ------------------------------ экраны ------------------------------ */
  function showWait() {
    toggleClass(el.wait, 'is-hidden', false);
    toggleClass(el.player, 'is-hidden', true);
    hideToast();
    if (el.osd) toggleClass(el.osd, 'is-visible', false);
    document.title = 'KADR · ТВ';
    renderWaitStatus();
  }
  function showPlayer() {
    toggleClass(el.wait, 'is-hidden', true);
    toggleClass(el.player, 'is-hidden', false);
  }
  function setWaitDot(cls) {
    if (el.waitDot) el.waitDot.className = 'tv-dot' + (cls ? ' ' + cls : '');
  }
  function renderWaitStatus() {
    var hasLoad = Boolean(S.load);
    if (!S.wsOpen) {
      text(el.waitText, 'Нет связи с KADR · переподключение…');
      setWaitDot('is-bad');
      return;
    }
    if (S.claimed) {
      text(el.waitText, 'Подключено к KADR · телефон ' + (S.ownerName || 'на связи'));
      setWaitDot('is-ok');
    } else {
      text(el.waitText, 'Ожидание подключения телефона');
      setWaitDot('is-warn');
    }
    if (hasLoad) return;
  }
  function renderWaitIdentity() {
    if (el.waitCenter) toggleClass(el.waitCenter, 'is-claimed', S.claimed);
    if (el.waitCenter && S.claimed) toggleClass(el.waitCenter, 'is-code-visible', false);
    var reveal = $('tvCodeReveal');
    if (reveal) text(reveal, 'Код для ручного ввода');
    if (el.code) {
      var digits = String(S.code || '');
      while (el.code.firstChild) el.code.removeChild(el.code.firstChild);
      for (var i = 0; i < digits.length; i++) {
        var d = document.createElement('span');
        d.className = 'tv-code-digit';
        d.textContent = digits.charAt(i);
        el.code.appendChild(d);
      }
    }
    text(el.connectedBy, S.ownerName || 'Телефон');
    text(el.connectedCode, S.code ? 'Код для новой пары: ' + S.code : '');
    document.title = S.claimed ? 'KADR · ТВ — подключено' : 'KADR · ТВ';
    renderQuick();
  }
  function togglePairingCode() {
    if (!el.waitCenter || S.claimed) return;
    var on = !el.waitCenter.classList.contains('is-code-visible');
    toggleClass(el.waitCenter, 'is-code-visible', on);
    var btn = $('tvCodeReveal');
    if (btn) text(btn, on ? 'Скрыть код' : 'Код для ручного ввода');
  }
  /* ------------------------------ фирменный QR на приложение ------------------------------ */
  // QR на экране ожидания ведёт на APK приложения KADR (не на веб-пульт /r/<key>).
  // Код пары пользователь затем сам вводит в установленном приложении.
  var APP_URL = 'https://kadr-app-a2i.pages.dev/kadr.apk';
  // Палитра KADR: тёплая бумага + чернила, уголок-уголь, золото и янтарь-акцент.
  var QR_THEME = {
    paper: '#fbf6ea', ink: '#14120f', canvas: '#07080a', gold: '#e6c27c', cream: '#f4f1ea',
    emberA: '#ff7d5c', emberB: '#ff6b4a', emberC: '#e09a45'
  };
  var QUICK_QR_SVG = '';
  var QUICK_QR_URL = '';

  function qrNum(v) { return String(Math.round(v * 100) / 100); }

  // Строит SVG из матрицы qrcode.js: скруглённые точки данных, кольцевые finder-паттерны
  // с янтарным «зрачком», тёмный шильдик KADR в центре. Уровень коррекции H.
  function buildQuickQrSvg(url) {
    if (typeof window.qrcode !== 'function') return '';
    var qr = window.qrcode(0, 'H');
    qr.addData(url);
    qr.make();
    var n = qr.getModuleCount();
    if (!n) return '';
    var QZ = 4;                       // тихая зона, модулей
    var S = n + QZ * 2;               // сторона SVG в модулях
    var t = QR_THEME;
    var dark = [];
    var r, c, i;
    for (r = 0; r < n; r++) {
      for (c = 0; c < n; c++) dark.push(qr.isDark(r, c) ? 1 : 0);
    }
    var box = 9;                      // компактный шильдик KADR по центру (H: до 30% урона)
    var b0 = Math.floor((n - box) / 2), b1 = b0 + box - 1;
    var fns = [[0, 0], [0, n - 7], [n - 7, 0]];
    function inFinder(row, col) {
      for (var k = 0; k < 3; k++) {
        if (row >= fns[k][0] && row < fns[k][0] + 7 && col >= fns[k][1] && col < fns[k][1] + 7) return true;
      }
      return false;
    }
    function inBadge(row, col) { return row >= b0 && row <= b1 && col >= b0 && col <= b1; }
    function on(row, col) { return row >= 0 && row < n && col >= 0 && col < n && dark[row * n + col] === 1; }

    // Объединяем ортогонально соседние тёмные модули в фигуры, чтобы плотные
    // участки оставались аккуратными «каплями», а не сеткой отдельных точек.
    var cells = [];
    for (r = 0; r < n; r++) {
      for (c = 0; c < n; c++) {
        if (on(r, c) && !inFinder(r, c) && !inBadge(r, c)) cells.push(r * n + c);
      }
    }
    var parent = {};
    function find(a) {
      if (parent[a] === undefined) { parent[a] = a; return a; }
      while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; }
      return a;
    }
    function union(a, b) { var ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
    for (i = 0; i < cells.length; i++) {
      var id = cells[i], rr = Math.floor(id / n), cc = id % n;
      if (rr + 1 < n && on(rr + 1, cc) && !inFinder(rr + 1, cc) && !inBadge(rr + 1, cc)) union(id, (rr + 1) * n + cc);
      if (cc + 1 < n && on(rr, cc + 1) && !inFinder(rr, cc + 1) && !inBadge(rr, cc + 1)) union(id, rr * n + cc + 1);
    }
    var groups = {}, order = [];
    for (i = 0; i < cells.length; i++) {
      var root = find(cells[i]);
      if (!groups[root]) { groups[root] = []; order.push(root); }
      groups[root].push(cells[i]);
    }
    var shapes = '';
    for (i = 0; i < order.length; i++) {
      var grp = groups[order[i]];
      var minR = n, maxR = -1, minC = n, maxC = -1;
      for (var g = 0; g < grp.length; g++) {
        var gid = grp[g], gr = Math.floor(gid / n), gc = gid % n;
        if (gr < minR) minR = gr;
        if (gr > maxR) maxR = gr;
        if (gc < minC) minC = gc;
        if (gc > maxC) maxC = gc;
      }
      var w = maxC - minC + 1, hh = maxR - minR + 1;
      if (grp.length === w * hh) {
        // Сплошной прямоугольник (в т.ч. одиночный модуль) — одна скруглённая фигура.
        var rad = w === 1 && hh === 1 ? 0.42 : (grp.length >= 6 ? 0.46 : 0.38);
        shapes += '<rect x="' + qrNum(QZ + minC) + '" y="' + qrNum(QZ + minR) + '" width="' + w + '" height="' + hh + '" rx="' + rad + '"/>';
        continue;
      }
      for (var q = 0; q < grp.length; q++) {
        var qid = grp[q], qr2 = Math.floor(qid / n), qc = qid % n;
        var hasN = on(qr2 - 1, qc) || on(qr2 + 1, qc) || on(qr2, qc - 1) || on(qr2, qc + 1);
        if (hasN) {
          shapes += '<rect x="' + qrNum(QZ + qc) + '" y="' + qrNum(QZ + qr2) + '" width="1" height="1" rx="0.3"/>';
        } else {
          shapes += '<circle cx="' + qrNum(QZ + qc + 0.5) + '" cy="' + qrNum(QZ + qr2 + 0.5) + '" r="0.47"/>';
        }
      }
    }

    // Finder-паттерны: скруглённое тёмное кольцо, «бумажное» окно и янтарный зрачок.
    var finders = '';
    for (i = 0; i < 3; i++) {
      var fx = QZ + fns[i][1], fy = QZ + fns[i][0];
      finders += '<rect x="' + fx + '" y="' + fy + '" width="7" height="7" rx="2.15" fill="' + t.ink + '"/>' +
        '<rect x="' + (fx + 1) + '" y="' + (fy + 1) + '" width="5" height="5" rx="1.4" fill="' + t.paper + '"/>' +
        '<rect x="' + (fx + 2) + '" y="' + (fy + 2) + '" width="3" height="3" rx="0.98" fill="url(#kadrQrEmber)"/>';
    }

    // Центральный шильдик KADR: тёмный скруглённый квадрат с тонкой золотой рамкой и словом-логотипом.
    var bx = QZ + b0, bs = box, cx = bx + bs / 2, cy = bx + bs / 2;
    var badge = '<g>' +
      '<rect x="' + bx + '" y="' + bx + '" width="' + bs + '" height="' + bs + '" rx="2" fill="' + t.canvas + '"/>' +
      '<rect x="' + qrNum(bx + 0.5) + '" y="' + qrNum(bx + 0.5) + '" width="' + qrNum(bs - 1) + '" height="' + qrNum(bs - 1) + '" rx="1.6" fill="none" stroke="' + t.gold + '" stroke-width="0.12" opacity="0.7"/>' +
      '<text x="' + qrNum(cx) + '" y="' + qrNum(cy + 1.02) + '" text-anchor="middle" font-family="KadrUI, Oswald, Arial, sans-serif" font-weight="700" font-size="2.9" letter-spacing="0.16">' +
        '<tspan fill="' + t.cream + '">KA</tspan><tspan fill="' + t.gold + '">D</tspan><tspan fill="' + t.cream + '">R</tspan>' +
      '</text></g>';

    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + S + ' ' + S + '" role="img" aria-label="QR-код: приложение KADR">' +
      '<defs>' +
        '<linearGradient id="kadrQrEmber" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + t.emberA + '"/><stop offset="0.55" stop-color="' + t.emberB + '"/><stop offset="1" stop-color="' + t.emberC + '"/></linearGradient>' +
        '<linearGradient id="kadrQrGlow" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + t.gold + '" stop-opacity="0.22"/><stop offset="1" stop-color="' + t.emberB + '" stop-opacity="0.06"/></linearGradient>' +
      '</defs>' +
      '<rect width="' + S + '" height="' + S + '" rx="4.2" fill="' + t.paper + '"/>' +
      '<rect x="1.05" y="1.05" width="' + qrNum(S - 2.1) + '" height="' + qrNum(S - 2.1) + '" rx="3.35" fill="none" stroke="' + t.gold + '" stroke-width="0.13" opacity="0.78"/>' +
      '<g fill="' + t.ink + '">' + shapes + '</g>' +
      '<g>' + finders + '</g>' +
      badge +
      '</svg>';
  }

  function renderQuick() {
    if (!el.quickCard) return;
    // QR больше не зависит от quick_path сервера: он всегда адресует APK приложения KADR.
    var url = APP_URL;
    var svg = '';
    try {
      if (QUICK_QR_SVG && QUICK_QR_URL === url) svg = QUICK_QR_SVG;
      else svg = buildQuickQrSvg(url);
    } catch (e) { svg = ''; }
    if (!svg || !el.quickQr) { toggleClass(el.quickCard, 'is-hidden', true); return; }
    QUICK_QR_SVG = svg;
    QUICK_QR_URL = url;
    el.quickQr.innerHTML = svg;
    text(el.quickUrl, url);
    toggleClass(el.quickCard, 'is-hidden', false);
  }

  /* ------------------------------ регистрация и WS ------------------------------ */
  function register(cb) {
    var body = { name: S.name };
    if (S.token) body.token = S.token;
    httpJson('POST', apiPath(CLOUD ? '/api/cloud/tv/register' : '/tv/api/register'), body, function (status, data) {
      if (status === 200 && data && data.ok) {
        S.receiverId = data.id || '';
        if (data.token) S.token = data.token;
        else if (data.tv_token) S.token = data.tv_token;
        S.code = data.code || S.code;
        S.claimed = Boolean(data.claimed);
        S.ownerName = data.owner_name || '';
        if (data.quick_path) {
          var qp = String(data.quick_path);
          S.quickUrl = /^https?:\/\//i.test(qp) ? qp : (window.location.origin || (window.location.protocol + '//' + window.location.host)) + qp;
          S.quickExpires = data.quick_expires_at || '';
        }
        S.tokenResetTried = false;
        S.regFails = 0;
        storageSet(STORE_TOKEN, S.token);
        storageSet('kadr.tv.id', S.receiverId);
        renderWaitIdentity();
        renderWaitStatus();
        if (cb) cb(true, data);
        return;
      }
      if (status === 409 && S.token && !S.tokenResetTried) {
        // Stale token: retry once as a fresh receiver. If that also gets 409
        // (receiver limit on the server) we stop looping and back off in bootRegister.
        S.tokenResetTried = true;
        S.token = '';
        S.receiverId = '';
        storageSet(STORE_TOKEN, '');
        storageSet('kadr.tv.id', '');
        register(cb);
        return;
      }
      if (cb) cb(false, data);
    });
  }
  function scheduleReconnect() {
    if (S.wsTimer) { clearTimeout(S.wsTimer); S.wsTimer = null; }
    var delay = Math.min(5000, Math.round(700 * Math.pow(1.6, Math.min(6, S.wsRetry))));
    S.wsRetry += 1;
    S.wsTimer = setTimeout(function () {
      S.wsTimer = null;
      connectWS(function (ok) {
        if (!ok) {
          // every few failures re-register in case the server restarted
          if (S.wsRetry % 3 === 0) bootRegister();
          scheduleReconnect();
        }
      });
    }, delay);
  }
  function connectWS(onFail) {
    if (!S.token) { if (onFail) onFail(false); return; }
    if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) return;
    var proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    var url;
    if (CLOUD) {
      var wsBase = CFG.wsBase || (proto + window.location.host);
      url = wsBase + '/ws/cloud?role=tv&token=' + encodeURIComponent(S.token);
    } else {
      url = proto + window.location.host + '/tv/ws?token=' + encodeURIComponent(S.token);
    }
    var ws;
    try { ws = new WebSocket(url); } catch (e) { if (onFail) onFail(false); return; }
    S.ws = ws;
    var settled = false;
    ws.onopen = function () {
      if (S.ws !== ws) return;
      S.wsOpen = true;
      S.wsRetry = 0;
      S.lastPingSent = 0;
      settled = true;
      hideBanner();
      renderWaitStatus();
      if (S.load) { showBanner('Связь восстановлена', true); if (S.bannerTimer) clearTimeout(S.bannerTimer); S.bannerTimer = setTimeout(hideBanner, 2200); }
    };
    ws.onmessage = function (ev) {
      if (S.ws !== ws) return;
      var frame = null;
      try { frame = JSON.parse(String(ev.data)); } catch (e) { return; }
      S.lastPingSent = 0;
      if (frame && frame.type) handleFrame(frame);
    };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
    ws.onclose = function (ev) {
      if (S.ws !== ws) return;
      var wasOpen = S.wsOpen;
      S.ws = null;
      S.wsOpen = false;
      S.lastPingSent = 0;
      var code = ev && ev.code ? ev.code : 0;
      if (code === 4001) {
        // the hub does not know this receiver (server restarted): register again
        S.token = '';
        storageSet(STORE_TOKEN, '');
        bootRegister();
        return;
      }
      renderWaitStatus();
      if (S.load) showBanner('Нет связи с KADR · переподключение…', false);
      if (!wasOpen && !settled && onFail) onFail(false);
      scheduleReconnect();
    };
  }
  function bootRegister() {
    register(function (ok, data) {
      if (ok) { connectWS(function () { scheduleReconnect(); }); }
      else {
        S.regFails += 1;
        var busy = S.regFails > 0 && data && data.error && String(data.error).indexOf('limit') !== -1;
        text(el.waitText, busy ? 'Слишком много телевизоров в KADR · отключите лишний на телефоне или ПК' : 'Нет связи с KADR · переподключение…');
        setWaitDot('is-bad');
        if (S.wsTimer) clearTimeout(S.wsTimer);
        var delay = Math.min(15000, Math.round(2500 * Math.pow(1.5, Math.min(4, S.regFails - 1))));
        S.wsTimer = setTimeout(bootRegister, delay);
      }
    });
  }

  /* ------------------------------ входящие кадры ------------------------------ */
  // Identifies the broadcast a load describes: the same key means "the film that
  // is already on screen". Used by 'hello' to resume instead of restarting.
  function loadKey(load) {
    if (!load) return '';
    var it = load.item || {};
    var st = load.stream || {};
    var first = (st.sources && st.sources[0] && st.sources[0].url) || '';
    var eps = load.episodes ? load.episodes.length : 0;
    return [
      it.title_id || '', it.title || '',
      String(it.season == null ? '' : it.season), String(it.episode == null ? '' : it.episode),
      first, String(eps), String(st.kind || st.protocol || '')
    ].join('|');
  }
  function applyRemoteState(hstate) {
    if (!hstate || typeof hstate !== 'object' || !S.load || !video) return;
    if (isFiniteNumber(hstate.volume)) {
      var vol = clamp(hstate.volume, 0, 1);
      if (video.volume !== vol) video.volume = vol;
    }
    if (typeof hstate.muted === 'boolean') {
      S.userMuted = hstate.muted;
      // Never allow the hub's stored muted:false to undo the local autoplay
      // workaround before the first gesture on the TV.
      if ((!S.soundNeedsGesture || hstate.muted) && video.muted !== hstate.muted) video.muted = hstate.muted;
    }
    updateVolumeUi();
    if (hstate.status === 'paused') {
      S.playIntent = false;
      S.playAttempt += 1;
      if (!video.paused) { try { video.pause(); } catch (e) {} }
    }
    else if ((hstate.status === 'playing' || hstate.status === 'buffering') && video.paused && S.status !== 'error' && S.status !== 'ended') {
      tryPlay(true);
    }
  }
  function handleFrame(frame) {
    var type = frame.type;
    if (type === 'hello') {
      var r = frame.receiver || {};
      if (r.code) S.code = r.code;
      S.claimed = Boolean(r.claimed);
      S.ownerName = r.owner_name || '';
      renderWaitIdentity();
      renderWaitStatus();
      var hstate = frame.state && typeof frame.state === 'object' ? frame.state : null;
      var hpos = hstate && isFiniteNumber(hstate.position) && hstate.position > 0.5 ? hstate.position : 0;
      var hload = frame.load && frame.load.stream && frame.load.stream.sources && frame.load.stream.sources.length ? frame.load : null;
      if (!S.claimed || !hload) {
        // A TV nobody owns never resumes an old film; stop anything left locally.
        if (S.load || (el.player && !el.player.classList.contains('is-hidden'))) {
          resetPlayer();
          showWait();
          renderWaitStatus();
        }
        return;
      }
      if (S.load && loadKey(S.load) === loadKey(hload) && S.status !== 'error' && S.status !== 'idle') {
        // WS reconnect or wake from sleep: same film. Never restart it — only
        // catch up with the hub's last position / pause / volume.
        if (S.status !== 'ended') {
          var localPos = isFiniteNumber(video.currentTime) ? video.currentTime : 0;
          if (hpos > 0.5 && Math.abs(hpos - localPos) > 2.5) {
            try { video.currentTime = hpos; } catch (e) {}
            S.position = hpos;
            hideEndCard();
            updateTimeline();
          }
          applyRemoteState(hstate);
        }
        reportState(true);
        return;
      }
      // Fresh page (reload / TV woke up) or a different load: resume the hub's
      // last known position instead of stream.start_position (and stay paused
      // if the phone had paused).
      applyLoad(hload, hpos > 0.5 ? hpos : -1, Boolean(hstate && hstate.status === 'paused'), frame.load_seq);
      return;
    }
    if (type === 'load') {
      if (frame.load && frame.load.stream) applyLoad(frame.load, -1, false, frame.load_seq);
      return;
    }
    if (type === 'command') { handleCommand(frame); return; }
    if (type === 'claim') {
      S.claimed = true;
      S.ownerName = frame.by || 'Телефон';
      renderWaitIdentity();
      renderWaitStatus();
      if (!S.load) toast('Телефон подключён: ' + S.ownerName);
      return;
    }
    if (type === 'release') {
      stopAutoNext();
      resetPlayer();
      S.claimed = false;
      S.ownerName = '';
      if (frame.code) S.code = frame.code;
      showWait();
      renderWaitIdentity();
      renderWaitStatus();
      toast('Телефон отключён от ТВ');
      return;
    }
    if (type === 'forget') {
      storageSet(STORE_TOKEN, '');
      storageSet('kadr.tv.id', '');
      S.token = '';
      stopAutoNext();
      resetPlayer();
      showWait();
      // Detach the old socket first: the hub drops this receiver right after the
      // "forget" frame, and closing must not trigger a second register (double id).
      var stale = S.ws;
      S.ws = null;
      S.wsOpen = false;
      if (stale) { try { stale.close(); } catch (e) {} }
      bootRegister();
      return;
    }
  }

  /* ------------------------------ загрузка и источники ------------------------------ */
  function destroyHls() {
    if (S.hls) {
      var hls = S.hls;
      S.hls = null;
      try { hls.destroy(); } catch (e) {}
    }
  }
  /* ------------------------------ watchdog (old TVs) ------------------------------ */
  // A weak Chromium 47 TV can keep firing no events at all: video never
  // advances, hls.js never reports a fatal error, and the passive HUD shows
  // "Буферизация" forever. Poll progress independently of media events and
  // escalate after STALL_TIMEOUT_MS: next source first, then a clear error that
  // reaches the phone (no infinite spinner).
  var STALL_TIMEOUT_MS = 20000;
  function clearWatchdog() {
    if (S.stallTimer) { clearInterval(S.stallTimer); S.stallTimer = null; }
    S.stallKind = '';
  }
  function startWatchdog() {
    clearWatchdog();
    S.lastAdvanceAt = (new Date()).getTime();
    S.lastAdvancePos = (video && isFiniteNumber(video.currentTime)) ? video.currentTime : 0;
    S.stallKind = 'starting';
    S.stallTimer = setInterval(function () {
      if (!S.load || !video) { clearWatchdog(); return; }
      if (!S.playIntent || S.pauseRequested) return;
      if (S.status !== 'loading' && S.status !== 'buffering' && S.status !== 'playing') return;
      var now = (new Date()).getTime();
      var ct = isFiniteNumber(video.currentTime) ? video.currentTime : 0;
      if (!video.paused && !video.ended && ct > S.lastAdvancePos + 0.2) {
        S.lastAdvancePos = ct;
        S.lastAdvanceAt = now;
        S.stallKind = S.status === 'playing' ? 'playing' : 'buffering';
        return;
      }
      if (now - S.lastAdvanceAt < STALL_TIMEOUT_MS) return;
      onStallTimeout(ct);
    }, 1000);
  }
  function onStallTimeout(ct) {
    var stream = S.currentStream;
    if (!stream) return;
    // Give the next source / retry a fresh 20-second budget.
    S.lastAdvanceAt = (new Date()).getTime();
    if (S.engine === 'hls.js' && S.sourceIdx + 1 < ((stream.sources || []).length)) {
      toast('Поток завис · пробуем резервный источник');
      var retryPos = ct > 1 ? ct : (isFiniteNumber(stream.start_position) ? stream.start_position : 0);
      playSource(stream, S.sourceIdx + 1, retryPos, true);
      return;
    }
    var kind = S.status === 'loading' ? 'manifest' : (S.status === 'buffering' ? 'buffering' : 'frozen');
    // remember the diagnostic in state.error so the phone sees why we moved on
    S.lastHlsError = S.lastHlsError || ('stall:' + kind);
    if (S.engine === 'hls.js') {
      fail(
        kind === 'manifest' ? 'Поток долго не открывается' : 'Буферизация застряла',
        'Телевизор не смог начать воспроизведение за 20 секунд. Выберите другой источник, качество или озвучку на телефоне.',
        'stall_' + kind + (S.lastHlsError ? '_' + S.lastHlsError : '')
      );
      return;
    }
    // Native <video> (MP4 / WebM): try moving the element out of a stuck state.
    if (kind === 'frozen') {
      try { video.currentTime = ct + 0.1; } catch (e) {}
      if (S.stallKind === 'recovering') {
        fail('Воспроизведение зависло', 'Телевизор остановил воспроизведение. Выберите другой источник или серию на телефоне.', 'stall_native');
        return;
      }
      S.stallKind = 'recovering';
      S.lastAdvanceAt = (new Date()).getTime();
      return;
    }
    fail('Поток долго не открывается', 'Телевизор не смог начать воспроизведение за 20 секунд. Выберите другой источник, качество или озвучку на телефоне.', 'stall_' + kind);
  }
  function detachMedia() {
    if (!video) return;
    S.playIntent = false;
    S.playAttempt += 1;
    try { video.pause(); } catch (e) {}
    try { video.removeAttribute('src'); video.load(); } catch (e) {}
  }
  function buildOsdSub(item) {
    var parts = [];
    var label = seasonEpLabel(item);
    var sub = item.subtitle || '';
    // item.subtitle may already carry the «S01E02 · …» prefix (phone-built load).
    if (sub && label && sub.indexOf(label) === 0) {
      parts.push(sub);
    } else {
      if (label) parts.push(label);
      if (sub && sub !== label) parts.push(sub);
    }
    if (S.sourceLabel) parts.push(S.sourceLabel);
    return parts.join('  ·  ');
  }
  function updateOsdInfo(item) {
    text(el.osdTitle, (item && item.title) || '—');
    text(el.osdSub, buildOsdSub(item || {}));
    var poster = item && item.poster ? item.poster : '';
    if (poster) {
      if (poster.indexOf('/') === 0) poster = absUrl(poster);
      el.coverBg.style.backgroundImage = 'url("' + poster.replace(/"/g, '%22') + '")';
    } else {
      el.coverBg.style.backgroundImage = '';
    }
  }
  function applyLoad(load, startOverride, startPaused, loadSeq) {
    if (!load || !load.stream || !load.stream.sources || !load.stream.sources.length) return;
    S.loadSeq = typeof loadSeq === 'number' && isFinite(loadSeq) ? loadSeq : 0;
    // 'startOverride' comes from 'hello.state.position': after a TV reconnect or
    // page reload the film continues where the hub last saw it. 'startPaused'
    // keeps it paused if the phone had paused before the TV reconnected.
    S.resumeAt = isFiniteNumber(startOverride) && startOverride > 0.5 ? startOverride : -1;
    stopAutoNext();
    hideError();
    hideEndCard();
    destroyHls();
    S.resetting = true;
    detachMedia();
    S.resetting = false;
    S.load = load;
    S.episodes = load.episodes && load.episodes.length ? load.episodes : [];
    S.entryIndex = -1;
    S.recovering = false;
    S.levelFallback = -1;
    S.lastEpisodeReport = '';
    S.hls = null;
    S.hlsAudio = [];
    S.hlsAudioIndex = -1;
    S.audioTracks = [];
    S.audioIndex = -1;
    S.errorText = '';
    S.duration = 0;
    S.position = 0;
    S.pendingResumeStart = S.resumeAt > 0.5 ? S.resumeAt : 0;
    S.pauseRequested = Boolean(startPaused);
    updateTimeline();
    S.sourceLabel = load.source_label || [load.stream.provider, load.stream.quality].filter(function (x) { return Boolean(x); }).join(' · ');
    // initial HLS/voiceover list from the load (updated by hls.js when tracks are known)
    if (load.audio_tracks && load.audio_tracks.length) {
      for (var i = 0; i < load.audio_tracks.length; i++) {
        var t = load.audio_tracks[i] || {};
        S.audioTracks.push({ index: i, label: t.label || ('Дорожка ' + (i + 1)), lang: t.lang || '' });
        if (t.selected) S.audioIndex = i;
      }
    }
    if (S.audioIndex < 0 && S.audioTracks.length) S.audioIndex = 0;
    var item = load.item || { title: 'KADR' };
    // if the primary stream corresponds to an episode entry, remember its index
    for (var j = 0; j < S.episodes.length; j++) {
      var ep = S.episodes[j] || {};
      if (item.season != null && ep.season === item.season && item.episode != null && ep.episode === item.episode) { S.entryIndex = j; break; }
    }
    if (S.entryIndex >= 0) {
      var entry = S.episodes[S.entryIndex] || {};
      if (entry.title && !item.subtitle) item = copyItemForEpisode(entry);
    }
    S.currentItem = item;
    showPlayer();
    showCover(Boolean(item.poster));
    updateOsdInfo(item);
    updateOsdSubForEpisode(item);
    showOsd(true);
    startStream(load.stream, item, S.entryIndex, startPaused);
  }
  function updateOsdSubForEpisode(item) {
    // item.subtitle already carries «S01E02 · Серия» when it comes from an episode entry
    text(el.osdSub, buildOsdSub(item));
  }
  function copyItemForEpisode(entry) {
    var base = (S.load && S.load.item) || {};
    var item = { title: base.title || 'KADR', title_id: base.title_id, kind: 'episode', year: base.year, poster: base.poster };
    if (entry.season != null) item.season = entry.season;
    if (entry.episode != null) item.episode = entry.episode;
    var label = seasonEpLabel(entry);
    var parts = [];
    if (label) parts.push(label);
    if (entry.title) parts.push(entry.title);
    else if (entry.subtitle) parts.push(entry.subtitle);
    item.subtitle = parts.join(' · ') || base.subtitle || '';
    return item;
  }
  function startStream(stream, item, entryIndex, startPaused) {
    if (S.soundNeedsGesture) {
      if (!S.userMuted) { try { video.muted = false; } catch (e0) {} }
      S.soundNeedsGesture = false;
      updateVolumeUi();
    }
    S.soundHintShown = false;
    S.currentStream = stream;
    S.currentItem = item;
    S.entryIndex = typeof entryIndex === 'number' ? entryIndex : -1;
    S.sourceIdx = 0;
    S.recovering = false;
    S.hlsNetErrors = 0;
    S.lastHlsError = '';
    S.errorText = '';
    S.pendingStart = -1;
    S.engine = 'none';
    S.pauseRequested = Boolean(startPaused);
    S.playIntent = !startPaused;
    hideError();
    hideEndCard();
    hideToast();
    updateOsdInfo(item);
    text(el.osdTitle, item.title || '—');
    showOsd(false);
    setStatus('loading', true);
    var startAt = S.resumeAt > 0.5 ? S.resumeAt : (isFiniteNumber(stream.start_position) ? stream.start_position : 0);
    S.resumeAt = -1;
    S.pendingResumeStart = startAt > 0.5 ? startAt : 0;
    if (startAt > 0.5) S.position = startAt;
    startWatchdog();
    playSource(stream, 0, startAt, !startPaused);
    if (startPaused) {
      setStatus('paused', true);
      showOsd(true);
    }
  }
  function isHlsStream(stream, url) {
    if (/\.m3u8(\?|$)/i.test(url || '')) return true;
    var kind = String((stream && (stream.kind || stream.protocol)) || '').toLowerCase();
    if (kind.indexOf('hls') !== -1 || kind.indexOf('m3u8') !== -1) return true;
    return false;
  }
  // DASH (MPD) is not playable natively by Chromium 47 and hls.js is HLS-only.
  // A failover source that is clearly HLS ('.m3u8') still plays.
  function isDashStream(stream, url) {
    var u = String(url || '');
    if (/\.mpd(\?|$)/i.test(u)) return true;
    var kind = String((stream && (stream.kind || stream.protocol)) || '').toLowerCase();
    if (kind.indexOf('dash') !== -1 || kind.indexOf('mpd') !== -1) return !/\.m3u8(\?|$)/i.test(u);
    return false;
  }
  function isSameOriginUrl(url) {
    if (!url) return false;
    if (url.charAt(0) === '/' && url.charAt(1) !== '/') return true;
    return url.indexOf(window.location.protocol + '//' + window.location.host + '/') === 0;
  }
  // HLS through the same-origin '/api/proxy' works without CDN CORS (Chrome 47
  // hls.js XHR/fetch requires Access-Control-Allow-Origin on direct CDN URLs).
  function isProxiedUrl(url) {
    return isSameOriginUrl(url) && url.indexOf('/api/') !== -1;
  }
  function laterProxiedHls(stream, idx) {
    var sources = (stream && stream.sources) || [];
    for (var i = idx + 1; i < sources.length; i++) {
      var u = absUrl((sources[i] && sources[i].url) || '');
      if (u && isHlsStream(stream, u) && isProxiedUrl(u)) return true;
    }
    return false;
  }
  function levelCodecString(level) {
    if (!level) return '';
    if (level.attrs && level.attrs.CODECS) return String(level.attrs.CODECS);
    if (level.codecSet) return String(level.codecSet);
    var parts = [];
    if (level.videoCodec) parts.push(String(level.videoCodec));
    if (level.audioCodec) parts.push(String(level.audioCodec));
    return parts.join(',');
  }
  // Weak TVs often cannot decode one of the variants of a master playlist
  // (e.g. 720p High profile) even though the low variant is ordinary H.264/AAC.
  // Check every variant with MediaSource before any fragment is requested.
  function isLevelCompatible(level) {
    var codecs = levelCodecString(level);
    if (!codecs) return true; // Unknown codecs: try HLS; fatal media errors fall back below.
    if (!window.MediaSource || typeof window.MediaSource.isTypeSupported !== 'function') return true;
    try { if (window.MediaSource.isTypeSupported('video/mp4; codecs="' + codecs + '"')) return true; } catch (e) {}
    if (level.videoCodec) {
      try { if (window.MediaSource.isTypeSupported('video/mp4; codecs="' + level.videoCodec + '"')) return true; } catch (e2) {}
    }
    return false;
  }
  function applyCompatibleLevels(hls) {
    var levels = (hls && hls.levels) || [];
    if (!levels.length) return true;
    var unsupported = [];
    var supported = 0;
    for (var i = 0; i < levels.length; i++) {
      if (isLevelCompatible(levels[i])) supported++;
      else unsupported.push(i);
    }
    if (!unsupported.length) return true;
    if (!supported) return false;
    // Remove every incompatible variant before the first fragment is requested.
    for (var k = unsupported.length - 1; k >= 0; k--) {
      try { hls.removeLevel(unsupported[k]); } catch (e) {}
    }
    // Start on the lowest remaining compatible variant: the safest choice for
    // weak TV hardware. Remaining compatible levels stay available to hls.js.
    try { hls.startLevel = 0; } catch (e2) {}
    try { hls.currentLevel = 0; } catch (e3) {}
    return true;
  }
  function fallbackUnsupportedCodec(stream, idx, startPos, autoplay) {
    var sources = (stream && stream.sources) || [];
    if (idx + 1 < sources.length) {
      toast('Формат не поддерживается · пробуем резервный источник');
      S.recovering = false;
      S.levelFallback = -1;
      playSource(stream, idx + 1, startPos, autoplay);
      return;
    }
    fail('Формат не поддерживается телевизором', 'Ни один вариант этого потока не подходит телевизору. Нужен H.264/AAC (MP4 или HLS) — выберите другой источник или озвучку на телефоне.', 'codec_incompatible');
  }
  function playSource(stream, idx, startPos, autoplay) {
    var sources = (stream && stream.sources) || [];
    if (idx >= sources.length) {
      fail('Поток недоступен', 'Ни один источник не открылся на телевизоре. Выберите другую озвучку или источник на телефоне.', 'sources_exhausted');
      return;
    }
    var src = sources[idx] || {};
    var url = absUrl(src.url || '');
    if (!url) { playSource(stream, idx + 1, startPos, autoplay); return; }
    if (window.location.protocol === 'https:' && /^http:\/\//i.test(url)) {
      // HTTPS page cannot load http video (mixed content). Try the next source.
      if (idx + 1 < sources.length) { playSource(stream, idx + 1, startPos, autoplay); return; }
      fail('Источник не HTTPS', 'Страница KADR открыта по HTTPS и не может воспроизвести http-поток (mixed content). Нужен HTTPS-источник (MP4 или HLS).', 'mixed_content');
      return;
    }
    if (isDashStream(stream, url)) {
      // DASH cannot be played here: try the next source, or say so clearly.
      if (idx + 1 < sources.length) { playSource(stream, idx + 1, startPos, autoplay); return; }
      fail('DASH не поддерживается телевизором', 'Телевизор воспроизводит H.264/AAC (MP4) и HLS через прокси KADR. DASH-поток (MPD) не поддерживается — выберите другой источник на телефоне.', 'dash_unsupported');
      return;
    }
    if (isHlsStream(stream, url) && !isProxiedUrl(url) && laterProxiedHls(stream, idx)) {
      // Prefer the proxy source over a direct CDN URL (no CORS in Chrome 47).
      playSource(stream, idx + 1, startPos, autoplay);
      return;
    }
    S.sourceIdx = idx;
    destroyHls();
    S.resetting = true;
    detachMedia();
    S.resetting = false;
    S.pendingStart = -1;
    S.hlsAudio = [];
    S.hlsAudioIndex = -1;
    S.recovering = false;
    S.levelFallback = -1;
    hideEndCard();
    if (/\.m3u8(\?|$)/i.test(url) && /(?:^|[?&])(?:token|sig|expires|ip)=/i.test(url) === false) {
      S.pendingStart = startPos > 0.5 ? startPos : -1;
    }
    if (isHlsStream(stream, url)) {
      var HlsRef = window.Hls;
      if (HlsRef && typeof HlsRef.isSupported === 'function' && HlsRef.isSupported()) {
        S.engine = 'hls.js';
        updateEngineChips();
        var hls;
        try {
          hls = new HlsRef({
            enableWorker: false,
            lowLatencyMode: false,
            backBufferLength: 30,
            maxBufferLength: 40,
            // Chromium 47: Fetch/ReadableStream is not dependable on TV builds.
            // Force the classic XHR loader and keep progressive streaming off.
            progressive: false,
            testBandwidth: false,
            manifestLoadingTimeOut: 15000,
            manifestLoadingMaxRetry: 1,
            levelLoadingTimeOut: 15000,
            fragLoadingTimeOut: 30000,
            fragLoadingMaxRetry: 2,
            startPosition: startPos > 0.5 ? startPos : -1
          });
        } catch (e) {
          fail('HLS недоступен', 'Не удалось запустить hls.js на этом телевизоре.', String(e && e.message ? e.message : e));
          return;
        }
        S.hls = hls;
        hls.on(HlsRef.Events.MANIFEST_PARSED, function () {
          if (S.hls !== hls) return;
          S.hlsLevels = (hls.levels && hls.levels.length) || 0;
          if (!applyCompatibleLevels(hls)) {
            // Every variant needs a codec this TV cannot decode: give the
            // next source in the same stream a chance instead of black video.
            setTimeout(function () {
              if (S.hls !== hls) return;
              fallbackUnsupportedCodec(stream, idx, startPos, autoplay);
            }, 0);
            return;
          }
          syncHlsAudio(hls, false);
          tryPlay(autoplay);
          if (!S.playIntent && S.pauseRequested) { /* explicit pause during load: stay paused */ }
        });
        hls.on(HlsRef.Events.AUDIO_TRACKS_UPDATED, function () {
          if (S.hls !== hls) return;
          syncHlsAudio(hls, false);
        });
        hls.on(HlsRef.Events.AUDIO_TRACK_SWITCHED, function () {
          if (S.hls !== hls) return;
          syncHlsAudio(hls, true);
        });
        hls.on(HlsRef.Events.ERROR, function (evt, data) {
          if (S.hls !== hls || !data) return;
          if (data.details) S.lastHlsError = String(data.details);
          if (!data.fatal) {
            var nt = HlsRef.ErrorTypes || {};
            if (data.type === nt.NETWORK_ERROR) S.hlsNetErrors += 1;
            else if (data.type === nt.MEDIA_ERROR) S.hlsNetErrors += 1;
            return;
          }
          if (!data.fatal) return;
          onHlsFatal(HlsRef, data, stream, idx, startPos, autoplay);
        });
        hls.on(HlsRef.Events.FRAG_BUFFERED, function () {
          if (S.hls !== hls) return;
          S.lastAdvanceAt = (new Date()).getTime();
        });
        try {
          hls.attachMedia(video);
          hls.loadSource(url);
        } catch (e2) {
          fail('HLS недоступен', 'Ошибка запуска потока: ' + String(e2 && e2.message ? e2.message : e2), 'hls_attach');
        }
        return;
      }
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        S.engine = 'native';
        updateEngineChips();
        S.pendingStart = startPos > 0.5 ? startPos : -1;
        video.src = url;
        try { video.load(); } catch (e3) {}
        if (autoplay) tryPlay(true);
        return;
      }
      // No MSE/hls.js and no native HLS: try the next source in the stream.
      if (idx + 1 < sources.length) {
        toast('HLS не поддерживается · пробуем резервный источник');
        playSource(stream, idx + 1, startPos, autoplay);
        return;
      }
      fail('Формат не поддерживается телевизором', 'Телевизор не умеет воспроизводить HLS-потоки. Нужен источник MP4 (H.264/AAC) — выберите его на телефоне.', 'no_hls_support');
      return;
    }
    // native MP4/WebM (H.264/AAC)
    S.engine = 'native';
    updateEngineChips();
    S.pendingStart = startPos > 0.5 ? startPos : -1;
    video.src = url;
    try { video.load(); } catch (e4) {}
    if (autoplay) tryPlay(true);
  }
  function updateEngineChips() {
    text(el.chipEngine, S.engine === 'hls.js' ? 'HLS' : S.engine === 'native' ? 'Встроенный плеер' : '');
    el.chipEngine.style.display = S.engine && S.engine !== 'none' ? 'inline-block' : 'none';
  }
  function isCurrentPlay(token, curLoad) {
    return Boolean(video && S.load && S.load === curLoad && token === S.playAttempt && S.playIntent && S.status !== 'error');
  }
  function clearSoundBlock() {
    if (!S.soundNeedsGesture) return;
    S.soundNeedsGesture = false;
    if (!S.userMuted && video && video.muted) {
      try { video.muted = false; } catch (e) {}
    }
    updateVolumeUi();
  }
  function noteSoundBlockedHint() {
    if (!S.soundNeedsGesture || S.soundHintShown) return;
    S.soundHintShown = true;
    toast('Звук включится после первой кнопки на пульте ТВ');
  }
  function onMutedPlayFailed(token, curLoad, err) {
    if (!isCurrentPlay(token, curLoad)) return;
    var name = err && err.name ? String(err.name) : '';
    if (name === 'AbortError') return;
    // Even muted autoplay was refused (or the source cannot play). Do not
    // loop and do not show a blocking prompt: leave the picture paused quietly,
    // the first gesture on the TV retries playback because playIntent stays set.
    setStatus('paused', true);
    showOsd(true);
  }
  function startMutedFallback(token, curLoad) {
    if (!isCurrentPlay(token, curLoad)) return;
    // Local-only browser workaround: video.muted = true is NOT a user mute and
    // is not reported to the phone as such (see reportState).
    S.soundNeedsGesture = true;
    try { video.muted = true; } catch (e) {}
    updateVolumeUi();
    var mutedToken = ++S.playAttempt;
    var p = null;
    var threw = false;
    try { p = video.play(); } catch (e2) { threw = true; }
    if (threw) { onMutedPlayFailed(mutedToken, curLoad, e2); return; }
    if (p && typeof p.then === 'function') {
      p.then(function () {
        if (!isCurrentPlay(mutedToken, curLoad)) return;
        hideCover();
        noteSoundBlockedHint();
      }, function (err) { onMutedPlayFailed(mutedToken, curLoad, err); });
    } else {
      // Chromium 47: play() returns undefined and a refused play stays paused.
      setTimeout(function () {
        if (!isCurrentPlay(mutedToken, curLoad)) return;
        if (video.paused && !video.ended) { onMutedPlayFailed(mutedToken, curLoad, null); return; }
        hideCover();
        noteSoundBlockedHint();
      }, 600);
    }
  }
  function onPlayRejected(token, curLoad, err) {
    if (!isCurrentPlay(token, curLoad)) return;
    var name = err && err.name ? String(err.name) : '';
    // AbortError = pause()/new load interrupted this play request. It is not
    // an autoplay block; the newer attempt or the user pause owns the state.
    if (name === 'AbortError') return;
    if (S.soundNeedsGesture) { onMutedPlayFailed(token, curLoad, err); return; }
    // e.g. NotAllowedError (autoplay policy with sound): never pause or block
    // on a prompt, start the same stream muted right away.
    startMutedFallback(token, curLoad);
  }
  function tryPlay(autoplay) {
    if (!autoplay || !video) return;
    // The viewer paused on the phone while the stream was still loading:
    // fragment/manifest events must not override that explicit pause.
    if (S.pauseRequested) return;
    var curLoad = S.load;
    S.playIntent = true;
    if (!S.stallTimer) startWatchdog();
    // Every request gets a token: late rejections from a previous source,
    // seek or pause must not change the state of the current attempt.
    var token = ++S.playAttempt;
    var p = null;
    try { p = video.play(); } catch (e) { onPlayRejected(token, curLoad, e); return; }
    if (p && typeof p.then === 'function') {
      p.then(function () {
        if (!isCurrentPlay(token, curLoad)) return;
        hideCover();
      }, function (err) { onPlayRejected(token, curLoad, err); });
    } else {
      // Chromium 47: video.play() returns undefined. A refused autoplay with
      // sound is a silent no-op (paused stays true): fall back to muted play.
      setTimeout(function () {
        if (!isCurrentPlay(token, curLoad)) return;
        if (video.paused && !video.ended) { onPlayRejected(token, curLoad, null); return; }
        hideCover();
      }, 450);
    }
  }
  function onUserGesture() {
    if (!video || !S.load || !S.soundNeedsGesture) return;
    // Only lift the local sound workaround. Never cancel the event: the normal
    // remote/OSD handlers must still receive it.
    S.soundNeedsGesture = false;
    if (!S.userMuted) {
      try { video.muted = false; } catch (e) {}
    }
    updateVolumeUi();
    if (video.paused && !video.ended && S.playIntent && S.status !== 'error' && !S.pauseRequested) tryPlay(true);
    reportState(true);
  }
  function onHlsFatal(HlsRef, data, stream, idx, startPos, autoplay) {
    var types = HlsRef.ErrorTypes || {};
    var details = String(data.details || '');
    var isMedia = data.type === types.MEDIA_ERROR;
    var isNetwork = data.type === types.NETWORK_ERROR;
    if (isMedia && !S.recovering) {
      S.recovering = true;
      try { S.hls.recoverMediaError(); return; } catch (e) {}
    }
    // A second media error after recovery: on weak decoders the chosen HLS
    // variant itself may be too heavy. Try a lower compatible variant of the
    // same stream before giving up on this source.
    if (isMedia && S.hls && S.hls.levels && S.hls.levels.length > 1) {
      var curLevel = typeof S.hls.currentLevel === 'number' && S.hls.currentLevel >= 0 ? S.hls.currentLevel : S.hls.levels.length - 1;
      var lowerLevel = -1;
      for (var li = 0; li < curLevel && li < S.hls.levels.length; li++) {
        if (li !== S.levelFallback && isLevelCompatible(S.hls.levels[li])) { lowerLevel = li; break; }
      }
      if (lowerLevel >= 0) {
        S.levelFallback = lowerLevel;
        S.recovering = false;
        var switched = false;
        try { S.hls.currentLevel = lowerLevel; S.hls.startLevel = lowerLevel; switched = true; } catch (e2) {}
        if (switched) {
          toast('Понижаем качество потока');
          tryPlay(autoplay);
          return;
        }
      }
    }
    var resumable = startPos > 0.5 ? startPos : (isFiniteNumber(video.currentTime) && video.currentTime > 1 ? video.currentTime : 0);
    if (idx + 1 < ((stream.sources || []).length)) {
      S.recovering = false;
      toast(idx === 0 ? 'Источник недоступен · резервный канал' : 'Резервный источник недоступен');
      S.lastHlsError = String(data.details || S.lastHlsError);
      playSource(stream, idx + 1, resumable, autoplay);
      return;
    }
    if (details === 'manifestParsingError' || details === 'levelParsingError') {
      fail('Поток не открылся', 'Провайдер вернул нечитаемый плейлист. Выберите другой источник или озвучку на телефоне.', details);
    } else if (isMedia) {
      fail('Формат не поддерживается телевизором', 'Телевизор воспроизводит H.264/AAC (MP4 и HLS). HEVC (H.265), MKV, AC3 и DTS не поддерживаются — выберите другой источник на телефоне.', details);
    } else if (isNetwork || details === 'manifestLoadError' || details === 'levelLoadError') {
      fail('Поток недоступен', 'Телевизор не смог загрузить видео. Проверьте интернет на ТВ или выберите другой источник на телефоне.', details);
    } else {
      fail('Ошибка воспроизведения', 'Поток не открылся на телевизоре. Выберите другой источник на телефоне.', details);
    }
  }
  function onVideoError() {
    if (!S.load || !S.currentStream || S.hls) return;
    var err = video.error;
    var code = err ? err.code : 0;
    if (code === 1) return;
    var stream = S.currentStream;
    var idx = S.sourceIdx;
    var sources = stream.sources || [];
    if (idx + 1 < sources.length) {
      toast('Источник недоступен · резервный канал');
      playSource(stream, idx + 1, isFiniteNumber(video.currentTime) ? video.currentTime : 0, true);
      return;
    }
    if (code === 4) {
      // Chrome reports a dead link (HTTP 403/404) as MEDIA_ERR_SRC_NOT_SUPPORTED
      // too, the same code as an unsupported codec. Probe the URL once so the
      // viewer does not see "unsupported format" for a network/HTTP failure.
      var msg = String((err && err.message) || '').toLowerCase();
      if (/40[0-9]|50[0-9]|not found|forbidden|unavailable|network|failed to (fetch|load)/.test(msg)) {
        fail('Источник недоступен', 'Не удалось загрузить поток. Проверьте соединение или выберите другой источник на телефоне.', 'MEDIA_ERR_HTTP');
        return;
      }
      var probeUrl = absUrl((sources[idx] && sources[idx].url) || '');
      if (probeUrl && typeof window.fetch === 'function') {
        var probeSeq = ++S.errProbe;
        setStatus('loading', true);
        // Plain GET without custom headers: a CORS-simple request, no preflight.
        window.fetch(probeUrl).then(function (res) {
          if (probeSeq !== S.errProbe || S.status === 'error') return;
          if (res && res.status >= 400) {
            fail('Источник недоступен', 'Не удалось загрузить поток (HTTP ' + res.status + '). Проверьте соединение или выберите другой источник на телефоне.', 'HTTP_' + res.status);
          } else {
            fail('Формат не поддерживается телевизором', 'Телевизор воспроизводит H.264/AAC (MP4 и HLS). HEVC (H.265), MKV, AC3 и DTS не поддерживаются — выберите другой источник на телефоне.', 'MEDIA_ERR_4');
          }
        }, function () {
          if (probeSeq !== S.errProbe || S.status === 'error') return;
          fail('Источник недоступен', 'Не удалось загрузить поток. Проверьте соединение (или CORS источника) и выберите другой источник на телефоне.', 'MEDIA_ERR_NETWORK');
        });
        return;
      }
      fail('Формат не поддерживается телевизором', 'Телевизор воспроизводит H.264/AAC (MP4 и HLS). HEVC (H.265), MKV, AC3 и DTS не поддерживаются — выберите другой источник на телефоне.', 'MEDIA_ERR_4');
    } else if (code === 3) {
      fail('Ошибка сети', 'Не удалось загрузить видео. Проверьте соединение или выберите другой источник на телефоне.', 'MEDIA_ERR_NETWORK');
    } else {
      fail('Ошибка воспроизведения', 'Поток не открылся на телевизоре. Выберите другой источник на телефоне.', 'MEDIA_ERR_' + code);
    }
  }
  function fail(title, message, detail) {
    S.errorText = title + ': ' + message;
    S.playIntent = false;
    clearWatchdog();
    stopAutoNext();
    destroyHls();
    hideCover();
    try { video.pause(); } catch (e) {}
    setStatus('error', false);
    setSpin(false);
    text(el.errTitle, title);
    text(el.errMsg, message);
    text(el.errHint, 'Откройте пульт на телефоне и выберите другую озвучку, источник или серию.');
    text(el.errDetail, detail ? 'код: ' + detail : '');
    el.errDetail.style.display = detail ? 'block' : 'none';
    toggleClass(el.err, 'is-hidden', false);
    reportState(true);
  }
  function hideError() { toggleClass(el.err, 'is-hidden', true); }
  function showCover(withPoster) {
    toggleClass(el.cover, 'is-hidden', !withPoster);
  }
  function hideCover() { toggleClass(el.cover, 'is-hidden', true); }
  function showEndCard(title, nextText, kicker) {
    text(el.endKicker, kicker || 'KADR · показ завершён');
    text(el.endTitle, title || 'Титры');
    text(el.endNext, nextText || '');
    toggleClass(el.endCard, 'is-hidden', false);
  }
  function hideEndCard() { toggleClass(el.endCard, 'is-hidden', true); }

  /* ------------------------------ состояние ------------------------------ */
  function setSpin(on) {
    toggleClass(el.spinner, 'is-on', Boolean(on));
    if (on) text(el.spinnerText, S.status === 'loading' ? 'Загрузка' : 'Буферизация');
  }
  function setStatus(status, forceReport) {
    S.status = status;
    text(el.chipStatus, STATUS_LABEL[status] || status);
    toggleClass(el.chipStatus, 'is-live', status === 'playing');
    toggleClass(el.chipStatus, 'is-gold', status === 'paused' || status === 'buffering' || status === 'loading');
    var spinning = status === 'loading' || (status === 'buffering' && !(video && video.paused));
    setSpin(spinning);
    if (status === 'playing' || status === 'idle') { hideOsd(); } else if (S.load) { showOsd(true); }
    if (forceReport) reportState(true);
  }
  function reportState(force) {
    if (!S.wsOpen || !S.ws) return;
    var now = (new Date()).getTime();
    if (!force && now - S.lastReport < REPORT_MIN_MS) return;
    S.lastReport = now;
    var dur = isFiniteNumber(video.duration) && video.duration > 0 ? video.duration : (S.duration || 0);
    var pos = isFiniteNumber(video.currentTime) ? video.currentTime : (S.position || 0);
    if (pos < 0.5 && S.pendingResumeStart > 0.5 && (!video || video.currentTime < 0.5)) pos = S.pendingResumeStart;
    var tracks = [];
    for (var i = 0; i < S.audioTracks.length && i < 32; i++) {
      var t = S.audioTracks[i] || {};
      tracks.push({ label: String(t.label || ('Дорожка ' + (i + 1))).slice(0, 80), lang: String(t.lang || '').slice(0, 16) });
    }
    // Short diagnostics line for the phone: engine, readiness, buffer, decoded
    // frames, hls error counters. Sent only when the TV is genuinely stuck (no
    // progress for >4s); a healthy slow start leaves the error field empty.
    var diag = '';
    if ((S.status === 'loading' || S.status === 'buffering') && S.lastAdvanceAt && (now - S.lastAdvanceAt > 4000)) {
      var bufSec = 0;
      try { if (video.buffered && video.buffered.length) bufSec = Math.round((video.buffered.end(video.buffered.length - 1) - (isFiniteNumber(video.currentTime) ? video.currentTime : 0)) * 10) / 10; } catch (e) {}
      var q = (video && typeof video.getVideoPlaybackQuality === 'function') ? video.getVideoPlaybackQuality() : null;
      var df = q && isFiniteNumber(q.totalVideoFrames) ? q.totalVideoFrames : -1;
      var rs = video && isFiniteNumber(video.readyState) ? video.readyState : 0;
      diag = ' tv-diag[engine=' + S.engine + ' rs=' + rs + ' buf=' + bufSec + 's frames=' + df + ' levels=' + S.hlsLevels + ' hls=' + (S.lastHlsError || '-') + ']';
    }
    wsSend({
      type: 'state',
      status: S.status,
      position: Math.round(pos * 1000) / 1000,
      duration: Math.round(dur * 1000) / 1000,
      playing: Boolean(video && !video.paused && !video.ended),
      volume: Math.round((video ? video.volume : 1) * 100) / 100,
      // The local muted fallback is hidden from the phone: it is a browser
      // workaround, not the viewer's mute choice. An explicit mute still wins.
      muted: Boolean(video && video.muted && !(S.soundNeedsGesture && !S.userMuted)),
      engine: S.engine || 'none',
      load_seq: S.loadSeq || 0,
      error: S.errorText ? S.errorText.slice(0, 300) : null,
      diag: diag ? diag.trim().slice(0, 160) : null,
      audio_tracks: tracks,
      audio_index: typeof S.audioIndex === 'number' ? S.audioIndex : -1
    });
  }

  /* ------------------------------ таймлайн, OSD, громкость ------------------------------ */
  function updateTimeline() {
    var dur = S.duration || 0;
    var pos = S.position || 0;
    var ratio = dur > 0 ? clamp(pos / dur, 0, 1) : 0;
    if (el.fill) el.fill.style.width = (ratio * 100) + '%';
    if (el.knob) el.knob.style.left = (ratio * 100) + '%';
    var buf = ratio;
    try {
      if (video.buffered && video.buffered.length && dur > 0 && video.readyState > 0) {
        var end = video.buffered.end(video.buffered.length - 1);
        buf = clamp(end / dur, 0, 1);
      }
    } catch (e) {}
    if (el.buf) el.buf.style.width = (Math.max(ratio, buf) * 100) + '%';
    text(el.timeNow, fmtTime(pos));
    text(el.timeDur, dur > 0 ? fmtTime(dur) : '—');
    text(el.timeLeft, S.sourceLabel || '');
  }
  function updateVolumeUi() {
    var v = video ? video.volume : 1;
    var m = video ? video.muted : false;
    // passive mode: no on-screen volume widgets
  }
  // Passive HUD: the TV only shows title, state and progress. Every action is on the phone.
  function showOsd() {
    if (!S.load) return;
    toggleClass(el.osd, 'is-visible', S.status !== 'playing');
    toggleClass(el.osd, 'is-buffering', S.status === 'buffering' || S.status === 'loading');
    toggleClass(el.osd, 'is-paused', S.status === 'paused');
    toggleClass(el.osd, 'is-ended', S.status === 'ended');
  }
  function hideOsd() {
    toggleClass(el.osd, 'is-visible', false);
    toggleClass(el.osd, 'is-buffering', false);
    toggleClass(el.osd, 'is-paused', false);
    toggleClass(el.osd, 'is-ended', false);
  }
  function hideToast() {
    if (S.toastTimer) { clearTimeout(S.toastTimer); S.toastTimer = null; }
    toggleClass(el.toast, 'is-on', false);
  }
  function toast(msg) {
    if (S.load && S.status === 'playing') return;
    text(el.toast, msg);
    toggleClass(el.toast, 'is-on', true);
    if (S.toastTimer) clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () { toggleClass(el.toast, 'is-on', false); }, 2300);
  }
  function showBanner(msg, ok) {
    text(el.bannerText, msg);
    el.bannerDot.className = 'tv-dot ' + (ok ? 'is-ok' : 'is-bad');
    toggleClass(el.banner, 'is-ok', Boolean(ok));
    toggleClass(el.banner, 'is-on', true);
  }
  function hideBanner() {
    toggleClass(el.banner, 'is-on', false);
    if (S.bannerTimer) { clearTimeout(S.bannerTimer); S.bannerTimer = null; }
  }

  /* ------------------------------ управление воспроизведением ------------------------------ */
  function togglePlay() {
    if (!S.load || S.status === 'error') return;
    if (video.ended || S.status === 'ended') { restart(); return; }
    if (video.paused) { S.pauseRequested = false; S.playIntent = true; startWatchdog(); tryPlay(true); } else pauseVideo();
  }
  function resume() {
    if (!S.load || S.status === 'error') return;
    if (video.ended || S.status === 'ended') { restart(); return; }
    S.pauseRequested = false;
    S.playIntent = true;
    startWatchdog();
    tryPlay(true);
  }
  function pauseVideo() {
    if (!S.load) return;
    S.playIntent = false;
    S.pauseRequested = true;
    clearWatchdog();
    S.playAttempt += 1;
    if (!video.paused) { video.pause(); return; }
    // Paused before the pending play() even started (loading/buffering):
    // no 'pause' event will arrive, so reflect it here explicitly.
    if (S.status !== 'paused' && S.status !== 'error' && S.status !== 'ended' && S.status !== 'idle') {
      S.position = isFiniteNumber(video.currentTime) ? video.currentTime : (S.position || 0);
      if (S.position < 0.5 && S.pendingResumeStart > 0.5) S.position = S.pendingResumeStart;
      setStatus('paused', true);
      showOsd(true);
    }
  }
  function restart() {
    hideEndCard();
    stopAutoNext();
    S.pauseRequested = false;
    try { video.currentTime = 0; } catch (e) {}
    S.playIntent = true;
    startWatchdog();
    tryPlay(true);
  }
  function seekTo(target) {
    if (!S.load || S.status === 'error') return;
    var dur = isFiniteNumber(video.duration) && video.duration > 0 ? video.duration : S.duration;
    if (!isFiniteNumber(target)) return;
    if (target < 0) target = 0;
    if (dur > 0 && target > dur) target = dur;
    var pos = target;
    // A seek after the end card (rewind) must cancel the auto-next countdown.
    stopAutoNext();
    try { video.currentTime = pos; } catch (e) {}
    S.position = pos;
    if (video.ended) S.status = video.paused ? 'paused' : 'playing';
    hideEndCard();
    updateTimeline();
    toast('Перемотка · ' + fmtTime(pos) + (dur > 0 ? ' / ' + fmtTime(dur) : ''));
    if (S.status !== 'paused') showOsd(false);
    reportState(true);
  }
  function seekBy(delta) {
    if (!S.load || S.status === 'error') return;
    seekTo((isFiniteNumber(video.currentTime) ? video.currentTime : 0) + delta);
  }
  function setVolume(v) {
    if (!video) return;
    v = clamp(Number(v), 0, 1);
    if (!isFinite(v)) return;
    video.volume = v;
    if (v > 0) {
      S.userMuted = false;
      // While the local fallback is active stay muted until a real gesture.
      if (video.muted && !S.soundNeedsGesture) video.muted = false;
    }
    updateVolumeUi();
    toast('Громкость ' + Math.round(v * 100) + '%');
  }
  function adjustVolume(delta) {
    if (!video) return;
    // Called from TV remote keys: a real user gesture lifts the local block.
    S.soundNeedsGesture = false;
    if (video.muted) { video.muted = false; S.userMuted = false; }
    setVolume((isFiniteNumber(video.volume) ? video.volume : 1) + delta);
  }
  function stopPlayback() {
    if (!S.load) return;
    stopAutoNext();
    clearWatchdog();
    S.playIntent = false;
    S.pauseRequested = true;
    destroyHls();
    S.resetting = true;
    detachMedia();
    S.resetting = false;
    resetPlayer();
    showWait();
    renderWaitStatus();
    wsSend({ type: 'state', status: 'idle', position: 0, duration: 0, playing: false, volume: isFiniteNumber(video.volume) ? video.volume : 1, muted: Boolean(video.muted), engine: 'none', error: null, audio_tracks: [], audio_index: -1 });
    S.loadSeq = 0;
  }
  function resetPlayer() {
    stopAutoNext();
    clearWatchdog();
    S.playIntent = false;
    destroyHls();
    clearSoundBlock();
    S.resetting = true;
    detachMedia();
    S.resetting = false;
    S.load = null;
    S.episodes = [];
    S.entryIndex = -1;
    S.currentStream = null;
    S.currentItem = null;
    S.resumeAt = -1;
    S.pendingStart = -1;
    S.status = 'idle';
    S.loadSeq = 0;
    S.duration = 0;
    S.position = 0;
    S.errorText = '';
    S.engine = 'none';
    S.recovering = false;
    S.levelFallback = -1;
    S.audioTracks = [];
    S.audioIndex = -1;
    S.hlsAudio = [];
    S.hlsAudioIndex = -1;
    S.lastEpisodeReport = '';
    S.pendingResumeStart = 0;
    S.pauseRequested = false;
    hideError();
    hideEndCard();
    hideCover();
    hideToast();
    setSpin(false);
    hideOsd();
  }

  /* ------------------------------ серии ------------------------------ */
  function findCurrentEpisodeIndex() {
    if (S.entryIndex >= 0) return S.entryIndex;
    var item = (S.load && S.load.item) || {};
    for (var i = 0; i < S.episodes.length; i++) {
      var ep = S.episodes[i] || {};
      if (item.season != null && ep.season === item.season && item.episode != null && ep.episode === item.episode) return i;
    }
    return -1;
  }
  function hasStream(entry) {
    return Boolean(entry && entry.stream && entry.stream.sources && entry.stream.sources.length);
  }
  function findNextWithStream(dir) {
    var cur = findCurrentEpisodeIndex();
    if (cur < 0) return -1;
    var i = cur + dir;
    for (; i >= 0 && i < S.episodes.length; i += dir) {
      if (hasStream(S.episodes[i])) return i;
    }
    return -1;
  }
  function requestFromPhone(kind, extra, msg) {
    var frame = { type: 'request', request: kind };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) frame[k] = extra[k];
    if (wsSend(frame)) toast(msg || 'Запрос отправлен на телефон');
    else toast('Нет связи с телефоном');
  }
  function playEpisodeEntry(i) {
    var entry = S.episodes[i];
    if (!hasStream(entry)) {
      requestFromPhone('episode', { index: i, season: entry ? entry.season : null, episode: entry ? entry.episode : null }, 'Эта серия откроется с телефона');
      return;
    }
    stopAutoNext();
    var item = copyItemForEpisode(entry);
    text(el.osdTitle, item.title);
    text(el.osdSub, buildOsdSub(item));
    wsSend({ type: 'episode', season: entry.season == null ? null : entry.season, episode: entry.episode == null ? null : entry.episode, title: entry.title || '', subtitle: seasonEpLabel(entry) });
    startStream(entry.stream, item, i);
  }
  function goRelative(dir) {
    if (!S.load) return;
    if (S.status === 'ended' && dir > 0 && S.autoNextIndex >= 0) { playAutoNext(); return; }
    var next = findNextWithStream(dir);
    if (next >= 0) { playEpisodeEntry(next); return; }
    requestFromPhone(dir > 0 ? 'next' : 'prev', null, dir > 0 ? 'Следующая серия — на телефоне' : 'Предыдущая серия — на телефоне');
  }
  function playEpisodeIndex(index) {
    index = Number(index);
    if (!isFinite(index) || Math.floor(index) !== index || index < 0 || index >= S.episodes.length) return false;
    var entry = S.episodes[index] || {};
    if (hasStream(entry)) {
      // Queued/replayed phone commands for the episode already on screen are
      // idempotent: keep playback position, do not restart the stream.
      if (index === findCurrentEpisodeIndex() && index === S.entryIndex && S.status !== 'error' && S.status !== 'ended') {
        toast('Эта серия уже идёт');
        reportState(true);
        return true;
      }
      playEpisodeEntry(index);
      return true;
    }
    requestFromPhone('episode', { index: index, season: entry.season == null ? null : entry.season, episode: entry.episode == null ? null : entry.episode }, 'Эта серия откроется с телефона');
    return true;
  }
  function goEpisode(season, episode, delta, index) {
    if (!S.load) return;
    // The phone sends the absolute index into load.episodes; prefer it when
    // present. Older remotes only send season/episode or a relative delta.
    if (index !== undefined && index !== null && index !== '') {
      if (playEpisodeIndex(index)) return;
    }
    if (delta) {
      // Navigate in list order first: this correctly handles cross-season
      // transitions, skipped episode numbers and entries without streams.
      if (Math.abs(delta) === 1) {
        var adjacent = findNextWithStream(delta);
        if (adjacent >= 0) { playEpisodeEntry(adjacent); return; }
      } else {
        var curIdx = findCurrentEpisodeIndex();
        if (curIdx >= 0) {
          var step = delta > 0 ? 1 : -1;
          for (var ti = curIdx + delta; ti >= 0 && ti < S.episodes.length; ti += step) {
            if (hasStream(S.episodes[ti])) { playEpisodeEntry(ti); return; }
          }
        }
      }
      // No locally playable entry in that direction: ask the phone for the
      // numeric target (works even if the local list is incomplete).
      var cur = findCurrentEpisodeIndex();
      var curEp = cur >= 0 ? (S.episodes[cur] || {}) : ((S.load.item && S.load.item.episode != null) ? S.load.item : {});
      var targetEp = (curEp.episode != null ? curEp.episode : 0) + delta;
      var targetSeason = season != null ? season : curEp.season;
      var targetIndex = -1;
      for (var i = 0; i < S.episodes.length; i++) {
        var e = S.episodes[i] || {};
        if (e.episode === targetEp && (targetSeason == null || e.season === targetSeason)) {
          targetIndex = i;
          if (hasStream(e)) { playEpisodeEntry(i); return; }
          break;
        }
      }
      requestFromPhone('episode', { season: targetSeason, episode: targetEp, delta: delta, index: targetIndex >= 0 ? targetIndex : null }, 'Серия откроется через телефон');
      return;
    }
    for (var j = 0; j < S.episodes.length; j++) {
      var ep = S.episodes[j] || {};
      if (ep.episode === episode && (season == null || ep.season === season)) {
        if (hasStream(ep)) {
          if (j === findCurrentEpisodeIndex() && j === S.entryIndex && S.status !== 'error' && S.status !== 'ended') {
            toast('Эта серия уже идёт');
            reportState(true);
            return;
          }
          playEpisodeEntry(j);
          return;
        }
        requestFromPhone('episode', { index: j, season: season, episode: episode }, 'Эта серия откроется с телефона');
        return;
      }
    }
    requestFromPhone('episode', { season: season, episode: episode }, 'Серия откроется через телефон');
  }
  function stopAutoNext() {
    if (S.autoNextTimer) { clearInterval(S.autoNextTimer); S.autoNextTimer = null; }
    S.autoNextIndex = -1;
    S.autoNextLeft = 0;
  }
  function startAutoNext(i) {
    stopAutoNext();
    S.autoNextIndex = i;
    S.autoNextLeft = AUTONEXT_SECONDS;
    var entry = S.episodes[i] || {};
    var label = [seasonEpLabel(entry), entry.title || ''].filter(function (x) { return Boolean(x); }).join(' · ') || 'следующая серия';
    var render = function () {
      showEndCard((S.load && S.load.item && S.load.item.title) || 'Титры', 'Следующая серия: ' + label + ' · через ' + S.autoNextLeft + ' с', 'KADR · серия завершена');
    };
    render();
    S.autoNextTimer = setInterval(function () {
      S.autoNextLeft -= 1;
      if (S.autoNextLeft <= 0) { playAutoNext(); return; }
      render();
    }, 1000);
  }
  function playAutoNext() {
    var i = S.autoNextIndex;
    stopAutoNext();
    hideEndCard();
    if (i >= 0 && i < S.episodes.length) playEpisodeEntry(i);
  }
  function onEnded() {
    if (!S.load) return;
    clearWatchdog();
    S.playIntent = false;
    S.position = S.duration || S.position;
    if (S.status !== 'ended') { setStatus('ended', true); }
    var next = findNextWithStream(1);
    if (next >= 0) {
      startAutoNext(next);
    } else {
      var item = S.currentItem || S.load.item || {};
      var isSeries = (S.load.item && String(S.load.item.kind || '').toLowerCase() === 'series') || (S.load.episodes && S.load.episodes.length > 0);
      showEndCard(item.title || 'Титры', isSeries ? 'Следующая серия — на телефоне' : 'Ждём выбора на телефоне', isSeries ? 'KADR · серия завершена' : 'KADR · показ завершён');
      wsSend({ type: 'request', request: 'next' });
    }
  }

  /* ------------------------------ звуковые дорожки ------------------------------ */
  function syncHlsAudio(hls, userSwitch) {
    var tracks = (hls && hls.audioTracks) || [];
    var out = [];
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i] || {};
      out.push({ index: i, label: t.name || t.lang || ('Дорожка ' + (i + 1)), lang: t.lang || '' });
    }
    S.hlsAudio = out;
    S.hlsAudioIndex = typeof hls.audioTrack === 'number' ? hls.audioTrack : -1;
    if (out.length) {
      S.audioTracks = out;
      S.audioIndex = S.hlsAudioIndex;
    }
    if (userSwitch && out.length && S.audioIndex >= 0 && out[S.audioIndex]) toast('Звук: ' + out[S.audioIndex].label);
    reportState(true);
  }
  function setAudioTrack(index) {
    index = Number(index);
    if (!isFinite(index) || index < 0) return;
    if (S.hls && S.hls.audioTracks && S.hls.audioTracks.length > index) {
      try { S.hls.audioTrack = index; } catch (e) {}
      syncHlsAudio(S.hls, true);
      return;
    }
    if (S.audioTracks.length > index) {
      // This track is advertised by the provider but the current stream has no
      // switchable audio track: be honest and allow the phone to restore the
      // real active track instead of pretending the switch succeeded.
      toast('Озвучка «' + S.audioTracks[index].label + '» — выберите источник на телефоне');
      reportState(true);
    }
  }

  /* ------------------------------ команды с телефона ------------------------------ */
  function handleCommand(frame) {
    var cmd = frame.command;
    if (!cmd) return;
    if (cmd === 'stop') {
      // «Стоп» на телефоне: остановить воспроизведение и вернуться на экран ожидания
      stopPlayback();
      return;
    }
    if (!S.load) return;
    if (S.status === 'error' && cmd !== 'play' && cmd !== 'pause' && cmd !== 'toggle' && cmd !== 'seek' && cmd !== 'seek_by' && cmd !== 'stop') return;
    if (cmd === 'play') resume();
    else if (cmd === 'pause') pauseVideo();
    else if (cmd === 'toggle') togglePlay();
    else if (cmd === 'seek') seekTo(Number(frame.position));
    else if (cmd === 'seek_by') seekBy(Number(frame.delta));
    else if (cmd === 'volume') { setVolume(Number(frame.volume)); reportState(true); }
    else if (cmd === 'mute') {
      S.userMuted = Boolean(frame.muted);
      // Phone unmute during the local fallback only clears the intent; the
      // actual unmute happens on the first gesture on the TV.
      if (!S.soundNeedsGesture || S.userMuted) video.muted = S.userMuted;
      updateVolumeUi();
      reportState(true);
    }
    else if (cmd === 'next_episode') {
      // The phone may target an absolute list index, concrete season/episode
      // or a relative delta.
      if (frame.index != null || frame.season != null || frame.episode != null || frame.delta != null) {
        goEpisode(frame.season == null || frame.season === '' ? null : Number(frame.season), frame.episode == null || frame.episode === '' ? null : Number(frame.episode), Number(frame.delta) || 0, frame.index);
      } else {
        goRelative(1);
      }
    }
    else if (cmd === 'next') goRelative(1);
    else if (cmd === 'prev') goRelative(-1);
    else if (cmd === 'episode') goEpisode(frame.season == null || frame.season === '' ? null : Number(frame.season), frame.episode == null || frame.episode === '' ? null : Number(frame.episode), Number(frame.delta) || 0, frame.index);
    else if (cmd === 'audio') setAudioTrack(frame.index);
  }
  /* ------------------------------ привязка событий ------------------------------ */
  function cacheEls() {
    el.wait = $('screen-wait');
    el.player = $('screen-player');
    el.url = $('tvUrl');
    el.waitCenter = $('tvWaitCenter');
    el.code = $('tvCode');
    el.connectedBy = $('tvConnectedBy');
    el.connectedCode = $('tvConnectedCode');
    el.waitDot = $('tvWaitDot');
    el.waitText = $('tvWaitText');
    el.quickCard = $('tvQuickCard');
    el.quickQr = $('tvQuickQr');
    el.quickUrl = $('tvQuickUrl');
    el.video = $('tvVideo');
    el.cover = $('tvCover');
    el.coverBg = $('tvCoverBg');
    el.err = $('tvError');
    el.errTitle = $('tvErrorTitle');
    el.errMsg = $('tvErrorMsg');
    el.errHint = $('tvErrorHint');
    el.errDetail = $('tvErrorDetail');
    el.endCard = $('tvEndCard');
    el.endKicker = $('tvEndKicker');
    el.endTitle = $('tvEndTitle');
    el.endNext = $('tvEndNext');
    el.spinner = $('tvSpinner');
    el.spinnerText = $('tvSpinnerText');
    el.osd = $('tvOsd');
    el.osdTitle = $('tvOsdTitle');
    el.osdSub = $('tvOsdSub');
    el.chipStatus = $('tvChipStatus');
    el.chipEngine = $('tvChipEngine');
    el.buf = $('tvBuf');
    el.fill = $('tvFill');
    el.knob = $('tvKnob');
    el.timeNow = $('tvTimeNow');
    el.timeDur = $('tvTimeDur');
    el.timeLeft = $('tvTimeLeft');
    el.toast = $('tvToast');
    el.banner = $('tvBanner');
    el.bannerDot = $('tvBannerDot');
    el.bannerText = $('tvBannerText');
    video = el.video;
  }
  function bindUi() {
    // Passive player: only the phone controls playback. The single remaining
    // TV-page button is the manual pairing-code reveal on the waiting screen.
    var codeReveal = $('tvCodeReveal');
    if (codeReveal) codeReveal.addEventListener('click', function () { togglePairingCode(); });
    video.addEventListener('loadedmetadata', function () {
      if (!S.load) return;
      if (S.pendingStart > 0.5) {
        var target = S.pendingStart;
        S.pendingStart = -1;
        var dur = isFiniteNumber(video.duration) ? video.duration : 0;
        try { video.currentTime = dur > 0 ? Math.min(target, Math.max(0, dur - 1)) : target; } catch (e) {}
      }
      if (isFiniteNumber(video.duration) && video.duration > 0) S.duration = video.duration;
      updateTimeline();
      reportState(true);
    });
    video.addEventListener('durationchange', function () {
      if (!S.load) return;
      if (isFiniteNumber(video.duration) && video.duration > 0) { S.duration = video.duration; updateTimeline(); }
    });
    video.addEventListener('timeupdate', function () {
      if (!S.load) return;
      S.position = isFiniteNumber(video.currentTime) ? video.currentTime : 0;
      if (isFiniteNumber(video.duration) && video.duration > 0) S.duration = video.duration;
      updateTimeline();
      if (!video.paused) reportState(false);
    });
    video.addEventListener('play', function () {
      if (!S.load || S.resetting) return;
      S.pauseRequested = false;
      S.playIntent = true;
      hideCover();
      hideEndCard();
      if (S.status !== 'buffering' && S.status !== 'error') setStatus('playing', false);
      showOsd(false);
      reportState(true);
    });
    video.addEventListener('playing', function () {
      if (!S.load || S.resetting) return;
      hideCover();
      setStatus('playing', false);
      if (S.soundNeedsGesture) noteSoundBlockedHint();
      reportState(true);
    });
    video.addEventListener('pause', function () {
      if (!S.load || S.resetting || S.status === 'error') return;
      if (video.ended) return;
      S.playIntent = false;
      S.playAttempt += 1;
      clearWatchdog();
      setStatus('paused', false);
      showOsd(true);
      reportState(true);
    });
    video.addEventListener('waiting', function () {
      if (!S.load || S.resetting || S.status === 'error') return;
      if (video.paused) return;
      S.lastAdvanceAt = (new Date()).getTime();
      setStatus('buffering', false);
      reportState(true);
    });
    video.addEventListener('seeking', function () {
      if (!S.load || S.resetting) return;
      showOsd(false);
    });
    video.addEventListener('seeked', function () {
      if (!S.load || S.resetting) return;
      S.position = video.currentTime || 0;
      if (S.position > 0.5) S.pendingResumeStart = 0;
      updateTimeline();
      reportState(true);
    });
    video.addEventListener('ended', function () {
      if (!S.load || S.resetting) return;
      onEnded();
    });
    video.addEventListener('volumechange', function () {
      if (!S.load) return;
      updateVolumeUi();
      reportState(true);
    });
    video.addEventListener('error', function () {
      if (!S.load || S.resetting) return;
      onVideoError();
    });

    // First real user input on the TV lifts the local autoplay workaround.
    // Boolean capture arg is ES5/Chromium 47 compatible. Passive listeners are
    // deliberately NOT used; these handlers never call preventDefault anyway.
    document.addEventListener('pointerdown', onUserGesture, false);
    document.addEventListener('mousedown', onUserGesture, false);
    document.addEventListener('touchstart', onUserGesture, false);
    document.addEventListener('keydown', onUserGesture, false);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && S.load) reportState(true);
    });
  }
  function startClocks() {
    // periodic state while playing (covers paused-UI drift and TV clock) + WS keep-alive
    // Application heartbeat (every 2s, even while the TV waits for a film).
    // Chromium 47's protocol-level Pong is not always wired to our read loop;
    // a JSON ping/pong keeps last_rx fresh and detects a silently dead socket
    // within ~10s instead of waiting for the hub's 60s dead-TCP timeout.
    S.clockTimer = setInterval(function () {
      if (S.wsOpen && S.ws) {
        var tick = (new Date()).getTime();
        if (S.lastPingSent && tick - S.lastPingSent > 9000) {
          try { S.ws.close(); } catch (e) {}
          S.lastPingSent = 0;
        } else if (!S.lastPingSent) {
          S.lastPingSent = tick;
          wsSend({ type: 'ping' });
        }
      }
      if (S.load && video && !video.paused && !video.ended) reportState(false);
    }, 2000);
  }
  function boot() {
    cacheEls();
    var host = window.location.host || '';
    if (CLOUD) {
      text(el.url, 'KADR · Облако');
      var hint = $('tvCodeHint');
      if (hint) hint.innerHTML = 'Если автоматическое подключение недоступно, включите «Облако KADR» на телефоне<br>и введите этот код вручную.';
    } else {
      text(el.url, host ? 'http://' + host + '/tv' : '');
    }
    bindUi();
    renderWaitIdentity();
    renderWaitStatus();
    startClocks();
    if (window.localStorage) S.token = storageGet(STORE_TOKEN);
    bootRegister();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
