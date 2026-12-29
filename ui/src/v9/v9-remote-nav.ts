import { useEffect } from "react";

/**
 * Навигация по интерфейсу KADR с телефонного пульта: nav_up / nav_down /
 * nav_left / nav_right / nav_ok / nav_back / nav_home.
 * Действует на реальный интерфейс (фокус, клики, закрытие панелей), а не на макет.
 */
const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Modal/top layers own D-pad navigation while they are open. */
const LAYER_SELECTORS = [
  ".v9-search",
  ".shortcuts-layer",
  ".kids-pin-layer",
  ".ob-layer",
  ".kadr-drawer-layer.is-open",
  ".remote-panel",
  ".sheet-layer",
  ".quicklook-layer",
  ".tr-backdrop",
  ".player",
  ".detail-layer",
];

function activeLayer(): HTMLElement | null {
  for (const selector of LAYER_SELECTORS) {
    const nodes = document.querySelectorAll<HTMLElement>(selector);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const el = nodes[i];
      if (el.closest("[inert]")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      if (el.getClientRects().length === 0) continue;
      return el;
    }
  }
  return null;
}

function visibleFocusables(): HTMLElement[] {
  const layer = activeLayer();
  const roots: ParentNode[] = layer ? [layer] : [document];
  const out: HTMLElement[] = [];
  const seen = new Set<Element>();
  for (const root of roots) {
    const list = root.querySelectorAll<HTMLElement>(FOCUSABLE);
    for (const el of list) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.closest("[inert], [hidden]")) continue;
      if (el.closest(".v9-old-drawer, .v9-side[hidden]")) continue;
      const side = el.closest<HTMLElement>(".v9-side");
      if (side) {
        // Closed/off-canvas sidebar (mobile, detail layer) must not steal focus.
        const sr = side.getBoundingClientRect();
        if (sr.width < 2 || sr.right <= 4 || sr.left >= window.innerWidth - 4) continue;
      }
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      // Deliberately no viewport-bounds/opacity filter: off-screen cards inside
      // scrollable rails/sections must be reachable — focus + scrollIntoView reveals them.
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      out.push(el);
    }
  }
  return out;
}

function markRemoteFocus(el: HTMLElement) {
  document.querySelectorAll(".v9-remote-focus").forEach((old) => old.classList.remove("v9-remote-focus"));
  el.classList.add("v9-remote-focus");
}

const ARROW_KEYS: Record<"up" | "down" | "left" | "right", string> = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

/** Settings owns a row/category arrow model (V9Settings.onKeyDown) — drive it with the same keys as a keyboard. */
function delegateSettingsArrow(dir: "up" | "down" | "left" | "right"): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !active.closest(".v9-settings")) return false;
  const key = ARROW_KEYS[dir];
  const event = new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true });
  active.dispatchEvent(event);
  return event.defaultPrevented;
}

