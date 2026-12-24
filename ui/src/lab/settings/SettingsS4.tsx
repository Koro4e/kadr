import { useEffect, useRef, useState, type ReactNode } from "react";
import NumberFlow from "@number-flow/react";
import type { LabVariantProps } from "../types";
import { featured } from "../data";
import {
  Check, Folder, FolderPlus, Info, Library, LoaderCircle, Monitor, Play,
  ScanLine, Search, Settings2, ShieldCheck, X, type LucideIcon,
} from "lucide-react";
import "./SettingsS4.css";

type Lang = "ru" | "en";
type Quality = "1080p" | "4K";
type ScanState = "idle" | "scanning" | "done";
type SectionId = "interface" | "playback" | "library" | "system";
type RowId =
  | "language" | "motion" | "subtitles" | "resume" | "quality"
  | "path" | "addFolder" | "scan" | "api" | "storage" | "tmdb" | "version";

const SECTION_ORDER: readonly SectionId[] = ["interface", "playback", "library", "system"];
const SECTION_ICON: Record<SectionId, LucideIcon> = {
  interface: Monitor,
  playback: Play,
  library: Library,
  system: Info,
};
const SECTION_ROWS: Record<SectionId, readonly RowId[]> = {
  interface: ["language", "motion"],
  playback: ["subtitles", "resume", "quality"],
  library: ["path", "addFolder", "scan"],
  system: ["api", "storage", "tmdb", "version"],
};
const LANGUAGE_OPTIONS: readonly { value: Lang; label: string }[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];
const QUALITY_OPTIONS: readonly { value: Quality; label: string }[] = [
  { value: "1080p", label: "1080p" },
  { value: "4K", label: "4K" },
];

