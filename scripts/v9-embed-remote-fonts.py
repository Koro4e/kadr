# -*- coding: utf-8 -*-
"""v9: встроить Manrope/JetBrains в remote_page.html (инлайн, без CDN) и убрать остатки подсказок."""
import base64, io, os, re, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
PAGE = r"D:\superpupercinema\crates\sc-cli\src\remote_page.html"
NM = r"D:\superpupercinema\ui\node_modules"
html = io.open(PAGE, encoding="utf-8").read()
already = "data:font/woff2;base64," in html
if not already:
    fonts = []
    files = [
        ("ManropeVar", os.path.join(NM, "@fontsource-variable", "manrope", "files", "manrope-cyrillic-wght-normal.woff2")),
        ("ManropeVar", os.path.join(NM, "@fontsource-variable", "manrope", "files", "manrope-latin-wght-normal.woff2")),
        ("JBMono", os.path.join(NM, "@fontsource", "jetbrains-mono", "files", "jetbrains-mono-cyrillic-400-normal.woff2")),
        ("JBMono", os.path.join(NM, "@fontsource", "jetbrains-mono", "files", "jetbrains-mono-latin-400-normal.woff2")),
    ]
    css = []
    for fam, path in files:
        if not os.path.exists(path):
            print("missing font:", path); continue
        b = base64.b64encode(open(path, "rb").read()).decode("ascii")
        css.append("@font-face{font-family:'%s';font-style:normal;font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,%s) format('woff2');}" % (fam, b))
    print("embedded fonts:", len(css))
    inline = "<style>\n" + "\n".join(css) + "\n</style>\n"
    html = html.replace("<style>", inline + "<style>", 1)
# шрифтовая семья
html = html.replace('font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;', 'font-family: "ManropeVar", "Manrope", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;')
html = html.replace("font-family: ui-monospace, monospace;", 'font-family: "JBMono", ui-monospace, "Cascadia Mono", monospace;')
# убрать подсказки
html = re.sub(r'\s*<p class="muted hint">Команды приходят на KADR[^<]*</p>', "", html)
html = html.replace('<p class="muted hint">Код действует 120 секунд и срабатывает один раз.</p>', "")
io.open(PAGE, "w", encoding="utf-8", newline="\n").write(html)
print("ok len=", len(html))
