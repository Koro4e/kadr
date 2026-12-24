import { useEffect } from "react";
import { useRemoteEnabled } from "../remote";

/**
 * Навигация по интерфейсу KADR с телефонного пульта: nav_up / nav_down /
 * nav_left / nav_right / nav_ok / nav_back / nav_home.
 * Действует на реальный интерфейс (фокус, клики, закрытие панелей), а не на макет.
 */
const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function visibleFocusables(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const selectors = [
    ".v9-side__item",
    ".main-pane " + FOCUSABLE.replace(/, /g, ", .main-pane "),
    ".v9-search " + FOCUSABLE.replace(/, /g, ", .v9-search "),
    ".detail-view " + FOCUSABLE.replace(/, /g, ", .detail-view "),
    ".sheet " + FOCUSABLE.replace(/, /g, ", .sheet "),
    ".quicklook-layer " + FOCUSABLE.replace(/, /g, ", .quicklook-layer "),
    ".remote-panel " + FOCUSABLE.replace(/, /g, ", .remote-panel "),
    ".player " + FOCUSABLE.replace(/, /g, ", .player "),
  ];
  const scope: ParentNode = document;
  const seen = new Set<Element>();
  for (const sel of selectors) {
    let list: NodeListOf<HTMLElement>;
    try {
      list = scope.querySelectorAll<HTMLElement>(sel);
    } catch {
      continue;
    }
    for (const el of list) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.closest("[inert]")) continue;
      if (el.closest(".v9-old-drawer, .v9-side[hidden]")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.bottom < -4 || r.top > window.innerHeight + 4 || r.right < -4 || r.left > window.innerWidth + 4) continue;
      out.push(el);
    }
  }
  return out;
}

export function moveFocus(dir: "up" | "down" | "left" | "right"): boolean {
  const items = visibleFocusables();
  if (!items.length) return false;
  let active = document.activeElement as HTMLElement | null;
  if (active && !items.includes(active)) {
    // фокус на обёртке/некликабельном — берём ближайший фокусируемый предок
    const inner = active.querySelector?.("input, button, a[href]") as HTMLElement | null;
    if (inner && items.includes(inner)) active = inner;
  }
  if (!active || !items.includes(active)) {
    items[0]?.focus({ preventScroll: true });
    return true;
  }
  const r = active.getBoundingClientRect();
  const ax = r.left + r.width / 2;
  const ay = r.top + r.height / 2;
  let best: { el: HTMLElement; score: number } | null = null;
  for (const el of items) {
    if (el === active) continue;
    if (active.contains(el)) continue;
    // стрелки прокрутки полок не должны ловить вертикальный D-pad — идём сразу к карточкам
    if ((dir === "up" || dir === "down") && el.classList.contains("rail-arrow")) continue;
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
    // штраф за смещение по поперечной оси: сосед на той же «строке» выигрывает
    const score = main + cross * 2.4;
    if (!best || score < best.score) best = { el, score };
  }
  if (!best) return false;
  best.el.focus({ preventScroll: false });
  best.el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  // дать визуальную подсветку, даже если :focus-visible не применился (пульт)
  best.el.classList.add("v9-remote-focus");
  window.setTimeout(() => best?.el.classList.remove("v9-remote-focus"), 1200);
  return true;
}

function pressCurrent(): boolean {
  const a = document.activeElement as HTMLElement | null;
  if (!a) {
    const first = visibleFocusables()[0];
    first?.focus();
    return Boolean(first);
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
  if (document.querySelector(".detail-layer, .sheet-layer, .quicklook-layer, .remote-panel, .player")) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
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
  window.dispatchEvent(new KeyboardEvent("keydown", { code, key: keyName, bubbles: true, cancelable: true }));
  return true;
}

function home(): boolean {
  const closeSearch = document.querySelector<HTMLElement>(".v9-search .v9-iconbtn");
  if (closeSearch) closeSearch.click();
  const nav = document.getElementById("v9nav-0") as HTMLElement | null;
  nav?.click();
  return Boolean(nav);
}

export function useV9RemoteNav(): void {
  const enabled = useRemoteEnabled();
  // Собственный long-poll: штатный бридж в remote.ts слушает команды только в плеере,
  // а D-pad нужен и на главной/в каталоге/в настройках.
  useEffect(() => {
    if (!enabled) return;
    const quiet = document.querySelector(".player");
    if (quiet) return;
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
              const isNav = /^nav_|^text$|^mute$|^vol_|^subtitles$|^fullscreen$/.test(c.action || "");
              const inPlayer = Boolean(document.querySelector(".player"));
              if (isNav && (!inPlayer || c.action === "nav_back" || c.action === "nav_home" || c.action === "nav_menu")) {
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
        case "nav_up": moveFocus("up"); break;
        case "nav_down": moveFocus("down"); break;
        case "nav_left": moveFocus("left"); break;
        case "nav_right": moveFocus("right"); break;
        case "nav_ok": pressCurrent(); break;
        case "nav_back": back(); break;
        case "nav_home": home(); break;
        case "nav_menu": {
          // Меню пульта на ТВ: открыть/закрыть настройки
          if (document.querySelector(".v9-settings")) (document.querySelector<HTMLElement>(".v9-settings__close"))?.click();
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
    };
    window.addEventListener("kadr:remote-nav", onCmd);
    return () => window.removeEventListener("kadr:remote-nav", onCmd);
  }, []);
}
