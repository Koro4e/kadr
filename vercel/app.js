(function () {
  'use strict';

  var STORAGE_KEY = 'kadr_tv_entry_url_v1';

  function byId(id) { return document.getElementById(id); }

  function normalizeAddress(raw) {
    var value = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
    if (!value) return { ok: false, error: 'Введите адрес KADR.' };
    if (/[\u0000-\u001f\u007f\s]/.test(value)) {
      return { ok: false, error: 'В адресе не должно быть пробелов и служебных символов.' };
    }
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) value = 'http://' + value;
    if (!/^https?:\/\//i.test(value)) {
      return { ok: false, error: 'Поддерживаются только адреса http:// и https://.' };
    }
    var match = /^https?:\/\/([^\/?#]+)/i.exec(value);
    if (!match) return { ok: false, error: 'Не удалось разобрать адрес. Пример: https://kadr.example/tv' };
    var authority = match[1];
    if (authority.indexOf('@') !== -1) {
      return { ok: false, error: 'Логин и пароль в адресе не нужны.' };
    }
    if (!/^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(:[0-9]{1,5})?$/.test(authority)) {
      return { ok: false, error: 'Проверьте имя хоста и порт. Пример: https://kadr.example/tv' };
    }
    var portMatch = /:([0-9]{1,5})$/.exec(authority);
    if (portMatch) {
      var port = parseInt(portMatch[1], 10);
      if (port < 1 || port > 65535) return { ok: false, error: 'Порт должен быть от 1 до 65535.' };
    }
    var link = document.createElement('a');
    link.href = value;
    var protocol = String(link.protocol || '').toLowerCase();
    if ((protocol !== 'http:' && protocol !== 'https:') || !link.hostname) {
      return { ok: false, error: 'Не удалось разобрать адрес. Пример: https://kadr.example/tv' };
    }
    return { ok: true, url: link.href };
  }

  function readSaved() {
    try { return window.localStorage.getItem(STORAGE_KEY) || ''; } catch (err) { return ''; }
  }

  function writeSaved(url) {
    try { window.localStorage.setItem(STORAGE_KEY, url); return true; } catch (err) { return false; }
  }

  function init() {
    var input = byId('addressInput');
    var button = byId('openButton');
    var errorBox = byId('entryError');
    var storageNote = byId('storageNote');
    var quickLinks = byId('quickLinks');
    if (!input || !button || !errorBox) return;

    var config = window.KADR_TV_CONFIG || {};
    var tunnel = normalizeAddress(config.tunnelUrl || '');
    var lan = normalizeAddress(config.lanUrl || '');
    var quickShown = false;

    function wireQuick(linkId, result, label) {
      if (!result.ok) return;
      var link = byId(linkId);
      if (!link) return;
      link.href = result.url;
      link.title = result.url;
      link.setAttribute('aria-label', label + ': ' + result.url);
      link.className = 'quick-link';
      quickShown = true;
    }
    wireQuick('quickTunnel', tunnel, 'Туннель к телефону');
    wireQuick('quickLan', lan, 'Домашняя сеть');
    if (quickShown && quickLinks) quickLinks.className = 'quick';

    var savedResult = normalizeAddress(readSaved());
    if (savedResult.ok) {
      input.value = savedResult.url;
      if (storageNote) storageNote.textContent = 'Подставлен сохранённый адрес. После перехода новый адрес перезапишет его.';
    } else if (tunnel.ok) {
      input.value = tunnel.url;
      if (storageNote) storageNote.textContent = 'Подставлен адрес из config.js. После перехода он сохранится в этом браузере.';
    } else if (lan.ok) {
      input.value = lan.url;
      if (storageNote) storageNote.textContent = 'Подставлен адрес из config.js. После перехода он сохранится в этом браузере.';
    }

    function setError(message) { errorBox.textContent = message || ''; }

    function openAddress() {
      var result = normalizeAddress(input.value);
      if (!result.ok) {
        setError(result.error);
        try { input.focus(); } catch (err) {}
        return;
      }
      setError('');
      var stored = writeSaved(result.url);
      if (!stored && storageNote) {
        storageNote.textContent = 'Браузер не разрешил сохранить адрес: переход сработает, но в следующий раз адрес придётся ввести снова.';
      }
      window.location.href = result.url;
    }

    button.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      openAddress();
    });
    input.addEventListener('keydown', function (event) {
      event = event || window.event;
      var code = event.keyCode || event.which;
      if (event.key === 'Enter' || code === 13) {
        if (event.preventDefault) event.preventDefault();
        openAddress();
      }
    });
    input.addEventListener('input', function () {
      if (errorBox.textContent) setError('');
    });

    if (input.value) {
      window.setTimeout(function () { try { button.focus(); } catch (err) {} }, 0);
    }
  }

  init();
}());
