import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, Check, List, Pause, Play, Plus, Search, Star, X } from "lucide-react";
import clsx from "clsx";
import { featured, metaOf, ratingOf, second, synopsisOf, third } from "../data";
import type { LabTitle, LabVariantProps } from "../types";
import "./SidebarB1.css";
type NavKey = "home" | "movies" | "series" | "mine" | "search" | "settings";

const NAV: { key: NavKey; index: string; label: string; note: string }[] = [
  { key: "home", index: "01", label: "Главная", note: "Вечер начинается здесь" },
  { key: "movies", index: "02", label: "Фильмы", note: "Большое кино на один вечер" },
  { key: "series", index: "03", label: "Сериалы", note: "Истории длиннее одного вечера" },
  { key: "mine", index: "04", label: "Моё", note: "Список просмотра и начатое" },
  { key: "search", index: "05", label: "Поиск", note: "Названия, оригиналы, жанры" },
  { key: "settings", index: "06", label: "Настройки", note: "Качество, звук, интерфейс" },
];
const PAGES: Record<Exclude<NavKey, "home">, { title: string; lead: string; detail: string }> = {
  movies: { title: "Фильмы", lead: "54 тайтла вашей коллекции", detail: "Полнометражное кино для большого экрана — от тихих драм до громких премьер." },
  series: { title: "Сериалы", lead: "Истории, которым нужно время", detail: "Сезоны, которые хочется прожить целиком. Начните с «Аркейна» или вернитесь к любимым героям." },
  mine: { title: "Моё", lead: "Ваш личный сеанс", detail: "Здесь собрано то, что вы отметили, и то, что уже начали смотреть." },
  search: { title: "Поиск", lead: "", detail: "Начните вводить название, оригинал или жанр — коллекция сама найдёт совпадения." },
  settings: { title: "Настройки", lead: "Кино, настроенное под вас", detail: "Качество показа, громкость, язык интерфейса и размер постеров — всё в одном месте." },
};

