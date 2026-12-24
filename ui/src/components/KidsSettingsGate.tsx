import { ArrowLeft, Lock, KeyRound } from "lucide-react";

type Props = {
  t: (en: string, ru: string) => string;
  /** sheet — PIN-гейт внутри шита настроек; page — отдельная страница-заглушка («Плагины»). */
  variant?: "sheet" | "page";
  /** «Ввести PIN родителя» — открыть диалог PIN (App.askSettingsParents / openPluginsPage). */
  onUnlock: () => void;
  /** «Назад в каталог» — закрыть шит настроек (App.back) или вернуться на главную (go(0)). */
  onBack: () => void;
};

/**
 * KADR · детский режим (task-45, P3-доработка): PIN-гейт шита настроек и страницы «Плагины».
 * Пока гейт активен, содержимое (язык, субтитры, папки, экспорт/импорт/сброс, смена PIN, подключение источников)
 * не рендерится вовсе — до верного родительского PIN меняется только сам PIN-диалог.
 */
export function KidsSettingsGate({ t, variant = "sheet", onUnlock, onBack }: Props) {
  const page = variant === "page";
  return (
    <div
      className={"sheet-body my-settings-body kids-gate" + (page ? " kids-gate-page" : "")}
      role="group"
      aria-labelledby="kids-gate-title"
      aria-describedby="kids-gate-desc"
    >
      <div className="kids-gate-card">
        <div className="kids-gate-icon" aria-hidden="true">
          <Lock size={page ? 28 : 24} strokeWidth={1.6} />
        </div>
        <div className="kids-gate-kicker">KADR · {t("KIDS MODE", "ДЕТСКИЙ РЕЖИМ")}</div>
        <h3 className="kids-gate-title" id="kids-gate-title">
          {page ? t("For parents only", "Только для родителей") : t("Settings for parents", "Настройки для родителей")}
        </h3>
        <p className="kids-gate-text" id="kids-gate-desc">
          {page
            ? t(
                "Connecting online sources is locked while “Kids only” is on. Enter the parent PIN to open it.",
                "Подключение онлайн-источников закрыто, пока включён режим «Только детское». Введите PIN родителя, чтобы открыть этот раздел.",
              )
            : t(
                "Settings are locked while “Kids only” is on. Enter the parent PIN to change the language, playback, captions, folders or library data.",
                "Пока включён режим «Только детское», настройки закрыты. Введите PIN родителя, чтобы изменить язык, воспроизведение, субтитры, папки или данные библиотеки.",
              )}
        </p>
        <div className="kids-gate-actions">
          <button
            type="button"
            id="kidsSettingsUnlock"
            data-row={1}
            className="kids-btn kids-btn-solid kids-gate-primary"
            onClick={onUnlock}
          >
            <KeyRound size={15} strokeWidth={1.8} aria-hidden="true" />
            {page ? t("Enter parent PIN", "Ввести PIN родителя") : t("Enter parent PIN", "Ввести PIN родителя")}
          </button>
          <button type="button" id="kidsSettingsBack" data-row={2} className="kids-btn kids-btn-ghost" onClick={onBack}>
            <ArrowLeft size={15} strokeWidth={1.8} aria-hidden="true" />
            {t("Back to kids catalogue", "К детским фильтрам")}
          </button>
        </div>
        <p className="kids-gate-note">
          {page
            ? t(
                "5 wrong attempts lock the PIN pad for 30 seconds.",
                "5 неверных попыток блокируют ввод PIN на 30 секунд.",
              )
            : t(
                "5 wrong attempts lock the PIN pad for 30 seconds — even if you close settings. Access is locked again after you leave settings.",
                "5 неверных попыток блокируют ввод PIN на 30 секунд — даже если закрыть настройки. После выхода из настроек доступ снова закроется.",
              )}
        </p>
      </div>
    </div>
  );
}
