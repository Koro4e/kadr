import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Lock, ShieldCheck, X } from "lucide-react";
import {
  KIDS_LOCK_MS,
  KIDS_MAX_ATTEMPTS,
  clearLockout,
  hashPin,
  readLockout,
  samePinHash,
  writeLockout,
} from "./kidsPolicy";

export type KidsPrompt = {
  /** verify — проверить существующий PIN; set — установить/сменить PIN (2 шага). */
  mode: "verify" | "set";
  /** Зачем спрашиваем: влияет на заголовок и подзаголовок. reason="settings" — PIN-гейт шита настроек, "plugins" — раздел «Плагины». */
  reason?: "exit" | "change" | "settings" | "plugins" | "history" | "enter";
  /** Для mode="verify": что сделать после успешной проверки. */
  onVerified?: () => void;
};

type Props = KidsPrompt & {
  t: (en: string, ru: string) => string;
  ru: boolean;
  pinHash: string | null;
  salt: string | null;
  onCancel: () => void;
  /** mode="set": новый PIN подтверждён (родитель сохраняет хэш). */
  onPinSet: (pin: string) => void;
};

const LEN = 4;

const normalizeDigits = (raw: string) => raw.replace(/\D/g, "").slice(0, LEN);

export function KidsPinDialog({ mode, reason, t, ru, pinHash, salt, onCancel, onVerified, onPinSet }: Props) {
  const [digits, setDigits] = useState<string[]>(["", "", "", ""]);
  const [step, setStep] = useState<0 | 1>(0); // set: 0 — новый PIN, 1 — подтверждение
  const [firstPin, setFirstPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const cellsRef = useRef<HTMLDivElement | null>(null);
  const [lockUntil, setLockUntilState] = useState<number>(() => readLockout().until);
  const [now, setNow] = useState<number>(() => Date.now());
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submittedRef = useRef(false);
  /** Актуальный обработчик отмены (в замыкании window-слушателя Esc). */
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const wasLockedRef = useRef(false);

  const lockedMs = Math.max(0, lockUntil - now);
  const locked = lockedMs > 0;
  const secondsLeft = Math.ceil(lockedMs / 1000);

  const code = digits.join("");

  /* Автофокус первой ячейки и возврат фокуса после закрытия. */
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const id = window.setTimeout(() => inputsRef.current[mode === "set" && step === 1 ? 0 : 0]?.focus(), 30);
    return () => {
      window.clearTimeout(id);
      if (opener && opener.isConnected) {
        try {
          opener.focus({ preventScroll: true });
        } catch {}
      }
    };
  }, [mode, step]);

  /* Тикаем только пока действует блокировка. */
  useEffect(() => {
    if (!locked) return;
    const id = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= lockUntil) {
        clearLockout();
        setLockUntilState(0);
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [locked, lockUntil]);

  /* После окончания блокировки (30 с) возвращаем фокус в первую ячейку: пока поля были disabled,
     браузер мог сбросить фокус на body, и ввод PIN с клавиатуры «не работал» бы без клика. */
  useEffect(() => {
    if (wasLockedRef.current && !locked) {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => focusCell(0)));
    }
    wasLockedRef.current = locked;
  }, [locked]);

  /* Esc закрывает диалог, даже если фокус ушёл из него (например, клик по подложке/крестику до возврата фокуса):
     keydown на window в capture-фазе надёжнее пузырящегося onKeyDown на корне диалога. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (busyRef.current) return;
      cancelRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const focusCell = (index: number) => {
    const target = inputsRef.current[Math.max(0, Math.min(LEN - 1, index))];
    if (target) {
      target.focus();
      try {
        target.select();
      } catch {}
    }
  };

  const fail = useCallback(
    (message: string, options: { clear?: boolean } = {}) => {
      setError(message);
      if (options.clear !== false) setDigits(["", "", "", ""]);
      // Тряска через Web Animations API: не пересоздаёт ячейки (key не меняется), поэтому фокус не теряется.
      try {
        const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        cellsRef.current?.animate?.(
          reduce
            ? [{ opacity: 0.6 }, { opacity: 1 }]
            : [
                { transform: "translateX(0)" },
                { transform: "translateX(-7px)" },
                { transform: "translateX(7px)" },
                { transform: "translateX(-4px)" },
                { transform: "translateX(4px)" },
                { transform: "translateX(0)" },
              ],
          { duration: reduce ? 120 : 360, easing: "cubic-bezier(0.36, 0.07, 0.19, 0.97)" },
        );
      } catch {}
      // Возврат фокуса в первую ячейку после коммита React (двойной rAF — надёжнее одного).
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => focusCell(0)));
    },
    [],
  );

  const verify = useCallback(
    async (pin: string) => {
      if (submittedRef.current) return;
      submittedRef.current = true;
      setBusy(true);
      try {
        if (!pinHash || !salt) {
          fail(t("PIN is not set. Ask a parent to create one.", "PIN не установлен. Попросите родителя задать его."));
          return;
        }
        const candidate = await hashPin(pin, salt);
        if (samePinHash(candidate, pinHash)) {
          clearLockout();
          setError("");
          setDigits(["", "", "", ""]);
          submittedRef.current = false;
          setBusy(false);
          onVerified?.();
          return;
        }
        const prev = readLockout();
        const fails = prev.fails + 1;
        if (fails >= KIDS_MAX_ATTEMPTS) {
          const until = Date.now() + KIDS_LOCK_MS;
          writeLockout({ fails, until });
          setNow(Date.now());
          setLockUntilState(until);
          fail(
            t(
              `Too many attempts. Try again in ${Math.ceil(KIDS_LOCK_MS / 1000)} s.`,
              `Слишком много попыток. Попробуйте через ${Math.ceil(KIDS_LOCK_MS / 1000)} с.`,
            ),
          );
        } else {
          writeLockout({ fails, until: 0 });
          const left = KIDS_MAX_ATTEMPTS - fails;
          fail(
            t(
              `Wrong PIN. Attempts left: ${left}.`,
              `Неверный PIN. Осталось попыток: ${left}.`,
            ),
          );
        }
      } finally {
        submittedRef.current = false;
        setBusy(false);
      }
    },
    [fail, onVerified, pinHash, salt, t],
  );

  const submit = useCallback(
    (value: string) => {
      const pin = normalizeDigits(value);
      if (pin.length < LEN || busy || locked) return;
      if (mode === "verify") {
        void verify(pin);
        return;
      }
      if (step === 0) {
        setFirstPin(pin);
        setDigits(["", "", "", ""]);
        setError("");
        setStep(1);
        window.requestAnimationFrame(() => focusCell(0));
        return;
      }
      if (pin !== firstPin) {
        setStep(0);
        setFirstPin("");
        fail(
          t("PINs do not match. Start again.", "PIN-коды не совпадают. Введите заново."),
        );
        return;
      }
      setError("");
      setDigits(["", "", "", ""]);
      onPinSet(pin);
    },
    [busy, fail, firstPin, locked, mode, onPinSet, step, t, verify],
  );

  /* Автопереход: как только все 4 цифры введены — отправляем. */
  useEffect(() => {
    if (code.length === LEN && !locked && !busy) {
      const timer = window.setTimeout(() => submit(code), 60);
      return () => window.clearTimeout(timer);
    }
  }, [code, locked, busy, submit]);

  const onCellChange = (index: number, raw: string) => {
    setError("");
    const typed = normalizeDigits(raw);
    if (!typed) {
      // Очистили ячейку.
      setDigits((prev) => {
        const next = [...prev];
        next[index] = "";
        return next;
      });
      return;
    }
    setDigits((prev) => {
      const next = [...prev];
      for (let i = 0; i < typed.length && index + i < LEN; i++) next[index + i] = typed[i];
      return next;
    });
    const moveTo = Math.min(LEN - 1, index + typed.length);
    focusCell(moveTo);
  };

  const onCellKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    setError("");
    if (e.key === "Backspace") {
      e.preventDefault();
      if (locked || busy) return;
      if (digits[index]) {
        setDigits((prev) => {
          const next = [...prev];
          next[index] = "";
          return next;
        });
        focusCell(index);
      } else if (index > 0) {
        setDigits((prev) => {
          const next = [...prev];
          next[index - 1] = "";
          return next;
        });
        focusCell(index - 1);
      }
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      focusCell(index - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      focusCell(index + 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      submit(code);
    } else if (e.key === " " || e.key === "Spacebar") {
      e.preventDefault();
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const text = normalizeDigits(e.clipboardData.getData("text") || "");
    if (!text) return;
    e.preventDefault();
    if (locked || busy) return;
    setError("");
    const cells = Array.from({ length: LEN }, (_, i) => text[i] || "");
    setDigits(cells);
    focusCell(Math.min(LEN - 1, text.length));
  };

  const onDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onCancel();
      return;
    }
    if (e.key === "Tab") {
      // Фокус-ловушка внутри диалога.
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>('input:not([disabled]), button:not([disabled])'),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeEl = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (activeEl === first || !root.contains(activeEl))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (activeEl === last || !root.contains(activeEl))) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const heading = useMemo(() => {
    if (mode === "set") {
      return step === 0
        ? t("Create a parent PIN", "Придумайте PIN родителя")
        : t("Repeat the PIN", "Повторите PIN");
    }
    switch (reason) {
      case "exit":
        return t("Exit kids mode", "Выйти из детского режима");
      case "change":
        return t("Change the PIN", "Сменить PIN");
      case "settings":
        return t("Parent settings", "Настройки для родителей");
      case "plugins":
        return t("For parents only", "Только для родителей");
      case "history":
        return t("Watch history", "История просмотра");
      case "enter":
        return t("Turn on kids mode", "Включить детский режим");
      default:
        return t("Enter the PIN", "Введите PIN");
    }
  }, [mode, reason, step, t]);

  const lead = useMemo(() => {
    if (mode === "set") {
      return step === 0
        ? t(
            "4 digits. Only a parent should know it. The PIN is stored on this computer as a hash, not as plain text.",
            "4 цифры. Его должен знать только родитель. PIN хранится на этом компьютере в виде хэша, а не открытым текстом.",
          )
        : t("Enter the same 4 digits again.", "Введите те же 4 цифры ещё раз.");
    }
    switch (reason) {
      case "exit":
        return t("Ask a parent to enter the PIN to leave kids mode.", "Попросите родителя ввести PIN, чтобы выйти из детского режима.");
      case "change":
        return t("Enter the current PIN to change it.", "Введите текущий PIN, чтобы изменить его.");
      case "settings":
        return t(
          "Ask a parent to enter the PIN to open settings. Language, import and export, reset and other settings are locked while kids mode is on.",
          "Попросите родителя ввести PIN, чтобы открыть настройки. Пока включён детский режим, язык, импорт и экспорт, сброс и остальные настройки закрыты.",
        );
      case "plugins":
        return t(
          "Ask a parent to enter the PIN to open the online sources section.",
          "Попросите родителя ввести PIN, чтобы открыть раздел онлайн-источников.",
        );
      case "history":
        return t("Ask a parent to enter the PIN to open the watch history.", "Попросите родителя ввести PIN, чтобы открыть историю просмотра.");
      case "enter":
        return t("Ask a parent to enter the PIN to turn on kids mode.", "Попросите родителя ввести PIN, чтобы включить детский режим.");
      default:
        return t("Ask a parent to enter the PIN.", "Попросите родителя ввести PIN.");
    }
  }, [mode, reason, step, t]);

  const titleId = "kids-pin-title";
  const descId = "kids-pin-desc";
  const errorId = "kids-pin-error";

  return (
    <div
      className="kids-pin-layer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="kids-pin-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onKeyDown={onDialogKeyDown}
        onPaste={onPaste}
        lang={ru ? "ru" : "en"}
      >
        <button
          type="button"
          className="kids-pin-close"
          aria-label={t("Close", "Закрыть")}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          <X size={18} aria-hidden="true" />
        </button>
        <div className="kids-pin-icon" aria-hidden="true">
          {mode === "set" ? <ShieldCheck size={22} strokeWidth={1.6} /> : <Lock size={20} strokeWidth={1.6} />}
        </div>
        <div className="kids-pin-kicker">KADR · {t("PARENTS", "РОДИТЕЛЯМ")}</div>
        <h2 id={titleId} className="kids-pin-title">
          {heading}
        </h2>
        <p id={descId} className="kids-pin-lead">
          {lead}
        </p>

        <div
          ref={cellsRef}
          className="kids-pin-cells"
          role="group"
          aria-label={t("Four-digit PIN", "PIN из четырёх цифр")}
          aria-describedby={error ? errorId : undefined}
        >
          {digits.map((digit, index) => (
            <input
              key={index}
              ref={(el) => {
                inputsRef.current[index] = el;
              }}
              className={"kids-pin-cell" + (digit ? " is-filled" : "") + (error ? " is-error" : "")}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={1}
              value={digit}
              disabled={locked || busy}
              aria-label={t(`PIN digit ${index + 1}`, `Цифра PIN ${index + 1}`)}
              aria-invalid={error ? true : undefined}
              onChange={(e) => onCellChange(index, e.target.value)}
              onKeyDown={(e) => onCellKeyDown(index, e)}
              onFocus={(e) => {
                try {
                  e.currentTarget.select();
                } catch {}
              }}
            />
          ))}
        </div>

        <div className="kids-pin-status" id={errorId} role="alert" aria-live="assertive" aria-atomic="true">
          {locked
            ? t(
                `Too many attempts. Try again in ${secondsLeft} s.`,
                `Слишком много попыток. Попробуйте через ${secondsLeft} с.`,
              )
            : error}
        </div>

        <div className="kids-pin-actions">
          <button type="button" className="kids-btn kids-btn-ghost" onClick={onCancel} disabled={busy}>
            {t("Cancel", "Отмена")}
          </button>
          {mode === "set" && (
            <button
              type="button"
              className="kids-btn kids-btn-solid"
              onClick={() => submit(code)}
              disabled={code.length < LEN || busy || locked}
            >
              {step === 0 ? t("Continue", "Далее") : t("Save PIN", "Сохранить PIN")}
            </button>
          )}
        </div>
        <p className="kids-pin-foot">
          {t(
            "5 wrong attempts lock the PIN pad for 30 seconds. Forgot the PIN? Clear KADR's site data in the browser (history and favorites stay on this computer).",
            "5 неверных попыток блокируют ввод PIN на 30 секунд. Забыли PIN? Очистите данные сайта KADR в браузере (история и избранное остаются на этом компьютере).",
          )}
        </p>
      </div>
    </div>
  );
}