export function SidebarB1({ titles }: LabVariantProps) {
  const [active, setActive] = useState<NavKey>("home");
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [selected, setSelected] = useState<LabTitle | null>(null);
  const [playing, setPlaying] = useState(false);
  const [saved, setSaved] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const pool = titles.length ? titles : [featured, second, third];
  const shown = selected ?? featured;
  const isSaved = saved.includes(shown.id);
  const score = ratingOf(shown);
  const q = query.trim().toLowerCase();
  const found = pool.filter((item) => !q || [item.title, item.original, item.genres.join(" ")].join(" ").toLowerCase().includes(q)).slice(0, 4);
  const rail = [second, third, ...pool].filter((item, index, all) => all.findIndex((entry) => entry.id === item.id) === index).slice(0, 3);
  const page = active === "home" ? null : PAGES[active];
  const activeIndex = NAV.find((item) => item.key === active)?.index ?? "01";
  const clearTimers = () => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  };
  const closeSheet = (restoreFocus = true) => {
    clearTimers();
    setOpen(false);
    setPinned(false);
    if (restoreFocus) openerRef.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeSheet(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => () => clearTimers(), []);
  const enterRoot = () => {
    if (!closeTimer.current) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const scheduleOpen = () => {
    if (open || openTimer.current) return;
    enterRoot();
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setOpen(true);
      setPinned(false);
    }, 200);
  };
  const cancelOpen = () => {
    if (!openTimer.current) return;
    clearTimeout(openTimer.current);
    openTimer.current = null;
  };
  const leaveRoot = () => {
    if (openTimer.current) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (pinned || !open) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 140);
  };
  const toggleSheet = () => {
    clearTimers();
    if (open) closeSheet(false);
    else { setOpen(true); setPinned(true); }
  };
  const toggleSaved = () => setSaved((list) => (list.includes(shown.id) ? list.filter((id) => id !== shown.id) : [...list, shown.id]));
  const go = (key: NavKey) => { clearTimers(); setActive(key); setPlaying(false); };
  const choose = (item: LabTitle) => {
    clearTimers();
    setSelected(item);
    setActive("home");
    setPlaying(false);
    setQuery("");
    closeSheet(true);
  };
  return (
    <section
      className={clsx("sbv-b1", open && "is-open", pinned && "is-pinned", playing && "is-playing", active !== "home" && "is-page")}
      aria-label="KADR — главная кинотеки"
      onPointerEnter={enterRoot}
      onPointerLeave={leaveRoot}
      onFocusCapture={(event) => {
        if (sheetRef.current?.contains(event.target)) setPinned(true);
      }}
    >
      <aside className="sbv-b1-spine" aria-label="Навигация по выпуску" onPointerEnter={scheduleOpen} onPointerLeave={cancelOpen}>
        <div className="sbv-b1-issue"><span className="sbv-b1-issue-num">07</span><span className="sbv-b1-issue-year">ВЫПУСК 2026</span></div>
        <div className="sbv-b1-mast" aria-hidden="true">KADR</div>
        <nav className="sbv-b1-ticks" aria-label="Разделы кинотеки">
          {NAV.map((item) => (
            <button key={item.key} type="button" title={item.label} aria-label={`${item.index} — ${item.label}`} aria-current={active === item.key ? "page" : undefined} className={clsx("sbv-b1-tick", active === item.key && "is-active")} onClick={() => go(item.key)}>{item.index}</button>
          ))}
        </nav>
        <button ref={openerRef} type="button" className="sbv-b1-open" aria-expanded={open} aria-controls="sbv-b1-sheet" aria-label={open ? "Закрыть оглавление" : "Открыть оглавление"} onClick={toggleSheet}>
          {open ? <X size={19} strokeWidth={1.7} /> : <List size={19} strokeWidth={1.7} />}
          <span>Оглавление</span>
        </button>
      </aside>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div ref={sheetRef} id="sbv-b1-sheet" className="sbv-b1-sheet" role="dialog" aria-label="Оглавление выпуска" initial={{ x: -26, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: -22, opacity: 0 }} transition={{ duration: 0.3, ease: "easeOut" }} onPointerDownCapture={() => setPinned(true)}>
            <div className="sbv-b1-sheet-top">
              <span>КИНОТЕКА / ВЫПУСК 2026</span>
              <button type="button" className="sbv-b1-close" aria-label="Закрыть оглавление" onClick={() => closeSheet(true)}><X size={18} /></button>
            </div>
            <h2 className="sbv-b1-sheet-title">Оглавление</h2>
            <div className="sbv-b1-sheet-rule" />
            <ul className="sbv-b1-list">
              {NAV.map((item) => (
                <li key={item.key} className={clsx("sbv-b1-entry-row", active === item.key && "is-current")}>
                  <button type="button" className={clsx("sbv-b1-entry", active === item.key && "is-current")} aria-current={active === item.key ? "page" : undefined} onClick={() => { setActive(item.key); setPlaying(false); closeSheet(true); }}>
                    <span className="sbv-b1-entry-num">{item.index}</span>
                    <span className="sbv-b1-entry-name">{item.label}</span>
                    <span className="sbv-b1-entry-note">{item.note}</span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="sbv-b1-cover">
              <img src={featured.poster} alt={`Постер «${featured.title}»`} />
              <div><span className="sbv-b1-cover-kicker">На обложке</span><strong className="sbv-b1-cover-title">{featured.title}</strong><span className="sbv-b1-cover-meta">{metaOf(featured)}</span></div>
              <span className="sbv-b1-folio" aria-hidden="true">07</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <main className="sbv-b1-main" id="sbv-b1-main">
        <img className="sbv-b1-backdrop" src={shown.backdrop || second.backdrop || shown.poster} alt="" draggable={false} />
        <div className="sbv-b1-top">
          <div className="sbv-b1-logo"><span className="sbv-b1-logo-mark" aria-hidden="true" />KADR</div>
          <div className="sbv-b1-topmeta"><span>Кинотека</span><span aria-hidden="true">/</span><span>{activeIndex} из 06</span></div>
        </div>
        {active === "home" && page === null ? (
          <div className="sbv-b1-hero">
            <p className="sbv-b1-eyebrow">{playing ? "Сеанс идёт" : `Кинотека · ${shown.kind === "series" ? "сериал" : "фильм"} · ${shown.year}`}</p>
            <h1 className="sbv-b1-title">{shown.title}</h1>
            <div className="sbv-b1-meta">
              <span className="sbv-b1-original">{shown.original}</span>
              <span>{metaOf(shown)}</span>
              {score && <span className="sbv-b1-score"><Star size={13} fill="currentColor" aria-hidden="true" />{score}</span>}
            </div>
            <p className="sbv-b1-synopsis">{synopsisOf(shown, 184)}</p>
            <div className="sbv-b1-actions">
              <button type="button" className="sbv-b1-btn-play" aria-pressed={playing} onClick={() => setPlaying((value) => !value)}>
                {playing ? <Pause size={17} fill="currentColor" aria-hidden="true" /> : <Play size={17} fill="currentColor" aria-hidden="true" />}
                {playing ? "Пауза" : "Смотреть"}
              </button>
              <button type="button" className={clsx("sbv-b1-btn-list", isSaved && "is-saved")} aria-pressed={isSaved} onClick={toggleSaved}>
                {isSaved ? <Check size={17} aria-hidden="true" /> : <Plus size={17} aria-hidden="true" />}
                {isSaved ? "В списке" : "В список"}
              </button>
            </div>
            <p className="sbv-b1-state" aria-live="polite">
              <span className={clsx("sbv-b1-state-dot", playing && "is-live")} aria-hidden="true" />
              {playing ? "Показ запущен — приятного просмотра" : isSaved ? `«${shown.title}» — в вашем списке` : "Готов к просмотру"}
            </p>
          </div>
        ) : page ? (
          <div className="sbv-b1-hero sbv-b1-page">
            <p className="sbv-b1-eyebrow">Кинотека · раздел {activeIndex}</p>
            <h1 className="sbv-b1-title">{page.title}</h1>
            {page.lead && <p className="sbv-b1-lead">{page.lead}</p>}
            <p className="sbv-b1-detail">{page.detail}</p>
            {active === "search" ? (
              <>
                <div className="sbv-b1-search">
                  <Search size={17} aria-hidden="true" />
                  <label className="sbv-b1-sr" htmlFor="sbv-b1-query">Поиск по коллекции</label>
                  <input id="sbv-b1-query" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Название, оригинал или жанр" autoComplete="off" />
                  {query && <button type="button" className="sbv-b1-clear" aria-label="Очистить поиск" onClick={() => setQuery("")}><X size={16} /></button>}
                </div>
                {found.length ? (
                  <ul className="sbv-b1-results" aria-label="Результаты поиска">
                    {found.map((item) => (
                      <li key={item.id}><button type="button" className="sbv-b1-result" onClick={() => choose(item)}><img src={item.poster} alt="" /><span><strong>{item.title}</strong><small>{metaOf(item)}</small></span><span className="sbv-b1-result-go" aria-hidden="true">Открыть →</span></button></li>
                    ))}
                  </ul>
                ) : <p className="sbv-b1-empty" role="status">Ничего не найдено. Попробуйте другое название или жанр.</p>}
              </>
            ) : (
              <div className="sbv-b1-actions">
                <button type="button" className="sbv-b1-btn-list" onClick={() => { setActive("home"); setPlaying(false); }}><ArrowLeft size={16} aria-hidden="true" />На главную</button>
              </div>
            )}
          </div>
        ) : null}
        <div className="sbv-b1-row" aria-label="Из подборки">
          <span className="sbv-b1-row-label">Из подборки</span>
          {rail.map((item) => (
            <button key={item.id} type="button" className="sbv-b1-card" onClick={() => { setSelected(item); go("home"); }}>
              <img src={item.poster} alt="" /><span className="sbv-b1-card-text"><span className="sbv-b1-card-title">{item.title}</span><span className="sbv-b1-card-meta">{item.year} · {item.genres[0]}</span></span>
            </button>
          ))}
        </div>
      </main>
    </section>
  );
}
