/* KADR TV Lite — минимальные ES5-полифиллы для Chromium 47 (Smart TV).
   Только то, чего нет в Chrome 47 и что нужно hls.js 1.7 / самой странице. */
(function (w) {
  'use strict';
  if (typeof w.globalThis === 'undefined') { try { w.globalThis = w; } catch (e) {} }

  if (!Object.assign) {
    Object.assign = function (target) {
      if (target === null || target === undefined) throw new TypeError('Cannot convert undefined or null to object');
      var to = Object(target);
      for (var i = 1; i < arguments.length; i++) {
        var src = arguments[i];
        if (src !== null && src !== undefined) {
          for (var key in src) if (Object.prototype.hasOwnProperty.call(src, key)) to[key] = src[key];
        }
      }
      return to;
    };
  }
  if (!Object.entries) {
    Object.entries = function (obj) {
      var out = [], key;
      for (key in obj) if (Object.prototype.hasOwnProperty.call(obj, key)) out.push([key, obj[key]]);
      return out;
    };
  }
  if (!Object.values) {
    Object.values = function (obj) {
      var out = [], key;
      for (key in obj) if (Object.prototype.hasOwnProperty.call(obj, key)) out.push(obj[key]);
      return out;
    };
  }
  if (!Object.fromEntries) {
    Object.fromEntries = function (iterable) {
      var out = {};
      for (var i = 0; i < iterable.length; i++) out[iterable[i][0]] = iterable[i][1];
      return out;
    };
  }
  if (!Array.from) {
    Array.from = function (list, fn) {
      var out = [], i, len = list && typeof list.length === 'number' ? list.length : 0;
      for (i = 0; i < len; i++) out.push(fn ? fn(list[i], i) : list[i]);
      return out;
    };
  }
  if (!Array.prototype.includes) {
    Array.prototype.includes = function (needle, from) {
      var len = this.length >>> 0, i = from ? Math.max(0, from) : 0;
      for (; i < len; i++) if (this[i] === needle || (needle !== needle && this[i] !== this[i])) return true;
      return false;
    };
  }
  if (!String.prototype.startsWith) {
    String.prototype.startsWith = function (s, pos) { return this.substr(pos || 0, s.length) === s; };
  }
  if (!String.prototype.endsWith) {
    String.prototype.endsWith = function (s, len) {
      var str = String(this), end = len === undefined ? str.length : Math.min(len, str.length);
      return str.substring(end - s.length, end) === s;
    };
  }
  if (!String.prototype.includes) {
    String.prototype.includes = function (s, pos) { return this.indexOf(s, pos || 0) !== -1; };
  }
  if (!String.prototype.repeat) {
    String.prototype.repeat = function (n) {
      var out = '', s = String(this); n = n | 0;
      while (n-- > 0) out += s;
      return out;
    };
  }
  if (!String.prototype.padStart) {
    String.prototype.padStart = function (len, pad) {
      var s = String(this); pad = pad === undefined ? ' ' : String(pad);
      if (s.length >= len || !pad) return s;
      return new Array(Math.ceil((len - s.length) / pad.length) + 1).join(pad).slice(0, len - s.length) + s;
    };
  }
  if (!String.prototype.padEnd) {
    String.prototype.padEnd = function (len, pad) {
      var s = String(this); pad = pad === undefined ? ' ' : String(pad);
      if (s.length >= len || !pad) return s;
      return s + new Array(Math.ceil((len - s.length) / pad.length) + 1).join(pad).slice(0, len - s.length);
    };
  }
  if (!Number.isFinite) { Number.isFinite = function (v) { return typeof v === 'number' && isFinite(v); }; }
  if (!Number.isNaN) { Number.isNaN = function (v) { return typeof v === 'number' && v !== v; }; }
  if (!Number.isInteger) { Number.isInteger = function (v) { return typeof v === 'number' && isFinite(v) && Math.floor(v) === v; }; }
  if (!Math.trunc) { Math.trunc = function (v) { return v < 0 ? Math.ceil(v) : Math.floor(v); }; }
  if (!Math.sign) { Math.sign = function (v) { v = Number(v); return v !== v ? v : v === 0 ? v : v > 0 ? 1 : -1; }; }
  if (w.Promise && !w.Promise.prototype['finally']) {
    w.Promise.prototype['finally'] = function (fn) {
      var P = this.constructor || w.Promise;
      return this.then(function (v) { return P.resolve(fn()).then(function () { return v; }); },
        function (e) { return P.resolve(fn()).then(function () { throw e; }); });
    };
  }
  if (w.Promise && !w.Promise.allSettled) {
    w.Promise.allSettled = function (list) {
      var arr = [], i;
      for (i = 0; i < list.length; i++) arr.push(w.Promise.resolve(list[i]));
      return w.Promise.all(arr.map(function (p) {
        return p.then(function (v) { return { status: 'fulfilled', value: v }; }, function (e) { return { status: 'rejected', reason: e }; });
      }));
    };
  }
  if (!w.queueMicrotask) {
    w.queueMicrotask = function (fn) {
      if (w.Promise) { w.Promise.resolve().then(fn); } else { w.setTimeout(fn, 0); }
    };
  }
  /* AbortController: hls.js проверяет наличие; XHR-загрузчик его не требует. */
  if (typeof w.AbortController === 'undefined') {
    var AbortSignalShim = function () { this.aborted = false; this.onabort = null; this._listeners = []; };
    AbortSignalShim.prototype.addEventListener = function (type, fn) {
      if (type === 'abort' && typeof fn === 'function') this._listeners.push(fn);
    };
    AbortSignalShim.prototype.removeEventListener = function (type, fn) {
      if (type !== 'abort') return;
      var i = this._listeners ? this._listeners.indexOf(fn) : -1;
      if (i >= 0) this._listeners.splice(i, 1);
    };
    var AbortControllerShim = function () { this.signal = new AbortSignalShim(); };
    AbortControllerShim.prototype.abort = function () {
      var sig = this.signal;
      if (sig.aborted) return;
      sig.aborted = true;
      var evt = { type: 'abort', target: sig };
      if (typeof sig.onabort === 'function') { try { sig.onabort(evt); } catch (e) {} }
      var list = sig._listeners.slice();
      for (var i = 0; i < list.length; i++) { try { list[i].call(sig, evt); } catch (e2) {} }
    };
    w.AbortController = AbortControllerShim;
    w.AbortSignal = AbortSignalShim;
  }
  if (typeof w.URLSearchParams === 'undefined') {
    var USP = function (init) {
      this._p = [];
      if (typeof init === 'string') {
        var s = init.charAt(0) === '?' ? init.slice(1) : init;
        var parts = s.split('&'), i;
        for (i = 0; i < parts.length; i++) {
          if (!parts[i]) continue;
          var kv = parts[i].split('=');
          this._p.push([decodeURIComponent(kv[0].replace(/\+/g, ' ')), decodeURIComponent((kv[1] || '').replace(/\+/g, ' '))]);
        }
      } else if (init && typeof init === 'object') {
        for (var k in init) if (Object.prototype.hasOwnProperty.call(init, k)) this._p.push([String(k), String(init[k])]);
      }
    };
    USP.prototype.append = function (k, v) { this._p.push([String(k), String(v)]); };
    USP.prototype['delete'] = function (k) { this._p = this._p.filter(function (e) { return e[0] !== k; }); };
    USP.prototype.get = function (k) { var i; for (i = 0; i < this._p.length; i++) if (this._p[i][0] === k) return this._p[i][1]; return null; };
    USP.prototype.has = function (k) { return this.get(k) !== null; };
    USP.prototype.set = function (k, v) { var i, found = false; for (i = 0; i < this._p.length; i++) if (this._p[i][0] === k) { this._p[i][1] = String(v); found = true; } if (!found) this.append(k, v); };
    USP.prototype.toString = function () {
      var enc = function (s) { return encodeURIComponent(s).replace(/%20/g, '+'); };
      var out = [];
      for (var i = 0; i < this._p.length; i++) out.push(enc(this._p[i][0]) + '=' + enc(this._p[i][1]));
      return out.join('&');
    };
    w.URLSearchParams = USP;
  }
  // Chrome 47-48: URL exists, but URL.prototype.searchParams is missing
  // (Chrome 49+). hls.js 1.7 reads 'new URL(...).searchParams' for
  // EXT-X-DEFINE QUERYPARAM and CMCD; without this getter parsing throws.
  try {
    if (typeof w.URL !== 'undefined' && w.URL.prototype && !('searchParams' in w.URL.prototype)) {
      Object.defineProperty(w.URL.prototype, 'searchParams', {
        configurable: true,
        enumerable: true,
        get: function () {
          var q = this.search || '';
          if (q.charAt(0) === '?') q = q.slice(1);
          return new w.URLSearchParams(q);
        },
      });
    }
  } catch (e) {}
})(window);
