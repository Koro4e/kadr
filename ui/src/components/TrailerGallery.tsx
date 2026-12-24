import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";

type Props = {
  title: string;
  backdrops: string[];
  ru: boolean;
};

/**
 * «Кадры»: horizontal strip of TMDB backdrops (w780, lazy). Each frame is a
 * button; Enter/Space or a click opens the lightbox at that frame. In the
 * lightbox ArrowLeft/ArrowRight switch frames, Esc closes, a touch swipe on
 * the image moves prev/next, focus returns to the frame that opened it.
 */
export function TrailerGallery({ title, backdrops, ru }: Props) {
  const [openAt, setOpenAt] = useState<number | null>(null);
  const frames = backdrops.slice(0, 8);

  if (frames.length === 0) return null;

  return (
    <section className="tr-gallery" aria-labelledby="tr-gallery-title">
      <div className="tr-gallery-head">
        <h2 className="dv-h2" id="tr-gallery-title">
          {ru ? "Кадры" : "Stills"}
        </h2>
        <span className="tr-gallery-count">
          {frames.length} {ru ? "из фильма · TMDB" : "from the film · TMDB"}
        </span>
      </div>
      <ul className="tr-strip">
        {frames.map((url, index) => (
          <li key={url}>
            <button
              type="button"
              className="tr-frame-btn"
              onClick={() => setOpenAt(index)}
              aria-label={
                ru ? `Открыть кадр ${index + 1} из ${frames.length}` : `Open still ${index + 1} of ${frames.length}`
              }
            >
              <img
                src={url}
                alt={
                  ru
                    ? `Кадр из «${title}», ${index + 1} из ${frames.length}`
                    : `Still from ${title}, ${index + 1} of ${frames.length}`
                }
                loading="lazy"
                decoding="async"
                draggable={false}
              />
            </button>
          </li>
        ))}
      </ul>
      {openAt !== null && (
        <GalleryLightbox
          title={title}
          frames={frames}
          index={openAt}
          ru={ru}
          onIndex={setOpenAt}
          onClose={() => setOpenAt(null)}
        />
      )}
    </section>
  );
}

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function GalleryLightbox({
  title,
  frames,
  index,
  ru,
  onIndex,
  onClose,
}: {
  title: string;
  frames: string[];
  index: number;
  ru: boolean;
  onIndex: (next: number) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onIndexRef = useRef(onIndex);
  const indexRef = useRef(index);
  onCloseRef.current = onClose;
  onIndexRef.current = onIndex;
  indexRef.current = index;
  const touch = useRef<{ x: number; y: number } | null>(null);
  const count = frames.length;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        onIndexRef.current((indexRef.current + 1) % count);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onIndexRef.current((indexRef.current - 1 + count) % count);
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
      // Return focus to the frame button that opened the lightbox.
      if (opener && opener.isConnected) opener.focus();
    };
  }, [count]);

  const url = frames[index];
  return createPortal(
    <div
      className="tr-lb-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="tr-lb"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={
          ru ? `Кадр ${index + 1} из ${count}: ${title}` : `Still ${index + 1} of ${count}: ${title}`
        }
        onTouchStart={(event) => {
          const t = event.touches[0];
          touch.current = t ? { x: t.clientX, y: t.clientY } : null;
        }}
        onTouchEnd={(event) => {
          const start = touch.current;
          const t = event.changedTouches[0];
          touch.current = null;
          if (!start || !t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
          onIndex((index + (dx < 0 ? 1 : -1) + count) % count);
        }}
      >
        <div className="tr-lb-top">
          <span className="tr-lb-counter" aria-live="polite">
            {ru ? "Кадр" : "Still"} {index + 1} / {count}
          </span>
          <button
            type="button"
            ref={closeRef}
            className="tr-close tr-lb-close"
            onClick={onClose}
            aria-label={ru ? "Закрыть галерею" : "Close gallery"}
          >
            <X aria-hidden="true" size={20} />
          </button>
        </div>
        <div className="tr-lb-stage">
          <button
            type="button"
            className="tr-lb-nav tr-lb-prev"
            onClick={() => onIndex((index - 1 + count) % count)}
            aria-label={ru ? "Предыдущий кадр" : "Previous still"}
            disabled={count < 2}
          >
            <ChevronLeft aria-hidden="true" size={26} />
          </button>
          <figure className="tr-lb-figure">
            <img
              key={url}
              className="tr-lb-img"
              src={url}
              alt={ru ? `Кадр из «${title}», ${index + 1} из ${count}` : `Still from ${title}, ${index + 1} of ${count}`}
              decoding="async"
              draggable={false}
            />
          </figure>
          <button
            type="button"
            className="tr-lb-nav tr-lb-next"
            onClick={() => onIndex((index + 1) % count)}
            aria-label={ru ? "Следующий кадр" : "Next still"}
            disabled={count < 2}
          >
            <ChevronRight aria-hidden="true" size={26} />
          </button>
        </div>
        <p className="tr-lb-note">
          {ru ? "Кадры — TMDB. Листайте стрелками ← →, свайпом или кнопками." : "Stills from TMDB. Browse with ← →, swipe or the buttons."}
        </p>
      </div>
    </div>,
    document.body,
  );
}
