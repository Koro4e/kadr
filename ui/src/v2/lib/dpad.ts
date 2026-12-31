import { useEffect, useRef } from "react";
import { goBackOr, parseRoute, titleHref } from "./router";

const TARGETS = 'a[href],button,input:not([type="hidden"]),select,textarea,[tabindex],[role="button"],[role="slider"]';
const CHROME = ".topbar,.bottom-nav,.mobile-top";
type Direction = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";
type Bookmark = {
  node: HTMLElement;
  href: string | null;
  label: string;
  candidate: string | null;
  rail: string | null;
  index: number;
  x: number;
  y: number;
  railLeft?: number;
};

function available(node: HTMLElement): boolean {
  if (!node.isConnected || node.tabIndex < 0 || node.matches(":disabled,[disabled],[aria-disabled=true]")) return false;
  if (node.closest("[inert],[hidden],[aria-hidden=true]")) return false;
  const rect = node.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
    const css = getComputedStyle(parent);
    // Entrance animations start at opacity:0; their controls are already usable.
    if (css.display === "none" || css.visibility === "hidden" ||
      (Number(css.opacity) === 0 && css.animationName === "none")) return false;
  }
  return true;
}

function targets(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TARGETS)).filter(available);
}

function contentTargets(): HTMLElement[] {
  return targets(document.querySelector(".app-content") ?? document.body).filter((node) => !node.closest(CHROME));
}

function label(node: HTMLElement): string {
  return node.getAttribute("aria-label") || node.getAttribute("title") || node.textContent?.trim() || "";
}

function bookmark(node: HTMLElement): Bookmark {
  return {
    node,
    href: node.getAttribute("href"),
    label: label(node),
    candidate: node.getAttribute("data-candidate"),
    rail: node.closest(".rail")?.getAttribute("aria-label") ?? null,
    index: contentTargets().indexOf(node),
    x: window.scrollX,
    y: window.scrollY,
    railLeft: node.closest(".rail__track")?.scrollLeft,
  };
}

function findBookmark(saved: Bookmark, items: HTMLElement[]): HTMLElement | undefined {
  if (items.includes(saved.node)) return saved.node;
  // href alone is not unique: a title can be in several home rails.
  const exact = items.filter((node) =>
    node.tagName === saved.node.tagName &&
    node.getAttribute("href") === saved.href &&
    label(node) === saved.label &&
    (node.closest(".rail")?.getAttribute("aria-label") ?? null) === saved.rail &&
    node.getAttribute("data-candidate") === saved.candidate,
  );
  return exact.includes(items[saved.index]) ? items[saved.index] : exact[0];
}

function focus(node: HTMLElement, saved?: Bookmark): void {
  if (saved) {
    const rail = node.closest(".rail__track");
    if (rail && saved.railLeft != null) rail.scrollTo({ left: saved.railLeft, behavior: "instant" });
    window.scrollTo({ left: saved.x, top: saved.y, behavior: "instant" });
  }
  node.focus({ preventScroll: true });
  if (!saved) node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
}

/** Exclude cards clipped horizontally by their rail when moving between rows. */
function inHorizontalView(node: HTMLElement): boolean {
  const rect = node.getBoundingClientRect();
  let left = 0;
  let right = window.innerWidth;
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowX)) {
      const bounds = parent.getBoundingClientRect();
      left = Math.max(left, bounds.left);
      right = Math.min(right, bounds.right);
    }
  }
  return rect.right > left + 2 && rect.left < right - 2;
}

