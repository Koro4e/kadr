import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Baby,
  Check,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  Copy,
  Database,
  Download,
  HeartPulse,
  Info,
  KeyRound,
  Plug,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Tv,
  Upload,
} from "lucide-react";
import { Button, EmptyState, Segmented, Sheet, Spinner, Switch, type SegOption } from "../components/ui";
import { cn } from "../lib/cn";
import { useApp } from "../state/AppContext";
import { errorText, fetchExport, importBackup, request, type ServerSettings } from "../lib/api";
import { setOutputMode, setThemePref, usePrefs, type OutputMode, type ThemePref } from "../lib/prefs";
import { openNativeServerSettings, pickTvUrl, useNativeServerInfo } from "../lib/native";
import {
  fetchPluginLogs,
  fetchPlugins,
  rescanPlugins,
  setPluginEnabled,
  checkPluginHealth,
  type PluginLogEntry,
  type PluginSummary,
} from "../../plugins-api";
import {
  KIDS_LOCK_MS,
  KIDS_MAX_ATTEMPTS,
  clearLockout,
  hashPin,
  isValidPin,
  newSalt,
  readKidsState,
  readLockout,
  samePinHash,
  writeKidsState,
  writeLockout,
  type KidsPersist,
} from "../../components/kidsPolicy";

/* ── Разделы ─────────────────────────────────────────────── */

const SECTIONS = [
  { key: "general", label: "Общие", short: "Язык, оформление и движение", icon: SlidersHorizontal },
  { key: "playback", label: "Воспроизведение", short: "Автозапуск, звук и субтитры", icon: Clapperboard },
  { key: "tv", label: "Телевизор", short: "Вывод, подключение и пульт", icon: Tv },
  { key: "sources", label: "Источники и плагины", short: "Онлайн-источники и их состояние", icon: Plug },
  { key: "kids", label: "Детский режим", short: "Только детское и PIN-код родителя", icon: Baby },
  { key: "data", label: "Данные", short: "Резервная копия, импорт и сброс", icon: Database },
  { key: "about", label: "О приложении", short: "Версия и возможности KADR", icon: Info },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

const SECTION_KEYS: readonly string[] = SECTIONS.map((s) => s.key);

function findSection(section?: string): SectionKey | undefined {
  return section && SECTION_KEYS.includes(section) ? (section as SectionKey) : undefined;
}

/* ── Опции контролов ─────────────────────────────────────── */

const LANGUAGE_OPTIONS: SegOption<string>[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];

const THEME_OPTIONS: SegOption<string>[] = [
  { value: "system", label: "Системная" },
  { value: "dark", label: "Тёмная" },
  { value: "light", label: "Светлая" },
];

const OUTPUT_OPTIONS: SegOption<string>[] = [
  { value: "device", label: "На этом устройстве" },
  { value: "tv", label: "На телевизоре" },
];

type SelectOption = { value: string; label: string; disabled?: boolean };

const LANGUAGE_SELECT: SelectOption[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];

const SPEED_OPTIONS: SelectOption[] = [
  { value: "0.75", label: "0,75×", disabled: true },
  { value: "1", label: "1×" },
  { value: "1.25", label: "1,25×" },
  { value: "1.5", label: "1,5×" },
  { value: "2", label: "2×", disabled: true },
];

const SUBTITLE_SIZE_OPTIONS: SelectOption[] = [
  { value: "small", label: "Мелкий" },
  { value: "medium", label: "Средний" },
  { value: "large", label: "Крупный" },
];

const SUBTITLE_BG_OPTIONS: SelectOption[] = [
  { value: "none", label: "Без фона" },
  { value: "translucent", label: "Полупрозрачный" },
  { value: "solid", label: "Непрозрачный" },
];

/* ── Общие строительные блоки ───────────────────────────── */

function SectionIntro({ title, lead }: { title: string; lead: string }) {
  return (
    <header className="set-intro">
      <h2 className="set-title">{title}</h2>
      <p className="set-lead">{lead}</p>
    </header>
  );
}

function Card({
  title,
  description,
  action,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn("set-card", className)}>
      {(title || description || action) && (
        <header className="set-card__head">
          <div className="set-card__heading">
            {title && <h3 className="set-card__title">{title}</h3>}
            {description && <p className="set-card__desc">{description}</p>}
          </div>
          {action && <div className="set-card__action">{action}</div>}
        </header>
      )}
      <div className="set-card__body">{children}</div>
    </section>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="set-row">
      <div className="set-row__text">
        <span className="set-row__title">{label}</span>
        {hint && <p className="set-row__hint">{hint}</p>}
      </div>
      <div className="set-row__control">
        <Switch checked={checked} onCheckedChange={onChange} label={label} disabled={disabled} />
      </div>
    </div>
  );
}

