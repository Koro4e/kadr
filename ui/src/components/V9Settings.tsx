import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  Baby,
  Captions,
  Database,
  FolderOpen,
  Gauge,
  Gem,
  Info,
  Monitor,
  Play,
  Smartphone,
  X,
} from "lucide-react";
import { V9Remote } from "./V9Remote";

type Props = {
  t: (en: string, ru: string) => string;
  ru: boolean;
  initialTab?: "general" | "remote";
  onClose: () => void;
  onEnabled: (enabled: boolean) => void;
  onLanguage: () => void;
  onMotion: () => void;
  navLayout: "top" | "side";
  onNavLayout: (layout: "top" | "side") => void;
  onResume: () => void;
  onAutoplay: () => void;
  onSkipIntro: () => void;
  onSpeed: (speed: 1 | 1.25 | 1.5 | 2) => void;
  onSubs: () => void;
  onSubSize: (size: "small" | "medium" | "large") => void;
  onSubBg: (bg: "none" | "translucent" | "solid") => void;
  onSubOffset: (deltaMs: number) => void;
  onReminders: () => void;
  prefs: {
    reducedMotion: boolean;
    resume: boolean;
    autoplayNext: boolean;
    skipIntro: boolean;
    playbackSpeed: number;
    subsEnabled: boolean;
    subtitleSize: "small" | "medium" | "large";
    subtitleBackground: "none" | "translucent" | "solid";
    subtitleOffsetMs: number;
    calendarReminders: boolean;
  };
  titleCount: number;
  libraryFiles: number;
  demo: boolean;
  androidHost: boolean;
  onAndroidRescan: () => void;
  folder: string;
  scanBusy: boolean;
  scanError: string;
  scanMessage: string;
  onFolder: (value: string) => void;
  onScan: () => void;
  dataBusy: boolean;
  dataMessage: string;
  dataError: string;
  onExport: () => void;
  onImport: () => void;
  onReset: () => void;
  kids: ReactNode;
  credit: ReactNode;
};

type SectionId =
  | "general"
  | "interface"
  | "playback"
  | "subtitles"
  | "sources"
  | "remote"
  | "kids"
  | "data"
  | "about";

const SECTIONS: { id: SectionId; en: string; ru: string; icon: ReactNode; group: "top" | "sys" }[] = [
  { id: "general", en: "Overview", ru: "Обзор", icon: <Gem size={18} aria-hidden="true" />, group: "top" },
  { id: "interface", en: "Interface", ru: "Интерфейс", icon: <Monitor size={18} aria-hidden="true" />, group: "top" },
  { id: "playback", en: "Playback", ru: "Воспроизведение", icon: <Play size={18} aria-hidden="true" />, group: "top" },
  { id: "subtitles", en: "Subtitles", ru: "Субтитры", icon: <Captions size={18} aria-hidden="true" />, group: "top" },
  { id: "remote", en: "Remote control", ru: "Пульт", icon: <Smartphone size={18} aria-hidden="true" />, group: "sys" },
  { id: "sources", en: "Library & sources", ru: "Библиотека и источники", icon: <Database size={18} aria-hidden="true" />, group: "sys" },
  { id: "kids", en: "Kids mode", ru: "Детский режим", icon: <Baby size={18} aria-hidden="true" />, group: "sys" },
  { id: "data", en: "Data", ru: "Данные", icon: <FolderOpen size={18} aria-hidden="true" />, group: "sys" },
  { id: "about", en: "About", ru: "О приложении", icon: <Info size={18} aria-hidden="true" />, group: "sys" },
];

const SETTINGS_FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusablesIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(SETTINGS_FOCUSABLE)).filter(
    (el) => !el.closest("[inert]") && !el.hasAttribute("hidden") && el.getClientRects().length > 0,
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="v9-row">
      <div className="v9-row__text">
        <span className="v9-row__label">{label}</span>
        {hint && <span className="v9-row__hint">{hint}</span>}
      </div>
      <div className="v9-row__ctrl">{children}</div>
    </div>
  );
}

