import { useEffect, useState } from "react";

/** GET /api/titles/{id}/watch-providers — legal offers via TMDB/JustWatch. */
export type WatchOffer = { provider_id: number; name: string; logo?: string | null; link?: string };
export type WatchGroupKey = "flatrate" | "free" | "ads" | "rent" | "buy";
export type WatchInfo = {
  available: boolean;
  reason?: string | null;
  region?: string;
  link?: string | null;
  groups?: Partial<Record<WatchGroupKey, WatchOffer[]>>;
  total?: number;
  attribution_text?: string;
  terms?: string;
};

const GROUPS: { key: WatchGroupKey; ru: string; en: string }[] = [
  { key: "flatrate", ru: "По подписке", en: "Subscription" },
  { key: "free", ru: "Бесплатно", en: "Free" },
  { key: "ads", ru: "С рекламой", en: "With ads" },
  { key: "rent", ru: "Аренда", en: "Rent" },
  { key: "buy", ru: "Покупка", en: "Buy" },
];

/** Tiny module cache so re-opening the same title doesn't refetch an unchanged answer. */
const cache = new Map<string, WatchInfo | null>();

function LoadedLogo({ logo, name }: { logo?: string | null; name: string }) {
  const [failed, setFailed] = useState(false);
  if (!logo || failed) {
    return (
      <span className="watch-logo-fallback" aria-hidden="true">
        {name.trim().slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <img
      className="watch-logo"
      src={logo}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

type Props = {
  titleId?: string | null;
  region?: string;
  t: (en: string, ru: string) => string;
  ru: boolean;
};

/**
 * «Где смотреть» — quiet legal-offers strip next to the synopsis.
 * Deliberately silent when there is nothing trustworthy to show: the block only
 * appears for available offers with at least one provider, always with the
 * JustWatch attribution and its outbound link. Missing metadata, demo mode and
 * network failures hide it entirely — it is supplementary, never an error.
 */
export function WatchProviders({ titleId, region = "RU", t, ru }: Props) {
  const [info, setInfo] = useState<WatchInfo | null>(null);
  useEffect(() => {
    if (!titleId) {
      setInfo(null);
      return;
    }
    const key = titleId + "|" + region;
    if (cache.has(key)) {
      setInfo(cache.get(key) ?? null);
      return;
    }
    let alive = true;
    setInfo(null);
    fetch(`/api/titles/${encodeURIComponent(titleId)}/watch-providers?region=${encodeURIComponent(region)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: WatchInfo | null) => {
        const clean = data && typeof data === "object" && data.available ? data : null;
        cache.set(key, clean);
        if (alive) setInfo(clean);
      })
      .catch(() => {
        // Network hiccup: don't cache, stay silent, try again next open.
        if (alive) setInfo(null);
      });
    return () => {
      alive = false;
    };
  }, [titleId, region]);

  if (!info || !info.available) return null;
  const groups = GROUPS.map((g) => ({ ...g, items: info.groups?.[g.key] ?? [] })).filter((g) => g.items.length > 0);
  const total = info.total ?? groups.reduce((n, g) => n + g.items.length, 0);
  if (total <= 0) return null;
  const jwLink = info.link || null;
  const attr =
    info.attribution_text ||
    t("Watch provider data provided by JustWatch (via TMDB).", "Данные о площадках — JustWatch (через TMDB).");

  return (
    <section className="watch-block" aria-labelledby="watch-title">
      <div className="watch-head">
        <h2 className="watch-kicker" id="watch-title">{t("Where to watch", "Где смотреть")}</h2>
        {jwLink && (
          <a className="watch-more" href={jwLink} target="_blank" rel="noopener noreferrer">
            {t("All offers on JustWatch", "Все предложения на JustWatch")}
            <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
      <div className="watch-groups">
        {groups.map((g) => (
          <div className="watch-group" key={g.key}>
            <span className="watch-group-label">{ru ? g.ru : g.en}</span>
            <ul className="watch-offers">
              {g.items.map((p) => (
                <li className="watch-offer" key={g.key + p.provider_id}>
                  <LoadedLogo logo={p.logo} name={p.name} />
                  <span>{p.name}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <p className="watch-attr">
        {attr}
        {info.terms && (
          <>
            {" "}
            <a href={info.terms} target="_blank" rel="noopener noreferrer">
              {t("Terms", "Условия")}
            </a>
          </>
        )}
      </p>
    </section>
  );
}

/**
 * Normalised view of a watch-providers payload (kept for callers that already
 * hold the data, e.g. tests or future prefetch during detail hydration).
 */
export function watchGroups(info: WatchInfo | null | undefined): { key: WatchGroupKey; items: WatchOffer[] }[] {
  if (!info || !info.available) return [];
  return GROUPS.map((g) => ({ key: g.key, items: info.groups?.[g.key] ?? [] })).filter((g) => g.items.length > 0);
}
