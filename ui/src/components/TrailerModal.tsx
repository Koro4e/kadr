import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export type TrailerInfo = {
  key: string;
  site: string;
  type: string;
  name: string;
  official: boolean;
  language?: string | null;
  published_at?: string | null;
};

export type TitleMediaInfo = {
  ok?: boolean;
  available: boolean;
  provider?: string | null;
  reason?: string | null;
  trailer?: TrailerInfo | null;
  videos?: TrailerInfo[];
  images?: { backdrops?: string[]; posters?: string[] };
  cast?: { tmdb_id: number; name: string; character?: string | null; profile_path?: string | null }[];
};

const FOCUSABLE =
  'a[href], button:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

/** YouTube privacy-enhanced embed; only ever mounted after an explicit click. */
export function trailerEmbedUrl(key: string): string {
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0`;
}

type Props = {
  trailer: TrailerInfo;
  title: string;
  ru: boolean;
  onClose: () => void;
};

/**
 * Lightbox with the external YouTube iframe. Mounted only while open, so the
 * external player is requested on click and removed on close. Esc closes,
 * Tab stays inside the dialog, focus returns to the opener.
 */
export function TrailerModal({ trailer, title, ru, onClose }: Props) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Focus the Close button (not the iframe): keyboard users land on a
    // predictable control and Esc works immediately.
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKey, true);
      // Return focus to the button that opened the dialog, if it still exists.
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  const embed = trailerEmbedUrl(trailer.key);
  return createPortal(
    <div
      className="tr-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="tr-dialog"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tr-dialog-title"
        aria-describedby="tr-dialog-note"
      >
        <div className="tr-head">
          <div className="tr-head-text">
            <span className="tr-kicker">{ru ? "Трейлер" : "Trailer"}</span>
            <h2 id="tr-dialog-title">{trailer.name || title}</h2>
          </div>
          <button
            type="button"
            ref={closeRef}
            className="tr-close"
            onClick={onClose}
            aria-label={ru ? "Закрыть трейлер" : "Close trailer"}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
        {!trailer.official && (
          <p className="tr-unofficial">
            {ru
              ? "Неофициальный ролик: в TMDB нет официального трейлера, показан лучший трейлер из загруженных сообществом."
              : "Unofficial video: TMDB has no official trailer, so the best community-uploaded trailer is shown."}
          </p>
        )}
        <div className="tr-frame">
          <iframe
            key={trailer.key}
            src={embed}
            title={trailer.name || title}
            allow="accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
        <p className="tr-note" id="tr-dialog-note">
          {ru
            ? "Ролик загружается с YouTube (youtube-nocookie.com) и может передавать запросы во внешний сервис."
            : "This video is loaded from YouTube (youtube-nocookie.com) and may send requests to an external service."}
          {" "}
          <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(trailer.key)}`} target="_blank" rel="noopener noreferrer">
            {ru ? "Открыть на YouTube" : "Open on YouTube"} ↗
          </a>
        </p>
      </div>
    </div>,
    document.body,
  );
}
