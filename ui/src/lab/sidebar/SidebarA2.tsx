import { useCallback, useEffect, useRef, useState } from "react";
import "./SidebarA2.css";
import { AnimatePresence, motion } from "motion/react";
import { Check, Plus, Play, Search, X } from "lucide-react";
import clsx from "clsx";
import type { LabTitle, LabVariantProps } from "../types";
import { featured, metaOf, synopsisOf, ratingOf } from "../data";

const ITEMS = ["Главная", "Фильмы", "Сериалы", "Моё", "Поиск", "Настройки"];
const ids = ["home", "films", "series", "mine", "search", "settings"] as const;
type Page = (typeof ids)[number];

export function SidebarA2({ titles }: LabVariantProps) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page>("home");
  const [selected, setSelected] = useState<LabTitle | null>(null);
  const [watching, setWatching] = useState(false);
  const [inList, setInList] = useState(false);
  const [query, setQuery] = useState("");
  const [compact, setCompact] = useState(false);
const timer = useRef<number | null>(null);
const spine = useRef<HTMLButtonElement | null>(null);
const refocusPending = useRef(false);
const suppressFocusOpen = useRef(false);
const item = selected ?? featured;

  const clearTimer = () => { if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; } };
  const close = useCallback((refocus = false) => { clearTimer(); refocusPending.current = refocus; setOpen(false); }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(true); };
    window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [open, close]);
  useEffect(() => { if (!open && refocusPending.current) { refocusPending.current = false; suppressFocusOpen.current = true; window.setTimeout(() => { spine.current?.focus(); suppressFocusOpen.current = false; }, 420); } return () => {}; }, [open]);
  useEffect(() => () => clearTimer(), []);

  const intentOpen = () => {
    if (open || timer.current !== null) return;
    timer.current = window.setTimeout(() => { timer.current = null; setOpen(true); }, 220);
  };
  const go = (next: Page) => { setPage(next); close(); };
  const pick = (title: LabTitle) => { setSelected(title); setPage("home"); close(); };

  const list = page === "series" ? titles.filter((t) => t.kind === "series") : page === "films" ? titles.filter((t) => t.kind === "movie") : titles;
  const results = query.trim() ? titles.filter((t) => t.title.toLowerCase().includes(query.trim().toLowerCase())) : [];
  const sub = page === "films" || page === "series" ? `${titles.length} тайтлов вашей коллекции` : page === "mine" ? "Сохранённое и начатое — в одном месте" : page === "search" ? "Введите название — найдём в вашей коллекции" : page === "settings" ? "Внешний вид и воспроизведение" : "";

  return (
    <section className="sbv-sb2-root" aria-label="Театральное меню KADR">
      <div className="sbv-sb2-backdrop" style={{ backgroundImage: `url(${item.backdrop})` }} aria-hidden="true" />
      <div className="sbv-sb2-scrim" aria-hidden="true" />
      <motion.div className="sbv-sb2-dim" animate={{ opacity: open ? 1 : 0 }} transition={{ duration: 0.5 }} aria-hidden="true" />
      <main className="sbv-sb2-main" id="sbv-sb2-main">
        {page === "home" ? (
          <>
            <span className="sbv-sb2-home-mark" aria-hidden="true">KADR</span>
            <div className="sbv-sb2-kicker">{selected ? "ИЗ ВАШЕЙ КОЛЛЕКЦИИ" : "ВЕЧЕРНИЙ СЕАНС · ВЫБОР KADR"}</div>
            <h1 className="sbv-sb2-title">{item.title}</h1>
            <p className="sbv-sb2-meta">{metaOf(item)}{ratingOf(item) ? ` · ${ratingOf(item)}` : ""}</p>
            <p className="sbv-sb2-synopsis">{synopsisOf(item, 210)}</p>
            <div className="sbv-sb2-actions">
              <button className={clsx("sbv-sb2-btn", "sbv-sb2-btn--gold", watching && "sbv-sb2-btn--pressed")} onClick={() => setWatching((v) => !v)} aria-pressed={watching}>
                {watching ? <Check size={15} /> : <Play size={15} />} {watching ? "Продолжить просмотр" : "Смотреть"}
              </button>
              <button className={clsx("sbv-sb2-btn", "sbv-sb2-btn--ghost", inList && "sbv-sb2-btn--pressed")} onClick={() => setInList((v) => !v)} aria-pressed={inList}>
                {inList ? <Check size={15} /> : <Plus size={15} />} {inList ? "В списке" : "В список"}
              </button>
            </div>
            <div className="sbv-sb2-info">
              <div style={{ fontFamily: "var(--font-serif)", fontSize: 15, color: "#f5eee2", marginBottom: 6 }}>Афиша вечера</div>
              {[featured, ...titles.filter((t) => t.id !== featured.id)].slice(1, 3).map((t) => (
                <button key={t.id} className="sbv-sb2-row" onClick={() => pick(t)} style={{ width: "100%" }}>
                  <img src={t.poster} alt="" /><span>{t.title}<small>{metaOf(t)}</small></span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="sbv-sb2-page">
            <div className="sbv-sb2-kicker">KADR · {String(ids.indexOf(page) + 1).padStart(2, "0")}</div>
            <h1 className="sbv-sb2-h1">{ITEMS[ids.indexOf(page)]}</h1>
            <p className="sbv-sb2-sub">{sub}</p>
            {page === "search" ? (
              <>
                <label className="sbv-sb2-search"><Search size={17} /><input className="sbv-sb2-input" type="search" placeholder="Например, Дюна" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Поиск по коллекции" /></label>
                <div className="sbv-sb2-list">
                  {results.slice(0, 6).map((t) => (
                    <button key={t.id} className="sbv-sb2-row" onClick={() => pick(t)}><img src={t.poster} alt="" /><span>{t.title}<small>{metaOf(t)}</small></span></button>
                  ))}
                  {query.trim() && results.length === 0 && <div className="sbv-sb2-empty">По запросу «{query.trim()}» ничего не найдено.</div>}
                </div>
              </>
            ) : page === "settings" ? (
              <div className="sbv-sb2-list">
                <button className="sbv-sb2-row" onClick={() => setCompact((v) => !v)} aria-pressed={compact}><span>Компактные постеры<small>{compact ? "Включены" : "Выключены"}</small></span></button>
                <button className="sbv-sb2-row" onClick={() => setInList((v) => !v)} aria-pressed={inList}><span>Автодобавление в список<small>{inList ? "Включено" : "Выключено"}</small></span></button>
              </div>
            ) : (
              <div className="sbv-sb2-list" style={{ maxHeight: 430, overflowY: "auto" }}>
                {list.slice(0, 12).map((t) => (
                  <button key={t.id} className="sbv-sb2-row" onClick={() => pick(t)}><img src={t.poster} alt="" style={{ width: compact ? 26 : 34, height: compact ? 38 : 48 }} /><span>{t.title}<small>{metaOf(t)}</small></span></button>
                ))}
              </div>
            )}
          </div>
        )}
      </main>
      <div className="sbv-sb2-spine-wrap" onPointerEnter={intentOpen} onPointerLeave={clearTimer}>
        <motion.aside className="sbv-sb2-curtain" animate={{ width: open ? 352 : 44 }} initial={{ width: 44 }} transition={{ type: "spring", stiffness: 260, damping: 30 }} aria-label="Меню KADR">
          <AnimatePresence mode="wait">
            {!open ? (
            <motion.button key="spine" ref={spine} type="button" className="sbv-sb2-spine" onClick={() => setOpen(true)} onFocus={() => { if (suppressFocusOpen.current) return; setOpen(true); }} aria-expanded={false} aria-controls="sbv-sb2-main" aria-label="Открыть меню KADR" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                <div className="sbv-sb2-spine-top"><span className="sbv-sb2-ring" aria-hidden="true" /><span className="sbv-sb2-vert">KADR</span></div>
                <span className="sbv-sb2-thread" aria-hidden="true" />
                <div className="sbv-sb2-spine-bot"><span className="sbv-sb2-vert sbv-sb2-vert--cue">МЕНЮ</span></div>
                <span className="sbv-sb2-fold" aria-hidden="true" />
              </motion.button>
            ) : (
              <motion.div key="panel" className="sbv-sb2-panel" initial={{ opacity: 0, x: -18 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.28, delay: 0.08 }}>
                <div className="sbv-sb2-panel-head">
                  <span className="sbv-sb2-panel-mark">KADR</span>
                  <button type="button" className="sbv-sb2-close" onClick={() => close(true)} aria-label="Закрыть меню"><X size={16} /></button>
                </div>
                <div className="sbv-sb2-rule" />
                <nav className="sbv-sb2-nav" aria-label="Разделы KADR">
                  {ITEMS.map((label, i) => (
                    <button key={ids[i]} type="button" className={clsx("sbv-sb2-nav-item", page === ids[i] && "sbv-sb2-nav-item--active")} onClick={() => go(ids[i])} aria-current={page === ids[i] ? "page" : undefined}>
                      <span className="sbv-sb2-act">{String(i + 1).padStart(2, "0")}</span><span>{label}</span>
                    </button>
                  ))}
                </nav>
                <div className="sbv-sb2-rule" />
                <div className="sbv-sb2-program">
                  <img src={featured.poster} alt={`Постер: ${featured.title}`} />
                  <div>
                    <div className="sbv-sb2-program-kicker">ПРОГРАММА ВЕЧЕРА</div>
                    <div className="sbv-sb2-program-title">{featured.title}</div>
                    <div className="sbv-sb2-program-meta">{metaOf(featured)}</div>
                  </div>
                </div>
                <div className="sbv-sb2-foot"><span>ВЫПУСК 01 · {titles.length} ФАЙЛА</span><span>ESC — ЗАКРЫТЬ</span></div>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.aside>
      </div>
    </section>
  );
}
