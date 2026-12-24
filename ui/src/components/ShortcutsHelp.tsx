import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { X } from "lucide-react";

type ShortcutsHelpProps = {
  t: (en: string, ru: string) => string;
  onClose: () => void;
};

type ShortcutRow = { keys: string[]; en: string; ru: string };

const ROWS: ShortcutRow[] = [
  { keys: ["←"], en: "At the left edge of a page — open the menu", ru: "У левого края страницы — открыть меню" },
  { keys: ["↑", "↓", "←", "→"], en: "Move between cards, rows and tabs", ru: "Перемещение по карточкам, рядам и вкладкам" },
  { keys: ["Enter"], en: "Open the selected item", ru: "Открыть выбранное" },
  { keys: ["Esc"], en: "Back · close a sheet, the menu or the player", ru: "Назад · закрыть шит, меню или плеер" },
  { keys: ["PgUp", "PgDn"], en: "Scroll one screen up / down", ru: "Пролистать экран вверх / вниз" },
  { keys: ["Home", "End"], en: "Jump to the start / end of the page", ru: "В начало / в конец страницы" },
  { keys: ["Space"], en: "Play or pause in the player", ru: "Пауза или продолжить в плеере" },
  { keys: ["M"], en: "Mute / unmute in the player", ru: "Звук вкл/выкл в плеере" },
  { keys: ["Tab"], en: "Step through buttons and fields", ru: "Переход по кнопкам и полям" },
  { keys: ["/"], en: "Search from any screen", ru: "Поиск с любого экрана" },
  { keys: ["?"], en: "This help (Shift + /)", ru: "Эта подсказка (Shift + /)" },
];

/** Player-only keys (task-66/67, R07): shown under their own heading. */
const PLAYER_ROWS: ShortcutRow[] = [
  { keys: ["K", "Space"], en: "Play or pause", ru: "Пуск / пауза" },
  { keys: ["J", "L"], en: "Back / forward 10 s", ru: "Назад / вперёд на 10 с" },
  { keys: ["←", "→"], en: "Back / forward 5 s (also with the controls visible)", ru: "Назад / вперёд на 5 с (и при видимых кнопках)" },
  { keys: ["↑", "↓"], en: "Volume +5% / −5%", ru: "Громкость +5% / −5%" },
  { keys: ["0", "…", "9"], en: "Jump to 0% … 90% of the film", ru: "Переход к 0% … 90% фильма" },
  { keys: ["Home", "End"], en: "Start / end of the film", ru: "Начало / конец фильма" },
  { keys: ["F"], en: "Fullscreen on / off", ru: "Полный экран вкл / выкл" },
  { keys: ["M"], en: "Mute / unmute", ru: "Звук вкл / выкл" },
  { keys: ["C"], en: "Subtitles on / off (next track)", ru: "Субтитры вкл / выкл (следующая дорожка)" },
  { keys: ["Shift", "N"], en: "Next episode", ru: "Следующая серия" },
  { keys: ["Shift", "P"], en: "Previous episode", ru: "Предыдущая серия" },
  { keys: ["[", "]"], en: "Slower / faster (0.25×–2×)", ru: "Медленнее / быстрее (0.25×–2×)" },
  { keys: [">", "<"], en: "Hold — temporary speed up to 2×, release to restore", ru: "Удержание — временно до 2×, отпустить — вернуть" },
  { keys: ["Backspace"], en: "Reset speed to 1×", ru: "Сбросить скорость на 1×" },
  { keys: [",", "."], en: "Frame back / forward 1/24 s (while paused)", ru: "Кадр назад / вперёд на 1/24 с (на паузе)" },
  { keys: ["Esc"], en: "Close options or fullscreen first, then leave the player", ru: "Сначала закрыть параметры или полный экран, затем выйти из плеера" },
];

/**
 * Модальный оверлей «Клавиши и пульт» (клавиша «?»).
 * role=dialog + aria-modal, ловушка Tab, Esc / «?» закрывают и возвращают фокус.
 */
export function ShortcutsHelp({ t, onClose }: ShortcutsHelpProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // Возврат фокуса после закрытия делает родитель (onClose → rAF), уже после снятия inert.
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "?") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          "button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])",
        ),
      ).filter((node) => node.offsetParent !== null);
      e.preventDefault();
      if (!focusables.length) return;
      const at = focusables.indexOf(document.activeElement as HTMLElement);
      const next = at + (e.shiftKey ? -1 : 1);
      focusables[next < 0 ? focusables.length - 1 : next >= focusables.length ? 0 : next].focus();
    }
  };

  return (
    <div
      className="shortcuts-layer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <button
          ref={closeRef}
          type="button"
          className="shortcuts-close"
          aria-label={t("Close", "Закрыть")}
          onClick={onClose}
        >
          <X aria-hidden="true" size={20} strokeWidth={1.6} />
        </button>
        <div className="shortcuts-kicker">{t("Reference", "Памятка")}</div>
        <h2 className="shortcuts-title" id={titleId}>
          {t("Keys and remote", "Клавиши и пульт")}
        </h2>
        <p className="shortcuts-sub" id={descId}>
          {t(
            "KADR works from a keyboard, a TV remote or a mouse. Here is every key at a glance.",
            "KADR управляется с клавиатуры, пульта ТВ и мыши. Вот все клавиши коротко.",
          )}
        </p>
        <ul className="shortcuts-list" aria-label={t("Keyboard shortcuts", "Горячие клавиши")}>
          {ROWS.map((row) => (
            <li className="shortcuts-row" key={row.keys.join("+")}>
              <span className="shortcuts-keys">
                {row.keys.map((key) => (
                  <kbd className="shortcuts-key" key={key}>
                    {key}
                  </kbd>
                ))}
              </span>
              <span className="shortcuts-desc">{t(row.en, row.ru)}</span>
            </li>
          ))}
        </ul>
        <h3 className="shortcuts-kicker pe-shortcuts-kicker" id={`${titleId}-player`}>
          {t("In the player", "В плеере")}
        </h3>
        <ul
          className="shortcuts-list"
          aria-labelledby={`${titleId}-player`}
          data-shortcuts="player"
          style={{ gridTemplateColumns: "1fr", marginTop: 8 }}
        >
          {PLAYER_ROWS.map((row) => (
            <li className="shortcuts-row" key={`player-${row.keys.join("+")}-${row.en}`}>
              <span className="shortcuts-keys">
                {row.keys.map((key) => (
                  <kbd className="shortcuts-key" key={key}>
                    {key}
                  </kbd>
                ))}
              </span>
              <span className="shortcuts-desc">{t(row.en, row.ru)}</span>
            </li>
          ))}
        </ul>
        <p className="shortcuts-foot">
          {t("Press Esc or ? to close.", "Нажмите Esc или ?, чтобы закрыть.")}
        </p>
      </div>
    </div>
  );
}
