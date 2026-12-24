// KADR · «Параметры» плеера (task-67 / R01, R02): шестерёнка в OSD → шит
// «Скорость · Качество · Аудио · Субтитры», подменю скорости 0.25–2×.
// Стили — player-extras.css. Esc/Tab-ловушка обрабатываются здесь; внешние
// клавиши (пробел, K, J/L, F…) пока шит открыт, в App.tsx не срабатывают.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowLeft, Check, Subtitles } from "lucide-react";
import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "../settingsPrefs";

export type PlayerParamsProps = {
  t: (en: string, ru: string) => string;
  open: boolean;
  onClose: () => void;
  ru: boolean;
  speed: PlaybackSpeed;
  onSpeed: (speed: PlaybackSpeed) => void;
  subtitleTracks: { id: string; label?: string | null; language?: string | null }[];
  /** Active track number: 0 = off, 1..N — index+1. */
  subs: number;
  subtitlesActive: boolean;
  onSubtitle: (next: number) => void;
  /** Need a ref to the gear so we can put focus back on it after closing. */
  gearRef: React.RefObject<HTMLButtonElement | null>;
};

export function speedText(s: number): string {
  return `${String(s).replace(".", ",")}×`;
}

type Page = "root" | "speed" | "quality" | "audio" | "subs";

