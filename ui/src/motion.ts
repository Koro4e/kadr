/**
 * KADR · Motion 2026 — маленький runtime для View Transitions API (Baseline Newly available 14.10.2025).
 * Держит в одном месте две вещи, которые иначе разъезжаются по компонентам:
 *   1) `startViewTransition` только когда есть API, нет reduced-motion и вкладка не в фоне;
 *   2) класс `kadr-vt` на <html> на время перехода — удобный крючок для отладки и CSS.
 * Длительности, кривые и имена групп (view-transition-name) — в CSS (redesign.css, раздел «Motion 2026»).
 */

/**
 * Ручной дубль reduced-motion из настроек: класс `kadr-reduced-motion` на <html>
 * (settings.reduced_motion / localStorage kadr.prefs, ставит settings-data-dev в App.tsx).
 * Системная настройка — prefers-reduced-motion: reduce — проверяется отдельно ниже.
 */
export function manualReducedMotion(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("kadr-reduced-motion");
}

/** Уважает prefers-reduced-motion и ручной дубль, не запускает переход на скрытой вкладке. */
export function motionAllowed(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document.startViewTransition !== "function") return false;
  if (document.visibilityState === "hidden") return false;
  if (manualReducedMotion()) return false;
  try {
    return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
}

let activeTransitions = 0;
let activeShared = 0;

function mark(doc: Document = document, shared: boolean | "back" = false): () => void {
  const root = doc.documentElement;
  activeTransitions += 1;
  root.classList.add("kadr-vt");
  if (shared) {
    // task-75: shared-element переход (постер полки ↔ арт деталки). Класс `kadr-vt-share`
    // переключает кадрирование kadr-page/root под этот сценарий (см. redesign.css «Motion 2026»):
    // открытие — под летящим постером сразу виден новый слой деталки; возврат (`kadr-vt-share-back`) —
    // под летящим постером сразу видна полка. Сам morphed-элемент летит отдельной группой
    // ::view-transition-group(kadr-share).
    activeShared += 1;
    root.classList.add("kadr-vt-share");
    // Режим кадрирования определяет ТОЛЬКО последний запущенный переход: при быстром «назад-вперёд»
    // предыдущий VT может ещё не успеть завершиться (его finished резолвится позже), и старый
    // класс -back не должен окрашивать кадрирование нового открытия.
    root.classList.toggle("kadr-vt-share-back", shared === "back");
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    activeTransitions = Math.max(0, activeTransitions - 1);
    if (activeTransitions === 0) root.classList.remove("kadr-vt");
    if (shared) {
      activeShared = Math.max(0, activeShared - 1);
      if (activeShared === 0) {
        root.classList.remove("kadr-vt-share");
        root.classList.remove("kadr-vt-share-back");
      }
    }
  };
}

export type ViewTransitionRun = {
  /** true — шёл настоящий VT; false — update выполнен сразу, без анимации. */
  started: boolean;
  /** Резолвится (никогда не отклоняется), когда снимки VT сняты и псевдодерево убрано; для started=false — уже resolved. */
  finished: Promise<void>;
};

export type ViewTransitionOptions = {
  /** task-75: см. mark(). */
  shared?: boolean | "back";
};

/**
 * Запускает VT вокруг синхронной `update` (React: flushSync(() => setState(...)) — снимок нового
 * состояния движок делает сразу после возврата из колбэка).
 * Возвращает `{ started, finished }`: при reduced-motion/отсутствии API/фоновой вкладке update
 * выполняется сразу, `started=false`, `finished` уже разрешён.
 *
 * ВАЖНО (task-35): фокус на элемент новой страницы нельзя ставить синхронно/в rAF до окончания
 * перехода — Chrome в момент снятия снимков сбрасывает его на <body>. Ставьте фокус после `finished`.
 */
export function runViewTransition(update: () => void, options?: ViewTransitionOptions): ViewTransitionRun {
  if (!motionAllowed()) {
    update();
    return { started: false, finished: Promise.resolve() };
  }
  let started: ViewTransition | null = null;
  let unmark: (() => void) | null = null;
  let updated = false;
  try {
    unmark = mark(document, options && options.shared);
    started = document.startViewTransition(() => {
      updated = true;
      update();
    });
  } catch {
    unmark?.();
    // API есть, но старт не удался (например, уже идёт другой переход) — выполняем обновление как обычно.
    if (!updated) update();
    return { started: false, finished: Promise.resolve() };
  }
  const release = () => unmark?.();
  started.finished.then(release, release);
  started.ready.catch(() => undefined);
  const finished = started.finished.then(
    () => undefined,
    () => undefined
  );
  return { started: true, finished };
}

