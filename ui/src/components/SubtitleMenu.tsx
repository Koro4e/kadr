// KADR · task-69: subtitle picker popover (opened from the CC button on the OSD).
// Lists "Off" + every playable track with language and type badge
// (RU · SDH, EN · CC, RU · AD), marks the active one, and offers sync offset
// controls: −100 ms / +100 ms / Reset (hold a step button to accelerate).
import { useCallback, useEffect, useRef } from "react";
import {
  SUBTITLE_OFFSET_MAX_MS,
  SUBTITLE_OFFSET_STEP_MS,
  normalizeSubtitleOffsetMs,
} from "../settingsPrefs";
import {
  formatOffsetMs,
  languageName,
  trackLanguage,
  trackRowLabel,
  trackTypeBadge,
} from "./subtitleUtils";

export type SubtitleMenuTrack = {
  id: string;
  language?: string;
  label: string;
  format?: string;
  forced?: boolean;
  sdh?: boolean;
  type?: string;
  source?: string;
  provider?: string;
  ok?: boolean;
};

type Props = {
  open: boolean;
  ru: boolean;
  tracks: SubtitleMenuTrack[];
  /** null/empty = subtitles off */
  activeTrackId: string | null;
  offsetMs: number;
  onSelect: (trackId: string | null) => void;
  onOffsetChange: (ms: number) => void;
  onOpenTranscript: () => void;
  /** restoreFocus=false when focus moves elsewhere (e.g. into the transcript search field) */
  onClose: (restoreFocus?: boolean) => void;
  /** keeps the OSD alive while the user interacts with the popover */
  onInteract?: () => void;
};

const Check = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M3.2 8.4l3.1 3.1 6.5-6.9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const CloseX = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
const MinusIcon = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
    <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);
const PlusIcon = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
    <path d="M3 8h10M8 3v10" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);
const TextIcon = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
    <path d="M2.5 4h11M2.5 8h11M2.5 12h7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);
const Chevron = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

type Hold = { startTimer: number; repeatTimer: number; ticks: number; dir: 1 | -1; active: boolean };