export function moveFocus(dir: "up" | "down" | "left" | "right"): boolean {
  if (delegateSettingsArrow(dir)) return true;
  const items = visibleFocusables();
  if (!items.length) return false;
  let active = document.activeElement as HTMLElement | null;
  if (active && !items.includes(active)) {
    // фокус на обёртке/некликабельном — берём ближайший фокусируемый предок
    const inner = active.querySelector?.("input, button, a[href]") as HTMLElement | null;
    if (inner && items.includes(inner)) active = inner;
  }
  if (!active || !items.includes(active)) {
    const first = items[0];
    if (!first) return false;
    first.focus({ preventScroll: true });
    markRemoteFocus(first);
    return true;
  }
  const r = active.getBoundingClientRect();
  const ax = r.left + r.width / 2;
  const ay = r.top + r.height / 2;
  let best: { el: HTMLElement; score: number } | null = null;
  for (const el of items) {
    if (el === active) continue;
    if (active.contains(el)) continue;
    // Стрелки прокрутки полок — mouse-helper; D-pad должен идти по карточкам.
    if (el.classList.contains("rail-arrow")) continue;
    const b = el.getBoundingClientRect();
    const bx = b.left + b.width / 2;
    const by = b.top + b.height / 2;
    const dx = bx - ax;
    const dy = by - ay;
    let main = 0;
    let cross = 0;
    if (dir === "down") {
      if (dy < 8) continue;
      main = dy;
      cross = Math.abs(dx);
    } else if (dir === "up") {
      if (dy > -8) continue;
      main = -dy;
      cross = Math.abs(dx);
    } else if (dir === "right") {
      if (dx < 8) continue;
      main = dx;
      cross = Math.abs(dy);
    } else {
      if (dx > -8) continue;
      main = -dx;
      cross = Math.abs(dy);
    }
    // штраф за смещение по поперечной оси: сосед на той же «строке» выигрывает.
    // Для горизонтали штраф сильнее: иначе верхняя навигация (близко по X, далеко по Y)
    // перебивает панель настроек, лежащую на той же строке справа.
    const score = main + cross * (dir === "up" || dir === "down" ? 2.4 : 4);
    if (!best || score < best.score) best = { el, score };
  }
  if (!best) return false;
  const calm =
    document.documentElement.classList.contains("kadr-reduced-motion") ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  best.el.focus({ preventScroll: false });
  best.el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: calm ? "auto" : "smooth" });
  // :focus-visible не срабатывает при программном фокусе с пульта — рисуем кольцо классом.
  markRemoteFocus(best.el);
  return true;
}

function pressCurrent(): boolean {
  // Player: OK toggles playback (Space/K) — it must not press whatever chrome button happens to be focused (e.g. Back).
  if (document.querySelector(".player") && !document.querySelector(".pp-panel")) {
    const target = (document.activeElement as HTMLElement | null) || document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", bubbles: true, cancelable: true }));
    return true;
  }
  const a = document.activeElement as HTMLElement | null;
  if (!a || a === document.body || a === document.documentElement) {
    // Nothing focused yet: land on the first control instead of clicking <body>.
    const first = visibleFocusables()[0];
    if (!first) return false;
    first.focus({ preventScroll: true });
    markRemoteFocus(first);
    return true;
  }
  if (a.matches("input, textarea")) {
    // на поле ввода OK = подтвердить (Enter)
    a.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    return true;
  }
  const el = a.closest<HTMLElement>("button, a[href], [role=button], [tabindex]") || a;
  el.click();
  return true;
}

function back(): boolean {
  // 1. открытый поиск
  if (document.querySelector(".v9-search")) {
    const closeBtn = document.querySelector<HTMLElement>(".v9-search .v9-iconbtn");
    closeBtn?.click();
    return true;
  }
  // 2. настройки — отдельный раздел: назад = закрыть (как крестик)
  if (document.querySelector(".v9-settings")) {
    const closeBtn = document.querySelector<HTMLElement>(".v9-settings__close");
    if (closeBtn) { closeBtn.click(); return true; }
    const esc = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    return true;
  }
  // 2b. прочие оверлеи закрываются по Escape (обработчики в App)
  // 2b. прочие оверлеи закрываются по Escape (обработчики в App и в модалках).
  // Шлём событие с активного элемента (а не с window), чтобы сработали и
  // capture-обработчики на document (например, окно трейлера).
  if (document.querySelector(".tr-backdrop, .detail-layer, .sheet-layer, .quicklook-layer, .remote-panel, .player")) {
    const active = document.activeElement;
    const target: EventTarget =
      active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : window;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    return true;
  }
  // 3. на корневых экранах «назад» не уводит из приложения: возвращаем фокус на панель
  const hash = location.hash || "";
  if (!hash || hash === "#/" || hash === "#/search") {
    (document.getElementById("v9nav-0") as HTMLElement | null)?.focus();
    return true;
  }
  // 4. иначе — как кнопка «назад» браузера (внутренний route-стек App)
  if (window.history.length > 1) {
    window.history.back();
    return true;
  }
  return false;
}

