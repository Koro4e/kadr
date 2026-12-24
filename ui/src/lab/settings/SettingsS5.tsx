import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import type { LabVariantProps } from "../types";
import "./SettingsS5.css";

const STOPS = ["720p", "1080p", "4K"] as const;
const CX = 150;
const CY = 150;
const DIAL_TICKS = Array.from({ length: 72 }, (_, i) => {
  const radians = ((i * 5 - 90) * Math.PI) / 180;
  const major = i % 6 === 0;
  const inner = major ? 113 : 119;
  return { x1: CX + inner * Math.cos(radians), y1: CY + inner * Math.sin(radians), x2: CX + 129 * Math.cos(radians), y2: CY + 129 * Math.sin(radians), major };
});
const DIAL_LABELS = STOPS.map((stop, i) => {
  const radians = (((i - (STOPS.length - 1) / 2) * 48 - 90) * Math.PI) / 180;
  return { stop, x: CX + 139 * Math.cos(radians), y: CY + 139 * Math.sin(radians) };
});
const METER_TICKS = Array.from({ length: 15 }, (_, i) => {
  const radians = (-56 + i * 8) * (Math.PI / 180);
  const major = i % 2 === 0;
  const inner = major ? 56 : 60;
  return { x1: 84 + 64 * Math.sin(radians), y1: 78 - 64 * Math.cos(radians), x2: 84 + inner * Math.sin(radians), y2: 78 - inner * Math.cos(radians), major };
});
const REEL_HOLES = [0, 120, 240].map((deg) => {
  const radians = (deg * Math.PI) / 180;
  return { cx: 24 + 9.2 * Math.cos(radians), cy: 24 + 9.2 * Math.sin(radians) };
});

type Section = "interface" | "playback" | "library" | "system";
type Size = "S" | "M" | "L";

const TABS = [
  { id: "interface", index: "01", label: "Интерфейс", title: "Интерфейс" },
  { id: "playback", index: "02", label: "Воспроизведение", title: "Воспроизведение" },
  { id: "library", index: "03", label: "Библиотека", title: "Библиотека" },
  { id: "system", index: "04", label: "Система", title: "Система" },
] as const;

const SIZE_LABELS: Record<Size, string> = { S: "S", M: "M", L: "L" };

