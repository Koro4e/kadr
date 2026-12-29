import { useSyncExternalStore } from "react";
import type { ApiTitle } from "../../data";

/**
 * Контекст шторки «Выберите источник»: что именно смотрим и откуда продолжаем.
 * Шторка живёт вне страниц (портальный Sheet в App), поэтому состояние открытия —
 * маленький модульный стор: openSourcePicker(ctx) можно звать из любого места.
 */
export type SourcePickerContext = {
  titleId: string;
  /** Отображаемое название (для шапки шита). */
  title: string;
  /** Исходный объект тайтла — уходит в существующий app.startPlay (без потери жанров/постера). */
  apiTitle?: ApiTitle;
  originalTitle?: string;
  year?: string;
  /** Тайтл — сериал: показываем серию и суффиксы провайдеров. */
  series?: boolean;
  episode?: { season: number; episode: number };
  /** Позиция возобновления (сек), 0 — с начала. */
  position?: number;
  poster?: string | null;
};

export type SourcePickerState = SourcePickerContext & { seq: number };

let state: SourcePickerState | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const cb of listeners) cb();
}

export function openSourcePicker(ctx: SourcePickerContext): void {
  state = { ...ctx, seq: ++seq };
  emit();
}

export function closeSourcePicker(): void {
  if (!state) return;
  state = null;
  emit();
}

export function getSourcePicker(): SourcePickerState | null {
  return state;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useSourcePicker(): SourcePickerState | null {
  return useSyncExternalStore(subscribe, getSourcePicker, () => null);
}

/**
 * Выбранный пользователем источник для тайтла (живёт в памяти до смены/ошибки):
 * PlayerPage берёт его как `preferred` и резолвит только этот кандидат (тело запроса
 * /api/sources/resolve — его provider/candidate_id). Пустой preferred уходит в автопоиск.
 */
export type PreferredSource = { candidateId?: string; provider?: string };

const preferredByTitle = new Map<string, PreferredSource>();

export function setPreferredSource(titleId: string, preferred: PreferredSource | null): void {
  if (preferred && (preferred.candidateId || preferred.provider)) preferredByTitle.set(titleId, preferred);
  else preferredByTitle.delete(titleId);
}

export function getPreferredSource(titleId: string): PreferredSource | null {
  return preferredByTitle.get(titleId) || null;
}

/**
 * Ревизия запуска: растёт при каждом выборе источника в шите. App включает её в key
 * PlayerPage — выбор из шита поверх уже открытого /watch (в т.ч. с тем же провайдером)
 * перезапускает сессию плеера с новым `preferred`, не меняя логику эффектов плеера.
 */
let launchRev = 0;
const launchListeners = new Set<() => void>();

export function bumpSourceLaunch(): void {
  launchRev += 1;
  for (const cb of launchListeners) cb();
}

export function useSourceLaunchRev(): number {
  return useSyncExternalStore(
    (cb) => {
      launchListeners.add(cb);
      return () => launchListeners.delete(cb);
    },
    () => launchRev,
    () => 0,
  );
}
