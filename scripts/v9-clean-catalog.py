# -*- coding: utf-8 -*-
"""v9: убрать из каталога мусорные/нерелевантные записи, попавшие автоимпортом TMDB.
Бэкап делается ДО запуска: data/superpupercinema.db.bak-v9-<ts>.
Печатает, что удалено и сколько осталось.
"""
import sqlite3, sys, os, time, shutil

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

DB = r"D:\superpupercinema\data\superpupercinema.db"

JUNK_TITLE_SUBSTRINGS = [
    "KPop Demon Hunters Lyric Videos",
    "Squid Game: The Official Podcast",
    "THE ANIME STUDIO",
    "The Pit Stop",
    "The Traitors",
    "The Celebrity Traitors",
    "From the Ashes: The Pit",
    "Тайны Барби",
    "Земля мафии",
    "Опустошение",
    "Под огнём",
    "東京闇虫",
    "试婚丫鬟",
    "Братья Харди",
    "Good Boy",
    "Идеальное Рождество для собаки",
    "Король шаманов",
]
# id, которые нужно убрать по tmdb_id (series/movie) — заполняется по факту
JUNK_TMDB = []

def main():
    dry = "--apply" not in sys.argv
    cx = sqlite3.connect(DB)
    cx.row_factory = sqlite3.Row
    tabs = [r[0] for r in cx.execute("select name from sqlite_master where type='table'")]
    print("tables:", tabs)
    # find titles table + columns
    q = "select * from titles"
    rows = cx.execute(q).fetchall()
    print("titles total:", len(rows))
    junk = []
    for r in rows:
        d = dict(r)
        # print keys once
        blob = " ".join(str(v) for v in d.values() if v is not None)
        hit = next((s for s in JUNK_TITLE_SUBSTRINGS if s.lower() in blob.lower()), None)
        if hit:
            junk.append((d.get("id"), d.get("kind"), d.get("title_ru") or d.get("title_en") or d.get("title"), d.get("rating"), hit))
    print("junk found:", len(junk))
    for j in junk:
        print("  ", j)
    if not junk:
        return
    if dry:
        print("dry-run: add --apply to delete")
        return
    bak = DB + ".bak-v9-" + time.strftime("%Y%m%d-%H%M%S")
    shutil.copy2(DB, bak)
    print("backup:", bak)
    ids = [j[0] for j in junk]
    for i in ids:
        for t in tabs:
            if t in ("titles", "episodes", "library_files", "watch_progress", "progress", "favorites", "watchlist", "personal_ratings"):
                cols = [c[1] for c in cx.execute(f"pragma table_info({t})")]
                col = next((c for c in ("title_id", "id", "item_id") if c in cols), None)
                if t == "titles":
                    col = "id"
                if col:
                    cx.execute(f"delete from {t} where {col}=?", (i,))
    cx.commit()
    left = cx.execute("select count(*) from titles").fetchone()[0]
    print("deleted:", len(ids), "left:", left)
    cx.close()

if __name__ == "__main__":
    main()