function SelectRow({
  id,
  label,
  hint,
  value,
  options,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  options: SelectOption[];
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="set-row set-row--select">
      <div className="set-row__text">
        <label className="set-row__title" htmlFor={id}>
          {label}
        </label>
        {hint && (
          <p className="set-row__hint" id={hintId}>
            {hint}
          </p>
        )}
      </div>
      <div className="set-row__control">
        <div className="select-field set-select">
          <select
            id={id}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            aria-describedby={hintId}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDown size={16} strokeWidth={1.7} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

function ChoiceRow({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: SegOption<string>[];
  onChange: (next: string) => void;
}) {
  return (
    <div className="set-row set-row--choice">
      <div className="set-row__text">
        <span className="set-row__title">{label}</span>
        {hint && <p className="set-row__hint">{hint}</p>}
      </div>
      <div className="set-row__control">
        <Segmented value={value} options={options} onChange={onChange} ariaLabel={label} block className="set-seg" />
      </div>
    </div>
  );
}

function LinkCard({
  href,
  icon,
  title,
  hint,
}: {
  href: string;
  icon: ReactNode;
  title: string;
  hint: string;
}) {
  return (
    <a className="set-link-card" href={href}>
      <span className="set-link-card__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="set-link-card__text">
        <span className="set-link-card__title">{title}</span>
        <span className="set-link-card__hint">{hint}</span>
      </span>
      <ChevronRight className="set-link-card__arrow" size={18} strokeWidth={1.6} aria-hidden="true" />
    </a>
  );
}

/* ── Общие ───────────────────────────────────────────────── */

function GeneralSection() {
  const { settings, lang, updateSettings } = useApp();
  const prefs = usePrefs();
  const [savingLang, setSavingLang] = useState(false);

  const changeLanguage = async (value: string) => {
    if (savingLang || value === lang) return;
    if (value !== "ru" && value !== "en") return;
    setSavingLang(true);
    try {
      await updateSettings({ language: value });
    } catch {
      /* контекст уже вернул прежнее значение и показал уведомление */
    } finally {
      setSavingLang(false);
    }
  };

  return (
    <div className="set-section-body">
      <Card title="Язык и оформление" description="Применяются сразу на этом устройстве.">
        <ChoiceRow label="Язык интерфейса" value={lang} options={LANGUAGE_OPTIONS} onChange={(value) => void changeLanguage(value)} />
        <ChoiceRow
          label="Оформление"
          hint="«Системная» следует настройке устройства: днём — светлая тема, вечером — тёмная."
          value={prefs.theme}
          options={THEME_OPTIONS}
          onChange={(value) => setThemePref(value as ThemePref)}
        />
      </Card>
      <Card title="Движение" description="Спокойные переходы вместо резких движения.">
        <ToggleRow
          label="Меньше движения"
          hint="Отключает плавные переходы и анимации."
          checked={Boolean(settings.reduced_motion)}
          onChange={(next) => void updateSettings({ reduced_motion: next }).catch(() => undefined)}
        />
      </Card>
    </div>
  );
}

/* ── Воспроизведение ─────────────────────────────────────── */

function useSettingSaver() {
  const { updateSettings } = useApp();
  const [saving, setSaving] = useState<Set<string>>(() => new Set());
  const save = useCallback(
    async (key: string, patch: Partial<ServerSettings>) => {
      setSaving((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        await updateSettings(patch);
      } catch {
        /* updateSettings уже откатил значение и показал уведомление */
      } finally {
        setSaving((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [updateSettings],
  );
  return { saving, save };
}

function PlaybackSection() {
  const { settings } = useApp();
  const { saving, save } = useSettingSaver();

  const speedNumber = Number(settings.playback_speed);
  const speed = Number.isFinite(speedNumber) && speedNumber > 0 ? String(speedNumber) : "1";
  const audioLanguage = settings.preferred_audio_language === "en" ? "en" : "ru";
  const subtitleLanguage = settings.preferred_subtitle_language === "en" ? "en" : "ru";
  const subtitleSize =
    settings.subtitle_size === "small" || settings.subtitle_size === "large" ? settings.subtitle_size : "medium";
  const subtitleBackground =
    settings.subtitle_background === "none" || settings.subtitle_background === "solid" ? settings.subtitle_background : "translucent";

  const changeSpeed = (value: string) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    void save("playback_speed", { playback_speed: parsed });
  };

  return (
    <div className="set-section-body">
      <Card title="Просмотр" description="Что происходит после запуска фильма или серии.">
        <ToggleRow
          label="Запускать следующую серию"
          hint="После окончания серии автоматически включится следующая."
          checked={settings.autoplay_next !== false}
          onChange={(next) => void save("autoplay_next", { autoplay_next: next })}
          disabled={saving.has("autoplay_next")}
        />
        <ToggleRow
          label="Продолжать с места остановки"
          hint="Открывает фильм с того момента, где вы остановились."
          checked={settings.resume_from_position !== false}
          onChange={(next) => void save("resume_from_position", { resume_from_position: next })}
          disabled={saving.has("resume_from_position")}
        />
        <ToggleRow
          label="Пропускать заставку"
          hint="Если источник позволяет, заставка в начале серии будет пропущена."
          checked={Boolean(settings.skip_intro)}
          onChange={(next) => void save("skip_intro", { skip_intro: next })}
          disabled={saving.has("skip_intro")}
        />
        <SelectRow
          id="set-playback-speed"
          label="Скорость воспроизведения"
          hint="Сервер сохраняет скорости 1×, 1,25× и 1,5×."
          value={speed}
          options={SPEED_OPTIONS}
          onChange={changeSpeed}
          disabled={saving.has("playback_speed")}
        />
      </Card>

      <Card title="Звук и субтитры" description="Предпочтения для дорожек и титров.">
        <ToggleRow
          label="Субтитры"
          hint="Показывать титры при воспроизведении, если они доступны."
          checked={settings.subtitles_enabled !== false}
          onChange={(next) => void save("subtitles_enabled", { subtitles_enabled: next })}
          disabled={saving.has("subtitles_enabled")}
        />
        <SelectRow
          id="set-audio-language"
          label="Язык озвучки"
          hint="Предпочитаемая дорожка, если у источника их несколько."
          value={audioLanguage}
          options={LANGUAGE_SELECT}
          onChange={(next) => void save("preferred_audio_language", { preferred_audio_language: next })}
          disabled={saving.has("preferred_audio_language")}
        />
        <SelectRow
          id="set-subtitle-language"
          label="Язык субтитров"
          value={subtitleLanguage}
          options={LANGUAGE_SELECT}
          onChange={(next) => void save("preferred_subtitle_language", { preferred_subtitle_language: next })}
          disabled={saving.has("preferred_subtitle_language")}
        />
        <SelectRow
          id="set-subtitle-size"
          label="Размер субтитров"
          value={subtitleSize}
          options={SUBTITLE_SIZE_OPTIONS}
          onChange={(next) => void save("subtitle_size", { subtitle_size: next })}
          disabled={saving.has("subtitle_size")}
        />
        <SelectRow
          id="set-subtitle-background"
          label="Фон субтитров"
          hint="Подложка помогает читать титры на светлых кадрах."
          value={subtitleBackground}
          options={SUBTITLE_BG_OPTIONS}
          onChange={(next) => void save("subtitle_background", { subtitle_background: next })}
          disabled={saving.has("subtitle_background")}
        />
      </Card>
    </div>
  );
}

/* ── Телевизор ───────────────────────────────────────────── */

function TvSection() {
  const { output, setOutput, cast, openTvSheet } = useApp();
  const receiverName = cast.activeReceiver?.name || "Телевизор";

  return (
    <div className="set-section-body">
      <Card title="Вывод видео" description="Где смотреть фильмы и сериалы.">
        <div className="set-block-choice">
          <Segmented
            value={output}
            options={OUTPUT_OPTIONS}
            onChange={(value) => setOutput(value as OutputMode)}
            ariaLabel="Вывод видео"
            block
            className="set-seg"
          />
          <p className="set-block-choice__caption">
            {output === "tv"
              ? "Видео не проигрывается на этом устройстве, а отправляется на подключённый телевизор."
              : "Видео воспроизводится в плеере на этом устройстве."}
          </p>
        </div>

        {output === "tv" &&
          (cast.linked ? (
            <div className="set-receiver">
              <span className="set-receiver__icon" aria-hidden="true">
                <Tv size={21} strokeWidth={1.5} />
              </span>
              <span className="set-receiver__text">
                <span className="set-receiver__eyebrow">Активное устройство</span>
                <span className="set-receiver__name">{receiverName}</span>
              </span>
              <a className="btn btn--primary set-receiver__btn" href="#/tv">
                Открыть пульт
                <ArrowUpRight size={16} strokeWidth={1.8} aria-hidden="true" />
              </a>
            </div>
          ) : (
            <div className="set-receiver set-receiver--empty">
              <span className="set-receiver__icon" aria-hidden="true">
                <Tv size={21} strokeWidth={1.5} />
              </span>
              <span className="set-receiver__text">
                <span className="set-receiver__name">Телевизор пока не подключён</span>
                <span className="set-receiver__note">Откройте мастер подключения и выберите телевизор в сети.</span>
              </span>
              <Button variant="primary" className="set-receiver__btn" onClick={() => openTvSheet("mode")}>
                Подключить телевизор
              </Button>
            </div>
          ))}

        {output === "device" && (
          <p className="set-output-note">
            <Smartphone size={16} strokeWidth={1.6} aria-hidden="true" />
            Смотреть можно на этом компьютере или смартфоне. Подключить телевизор можно в любой момент.
          </p>
        )}
      </Card>

      <PhoneServerCard />

      <Card title="Подключение" description="Как KADR находит телевизор.">
        <ToggleRow
          label="Подключение через облако"
          hint="Подключение через облако для телевизоров вне домашней сети."
          checked={Boolean(cast.cloud)}
          onChange={(next) => cast.setCloudMode(next)}
        />
      </Card>

      <LinkCard
        href="#/tv"
        icon={<Tv size={19} strokeWidth={1.6} aria-hidden="true" />}
        title="Управление телевизором"
        hint="Сопряжение, пульт и состояние подключения"
      />
    </div>
  );
}

/** Android-only card: the phone hosts KADR itself, so the LAN TV address lives here. */
function PhoneServerCard() {
  const native = useNativeServerInfo();
  const [copied, setCopied] = useState(false);

  if (!native) return null;
  const local = native.localMode;
  // Always show the direct-IP TV URL. Some older native bridges returned
  // `kadr.local`/the machine hostname as tvUrl; tvIpUrl is the working LAN URL.
  const url = pickTvUrl(
    native.tvIpUrl,
    native.tvUrl,
    native.gatewayUrl ? `${native.gatewayUrl.replace(/\/+$/, "")}/tv` : null,
  );

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in an insecure context.
    }
  };

  return (
    <Card title="KADR на этом телефоне" description="Встроенный сервер работает без ПК.">
      {local ? (
        <div className="set-phone-server">
          <span className="set-phone-server__label">Адрес для телевизора</span>
          <code className="set-phone-server__url">{url ?? "Сервер запускается…"}</code>
          <p className="set-phone-server__hint">
            Откройте этот адрес в браузере на телевизоре или ТВ-приставке в той же Wi-Fi сети.
            Ничего устанавливать на телевизор не нужно.
          </p>
          <div className="set-phone-server__actions">
            {url && (
              <Button variant="soft" size="sm" onClick={() => void copy()}>
                {copied ? <Check size={15} strokeWidth={1.8} /> : <Copy size={15} strokeWidth={1.8} />}
                {copied ? "Скопировано" : "Скопировать адрес"}
              </Button>
            )}
            <Button variant="quiet" size="sm" onClick={() => openNativeServerSettings()}>
              <SlidersHorizontal size={15} strokeWidth={1.8} />
              Настройки сервера
            </Button>
          </div>
        </div>
      ) : (
        <div className="set-phone-server">
          <p className="set-output-note">
            <Smartphone size={16} strokeWidth={1.6} aria-hidden="true" />
            Сейчас приложение подключено к другому серверу KADR{native.serverUrl ? `: ${native.serverUrl}` : ""}.
          </p>
          <p className="set-phone-server__hint">
            Если ПК выключен, откройте настройки сервера и выберите «На этом телефоне» — KADR запустится прямо в телефоне.
          </p>
          <div className="set-phone-server__actions">
            <Button variant="soft" size="sm" onClick={() => openNativeServerSettings()}>
              <SlidersHorizontal size={15} strokeWidth={1.8} />
              Настройки сервера
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

/* ── Источники и плагины ─────────────────────────────────── */

function localizedText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const ru = typeof record.ru === "string" ? record.ru.trim() : "";
  const en = typeof record.en === "string" ? record.en.trim() : "";
  return ru || en;
}

type Tone = "ok" | "warn" | "bad" | "on" | "idle";

function pluginStateInfo(plugin: PluginSummary): { label: string; tone: Tone } {
  const state =
    typeof plugin.state === "string" && plugin.state
      ? plugin.state
      : plugin.valid === false
        ? "invalid"
        : plugin.enabled
          ? "enabled"
          : "disabled";
  if (state === "invalid") return { label: "Ошибка манифеста", tone: "bad" };
  if (state === "quarantined") return { label: "Карантин", tone: "warn" };
  if (state === "enabled") return { label: "Включён", tone: "on" };
  return { label: "Отключён", tone: "idle" };
}

function pluginHealthInfo(health: string): { label: string; tone: Tone } {
  switch (health) {
    case "ok":
      return { label: "Работает", tone: "ok" };
    case "degraded":
      return { label: "Сбои", tone: "warn" };
    case "down":
      return { label: "Недоступен", tone: "bad" };
    default:
      return { label: "Не проверялся", tone: "idle" };
  }
}

function healthToast(health: string): string {
  switch (health) {
    case "ok":
      return "Плагин работает";
    case "degraded":
      return "Плагин работает с перебоями";
    case "down":
      return "Плагин недоступен";
    default:
      return "Проверка завершена";
  }
}

function pluginHasConfig(plugin: PluginSummary): boolean {
  const schema = plugin.configSchema;
  if (!schema || typeof schema !== "object") return false;
  const props = schema.properties;
  return Boolean(props && typeof props === "object" && Object.keys(props).length > 0);
}

function StatusPill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={cn("set-pill", `set-pill--${tone}`)}>
      <span className="set-pill__dot" aria-hidden="true" />
      {children}
    </span>
  );
}

function formatLogTime(ts: string): string {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  try {
    return new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(date);
  } catch {
    return ts;
  }
}

function formatLogLine(entry: PluginLogEntry): string {
  const time = entry.ts ? formatLogTime(entry.ts) : "";
  const level = entry.level ? `[${entry.level.toUpperCase()}]` : "";
  return [time, level, entry.message].filter(Boolean).join(" ");
}

function formatScannedAt(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(date);
  } catch {
    return iso;
  }
}

type LogsView = { status: "loading" } | { status: "ready"; entries: PluginLogEntry[]; capacity: number } | { status: "error"; message: string };

function PluginCard({
  plugin,
  toggling,
  checking,
  onToggle,
  onCheck,
  onLogs,
}: {
  plugin: PluginSummary;
  toggling: boolean;
  checking: boolean;
  onToggle: (plugin: PluginSummary, next: boolean) => void;
  onCheck: (plugin: PluginSummary) => void;
  onLogs: (plugin: PluginSummary) => void;
}) {
  const name = plugin.name || plugin.id;
  const state = pluginStateInfo(plugin);
  const health = pluginHealthInfo(plugin.health);
  const broken = state.label === "Ошибка манифеста" || state.label === "Карантин";
  const description = localizedText(plugin.description);
  const configurable = pluginHasConfig(plugin);

  return (
    <section className="set-card set-plugin">
      <div className="set-plugin__top">
        <span className="set-plugin__icon" aria-hidden="true">
          <Plug size={19} strokeWidth={1.6} />
        </span>
        <div className="set-plugin__ident">
          <h3 className="set-plugin__name">{name}</h3>
          <p className="set-plugin__meta">
            {plugin.version ? <span>Версия {plugin.version}</span> : null}
            <code>{plugin.id}</code>
          </p>
        </div>
        <Switch
          checked={Boolean(plugin.enabled)}
          onCheckedChange={(next) => onToggle(plugin, next)}
          disabled={toggling || (!plugin.enabled && broken)}
          label={plugin.enabled ? `Отключить плагин ${name}` : `Включить плагин ${name}`}
        />
      </div>

      <div className="set-plugin__states">
        <StatusPill tone={state.tone}>{state.label}</StatusPill>
        <StatusPill tone={health.tone}>{health.label}</StatusPill>
      </div>

      {description && <p className="set-plugin__desc">{description}</p>}
      {plugin.lastError && <p className="set-plugin__error">{plugin.lastError}</p>}
      {configurable && (
        <p className="set-plugin__note">У плагина есть параметры конфигурации — они задаются в файле настроек плагина.</p>
      )}

      <div className="set-plugin__foot">
        <Button variant="ghost" className="set-btn" onClick={() => onCheck(plugin)} disabled={checking || toggling || broken}>
          {checking ? (
            <Spinner />
          ) : (
            <HeartPulse size={16} strokeWidth={1.7} aria-hidden="true" />
          )}
          {checking ? "Проверяем…" : "Проверить состояние"}
        </Button>
        <span className="set-plugin__spacer" />
        <Button variant="quiet" className="set-btn" onClick={() => onLogs(plugin)}>
          <ScrollText size={16} strokeWidth={1.7} aria-hidden="true" />
          Журнал
        </Button>
      </div>
    </section>
  );
}

function SourcesSection() {
  const { toast } = useApp();
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [scannedAt, setScannedAt] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [logPlugin, setLogPlugin] = useState<PluginSummary | null>(null);
  const [logs, setLogs] = useState<LogsView>({ status: "loading" });
  const requestRef = useRef(0);
  const logsRequestRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setStatus("loading");
    setError(null);
    try {
      const result = await fetchPlugins();
      if (requestId !== requestRef.current) return;
      setPlugins(result.plugins);
      setScannedAt(result.scannedAt);
      setStatus("ready");
    } catch (cause) {
      if (requestId !== requestRef.current) return;
      setPlugins([]);
      setError(errorText(cause, "Сервер KADR недоступен"));
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
      logsRequestRef.current += 1;
    };
  }, [load]);

  const handleRescan = async () => {
    if (rescanning) return;
    setRescanning(true);
    requestRef.current += 1;
    try {
      const report = await rescanPlugins();
      setPlugins(report.plugins);
      setScannedAt(report.scannedAt ?? new Date().toISOString());
      setError(null);
      setStatus("ready");
      toast("Плагины пересмотрены");
    } catch (cause) {
      toast(errorText(cause, "Не удалось пересмотреть плагины"));
    } finally {
      setRescanning(false);
    }
  };

  const handleToggle = async (plugin: PluginSummary, next: boolean) => {
    if (togglingId) return;
    setTogglingId(plugin.id);
    try {
      const result = await setPluginEnabled(plugin.id, next);
      setPlugins((prev) =>
        prev.map((item) => {
          if (item.id !== plugin.id) return item;
          if (result.plugin) return { ...item, ...result.plugin };
          return {
            ...item,
            enabled: next,
            state: next ? "enabled" : "disabled",
          };
        }),
      );
      toast(next ? `Плагин «${plugin.name || plugin.id}» включён` : `Плагин «${plugin.name || plugin.id}» отключён`);
    } catch (cause) {
      toast(errorText(cause, "Не удалось изменить плагин"));
    } finally {
      setTogglingId(null);
    }
  };

  const handleCheck = async (plugin: PluginSummary) => {
    if (checkingId) return;
    setCheckingId(plugin.id);
    try {
      const result = await checkPluginHealth(plugin.id);
      setPlugins((prev) =>
        prev.map((item) =>
          item.id === plugin.id
            ? { ...item, health: result.health, healthCheckedAt: result.checkedAt ?? new Date().toISOString() }
            : item,
        ),
      );
      toast(healthToast(result.health));
    } catch (cause) {
      toast(errorText(cause, "Не удалось проверить плагин"));
    } finally {
      setCheckingId(null);
    }
  };

  const showLogs = async (plugin: PluginSummary) => {
    const requestId = ++logsRequestRef.current;
    setLogs({ status: "loading" });
    try {
      const result = await fetchPluginLogs(plugin.id);
      if (requestId !== logsRequestRef.current) return;
      setLogs({ status: "ready", entries: result.entries, capacity: result.capacity });
    } catch (cause) {
      if (requestId !== logsRequestRef.current) return;
      setLogs({ status: "error", message: errorText(cause, "Не удалось загрузить журнал плагина") });
    }
  };

  const openLogs = (plugin: PluginSummary) => {
    setLogPlugin(plugin);
    void showLogs(plugin);
  };

  const closeLogs = useCallback(() => {
    logsRequestRef.current += 1;
    setLogPlugin(null);
  }, []);

  const enabledCount = plugins.filter((plugin) => plugin.enabled).length;
  const scannedLabel = formatScannedAt(scannedAt);
  const logTitle = logPlugin ? `Журнал плагина «${logPlugin.name || logPlugin.id}»` : "Журнал плагина";

  return (
    <div className="set-section-body">
      <SectionIntro
        title="Источники и плагины"
        lead="Онлайн-источники подключаются плагинами: включите нужные и следите за их состоянием."
      />

      <div className="set-plugins-bar">
        <div className="set-plugins-bar__info">
          <p className="set-plugins-count">
            {status === "ready"
              ? plugins.length === 0
                ? "Плагины не найдены"
                : `Подключено плагинов: ${plugins.length} · включено: ${enabledCount}`
              : "Список плагинов"}
          </p>
          {status === "ready" && plugins.length > 0 && scannedLabel && (
            <p className="set-plugins-scanned">Последнее сканирование: {scannedLabel}</p>
          )}
        </div>
        <Button variant="ghost" className="set-btn" onClick={() => void handleRescan()} disabled={rescanning}>
          <RefreshCw size={16} strokeWidth={1.7} aria-hidden="true" className={cn(rescanning && "set-spin")} />
          {rescanning ? "Пересматриваем…" : "Пересмотреть плагины"}
        </Button>
      </div>

      {status === "loading" && (
        <div className="set-plugins" role="status" aria-label="Загрузка плагинов">
          {[0, 1].map((index) => (
            <div className="set-card set-plugin-skel" key={index} aria-hidden="true">
              <div className="skeleton set-skel__title" />
              <div className="skeleton set-skel__line" />
              <div className="skeleton set-skel__line set-skel__line--short" />
              <div className="set-skel__foot">
                <div className="skeleton set-skel__btn" />
                <div className="skeleton set-skel__btn" />
              </div>
            </div>
          ))}
        </div>
      )}

      {status === "error" && (
        <div className="set-card set-empty-card">
          <EmptyState
            icon={<Plug size={24} strokeWidth={1.5} />}
            title="Плагины не найдены или сервер недоступен"
            text={
              error
                ? `Не удалось получить список: ${error}. Онлайн-источники подключаются плагинами — проверьте, что сервер KADR запущен.`
                : "Онлайн-источники подключаются плагинами. Проверьте, что сервер KADR запущен, и попробуйте ещё раз."
            }
            action={
              <Button variant="soft" className="set-btn" onClick={() => void load()}>
                <RefreshCw size={16} strokeWidth={1.7} aria-hidden="true" />
                Повторить
              </Button>
            }
          />
        </div>
      )}

      {status === "ready" && plugins.length === 0 && (
        <div className="set-card set-empty-card">
          <EmptyState
            icon={<Plug size={24} strokeWidth={1.5} />}
            title="Плагины не найдены или сервер недоступен"
            text="Онлайн-источники подключаются плагинами. Добавьте плагин в папку plugins и пересмотрите список."
            action={
              <Button variant="soft" className="set-btn" onClick={() => void handleRescan()} disabled={rescanning}>
                <RefreshCw size={16} strokeWidth={1.7} aria-hidden="true" className={cn(rescanning && "set-spin")} />
                Пересмотреть плагины
              </Button>
            }
          />
        </div>
      )}

      {status === "ready" && plugins.length > 0 && (
        <div className="set-plugins">
          {plugins.map((plugin) => (
            <PluginCard
              key={plugin.id}
              plugin={plugin}
              toggling={togglingId === plugin.id}
              checking={checkingId === plugin.id}
              onToggle={(item, next) => void handleToggle(item, next)}
              onCheck={(item) => void handleCheck(item)}
              onLogs={openLogs}
            />
          ))}
        </div>
      )}

      <p className="set-footnote">
        Локальные папки не используются: KADR работает только с онлайн-источниками, которые подключаются плагинами.
      </p>

      <Sheet open={logPlugin !== null} onClose={closeLogs} title={logTitle} wide>
        {logs.status === "loading" && (
          <div className="set-logs set-logs--loading" role="status">
            <Spinner />
            <span>Загружаем журнал…</span>
          </div>
        )}
        {logs.status === "error" && (
          <div className="set-logs set-logs--error">
            <p>{logs.message}</p>
            <Button variant="ghost" className="set-btn" onClick={() => logPlugin && void showLogs(logPlugin)}>
              <RefreshCw size={16} strokeWidth={1.7} aria-hidden="true" />
              Повторить
            </Button>
          </div>
        )}
        {logs.status === "ready" && logs.entries.length === 0 && (
          <div className="set-logs-empty">
            <ScrollText size={26} strokeWidth={1.4} aria-hidden="true" />
            <p>Журнал пока пуст — плагин ещё не оставлял записей.</p>
          </div>
        )}
        {logs.status === "ready" && logs.entries.length > 0 && (
          <>
            <pre className="set-logs__pre" tabIndex={0}>
              {logs.entries.map(formatLogLine).join("\n")}
            </pre>
            <p className="set-logs-caption">Хранятся последние {logs.capacity} записей.</p>
          </>
        )}
      </Sheet>
    </div>
  );
}

/* ── Детский режим ───────────────────────────────────────── */

type PinPrompt = { kind: "enable" } | { kind: "disable" } | { kind: "change" } | { kind: "set" };
type PinStep = "current" | "new" | "repeat";

const PIN_LENGTH = 4;

function pinNeedsCurrent(prompt: PinPrompt, kids: KidsPersist): boolean {
  if (prompt.kind === "disable") return true;
  if (prompt.kind === "change") return Boolean(kids.pinHash && kids.salt);
  return false;
}

function PinSheet({
  prompt,
  kids,
  onClose,
  onVerified,
  onPinSet,
}: {
  prompt: PinPrompt;
  kids: KidsPersist;
  onClose: () => void;
  onVerified: () => void;
  onPinSet: (pin: string) => Promise<void>;
}) {
  const [step, setStep] = useState<PinStep>(() => (pinNeedsCurrent(prompt, kids) ? "current" : "new"));
  const [value, setValue] = useState("");
  const [first, setFirst] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [lock, setLock] = useState(() => readLockout());
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const lockedMs = Math.max(0, lock.until - now);
  const locked = lockedMs > 0;
  const secondsLeft = Math.ceil(lockedMs / 1000);

  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 90);
    return () => window.clearTimeout(timer);
  }, [step]);

  useEffect(() => {
    if (!locked) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [locked]);

  useEffect(() => {
    if (lock.until <= 0 || now < lock.until) return;
    clearLockout();
    setLock({ fails: 0, until: 0 });
    setError("");
  }, [lock.until, now]);

  const title =
    step === "current" ? "Введите PIN-код" : step === "new" ? (prompt.kind === "change" ? "Придумайте новый PIN-код" : "Придумайте PIN-код") : "Повторите PIN-код";

  const lead =
    step === "current"
      ? prompt.kind === "disable"
        ? "Введите PIN-код родителя, чтобы выключить детский режим."
        : "Сначала подтвердите текущий PIN-код родителя."
      : step === "new"
        ? "Четыре цифры. PIN-код хранится на этом устройстве только в виде хеша."
        : "Введите те же четыре цифры ещё раз, чтобы не ошибиться.";

  const submitLabel =
    step === "current" ? "Продолжить" : step === "new" ? "Далее" : prompt.kind === "enable" ? "Включить детский режим" : prompt.kind === "change" ? "Сохранить новый PIN-код" : "Сохранить PIN-код";

  const failCurrent = () => {
    const previous = readLockout();
    const fails = previous.fails + 1;
    setValue("");
    if (fails >= KIDS_MAX_ATTEMPTS) {
      const until = Date.now() + KIDS_LOCK_MS;
      writeLockout({ fails, until });
      setLock({ fails, until });
      setNow(Date.now());
      setError("");
      return;
    }
    writeLockout({ fails, until: 0 });
    setLock({ fails, until: 0 });
    setError(`Неверный PIN-код. Осталось попыток: ${KIDS_MAX_ATTEMPTS - fails}.`);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || locked) return;
    if (!isValidPin(value)) {
      setError("PIN-код состоит из четырёх цифр.");
      return;
    }
    setError("");

    if (step === "current") {
      if (!kids.pinHash || !kids.salt) {
        setError("PIN-код ещё не задан.");
        return;
      }
      setBusy(true);
      try {
        const candidate = await hashPin(value, kids.salt);
        if (!samePinHash(candidate, kids.pinHash)) {
          failCurrent();
          return;
        }
        clearLockout();
        setLock({ fails: 0, until: 0 });
        if (prompt.kind === "disable") {
          onVerified();
          return;
        }
        setValue("");
        setStep("new");
      } catch {
        setError("Не удалось проверить PIN-код. Попробуйте ещё раз.");
      } finally {
        setBusy(false);
      }
      return;
    }

    if (step === "new") {
      setFirst(value);
      setValue("");
      setError("");
      setStep("repeat");
      return;
    }

    if (value !== first) {
      setFirst("");
      setValue("");
      setError("PIN-коды не совпали. Придумайте PIN-код ещё раз.");
      setStep("new");
      return;
    }

    setBusy(true);
    try {
      await onPinSet(value);
    } catch {
      setError("Не удалось сохранить PIN-код. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  };

  const message = locked ? `Слишком много попыток. Новый PIN-код можно ввести через ${secondsLeft} с.` : error;

  return (
    <Sheet open onClose={onClose} title={title}>
      <form className="pin-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <p className="pin-lead">{lead}</p>
        <label className="sr-only" htmlFor="kids-pin-input">
          PIN-код из четырёх цифр
        </label>
        <input
          ref={inputRef}
          id="kids-pin-input"
          className="field pin-input"
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={PIN_LENGTH}
          value={value}
          placeholder="••••"
          disabled={busy || locked}
          aria-invalid={Boolean(message) || undefined}
          aria-describedby="kids-pin-message"
          onChange={(event) => {
            setValue(event.target.value.replace(/\D/g, "").slice(0, PIN_LENGTH));
            if (error) setError("");
          }}
        />
        <p id="kids-pin-message" className={cn("pin-message", message && "is-error")} role={message ? "alert" : undefined}>
          {message || "Можно вводить только цифры."}
        </p>
        <div className="pin-actions">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Отмена
          </Button>
          <Button variant="primary" type="submit" disabled={busy || locked || value.length !== PIN_LENGTH}>
            {busy ? <Spinner /> : null}
            {submitLabel}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}

function KidsSection() {
  const { toast } = useApp();
  const [kids, setKids] = useState<KidsPersist>(() => readKidsState());
  const [prompt, setPrompt] = useState<PinPrompt | null>(null);
  const hasPin = Boolean(kids.pinHash && kids.salt);

  useEffect(() => {
    setKids(readKidsState());
  }, []);

  const closePin = useCallback(() => setPrompt(null), []);

  const handleToggle = (next: boolean) => {
    if (next) {
      if (hasPin && kids.pinHash && kids.salt) {
        const updated: KidsPersist = { on: true, pinHash: kids.pinHash, salt: kids.salt };
        writeKidsState(updated);
        setKids(updated);
        toast("Детский режим включён");
        return;
      }
      setPrompt({ kind: "enable" });
      return;
    }
    if (!hasPin) {
      const updated: KidsPersist = { ...kids, on: false };
      writeKidsState(updated);
      setKids(updated);
      toast("Детский режим выключен");
      return;
    }
    setPrompt({ kind: "disable" });
  };

  const handleVerified = () => {
    const updated: KidsPersist = { ...kids, on: false };
    writeKidsState(updated);
    setKids(updated);
    setPrompt(null);
    toast("Детский режим выключен");
  };

  const handlePinSet = async (pin: string) => {
    const kind = prompt?.kind;
    try {
      const salt = kids.salt || newSalt();
      const pinHash = await hashPin(pin, salt);
      const nextOn = kind === "enable" ? true : kind === "set" ? false : kids.on;
      const updated: KidsPersist = { on: nextOn, pinHash, salt };
      writeKidsState(updated);
      setKids(updated);
      setPrompt(null);
      toast(kind === "enable" ? "Детский режим включён" : kind === "change" ? "PIN-код изменён" : "PIN-код установлен");
    } catch {
      toast("Не удалось сохранить PIN-код");
    }
  };

  return (
    <div className="set-section-body">
      <Card
        title={hasPin ? "Детский режим" : "Детский режим и PIN-код"}
        description="Ограничивает каталог детскими фильмами и мультфильмами. Взрослый контент скрывается, а выключить режим можно только по PIN-коду."
        action={
          <span className={cn("set-kids-state", kids.on && "is-on")}>
            <span className="set-kids-state__dot" aria-hidden="true" />
            {kids.on ? "Включён" : "Выключен"}
          </span>
        }
      >
        <ToggleRow
          label="Детский режим"
          hint={
            kids.on
              ? "В каталоге остались только детские фильмы и мультфильмы."
              : hasPin
                ? "Включается сразу, без запроса PIN-кода."
                : "При первом включении нужно придумать PIN-код из четырёх цифр."
          }
          checked={kids.on}
          onChange={handleToggle}
        />
        <div className="set-row">
          <div className="set-row__text">
            <span className="set-row__title">PIN-код родителя</span>
            <p className="set-row__hint">
              {hasPin
                ? "Хранится на этом устройстве в виде хеша. Понадобится, чтобы выключить детский режим или изменить код."
                : "Задайте четыре цифры, чтобы защитить выход из детского режима."}
            </p>
          </div>
          <div className="set-row__control">
            <Button
              variant="ghost"
              className="set-btn"
              onClick={() => setPrompt({ kind: hasPin ? "change" : "set" })}
            >
              <KeyRound size={16} strokeWidth={1.7} aria-hidden="true" />
              {hasPin ? "Изменить PIN-код" : "Задать PIN-код"}
            </Button>
          </div>
        </div>
      </Card>

      <div className="set-note">
        <ShieldCheck size={18} strokeWidth={1.6} aria-hidden="true" />
        <p>
          Детский режим работает в этом браузере и не заменяет родительский контроль устройства. PIN-код не передаётся на сервер и не покидает устройство.
        </p>
      </div>

      {prompt && (
        <PinSheet
          key={prompt.kind}
          prompt={prompt}
          kids={kids}
          onClose={closePin}
          onVerified={handleVerified}
          onPinSet={handlePinSet}
        />
      )}
    </div>
  );
}

/* ── Данные ──────────────────────────────────────────────── */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function collectIds(value: unknown, keys: string[]): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item) {
      ids.add(item);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    for (const key of keys) {
      const raw = record[key];
      if (typeof raw === "string" && raw) {
        ids.add(raw);
        break;
      }
      if (typeof raw === "number" && Number.isFinite(raw)) {
        ids.add(String(raw));
        break;
      }
    }
  }
  return Array.from(ids);
}

async function runLimited(tasks: Array<() => Promise<unknown>>, limit: number): Promise<unknown[]> {
  const errors: unknown[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      try {
        await task();
      } catch (cause) {
        errors.push(cause);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return errors;
}

const RESET_SETTINGS: Partial<ServerSettings> = {
  language: "ru",
  theme: "premiere",
  reduced_motion: false,
  density: "comfortable",
  autoplay_next: true,
  resume_from_position: true,
  preferred_audio_language: "ru",
  preferred_subtitle_language: "ru",
  subtitles_enabled: false,
  subtitle_size: "medium",
  subtitle_background: "translucent",
  playback_speed: 1,
  skip_intro: false,
  calendar_reminders: false,
};

/**
 * Сбрасывает пользовательские данные через реальные эндпоинты бэкенда.
 * (POST /api/reset из lib/api.ts на сервере отсутствует — там только POST /api/data/reset,
 * который чистит прогресс и историю поиска; избранное, оценки, коллекции и настройки он не трогает.)
 */
async function resetAllData(): Promise<void> {
  const exported = await fetchExport();
  const backup = asRecord(exported.backup) ?? asRecord(exported) ?? {};
  const tasks: Array<() => Promise<unknown>> = [
    () => request("/api/progress", { method: "DELETE" }),
    () => request("/api/search/history", { method: "DELETE" }),
  ];
  for (const id of collectIds(backup.favorites, [])) {
    tasks.push(() => request(`/api/favorites/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }
  for (const id of collectIds(backup.watchlist, ["title_id", "id"])) {
    tasks.push(() => request(`/api/watchlist/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }
  for (const id of collectIds(backup.personal_ratings, ["title_id", "id"])) {
    tasks.push(() => request(`/api/ratings/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }
  for (const id of collectIds(backup.collections, ["id"])) {
    tasks.push(() => request(`/api/collections/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }
  for (const id of collectIds(backup.title_tags, ["title_id"])) {
    tasks.push(() => request(`/api/titles/${encodeURIComponent(id)}/tags`, { method: "PUT", body: JSON.stringify({ tags: [] }) }));
  }
  const errors = await runLimited(tasks, 6);
  try {
    await request("/api/settings", { method: "PATCH", body: JSON.stringify(RESET_SETTINGS) });
  } catch (cause) {
    errors.push(cause);
  }
  if (errors.length > 0) throw errors[0];
}

type ParsedBackup = { ok: true; backup: Record<string, unknown> } | { ok: false; reason: "invalid" | "foreign" };

const BACKUP_KEYS = ["favorites", "progress", "settings", "search_history", "watchlist", "personal_ratings", "collections", "title_tags"];

function parseBackupFile(text: string): ParsedBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const envelope = asRecord(parsed);
  if (!envelope) return { ok: false, reason: "invalid" };
  const inner = asRecord(envelope.backup) ?? envelope;
  const schema = inner.schema;
  if (typeof schema === "string" && schema !== "kadr.backup.v1" && schema !== "kadr.backup.v2") {
    return { ok: false, reason: "foreign" };
  }
  if (!BACKUP_KEYS.some((key) => key in inner)) return { ok: false, reason: "foreign" };
  return { ok: true, backup: inner };
}

function DataSection() {
  const app = useApp();
  const { toast } = app;
  const [exporting, setExporting] = useState(false);
  const [pendingImport, setPendingImport] = useState<{ backup: Record<string, unknown>; name: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const response = await fetchExport();
      const backup = asRecord(response.backup) ?? asRecord(response);
      if (!backup) throw new Error("Сервер вернул пустую резервную копию");
      const stamp = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `kadr-backup-${stamp}.json`;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      toast("Резервная копия сохранена");
    } catch (cause) {
      toast(errorText(cause, "Не удалось создать резервную копию"));
    } finally {
      setExporting(false);
    }
  };

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    let parsed: ParsedBackup;
    try {
      parsed = parseBackupFile(await file.text());
    } catch {
      parsed = { ok: false, reason: "invalid" };
    }
    if (!parsed.ok) {
      toast(parsed.reason === "foreign" ? "Это не резервная копия KADR" : "Не удалось прочитать файл");
      return;
    }
    setPendingImport({ backup: parsed.backup, name: file.name });
  };

  const confirmImport = async () => {
    if (!pendingImport || importing) return;
    setImporting(true);
    try {
      await importBackup(pendingImport.backup);
      setPendingImport(null);
      toast("Данные восстановлены");
      try {
        await app.resetLocalState();
      } catch {
        /* данные уже восстановлены; списки обновятся при следующей загрузке */
      }
    } catch (cause) {
      toast(errorText(cause, "Не удалось импортировать данные"));
    } finally {
      setImporting(false);
    }
  };

  const confirmReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await resetAllData();
      setResetOpen(false);
      setThemePref("system");
      setOutputMode("device");
      app.setOutput("device");
      toast("Данные сброшены");
      try {
        await app.resetLocalState();
      } catch {
        /* данные уже сброшены; списки обновятся при следующей загрузке */
      }
    } catch (cause) {
      toast(errorText(cause, "Не удалось сбросить данные"));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="set-section-body">
      <Card className="set-data-card">
        <div className="set-data-card__top">
          <span className="set-data-card__icon" aria-hidden="true">
            <Download size={19} strokeWidth={1.6} />
          </span>
          <div className="set-data-card__text">
            <h3 className="set-card__title">Резервная копия</h3>
            <p className="set-card__desc">
              Сохраните избранное, список «Смотреть позже», историю просмотров, оценки, коллекции и настройки в один
              JSON-файл.
            </p>
          </div>
          <Button variant="soft" className="set-btn" onClick={() => void handleExport()} disabled={exporting}>
            {exporting ? <Spinner /> : <Download size={16} strokeWidth={1.7} aria-hidden="true" />}
            {exporting ? "Сохраняем…" : "Скачать копию"}
          </Button>
        </div>
      </Card>

      <Card className="set-data-card">
        <div className="set-data-card__top">
          <span className="set-data-card__icon" aria-hidden="true">
            <Upload size={19} strokeWidth={1.6} />
          </span>
          <div className="set-data-card__text">
            <h3 className="set-card__title">Импорт из файла</h3>
            <p className="set-card__desc">Восстановите данные из ранее сохранённой резервной копии KADR.</p>
          </div>
          <Button variant="soft" className="set-btn" onClick={() => fileRef.current?.click()} disabled={importing}>
            <Upload size={16} strokeWidth={1.7} aria-hidden="true" />
            Выбрать файл
          </Button>
          <input
            ref={fileRef}
            className="sr-only"
            type="file"
            accept=".json,application/json"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => void handleFile(event)}
          />
        </div>
      </Card>

      <Card className="set-data-card set-data-card--danger">
        <div className="set-data-card__top">
          <span className="set-data-card__icon" aria-hidden="true">
            <Trash2 size={19} strokeWidth={1.6} />
          </span>
          <div className="set-data-card__text">
            <h3 className="set-card__title">Сброс данных</h3>
            <p className="set-card__desc">
              Удаляет избранное, список «Смотреть позже», историю просмотров, оценки, коллекции и возвращает настройки к
              исходным. Действие необратимо.
            </p>
          </div>
          <Button variant="danger" className="set-btn" onClick={() => setResetOpen(true)}>
            <Trash2 size={16} strokeWidth={1.7} aria-hidden="true" />
            Сбросить всё
          </Button>
        </div>
      </Card>

      <Sheet open={pendingImport !== null} onClose={() => !importing && setPendingImport(null)} title="Импортировать данные?">
        <div className="set-confirm">
          <p className="set-confirm__text">
            Файл <span className="set-confirm__file">{pendingImport?.name}</span> заменит текущие списки, историю и настройки.
            Отменить импорт после подтверждения будет нельзя.
          </p>
          <div className="set-confirm__actions">
            <Button variant="ghost" className="set-btn" onClick={() => setPendingImport(null)} disabled={importing}>
              Отмена
            </Button>
            <Button variant="primary" className="set-btn" onClick={() => void confirmImport()} disabled={importing}>
              {importing ? <Spinner /> : null}
              {importing ? "Импортируем…" : "Импортировать"}
            </Button>
          </div>
        </div>
      </Sheet>

      <Sheet open={resetOpen} onClose={() => !resetting && setResetOpen(false)} title="Сбросить все данные?">
        <div className="set-confirm">
          <p className="set-confirm__text">
            История просмотров, оценки, коллекции, список «Смотреть позже» и настройки будут удалены без возможности
            восстановления. Избранное тоже будет очищено.
          </p>
          <div className="set-confirm__actions">
            <Button variant="ghost" className="set-btn" onClick={() => setResetOpen(false)} disabled={resetting}>
              Отмена
            </Button>
            <Button variant="danger" className="set-btn" onClick={() => void confirmReset()} disabled={resetting}>
              {resetting ? <Spinner /> : null}
              {resetting ? "Сбрасываем…" : "Сбросить"}
            </Button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}

/* ── О приложении ────────────────────────────────────────── */

function AboutSection() {
  return (
    <div className="set-section-body">
      <section className="set-card set-about">
        <span className="set-about__brand">
          <span className="set-about__mark" aria-hidden="true" />
          КАДР
        </span>
        <h3 className="set-about__title">Кино без лишнего шума</h3>
        <p className="set-about__text">
          KADR — ваш личный кинотеатр: онлайн-каталог, плагины источников и просмотр на телефоне, компьютере и
          телевизоре. Без рекламных лент и лишних деталей.
        </p>
      </section>

      <Card>
        <dl className="set-about__facts">
          <div className="set-about__fact">
            <dt>Версия</dt>
            <dd>1.5.3</dd>
          </div>
          <div className="set-about__fact">
            <dt>Интерфейс</dt>
            <dd>Тихий кадр</dd>
          </div>
          <div className="set-about__fact">
            <dt>Платформы</dt>
            <dd>Компьютер, телефон, телевизор</dd>
          </div>
          <div className="set-about__fact">
            <dt>Источники</dt>
            <dd>Онлайн-каталог и плагины</dd>
          </div>
        </dl>
      </Card>

      <LinkCard
        href="#/catalog"
        icon={<Clapperboard size={19} strokeWidth={1.6} aria-hidden="true" />}
        title="Каталог"
        hint="Фильмы и сериалы, подборки и поиск"
      />
      <LinkCard
        href="#/tv"
        icon={<Tv size={19} strokeWidth={1.6} aria-hidden="true" />}
        title="Телевизор"
        hint="Подключение и пульт дистанционного управления"
      />

      <p className="set-footnote">
        Локальные папки и медиатека больше не сканируются — KADR работает только с онлайн-источниками и плагинами.
      </p>
    </div>
  );
}

/* ── Страница ────────────────────────────────────────────── */

export default function SettingsPage({ section }: { section?: string }) {
  const active = findSection(section);
  const activeKey: SectionKey = active ?? "general";
  const activeDef = SECTIONS.find((item) => item.key === activeKey) ?? SECTIONS[0];

  return (
    <div className="page settings-page">
      <header className="set-head">
        <div>
          <span className="eyebrow">Параметры</span>
          <h1 className="page-title">Настройки</h1>
          <p className="set-head__sub">
            Язык, воспроизведение, телевизор, источники и ваши данные — всё в одном месте.
          </p>
        </div>
      </header>

      <div className="settings-layout">
        <aside className="settings-nav" aria-label="Разделы настроек">
          <nav className="settings-nav__panel">
            {SECTIONS.map((item) => {
              const Icon = item.icon;
              const isActive = item.key === activeKey;
              return (
                <a
                  key={item.key}
                  className={cn("settings-nav__link", isActive && "is-active")}
                  href={`#/settings/${item.key}`}
                  aria-current={isActive ? "page" : undefined}
                >
                  <Icon size={18} strokeWidth={1.6} aria-hidden="true" />
                  <span>{item.label}</span>
                </a>
              );
            })}
          </nav>
          <p className="settings-nav__note">Изменения сохраняются автоматически.</p>
        </aside>

        <div className="settings-main">
          {active && (
            <a className="settings-back" href="#/settings">
              <ArrowLeft size={18} strokeWidth={1.7} aria-hidden="true" />
              Настройки
            </a>
          )}

          {!active && (
            <nav className="settings-index" aria-label="Разделы настроек">
              <p className="settings-index__label">Разделы</p>
              {SECTIONS.map((item) => {
                const Icon = item.icon;
                return (
                  <a key={item.key} className="settings-index__row" href={`#/settings/${item.key}`}>
                    <span className="settings-index__icon" aria-hidden="true">
                      <Icon size={19} strokeWidth={1.6} />
                    </span>
                    <span className="settings-index__text">
                      <span className="settings-index__title">{item.label}</span>
                      <span className="settings-index__desc">{item.short}</span>
                    </span>
                    <ChevronRight className="settings-index__chevron" size={18} strokeWidth={1.6} aria-hidden="true" />
                  </a>
                );
              })}
            </nav>
          )}

          <div className={cn("settings-section", active && "is-open")}>
            {activeDef.key === "general" && (
              <>
                <SectionIntro title="Общие" lead="Как KADR выглядит и разговаривает с вами." />
                <GeneralSection />
              </>
            )}
            {activeDef.key === "playback" && (
              <>
                <SectionIntro title="Воспроизведение" lead="Автозапуск серий, звук и субтитры." />
                <PlaybackSection />
              </>
            )}
            {activeDef.key === "tv" && (
              <>
                <SectionIntro title="Телевизор" lead="Смотрите на большом экране, управляя просмотром с телефона." />
                <TvSection />
              </>
            )}
            {activeDef.key === "sources" && <SourcesSection />}
            {activeDef.key === "kids" && (
              <>
                <SectionIntro title="Детский режим" lead="Только детские фильмы и мультфильмы — под защитой PIN-кода." />
                <KidsSection />
              </>
            )}
            {activeDef.key === "data" && (
              <>
                <SectionIntro title="Данные" lead="Резервная копия, перенос настроек и полный сброс." />
                <DataSection />
              </>
            )}
            {activeDef.key === "about" && (
              <>
                <SectionIntro title="О приложении" lead="Коротко о KADR и его возможностях." />
                <AboutSection />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
