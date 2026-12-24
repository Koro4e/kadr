import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
} from "react";
import useEmblaCarousel from "embla-carousel-react";
import type { LabTitle } from "../types";
import { favoriteSeed } from "./model";

export const prefersReduced = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export type EmblaRailOptions = {
  dragFree?: boolean;
  startIndex?: number;
};

export function useEmblaRail(options: EmblaRailOptions = {}) {
  const [viewportRef, api] = useEmblaCarousel({
    align: "start",
    containScroll: "trimSnaps",
    dragFree: options.dragFree ?? false,
    dragThreshold: 6,
    startIndex: options.startIndex ?? 0,
  });
  const [edges, setEdges] = useState({ canPrev: false, canNext: false });

  useEffect(() => {
    if (!api) return;
    const sync = () => setEdges({ canPrev: api.canScrollPrev(), canNext: api.canScrollNext() });
    sync();
    api.on("select", sync);
    api.on("reInit", sync);
    api.on("settle", sync);
    return () => {
      api.off("select", sync);
      api.off("reInit", sync);
      api.off("settle", sync);
    };
  }, [api]);

  const prev = useCallback(() => {
    api?.scrollPrev();
  }, [api]);

  const next = useCallback(() => {
    api?.scrollNext();
  }, [api]);

  const scrollTo = useCallback(
    (index: number, jump = false) => {
      api?.scrollTo(index, jump);
    },
    [api],
  );

  return { viewportRef, api, canPrev: edges.canPrev, canNext: edges.canNext, prev, next, scrollTo };
}

export function useSnapRail() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ canPrev: false, canNext: false });
  const drag = useRef<{ id: number; x: number; left: number; moved: boolean } | null>(null);
  const suppress = useRef(false);

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const nextEdges = {
      canPrev: el.scrollLeft > 4,
      canNext: el.scrollLeft < max - 4 && max > 4,
    };
    setEdges((old) => (old.canPrev === nextEdges.canPrev && old.canNext === nextEdges.canNext ? old : nextEdges));
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    observer?.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      el.removeEventListener("scroll", sync);
      observer?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [sync]);

  const nudge = useCallback(
    (direction: 1 | -1) => {
      const el = ref.current;
      if (!el) return;
      el.scrollBy({
        left: direction * Math.max(el.clientWidth * 0.72, 280),
        behavior: prefersReduced() ? "auto" : "smooth",
      });
    },
    [],
  );

  const scrollToStart = useCallback((smooth = false) => {
    const el = ref.current;
    if (!el) return;
    el.scrollTo({ left: 0, behavior: smooth && !prefersReduced() ? "smooth" : "auto" });
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const el = ref.current;
    if (!el || el.scrollWidth - el.clientWidth < 6) return;
    drag.current = { id: event.pointerId, x: event.clientX, left: el.scrollLeft, moved: false };
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    const el = ref.current;
    if (!current || !el || current.id !== event.pointerId) return;
    const dx = event.clientX - current.x;
    if (!current.moved && Math.abs(dx) > 6) {
      current.moved = true;
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        void 0;
      }
      el.classList.add("is-dragging");
    }
    if (current.moved) {
      el.scrollLeft = current.left - dx;
      suppress.current = true;
    }
  }, []);

  const finish = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const el = ref.current;
    if (el) {
      el.classList.remove("is-dragging");
      if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
    }
    drag.current = null;
    if (current.moved) {
      window.setTimeout(() => {
        suppress.current = false;
      }, 60);
    }
  }, []);

  const onPointerLeave = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current && current.id === event.pointerId && !current.moved) drag.current = null;
  }, []);

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppress.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppress.current = false;
  }, []);

  return {
    ref,
    canPrev: edges.canPrev,
    canNext: edges.canNext,
    nudge,
    scrollToStart,
    dragProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onPointerLeave,
      onClickCapture,
    },
  };
}

export function useFavorites(titles: LabTitle[]) {
  const [favorites, setFavorites] = useState<string[]>(() =>
    favoriteSeed.filter((name) => titles.some((item) => item.title === name)),
  );
  const has = useCallback((name: string) => favorites.includes(name), [favorites]);
  const toggle = useCallback((name: string) => {
    setFavorites((list) => (list.includes(name) ? list.filter((entry) => entry !== name) : [...list, name]));
  }, []);
  return { favorites, has, toggle, count: favorites.length };
}

export const useScrollLock = (rootRef: RefObject<HTMLElement | null>, locked: boolean) => {
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (locked) el.setAttribute("data-rw-locked", "true");
    else el.removeAttribute("data-rw-locked");
    return () => {
      el.removeAttribute("data-rw-locked");
    };
  }, [rootRef, locked]);
};

export const useEscape = (active: boolean, onClose: () => void) => {
  const handler = useRef(onClose);
  handler.current = onClose;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      handler.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
};

export const useOverlayFocus = (active: boolean, panelRef: RefObject<HTMLElement | null>) => {
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const target = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel;
    const timer = window.setTimeout(() => target?.focus({ preventScroll: true }), 40);
    return () => {
      window.clearTimeout(timer);
      previous?.focus({ preventScroll: true });
    };
  }, [active, panelRef]);
};

export const trapTab = (event: ReactKeyboardEvent<HTMLElement>) => {
  if (event.key !== "Tab") return;
  const panel = event.currentTarget;
  const nodes = Array.from(
    panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((node) => node.offsetParent !== null);
  if (nodes.length === 0) {
    event.preventDefault();
    return;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
};

export const scrollWithin = (root: HTMLElement | null, selector: string, offset = 64) => {
  if (!root) return;
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) return;
  const top = el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - offset;
  root.scrollTo({ top: Math.max(0, top), behavior: prefersReduced() ? "auto" : "smooth" });
};

export const scrollRootTop = (root: HTMLElement | null) => {
  if (!root) return;
  root.scrollTo({ top: 0, behavior: prefersReduced() ? "auto" : "smooth" });
};
