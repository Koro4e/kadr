import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { ChevronLeft, ChevronRight, Play, Star, X } from "lucide-react";
import type { ApiProgress, ApiTitle, Lang } from "../../data";
import { displayTitle, progressRatio } from "../../data";
import { resolveArtwork } from "../../artworkUrls";
import { cn } from "../lib/cn";
import { hrefFor, titleHref } from "../lib/router";

/* ── Button ───────────────────────────────────────────────── */

type ButtonVariant = "primary" | "accent" | "ghost" | "soft" | "quiet" | "danger";
type ButtonSize = "sm" | "md" | "lg";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  iconOnly?: boolean;
};

export function Button({ variant = "soft", size = "md", block, iconOnly, className, type = "button", ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "btn",
        variant !== "soft" && `btn--${variant}`,
        size === "sm" && "btn--sm",
        size === "lg" && "btn--lg",
        block && "btn--block",
        iconOnly && "btn--icon",
        className,
      )}
      {...rest}
    />
  );
}

/* ── Chip ─────────────────────────────────────────────────── */

export function Chip({
  active,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button type="button" className={cn("chip", className)} aria-pressed={active} {...rest}>
      {children}
    </button>
  );
}

/* ── Segmented ────────────────────────────────────────────── */

export type SegOption<T extends string> = { value: T; label: ReactNode; title?: string };

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  block,
  className,
}: {
  value: T;
  options: SegOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  block?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("seg", block && "seg--block", className)} role="tablist" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          title={o.title}
          aria-selected={value === o.value}
          className="seg__item"
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ── Switch ───────────────────────────────────────────────── */

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <SwitchPrimitive.Root
      className="switch"
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label}
    >
      <SwitchPrimitive.Thumb className="switch__thumb" />
    </SwitchPrimitive.Root>
  );
}

/* ── Sheet / dialog ───────────────────────────────────────── */

export function Sheet({
  open,
  onClose,
  title,
  children,
  wide,
  footer,
  className,
  overlayClassName,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  wide?: boolean;
  footer?: ReactNode;
  /** Доп. классы для панели/подложки (варианты оформления конкретных шитов). */
  className?: string;
  overlayClassName?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const t = window.setTimeout(() => panelRef.current?.focus(), 30);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
      window.clearTimeout(t);
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div
      className={cn("overlay overlay--sheet", overlayClassName)}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={cn("sheet", wide && "sheet--wide", className)}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : "Окно"}
        tabIndex={-1}
      >
        {(
          <div className="sheet__head">
            <div className="sheet__title">{title}</div>
            <button type="button" className="sheet__close" onClick={onClose} aria-label="Закрыть">
              <X size={20} strokeWidth={1.7} />
            </button>
          </div>
        )}
        {children}
        {footer && <div className="sheet__footer">{footer}</div>}
      </div>
    </div>,
    // Во весь экран видно только содержимое полноэкранного элемента.
    document.fullscreenElement ?? document.body,
  );
}

/* ── Small bits ───────────────────────────────────────────── */

export function Spinner({ large, className }: { large?: boolean; className?: string }) {
  return <span className={cn("spinner", large && "spinner--lg", className)} role="status" aria-label="Загрузка" />;
}