type SegOption = { value: string; label: string };
function Segmented({ options, value, onChange, ariaLabel }: { options: readonly SegOption[]; value: string; onChange: (value: string) => void; ariaLabel?: string }) {
  return (
    <div className="stv-s5-seg" role="group" aria-label={ariaLabel ?? undefined}>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          role="button"
          aria-pressed={option.value === value}
          className={`stv-s5-seg-btn ${option.value === value ? "is-active" : ""}`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function MiniSwitch({ checked, label, onChange }: { checked: boolean; label: string; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`stv-s5-mini ${checked ? "is-on" : ""}`} onClick={onChange}>
      <span className="stv-s5-mini-knob" aria-hidden="true" />
    </button>
  );
}

export function SettingsS5(_p: LabVariantProps) {
  const [quality, setQuality] = useState(1);
  const [section, setSection] = useState<Section>("playback");
  const [subs, setSubs] = useState(true);
  const [size, setSize] = useState<Size>("M");
  const [resume, setResume] = useState(true);
  const [language, setLanguage] = useState("ru");
  const [calm, setCalm] = useState(false);
  const [shared, setShared] = useState(false);
  const [folders, setFolders] = useState<string[]>(["D:\\Фильмы"]);
  const [pathInput, setPathInput] = useState("");
  const [libNote, setLibNote] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; index: number } | null>(null);
  const scanTimer = useRef<number | null>(null);
  const pathId = useId();
  const activeTab = TABS.find((tab) => tab.id === section) ?? TABS[1];
  const angle = (quality - 1) * 48;

  const stepQuality = (direction: number) => {
    setQuality((current) => Math.max(0, Math.min(STOPS.length - 1, current + direction)));
  };
  const scan = () => {
    if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
    setScanning(true);
    setScanDone(false);
    scanTimer.current = window.setTimeout(() => {
      setScanning(false);
      setScanDone(true);
      scanTimer.current = null;
    }, 1200);
  };
  const addFolder = () => {
    const next = pathInput.trim();
    if (!next) return;
    const key = next.replace(/[\\/]+$/, "").toLowerCase();
    if (folders.some((folder) => folder.replace(/[\\/]+$/, "").toLowerCase() === key)) {
      setLibNote("Эта папка уже подключена");
      return;
    }
    setFolders((current) => [...current, next]);
    setPathInput("");
    setLibNote("Папка добавлена в очередь сканирования");
  };
  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    drag.current = { x: event.clientX, y: event.clientY, index: quality };
    setDragging(true);
  };
  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.deltaY === 0) return;
    stepQuality(event.deltaY > 0 ? 1 : -1);
  };
  const handleDialKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      stepQuality(-1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      stepQuality(1);
    } else if (event.key === "Home") {
      event.preventDefault();
      setQuality(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setQuality(STOPS.length - 1);
    }
  };

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const start = drag.current;
      if (!start) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      const delta = Math.abs(dy) >= Math.abs(dx) ? -dy : dx;
      const next = Math.max(0, Math.min(STOPS.length - 1, start.index + Math.round(delta / 42)));
      setQuality(next);
    };
    const end = () => {
      if (!drag.current) return;
      drag.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, []);
  useEffect(() => () => {
    if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
  }, []);

  return (
    <div className={`stv-root stv-s5 ${calm ? "stv-s5--calm" : ""}`}>
      <section className="stv-s5-face" aria-label="Проектор">
        <span className="stv-s5-screw stv-s5-screw--tl" aria-hidden="true" />
        <span className="stv-s5-screw stv-s5-screw--tr" aria-hidden="true" />
        <span className="stv-s5-screw stv-s5-screw--bl" aria-hidden="true" />
        <span className="stv-s5-screw stv-s5-screw--br" aria-hidden="true" />
        <div className="stv-s5-brand">
          <span className="stv-s5-logo">KADR</span>
          <span className="stv-s5-serial">35 MM · S5</span>
        </div>
        <p className="stv-s5-kicker">КИНОПРОЕКТОР · ПУЛЬТ УПРАВЛЕНИЯ</p>
        <h1>Проектор</h1>
        <p className="stv-s5-sub">Настройки сеанса</p>
        <div
          className={`stv-s5-dial ${dragging ? "is-dragging" : ""}`}
          role="slider"
          tabIndex={0}
          aria-label="Качество кадра"
          aria-valuemin={0}
          aria-valuemax={STOPS.length - 1}
          aria-valuenow={quality}
          aria-valuetext={STOPS[quality]}
          aria-orientation="vertical"
          onPointerDown={beginDrag}
          onWheel={handleWheel}
          onKeyDown={handleDialKey}
        >
          <svg viewBox="0 0 300 300" aria-hidden="true" focusable="false">
            <defs>
              <radialGradient id="stv-s5-knob-face" cx="34%" cy="24%" r="82%">
                <stop offset="0%" stopColor="#57524a" />
                <stop offset="24%" stopColor="#38342e" />
                <stop offset="58%" stopColor="#201e1a" />
                <stop offset="88%" stopColor="#151411" />
                <stop offset="100%" stopColor="#2d2924" />
              </radialGradient>
              <linearGradient id="stv-s5-knob-bevel" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#7a7060" stopOpacity=".7" />
                <stop offset="35%" stopColor="#2b2722" stopOpacity=".2" />
                <stop offset="70%" stopColor="#080706" stopOpacity=".6" />
                <stop offset="100%" stopColor="#665b4b" stopOpacity=".5" />
              </linearGradient>
              <radialGradient id="stv-s5-marker-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#ffb45c" stopOpacity=".38" />
                <stop offset="100%" stopColor="#ffb45c" stopOpacity="0" />
              </radialGradient>
            </defs>
            {DIAL_TICKS.map((tick, i) => (
              <line key={i} x1={tick.x1} y1={tick.y1} x2={tick.x2} y2={tick.y2} className={tick.major ? "stv-s5-tick stv-s5-tick--major" : "stv-s5-tick"} />
            ))}
            {DIAL_LABELS.map((label, i) => (
              <text key={label.stop} x={label.x} y={label.y} textAnchor="middle" dominantBaseline="middle" className={`stv-s5-dial-label ${i === quality ? "is-active" : ""}`}>{label.stop}</text>
            ))}
            <g className="stv-s5-knob">
              <circle cx="150" cy="150" r="108" fill="url(#stv-s5-knob-bevel)" />
              <circle cx="150" cy="150" r="104" fill="url(#stv-s5-knob-face)" stroke="#090807" strokeWidth="1.5" />
              <circle cx="150" cy="150" r="98" fill="none" stroke="rgba(255,255,255,.08)" strokeWidth="1" />
              <circle cx="150" cy="150" r="74" fill="none" stroke="rgba(0,0,0,.5)" strokeWidth="1" />
              <circle cx="150" cy="150" r="64" fill="rgba(0,0,0,.16)" />
            </g>
            <g transform={`rotate(${angle} 150 150)`}>
              <circle cx="150" cy="58" r="24" fill="url(#stv-s5-marker-glow)" />
              <rect x="148.4" y="43" width="3.2" height="36" rx="1.6" fill="#f5eddc" />
              <circle cx="150" cy="86" r="3.4" fill="#ffb45c" />
            </g>
          </svg>
          <div className="stv-s5-readout" aria-hidden="true">
            <span>КАЧЕСТВО КАДРА</span>
            <strong>{STOPS[quality]}</strong>
            <small>СТОП · {quality + 1} / {STOPS.length}</small>
          </div>
        </div>
        <div className="stv-s5-aux">
          <div className="stv-s5-meter" role="group" aria-label="Индикатор отклика API">
            <svg viewBox="0 0 168 92" role="img" aria-label="Аналоговый индикатор: 3 миллисекунды">
              <defs>
                <linearGradient id="stv-s5-meter-face" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#2b2822" />
                  <stop offset="100%" stopColor="#12110f" />
                </linearGradient>
              </defs>
              <rect x="4" y="4" width="160" height="84" rx="7" fill="url(#stv-s5-meter-face)" stroke="rgba(255,235,200,.12)" />
              <path d="M 30.94 42.21 A 64 64 0 0 1 137.06 42.21" fill="none" stroke="rgba(240,226,200,.2)" strokeWidth="1.4" />
              {METER_TICKS.map((tick, i) => (
                <line key={i} x1={tick.x1} y1={tick.y1} x2={tick.x2} y2={tick.y2} stroke={tick.major ? "rgba(243,231,208,.78)" : "rgba(243,231,208,.36)"} strokeWidth={tick.major ? 1.3 : 1} strokeLinecap="round" />
              ))}
              <text x="27" y="65" textAnchor="middle">0</text>
              <text x="84" y="70" textAnchor="middle">мс</text>
              <text x="141" y="65" textAnchor="middle">8</text>
              <g transform="rotate(-14 84 78)">
                <g className="stv-s5-needle">
                  <line x1="84" y1="80" x2="84" y2="23" stroke="#e8753d" strokeWidth="1.7" strokeLinecap="round" />
                  <line x1="84" y1="78" x2="84" y2="30" stroke="rgba(255,205,150,.35)" strokeWidth=".7" />
                </g>
              </g>
              <circle cx="84" cy="78" r="5.4" fill="#3a342c" stroke="#0d0c0a" strokeWidth="1.2" />
              <circle cx="84" cy="78" r="2.2" fill="#c7b38f" />
            </svg>
            <div className="stv-s5-meter-label"><span className="stv-s5-pilot is-hot" aria-hidden="true" /><span>ОТКЛИК API · 3 мс</span></div>
          </div>
          <div className={`stv-s5-cart ${scanning ? "is-scanning" : ""}`} role="group" aria-label="Катушка библиотеки">
            <div className="stv-s5-cart-top">
              <span className="stv-s5-eyebrow">КАТУШКА БИБЛИОТЕКИ</span>
              <span className={`stv-s5-pilot ${scanning || scanDone ? "is-hot" : ""}`} aria-hidden="true" />
            </div>
            <div className="stv-s5-cart-main">
              <svg className={`stv-s5-reel ${scanning ? "is-spinning" : ""}`} viewBox="0 0 48 48" aria-hidden="true">
                <circle cx="24" cy="24" r="21.5" fill="#2b2722" stroke="#5a5042" strokeWidth="1.2" />
                <circle cx="24" cy="24" r="18" fill="#151310" stroke="rgba(255,255,255,.08)" strokeWidth=".8" />
                {REEL_HOLES.map((hole, i) => (
                  <circle key={i} cx={hole.cx} cy={hole.cy} r="5.8" fill="#2d2923" stroke="rgba(255,225,185,.12)" strokeWidth=".8" />
                ))}
                <circle cx="24" cy="24" r="4.2" fill="#c58a45" stroke="#17130f" strokeWidth="1" />
                <circle cx="22.7" cy="22.6" r="1.15" fill="#ffe4b8" />
                <circle cx="24" cy="24" r="20.2" fill="none" stroke="rgba(240,205,155,.22)" strokeWidth=".7" strokeDasharray="1 2.6" />
              </svg>
              <div className="stv-s5-cart-info">
                <strong>54 файла · 54 тайтла</strong>
                <span className="stv-s5-path" title={folders.join(" · ")}>{folders.length > 1 ? `${folders[0]} +${folders.length - 1}` : folders[0]}</span>
              </div>
            </div>
            <div className="stv-s5-cart-foot">
              <span className={`stv-s5-scanstatus ${scanDone && !scanning ? "is-done" : ""}`} role="status" aria-live="polite">
                {scanning ? "СКАНИРОВАНИЕ…" : scanDone ? "ГОТОВО · 54 ФАЙЛА" : "КАРТРИДЖ ГОТОВ"}
              </span>
              <button type="button" className="stv-s5-btn stv-s5-btn--scan" onClick={scan} disabled={scanning}>{scanning ? "Сканирую…" : "Сканировать"}</button>
            </div>
          </div>
        </div>
      </section>
      <section className="stv-s5-console">
        <div className="stv-s5-tabswrap" role="tablist" aria-label="Разделы настроек">
          {TABS.map((tab) => (
            <button type="button" role="tab" id={`stv-s5-tab-${tab.id}`} aria-controls={`stv-s5-panel-${tab.id}`} aria-selected={section === tab.id} aria-current={section === tab.id ? "true" : undefined} tabIndex={section === tab.id ? 0 : -1} className={`stv-s5-tab ${section === tab.id ? "is-active" : ""}`} onClick={() => setSection(tab.id)}>
              <span className="stv-s5-tab-index">{tab.index}</span>
              <span className="stv-s5-tab-lamp" />
              <span className="stv-s5-tab-label">{tab.label}</span>
            </button>
          ))}
        </div>
        <section className="stv-s5-panel" role="region" aria-labelledby={`stv-s5-tab-${section}`} id={`stv-s5-panel-${section}`}>
          <header className="stv-s5-panel-head">
            <div className="stv-s5-panel-meta">
              <span className="stv-s5-panel-index">СЕКЦИЯ {activeTab.index}</span>
              <h2>{activeTab.title}</h2>
            </div>
            <span className="stv-s5-panel-stamp">KADR · ПУЛЬТ S5</span>
          </header>
          <div className="stv-s5-panel-body">
            {section === "interface" && (
              <div className="stv-s5-list">
                <div className="stv-s5-row">
                  <div className="stv-s5-row-copy">
                    <span className="stv-s5-label">ЯЗЫК ИНТЕРФЕЙСА</span>
                    <p>Меню, подписи и подсказки</p>
                  </div>
                  <Segmented aria-label="Язык интерфейса" options={[{ value: "ru", label: "Русский" }, { value: "en", label: "English" }]} value={language} onChange={(value) => setLanguage(value as "ru" | "en")} />
                </div>
                <div className="stv-s5-row">
                  <div className="stv-s5-row-copy">
                    <span className="stv-s5-label">МЕНЕЕ ДВИЖЕНИЯ</span>
                    <p>{calm ? "Анимации выключены" : "Анимации включены"}</p>
                  </div>
                  <MiniSwitch checked={calm} label="Меньше движения" onChange={() => setCalm((current) => !current)} />
                </div>
              </div>
            )}
            {section === "playback" && (
              <>
                <div className="stv-s5-master">
                  <div className="stv-s5-master-copy">
                    <span className="stv-s5-label">ДОРОЖКА СУБТИТРОВ</span>
                    <h3>Субтитры</h3>
                    <p>{subs ? "Текст отображается поверх кадра · ВКЛ" : "Текст скрыт от зрителя · ВЫКЛ"}</p>
                  </div>
                  <div className="stv-s5-master-switch">
                    <span className="stv-s5-pilot stv-s5-pilot--on" aria-hidden="true" />
                    <button type="button" role="switch" aria-checked={subs} aria-label="Субтитры" className={`stv-s5-bigswitch ${subs ? "is-on" : ""}`} onClick={() => setSubs((current) => !current)}>
                      <span className="stv-s5-switch-lamp stv-s5-switch-lamp--on" aria-hidden="true" />
                      <span className="stv-s5-bat" aria-hidden="true"><span className="stv-s5-bat-grip" /></span>
                      <span className="stv-s5-switch-lamp stv-s5-switch-lamp--off" aria-hidden="true" />
                    </button>
                    <span className="stv-s5-pilot stv-s5-pilot--off" aria-hidden="true" />
                  </div>
                </div>
                <div className="stv-s5-grid">
                  <div className="stv-s5-cell stv-s5-cell--size">
                    <div className="stv-s5-cell-head">
                      <span className="stv-s5-label">ФОРМАТ ТЕКСТА</span>
                      <span className="stv-s5-cell-val">{subs ? SIZE_LABELS[size] : "СКРЫТО"}</span>
                    </div>
                    <div className="stv-s5-cell-row">
                      <h3>Размер субтитров</h3>
                      <Segmented aria-label="Размер субтитров" options={[{ value: "S", label: "S" }, { value: "M", label: "M" }, { value: "L", label: "L" }]} value={size} onChange={(value) => setSize(value as Size)} />
                    </div>
                    <div className={`stv-s5-caption-preview stv-s5-caption-preview--${size.toLowerCase()}`} aria-hidden="true">{subs ? "Титры становятся частью кадра." : "Текст скрыт"}</div>
                  </div>
                  <div className="stv-s5-cell stv-s5-cell--resume">
                    <span className="stv-s5-label">ПАМЯТЬ СЕАНСА</span>
                    <div className="stv-s5-cell-main">
                      <div className="stv-s5-cell-copy"><h3>Продолжать с места остановки</h3><p>Запоминать позицию в фильме между сеансами</p></div>
                      <MiniSwitch checked={resume} label="Продолжать с места остановки" onChange={() => setResume((current) => !current)} />
                    </div>
                    <span className={`stv-s5-state-note ${resume ? "is-on" : ""}`}>{resume ? "Позиция сохраняется" : "Старт с начала кадра"}</span>
                  </div>
                </div>
              </>
            )}
            {section === "library" && (
              <div className="stv-s5-list">
                <div className="stv-s5-row stv-s5-row--path">
                  <div className="stv-s5-row-copy">
                    <span className="stv-s5-label">ПУТЬ К БИБЛИОТЕКЕ</span>
                    <p>Папка с видео для карусели и каталога</p>
                  </div>
                  <div className="stv-s5-row-action">
                    <input type="text" id={pathId} className="stv-s5-input" value={pathInput} placeholder="D:\\Видео" spellCheck={false} onChange={(event) => setPathInput(event.currentTarget.value)} aria-label="Путь к папке" />
                    <button type="button" className="stv-s5-btn stv-s5-btn--ghost" onClick={addFolder} disabled={!pathInput.trim()}>Добавить папку</button>
                  </div>
                </div>
                {folders.map((folder, i) => (
                  <div key={i} className="stv-s5-row stv-s5-row--item">
                    <span className="stv-s5-row-text">{folder}</span>
                    <button type="button" className="stv-s5-btn stv-s5-btn--ghost" onClick={() => setFolders((current) => current.filter((_, index) => index !== i))} aria-label="Удалить папку">Убрать</button>
                  </div>
                ))}
                <div className="stv-s5-row">
                  <div className="stv-s5-row-copy">
                    <span className="stv-s5-label">ДОСТУП К БИБЛИОТЕКЕ</span>
                    <p>{shared ? "Общий доступ в сети" : "Только на этом устройстве"}</p>
                  </div>
                  <MiniSwitch checked={shared} label="Общий доступ к библиотеке" onChange={() => setShared((current) => !current)} />
                </div>
                <div className="stv-s5-row stv-s5-row--scanrow">
                  <button type="button" className="stv-s5-btn stv-s5-btn--scan" onClick={scan} disabled={scanning}>{scanning ? "Сканирую…" : "Сканировать"}</button>
                  <span className={`stv-s5-scanstatus ${scanDone && !scanning ? "is-done" : ""}`} role="status" aria-live="polite">{scanning ? "СКАНИРОВАНИЕ…" : scanDone ? "ГОТОВО · 54 ФАЙЛА" : libNote || ""}</span>
                </div>
              </div>
            )}
            {section === "system" && (
              <div className="stv-s5-list stv-s5-list--system">
                <div className="stv-s5-row stv-s5-row--sys">
                  <span className="stv-s5-label">ЛОКАЛЬНЫЙ API · 3 МС</span>
                  <span className="stv-s5-state-note is-on">Отклик в норме</span>
                </div>
                <div className="stv-s5-row stv-s5-row--sys">
                  <span className="stv-s5-label">ТАЙТЛОВ В БИБЛИОТЕКЕ</span>
                  <span className="stv-s5-state-note">54 тайтла · 54 файла</span>
                </div>
                <div className="stv-s5-row stv-s5-row--sys">
                  <span className="stv-s5-label">ДОСТУП</span>
                  <span className="stv-s5-state-note">{shared ? "Общий доступ" : "Только на этом устройстве"}</span>
                </div>
                <div className="stv-s5-row stv-s5-row--sys stv-s5-row--tmdb">
                  <span className="stv-s5-label tmdb-line">This product uses the TMDB API but is not endorsed or certified by TMDB.</span>
                </div>
                <div className="stv-s5-row stv-s5-row--sys">
                  <span className="stv-s5-label">ВЕРСИЯ ПУЛЬТА</span>
                  <span className="stv-s5-state-note">S5 · stable-v2</span>
                </div>
              </div>
            )}
          </div>
        </section>
      </section>
    </div>
  );
}