function normalize(value: string) {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е").trim();
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`stv-s4-switch${checked ? " is-on" : ""}`} onClick={() => onChange(!checked)}>
      <span className="stv-s4-switch-knob" aria-hidden="true" />
    </button>
  );
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: readonly { value: T; label: string }[]; onChange: (next: T) => void; label: string }) {
  return (
    <div className="stv-s4-seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={value === option.value} className={`stv-s4-seg-btn${value === option.value ? " is-active" : ""}`} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

const COPY = {
  ru: {
    eyebrow: "ДИСПЕТЧЕР KADR",
    title: "Настройки",
    homeTitle: "Кино, которое остаётся",
    homeSub: "Истории, которые хочется пересматривать.",
    homeKicker: "ОРИГИНАЛ KADR · 2026",
    navLabel: "Разделы настроек",
    navHeading: "Настройки",
    localMode: "Локальный режим",
    searchPlaceholder: "Поиск по настройкам…",
    searchAria: "Поиск по настройкам",
    clearSearch: "Очистить поиск",
    close: "Закрыть настройки",
    reopen: "Открыть настройки",
    reopenHint: "ДИСПЕТЧЕР KADR",
    sections: { interface: "Интерфейс", playback: "Воспроизведение", library: "Библиотека", system: "О системе" },
    notes: {
      interface: "Язык и характер движения интерфейса",
      playback: "Картина, звук и ваши предпочтения",
      library: "Личная коллекция и её источник",
      system: "Локальные данные и служебные сведения",
    },
    rows: {
      language: "Язык интерфейса", motion: "Уменьшить движение", subtitles: "Субтитры",
      resume: "Возобновление просмотра", quality: "Качество воспроизведения",
      path: "Путь к библиотеке", addFolder: "Папки библиотеки", scan: "Сканирование",
      api: "Локальный API", storage: "Хранение данных", tmdb: "Атрибуция TMDB", version: "Версия",
    },
    hints: {
      language: "Язык подписей и системных сообщений KADR",
      motion: "Минимум анимаций и плавных переходов",
      subtitles: "Показывать дорожку субтитров поверх кадра",
      resume: "Продолжать просмотр с последней остановки",
      quality: "Предпочтительное разрешение для вашей коллекции",
      path: "Рабочая папка, из которой KADR читает фильмы",
      addFolder: "Подключите ещё один каталог с фильмами",
      scan: "Пересобрать индекс фильмов и сериалов",
      api: "Отклик встроенного сервиса на этом устройстве",
      storage: "Настройки, история и библиотека остаются на компьютере",
      tmdb: "This product uses the TMDB API but is not endorsed or certified by TMDB.",
      version: "KADR · сборка 2026.12",
    },
    searchTitle: "Результаты поиска",
    searchIntro: "Подходящие строки во всех разделах",
    searchIndex: "ПОИСК",
    emptyTitle: "Ничего не найдено",
    emptyHint: "Попробуйте другое слово или очистите поиск.",
    resetSearch: "Сбросить поиск",
    addFolder: "Добавить папку",
    folderConnected: "Папка подключена",
    scanButton: "Сканировать",
    scanBusy: "Сканируем…",
    scanIdle: "Индекс ещё не собран",
    scanDone: "54 файла · 54 тайтла",
    storageValue: "Данные хранятся локально",
    versionValue: "v2.4.1",
    ms: "мс",
    footerTag: "ЛИЧНЫЙ КИНОТЕАТР",
    escHint: "закрыть",
  },
  en: {
    eyebrow: "KADR DISPATCH",
    title: "Settings",
    homeTitle: "Cinema that stays with you",
    homeSub: "Stories worth returning to.",
    homeKicker: "A KADR ORIGINAL · 2026",
    navLabel: "Settings sections",
    navHeading: "Settings",
    localMode: "Local mode",
    searchPlaceholder: "Search settings…",
    searchAria: "Search settings",
    clearSearch: "Clear search",
    close: "Close settings",
    reopen: "Открыть настройки",
    reopenHint: "KADR DISPATCH",
    sections: { interface: "Interface", playback: "Playback", library: "Library", system: "About" },
    notes: {
      interface: "Language and the character of motion",
      playback: "Picture, subtitles and your preferences",
      library: "Your private collection and its source",
      system: "Local data and service details",
    },
    rows: {
      language: "Interface language", motion: "Reduce motion", subtitles: "Subtitles",
      resume: "Resume playback", quality: "Playback quality",
      path: "Library path", addFolder: "Library folders", scan: "Scanning",
      api: "Local API", storage: "Data storage", tmdb: "TMDB attribution", version: "Version",
    },
    hints: {
      language: "Language of KADR labels and system messages",
      motion: "Keep animations and transitions to a minimum",
      subtitles: "Show the subtitle track over the picture",
      resume: "Continue watching from where you stopped",
      quality: "Preferred resolution for your collection",
      path: "Working folder KADR reads movies from",
      addFolder: "Connect one more folder with films",
      scan: "Rebuild the movie and series index",
      api: "Response of the built-in service on this device",
      storage: "Settings, history and library stay on this computer",
      tmdb: "This product uses the TMDB API but is not endorsed or certified by TMDB.",
      version: "KADR · build 2026.12",
    },
    searchTitle: "Search results",
    searchIntro: "Matching rows across every section",
    searchIndex: "SEARCH",
    emptyTitle: "Nothing found",
    emptyHint: "Try another word or clear the search.",
    resetSearch: "Reset search",
    addFolder: "Add folder",
    folderConnected: "Folder connected",
    scanButton: "Scan",
    scanBusy: "Scanning…",
    scanIdle: "Index has not been built yet",
    scanDone: "54 files · 54 titles",
    storageValue: "Data stays on this device",
    versionValue: "v2.4.1",
    ms: "ms",
    footerTag: "PRIVATE CINEMA",
    escHint: "to close",
  },
} as const;

export function SettingsS4(_p: LabVariantProps) {
  const [open, setOpen] = useState(true);
  const [active, setActive] = useState<SectionId>("playback");
  const [query, setQuery] = useState("");
  const [lang, setLang] = useState<Lang>("ru");
  const [reduceMotion, setReduceMotion] = useState(false);
  const [subtitles, setSubtitles] = useState(true);
  const [resume, setResume] = useState(true);
  const [quality, setQuality] = useState<Quality>("1080p");
  const [libraryPath, setLibraryPath] = useState("D:\\Фильмы");
  const [folderConnected, setFolderConnected] = useState(false);
  const [scan, setScan] = useState<ScanState>("idle");
  const [progress, setProgress] = useState(0);
  const [apiMs, setApiMs] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const t = COPY[lang];
  const term = normalize(query);
  const systemVisible = active === "system" || term.length > 0;
  const ActiveIcon = SECTION_ICON[active];
  const allRows = SECTION_ORDER.flatMap((section) =>
    SECTION_ROWS[section].map((id) => ({ id, section, label: t.rows[id], hint: t.hints[id] })),
  );
  const matchedRows = term
    ? allRows.filter((row) => normalize(row.label).includes(term) || normalize(row.hint).includes(term))
    : [];
  const activeIndex = SECTION_ORDER.indexOf(active) + 1;

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable === true;
      if (event.key === "/" && !typing) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (scan !== "scanning") return;
    const timer = window.setInterval(() => setProgress((current) => Math.min(100, current + 5)), 50);
    return () => window.clearInterval(timer);
  }, [scan]);

  useEffect(() => {
    if (scan === "scanning" && progress >= 100) setScan("done");
  }, [scan, progress]);

  useEffect(() => {
    if (!systemVisible) {
      setApiMs(0);
      return;
    }
    if (reduceMotion) {
      setApiMs(3);
      return;
    }
    setApiMs(0);
    const timer = window.setTimeout(() => setApiMs(3), 360);
    return () => window.clearTimeout(timer);
  }, [systemVisible, reduceMotion]);

  const renderCopy = (id: RowId): ReactNode => (
    <div className="stv-s4-row-copy">
      <span className="stv-s4-row-label">{t.rows[id]}</span>
      <span className="stv-s4-row-hint">{t.hints[id]}</span>
    </div>
  );

  const startScan = () => {
    setProgress(0);
    if (reduceMotion) {
      setProgress(100);
      setScan("done");
      return;
    }
    setScan("scanning");
  };

  const renderRow = (id: RowId): ReactNode => {
    switch (id) {
      case "language":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <Segmented
              value={lang}
              options={LANGUAGE_OPTIONS}
              label={t.rows.language}
              onChange={(next) => {
                setLang(next);
                setQuery("");
              }}
            />
          </div>
        );
      case "motion":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <Switch checked={reduceMotion} onChange={setReduceMotion} label={t.rows.motion} />
          </div>
        );
      case "subtitles":
        return (
          <div className="stv-s4-row stv-s4-row--subs" key={id}>
            {renderCopy(id)}
            <Switch checked={subtitles} onChange={setSubtitles} label={t.rows.subtitles} />
            {subtitles && (
              <div className="stv-s4-subs" aria-live="polite">
                <img className="stv-s4-subs-still" src={featured.backdrop} alt="" aria-hidden="true" />
                <span className="stv-s4-subs-tag" aria-hidden="true">LIVE · RU</span>
                <p className="stv-s4-subs-line">— Я не в опасности, Скайлер.</p>
              </div>
            )}
          </div>
        );
      case "resume":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <Switch checked={resume} onChange={setResume} label={t.rows.resume} />
          </div>
        );
      case "quality":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <Segmented value={quality} options={QUALITY_OPTIONS} label={t.rows.quality} onChange={setQuality} />
          </div>
        );
      case "path":
        return (
          <div className="stv-s4-row stv-s4-row--path" key={id}>
            {renderCopy(id)}
            <span className="stv-s4-path-wrap">
              <Folder size={15} aria-hidden="true" />
              <input className="stv-s4-path" type="text" value={libraryPath} aria-label={t.rows.path} spellCheck={false} autoComplete="off" onChange={(event) => setLibraryPath(event.target.value)} />
            </span>
          </div>
        );
      case "addFolder":
        return (
          <div className="stv-s4-row stv-s4-row--grow" key={id}>
            {renderCopy(id)}
            <button type="button" className={`stv-s4-btn${folderConnected ? " is-done" : ""}`} onClick={() => setFolderConnected(true)}>
              {folderConnected ? <Check size={15} aria-hidden="true" /> : <FolderPlus size={15} aria-hidden="true" />}
              <span>{t.addFolder}</span>
            </button>
            {folderConnected && (
              <div className="stv-s4-inline-note" role="status">
                <span className="stv-s4-note-dot" aria-hidden="true" />
                {t.folderConnected}
              </div>
            )}
          </div>
        );
      case "scan":
        return (
          <div className="stv-s4-row stv-s4-row--grow" key={id}>
            {renderCopy(id)}
            <button type="button" className="stv-s4-btn stv-s4-btn--brass" disabled={scan === "scanning"} onClick={startScan}>
              {scan === "scanning" ? <LoaderCircle className="stv-s4-spin" size={15} aria-hidden="true" /> : <ScanLine size={15} aria-hidden="true" />}
              <span>{scan === "scanning" ? t.scanBusy : t.scanButton}</span>
            </button>
            <div className="stv-s4-scan">
              <div className="stv-s4-scan-meta">
                <span>{scan === "idle" ? t.scanIdle : scan === "scanning" ? t.scanBusy : t.scanDone}</span>
                {scan === "scanning" && <span className="stv-s4-scan-pct">{progress}%</span>}
              </div>
              <div className="stv-s4-progress" role="progressbar" aria-label={t.rows.scan} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} aria-valuetext={scan === "done" ? t.scanDone : `${progress}%`}>
                <span className="stv-s4-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            </div>
          </div>
        );
      case "api":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <div className="stv-s4-api" role="img" aria-label={`≈ 3 ${t.ms}`}>
              <span className="stv-s4-pulse" aria-hidden="true"><i /><i /><i /><i /></span>
              <span className="stv-s4-latency" aria-hidden="true">
                <span>≈&nbsp;</span>
                {reduceMotion ? <span>{apiMs}</span> : <NumberFlow value={apiMs} />}
                <span>&nbsp;{t.ms}</span>
              </span>
            </div>
          </div>
        );
      case "storage":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <span className="stv-s4-pill"><ShieldCheck size={15} aria-hidden="true" /><span>{t.storageValue}</span></span>
          </div>
        );
      case "tmdb":
        return (
          <div className="stv-s4-row stv-s4-row--tmdb" key={id}>
            {renderCopy(id)}
            <span className="stv-s4-tmdb-mark" aria-hidden="true">TMDB</span>
          </div>
        );
      case "version":
        return (
          <div className="stv-s4-row" key={id}>
            {renderCopy(id)}
            <span className="stv-s4-version"><span className="stv-s4-version-dot" aria-hidden="true" />{t.versionValue}</span>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className={`stv-root stv-s4${open ? "" : " is-closed"}${reduceMotion ? " is-reduced" : ""}`}>
      <img className="stv-s4-backdrop" src={featured.backdrop} alt="" aria-hidden="true" />
      <div className="stv-s4-home" aria-hidden="true">
        <header className="stv-s4-home-top">
          <div className="stv-s4-wordmark">
            <span className="stv-s4-wordmark-mark" />
            KADR<span className="stv-s4-wordmark-dot">.</span>
          </div>
          <div className="stv-s4-home-right">
            <nav className="stv-s4-home-nav">
              <span>Фильмы</span>
              <span>Подборки</span>
              <span>Библиотека</span>
            </nav>
            <span className="stv-s4-avatar">К</span>
          </div>
        </header>
        <div className="stv-s4-hero">
          <span className="stv-s4-hero-kicker">{t.homeKicker}</span>
          <div className="stv-s4-ghost-title">{t.homeTitle}</div>
          <p className="stv-s4-hero-sub">{t.homeSub}</p>
        </div>
      </div>
      {open ? (
        <div className="stv-s4-stage">
          <section className="stv-s4-panel" role="dialog" aria-modal="true" aria-labelledby="stv-s4-title">
            <header className="stv-s4-head">
              <div className="stv-s4-heading">
                <span className="stv-s4-eyebrow"><span className="stv-s4-eyebrow-mark" aria-hidden="true" />{t.eyebrow}</span>
                <h2 id="stv-s4-title" className="stv-s4-title">{t.title}</h2>
              </div>
              <div className="stv-s4-tools">
                <div className="stv-s4-search" role="search">
                  <Search size={15} aria-hidden="true" />
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    placeholder={t.searchPlaceholder}
                    aria-label={t.searchAria}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  {query ? (
                    <button type="button" className="stv-s4-search-clear" aria-label={t.clearSearch} onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
                      <X size={13} aria-hidden="true" />
                    </button>
                  ) : (
                    <kbd className="stv-s4-key" aria-hidden="true">/</kbd>
                  )}
                </div>
                <button type="button" className="stv-s4-close" aria-label={t.close} onClick={() => setOpen(false)}>
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
            </header>
            <div className="stv-s4-body">
              <nav className="stv-s4-nav" aria-label={t.navLabel}>
                <span className="stv-s4-nav-heading">{t.navHeading}</span>
                <div className="stv-s4-nav-list">
                  {SECTION_ORDER.map((id) => {
                    const Icon = SECTION_ICON[id];
                    const selected = active === id && term.length === 0;
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`stv-s4-nav-item${selected ? " is-active" : ""}`}
                        aria-current={selected ? "page" : undefined}
                        onClick={() => {
                          setActive(id);
                          setQuery("");
                        }}
                      >
                        <span className="stv-s4-nav-icon"><Icon size={16} strokeWidth={1.7} aria-hidden="true" /></span>
                        <span className="stv-s4-nav-text">{t.sections[id]}</span>
                        <span className="stv-s4-nav-mark" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
                <div className="stv-s4-nav-foot">
                  <span className="stv-s4-mode"><i aria-hidden="true" />{t.localMode}</span>
                  <span className="stv-s4-nav-version">{t.versionValue}</span>
                </div>
              </nav>
              <div className="stv-s4-pane" key={term ? "search" : active}>
                {term ? (
                  <div className="stv-s4-results" aria-live="polite">
                    <div className="stv-s4-pane-head">
                      <div>
                        <span className="stv-s4-pane-index">{t.searchIndex}</span>
                        <h3 className="stv-s4-pane-title">{t.searchTitle}</h3>
                        <p className="stv-s4-pane-note">{t.searchIntro}</p>
                      </div>
                      <span className="stv-s4-result-count">{matchedRows.length}</span>
                    </div>
                    {matchedRows.length > 0 ? (
                      SECTION_ORDER.map((section) => {
                        const rows = matchedRows.filter((row) => row.section === section);
                        if (rows.length === 0) return null;
                        return (
                          <section key={section} className="stv-s4-group" aria-labelledby={`stv-s4-group-${section}`}>
                            <div className="stv-s4-group-head">
                              <h4 id={`stv-s4-group-${section}`} className="stv-s4-group-title">{t.sections[section]}</h4>
                              <span className="stv-s4-group-count">{rows.length}</span>
                            </div>
                            <div className="stv-s4-rows">{rows.map((row) => renderRow(row.id))}</div>
                          </section>
                        );
                      })
                    ) : (
                      <div className="stv-s4-empty">
                        <span className="stv-s4-empty-icon"><Search size={18} aria-hidden="true" /></span>
                        <strong className="stv-s4-empty-title">{t.emptyTitle}</strong>
                        <p className="stv-s4-empty-hint">{t.emptyHint}</p>
                        <button type="button" className="stv-s4-btn stv-s4-btn--ghost" onClick={() => setQuery("")}>{t.resetSearch}</button>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="stv-s4-pane-head">
                      <div>
                        <span className="stv-s4-pane-index">{String(activeIndex).padStart(2, "0")} <span className="stv-s4-pane-index-sep">/</span> 04</span>
                        <h3 className="stv-s4-pane-title">{t.sections[active]}</h3>
                        <p className="stv-s4-pane-note">{t.notes[active]}</p>
                      </div>
                      <ActiveIcon className="stv-s4-pane-mark" size={40} strokeWidth={1.05} aria-hidden="true" />
                    </div>
                    <div className="stv-s4-rows">{SECTION_ROWS[active].map((id) => renderRow(id))}</div>
                  </>
                )}
              </div>
            </div>
            <footer className="stv-s4-foot">
              <span className="stv-s4-foot-brand"><i aria-hidden="true" />KADR · {t.footerTag}</span>
              <span className="stv-s4-foot-hint"><kbd>Esc</kbd>{t.escHint}</span>
            </footer>
          </section>
        </div>
      ) : (
        <div className="stv-s4-stage stv-s4-stage--home">
          <span className="stv-s4-reopen-hint">{t.reopenHint}</span>
          <button type="button" className="stv-s4-reopen" onClick={() => setOpen(true)}>
            <span className="stv-s4-reopen-icon"><Settings2 size={19} aria-hidden="true" /></span>
            <span>{t.reopen}</span>
          </button>
          <span className="stv-s4-reopen-sub">KADR · {t.versionValue}</span>
        </div>
      )}
    </div>
  );
}