function typeText(value: string): boolean {
  // предпочитаем поле поиска в открытом оверлее; иначе — фокусное поле или поиск
  const focused = document.activeElement as HTMLInputElement | null;
  let el: HTMLInputElement | HTMLTextAreaElement | null =
    document.querySelector<HTMLInputElement>("#v9SearchInput") ||
    (focused && /^(INPUT|TEXTAREA)$/.test(focused.tagName) ? focused : null) ||
    document.querySelector<HTMLInputElement>("#query");
  if (!el) {
    // открыть поиск из левой панели
    document.querySelector<HTMLElement>("#v9nav--1")?.click();
    el = document.querySelector<HTMLInputElement>("#v9SearchInput");
  }
  const write = (target: HTMLInputElement | HTMLTextAreaElement) => {
    const proto = target.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    try {
      setter?.call(target, value);
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.focus({ preventScroll: true });
      return true;
    } catch {
      return false;
    }
  };
  // поле могло ещё не появиться (раскрывается оверлей) — пробуем несколько раз
  if (el) { write(el); return true; }
  for (let i = 0; i < 8; i++) {
    window.setTimeout(() => {
      const again =
        document.querySelector<HTMLInputElement>("#v9SearchInput") ||
        document.querySelector<HTMLInputElement>("#query");
      if (again) write(again);
    }, 120 * (i + 1));
  }
  return true;
}

function key(code: string, keyName: string): boolean {
  const focused = document.activeElement as HTMLElement | null;
  // Volume/mute/subtitles act on the player even if a slider or button currently owns focus.
  if (
    focused &&
    document.querySelector(".player") &&
    focused.matches("[role='slider'], .seek-track, .pp-scrim, .kadr-next, input, select, textarea, a[href]")
  ) {
    focused.blur();
  }
  const target = (document.activeElement as HTMLElement | null) || document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, code, bubbles: true, cancelable: true }));
  return true;
}

function home(): boolean {
  document.querySelector<HTMLElement>(".v9-search .v9-iconbtn")?.click();
  document.querySelector<HTMLElement>(".v9-settings__close")?.click();
  let attempts = 0;
  const goHome = () => {
    const nav = document.getElementById("v9nav-0");
    if (nav) {
      nav.click();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (!active || active === document.body || active.closest(".v9-side")) {
            const target =
              document.getElementById("homePrimary") ||
              document.querySelector<HTMLElement>(".main-pane button, .main-pane a[href]");
            target?.focus({ preventScroll: true });
          }
        }),
      );
      return;
    }
    // Player hides the sidebar: leave the player first, then go home.
    if (attempts++ >= 5) return;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    window.setTimeout(goHome, 140);
  };
  goHome();
  return true;
}

