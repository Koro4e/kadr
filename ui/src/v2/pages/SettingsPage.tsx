import {
  useCallback,
  useEffect,
  useId,
  useMemo,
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
  CircleAlert,
  CircleCheck,
  CircleMinus,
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
  SlidersHorizontal,
  Smartphone,
  Trash2,
  TriangleAlert,
  Tv,
  Upload,
} from "lucide-react";
import { Button, EmptyState, Sheet, Spinner, Switch } from "../components/ui";
import { cn } from "../lib/cn";
import { useApp } from "../state/AppContext";
import { errorText, fetchExport, importBackup, request, type ServerSettings } from "../lib/api";
import { setOutputMode, setThemePref, usePrefs, type OutputMode, type ThemePref } from "../lib/prefs";
import { displayTitle, type ApiTitle } from "../../data";
import { genreNamesOf } from "../../model";
import { resolveArtwork } from "../../artworkUrls";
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
  kidsAllowed,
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

/** Совпадает с versionName в android/app/build.gradle.kts. */
const APP_VERSION = "1.6.15";
const UI_NAME = "Aperture";

/* ── Опции контролов ─────────────────────────────────────── */

type Option<T extends string = string> = { value: T; label: string };

const LANGUAGE_OPTIONS: Option[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];

const THEME_OPTIONS: (Option<ThemePref> & { hint: string })[] = [
  { value: "system", label: "Системная", hint: "Как на устройстве" },
  { value: "dark", label: "Тёмная", hint: "Для вечера" },
  { value: "light", label: "Светлая", hint: "Для дня" },
];

const SPEED_OPTIONS: Option[] = [
  { value: "1", label: "1×" },
  { value: "1.25", label: "1,25×" },
  { value: "1.5", label: "1,5×" },
];

const SUBTITLE_SIZE_OPTIONS: Option[] = [
  { value: "small", label: "Мелкий" },
  { value: "medium", label: "Средний" },
  { value: "large", label: "Крупный" },
];

const SUBTITLE_BG_OPTIONS: Option[] = [
  { value: "none", label: "Без фона" },
  { value: "translucent", label: "Полупрозрачный" },
  { value: "solid", label: "Сплошной" },
];

/* ── Кадры для живых образцов ────────────────────────────── */

type Still = { src: string; name: string };

/** Кадры 16:9 из каталога. В детском режиме берём только детские фильмы. */
function useStills(prefer?: ApiTitle | null): { still: Still | null; onError: () => void } {
  const { catalog, lang } = useApp();
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const [kidsOn] = useState(() => readKidsState().on);

  const still = useMemo<Still | null>(() => {
    for (const title of prefer ? [prefer, ...catalog] : catalog) {
      const src = resolveArtwork(title).backdrop;
      if (!src || broken.has(src)) continue;
      if (kidsOn && !kidsAllowed([...genreNamesOf(title, "ru"), ...genreNamesOf(title, "en")])) continue;
      return { src, name: displayTitle(title, lang) };
    }
    return null;
  }, [catalog, prefer, broken, kidsOn, lang]);

  const src = still?.src;
  const onError = useCallback(() => {
    if (src) setBroken((prev) => (prev.size > 4 ? prev : new Set(prev).add(src)));
  }, [src]);
  return { still, onError };
}

/* ── Общие строительные блоки ───────────────────────────── */

function Group({ title, description, children }: { title?: string; description?: string; children: ReactNode }) {
  return (
    <section className="set-group">
      {title && (
        <header className="set-group__head">
          <h3 className="set-group__title">{title}</h3>
          {description && <p className="set-group__desc">{description}</p>}
        </header>
      )}
      {children}
    </section>
  );
}

function Row({
  title,
  hint,
  stack,
  children,
}: {
  title: ReactNode;
  hint?: ReactNode;
  /** На телефоне контрол уходит под подпись на всю ширину. */
  stack?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("set-row", stack && "set-row--stack")}>
      <div className="set-row__text">
        <span className="set-row__title">{title}</span>
        {hint && <p className="set-row__hint">{hint}</p>}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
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
    <Row title={label} hint={hint}>
      <Switch checked={checked} onCheckedChange={onChange} label={label} disabled={disabled} />
    </Row>
  );
}

