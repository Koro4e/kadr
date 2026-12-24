import { useEffect, useRef, useState } from "react";

/**
 * Motion 2026 · P7 «загрузка без мигания».
 * Возвращает true, только если `active` держится true дольше `delay` мс (по умолчанию 150).
 * Скелетоны/плейсхолдеры монтируются по этому флагу: при быстром ответе (локальный API — единицы мс)
 * они не успевают появиться и не мигают; при реальном ожидании — появляются через 150 мс и остаются,
 * пока идёт загрузка. При снятии `active` флаг сбрасывается и таймер очищается.
 */
export function useDelayedFlag(active: boolean, delay = 150): boolean {
  const [on, setOn] = useState(false);
  const shown = useRef(false);
  useEffect(() => {
    if (!active) {
      shown.current = false;
      setOn(false);
      return;
    }
    if (shown.current) return;
    const timer = window.setTimeout(() => {
      shown.current = true;
      setOn(true);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, delay]);
  // active=false → false сразу в этом же рендере, не дожидаясь эффекта (нет кадра с исчезающим скелетоном).
  return active && on;
}