// These live at module scope on purpose: components declared inside V9Settings get a new
// identity on every render, so React remounts their DOM and the focused control drops to <body>.
function Toggle({
  on,
  onClick,
  label,
  id,
  t,
}: {
  on: boolean;
  onClick: () => void;
  label: string;
  id: string;
  t: (en: string, ru: string) => string;
}) {
  return (
    <button
      type="button"
      id={id}
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={"v9-toggle" + (on ? " is-on" : "")}
      onClick={onClick}
    >
      <span className="v9-toggle__dot" aria-hidden="true" />
      <span className="v9-toggle__label">{on ? t("On", "Включено") : t("Off", "Выключено")}</span>
    </button>
  );
}

type SegmentedProps<T extends string | number> = {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
};

function Segmented<T extends string | number>({ value, options, onChange, label }: SegmentedProps<T>) {
  return (
    <span className="v9-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          className={"v9-seg__opt" + (o.value === value ? " is-on" : "")}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

function NavGroup({
  list,
  label,
  active,
  onPick,
  t,
}: {
  list: typeof SECTIONS;
  label: string;
  active: SectionId;
  onPick: (id: SectionId) => void;
  t: (en: string, ru: string) => string;
}) {
  return (
    <div className="v9-settings__navgroup">
      <div className="v9-settings__navlabel">{label}</div>
      {list.map((s) => (
        <button
          key={s.id}
          type="button"
          id={"v9cat-" + s.id}
          className={"v9-settings__item" + (active === s.id ? " is-active" : "")}
          aria-current={active === s.id ? "page" : undefined}
          onClick={() => onPick(s.id)}
        >
          <span className="v9-settings__item-icon" aria-hidden="true">{s.icon}</span>
          <span className="v9-settings__item-label">{t(s.en, s.ru)}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * «Настройки» — полноценный раздел с категориями (как в Apple TV / Plex):
 * слева список категорий, справа содержимое выбранной категории.
 * Открывается из левой панели, ведёт себя как отдельный экран, а не модалка.
 */
export function V9Settings(props: Props) {
  const { t, initialTab, onClose, onEnabled, prefs, kids, credit } = props;
  const [active, setActive] = useState<SectionId>(initialTab === "remote" ? "remote" : "general");

  useEffect(() => {
    if (initialTab) setActive(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const title = (id: SectionId) => {
    const s = SECTIONS.find((x) => x.id === id);
    return s ? t(s.en, s.ru) : "";
  };

  const offsetLabel = (ms: number) => {
    const s = (ms / 1000).toFixed(1).replace(".", ",");
    return `${ms > 0 ? "+" : ""}${s} с`;
  };

  const renderBody = () => {
    switch (active) {
      case "general":
        return (
          <>
            <div className="v9-glass v9-intro">
              <div>
                <h3>{t("KADR — your private cinema", "KADR — частный кинотеатр")}</h3>
                <p>
                  {props.androidHost
                    ? t(
                        "Everything here is local: your files, progress and preferences stay on this phone.",
                        "Всё здесь локальное: файлы, прогресс и предпочтения остаются на этом телефоне.",
                      )
                    : t(
                        "Everything here is local: your files, progress and preferences stay on this computer.",
                        "Всё здесь локальное: файлы, прогресс и предпочтения остаются на этом компьютере.",
                      )}
                </p>
              </div>
              <div className="v9-stats">
                <div className="v9-stat"><b>{props.titleCount}</b><span>{t("titles in the collection", "тайтлов в коллекции")}</span></div>
                <div className="v9-stat"><b>{props.libraryFiles}</b><span>{t("local video files", "локальных видеофайлов")}</span></div>
              </div>
            </div>
            <div className="v9-quick">
              <button type="button" className="v9-quickcard" onClick={() => setActive("remote")}>
                <Smartphone size={22} aria-hidden="true" />
                <b>{t("Phone remote", "Пульт в телефоне")}</b>
                <span>{t("Scan the QR code and control this screen from your phone", "QR-код — и этот экран под управлением телефона")}</span>
              </button>
              <button type="button" className="v9-quickcard" onClick={() => setActive("sources")}>
                <Database size={22} aria-hidden="true" />
                <b>
                  {props.androidHost
                    ? t("Videos on the phone", "Видео на телефоне")
                    : t("Library & sources", "Библиотека и источники")}
                </b>
                <span>
                  {props.androidHost
                    ? t("Search for videos on this phone automatically", "Автоматический поиск видео на этом телефоне")
                    : t("Folders with films and series on this computer", "Папки с фильмами и сериалами на этом компьютере")}
                </span>
              </button>
              <button type="button" className="v9-quickcard" onClick={() => setActive("interface")}>
                <Monitor size={22} aria-hidden="true" />
                <b>{t("Interface", "Интерфейс")}</b>
                <span>{t("Language and reduced motion", "Язык и уменьшение движения")}</span>
              </button>
            </div>
          </>
        );
      case "interface":
        return (
          <>
            <h3 className="v9-group-title">{t("Interface", "Интерфейс")}</h3>
            <div className="v9-glass v9-list">
              <Row label={t("Language", "Язык")}>
                <button type="button" className="v9-btn" onClick={props.onLanguage}>
                  {props.ru ? "English" : "Русский"}
                </button>
              </Row>
              <Row label={t("Reduce motion", "Уменьшить движение")} hint={t("Turns off cross-fades and slide animations", "Отключает кроссфейды и слайдовые анимации")}>
                <Toggle on={prefs.reducedMotion} onClick={props.onMotion} label={t("Reduce motion", "Уменьшить движение")} id="settingMotion" t={t} />
              </Row>
              <Row
                label={t("Navigation panel", "Панель навигации")}
                hint={t(
                  "Side rail suits TVs and remotes; the top bar gives the picture full width",
                  "Боковая колонка удобнее для ТВ и пульта; верхняя панель отдаёт кадру всю ширину",
                )}
              >
                <Segmented
                  label={t("Navigation panel", "Панель навигации")}
                  value={props.navLayout}
                  onChange={(v) => props.onNavLayout(v as "top" | "side")}
                  options={[
                    { value: "top", label: t("Top", "Сверху") },
                    { value: "side", label: t("Side", "Сбоку") },
                  ]}
                />
              </Row>
            </div>
          </>
        );
      case "playback":
        return (
          <>
            <h3 className="v9-group-title">{t("Playback", "Воспроизведение")}</h3>
            <div className="v9-glass v9-list">
              <Row label={t("Remember where I stopped", "Запоминать место просмотра")} hint={t("Resume from the exact second next time", "Продолжать с той же секунды в следующий раз")}>
                <Toggle on={prefs.resume} onClick={props.onResume} label={t("Remember where I stopped", "Запоминать место просмотра")} id="setting2" t={t} />
              </Row>
              <Row label={t("Autoplay next episode", "Автозапуск следующей серии")} hint={t("Start the next episode when the current one ends", "Включать следующую серию после окончания текущей")}>
                <Toggle on={prefs.autoplayNext} onClick={props.onAutoplay} label={t("Autoplay next episode", "Автозапуск следующей серии")} id="settingAutoplay" t={t} />
              </Row>
              <Row label={t("Skip intro", "Пропускать интро")} hint={t("Show the skip button during the opening credits", "Показывать кнопку пропуска во время вступления")}>
                <Toggle on={prefs.skipIntro} onClick={props.onSkipIntro} label={t("Skip intro", "Пропускать интро")} id="settingSkipIntro" t={t} />
              </Row>
              <Row label={t("Default speed", "Скорость по умолчанию")}>
                <Segmented
                  label={t("Default speed", "Скорость по умолчанию")}
                  value={prefs.playbackSpeed}
                  onChange={(v) => props.onSpeed(v as 1 | 1.25 | 1.5 | 2)}
                  options={[
                    { value: 1, label: "1×" },
                    { value: 1.25, label: "1,25×" },
                    { value: 1.5, label: "1,5×" },
                    { value: 2, label: "2×" },
                  ]}
                />
              </Row>
            </div>
          </>
        );
      case "subtitles":
        return (
          <>
            <h3 className="v9-group-title">{t("Subtitles", "Субтитры")}</h3>
            <div className="v9-glass v9-list">
              <Row label={t("Subtitles", "Субтитры")} hint={t("Turn subtitles on for every film where they are available", "Включать субтитры во всех фильмах, где они есть")}>
                <Toggle on={prefs.subsEnabled} onClick={props.onSubs} label={t("Subtitles", "Субтитры")} id="setting1" t={t} />
              </Row>
              <Row label={t("Subtitle size", "Размер субтитров")}>
                <Segmented
                  label={t("Subtitle size", "Размер субтитров")}
                  value={prefs.subtitleSize}
                  onChange={props.onSubSize}
                  options={[
                    { value: "small", label: t("Small", "Мелкий") },
                    { value: "medium", label: t("Medium", "Средний") },
                    { value: "large", label: t("Large", "Крупный") },
                  ]}
                />
              </Row>
              <Row label={t("Caption background", "Фон субтитров")}>
                <Segmented
                  label={t("Caption background", "Фон субтитров")}
                  value={prefs.subtitleBackground}
                  onChange={props.onSubBg}
                  options={[
                    { value: "none", label: t("None", "Нет") },
                    { value: "translucent", label: t("Soft", "Мягкий") },
                    { value: "solid", label: t("Solid", "Плотный") },
                  ]}
                />
              </Row>
              <Row label={t("Subtitle sync", "Синхронизация субтитров")} hint={t("Shift the cues earlier or later than the video", "Сдвинуть реплики раньше или позже видео")}>
                <span className="v9-stepper">
                  <button type="button" className="v9-stepper__btn" onClick={() => props.onSubOffset(-100)} aria-label={t("Earlier", "Раньше")}>−0,1 с</button>
                  <b>{offsetLabel(prefs.subtitleOffsetMs)}</b>
                  <button type="button" className="v9-stepper__btn" onClick={() => props.onSubOffset(100)} aria-label={t("Later", "Позже")}>+0,1 с</button>
                </span>
              </Row>
            </div>
            <div className="v9-glass v9-caption-preview" aria-hidden="true">
              <span className="v9-caption-preview__cap" data-bg={prefs.subtitleBackground} data-size={prefs.subtitleSize}>
                {t("Example: the film begins", "Пример: сеанс начинается")}
              </span>
            </div>
          </>
        );
      case "sources":
        return (
          <>
            <h3 className="v9-group-title">
              {props.androidHost ? t("Videos on the phone", "Видео на телефоне") : t("Folders", "Папки")}
            </h3>
            <div className="v9-glass v9-list">
              <div className="v9-libcard">
                <div className="v9-libcard__row"><span>{t("Titles in the catalogue", "Тайтлов в каталоге")}</span><b>{props.titleCount}</b></div>
                <div className="v9-libcard__row"><span>{t("Local video files", "Локальных видеофайлов")}</span><b>{props.libraryFiles}</b></div>
              </div>
              {props.demo ? (
                <p className="v9-note">
                  {t("Demo mode keeps everything in memory: scanning real folders is off.", "Демо-режим работает только в памяти: сканирование реальных папок недоступно.")}
                </p>
              ) : props.androidHost ? (
                <>
                  <p className="v9-note">
                    {t(
                      "KADR finds videos in Movies, Download, DCIM and other folders on this phone by itself. Files are read in place and never moved.",
                      "KADR сам находит видео в папках «Фильмы», «Загрузки», DCIM и других на телефоне. Файлы читаются на месте и не перемещаются.",
                    )}
                  </p>
                  <div className="v9-folder">
                    <button
                      type="button"
                      id="v9AndroidRescan"
                      className="v9-btn v9-btn--silver"
                      onClick={props.onAndroidRescan}
                      disabled={props.scanBusy}
                    >
                      <FolderOpen size={16} aria-hidden="true" />
                      {props.scanBusy
                        ? t("Searching…", "Ищем…")
                        : t("Find videos on the phone", "Найти видео на телефоне")}
                    </button>
                  </div>
                  {props.scanError && <p className="scan-error" role="alert">{props.scanError}</p>}
                  {props.scanMessage && <p className="scan-ok" role="status">{props.scanMessage}</p>}
                </>
              ) : (
                <>
                  <div className="v9-folder">
                    <FolderOpen size={18} aria-hidden="true" />
                    <input
                      id="setting3"
                      value={props.folder}
                      onChange={(e) => props.onFolder(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") props.onScan(); }}
                      placeholder={t("D:\\Movies", "D:\\Фильмы")}
                      aria-label={t("Folder path", "Путь к папке")}
                      disabled={props.scanBusy}
                    />
                    <button type="button" className="v9-btn v9-btn--silver" onClick={props.onScan} disabled={props.scanBusy}>
                      {props.scanBusy ? t("Scanning…", "Сканируем…") : t("Scan folder", "Сканировать")}
                    </button>
                  </div>
                  {props.scanError && <p className="scan-error" role="alert">{props.scanError}</p>}
                  {props.scanMessage && <p className="scan-ok" role="status">{props.scanMessage}</p>}
                </>
              )}
            </div>
          </>
        );
      case "data":
        return (
          <>
            <h3 className="v9-group-title">{t("Data", "Данные")}</h3>
            <div className="v9-glass v9-list">
              <p className="v9-note">
                {t(
                  "Export is a JSON backup of favorites, history, positions and settings. Import replaces the current lists with the backup.",
                  "Экспорт — JSON-копия избранного, истории, позиций и настроек. Импорт заменяет текущие списки данными из копии.",
                )}
              </p>
              <div className="v9-datarow">
                <button type="button" className="v9-btn" onClick={props.onExport} disabled={props.dataBusy}>{t("Export data", "Экспортировать данные")}</button>
                <button type="button" className="v9-btn" onClick={props.onImport} disabled={props.dataBusy}>{t("Import data", "Импортировать данные")}</button>
                <button type="button" className="v9-btn v9-btn--danger" onClick={props.onReset} disabled={props.dataBusy}>{t("Reset watch progress", "Сбросить прогресс просмотра")}</button>
              </div>
              {props.dataError && <p className="scan-error" role="alert">{props.dataError}</p>}
              {props.dataMessage && <p className="scan-ok" role="status">{props.dataMessage}</p>}
            </div>
          </>
        );
      case "kids":
        return (
          <>
            <h3 className="v9-group-title">{t("Kids mode", "Детский режим")}</h3>
            <div className="v9-glass v9-list v9-list--kids">{kids}</div>
          </>
        );
      case "about":
        return (
          <>
            <h3 className="v9-group-title">{t("About", "О приложении")}</h3>
            <div className="v9-glass v9-list">
              <div className="v9-about">
                <div className="v9-about__mark" aria-hidden="true">KADR<span>TV</span></div>
                <div>
                  <b>{t("KADR — private cinema", "KADR — частный кинотеатр")}</b>
                  <p>{t("Local-first media library. Version 9 · silver glass.", "Локальная медиатека. Версия 9 · серебряное стекло.")}</p>
                </div>
              </div>
              <div className="v9-about__credit">{credit}</div>
            </div>
          </>
        );
      case "remote":
        return <V9Remote t={t} onEnabled={onEnabled} />;
    }
  };

  // D-pad / arrow navigation: ↑↓ walk the category list or the controls of the open
  // category, → leaves the list for the pane, ← returns to the active category.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    const k = e.key;
    if (k !== "ArrowUp" && k !== "ArrowDown" && k !== "ArrowLeft" && k !== "ArrowRight") return;
    const target = e.target as HTMLElement;
    const section = e.currentTarget;
    const nav = section.querySelector<HTMLElement>(".v9-settings__nav");
    const pane = section.querySelector<HTMLElement>(".v9-settings__pane");
    if (nav && target.closest(".v9-settings__nav")) {
      e.stopPropagation();
      const list = Array.from(section.querySelectorAll<HTMLElement>(".v9-settings__item"));
      const item = target.closest<HTMLElement>(".v9-settings__item");
      const at = item ? list.indexOf(item) : -1;
      if (k === "ArrowUp" || k === "ArrowDown") {
        e.preventDefault();
        if (!list.length) return;
        const next = list[(Math.max(0, at) + (k === "ArrowDown" ? 1 : -1) + list.length) % list.length];
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: "nearest" });
      } else if (k === "ArrowRight") {
        e.preventDefault();
        const controls = focusablesIn(pane);
        const first = controls.find((c) => !c.classList.contains("v9-settings__close")) || controls[0];
        first?.focus({ preventScroll: true });
        first?.scrollIntoView({ block: "nearest" });
      } else {
        e.preventDefault();
      }
      return;
    }
    if (!pane || !target.closest(".v9-settings__pane")) return;
    e.stopPropagation();
    const controls = focusablesIn(pane);
    const control = (target.closest<HTMLElement>(SETTINGS_FOCUSABLE) || target) as HTMLElement;
    const at = controls.indexOf(control);
    const isText =
      control.matches('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]), textarea') ||
      control.isContentEditable;
    if (isText && (k === "ArrowLeft" || k === "ArrowRight")) return; // caret keeps moving inside the field
    if (k === "ArrowUp" || k === "ArrowDown") {
      e.preventDefault();
      if (at < 0) {
        controls[0]?.focus({ preventScroll: true });
        return;
      }
      const next = controls[at + (k === "ArrowDown" ? 1 : -1)];
      if (next) {
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: "nearest" });
      }
      return;
    }
    const row = control.closest<HTMLElement>(".v9-row__ctrl, .v9-seg, .v9-stepper");
    if (row) {
      const group = focusablesIn(row);
      const next = group[group.indexOf(control) + (k === "ArrowRight" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: "nearest" });
        return;
      }
      if (k === "ArrowRight") {
        e.preventDefault();
        return;
      }
    }
    if (k === "ArrowLeft") {
      e.preventDefault();
      const activeNav =
        section.querySelector<HTMLElement>(".v9-settings__item.is-active") ||
        section.querySelector<HTMLElement>(".v9-settings__item");
      activeNav?.focus({ preventScroll: true });
    } else {
      e.preventDefault();
    }
  };

  return (
    <section className="v9-settings" role="region" aria-label={t("Settings", "Настройки")} onKeyDown={onKeyDown}>
      <header className="v9-settings__hero">
        <span className="v9-settings__kicker">{t("KADR · Preferences", "KADR · Настройки")}</span>
        <h1 className="v9-settings__title">{t("Settings", "Настройки")}</h1>
        <div className="v9-settings__chips">
          <span className="v9-chip">{t("Local only", "Только локально")}</span>
          <span className="v9-chip">{t("Changes apply instantly", "Изменения применяются сразу")}</span>
        </div>
      </header>
      <div className="v9-settings__layout">
        <nav className="v9-settings__nav" aria-label={t("Settings categories", "Категории настроек")}>
          <NavGroup list={SECTIONS.filter((s) => s.group === "top")} label={t("Player", "Плеер")} active={active} onPick={setActive} t={t} />
          <NavGroup list={SECTIONS.filter((s) => s.group === "sys")} label={t("System", "Система")} active={active} onPick={setActive} t={t} />
        </nav>
        <div className="v9-settings__pane" role="tabpanel" aria-label={title(active)}>
          <div className="v9-settings__pane-head">
            <div>
              <span className="v9-settings__kicker">{t("KADR · Settings", "KADR · Настройки")}</span>
              <h2>{title(active)}</h2>
            </div>
            <button type="button" className="v9-iconbtn v9-settings__close" onClick={onClose} aria-label={t("Close settings", "Закрыть настройки")}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          {renderBody()}
        </div>
      </div>
    </section>
  );
}

void Gauge;
