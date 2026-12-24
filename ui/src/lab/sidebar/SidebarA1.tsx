import React from "react";
import "./SidebarA1.css";
import { motion } from "motion/react";
import { ChevronLeft, ChevronRight, Film, Play, List, Search, User, Settings, Home } from "lucide-react";
import clsx from "clsx";
import type { LabTitle, LabVariantProps } from "../types";
import { featured, metaOf, synopsisOf } from "../data";

const NAV = [
  { id: "home", label: "Главная", icon: Home },
  { id: "films", label: "Фильмы", icon: Film },
  { id: "series", label: "Сериалы", icon: Film },
  { id: "mine", label: "Моё", icon: User },
  { id: "search", label: "Поиск", icon: Search },
  { id: "settings", label: "Настройки", icon: Settings },
];

export function SidebarA1({ titles }: LabVariantProps) {
  const [open, setOpen] = React.useState(true);
  const [page, setPage] = React.useState<string>("home");
  const [watching, setWatching] = React.useState(false);
  const [inList, setInList] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [selected, setSelected] = React.useState<LabTitle | null>(null);
  const item = selected ?? featured;

  const handleNav = (id: string) => { setPage(id); };
  const toggleWatch = () => setWatching((w) => !w);
  const toggleList = () => setInList((l) => !l);

  const results = q
    ? titles.filter((t) => t.title.toLowerCase().includes(q.toLowerCase())).slice(0, 6)
    : [];

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPage("home"); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <section className="sbv-sb1-root" role="region" aria-label="Кинобиблиотека" tabIndex={-1}>
      <div className="sbv-sb1-stage">
        <div className="sbv-sb1-backdrop" style={{ backgroundImage: `url(${featured.backdrop})` }} aria-hidden="true" />
        <div className="sbv-sb1-scrim" />
        <motion.div
          className={clsx("sbv-sb1-sidebar", !open && "sbv-sb1-sidebar--closed")}
          initial={{ width: 76 }} animate={{ width: open ? 272 : 76 }} transition={{ type: "spring", damping: 22, stiffness: 300 }}
        >
          <header className="sbv-sb1-head">
            <span className="sbv-sb1-mark" title="KADR">{open ? "KADR" : "K"}</span>
            <button className="sbv-sb1-toggle" onClick={() => setOpen((o) => !o)} aria-label={open ? "Свернуть навигацию" : "Развернуть навигацию"} aria-expanded={open}>
              {open ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
            </button>
          </header>
          <nav className="sbv-sb1-nav" aria-label="Разделы">
            {NAV.map((item) => {
              const Icon = item.icon;
              const active = page === item.id;
              return (
                <button
                  key={item.id}
                  className={clsx("sbv-sb1-nav-item", active && "sbv-sb1-nav-item--active")}
                  onClick={() => handleNav(item.id)}
                  aria-current={active ? "page" : undefined}
                  aria-label={item.label}
                >
                  <Icon size={16} aria-hidden="true" />
                  {open && <span className="sbv-sb1-num">{`0${NAV.indexOf(item) + 1}`}</span>}
                  {open && <span className="sbv-sb1-label">{item.label}</span>}
                </button>
              );
            })}
          </nav>
          <footer className="sbv-sb1-foot">
            <div className="sbv-sb1-stats">{titles.length} тайтла · {titles.length} файла</div>
            <button className="sbv-sb1-continue" aria-label={`Продолжить просмотр: ${featured.title}`} onClick={() => { setSelected(featured); setPage("home"); }}>
              <img src={featured.poster} alt="" className="sbv-sb1-continue-img" aria-hidden="true" />
              <div className="sbv-sb1-continue-body">
                <div className="sbv-sb1-cap">Продолжить</div>
                <div className="sbv-sb1-cap-sub">{featured.title}</div>
                <div className="sbv-sb1-progress"><div className="sbv-sb1-progress-bar" /></div>
              </div>
            </button>
            <div className="sbv-sb1-status">
              <span className="sbv-sb1-status-dot" aria-hidden="true" />
              <span>Статус библиотеки: синхронизировано</span>
            </div>
          </footer>
        </motion.div>
        <div className="sbv-sb1-view" style={{ marginLeft: open ? 272 : 76, width: `calc(100% - ${open ? 272 : 76}px)` }}>
          {page === "home" ? (
            <main className="sbv-sb1-hero" role="main" aria-label="Главная">
              <div className="sbv-sb1-home-mark">KADR</div>
              <h1 className="sbv-sb1-title">{item.title}</h1>
              <p className="sbv-sb1-meta">{metaOf(item)}</p>
              <p className="sbv-sb1-synopsis">{synopsisOf(item, 190)}</p>
              <div className="sbv-sb1-actions">
                <button className={clsx("sbv-sb1-btn", "sbv-sb1-btn--primary", watching && "sbv-sb1-btn--pressed")} onClick={toggleWatch} aria-pressed={watching}>
                  {watching ? <Play size={14} /> : <Play size={14} />}&nbsp; Смотреть
                </button>
                <button className={clsx("sbv-sb1-btn", "sbv-sb1-btn--outline", inList && "sbv-sb1-btn--pressed")} onClick={toggleList} aria-pressed={inList}>
                  {inList ? <List size={14} /> : <List size={14} />}&nbsp; В список
                </button>
              </div>
            </main>
          ) : (
            <main className="sbv-sb1-page" role="main" aria-label={page}>
              <h1 className="sbv-sb1-h1">{page === "films" ? "Фильмы" : page === "series" ? "Сериалы" : page === "mine" ? "Моё" : page === "settings" ? "Настройки" : "Поиск"}</h1>
              {page === "films" ? (
                <>
                  <p className="sbv-sb1-sub">54 тайтла вашей коллекции</p>
                  <div className="sbv-sb1-set">
                    <label>Показывать фильмы</label>
                    <button className={clsx("sbv-sb1-btn-sm", watching && "sbv-sb1-btn-sm--pressed")} onClick={toggleWatch} aria-pressed={watching}>
                      Включено
                    </button>
                  </div>
                </>
              ) : page === "series" ? (
                <>
                  <p className="sbv-sb1-sub">Сериалы вашей коллекции</p>
                  <div className="sbv-sb1-set">
                    <label>Показывать сериалы</label>
                    <button className={clsx("sbv-sb1-btn-sm", watching && "sbv-sb1-btn-sm--pressed")} onClick={toggleWatch} aria-pressed={watching}>
                      Включено
                    </button>
                  </div>
                </>
              ) : page === "mine" ? (
                <>
                  <p className="sbv-sb1-sub">Ваши сохранённые тайтлы</p>
                  <div className="sbv-sb1-set">
                    <label>В списке</label>
                    <button className={clsx("sbv-sb1-btn-sm", inList && "sbv-sb1-btn-sm--pressed")} onClick={toggleList} aria-pressed={inList}>
                      Включено
                    </button>
                  </div>
                </>
              ) : page === "settings" ? (
                <>
                  <p className="sbv-sb1-sub">Настройки приложения</p>
                  <div className="sbv-sb1-set">
                    <label>Тема оформления</label>
                    <button className="sbv-sb1-btn-sm">Тёмная</button>
                  </div>
                </>
              ) : (
                <>
                  <p className="sbv-sb1-sub">Поиск по коллекции</p>
                  <div className="sbv-sb1-search">
                    <input className="sbv-sb1-input" type="search" placeholder="Название тайтла" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск" />
                  </div>
                  <div className="sbv-sb1-results" role="listbox" aria-label="Результаты поиска">
                    {results.map((t) => (
                      <button key={t.id} className="sbv-sb1-row" role="option" aria-selected={false} onClick={() => { setSelected(t); setQ(t.title); setPage("home"); }}>
                        <img src={t.poster} alt="" className="sbv-sb1-row-img" aria-hidden="true" />
                        <div>
                          <div style={{ fontSize: 13, color: "var(--paper)" }}>{t.title}</div>
                          <div className="sbv-sb1-row-meta">{metaOf(t)}</div>
                        </div>
                      </button>
                    ))}
                    {q && results.length === 0 && <div style={{ padding: 10, fontSize: 12, color: "#a1a1a6" }}>Ничего не найдено</div>}
                  </div>
                </>
              )}
            </main>
          )}
        </div>
      </div>
    </section>
  );
}
