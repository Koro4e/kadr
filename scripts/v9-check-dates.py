# -*- coding: utf-8 -*-
import sqlite3, json, os, sys, urllib.request, datetime
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
cx = sqlite3.connect(r"D:\superpupercinema\data\superpupercinema.db"); cx.row_factory = sqlite3.Row
rows = cx.execute("select id, kind, title_ru, title_en, original_title, year from titles where year >= 2026").fetchall()
tok = [v for k,v in os.environ.items() if k.upper()=="SC_TMDB_TOKEN"][0] if any(k.upper()=="SC_TMDB_TOKEN" for k in os.environ) else ""
today = datetime.date(2026,12,23)
for d in rows:
    d = dict(d)
    m = d["id"].split(":")
    tmdb = m[-1] if len(m)>=3 else None
    kind = "tv" if m[1] in ("tv","series") else "movie"
    if not tmdb: continue
    url = f"https://api.themoviedb.org/3/{kind}/{tmdb}?language=ru-RU"
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + tok, "Accept": "application/json"})
    try:
        j = json.load(urllib.request.urlopen(req, timeout=15))
        rd = j.get("release_date") or j.get("first_air_date") or ""
        st = j.get("status") or ""
        name = j.get("title") or j.get("name") or ""
        print("%-10s %s | %-28s | rd=%s | status=%s" % (kind, tmdb, (d["title_ru"] or d["title_en"] or name)[:28], rd or "-", st))
    except Exception as ex:
        print("ERR", tmdb, ex)
