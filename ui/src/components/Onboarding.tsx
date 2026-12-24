import { useEffect, useRef, useState } from "react";
import { FolderPlus, ArrowRight, X } from "lucide-react";

export const ONBOARDED_KEY = "kadr.onboarded";

/** Has the first run already been seen on this browser? Never throws (private mode etc.). */
export function isOnboarded(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return true;
  }
}
export function markOnboarded(): void {
  try {
    window.localStorage.setItem(ONBOARDED_KEY, "1");
  } catch {
    /* storage may be unavailable: onboarding will simply show again */
  }
}

type Props = {
  open: boolean;
  /** True when the language is Russian. */
  ru: boolean;
  /** Called once when the dialog is dismissed by any route (skip, Esc, finish). */
  onClose: () => void;
  /** Step 2 primary: open the settings sheet with the folder field focused. */
  onAddFolder: () => void;
  /** Step 2/3 secondary: look around the TMDB catalog instead. */
  onBrowseCatalog: () => void;
};

const STEPS_RU = [
  {
    kicker: "Первый запуск",
    title: "Ваш личный кинотеатр",
    text: "KADR показывает фильмы и сериалы с этого компьютера. Файлы остаются на месте — приложение ничего не копирует и не отправляет в сеть.",
  },
  {
    kicker: "Библиотека",
    title: "Где лежит кино",
    text: "Укажите папку с видеофайлами — KADR просканирует её, соберёт постеры и разложит фильмы и сериалы по полкам. Папку можно добавить и позже, в настройках.",
  },
  {
    kicker: "Готово",
    title: "Можно смотреть",
    text: "Как только файлы найдутся, они появятся на главной. Прогресс, избранное и настройки хранятся только на этом компьютере.",
  },
];

const STEPS_EN = [
  {
    kicker: "First run",
    title: "Your private cinema",
    text: "KADR plays films and series from this computer. Your files stay where they are — nothing is copied or uploaded.",
  },
  {
    kicker: "Library",
    title: "Where your films live",
    text: "Point KADR at a folder of video files and it will scan them, gather posters and arrange films and series on shelves. You can add a folder later in settings too.",
  },
  {
    kicker: "Done",
    title: "Ready to watch",
    text: "As soon as files are found they appear on the home screen. Progress, favourites and settings are kept on this computer only.",
  },
];

export function Onboarding({ open, ru, onClose, onAddFolder, onBrowseCatalog }: Props) {
  const [step, setStep] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const steps = ru ? STEPS_RU : STEPS_EN;

  // Start from the first step every time the dialog opens; move focus inside.
  useEffect(() => {
    if (!open) return;
    setStep(0);
  }, [open]);

  // Each step brings its own primary action; put keyboard/remote focus on it
  // (the previous step's button unmounts, so focus would otherwise drop to <body>).
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>("[data-ob-primary]")?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [open, step]);

  // Esc closes from anywhere; Tab is trapped inside the dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      const panel = panelRef.current;
      if (e.key !== "Tab" || !panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"),
      ).filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = at + (e.shiftKey ? -1 : 1);
      (next < 0 ? items[items.length - 1] : next >= items.length ? items[0] : items[next]).focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  const s = steps[step];
  const last = step === steps.length - 1;
  const skipLabel = ru ? "Пропустить" : "Skip";
  const nextLabel = ru ? "Далее" : "Next";
  const backLabel = ru ? "Назад" : "Back";
  const doneLabel = ru ? "Готово" : "Done";
  const addLabel = ru ? "Добавить папку" : "Add a folder";
  const catalogLabel = ru ? "Полистать каталог" : "Browse the catalog";
  const noFolderLabel = ru ? "Продолжить без папки" : "Continue without a folder";

  return (
    <div className="ob-layer" role="presentation">
      <div
        className="ob-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ob-title"
        aria-describedby="ob-text"
      >
        <div className="ob-top">
          <span className="ob-mark" aria-hidden="true">KA<span>D</span>R</span>
          <button type="button" className="ob-close" onClick={onClose} aria-label={ru ? "Закрыть" : "Close"}>
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="ob-body" key={step}>
          <span className="ob-kicker">{s.kicker}</span>
          <h2 className="ob-title" id="ob-title">{s.title}</h2>
          <p className="ob-text" id="ob-text">{s.text}</p>
        </div>
        <div className="ob-actions">
          {step === 0 && (
            <button type="button" className="btn btn-primary btn-lg ob-primary" data-ob-primary onClick={() => setStep(1)}>
              {nextLabel}
              <ArrowRight size={17} aria-hidden="true" />
            </button>
          )}
          {step === 1 && (
            <>
              <button type="button" className="btn btn-primary btn-lg ob-primary" data-ob-primary onClick={onAddFolder}>
                <FolderPlus size={17} aria-hidden="true" />
                {addLabel}
              </button>
              <button type="button" className="btn btn-ghost btn-lg" onClick={() => setStep(2)}>
                {noFolderLabel}
              </button>
            </>
          )}
          {last && (
            <>
              <button type="button" className="btn btn-primary btn-lg ob-primary" data-ob-primary onClick={onClose}>
                {doneLabel}
              </button>
              <button type="button" className="btn btn-ghost btn-lg" onClick={onBrowseCatalog}>
                {catalogLabel}
              </button>
            </>
          )}
        </div>
        <div className="ob-foot">
          {step > 0 && (
            <button type="button" className="ob-link" onClick={() => setStep(step - 1)}>
              {backLabel}
            </button>
          )}
          <span className="ob-dots" aria-hidden="true">
            {steps.map((_, i) => (
              <i key={i} className={i === step ? "is-on" : ""} />
            ))}
          </span>
          <span className="ob-count" aria-live="polite">
            {step + 1} / {steps.length}
          </span>
          <button type="button" className="ob-link ob-skip" onClick={onClose}>
            {skipLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