export function useV9RemoteNav(enabled: boolean): void {
  // Собственный long-poll: штатный бридж в remote.ts слушает команды только в плеере,
  // а D-pad нужен и на главной/в каталоге/в настройках.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let alive = true;
    let timer = 0;
    let last = -1;
    const loop = async () => {
      if (!alive) return;
      try {
        if (last < 0) {
          const head = await fetch("/api/remote/commands?after=0&wait=false", { signal: controller.signal, headers: { Accept: "application/json" } });
          if (!alive) return;
          const data = (await head.json().catch(() => null)) as { latest_seq?: number } | null;
          last = Number.isFinite(data?.latest_seq) ? Number(data!.latest_seq) : 0;
        } else {
          const r = await fetch(`/api/remote/commands?after=${last}&wait=true&timeout_ms=20000`, { signal: controller.signal, headers: { Accept: "application/json" } });
          if (!alive) return;
          if (r.ok) {
            const data = (await r.json().catch(() => null)) as { latest_seq?: number; items?: { seq: number; action: string; text?: string }[] } | null;
            const latest = Number.isFinite(data?.latest_seq) ? Number(data!.latest_seq) : last;
            const items = Array.isArray(data?.items) ? data!.items : [];
            for (const c of items) {
              if (!c || typeof c.seq !== "number" || c.seq <= last) continue;
              if (/^nav_|^text$|^mute$|^vol_|^subtitles$|^fullscreen$/.test(c.action || "")) {
                window.dispatchEvent(
                  new CustomEvent("kadr:remote-nav", { detail: { action: c.action, text: (c as { text?: string }).text, seq: c.seq } }),
                );
              }
              last = Math.max(last, c.seq);
            }
            if (latest < last) last = latest;
            else if (items.length === 0) last = latest;
          } else {
            await new Promise((res) => window.setTimeout(res, 1500));
          }
        }
      } catch {
        if (controller.signal.aborted || !alive) return;
        await new Promise((res) => window.setTimeout(res, 1200));
      }
      if (alive) timer = window.setTimeout(loop, 0);
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled]);

  useEffect(() => {
    const onCmd = (e: Event) => {
      const action = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (!action) return;
      switch (action) {
        case "nav_up":
        case "nav_down":
        case "nav_left":
        case "nav_right": {
          const dir = action.slice(4) as "up" | "down" | "left" | "right";
          if (document.querySelector(".player") && !document.querySelector(".pp-panel")) {
            // In the player the D-pad uses the keyboard table: ←/→ seek ±5 s, ↑/↓ change volume.
            const keyName = "Arrow" + dir.charAt(0).toUpperCase() + dir.slice(1);
            const target = (document.activeElement as HTMLElement | null) || document.body;
            const keep = target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, code: keyName, bubbles: true, cancelable: true }));
            if (!keep) break;
          }
          moveFocus(dir);
          break;
        }
        case "nav_ok": pressCurrent(); break;
        case "nav_back": back(); break;
        case "nav_home": home(); break;
        case "nav_menu": {
          // Меню пульта на ТВ: в плеере — «Параметры», иначе открыть/закрыть настройки.
          if (document.querySelector(".player")) document.querySelector<HTMLElement>(".player .pe-gear")?.click();
          else if (document.querySelector(".v9-settings")) (document.querySelector<HTMLElement>(".v9-settings__close"))?.click();
          else document.querySelector<HTMLElement>("#v9nav-settings")?.click();
          break;
        }
        case "text": typeText((e as CustomEvent<{ text?: string }>).detail?.text ?? ""); break;
        case "mute": key("KeyM", "m"); break;
        case "vol_up": key("ArrowUp", "ArrowUp"); break;
        case "vol_down": key("ArrowDown", "ArrowDown"); break;
        case "subtitles": key("KeyC", "c"); break;
        case "fullscreen": key("KeyF", "f"); break;
        default: break;
      }
      // The command may open/close a layer whose focus target settles a frame later.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          let active = document.activeElement;
          if (!active || active === document.body || active === document.documentElement) {
            const settings = document.querySelector<HTMLElement>(".v9-settings");
            const layer = activeLayer();
            const target = settings
              ? settings.querySelector<HTMLElement>(".v9-settings__item.is-active, .v9-settings__item, button:not([disabled]), a[href]")
              : layer
                ? visibleFocusables()[0] || null
                : null;
            target?.focus({ preventScroll: true });
            active = document.activeElement;
          }
          if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) markRemoteFocus(active);
        }),
      );
    };
    window.addEventListener("kadr:remote-nav", onCmd);
    return () => window.removeEventListener("kadr:remote-nav", onCmd);
  }, []);

  // A mouse/touch interaction or native Tab focus takes the highlight away from the remote cursor.
  useEffect(() => {
    const clear = () => document.querySelectorAll(".v9-remote-focus").forEach((el) => el.classList.remove("v9-remote-focus"));
    const onFocusIn = (e: FocusEvent) => {
      document.querySelectorAll(".v9-remote-focus").forEach((el) => {
        if (el !== e.target) el.classList.remove("v9-remote-focus");
      });
    };
    window.addEventListener("pointerdown", clear, true);
    window.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("pointerdown", clear, true);
      window.removeEventListener("focusin", onFocusIn, true);
    };
  }, []);
}