/** Выбор одного из нескольких: настоящие radio, поэтому стрелки и скринридер работают сами. */
function ChoiceRow({
  label,
  hint,
  value,
  options,
  onChange,
  busy,
}: {
  label: string;
  hint?: string;
  value: string;
  options: Option[];
  onChange: (next: string) => void;
  /** Значение ещё сохраняется: выбор временно не принимаем, но фокус не теряем. */
  busy?: boolean;
}) {
  const name = useId();
  return (
    <Row title={label} hint={hint} stack>
      <div className="seg seg--block set-seg" role="radiogroup" aria-label={label} aria-busy={busy || undefined}>
        {options.map((option) => (
          <label key={option.value} className={cn("seg__item", option.value === value && "is-active")}>
            <input
              className="sr-only"
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => !busy && onChange(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </Row>
  );
}

function LinkRow({ href, icon, title, hint }: { href: string; icon: ReactNode; title: string; hint: string }) {
  return (
    <a className="set-link" href={href}>
      <span className="set-link__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="set-link__text">
        <span className="set-link__title">{title}</span>
        <span className="set-link__hint">{hint}</span>
      </span>
      <ChevronRight className="set-link__arrow" size={20} strokeWidth={1.8} aria-hidden="true" />
    </a>
  );
}

/* ── Общие ───────────────────────────────────────────────── */

/** Макет главной в палитре зала: тот же кадр, шапка и полка, только маленькие. */
function HallMock({ hall, still, onError }: { hall: "dark" | "light"; still: Still | null; onError: () => void }) {
  return (
    <span className={`hall hall--${hall}`}>
      <span className="hall__hero">
        {still && <img src={still.src} alt="" onError={onError} />}
        <span className="hall__bar">
          <span className="hall__brand" />
          <span className="hall__nav" />
          <span className="hall__nav" />
          <span className="hall__nav" />
        </span>
        <span className="hall__copy">
          <span className="hall__title">{still?.name ?? "Кино"}</span>
          <span className="hall__buttons">
            <span />
            <span />
          </span>
        </span>
      </span>
      <span className="hall__shelf">
        <span />
        <span />
        <span />
        <span />
        <span />
      </span>
    </span>
  );
}

function ThemePicker() {
  const prefs = usePrefs();
  const name = useId();
  const { still, onError } = useStills();
  return (
    <div className="set-themes" role="radiogroup" aria-label="Оформление">
      {THEME_OPTIONS.map((option) => {
        const active = prefs.theme === option.value;
        return (
          <label key={option.value} className={cn("set-theme", active && "is-active")}>
            <input
              className="sr-only"
              type="radio"
              name={name}
              value={option.value}
              checked={active}
              onChange={() => setThemePref(option.value)}
            />
            <span className="set-theme__view" aria-hidden="true">
              {option.value !== "light" && <HallMock hall="dark" still={still} onError={onError} />}
              {option.value !== "dark" && <HallMock hall="light" still={still} onError={onError} />}
            </span>
            <span className="set-theme__label">
              <span className="set-theme__name">{option.label}</span>
              <span className="set-theme__hint">{option.hint}</span>
              {active && <Check className="set-theme__check" size={20} strokeWidth={2.4} aria-hidden="true" />}
            </span>
          </label>
        );
      })}
    </div>
  );
}

function GeneralSection() {
  const { settings, lang, updateSettings } = useApp();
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
    <>
      <Group title="Оформление" description="Применяется сразу и только на этом устройстве.">
        <ThemePicker />
      </Group>
      <Group title="Язык и движение">
        <div className="set-panel">
          <ChoiceRow
            label="Язык интерфейса"
            value={lang}
            options={LANGUAGE_OPTIONS}
            onChange={(value) => void changeLanguage(value)}
            busy={savingLang}
          />
          <ToggleRow
            label="Меньше движения"
            hint="Отключает плавные переходы и анимации."
            checked={Boolean(settings.reduced_motion)}
            onChange={(next) => void updateSettings({ reduced_motion: next }).catch(() => undefined)}
          />
        </div>
      </Group>
    </>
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

/** Живой образец: кадр из вашего фильма и титры ровно в выбранном виде. */
function SubtitleSample({ on, size, background, language }: { on: boolean; size: string; background: string; language: string }) {
  const { continueList } = useApp();
  const { still, onError } = useStills(continueList[0]?.title);
  return (
    <figure className="set-sample on-image">
      {still && <img className="set-sample__frame" src={still.src} alt="" onError={onError} />}
      <figcaption className="sr-only">Образец субтитров на кадре</figcaption>
      {on ? (
        <p className="set-sample__line" data-size={size} data-bg={background} lang={language}>
          <span>{language === "en" ? "This is how subtitles will look" : "Так субтитры выглядят на экране"}</span>
        </p>
      ) : (
        <p className="set-sample__off">Субтитры выключены</p>
      )}
    </figure>
  );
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

  const speedOptions = SPEED_OPTIONS.some((option) => option.value === speed)
    ? SPEED_OPTIONS
    : [...SPEED_OPTIONS, { value: speed, label: `${speed.replace(".", ",")}×` }].sort((a, b) => Number(a.value) - Number(b.value));
  const subtitlesOn = settings.subtitles_enabled !== false;

  return (
    <>
      <Group title="Просмотр" description="Что происходит после запуска фильма или серии.">
        <div className="set-panel">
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
          <ChoiceRow
            label="Скорость воспроизведения"
            value={speed}
            options={speedOptions}
            onChange={changeSpeed}
            busy={saving.has("playback_speed")}
          />
        </div>
      </Group>

      <Group title="Звук">
        <div className="set-panel">
          <ChoiceRow
            label="Язык озвучки"
            hint="Предпочитаемая дорожка, если у источника их несколько."
            value={audioLanguage}
            options={LANGUAGE_OPTIONS}
            onChange={(next) => void save("preferred_audio_language", { preferred_audio_language: next })}
            busy={saving.has("preferred_audio_language")}
          />
        </div>
      </Group>

      <Group title="Субтитры" description="Образец меняется вместе с настройками.">
        <div className="set-panel set-panel--media">
          <SubtitleSample on={subtitlesOn} size={subtitleSize} background={subtitleBackground} language={subtitleLanguage} />
          <ToggleRow
            label="Субтитры"
            hint="Показывать титры при воспроизведении, если они доступны."
            checked={subtitlesOn}
            onChange={(next) => void save("subtitles_enabled", { subtitles_enabled: next })}
            disabled={saving.has("subtitles_enabled")}
          />
          <ChoiceRow
            label="Язык субтитров"
            value={subtitleLanguage}
            options={LANGUAGE_OPTIONS}
            onChange={(next) => void save("preferred_subtitle_language", { preferred_subtitle_language: next })}
            busy={saving.has("preferred_subtitle_language")}
          />
          <ChoiceRow
            label="Размер субтитров"
            value={subtitleSize}
            options={SUBTITLE_SIZE_OPTIONS}
            onChange={(next) => void save("subtitle_size", { subtitle_size: next })}
            busy={saving.has("subtitle_size")}
          />
          <ChoiceRow
            label="Фон субтитров"
            hint="Подложка помогает читать титры на светлых кадрах."
            value={subtitleBackground}
            options={SUBTITLE_BG_OPTIONS}
            onChange={(next) => void save("subtitle_background", { subtitle_background: next })}
            busy={saving.has("subtitle_background")}
          />
        </div>
      </Group>
    </>
  );
}

/* ── Телевизор ───────────────────────────────────────────── */

const OUTPUT_OPTIONS = [
  {
    value: "device",
    label: "На этом устройстве",
    hint: "Видео воспроизводится в плеере на этом устройстве.",
    icon: Smartphone,
  },
  {
    value: "tv",
    label: "На телевизоре",
    hint: "Видео не проигрывается здесь, а отправляется на подключённый телевизор.",
    icon: Tv,
  },
] as const;

function TvSection() {
  const { output, setOutput, cast, openTvSheet } = useApp();
  const name = useId();
  const receiverName = cast.activeReceiver?.name || "Телевизор";
  const playing = cast.activeReceiver?.now?.title;

  return (
    <>
      <Group title="Вывод видео" description="Где смотреть фильмы и сериалы.">
        <div className="set-outputs" role="radiogroup" aria-label="Вывод видео">
          {OUTPUT_OPTIONS.map((option) => {
            const Icon = option.icon;
            return (
              <label key={option.value} className={cn("set-output", output === option.value && "is-active")}>
                <input
                  className="sr-only"
                  type="radio"
                  name={name}
                  value={option.value}
                  checked={output === option.value}
                  onChange={() => setOutput(option.value as OutputMode)}
                />
                <Icon size={30} strokeWidth={1.6} aria-hidden="true" />
                <span className="set-output__label">{option.label}</span>
                <span className="set-output__hint">{option.hint}</span>
              </label>
            );
          })}
        </div>

        {output === "device" && (
          <p className="set-caption">
            Смотреть можно на этом компьютере или смартфоне. Подключить телевизор можно в любой момент.
          </p>
        )}

        {output === "tv" && (
          <div className="set-panel">
            {cast.linked ? (
              <Row title={receiverName} hint={playing ? `Подключён, сейчас идёт «${playing}»` : "Подключён и готов к просмотру"} stack>
                <a className="btn btn--primary" href="#/tv">
                  Открыть пульт
                  <ArrowUpRight size={18} strokeWidth={1.9} aria-hidden="true" />
                </a>
              </Row>
            ) : (
              <Row title="Телевизор пока не подключён" hint="Откройте мастер подключения и выберите телевизор в сети." stack>
                <Button variant="primary" onClick={() => openTvSheet("mode")}>
                  Подключить телевизор
                </Button>
              </Row>
            )}
          </div>
        )}
      </Group>

      <PhoneServerCard />

      <Group title="Подключение" description="Как KADR находит телевизор.">
        <div className="set-panel">
          <ToggleRow
            label="Подключение через облако"
            hint="Для телевизоров вне домашней сети."
            checked={Boolean(cast.cloud)}
            onChange={(next) => cast.setCloudMode(next)}
          />
          <LinkRow
            href="#/tv"
            icon={<Tv size={20} strokeWidth={1.7} />}
            title="Управление телевизором"
            hint="Сопряжение, пульт и состояние подключения"
          />
        </div>
      </Group>
    </>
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
    <Group title="KADR на этом телефоне" description="Встроенный сервер работает без ПК.">
      <div className="set-panel set-server">
        {local ? (
          <>
            <span className="set-server__label">Адрес для телевизора</span>
            <code className="set-server__url">{url ?? "Сервер запускается…"}</code>
            <p className="set-server__hint">
              Откройте этот адрес в браузере на телевизоре или ТВ-приставке в той же Wi-Fi сети. Ничего устанавливать на
              телевизор не нужно.
            </p>
          </>
        ) : (
          <>
            <p className="set-server__label">Сейчас приложение подключено к другому серверу KADR.</p>
            {native.serverUrl && <code className="set-server__url">{native.serverUrl}</code>}
            <p className="set-server__hint">
              Если ПК выключен, откройте настройки сервера и выберите «На этом телефоне»: KADR запустится прямо в телефоне.
            </p>
          </>
        )}
        <div className="set-server__actions">
          {local && url && (
            <Button variant="primary" onClick={() => void copy()}>
              {copied ? <Check size={18} strokeWidth={2} aria-hidden="true" /> : <Copy size={18} strokeWidth={1.8} aria-hidden="true" />}
              <span aria-live="polite">{copied ? "Скопировано" : "Скопировать адрес"}</span>
            </Button>
          )}
          <Button onClick={() => openNativeServerSettings()}>
            <SlidersHorizontal size={18} strokeWidth={1.8} aria-hidden="true" />
            Настройки сервера
          </Button>
        </div>
      </div>
    </Group>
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

const STATUS_ICON = { ok: CircleCheck, on: CircleCheck, warn: TriangleAlert, bad: CircleAlert, idle: CircleMinus } as const;

function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = STATUS_ICON[tone];
  return (
    <span className={cn("set-status", `set-status--${tone}`)}>
      <Icon size={16} strokeWidth={2} aria-hidden="true" />
      {children}
    </span>
  );
}

/** Параметры из configSchema: название, ключ и значение по умолчанию (секреты не показываем). */
function PluginParams({ plugin }: { plugin: PluginSummary }) {
  const entries = Object.entries(plugin.configSchema?.properties ?? {});
  return (
    <details className="set-params">
      <summary>
        Параметры
        <span className="set-params__count">{entries.length}</span>
        <ChevronDown size={18} strokeWidth={1.8} aria-hidden="true" />
      </summary>
      <dl className="set-params__list">
        {entries.map(([key, prop]) => {
          const label = localizedText(prop.title) || key;
          const fallback = prop.default;
          const value = prop["x-kadr-secret"]
            ? "скрыто"
            : fallback === undefined || fallback === null || fallback === ""
              ? "не задано"
              : typeof fallback === "object"
                ? JSON.stringify(fallback)
                : String(fallback);
          return (
            <div key={key}>
              <dt>
                {label}
                {label !== key && <code>{key}</code>}
              </dt>
              <dd>
                <span className="set-params__default">По умолчанию</span> {value}
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="set-params__note">Значения задаются в файле настроек плагина.</p>
    </details>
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

function logTone(level: string): string {
  const value = level.toLowerCase();
  if (value.startsWith("err") || value === "fatal") return "bad";
  if (value.startsWith("warn")) return "warn";
  return "plain";
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" }).format(date);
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

  const checkedAt = plugin.healthCheckedAt ? formatClock(plugin.healthCheckedAt) : "";
  const showHealth = !broken && (plugin.enabled || health.tone !== "idle");

  return (
    <li className={cn("set-plugin", !plugin.enabled && "is-off")}>
      <div className="set-plugin__top">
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

      {description && <p className="set-plugin__desc">{description}</p>}
      {plugin.lastError && <p className="set-plugin__error">{plugin.lastError}</p>}

      <div className="set-plugin__foot">
        <div className="set-plugin__states">
          {(broken || !plugin.enabled) && <Status tone={state.tone}>{state.label}</Status>}
          {showHealth && (
            <Status tone={health.tone}>
              {health.label}
              {health.tone !== "idle" && checkedAt && <span className="set-status__time">проверен в {checkedAt}</span>}
            </Status>
          )}
        </div>
        <div className="set-plugin__actions">
          <Button onClick={() => onCheck(plugin)} disabled={checking || toggling || broken}>
            {checking ? <Spinner /> : <HeartPulse size={18} strokeWidth={1.8} aria-hidden="true" />}
            {checking ? "Проверяем…" : "Проверить"}
          </Button>
          <Button onClick={() => onLogs(plugin)} aria-label={`Журнал плагина ${name}`}>
            <ScrollText size={18} strokeWidth={1.8} aria-hidden="true" />
            Журнал
          </Button>
        </div>
      </div>

      {configurable && <PluginParams plugin={plugin} />}
    </li>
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

  const rescanButton = (
    <Button onClick={() => void handleRescan()} disabled={rescanning}>
      <RefreshCw size={18} strokeWidth={1.8} aria-hidden="true" className={cn(rescanning && "set-spin")} />
      {rescanning ? "Пересматриваем…" : "Пересмотреть плагины"}
    </Button>
  );

  return (
    <>
      {status === "ready" && plugins.length > 0 && (
        <div className="set-summary">
          <div className="set-summary__text">
            <p className="set-summary__count">
              Включено {enabledCount} из {plugins.length}
            </p>
            {scannedLabel && <p className="set-summary__scan">Последнее сканирование: {scannedLabel}</p>}
          </div>
          {rescanButton}
        </div>
      )}

      {status === "loading" && (
        <div className="set-plugins" role="status" aria-label="Загрузка плагинов">
          {[0, 1, 2].map((index) => (
            <div className="set-plugin" key={index} aria-hidden="true">
              <div className="skeleton set-skel set-skel--title" />
              <div className="skeleton set-skel" />
              <div className="skeleton set-skel set-skel--button" />
            </div>
          ))}
        </div>
      )}

      {status === "error" && (
        <EmptyState
          icon={<Plug size={26} strokeWidth={1.7} />}
          title="Сервер не отвечает"
          text={
            error && /[а-яё]/i.test(error)
              ? `Не удалось получить список плагинов: ${error.replace(/\.$/, "")}. Проверьте, что сервер KADR запущен.`
              : "Не удалось получить список плагинов. Проверьте, что сервер KADR запущен, и попробуйте ещё раз."
          }
          action={
            <Button variant="primary" onClick={() => void load()}>
              <RefreshCw size={18} strokeWidth={1.8} aria-hidden="true" />
              Повторить
            </Button>
          }
        />
      )}

      {status === "ready" && plugins.length === 0 && (
        <EmptyState
          icon={<Plug size={26} strokeWidth={1.7} />}
          title="Плагинов пока нет"
          text="Онлайн-источники подключаются плагинами. Добавьте плагин в папку plugins и пересмотрите список."
          action={rescanButton}
        />
      )}

      {status === "ready" && plugins.length > 0 && (
        <ul className="set-plugins">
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
        </ul>
      )}

      <p className="set-caption">
        Локальные папки не используются: KADR работает только с онлайн-источниками, которые подключаются плагинами.
      </p>

      <Sheet open={logPlugin !== null} onClose={closeLogs} title={logTitle} wide>
        {logs.status === "loading" && (
          <div className="set-log-state" role="status">
            <Spinner />
            <p>Загружаем журнал…</p>
          </div>
        )}
        {logs.status === "error" && (
          <div className="set-log-state" role="alert">
            <p>{logs.message}</p>
            <Button variant="primary" onClick={() => logPlugin && void showLogs(logPlugin)}>
              <RefreshCw size={18} strokeWidth={1.8} aria-hidden="true" />
              Повторить
            </Button>
          </div>
        )}
        {logs.status === "ready" && logs.entries.length === 0 && (
          <div className="set-log-state">
            <p>Журнал пока пуст: плагин ещё не оставлял записей.</p>
          </div>
        )}
        {logs.status === "ready" && logs.entries.length > 0 && (
          <>
            <ol className="set-log" tabIndex={0} aria-label="Записи журнала">
              {logs.entries.map((entry, index) => (
                <li key={index} className={`set-log__row set-log__row--${logTone(entry.level || "")}`}>
                  <time dateTime={entry.ts || undefined}>{entry.ts ? formatLogTime(entry.ts) : ""}</time>
                  <span className="set-log__level">{entry.level}</span>
                  <span className="set-log__message">{entry.message}</span>
                </li>
              ))}
            </ol>
            <p className="set-caption">Хранятся последние {logs.capacity} записей.</p>
          </>
        )}
      </Sheet>
    </>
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

  const message = locked ? `Слишком много попыток. Попробовать снова можно через ${secondsLeft} с.` : error;

  return (
    <Sheet open onClose={onClose} title={title}>
      <form className="pin-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <p className="pin-lead">{lead}</p>
        <label className="sr-only" htmlFor="kids-pin-input">
          PIN-код из четырёх цифр
        </label>
        <div className={cn("pin-code", message && "is-error", (busy || locked) && "is-disabled")}>
          <input
            ref={inputRef}
            id="kids-pin-input"
            className="pin-code__input"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={PIN_LENGTH}
            value={value}
            onSelect={(event) => {
              // Ввод идёт только в конец: каретки в ячейках не видно.
              const field = event.currentTarget;
              if (field.selectionStart !== field.value.length) field.setSelectionRange(field.value.length, field.value.length);
            }}
            disabled={busy || locked}
            aria-invalid={Boolean(message) || undefined}
            aria-describedby="kids-pin-message"
            onChange={(event) => {
              setValue(event.target.value.replace(/\D/g, "").slice(0, PIN_LENGTH));
              if (error) setError("");
            }}
          />
          {Array.from({ length: PIN_LENGTH }, (_, index) => (
            <span
              key={index}
              className={cn(
                "pin-code__cell",
                index < value.length && "is-filled",
                index === Math.min(value.length, PIN_LENGTH - 1) && "is-next",
              )}
              aria-hidden="true"
            />
          ))}
        </div>
        <p id="kids-pin-message" className={cn("pin-message", message && "is-error")} role={message ? "alert" : undefined}>
          {message || "Можно вводить только цифры."}
        </p>
        <div className="set-actions">
          <Button onClick={onClose} disabled={busy}>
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
    <>
      <section className={cn("set-kids", kids.on && "is-on")} aria-labelledby="set-kids-state">
        <div className="set-kids__top">
          <p className="set-kids__state" id="set-kids-state">
            {kids.on ? "Включён" : "Выключен"}
          </p>
          <Switch checked={kids.on} onCheckedChange={handleToggle} label="Детский режим" />
        </div>
        <p className="set-kids__text">
          Ограничивает каталог детскими фильмами и мультфильмами. Взрослый контент скрывается, а выключить режим можно
          только по PIN-⁠коду.
        </p>
        {!kids.on && (
          <p className="set-kids__hint">
            {hasPin
              ? "Включается сразу, без запроса PIN-⁠кода."
              : "При первом включении нужно придумать PIN-⁠код из четырёх цифр."}
          </p>
        )}
      </section>

      <div className="set-panel">
        <Row
          title="PIN-код родителя"
          hint={
            hasPin
              ? "Хранится на этом устройстве в виде хеша. Понадобится, чтобы выключить детский режим или изменить код."
              : "Задайте четыре цифры, чтобы защитить выход из детского режима."
          }
          stack
        >
          <Button onClick={() => setPrompt({ kind: hasPin ? "change" : "set" })}>
            <KeyRound size={18} strokeWidth={1.8} aria-hidden="true" />
            {hasPin ? "Изменить PIN-код" : "Задать PIN-код"}
          </Button>
        </Row>
      </div>

      <p className="set-caption">
        Детский режим работает в этом браузере и не заменяет родительский контроль устройства. PIN-⁠код не передаётся на
        сервер и не покидает устройство.
      </p>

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
    </>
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

  const stats = [
    { label: "Избранное", value: app.favorites.size },
    { label: "Смотреть позже", value: app.watchlistIds.size },
    { label: "Оценки", value: Object.values(app.ratings).filter((item) => item.rating != null).length },
  ];

  return (
    <>
      <div className="set-transfer">
        <section className="set-tile">
          <Download size={30} strokeWidth={1.6} aria-hidden="true" />
          <h3 className="set-tile__title">Резервная копия</h3>
          <p className="set-tile__text">
            Избранное, список «Смотреть позже», история просмотров, оценки, коллекции и настройки в одном JSON-файле.
          </p>
          <dl className="set-tile__stats">
            {stats.map((item) => (
              <div key={item.label}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
          <Button variant="primary" onClick={() => void handleExport()} disabled={exporting}>
            {exporting ? <Spinner /> : null}
            {exporting ? "Сохраняем…" : "Скачать копию"}
          </Button>
        </section>

        <section className="set-tile">
          <Upload size={30} strokeWidth={1.6} aria-hidden="true" />
          <h3 className="set-tile__title">Импорт из файла</h3>
          <p className="set-tile__text">
            Восстановите данные из ранее сохранённой резервной копии KADR. Текущие списки, история и настройки будут
            заменены.
          </p>
          <Button onClick={() => fileRef.current?.click()} disabled={importing}>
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
        </section>
      </div>

      <div className="set-panel">
        <Row
          title="Сброс данных"
          hint="Удаляет избранное, список «Смотреть позже», историю просмотров, оценки, коллекции и возвращает настройки к исходным. Действие необратимо."
          stack
        >
          <Button variant="danger" onClick={() => setResetOpen(true)}>
            <Trash2 size={18} strokeWidth={1.8} aria-hidden="true" />
            Сбросить всё
          </Button>
        </Row>
      </div>

      <Sheet open={pendingImport !== null} onClose={() => !importing && setPendingImport(null)} title="Импортировать данные?">
        <div className="set-confirm">
          <p className="set-confirm__text">
            Файл <span className="set-confirm__file">{pendingImport?.name}</span> заменит текущие списки, историю и настройки.
            Отменить импорт после подтверждения будет нельзя.
          </p>
          <div className="set-actions">
            <Button onClick={() => setPendingImport(null)} disabled={importing}>
              Отмена
            </Button>
            <Button variant="primary" onClick={() => void confirmImport()} disabled={importing}>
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
          <div className="set-actions">
            <Button onClick={() => setResetOpen(false)} disabled={resetting}>
              Отмена
            </Button>
            <Button variant="danger" onClick={() => void confirmReset()} disabled={resetting}>
              {resetting ? <Spinner /> : null}
              {resetting ? "Сбрасываем…" : "Сбросить"}
            </Button>
          </div>
        </div>
      </Sheet>
    </>
  );
}

/* ── О приложении ────────────────────────────────────────── */

const FACTS = [
  { term: "Версия", value: APP_VERSION },
  { term: "Интерфейс", value: UI_NAME },
  { term: "Платформы", value: "Компьютер, телефон, телевизор" },
  { term: "Источники", value: "Онлайн-каталог и плагины" },
];

function AboutSection() {
  const { still, onError } = useStills();
  return (
    <>
      <section className="set-about on-image">
        {still && <img className="set-about__frame" src={still.src} alt="" onError={onError} />}
        <div className="set-about__copy">
          <h3 className="set-about__title">Кино без лишнего шума</h3>
          <p className="set-about__text">
            KADR — ваш личный кинотеатр: онлайн-каталог, плагины источников и просмотр на телефоне, компьютере и
            телевизоре. Без рекламных лент и лишних деталей.
          </p>
        </div>
      </section>

      <dl className="set-facts">
        {FACTS.map((fact) => (
          <div key={fact.term}>
            <dt>{fact.term}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>

      <div className="set-panel">
        <LinkRow
          href="#/catalog"
          icon={<Clapperboard size={20} strokeWidth={1.7} />}
          title="Каталог"
          hint="Фильмы и сериалы, подборки и поиск"
        />
        <LinkRow
          href="#/tv"
          icon={<Tv size={20} strokeWidth={1.7} />}
          title="Телевизор"
          hint="Подключение и пульт дистанционного управления"
        />
      </div>

      <p className="set-caption">
        Локальные папки и медиатека больше не сканируются: KADR работает только с онлайн-источниками и плагинами.
      </p>
    </>
  );
}

/* ── Страница ────────────────────────────────────────────── */

const LEADS: Record<SectionKey, string> = {
  general: "Как KADR выглядит и разговаривает с вами.",
  playback: "Автозапуск серий, звук и субтитры.",
  tv: "Смотрите на большом экране, управляя просмотром с телефона.",
  sources: "Онлайн-источники подключаются плагинами: включите нужные и следите за их состоянием.",
  kids: "Только детские фильмы и мультфильмы под защитой PIN-кода.",
  data: "Резервная копия, перенос настроек и полный сброс.",
  about: "Коротко о KADR и его возможностях.",
};

export default function SettingsPage({ section }: { section?: string }) {
  const active = findSection(section);
  const activeKey: SectionKey = active ?? "general";
  const activeDef = SECTIONS.find((item) => item.key === activeKey) ?? SECTIONS[0];

  return (
    <div className={cn("page settings-page", active && "has-section")}>
      <aside className="settings-rail">
        <h1 className="settings-rail__title">Настройки</h1>
        <nav className="settings-nav" aria-label="Разделы настроек">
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
                <Icon className="settings-nav__icon" size={20} strokeWidth={1.8} aria-hidden="true" />
                <span className="settings-nav__label">{item.label}</span>
                <span className="settings-nav__desc">{item.short}</span>
                <ChevronRight className="settings-nav__arrow" size={20} strokeWidth={1.8} aria-hidden="true" />
              </a>
            );
          })}
        </nav>
        <p className="settings-rail__note">Изменения сохраняются автоматически.</p>
      </aside>

      <div className="settings-main">
        <a className="settings-back" href="#/settings">
          <ArrowLeft size={20} strokeWidth={1.9} aria-hidden="true" />
          Настройки
        </a>
        <header className="set-intro">
          <h2 className="set-intro__title">{activeDef.label}</h2>
          <p className="set-intro__lead">{LEADS[activeKey]}</p>
        </header>
        <div className="set-body" key={activeKey}>
          {activeKey === "general" && <GeneralSection />}
          {activeKey === "playback" && <PlaybackSection />}
          {activeKey === "tv" && <TvSection />}
          {activeKey === "sources" && <SourcesSection />}
          {activeKey === "kids" && <KidsSection />}
          {activeKey === "data" && <DataSection />}
          {activeKey === "about" && <AboutSection />}
        </div>
      </div>
    </div>
  );
}
