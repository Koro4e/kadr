import { useEffect, useMemo, useState } from "react";
import {
  Clapperboard,
  EyeOff,
  Heart,
  PanelLeft,
  Rows3,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import { titles } from "./data";
import type { LabCategory, LabCategoryKey } from "./types";
import { sidebarVariants } from "./sidebar/SidebarLab";
import { settingsVariants } from "./settings/SettingsLab";
import { heroVariants } from "./hero/HeroLab";
import { rowsVariants } from "./rows/RowsLab";

const categories: LabCategory[] = [
  { key: "sidebar", label: "Левая панель", caption: "Навигация, характер, появление", variants: sidebarVariants },
  { key: "settings", label: "Настройки", caption: "Экран управления кинотеатром", variants: settingsVariants },
  { key: "hero", label: "Hero", caption: "Первый экран и его настроение", variants: heroVariants },
  { key: "rows", label: "Главная", caption: "Полки, карточки, листание", variants: rowsVariants },
];

const icons: Record<LabCategoryKey, LucideIcon> = {
  sidebar: PanelLeft,
  settings: SlidersHorizontal,
  hero: Clapperboard,
  rows: Rows3,
};

type Selection = { cat: LabCategoryKey; index: number };

function readHash(): Selection | null {
  const raw = window.location.hash.replace(/^#/, "");
  const [cat, num] = raw.split("-");
  const category = categories.find((item) => item.key === cat);
  const index = Number(num) - 1;
  if (!category || !Number.isInteger(index) || index < 0 || index >= category.variants.length) return null;
  return { cat: category.key, index };
}

export default function Lab() {
  const [selection, setSelection] = useState<Selection>(() => readHash() ?? { cat: "sidebar", index: 0 });
  const [bare, setBare] = useState(false);
  const active = useMemo(
    () => categories.find((item) => item.key === selection.cat) ?? categories[0],
    [selection.cat],
  );
  const variant = active.variants[selection.index] ?? active.variants[0];

  useEffect(() => {
    const wanted = `#${selection.cat}-${selection.index + 1}`;
    if (window.location.hash !== wanted) {
      window.history.replaceState(null, "", wanted);
    }
  }, [selection]);

  useEffect(() => {
    const onHash = () => {
      const next = readHash();
      if (next) setSelection(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']")) return;
      if (event.code === "KeyH") {
        event.preventDefault();
        setBare((value) => !value);
        return;
      }
      if (/^Digit[1-5]$/.test(event.code)) {
        const index = Number(event.code.slice(-1)) - 1;
        setSelection((value) => ({ ...value, index }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={`lab ${bare ? "lab--bare" : ""}`}>
      {!bare && (
        <header className="lab-top">
          <div className="lab-brand" aria-label="KADR, лаборатория дизайна">
            <span className="lab-brand-word">
              KA<span>D</span>R
            </span>
            <span className="lab-brand-tag">лаборатория дизайна</span>
          </div>
          <nav className="lab-tabs" aria-label="Разделы">
            {categories.map((category, index) => {
              const Icon = icons[category.key];
              const selected = category.key === selection.cat;
              return (
                <button
                  key={category.key}
                  type="button"
                  className={`lab-tab ${selected ? "is-active" : ""}`}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => setSelection((value) => ({ cat: category.key, index: Math.min(value.index, category.variants.length - 1) }))}
                >
                  <span className="lab-tab-num">0{index + 1}</span>
                  <Icon size={15} strokeWidth={1.7} aria-hidden="true" />
                  <span className="lab-tab-label">{category.label}</span>
                </button>
              );
            })}
          </nav>
          <div className="lab-hints" aria-label="Горячие клавиши">
            <span><kbd>1</kbd>–<kbd>5</kbd> вариант</span>
            <button type="button" className="lab-bare-btn" onClick={() => setBare(true)}>
              <EyeOff size={13} aria-hidden="true" />
              <kbd>H</kbd> скрыть пульт
            </button>
          </div>
        </header>
      )}

      <section className="lab-stage" aria-label={`${active.label}: ${variant.name}`}>
        <div key={`${active.key}-${variant.id}-${selection.index}`} className="lab-variant">
          <variant.Component titles={titles} />
        </div>
      </section>

      {!bare && (
        <footer className="lab-dock">
          <div className="lab-dock-info">
            <span className="lab-dock-index">{String(selection.index + 1).padStart(2, "0")}</span>
            <div className="lab-dock-copy">
              <div className="lab-dock-title">
                <strong>{variant.name}</strong>
                <span className="lab-dock-stack">{variant.stack.join(" · ")}</span>
              </div>
              <p>{variant.pitch}</p>
            </div>
          </div>
          <div className="lab-chips" role="group" aria-label={`Варианты: ${active.label}`}>
            {active.variants.map((item, index) => (
              <button
                key={item.id}
                type="button"
                className={`lab-chip ${index === selection.index ? "is-active" : ""}`}
                aria-pressed={index === selection.index}
                title={item.name}
                onClick={() => setSelection({ cat: active.key, index })}
              >
                <span>{String(index + 1).padStart(2, "0")}</span>
                <em>{item.name}</em>
              </button>
            ))}
          </div>
        </footer>
      )}

      {bare && (
        <button type="button" className="lab-reveal" onClick={() => setBare(false)}>
          <Heart size={12} aria-hidden="true" />
          <kbd>H</kbd> вернуть пульт
        </button>
      )}
    </div>
  );
}
