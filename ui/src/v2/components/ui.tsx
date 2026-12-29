import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { Star, X } from "lucide-react";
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
    document.body,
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
        {eyebrow && <div className="eyebrow" style={{ marginBottom: 10 }}>{eyebrow}</div>}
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
  const topBadge = badge !== undefined ? badge : title.rating ? (
    <span className="title-card__badge">
      <Star size={11} fill="currentColor" strokeWidth={0} />
      {title.rating.toFixed(1).replace(".", ",")}
    </span>
  ) : null;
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
        {topBadge}
        {progress && ratio > 0 && ratio < 0.98 && (
          <div className="title-card__progress">
            <span style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        )}
      </div>
      <div className="title-card__name">{name}</div>
      <div className="title-card__meta">
        {title.year ? <span>{title.year}</span> : null}
        {title.kind === "series" && title.seasons_count ? <span className="dot">{title.seasons_count} сез.</span> : null}
        {progress && progress.episode != null ? <span className="dot">S{progress.season ?? 1} E{progress.episode}</span> : null}
      </div>
    </a>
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