export function Skeleton({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <div className={cn("skeleton", className)} style={style} aria-hidden="true" />;
}

export function EmptyState({
  icon,
  title,
  text,
  action,
}: {
  icon?: ReactNode;
  title: string;
  text?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      {icon && <div className="empty__icon">{icon}</div>}
      <div className="empty__title">{title}</div>
      {text && <p className="empty__text">{text}</p>}
      {action && <div style={{ marginTop: 10 }}>{action}</div>}
    </div>
  );
}

/** Section heading used above grids and inside settings cards. */
export function SectionHead({
  title,
  eyebrow,
  action,
  className,
}: {
  title: ReactNode;
  eyebrow?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rail__head", className)}>
      <div>
        {eyebrow && <div className="eyebrow" style={{ marginBottom: 6 }}>{eyebrow}</div>}
        <h2 className="rail__title">{title}</h2>
      </div>
      {action}
    </div>
  );
}

/* ── Poster + TitleCard ───────────────────────────────────── */

export function Poster({
  title,
  lang,
  className,
  sizes,
}: {
  title: ApiTitle;
  lang: Lang;
  className?: string;
  sizes?: string;
}) {
  const [failed, setFailed] = useState(false);
  const art = resolveArtwork(title);
  const name = displayTitle(title, lang);
  return (
    <div className={cn("poster", className)}>
      {!failed && art.poster ? (
        <img src={art.poster} alt={name} loading="lazy" decoding="async" sizes={sizes} onError={() => setFailed(true)} />
      ) : (
        <div className="poster__fallback">{name}</div>
      )}
    </div>
  );
}

export function TitleCard({
  title,
  lang,
  progress,
  badge,
  onOpen,
  className,
}: {
  title: ApiTitle;
  lang: Lang;
  progress?: ApiProgress | null;
  badge?: ReactNode;
  onOpen?: () => void;
  className?: string;
}) {
  const name = displayTitle(title, lang);
  const ratio = progress ? progressRatio(progress) : 0;
  return (
    <a
      className={cn("title-card", className)}
      href={hrefFor(titleHref(title.id))}
      onClick={onOpen ? (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onOpen();
      } : undefined}
      aria-label={name}
    >
      <div style={{ position: "relative" }}>
        <Poster title={title} lang={lang} />
        {badge}
        {progress && ratio > 0 && ratio < 0.98 && (
          <div className="title-card__progress">
            <span style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        )}
      </div>
      <div className="title-card__name">{name}</div>
      <CardMeta title={title} progress={progress} />
    </a>
  );
}

/** Одна строка фактов под карточкой: оценка, год, сезоны или серия. */
function CardMeta({ title, progress }: { title: ApiTitle; progress?: ApiProgress | null }) {
  return (
    <div className="title-card__meta">
      {title.rating ? (
        <span className="title-card__score">
          <Star size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" />
          {title.rating.toFixed(1).replace(".", ",")}
        </span>
      ) : null}
      {title.year ? <span>{title.year}</span> : null}
      {title.kind === "series" && title.seasons_count ? <span className="title-card__seasons">{title.seasons_count} сез.</span> : null}
      {progress && progress.episode != null ? <span>S{progress.season ?? 1} E{progress.episode}</span> : null}
    </div>
  );
}

/**
 * Широкий кадр 16:9. `resume` — карточка «Продолжить» (кнопка с остатком и прогресс),
 * без него — афиша с названием поверх кадра.
 */
export function WideCard({
  title,
  lang,
  resume,
  onOpen,
}: {
  title: ApiTitle;
  lang: Lang;
  resume?: { progress: ApiProgress; left: string };
  onOpen?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const art = resolveArtwork(title);
  const image = art.backdrop ?? art.poster;
  const name = displayTitle(title, lang);
  const ratio = resume ? progressRatio(resume.progress) : 0;
  const episode = resume && resume.progress.episode != null ? `Сезон ${resume.progress.season ?? 1}, серия ${resume.progress.episode}` : "";
  return (
    <a
      className="wide-card"
      href={hrefFor(titleHref(title.id))}
      aria-label={resume ? `Продолжить: ${name}${episode ? `. ${episode}` : ""}. Осталось ${resume.left}` : name}
      onClick={onOpen ? (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onOpen();
      } : undefined}
    >
      <span className="wide-card__art">
        {image && !failed ? (
          <img src={image} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
        ) : resume ? (
          <span className="poster__fallback">{name}</span>
        ) : null}
        {resume ? (
          <>
            <span className="wide-card__play">
              <Play size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              {resume.left}
            </span>
            <span className="title-card__progress">
              <span style={{ width: `${Math.round(ratio * 100)}%` }} />
            </span>
          </>
        ) : (
          <span className="wide-card__overlay">
            <span className="wide-card__title">{name}</span>
            <CardMeta title={title} />
          </span>
        )}
      </span>
      {resume && (
        <>
          <span className="title-card__name">{name}</span>
          <span className="title-card__meta">{episode || (title.year ? String(title.year) : "")}</span>
        </>
      )}
    </a>
  );
}

/* ── Rail: горизонтальная полка со стрелками ─────────────── */

export function Rail({
  title,
  action,
  variant,
  className,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  variant?: "wide" | "feature";
  className?: string;
  children: ReactNode;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ start: true, end: true });

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const update = () => {
      const start = track.scrollLeft <= 4;
      const end = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
      setEdge((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    update();
    track.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      track.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [children]);

  const page = (direction: 1 | -1) => {
    const track = trackRef.current;
    if (!track) return;
    const still = document.documentElement.dataset.reducedMotion === "true";
    track.scrollBy({ left: direction * track.clientWidth * 0.8, behavior: still ? "auto" : "smooth" });
  };

  return (
    <section className={cn("rail", className)} aria-label={typeof title === "string" ? title : undefined}>
      <div className="rail__head">
        <h2 className="rail__title">{title}</h2>
        <div className="rail__tools">
          {action}
          {!(edge.start && edge.end) && (
            <>
              <button type="button" className="rail__arrow" onClick={() => page(-1)} disabled={edge.start} aria-label="Листать назад">
                <ChevronLeft size={19} strokeWidth={2} aria-hidden="true" />
              </button>
              <button type="button" className="rail__arrow" onClick={() => page(1)} disabled={edge.end} aria-label="Листать вперёд">
                <ChevronRight size={19} strokeWidth={2} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
      <div className={cn("rail__track", variant && `rail__track--${variant}`)} ref={trackRef}>
        {children}
      </div>
    </section>
  );
}

/** Rating value with a small star. */
export function Rating({ value, className }: { value: number | null | undefined; className?: string }) {
  if (!value) return null;
  return (
    <span className={cn("stars", className)} aria-label={`Рейтинг ${value.toFixed(1)}`}>
      <Star size={13} fill="currentColor" strokeWidth={0} />
      {value.toFixed(1).replace(".", ",")}
    </span>
  );
}