/* ───────────────────────────────────────────────────────────────────────────
 * task-75 · Shared element: постер/кадр карточки полки ↔ арт деталки.
 * Имя `kadr-share` получает ТОЛЬКО выбранный элемент и только на время перехода:
 *   • старое состояние — источник (карточка полки при открытии; арт деталки при возврате);
 *   • внутри update (после commit новой разметки) старое имя снимается, новое вешается на цель;
 *   • после finished/ошибки/reduced-motion/без API инлайновых имён не остаётся вовсе.
 * Имя inline (а не классом): view-transition-name обязан быть уникальным в документе,
 * а в DOM одновременно живут и полка (inert под слоем), и деталка.
 * ─────────────────────────────────────────────────────────────────────────── */

export const SHARED_VT_NAME = "kadr-share";
/** Страховка: если браузер не довёл finished (убитая вкладка/отказ движка), имя всё равно снимается. */
const SHARED_VT_MAX_MS = 1500;

type SharedState = {
  nodes: HTMLElement[];
  timer: number;
};
let sharedState: SharedState | null = null;

function clearSharedTransition() {
  const st = sharedState;
  if (!st) return;
  sharedState = null;
  window.clearTimeout(st.timer);
  for (const node of st.nodes) {
    if (node.style.getPropertyValue("view-transition-name") === SHARED_VT_NAME) {
      node.style.removeProperty("view-transition-name");
      if (!node.getAttribute("style")) node.removeAttribute("style");
    }
  }
}

export type SharedTransitionArgs = {
  /** Элемент старого состояния (уже в DOM): его снимок полетит первым. null → обычный update без анимации. */
  source: HTMLElement | null;
  /** Синхронное обновление состояния (React: flushSync). */
  update: () => void;
  /**
   * Цель нового состояния. Вызывается СРАЗУ после update, пока движок ещё не снял снимок нового
   * состояния: либо это уже существующий в DOM узел, либо сам колбэк обновляет DOM и возвращает узел.
   */
  target: () => HTMLElement | null;
  /** "back" — возврат из деталки на полку (см. mark()). */
  direction?: "back" | "open";
};

/**
 * Запускает VT с общим элементом. Прогрессивное улучшение: без API/reduced-motion/фоновой вкладке
 * (или если цель не нашлась) update выполняется сразу и синхронно, инлайновых имён не остаётся.
 */
export function runSharedViewTransition(args: SharedTransitionArgs): ViewTransitionRun & { shared: boolean } {
  const { source, update, target } = args;
  // Предыдущий незавершённый shared-переход (быстрый «назад-вперёд») не должен оставить имён.
  clearSharedTransition();
  if (!source || !source.isConnected || !motionAllowed()) {
    update();
    return { started: false, shared: false, finished: Promise.resolve() };
  }
  const nodes: HTMLElement[] = [source];
  let targetNode: HTMLElement | null = null;
  let released = false;
  // Имя старому состоянию — ДО startViewTransition (снимок «до» движок делает синхронно в момент вызова).
  source.style.setProperty("view-transition-name", SHARED_VT_NAME);
  // Пока у элемента есть view-transition-name, он «поднимается» в отдельный слой (как will-change: transform),
  // и Chrome может поменять для него базу захвата фокуса. Поэтому на время перехода фокус убираем с арта
  // (он внутри карточки/слоя деталки): и для обратного перехода, и для краткого мига в go().
  const activeNow = document.activeElement;
  if (activeNow instanceof HTMLElement && source.contains(activeNow)) activeNow.blur();
  const run = runViewTransition(
    () => {
      // Старое имя снимаем до commit: иначе в новом состоянии два элемента с одним именем.
      if (source.style.getPropertyValue("view-transition-name") === SHARED_VT_NAME) {
        source.style.removeProperty("view-transition-name");
        if (!source.getAttribute("style")) source.removeAttribute("style");
      }
      update();
      try {
        targetNode = target();
      } catch {
        targetNode = null;
      }
      if (targetNode && targetNode !== source && targetNode.isConnected) {
        targetNode.style.setProperty("view-transition-name", SHARED_VT_NAME);
        nodes.push(targetNode);
      }
    },
    { shared: args.direction === "back" ? "back" : true }
  );
  const state: SharedState = {
    nodes,
    timer: window.setTimeout(() => clearSharedTransition(), SHARED_VT_MAX_MS),
  };
  sharedState = state;
  const done = () => {
    if (released) return;
    released = true;
    // Если этот переход уже вытеснен более новым shared-переходом (быстрый «назад-вперёд»),
    // его узлы уже очищены/переименованы новым владельцем — чужое имя не трогаем.
    if (sharedState === state) clearSharedTransition();
    else window.clearTimeout(state.timer);
  };
  if (!run.started) done();
  else run.finished.then(done, done);
  // ВАЖНО: `shared` вычисляется лениво (геттер) — target() вызывается синхронно внутри startViewTransition,
  // а здесь мы лишь возвращаемся из runSharedViewTransition раньше, чем браузер вызовет колбэк update.
  const finished = run.finished.then(() => {
    done();
    return undefined;
  });
  return {
    started: run.started,
    get shared() {
      return nodes.length > 1;
    },
    finished,
  };
}
