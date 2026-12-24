# -*- coding: utf-8 -*-
import io, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
p = r"D:\superpupercinema\crates\sc-cli\src\remote_page.html"
s = io.open(p, encoding="utf-8").read()
if 'id="kb-input"' in s and 'kbInput.addEventListener("input"' not in s:
    anchor = "  // --- Привязка по QR: /remote?code=123456&name=Телефон ---"
    add = '''  // v9: текст с телефона в поле на ТВ (поиск/переименование)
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

'''
    s = s.replace(anchor, add + anchor, 1)
    io.open(p, "w", encoding="utf-8", newline="\n").write(s)
    print("script inserted")
else:
    print("already or missing")
