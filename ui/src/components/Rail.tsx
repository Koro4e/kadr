import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

type RailProps = {
  id: string;
  kicker?: string;
  title: string;
  note?: string;
  /** Видимая строка-причина подборки (реальные данные каталога). */
  reason?: string;
  prevLabel: string;
  nextLabel: string;
  children: ReactNode;
  className?: string;
};

/**
 * «Полоса-программа»: кикер-надзаголовок с сигнальной риской, заголовок Unbounded,
 * редакционный голос (note/reason) всегда видим, квадратные стрелки 44×44 и
 * горизонтальный viewport `.rail` со scroll-snap. Логика скролла/краёв — без изменений.
 * Структура DOM и старые классы `.rail-*` сохранены 1:1; рядом — классы `.nx-rail*`.
 */
export function Rail({ id, kicker, title, note, reason, prevLabel, nextLabel, children, className }: RailProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  const measure = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setEdges({ start: el.scrollLeft <= 2, end: max <= 2 || el.scrollLeft >= max - 2 });
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [measure, children]);

  const nudge = (direction: 1 | -1) => {
    const el = viewportRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(420, el.clientWidth * 0.68), behavior: "smooth" });
  };

  const overflow = !edges.start || !edges.end;

  return (
    <section
      className={"nx-rail-wrap rail-wrap " + (className ?? "")}
      aria-labelledby={id + "-title"}
      aria-describedby={reason ? id + "-why" : undefined}
    >
      <header className="rail-head nx-rail-head">
        <div className="rail-heading nx-rail-heading">
          {kicker && <span className="rail-kicker nx-kicker">{kicker}</span>}
          <h2 className="rail-title nx-rail-title" id={id + "-title"}>
            {title}
          </h2>
          {note && <p className="rail-note nx-rail-note">{note}</p>}
          {reason && (
            <p className="rail-why nx-rail-why" id={id + "-why"}>
              {reason}
            </p>
          )}
        </div>
        {overflow && (
          <div className="rail-controls nx-rail-controls">
            <button
              type="button"
              className="rail-arrow nx-rail-arrow"
              aria-label={prevLabel}
              disabled={edges.start}
              onClick={() => nudge(-1)}
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              className="rail-arrow nx-rail-arrow"
              aria-label={nextLabel}
              disabled={edges.end}
              onClick={() => nudge(1)}
            >
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        )}
      </header>
      <div className="rail nx-rail" ref={viewportRef}>
        {children}
      </div>
    </section>
  );
}