export function PlayerParams({
  t,
  open,
  onClose,
  ru,
  speed,
  onSpeed,
  subtitleTracks,
  subs,
  subtitlesActive,
  onSubtitle,
  gearRef,
}: PlayerParamsProps) {
  const [page, setPage] = useState<Page>("root");
  const panelRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<Page>("root");
  pageRef.current = page;
  const wasOpen = useRef(false);
  const lastPage = useRef<Page>("root");
  const lastRowKey = useRef<string | null>(null);

  // Open → reset to the root page; every page change moves focus inside the panel
  // (so its keydown handler owns Esc/Tab/Backspace); close → focus returns to the gear.
  useEffect(() => {
    if (open && !wasOpen.current) {
      setPage("root");
      lastPage.current = "root";
      requestAnimationFrame(() => {
        const first = panelRef.current?.querySelector<HTMLElement>("button:not([disabled]), [tabindex='0']");
        (first || panelRef.current)?.focus({ preventScroll: true });
      });
    }
    if (!open && wasOpen.current) {
      lastPage.current = "root";
      gearRef.current?.focus({ preventScroll: true });
    }
    if (open && wasOpen.current && page !== lastPage.current) {
      const prev = lastPage.current;
      lastPage.current = page;
      if (page === "root") {
        // Returning from a submenu lands on the row that opened it (or the back button).
        requestAnimationFrame(() => {
          const key = lastRowKey.current;
          const row = key ? panelRef.current?.querySelector<HTMLElement>(`[data-row="${key}"]`) : null;
          if (row && row.offsetParent !== null) row.focus({ preventScroll: true });
          else panelRef.current?.querySelector<HTMLElement>(".pp-back, .pp-row")?.focus({ preventScroll: true });
        });
      } else {
        // Entering a submenu: remember the opener in the root list, then focus the back button.
        if (prev === "root") lastRowKey.current = (document.activeElement as HTMLElement | null)?.dataset?.row ?? null;
        requestAnimationFrame(() => {
          const target = panelRef.current?.querySelector<HTMLElement>(".pp-back") || panelRef.current?.querySelector<HTMLElement>("button");
          target?.focus({ preventScroll: true });
        });
      }
    }
    wasOpen.current = open;
  }, [open, page, gearRef]);

  const go = (next: Page) => {
    setPage(next);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const k = e.key;
    if (k === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (pageRef.current !== "root") go("root");
      else onClose();
      return;
    }
    if (k === "Backspace") {
      // Backspace = «назад» внутри шита, а не выход из плеера.
      e.preventDefault();
      e.stopPropagation();
      if (pageRef.current !== "root") go("root");
      else onClose();
      return;
    }
    if (k === "Tab") {
      // Focus trap: only interactive controls of the open panel take part.
      const items = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])") || [],
      ).filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = (at + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[at === -1 ? 0 : next]?.focus({ preventScroll: true });
    }
  };

  if (!open) return null;
  const title =
    page === "speed"
      ? t("Speed", "Скорость")
      : page === "quality"
        ? t("Quality", "Качество")
        : page === "audio"
          ? t("Audio", "Аудио")
          : page === "subs"
            ? t("Subtitles", "Субтитры")
            : t("Player options", "Параметры");
  const activeSubLabel = subs > 0 && subs <= subtitleTracks.length ? trackName(subtitleTracks[subs - 1], subs, ru) : t("Off", "Выкл");

  return (
    <div
      className="pp-scrim"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        className="pp-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="pp-head">
          {page !== "root" ? (
            <button type="button" className="pp-back" aria-label={t("Back", "Назад")} onClick={() => go("root")}>
              <ArrowLeft size={17} aria-hidden="true" />
            </button>
          ) : null}
          <h2 className="pp-title">{title}</h2>

        </div>

        {page === "root" && (
          <div className="pp-list" role="menu" aria-label={title}>
            <button type="button" className="pp-row" role="menuitem" data-row="pp-speed" aria-haspopup="menu" onClick={() => go("speed")}>
              <span className="pp-row-label">{t("Speed", "Скорость")}</span>
              <span className="pp-row-value">{speedText(speed)}</span>
            </button>
            <button type="button" className="pp-row" role="menuitem" data-row="pp-quality" aria-haspopup="menu" onClick={() => go("quality")}>
              <span className="pp-row-label">{t("Quality", "Качество")}</span>
              <span className="pp-row-value">{t("Auto", "Авто")}</span>
            </button>
            <button type="button" className="pp-row" role="menuitem" data-row="pp-audio" aria-haspopup="menu" onClick={() => go("audio")}>
              <span className="pp-row-label">{t("Audio", "Аудио")}</span>
              <span className="pp-row-value">{t("Track 1", "Дорожка 1")}</span>
            </button>
            <button type="button" className="pp-row" role="menuitem" data-row="pp-subs" aria-haspopup="menu" onClick={() => go("subs")}>
              <span className="pp-row-label">{t("Subtitles", "Субтитры")}</span>
              <span className="pp-row-value">{subtitlesActive ? activeSubLabel : t("Off", "Выкл")}</span>
            </button>
          </div>
        )}

        {page === "speed" && (
          <div className="pp-list" role="menu" aria-label={t("Speed", "Скорость")}>
            {PLAYBACK_SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                role="menuitemradio"
                aria-checked={s === speed}
                className={"pp-row pp-choice" + (s === speed ? " is-on" : "")}
                data-row={`pp-speed-${s}`}
                onClick={() => onSpeed(s)}
              >
                <span className="pp-row-label">{speedText(s)}</span>
                {s === speed ? <Check size={17} aria-hidden="true" /> : null}
              </button>
            ))}

          </div>
        )}

        {page === "quality" && (
          <div className="pp-list" role="menu" aria-label={t("Quality", "Качество")}>
            <button type="button" role="menuitemradio" aria-checked="true" className="pp-row pp-choice is-on" data-row="pp-quality-auto">
              <span className="pp-row-label">{t("Auto (local file)", "Авто (локальный файл)")}</span>
              <Check size={17} aria-hidden="true" />
            </button>
            <p className="pp-note">
              {t("The file is played as is; quality selection is for online streams.", "Файл воспроизводится как есть; выбор качества — для онлайн-потоков.")}
            </p>
          </div>
        )}

        {page === "audio" && (
          <div className="pp-list" role="menu" aria-label={t("Audio", "Аудио")}>
            <button type="button" role="menuitemradio" aria-checked="true" className="pp-row pp-choice is-on" data-row="pp-audio-1">
              <span className="pp-row-label">{t("Track 1", "Дорожка 1")}</span>
              <Check size={17} aria-hidden="true" />
            </button>
            <p className="pp-note">
              {t("Multi-track audio will be available once audio tracks are supported.", "Выбор звуковых дорожек появится вместе с их поддержкой.")}
            </p>
          </div>
        )}

        {page === "subs" && (
          <div className="pp-list" role="menu" aria-label={t("Subtitles", "Субтитры")}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!subtitlesActive}
              className={"pp-row pp-choice" + (!subtitlesActive ? " is-on" : "")}
              data-row="pp-subs-0"
              onClick={() => onSubtitle(0)}
            >
              <span className="pp-row-label">{t("Off", "Выкл")}</span>
              {!subtitlesActive ? <Check size={17} aria-hidden="true" /> : null}
            </button>
            {subtitleTracks.map((track, index) => {
              const on = subtitlesActive && subs === index + 1;
              return (
                <button
                  key={track.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={on}
                  className={"pp-row pp-choice" + (on ? " is-on" : "")}
                  data-row={`pp-subs-${index + 1}`}
                  onClick={() => onSubtitle(index + 1)}
                >
                  <span className="pp-row-label">{trackName(track, index + 1, ru)}</span>
                  {on ? <Check size={17} aria-hidden="true" /> : null}
                </button>
              );
            })}
            {!subtitleTracks.length && (
              <p className="pp-note pp-empty">
                <Subtitles size={15} aria-hidden="true" />
                {t("No subtitle tracks for this file.", "Для этого файла нет дорожек субтитров.")}
              </p>
            )}

          </div>
        )}
      </div>
    </div>
  );
}

function trackName(track: { label?: string | null; language?: string | null }, index: number, ru: boolean): string {
  if (track.label) return String(track.label);
  if (track.language) return String(track.language).toUpperCase();
  return ru ? `Дорожка ${index}` : `Track ${index}`;
}