function neighbour(from: HTMLElement, items: HTMLElement[], direction: Direction): HTMLElement | undefined {
  const rect = from.getBoundingClientRect();
  const horizontal = direction === "ArrowLeft" || direction === "ArrowRight";
  const sign = direction === "ArrowLeft" || direction === "ArrowUp" ? -1 : 1;
  const rail = horizontal ? from.closest(".rail__track") : null;
  let best: HTMLElement | undefined;
  let score = Infinity;
  for (const node of items) {
    if (node === from || (rail && !rail.contains(node)) || (!horizontal && !inHorizontalView(node))) continue;
    const next = node.getBoundingClientRect();
    const primary = horizontal
      ? ((next.left + next.right) - (rect.left + rect.right)) * sign / 2
      : ((next.top + next.bottom) - (rect.top + rect.bottom)) * sign / 2;
    if (primary < 2) continue;
    const cross = horizontal
      ? Math.abs((next.top + next.bottom) - (rect.top + rect.bottom)) / 2
      : Math.abs((next.left + next.right) - (rect.left + rect.right)) / 2;
    const overlap = horizontal
      ? Math.min(rect.bottom, next.bottom) - Math.max(rect.top, next.top)
      : Math.min(rect.right, next.right) - Math.max(rect.left, next.left);
    // Stay in a row/column before considering a diagonal. No wrapping at rail edges.
    if (horizontal && overlap <= 0 && cross > primary * 0.6) continue;
    const distance = primary + cross * 3 + (overlap > 2 ? 0 : 10000);
    if (distance < score) {
      score = distance;
      best = node;
    }
  }
  return best;
}

function keyOf(event: KeyboardEvent): string {
  const aliases: Record<string, string> = {
    Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown",
    Esc: "Escape", GoBack: "BrowserBack", Select: "Enter", OK: "Enter",
  };
  if (event.key && event.key !== "Unidentified") return aliases[event.key] ?? event.key;
  return ({ 4: "BrowserBack", 13: "Enter", 23: "Enter", 37: "ArrowLeft", 38: "ArrowUp", 39: "ArrowRight", 40: "ArrowDown", 461: "BrowserBack", 10009: "BrowserBack" } as Record<number, string>)[event.keyCode] ?? event.key;
}

function nativeArrows(node: HTMLElement, key: string): boolean {
  if (node.isContentEditable || node.matches("textarea")) return true;
  if (node.matches("select")) return key === "ArrowUp" || key === "ArrowDown";
  if (node.matches('input:not([type="range"]),[role="textbox"],[role="combobox"]')) {
    // A single-line search can leave for results vertically; caret/editing stays native.
    return node instanceof HTMLInputElement && /^(text|search|email|url|tel|password)$/.test(node.type)
      ? key === "ArrowLeft" || key === "ArrowRight"
      : true;
  }
  if (node.matches('input[type="range"],[role="slider"]')) {
    return node.getAttribute("aria-orientation") === "vertical"
      ? key === "ArrowUp" || key === "ArrowDown"
      : key === "ArrowLeft" || key === "ArrowRight";
  }
  return false;
}

/**
 * Spatial navigation for the main v2 app. Native controls keep their keyboard
 * semantics; sheets form focus scopes, and each route remembers its last card.
 * Install in Shell, passing useRoute().raw.
 */
