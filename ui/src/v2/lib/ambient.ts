import { useEffect } from "react";

/**
 * «Цвет приносит кино»: оттенок главного кадра становится цветом прогресса и
 * мягкого света на фоне. Считается один раз на картинку (canvas 32×18, CORS).
 * Если картинка не отдаёт CORS или браузер против — остаются нейтральные токены.
 */

type Hsl = { h: number; s: number };

const cache = new Map<string, Hsl | null>();

function dominantHue(data: Uint8ClampedArray): Hsl | null {
  const BINS = 24;
  const weight = new Float32Array(BINS);
  const sin = new Float32Array(BINS);
  const cos = new Float32Array(BINS);
  const sat = new Float32Array(BINS);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const l = (max + min) / 2;
    if (d < 0.06 || l < 0.06 || l > 0.95) continue;
    const s = d / (1 - Math.abs(2 * l - 1));
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    const w = d * (0.4 + l);
    const bin = Math.min(BINS - 1, Math.floor((h / 360) * BINS));
    const rad = (h * Math.PI) / 180;
    weight[bin] += w;
    sin[bin] += Math.sin(rad) * w;
    cos[bin] += Math.cos(rad) * w;
    sat[bin] += s * w;
  }
  let best = 0;
  let bestScore = 0;
  for (let i = 0; i < BINS; i += 1) {
    const score = weight[i] + 0.5 * (weight[(i + 1) % BINS] + weight[(i + BINS - 1) % BINS]);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (bestScore < 1.2 || weight[best] === 0) return null;
  const h = ((Math.atan2(sin[best], cos[best]) * 180) / Math.PI + 360) % 360;
  return { h, s: sat[best] / weight[best] };
}

function hslToRgb(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `${f(0)} ${f(8)} ${f(4)}`;
}

function apply(value: Hsl | null): void {
  const style = document.documentElement.style;
  if (!value) {
    style.removeProperty("--amb");
    style.removeProperty("--amb-deep");
    return;
  }
  const light = document.documentElement.dataset.theme === "light";
  const s = Math.max(0.35, Math.min(0.9, value.s));
  // Синие и фиолетовые на той же светлоте глазу темнее — поднимаем их.
  const lift = value.h > 210 && value.h < 300 ? 0.1 : 0;
  style.setProperty("--amb", light ? hslToRgb(value.h, s, 0.36 + lift / 2) : hslToRgb(value.h, s, 0.62 + lift));
  style.setProperty("--amb-deep", light ? hslToRgb(value.h, Math.min(s, 0.5), 0.82) : hslToRgb(value.h, Math.min(s, 0.62), 0.17));
}

/** Вешает цвет кадра на :root, пока экран открыт. null — нейтральные токены. */
export function useAmbient(imageUrl: string | null | undefined, theme?: string): void {
  useEffect(() => {
    if (!imageUrl) {
      apply(null);
      return;
    }
    if (cache.has(imageUrl)) {
      apply(cache.get(imageUrl) ?? null);
      return;
    }
    let alive = true;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      let value: Hsl | null = null;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 18;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(img, 0, 0, 32, 18);
          value = dominantHue(ctx.getImageData(0, 0, 32, 18).data);
        }
      } catch {
        value = null;
      }
      cache.set(imageUrl, value);
      if (alive) apply(value);
    };
    img.onerror = () => {
      cache.set(imageUrl, null);
      if (alive) apply(null);
    };
    // TMDB: для выборки цвета хватает самой маленькой версии.
    img.src = imageUrl.replace(/(image\.tmdb\.org\/t\/p\/)w\d+\//, "$1w300/");
    return () => {
      alive = false;
    };
  }, [imageUrl, theme]);

  useEffect(() => () => apply(null), []);
}
