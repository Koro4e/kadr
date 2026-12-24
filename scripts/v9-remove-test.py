import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
cx = sqlite3.connect(r"D:\superpupercinema\data\superpupercinema.db")
tid = "local-title:654a5a17198c97d9"
cx.execute("delete from progress where title_id=?", (tid,))
cx.execute("delete from library_files where title_id=?", (tid,))
cx.execute("delete from titles where id=?", (tid,))
# also remove any favorites/watchlists referencing it
for t in ("favorites","watchlist","personal_rating","bookmarks"):
    cols=[c[1] for c in cx.execute(f"pragma table_info({t})")]
    if "title_id" in cols:
        cx.execute(f"delete from {t} where title_id=?", (tid,))
cx.commit()
print("titles:",cx.execute("select count(*) from titles").fetchone()[0], "files:",cx.execute("select count(*) from library_files").fetchone()[0], "progress:",cx.execute("select count(*) from progress").fetchone()[0])
