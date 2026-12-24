import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, Check, ChevronRight, Film, Pause, Play, Plus, Search, Star, X } from "lucide-react";
import clsx from "clsx";
import { featured, metaOf, ratingOf, second, synopsisOf, third } from "../data";
import type { LabTitle, LabVariantProps } from "../types";
import "./SidebarB2.css";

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

export function SidebarB2({ titles }: LabVariantProps) {
  const [active, setActive] = useState<NavKey>("home");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<LabTitle | null>(null);
  const [playing, setPlaying] = useState(false);
  const [saved, setSaved] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const openerRef = useRef<HTMLButtonElement>(null);
  const pool = titles.length ? titles : [featured, second, third];
  const shown = selected ?? featured;
  const isSaved = saved.includes(shown.id);
  const score = ratingOf(shown);
  const q = query.trim().toLowerCase();
  const found = pool.filter((item) => !q || [item.title, item.original, item.genres.join(" ")].join(" ").toLowerCase().includes(q)).slice(0, 4);
  const frames = [second, third, featured, ...pool].filter((item, index, all) => all.findIndex((entry) => entry.id === item.id) === index).slice(0, 4);
  const page = active === "home" ? null : PAGES[active];
  const activeIndex = NAV.find((item) => item.key === active)?.index ?? "01";

  const closeDeck = () => {
    setOpen(false);
    openerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeDeck();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const pick = (key: NavKey) => {
    setActive(key);
    setPlaying(false);
    closeDeck();
  };

  const choose = (item: LabTitle) => {
    setSelected(item);
    setActive("home");
    setPlaying(false);
    setQuery("");
    closeDeck();
  };

  const toggleSaved = () => {
    setSaved((list) => (list.includes(shown.id) ? list.filter((id) => id !== shown.id) : [...list, shown.id]));
  };

  return (
    <section className={clsx("sbv-b2", open && "is-open", playing && "is-playing", active !== "home" && "is-page")} aria-label="KADR — плёнка кинотеки">
      <aside className="sbv-b2-rail" aria-label="Киноплёнка KADR">
        <div className="sbv-b2-rail-head"><span className="sbv-b2-rail-brand">KADR</span><span className="sbv-b2-rail-format">35 ММ</span></div>
        <motion.div key={`${active}-${shown.id}`} className="sbv-b2-frames" initial={{ y: -18, opacity: 0.5 }} animate={{ y: 0, opacity: 1 }} transition={{ duration: 0.58, ease: [0.22, 0.8, 0.2, 1] }}>
          {frames.map((item, index) => (
            <div key={item.id} className="sbv-b2-frame" title={item.title}>
              <img src={item.backdrop || item.poster} alt="" draggable={false} />
              <span>{index + 1}A</span>
            </div>
          ))}
        </motion.div>
        <button ref={openerRef} type="button" className="sbv-b2-open" aria-expanded={open} aria-controls="sbv-b2-deck" aria-label="Открыть сцены и навигацию" onClick={() => (open ? closeDeck() : setOpen(true))}>
          <Film size={20} strokeWidth={1.7} aria-hidden="true" />
          <span>Сцены</span>
          <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </aside>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div id="sbv-b2-deck" className="sbv-b2-deck" role="dialog" aria-label="Сцены кинотеки" initial={{ x: -340 }} animate={{ x: 0 }} exit={{ x: -346 }} transition={{ type: "spring", stiffness: 310, damping: 34, mass: 0.82 }}>
            <div className="sbv-b2-deck-top">
              <span className="sbv-b2-deck-kicker">KADR · Плёнка · 35 мм</span>
              <button type="button" className="sbv-b2-close" aria-label="Закрыть сцены" onClick={closeDeck}><X size={18} /></button>
            </div>
            <div className="sbv-b2-deck-title">
              <h2>Сцены</h2>
              <p>Выпуск 07 · шесть остановок</p>
            </div>
            <nav className="sbv-b2-scenes" aria-label="Сцены кинотеки">
              {NAV.map((item) => (
                <button key={item.key} type="button" className={clsx("sbv-b2-scene", active === item.key && "is-current")} aria-current={active === item.key ? "page" : undefined} onClick={() => pick(item.key)}>
                  <span className="sbv-b2-scene-no">{item.index}</span>
                  <span className="sbv-b2-scene-text"><small>Сцена {item.index} · {item.note}</small><strong>{item.label}</strong></span>
                  <ChevronRight className="sbv-b2-scene-arrow" size={16} aria-hidden="true" />
                </button>
              ))}
            </nav>
            <div className="sbv-b2-now">
              <img src={featured.poster} alt={`Постер «${featured.title}»`} />
              <div className="sbv-b2-now-body">
                <span className="sbv-b2-now-kicker">Сейчас в проекторе</span>
                <strong className="sbv-b2-now-title">{featured.title}</strong>
                <span className="sbv-b2-now-meta">{metaOf(featured)}</span>
                <div className="sbv-b2-progress" role="progressbar" aria-label="Просмотрено" aria-valuemin={0} aria-valuemax={100} aria-valuenow={38}><span /></div>
                <small className="sbv-b2-now-pct">Просмотрено 38%</small>
              </div>
            </div>
            <div className="sbv-b2-count" aria-label="54 тайтла хранятся локально"><span aria-hidden="true" />54 тайтла · локально</div>
          </motion.div>
        )}
      </AnimatePresence>

      <main className="sbv-b2-main" id="sbv-b2-main">
        <img className="sbv-b2-backdrop" src={shown.backdrop || second.backdrop || shown.poster} alt="" draggable={false} />
        <div className="sbv-b2-top">
          <div className="sbv-b2-logo"><span className="sbv-b2-logo-mark" aria-hidden="true" />KADR</div>
          <div className="sbv-b2-topmeta"><span>Плёнка 07</span><span aria-hidden="true">/</span><span>{activeIndex} из 06</span></div>
        </div>

        {active === "home" && page === null ? (
          <div className="sbv-b2-hero">
            <p className="sbv-b2-eyebrow">{playing ? "Проектор работает" : `Сцена 01 · ${shown.kind === "series" ? "сериал" : "фильм"} · ${shown.year}`}</p>
            <h1 className="sbv-b2-title">{shown.title}</h1>
            <div className="sbv-b2-meta">
              <span className="sbv-b2-original">{shown.original}</span>
              <span>{metaOf(shown)}</span>
              {score && <span className="sbv-b2-score"><Star size={13} fill="currentColor" aria-hidden="true" />{score}</span>}
            </div>
            <p className="sbv-b2-synopsis">{synopsisOf(shown, 184)}</p>
            <div className="sbv-b2-actions">
              <button type="button" className="sbv-b2-btn-play" aria-pressed={playing} onClick={() => setPlaying((value) => !value)}>
                {playing ? <Pause size={17} fill="currentColor" aria-hidden="true" /> : <Play size={17} fill="currentColor" aria-hidden="true" />}
                {playing ? "Пауза" : "Смотреть"}
              </button>
              <button type="button" className={clsx("sbv-b2-btn-list", isSaved && "is-saved")} aria-pressed={isSaved} onClick={toggleSaved}>
                {isSaved ? <Check size={17} aria-hidden="true" /> : <Plus size={17} aria-hidden="true" />}
                {isSaved ? "В списке" : "В список"}
              </button>
            </div>
            <p className="sbv-b2-state" aria-live="polite"><span className={clsx("sbv-b2-state-dot", playing && "is-live")} aria-hidden="true" />{playing ? "Ещё один дубль — приятного просмотра" : isSaved ? `«${shown.title}» — в вашем списке` : "Плёнка заряжена · выпуск 07"}</p>
          </div>
        ) : page ? (
          <div className="sbv-b2-hero sbv-b2-page">
            <p className="sbv-b2-eyebrow">Плёнка · сцена {activeIndex}</p>
            <h1 className="sbv-b2-title">{page.title}</h1>
            {page.lead && <p className="sbv-b2-lead">{page.lead}</p>}
            <p className="sbv-b2-detail">{page.detail}</p>
            {active === "search" ? (
              <>
                <div className="sbv-b2-search">
                  <Search size={17} aria-hidden="true" />
                  <label className="sbv-b2-sr" htmlFor="sbv-b2-query">Поиск по коллекции</label>
                  <input id="sbv-b2-query" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Название, оригинал или жанр" autoComplete="off" />
                  {query && <button type="button" className="sbv-b2-clear" aria-label="Очистить поиск" onClick={() => setQuery("")}><X size={16} /></button>}
                </div>
                {found.length ? (
                  <ul className="sbv-b2-results" aria-label="Результаты поиска">
                    {found.map((item) => (
                      <li key={item.id}><button type="button" className="sbv-b2-result" onClick={() => choose(item)}><img src={item.poster} alt="" /><span><strong>{item.title}</strong><small>{metaOf(item)}</small></span><span className="sbv-b2-result-go" aria-hidden="true">Открыть →</span></button></li>
                    ))}
                  </ul>
                ) : <p className="sbv-b2-empty" role="status">Ничего не найдено. Попробуйте другое название или жанр.</p>}
              </>
            ) : (
              <div className="sbv-b2-actions"><button type="button" className="sbv-b2-btn-list" onClick={() => { setActive("home"); setPlaying(false); }}><ArrowLeft size={16} aria-hidden="true" />На главную</button></div>
            )}
          </div>
        ) : null}
        <div className="sbv-b2-foot" aria-hidden="true"><span>35 мм</span><span>24 кадра в секунду</span><span>KADR · 2026</span></div>
      </main>
    </section>
  );
}
