# -*- coding: utf-8 -*-
import io, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
p = r"D:\superpupercinema\crates\sc-cli\src\remote_page.html"
s = io.open(p, encoding="utf-8").read()
if 'id="kb-open"' not in s:
    css = '''  /* ---- keyboard (v9) ---- */
  .kb-wrap { display:none; margin-top:12px; }
  .kb-wrap.is-open { display:block; }
  .kb-input { width:100%; height:48px; padding:0 14px; border-radius:14px; border:1px solid var(--line-2); background:#10161d; color:var(--text); font:500 16px "ManropeVar","Manrope",system-ui,sans-serif; outline:none; }
  .kb-input:focus { border-color: var(--ice-2); box-shadow: 0 0 0 3px rgba(207,226,240,.14); }
  .kb-row { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:8px; }
  .kb-row button { padding:12px 8px; border-radius:12px; font-size:14px; background:#161d26; border:1px solid var(--line-2); color:var(--ice); }
  .kb-row button.primary { background:linear-gradient(180deg,#dbe9f4,#9dbcd4); color:var(--ink); border-color:transparent; font-weight:700; }
'''
    s = s.replace("  /* ---- transport ---- */", css + "  /* ---- transport ---- */", 1)
    # markup: insert after pad-wrap block (before the first divider after aux)
    anchor = '''        <div class="row cols-2 pad-aux">
          <button type="button" data-act="nav_back"><span class="ico">↩</span>Назад</button>
          <button type="button" data-act="nav_home"><span class="ico">⌂</span>Домой</button>
        </div>
      </div>'''
    if anchor in s:
        add = anchor + '''
      <div class="row cols-2" style="margin-top:10px">
        <button type="button" id="kb-open" aria-expanded="false">⌨ Текст на ТВ</button>
        <button type="button" data-act="nav_menu">☰ Меню</button>
      </div>
      <div class="kb-wrap" id="kb-wrap">
        <input class="kb-input" id="kb-input" type="text" inputmode="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Что искать или ввести…" aria-label="Текст для телевизора">
        <div class="kb-row">
          <button type="button" class="primary" data-kb="send">Отправить на ТВ</button>
          <button type="button" data-kb="clear">Очистить</button>
          <button type="button" data-kb="space">Пробел</button>
          <button type="button" data-kb="done">Готово</button>
        </div>
      </div>'''
        s = s.replace(anchor, add, 1)
        print("markup inserted")
    else:
        print("anchor missing")
    # script: live-sync typed text to TV; send button toggles
    js_anchor = '''  clockTimer = setInterval(function () { if (state && state.playing) render(); }, 500);'''
    if js_anchor in s:
        add_js = '''  // v9: текст с телефона в поле на ТВ (поиск/переименование)
  (function () {
    var kbOpen = $("kb-open"), kbWrap = $("kb-wrap"), kbInput = $("kb-input");
    if (!kbOpen || !kbWrap || !kbInput) return;
    kbOpen.addEventListener("click", function () {
      var on = kbWrap.classList.toggle("is-open");
      kbOpen.setAttribute("aria-expanded", on ? "true" : "false");
      if (on) { setTimeout(function () { kbInput.focus(); }, 30); }
    });
    var t = null;
    function push() {
      if (!ws || ws.readyState !== 1) return;
      var v = kbInput.value;
      if (v.length > 200) { v = v.slice(0, 200); kbInput.value = v; }
      try { ws.send(JSON.stringify({ type: "command", action: "text", seq: ++seq, text: v })); } catch (e) {}
    }
    kbInput.addEventListener("input", function () { clearTimeout(t); t = setTimeout(push, 120); });
    kbInput.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); push(); } });
    kbWrap.querySelectorAll("[data-kb]").forEach(function (b) {
      b.addEventListener("click", function () {
        var k = b.getAttribute("data-kb");
        if (k === "clear") { kbInput.value = ""; push(); kbInput.focus(); }
        else if (k === "space") { kbInput.value += " "; push(); kbInput.focus(); }
        else if (k === "send") { push(); }
        else if (k === "done") { push(); kbWrap.classList.remove("is-open"); kbOpen.setAttribute("aria-expanded", "false"); }
      });
    });
  })();
''' + js_anchor
        s = s.replace(js_anchor, add_js, 1)
        print("script inserted")
    else:
        print("js anchor missing")
    io.open(p, "w", encoding="utf-8", newline="\n").write(s)
else:
    print("already patched")
