import { ArrowLeft, Lock, ShieldCheck } from "lucide-react";

type Props = {
  t: (en: string, ru: string) => string;
  /** Вернуться к детскому каталогу (на главную). */
  onBack: () => void;
  /** «Родителям»: запросить PIN, чтобы выйти из детского режима. */
  onAskParent: () => void;
};

/**
 * KADR · детский режим (task-45): заглушка вместо карточки тайтла, который не прошёл фильтр.
 * Показывается и при прямом deep-link (#/t/<id>, #/t/<id>/play): контент не рендерится вовсе.
 */
export function KidsModeBlocked({ t, onBack, onAskParent }: Props) {
  return (
    <section className="kids-blocked" role="alertdialog" aria-modal="true" aria-labelledby="kids-blocked-title" aria-describedby="kids-blocked-text">
      <div className="kids-blocked-card">
        <div className="kids-blocked-icon" aria-hidden="true">
          <Lock size={22} strokeWidth={1.6} />
        </div>
        <div className="kids-blocked-kicker">KADR · {t("KIDS MODE", "ДЕТСКИЙ РЕЖИМ")}</div>
        <h1 className="kids-blocked-title" id="kids-blocked-title">
          {t("Not available in kids mode", "Недоступно в детском режиме")}
        </h1>
        <p className="kids-blocked-text" id="kids-blocked-text">
          {t(
            "This title is hidden while “Kids only” is on. Pick something from the kids catalogue or ask a parent to turn kids mode off.",
            "Этот тайтл скрыт, пока включён режим «Только детское». Выберите что-нибудь из детского каталога или попросите родителя выключить детский режим.",
          )}
        </p>
        <div className="kids-blocked-actions">
          <button type="button" className="kids-btn kids-btn-solid" onClick={onBack} autoFocus>
            <ArrowLeft size={15} strokeWidth={1.8} aria-hidden="true" />
            {t("Back to kids catalogue", "К детским фильмам")}
          </button>
          <button type="button" className="kids-btn kids-btn-ghost kids-blocked-parent" onClick={onAskParent}>
            <ShieldCheck size={15} strokeWidth={1.7} aria-hidden="true" />
            {t("For parents", "Родителям")}
          </button>
        </div>
        <p className="kids-blocked-note">
          {t(
            "The kids filter is a heuristic based on genres and ratings from TMDB. It does not replace adult supervision.",
            "Детский фильтр эвристический: он опирается на жанры и оценки TMDB. Он не заменяет присмотр взрослых.",
          )}
        </p>
      </div>
    </section>
  );
}