export default function SubtitleMenu({
  open,
  ru,
  tracks,
  activeTrackId,
  offsetMs,
  onSelect,
  onOffsetChange,
  onOpenTranscript,
  onClose,
  onInteract,
}: Props) {
  const t = (en: string, ruText: string) => (ru ? ruText : en);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const holdRef = useRef<Hold>({ startTimer: 0, repeatTimer: 0, ticks: 0, dir: 1, active: false });
  const offsetRef = useRef(offsetMs);
  offsetRef.current = offsetMs;
  const changeRef = useRef(onOffsetChange);
  changeRef.current = onOffsetChange;
  const interactRef = useRef(onInteract);
  interactRef.current = onInteract;

  const stopHold = useCallback(() => {
    const h = holdRef.current;
    if (h.startTimer) window.clearTimeout(h.startTimer);
    if (h.repeatTimer) window.clearTimeout(h.repeatTimer);
    h.startTimer = 0;
    h.repeatTimer = 0;
    h.active = false;
  }, []);

  const applyOffset = useCallback((next: number) => {
    const clamped = normalizeSubtitleOffsetMs(next);
    if (clamped !== offsetRef.current) {
      offsetRef.current = clamped;
      changeRef.current(clamped);
    }
    interactRef.current?.();
  }, []);

  // Hold-to-accelerate: one step on press, then repeats start after 420 ms and get
  // faster (and the step grows 100 → 200 → 500 ms) the longer the button is held.
  const beginHold = useCallback(
    (dir: 1 | -1) => {
      stopHold();
      const h = holdRef.current;
      h.active = true;
      h.dir = dir;
      h.ticks = 0;
      const tick = () => {
        if (!h.active) return;
        const step = h.ticks < 5 ? SUBTITLE_OFFSET_STEP_MS : h.ticks < 11 ? 200 : 500;
        h.ticks += 1;
        applyOffset(offsetRef.current + dir * step);
        const delay = h.ticks < 5 ? 260 : h.ticks < 11 ? 170 : h.ticks < 18 ? 110 : 75;
        h.repeatTimer = window.setTimeout(tick, delay);
      };
      h.startTimer = window.setTimeout(tick, 420);
    },
    [applyOffset, stopHold],
  );

  useEffect(() => {
    if (!open) {
      stopHold();
      return;
    }
    const onUp = () => stopHold();
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    window.addEventListener("blur", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("blur", onUp);
      stopHold();
    };
  }, [open, stopHold]);

  // Autofocus the active option whenever the popover opens.
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const opts = Array.from(root.querySelectorAll<HTMLButtonElement>(".kadr-sm-opt"));
      const active = opts.find((el) => el.getAttribute("aria-selected") === "true") || opts[0];
      active?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopHold();
      onClose(true);
      return;
    }
    if (e.key === "Tab") {
      const root = panelRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>("button:not(:disabled), [href], input, [tabindex='0']"),
      ).filter((el) => el.tabIndex !== -1 && !el.hasAttribute("disabled"));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || !root.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !root.contains(active))) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    const target = e.target as HTMLElement | null;
    const inList = Boolean(target?.closest(".kadr-sm-tracks"));
    if (inList && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const root = listRef.current;
      if (!root) return;
      const opts = Array.from(root.querySelectorAll<HTMLButtonElement>(".kadr-sm-opt"));
      if (!opts.length) return;
      e.preventDefault();
      e.stopPropagation();
      const current = opts.indexOf(document.activeElement as HTMLButtonElement);
      let next = current;
      if (e.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % opts.length;
      else if (e.key === "ArrowUp") next = current <= 0 ? opts.length - 1 : current - 1;
      else if (e.key === "Home") next = 0;
      else next = opts.length - 1;
      for (const opt of opts) opt.tabIndex = -1;
      opts[next].tabIndex = 0;
      opts[next].focus();
    }
  };

  if (!open) return null;
  const activeTrack = activeTrackId ? tracks.find((tr) => tr.id === activeTrackId) || null : null;
  const badgeTitle = (badge: string) =>
    badge === "SDH"
      ? t("Subtitles for deaf and hard of hearing", "Субтитры для слабослышащих")
      : badge === "AD"
        ? t("Audio description", "Аудиодескрипция (тифлокомментарий)")
        : t("Closed captions", "Closed captions (CC)");
  const atMin = offsetMs <= -SUBTITLE_OFFSET_MAX_MS;
  const atMax = offsetMs >= SUBTITLE_OFFSET_MAX_MS;

  return (
    <div
      className="kadr-subs-menu"
      role="dialog"
      aria-modal="false"
      aria-label={t("Subtitles and sync", "Субтитры и синхронизация")}
      ref={panelRef}
      onKeyDown={onPanelKeyDown}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        e.stopPropagation();
        onInteract?.();
      }}
      onPointerMove={(e) => {
        e.stopPropagation();
        onInteract?.();
      }}
    >
      <div className="kadr-sm-head">
        <div className="kadr-sm-headtext">
          <span className="kadr-sm-kicker">{t("Subtitles", "Субтитры")}</span>
          <span className="kadr-sm-current">
            {activeTrack ? trackRowLabel(activeTrack, ru) : t("Off", "Выключены")}
          </span>
        </div>
        <button
          type="button"
          className="kadr-sm-close"
          aria-label={t("Close subtitles menu", "Закрыть меню субтитров")}
          onClick={() => {
            stopHold();
            onClose(true);
          }}
        >
          <CloseX />
        </button>
      </div>

      <div className="kadr-sm-section-label" id="kadr-sm-tracks-label">
        {t("Track", "Дорожка")}
        {tracks.length > 0 && (
          <span className="kadr-sm-count">
            {tracks.length} {t("available", tracks.length === 1 ? "доступна" : "доступно")}
          </span>
        )}
      </div>
      <div
        className="kadr-sm-tracks"
        role="listbox"
        aria-labelledby="kadr-sm-tracks-label"
        ref={listRef}
      >
        <button
          type="button"
          role="option"
          aria-selected={activeTrackId === null}
          tabIndex={activeTrackId === null ? 0 : -1}
          data-track-id="__off__"
          className={"kadr-sm-opt kadr-sm-opt-off" + (activeTrackId === null ? " is-active" : "")}
          onClick={() => {
            onSelect(null);
            onInteract?.();
          }}
        >
          <span className="kadr-sm-opt-radio" aria-hidden="true">
            {activeTrackId === null && <Check />}
          </span>
          <span className="kadr-sm-opt-main">
            <span className="kadr-sm-opt-name">{t("Off", "Выкл")}</span>
            <span className="kadr-sm-opt-sub">{t("Hide subtitle text", "Скрыть текст субтитров")}</span>
          </span>
        </button>
        {tracks.map((track) => {
          const badge = trackTypeBadge(track);
          const lang = trackLanguage(track);
          const isActive = track.id === activeTrackId;
          const rowLabel = trackRowLabel(track, ru);
          const meta = [languageName(lang, ru)];
          if (track.format) meta.push(track.format.toUpperCase());
          if (track.provider) meta.push(track.provider);
          return (
            <button
              key={track.id}
              type="button"
              role="option"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              data-track-id={track.id}
              data-track-type={track.type || "subtitles"}
              className={"kadr-sm-opt" + (isActive ? " is-active" : "")}
              onClick={() => {
                onSelect(track.id);
                onInteract?.();
              }}
            >
              <span className="kadr-sm-opt-radio" aria-hidden="true">
                {isActive && <Check />}
              </span>
              <span className="kadr-sm-opt-main">
                <span className="kadr-sm-opt-name">
                  {rowLabel}
                  {badge && (
                    <span
                      className={"kadr-sm-badge is-" + badge.toLowerCase()}
                      title={badgeTitle(badge)}
                    >
                      {badge === "AD" ? t("Audio description", "Тифлокомментарий") : badgeTitle(badge)}
                    </span>
                  )}
                </span>
                <span className="kadr-sm-opt-sub">{meta.join(" · ")}</span>
              </span>
            </button>
          );
        })}
        {tracks.length === 0 && (
          <p className="kadr-sm-empty">
            {t(
              "No subtitle tracks for this video. Put an .srt or .vtt file next to the video.",
              "Для этого видео нет дорожек субтитров. Положите файл .srt или .vtt рядом с видеофайлом.",
            )}
          </p>
        )}
      </div>

      <div className="kadr-sm-offset" role="group" aria-labelledby="kadr-sm-offset-label">
        <div className="kadr-sm-offset-head">
          <span className="kadr-sm-section-label" id="kadr-sm-offset-label">
            {t("Sync", "Синхронизация")}
          </span>
          <output
            className={"kadr-sm-offset-value" + (offsetMs !== 0 ? " is-set" : "")}
            aria-live="polite"
            data-offset-ms={offsetMs}
          >
            {formatOffsetMs(offsetMs, ru)}
          </output>
        </div>
        <div className="kadr-sm-offset-row">
          <button
            type="button"
            className="kadr-sm-step"
            data-offset-dir="-1"
            aria-label={t("Earlier by 100 ms", "Субтитры раньше на 100 мс")}
            aria-disabled={atMin}
            onClick={(e) => {
              if (e.detail === 0) applyOffset(offsetRef.current - SUBTITLE_OFFSET_STEP_MS);
            }}
            onPointerDown={(e) => {
              if (e.pointerType === "mouse" && e.button !== 0) return;
              e.currentTarget.focus({ preventScroll: true });
              e.stopPropagation();
              if (atMin) return;
              applyOffset(offsetRef.current - SUBTITLE_OFFSET_STEP_MS);
              beginHold(-1);
            }}
          >
            <MinusIcon />
            <span>100 {t("ms", "мс")}</span>
          </button>
          <button
            type="button"
            className="kadr-sm-reset"
            disabled={offsetMs === 0}
            onClick={() => {
              stopHold();
              applyOffset(0);
            }}
          >
            {t("Reset", "Сброс")}
          </button>
          <button
            type="button"
            className="kadr-sm-step"
            data-offset-dir="1"
            aria-label={t("Later by 100 ms", "Субтитры позже на 100 мс")}
            aria-disabled={atMax}
            onClick={(e) => {
              if (e.detail === 0) applyOffset(offsetRef.current + SUBTITLE_OFFSET_STEP_MS);
            }}
            onPointerDown={(e) => {
              if (e.pointerType === "mouse" && e.button !== 0) return;
              e.currentTarget.focus({ preventScroll: true });
              e.stopPropagation();
              if (atMax) return;
              applyOffset(offsetRef.current + SUBTITLE_OFFSET_STEP_MS);
              beginHold(1);
            }}
          >
            <span>100 {t("ms", "мс")}</span>
            <PlusIcon />
          </button>
        </div>
        <p className="kadr-sm-hint">
          {t(
            "− makes subtitles earlier, + makes them later. Hold a button to speed up. The value is remembered for every video.",
            "«−» — субтитры раньше, «+» — позже. Удерживайте кнопку, чтобы ускорить шаг. Значение запоминается для всех видео.",
          )}
        </p>
      </div>

      <button
        type="button"
        className="kadr-sm-transcript"
        onClick={() => {
          stopHold();
          onOpenTranscript();
        }}
      >
        <span className="kadr-sm-transcript-icon">
          <TextIcon />
        </span>
        <span className="kadr-sm-transcript-text">
          <span className="kadr-sm-transcript-title">{t("Transcript", "Текст")}</span>
          <span className="kadr-sm-transcript-sub">{t("All lines and search", "Все реплики и поиск")}</span>
        </span>
        <span className="kadr-sm-transcript-chevron">
          <Chevron />
        </span>
      </button>
    </div>
  );
}
