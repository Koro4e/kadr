import { Baby, KeyRound, ShieldCheck } from "lucide-react";

type Props = {
  t: (en: string, ru: string) => string;
  kidsOn: boolean;
  /** PIN уже задан (хэш есть в localStorage). */
  hasPin: boolean;
  /** Клик по переключателю «Только детское» (включение/выход — через PIN-диалог в App). */
  onToggle: () => void;
  /** «Задать PIN» (если не задан) или «Сменить PIN» (с проверкой текущего). */
  onChangePin: () => void;
};

/**
 * KADR · детский режим (task-45): блок в настройках.
 * В детском режиме переключатель только просит PIN на выход; отдельная строка «Выйти из детского режима».
 */
export function KidsSettingsSection({ t, kidsOn, hasPin, onToggle, onChangePin }: Props) {
  const onOff = kidsOn ? t("On", "Вкл") : t("Off", "Выкл");
  return (
    <div className="my-grp kadr-grp kids-settings" role="group" aria-label={t("Kids mode", "Детский режим")}>
      <div className="kadr-grp-title" aria-hidden="true">
        {t("Kids mode", "Детский режим")}
      </div>
      <button
        type="button"
        id="settingKids"
        data-row={17}
        className={"my-row my-row-action kadr-row kids-row" + (kidsOn ? " is-on" : "")}
        aria-pressed={kidsOn}
        onClick={onToggle}
      >
        <span className="kids-row-copy">
          <span className="my-row-label">
            <Baby size={16} strokeWidth={1.7} aria-hidden="true" />
            {t("Kids only", "Только детское")}
          </span>
          <span className="kids-row-sub">
            {kidsOn
              ? t("Only allowed titles are shown. A PIN is needed to turn it off.", "Показываются только разрешённые тайтлы. Для выключения нужен PIN.")
              : hasPin
                ? t("Hides adult titles and asks for a PIN to exit.", "Скрывает взрослые тайтлы и просит PIN для выхода.")
                : t("Create a 4-digit parent PIN to turn it on.", "Чтобы включить, задайте 4-значный PIN родителя.")}
          </span>
        </span>
        <span className="kadr-switch-state my-row-value">{onOff}</span>
        <span className="kadr-switch" aria-hidden="true">
          <i />
        </span>
      </button>
      <div className="kids-settings-meta">
        <span className={"kids-settings-state" + (hasPin ? " is-ready" : "")}>
          <ShieldCheck size={14} strokeWidth={1.7} aria-hidden="true" />
          {hasPin
            ? t("Parent PIN is set", "PIN родителя задан")
            : t("Parent PIN is not set", "PIN родителя не задан")}
        </span>
        <button type="button" id="settingKidsPin" data-row={17} className="kadr-btn kadr-btn-ghost kids-settings-pin" onClick={onChangePin}>
          <KeyRound size={14} strokeWidth={1.7} aria-hidden="true" />
          {hasPin ? t("Change PIN", "Сменить PIN") : t("Set PIN", "Задать PIN")}
        </button>
      </div>
      {kidsOn && (
        <p className="my-hint kids-settings-hint">
          {t(
            "The filter is heuristic: it hides adult genres and titles without trusted metadata. It does not replace adult supervision.",
            "Фильтр эвристический: он скрывает взрослые жанры и тайтлы без надёжных метаданных. Он не заменяет присмотр взрослых.",
          )}
        </p>
      )}
    </div>
  );
}
