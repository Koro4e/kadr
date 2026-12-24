import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronRight, X, Play, Bookmark } from "lucide-react";
import { clsx } from "clsx";
import type { LabVariantProps } from "../types";
import { featured, second, third, metaOf, ratingOf } from "../data";
import "./SidebarC.css";

const SECTIONS = [
  { key: "01", label: "Главная", ann: "Дом кинотеатра и сеансы" },
  { key: "02", label: "Фильмы", ann: "Художественное кино в коллекции" },
  { key: "03", label: "Сериалы", ann: "Многосерийные истории" },
  { key: "04", label: "Моё", ann: "В списке и просмотренное" },
  { key: "05", label: "Поиск", ann: "Поиск по названию и жанру" },
  { key: "06", label: "Настройки", ann: "Проигрыватель и экран" },
] as const;

type Key = "01" | "02" | "03" | "04" | "05" | "06";

export function SidebarC({ titles }: LabVariantProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<Key>("01");
  const [query, setQuery] = useState("");
  const [watching, setWatching] = useState(false);
  const [watchlist, setWatchlist] = useState<string[]>([]);

  const toggle = useCallback(() => setOpen((o) => !o), []);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  const movieCount = titles.filter((t) => t.kind === "movie").length;
  const seriesCount = titles.filter((t) => t.kind === "series").length;
  const inWatch = (id: string) => watchlist.includes(id);
  const toggleWatch = (id: string) =>
    setWatchlist((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const q = query.trim().toLowerCase();
  const results = q ? titles.filter((t) => t.title.toLowerCase().includes(q)).slice(0, 8) : [];

  const context: Record<Key, string> = {
    "01": "Главная — фильмы и серии вашей коллекции",
    "02": `Фильмы — ${movieCount} тайтла вашей коллекции`,
    "03": `Сериалы — ${seriesCount} тайтла вашей коллекции`,
    "04": `Моё — ${watchlist.length} в списке`,
    "05": q ? `Поиск — «${query.trim()}» · найдено ${results.length}` : "Поиск по коллекции",
    "06": "Настройки проигрывателя и экрана",
  };

  return (
    <div className="sbv-stage" role="region" aria-label="Программка сеансов">
      <div className="sbv-art">
        <img className="sbv-backdrop" src={featured.backdrop} alt="" aria-hidden="true" />
        <div className="sbv-scrim" />
        <div className="sbv-scrim sbv-scrim-left" />
      </div>

      <div className="sbv-home">
        <div className="sbv-kadr">KADR</div>
        <div className="sbv-hero">
          <h1 className="sbv-title">{featured.title}</h1>
          <p className="sbv-meta">
            {metaOf(featured)} · {ratingOf(featured)} · 2026
          </p>
          <div className="sbv-actions">
            <button
              className="sbv-btn sbv-btn-ink"
              aria-pressed={watching}
              onClick={() => setWatching((w) => !w)}
            >
              <Play className="sbv-icon" /> {watching ? "Остановить" : "Смотреть"}
            </button>
            <button
              className="sbv-btn sbv-btn-outline"
              aria-pressed={inWatch(featured.id)}
              onClick={() => toggleWatch(featured.id)}
            >
              <Bookmark className="sbv-icon" /> {inWatch(featured.id) ? "В списке" : "В список"}
            </button>
          </div>
          <p className="sbv-context">{context[active]}</p>
          <p className="sbv-chips">
            <span className="sbv-chip">{second.title}</span>
            <span className="sbv-dot">·</span>
            <span className="sbv-chip">{third.title}</span>
          </p>
        </div>
      </div>

      <button
        className={clsx("sbv-spine", open && "sbv-spine-open")}
        onClick={toggle}
        tabIndex={0}
        aria-expanded={open}
        aria-controls="sbv-sheet"
        aria-label={open ? "Свернуть программку" : "Вытянуть программку"}
      >
        <span className="sbv-spine-body">
          <span className="sbv-kadr-v">KADR</span>
          <span className="sbv-stub">ПРОГРАММА СЕАНСОВ</span>
          <span className="sbv-pull">
            <ChevronRight className="sbv-icon sbv-icon-sm" /> ВЫТЯНУТЬ
          </span>
          <span className="sbv-perf" />
        </span>
        <span className="sbv-stripe" />
      </button>

      <AnimatePresence>
        {open && (
      <motion.div
        className="sbv-sheet"
        id="sbv-sheet"
        initial={{ x: "-100%" }}
        animate={{ x: 0 }}
        exit={{ x: "-100%" }}
        transition={{ type: "spring", stiffness: 280, damping: 30, mass: 0.9 }}
      >
        <div className="sbv-sheet-inner">
          <button className="sbv-tab" onClick={close} aria-label="Закрыть программку">
            <X className="sbv-icon" /> СВЕРНУТЬ
          </button>
          <div className="sbv-issue">
            <span className="sbv-issue-line">ПРОГРАММА · 21.12.2026</span>
            <span className="sbv-issue-line">ЗАЛ 01 · ЛОКАЛЬНЫЙ СЕАНС</span>
          </div>
          <nav className="sbv-nav" aria-label="Разделы программки">
            {SECTIONS.map((item) => {
              const cur = item.key === active;
              return (
                <button
                  key={item.key}
                  className={clsx("sbv-row", cur && "sbv-row-active")}
                  onClick={() => setActive(item.key)}
                  aria-current={cur ? "page" : undefined}
                >
                  <span className="sbv-marker">{item.key}</span>
                  <span className="sbv-row-text">
                    <span className="sbv-label">{item.label}</span>
                    <span className="sbv-ann">{item.ann}</span>
                  </span>
                  {cur && <ChevronRight className="sbv-icon sbv-arrow" />}
                </button>
              );
            })}
          </nav>

          {active === "05" && (
            <div className="sbv-search">
              <label className="sbv-label-small" htmlFor="sbv-q">
                Поиск в коллекции
              </label>
              <input
                id="sbv-q"
                className="sbv-input"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Название фильма или сериала"
              />
              <p className="sbv-hint">
                {q ? `Найдено ${results.length}` : "Введите название"}
              </p>
              <ul className="sbv-results">
                {results.map((t) => (
                  <li key={t.id} className="sbv-result">
                    {t.title} ({t.year})
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="sbv-still">
            <img className="sbv-still-img" src={featured.poster} alt="" />
            <p className="sbv-still-title">{featured.title}</p>
            <p className="sbv-still-meta">{metaOf(featured)}</p>
          </div>

          <div className="sbv-footer">
            {titles.length} тайтла · {titles.length} файла
          </div>
        </div>
      </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