export function useDpad(raw: string): void {
  const directional = useRef(!window.matchMedia("(pointer: coarse)").matches);
  const memory = useRef(new Map<string, Bookmark>());

  useEffect(() => {
    let frame = 0;
    // A feature tile spans several columns. Keep the viewer’s column through it.
    let gridX: number | undefined;
    let disposed = false;
    let pending = true;
    let waitingForSource: HTMLElement | null = null;
    let lastContent = memory.current.get(raw);
    const started = performance.now();
    const dialogs: { node: HTMLElement; previous: HTMLElement | null }[] = [];
    const active = () => document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const topDialog = () => Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"],dialog[open]'))
      .filter((node) => node.isConnected && !node.closest("[hidden],[inert],[aria-hidden=true]") &&
        node.getBoundingClientRect().width && getComputedStyle(node).visibility !== "hidden")
      .slice(-1)[0];
    const dialogStart = (dialog: HTMLElement) => {
      const items = targets(dialog);
      return items.find((node) => node.matches(".ksrc-row,[autofocus],[aria-pressed=true],.btn--primary")) ?? items[0];
    };
    const remember = (node: HTMLElement | null) => {
      if (!node || !available(node) || node.closest(`${CHROME},[role="dialog"],dialog`)) return;
      lastContent = bookmark(node);
      memory.current.set(raw, lastContent);
      if (memory.current.size > 32) memory.current.delete(memory.current.keys().next().value!);
    };
    const start = () => {
      const items = contentTargets();
      return items.find((node) => node.matches('.catalog-controls .seg__item[aria-selected="true"]'))
        ?? items.find((node) => node.matches(".hero__play,.detail-play,.player__play-toggle,.tv-key--main"))
        ?? items.find((node) => node.matches('input[type="search"],.search-input,input[placeholder]'))
        ?? items[0];
    };
    const restore = (saved: Bookmark | undefined): boolean => {
      const node = saved ? findBookmark(saved, contentTargets()) : start();
      if (!node) return false;
      focus(node, saved);
      return true;
    };
    const reconcile = () => {
      frame = 0;
      if (disposed) return;
      const dialog = topDialog();
      const previous = dialogs[dialogs.length - 1];
      if (previous && !previous.node.isConnected) {
        dialogs.pop();
        if (previous.previous && available(previous.previous) && (!dialog || dialog.contains(previous.previous))) {
          focus(previous.previous);
        }
      }
      if (dialog) {
        if (dialogs[dialogs.length - 1]?.node !== dialog) {
          dialogs.push({ node: dialog, previous: active() });
        }
        // Search is asynchronous: move off Close once, when the first playable
        // source arrives. Never override a deliberate selection by the viewer.
        if (dialog.querySelector(".ksrc-skel")) waitingForSource = dialog;
        else if (waitingForSource === dialog) {
          waitingForSource = null;
          const row = dialog.querySelector<HTMLElement>(".ksrc-row:not(:disabled):not([aria-disabled=true])");
          if (row && active()?.matches(".sheet__close") && available(row)) focus(row);
        }
        if (!active() || active() === dialog || !dialog.contains(active())) {
          const first = dialogStart(dialog);
          if (first) focus(first);
          else {
            dialog.tabIndex = -1;
            dialog.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (!directional.current) return;
      if (pending) {
        const saved = memory.current.get(raw);
        // A series may render Back before the episode list makes Play available.
        if (!saved && document.querySelector(".detail-back") && !document.querySelector(".detail-play") && performance.now() - started < 1500) return;
        if (restore(saved)) pending = false;
        // Missing/removed cards must not leave focus on the body forever.
        else if (performance.now() - started > 1500 && restore(undefined)) pending = false;
      } else if (!active() || active() === document.body || !active()!.isConnected) {
        restore(lastContent) || restore(undefined);
      }
    };
    const schedule = () => {
      if (!frame && !disposed) frame = requestAnimationFrame(reconcile);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
    const fallback = window.setTimeout(schedule, 1600);

    const onFocus = (event: FocusEvent) => {
      const node = event.target instanceof HTMLElement ? event.target : null;
      const dialog = topDialog();
      if (dialog && (!node || !dialog.contains(node) || node === dialog)) {
        schedule(); // Sheet's delayed panel.focus() must land on an actual action.
        return;
      }
      if (node && !node.closest(CHROME) && !dialog) {
        pending = false;
        remember(node);
      }
    };
    const onClick = (event: MouseEvent) => {
      const node = event.target instanceof Element ? event.target.closest<HTMLElement>(TARGETS) : null;
      remember(node);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
      const key = keyOf(event);
      if (key.startsWith("Arrow") || key === "Enter" || key === "Tab") directional.current = true;
      const node = active();
      const dialog = topDialog();
      const back = key === "Escape" || key === "BrowserBack" || key === "Backspace";
      const editing = node?.matches("input,textarea,select,[role=textbox],[role=combobox]") || node?.isContentEditable;
      const consume = () => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };

      if (back) {
        if (editing && key === "Backspace") return;
        if (dialog) {
          const close = targets(dialog).find((item) => item.matches(".sheet__close,.tv-panel__close,.player__settings-close,[data-dialog-close]"));
          if (close) {
            consume();
            if (!event.repeat) close.click();
            return;
          }
          // End-of-playback dialogs have no close action: use app Back below.
        }
        if (document.fullscreenElement) {
          // Native Escape exits fullscreen. TV/browser Back needs the equivalent.
          if (key !== "Escape") {
            consume();
            void document.exitFullscreen().catch(() => {});
          }
          return;
        }
        consume();
        if (!event.repeat) {
          remember(node);
          const route = parseRoute(raw);
          goBackOr(route.name === "watch" ? titleHref(route.id) : "/");
        }
        return;
      }

      if (key === "Tab" && dialog) {
        consume();
        const items = targets(dialog);
        const index = node ? items.indexOf(node) : -1;
        const next = items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length];
        if (next) focus(next);
        return;
      }

      if (key === "Enter") {
        remember(node);
        if (dialog && (!node || node === dialog || !dialog.contains(node))) {
          consume();
          const first = dialogStart(dialog);
          if (first) focus(first);
          return;
        }
        if (!node) return;
        if (event.repeat && !editing) {
          consume();
          return;
        }
        if (event.key !== "Enter" || node.matches('[role="button"]:not(button),[role="option"]:not(button)')) {
          if (!editing && available(node)) {
            consume();
            if (!event.repeat) node.click();
          }
        }
        return;
      }
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key) || event.shiftKey) return;
      if (node && nativeArrows(node, key)) return;
      const direction = key as Direction;
      const player = document.querySelector<HTMLElement>(".player");
      if (player && !dialog) {
        // Do not turn Left/Right seeking, Up/Down volume or K/Space into navigation
        // when the video itself is focused. Action buttons use spatial navigation.
        if (!node?.matches(TARGETS) || node.matches("video")) return;
        player.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
        if (player.classList.contains("is-controls-hidden")) {
          consume();
          requestAnimationFrame(() => {
            if (!disposed) {
              const play = player.querySelector<HTMLElement>(".player__play-toggle");
              if (play && available(play)) focus(play);
            }
          });
          return;
        }
      }
      consume();
      if (!node || (!available(node) && !dialog) || node === dialog) {
        const first = dialog ? dialogStart(dialog) : start();
        if (first) focus(first);
        return;
      }
      if (dialog) {
        const next = neighbour(node, targets(dialog), direction);
        if (next) focus(next);
        return;
      }
      const sidebar = document.querySelector<HTMLElement>(".topbar");
      if (sidebar?.contains(node)) {
        if (direction === "ArrowRight") {
          restore(lastContent) || restore(undefined);
        } else if (direction === "ArrowUp" || direction === "ArrowDown") {
          const links = targets(sidebar).filter((item) => !item.matches(".brand"));
          const next = neighbour(node, links, direction);
          if (next) focus(next);
        }
        return;
      }
      const grid = node.closest(".catalog-grid");
      const controls = node.closest(".catalog-controls");
      const vertical = direction === "ArrowUp" || direction === "ArrowDown";
      if (!vertical || !grid) gridX = undefined;
      if (vertical && (grid || (controls && direction === "ArrowDown"))) {
        const region = grid ?? controls?.parentElement?.querySelector(".catalog-grid");
        const current = node.closest<HTMLElement>(".catalog-item");
        if (region) {
          const rect = node.getBoundingClientRect();
          const x = gridX ?? (rect.left + rect.right) / 2;
          const sign = direction === "ArrowUp" ? -1 : 1;
          const row = current?.offsetTop ?? -1;
          const candidates = targets(region).map(item => {
            const dy = ((item.closest<HTMLElement>(".catalog-item")?.offsetTop ?? row) - row) * sign;
            const box = item.getBoundingClientRect();
            return { item, dy, dx: Math.max(0, box.left - x, x - box.right) };
          }).filter(c => c.dy > 0).sort((a, b) => a.dy - b.dy || a.dx - b.dx);
          if (candidates.length) {
            gridX = x;
            focus(candidates[0].item);
            return;
          }
        }
      }
      const next = neighbour(node, contentTargets(), direction);
      if (next) focus(next);
      else if (direction === "ArrowLeft" && sidebar) {
        const nav = targets(sidebar);
        const selected = nav.find((item) => item.getAttribute("aria-current") === "page")
          ?? nav.find((item) => item.classList.contains("is-active")) ?? nav.find((item) => !item.matches(".brand"));
        remember(node);
        if (selected) focus(selected);
      }
      remember(active());
    };

    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("click", onClick, true);
    schedule();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
      observer.disconnect();
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("click", onClick, true);
    };
  }, [raw]);
}
