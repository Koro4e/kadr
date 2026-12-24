import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  Activity,
  Check,
  CircleAlert,
  Download,
  ExternalLink,
  Globe,
  HardDrive,
  HeartPulse,
  Info,
  KeyRound,
  Link2,
  Lock,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  PluginsApiError,
  checkPluginHealth,
  fetchPlugin,
  fetchPluginLogs,
  fetchPlugins,
  isPluginsApiError,
  rescanPlugins,
  setPluginEnabled,
  type JsonSchema,
  type JsonSchemaProperty,
  type LocalizedText,
  type PluginLogEntry,
  type PluginSummary,
} from "../plugins-api";

/* ─────────────────────────── Локализация и подписи ─────────────────────────── */

export function localized(text: LocalizedText, ru: boolean): string {
  if (text == null) return "";
  if (typeof text === "string") return text;
  if (typeof text === "object") {
    const primary = ru ? text.ru : text.en;
    const secondary = ru ? text.en : text.ru;
    return (primary || secondary || "").trim();
  }
  return "";
}

const KIND_LABEL: Record<string, [string, string]> = {
  "source-provider": ["Online source", "Онлайн-источник"],
  metadata: ["Metadata", "Метаданные"],
  subtitles: ["Subtitles", "Субтитры"],
  integration: ["Integration", "Интеграция"],
  catalog: ["Catalog", "Каталог"],
  "watch-availability": ["Availability", "Где смотреть"],
};

export function kindText(kind: string, ru: boolean): string {
  const known = KIND_LABEL[kind];
  return known ? known[ru ? 1 : 0] : kind;
}

const RUNTIME_LABEL: Record<string, [string, string]> = {
  declarative: ["declarative manifest", "декларативный манифест"],
  wasm: ["WASM sandbox", "WASM-песочница"],
  sidecar: ["sidecar process", "sidecar-процесс"],
};

function runtimeText(runtime: string | undefined, ru: boolean): string {
  if (!runtime) return "";
  const known = RUNTIME_LABEL[runtime];
  return known ? known[ru ? 1 : 0] : runtime;
}

export function healthMeta(health: string, ru: boolean): { label: string; tone: "ok" | "warn" | "bad" | "idle" } {
  switch ((health || "unknown").toLowerCase()) {
    case "ok":
      return { label: ru ? "Работает" : "Healthy", tone: "ok" };
    case "degraded":
      return { label: ru ? "Сбои" : "Degraded", tone: "warn" };
    case "down":
      return { label: ru ? "Недоступен" : "Down", tone: "bad" };
    default:
      return { label: ru ? "Не проверялся" : "Not checked", tone: "idle" };
  }
}

function stateMeta(plugin: PluginSummary, ru: boolean): { label: string; tone: "ok" | "idle" | "bad" | "warn" } {
  if (!plugin.valid || plugin.state === "invalid") return { label: ru ? "Ошибка манифеста" : "Invalid manifest", tone: "bad" };
  if (plugin.state === "quarantined") return { label: ru ? "Карантин" : "Quarantined", tone: "warn" };
  if (plugin.enabled) return { label: ru ? "Включён" : "Enabled", tone: "ok" };
  return { label: ru ? "Отключён" : "Disabled", tone: "idle" };
}

function errorMessage(error: unknown, ru: boolean): string {
  if (isPluginsApiError(error)) {
    if (error.kind === "offline") {
      return ru
        ? "Нет связи с локальным сервером KADR. Проверьте, что он запущен, и повторите попытку."
        : "Cannot reach the local KADR server. Make sure it is running and try again.";
    }
    if (error.kind === "timeout") {
      return ru ? "Локальный сервер не ответил вовремя. Повторите попытку." : "The local server did not respond in time. Try again.";
    }
    if (error.kind === "bad-response") {
      return ru
        ? "Сервер вернул неожиданный ответ. Возможно, API плагинов ещё не подключён в этой сборке."
        : "The server returned an unexpected response. The plugins API may not be wired up in this build yet.";
    }
    return ru ? `${error.message} (код ${error.status || "—"})` : `${error.message} (code ${error.status || "—"})`;
  }
  return error instanceof Error ? error.message : ru ? "Неизвестная ошибка" : "Unknown error";
}

function formatTs(ts: string, ru: boolean): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  try {
    return new Intl.DateTimeFormat(ru ? "ru-RU" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(11, 19);
  }
}

function formatWhen(ts: string | null | undefined, ru: boolean): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  try {
    return new Intl.DateTimeFormat(ru ? "ru-RU" : "en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
  } catch {
    return ts;
  }
}

/* ─────────────────────────── Конфиг из JSON Schema ─────────────────────────── */

export const pluginConfigKey = (id: string) => `kadr.pluginConfig.${id}`;

type FieldKind = "text" | "url" | "number" | "bool" | "enum" | "secret" | "unsupported";

type SchemaField = {
  key: string;
  prop: JsonSchemaProperty;
  kind: FieldKind;
  required: boolean;
  title: string;
  description: string;
};

export function schemaFields(schema: JsonSchema | null | undefined, ru: boolean): SchemaField[] {
  const props = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema!.required! : []);
  return Object.entries(props).map(([key, prop]) => {
    const p: JsonSchemaProperty = prop && typeof prop === "object" ? prop : {};
    const type = Array.isArray(p.type) ? p.type[0] : p.type;
    const title = typeof p.title === "string" && p.title.trim() ? p.title : typeof p.title === "object" ? localized(p.title as LocalizedText, ru) : "";
    let kind: FieldKind;
    if (p["x-kadr-secret"] === true) kind = "secret";
    else if (Array.isArray(p.enum) && p.enum.length > 0) kind = "enum";
    else if (type === "boolean") kind = "bool";
    else if (type === "integer" || type === "number") kind = "number";
    else if (type === "string" || type == null) kind = p.format === "uri" || p.format === "url" ? "url" : "text";
    else kind = "unsupported";
    return {
      key,
      prop: p,
      kind,
      required: required.has(key),
      title: title || key,
      description: typeof p.description === "string" ? p.description : "",
    };
  });
}

function defaultOf(field: SchemaField): unknown {
  const { prop, kind } = field;
  if (kind === "secret") return "";
  if (kind === "bool") return typeof prop.default === "boolean" ? prop.default : false;
  if (kind === "number") return typeof prop.default === "number" ? String(prop.default) : "";
  if (kind === "enum") return prop.default != null ? String(prop.default) : prop.enum && prop.enum.length ? String(prop.enum[0]) : "";
  if (prop.default != null) return typeof prop.default === "string" ? prop.default : typeof prop.default === "number" || typeof prop.default === "boolean" ? String(prop.default) : JSON.stringify(prop.default);
  return "";
}

function defaultsFor(schema: JsonSchema | null | undefined, ru: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of schemaFields(schema, ru)) out[f.key] = defaultOf(f);
  return out;
}

/** Читает сохранённые значения из localStorage; секретные ключи никогда не читаются и не пишутся. */
export function readPluginConfig(id: string, schema: JsonSchema | null | undefined, ru: boolean): { values: Record<string, unknown>; savedAt: string | null } {
  const base = defaultsFor(schema, ru);
  try {
    const raw = window.localStorage.getItem(pluginConfigKey(id));
    if (!raw) return { values: base, savedAt: null };
    const parsed = JSON.parse(raw) as unknown;
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const stored = (obj.values && typeof obj.values === "object" ? obj.values : obj) as Record<string, unknown>;
    const fields = schemaFields(schema, ru);
    for (const f of fields) {
      if (f.kind === "secret") continue;
      if (Object.prototype.hasOwnProperty.call(stored, f.key)) {
        const v = stored[f.key];
        base[f.key] = typeof v === "boolean" ? v : v == null ? "" : typeof v === "string" ? v : String(v);
      }
    }
    return { values: base, savedAt: typeof obj.savedAt === "string" ? obj.savedAt : null };
  } catch {
    return { values: base, savedAt: null };
  }
}

/** Валидирует значения формы по подмножеству JSON Schema, которое понимает хост. Возвращает ошибки по ключам. */
export function validatePluginConfig(fields: SchemaField[], values: Record<string, unknown>, ru: boolean): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const f of fields) {
    if (f.kind === "secret") continue; // секреты не валидируем и не сохраняем в v1
    const v = values[f.key];
    const empty = v == null || v === "";
    if (f.kind === "bool") continue;
    if (empty) {
      if (f.required) errors[f.key] = ru ? "Обязательное поле" : "Required field";
      continue;
    }
    const { prop } = f;
    if (f.kind === "number") {
      const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
      if (!Number.isFinite(n)) {
        errors[f.key] = ru ? "Введите число" : "Enter a number";
        continue;
      }
      if ((prop.type === "integer" || (Array.isArray(prop.type) && prop.type.includes("integer"))) && !Number.isInteger(n)) {
        errors[f.key] = ru ? "Только целое число" : "Whole numbers only";
        continue;
      }
      if (typeof prop.minimum === "number" && n < prop.minimum) errors[f.key] = ru ? `Минимум ${prop.minimum}` : `Minimum ${prop.minimum}`;
      else if (typeof prop.maximum === "number" && n > prop.maximum) errors[f.key] = ru ? `Максимум ${prop.maximum}` : `Maximum ${prop.maximum}`;
      continue;
    }
    const s = String(v);
    if (f.kind === "url") {
      let ok = false;
      try {
        const u = new URL(s);
        ok = u.protocol === "http:" || u.protocol === "https:";
      } catch {
        ok = false;
      }
      if (!ok) {
        errors[f.key] = ru ? "Нужен адрес http:// или https://" : "An http:// or https:// URL is required";
        continue;
      }
    }
    if (f.kind === "enum" && prop.enum && !prop.enum.map(String).includes(s)) {
      errors[f.key] = ru ? "Выберите значение из списка" : "Pick a value from the list";
      continue;
    }
    if (typeof prop.pattern === "string") {
      try {
        if (!new RegExp(prop.pattern).test(s)) errors[f.key] = ru ? `Не соответствует шаблону ${prop.pattern}` : `Does not match pattern ${prop.pattern}`;
      } catch {
        /* некорректный pattern от плагина — не блокируем */
      }
    }
  }
  return errors;
}

type DraftValues = Record<string, unknown>;

function fieldsToPayload(fields: SchemaField[], values: DraftValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.kind === "secret") continue;
    const v = values[f.key];
    if (f.kind === "number") {
      if (v == null || v === "") continue;
      const n = Number(String(v).replace(",", "."));
      if (Number.isFinite(n)) out[f.key] = n;
    } else if (f.kind === "bool") out[f.key] = Boolean(v);
    else out[f.key] = v == null ? "" : String(v);
  }
  return out;
}

/* ─────────────────────────── Компоненты ─────────────────────────── */

function HealthBadge({ health, ru }: { health: string; ru: boolean }) {
  const meta = healthMeta(health, ru);
  return (
    <span className={`pl-badge pl-badge--${meta.tone}`} data-health={health}>
      <span className="pl-badge-dot" aria-hidden="true" />
      {meta.label}
    </span>
  );
}

function StateBadge({ plugin, ru }: { plugin: PluginSummary; ru: boolean }) {
  const meta = stateMeta(plugin, ru);
  return <span className={`pl-state pl-state--${meta.tone}`}>{meta.label}</span>;
}

function PermissionList({ plugin, ru }: { plugin: PluginSummary; ru: boolean }) {
  const items: { icon: ReactNode; text: string }[] = [];
  const perms = plugin.permissions;
  if (perms && typeof perms === "object") {
    const hosts = perms.network?.hosts ?? [];
    if (hosts.length) items.push({ icon: <Globe size={14} aria-hidden="true" />, text: (ru ? "Сеть: " : "Network: ") + hosts.join(", ") });
    const local = perms.network?.localNetwork ?? perms.network?.local_network;
    if (local) items.push({ icon: <Globe size={14} aria-hidden="true" />, text: ru ? "Доступ к локальной сети" : "Local network access" });
    if (perms.storage?.kv) items.push({ icon: <HardDrive size={14} aria-hidden="true" />, text: (ru ? "Хранилище плагина: " : "Plugin storage: ") + (perms.storage.quotaKb ? `${perms.storage.quotaKb} ${ru ? "КБ" : "KB"}` : (ru ? "есть" : "yes")) });
    const secrets = perms.secrets?.read ?? [];
    if (secrets.length) items.push({ icon: <KeyRound size={14} aria-hidden="true" />, text: (ru ? "Читает секреты: " : "Reads secrets: ") + secrets.join(", ") });
  }
  if (items.length === 0 && Array.isArray(plugin.permissionsSummary) && plugin.permissionsSummary.length) {
    return (
      <ul className="pl-perms">
        {plugin.permissionsSummary.map((line) => (
          <li key={line}>
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
    );
  }
  if (items.length === 0) {
    return <p className="pl-muted">{ru ? "Плагин не запрашивает сетевых, дисковых или секретных разрешений." : "This plugin requests no network, storage or secret permissions."}</p>;
  }
  return (
    <ul className="pl-perms">
      {items.map((it) => (
        <li key={it.text}>
          <ShieldCheck size={14} aria-hidden="true" />
          <span>{it.text}</span>
        </li>
      ))}
    </ul>
  );
}

/* ── Конфиг: чистый рендер формы по JSON-schema ── */
function ConfigFormView({
  fields,
  values,
  setValue,
  shownErrors,
  invalid,
  dirty,
  uid,
  pluginId,
  savedAt,
  reset,
  notice,
}: {
  fields: SchemaField[];
  values: DraftValues;
  setValue: (key: string, next: unknown) => void;
  shownErrors: Record<string, string>;
  invalid: boolean;
  dirty: boolean;
  uid: string;
  pluginId: string;
  savedAt: string | null;
  reset: () => void;
  notice: "saved" | "reset" | "storage-error" | null;
}) {
  const ru = ruRef.current;
  const secretFields = fields.filter((f) => f.kind === "secret");
  return (
    <div className="pl-config">
      <div className="pl-config-head">
        <p className="pl-muted pl-small">
          {ru
            ? "Форма собрана из configSchema. Значения (кроме секретных полей) сохраняются только в этом браузере — localStorage, ключ "
            : "Built from configSchema. Values (except secret fields) stay in this browser only — localStorage key "}
          <code className="pl-mono">kadr.pluginConfig.{pluginId}</code>. {ru ? "На сервер они пока не отправляются." : "Nothing is sent to the server yet."}
        </p>
      </div>

      {secretFields.map((f) => (
        <div className="pl-field pl-field--secret" key={f.key}>
          <label className="pl-label" htmlFor={`${uid}-${f.key}`}>
            <Lock size={13} aria-hidden="true" />
            <span>{f.title}</span>
            <span className="pl-tag">{ru ? "секрет · v1.5" : "secret · v1.5"}</span>
          </label>
          {/* Только маскирование: значение не вводится и не хранится (решение лида, §16 п.3). */}
          <input id={`${uid}-${f.key}`} className="pl-input pl-input--secret" type="password" value="••••••••" readOnly disabled autoComplete="off" aria-describedby={`${uid}-${f.key}-hint`} />
          <p className="pl-hint" id={`${uid}-${f.key}-hint`}>
            {ru
              ? "Поле помечено x-kadr-secret: показывается только маской ••••. Хранилище секретов и ввод ключей появятся в v1.5 — сейчас значение не сохраняется."
              : "Marked x-kadr-secret: shown masked only. Secret storage and key entry arrive in v1.5 — nothing is saved now."}
            {f.description ? ` ${f.description}` : ""}
          </p>
        </div>
      ))}

      {fields
        .filter((f) => f.kind !== "secret")
        .map((f) => {
          const id = `${uid}-${f.key}`;
          const err = shownErrors[f.key];
          const describedBy = [f.description ? `${id}-desc` : "", err ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined;
          const v = values[f.key];
          if (f.kind === "bool") {
            return (
              <div className={`pl-field pl-field--check${err ? " has-error" : ""}`} key={f.key}>
                <label className="pl-check" htmlFor={id}>
                  <input id={id} type="checkbox" checked={Boolean(v)} aria-describedby={describedBy} onChange={(e) => setValue(f.key, e.target.checked)} />
                  <span className="pl-check-box" aria-hidden="true">
                    <Check size={15} />
                  </span>
                  <span className="pl-check-text">
                    <span className="pl-label">{f.title}</span>
                    {f.description && (
                      <span className="pl-hint" id={`${id}-desc`}>
                        {f.description}
                      </span>
                    )}
                  </span>
                </label>
                {err && (
                  <p className="pl-error" id={`${id}-err`} role="status">
                    <CircleAlert size={13} aria-hidden="true" />
                    {err}
                  </p>
                )}
              </div>
            );
          }
          return (
            <div className={`pl-field${err ? " has-error" : ""}`} key={f.key}>
              <label className="pl-label" htmlFor={id}>
                <span>{f.title}</span>
                {f.required && (
                  <span className="pl-required" title={ru ? "Обязательное поле" : "Required"}>
                    *
                  </span>
                )}
                {f.required && <span className="sr-only">{ru ? " (обязательное)" : " (required)"}</span>}
                {f.kind === "url" && <Link2 size={12} aria-hidden="true" className="pl-label-icon" />}
              </label>
              {f.kind === "enum" ? (
                <select id={id} className="pl-input pl-select" value={String(v ?? "")} aria-invalid={err ? true : undefined} aria-describedby={describedBy} onChange={(e) => setValue(f.key, e.target.value)}>
                  {(f.prop.enum ?? []).map((opt) => (
                    <option key={String(opt)} value={String(opt)}>
                      {String(opt)}
                    </option>
                  ))}
                </select>
              ) : f.kind === "unsupported" ? (
                <input id={id} className="pl-input" value={String(v ?? "")} readOnly disabled aria-describedby={describedBy} />
              ) : (
                <input
                  id={id}
                  className={`pl-input${f.kind === "url" ? " pl-input--url" : ""}${f.kind === "number" ? " pl-input--number" : ""}`}
                  type={f.kind === "number" ? "number" : f.kind === "url" ? "url" : "text"}
                  inputMode={f.kind === "number" ? "decimal" : f.kind === "url" ? "url" : undefined}
                  min={f.kind === "number" && typeof f.prop.minimum === "number" ? f.prop.minimum : undefined}
                  max={f.kind === "number" && typeof f.prop.maximum === "number" ? f.prop.maximum : undefined}
                  step={f.kind === "number" ? (f.prop.type === "integer" || (Array.isArray(f.prop.type) && f.prop.type.includes("integer")) ? 1 : "any") : undefined}
                  placeholder={f.kind === "url" ? "https://…" : undefined}
                  value={String(v ?? "")}
                  spellCheck={false}
                  autoComplete="off"
                  aria-required={f.required || undefined}
                  aria-invalid={err ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(e) => setValue(f.key, e.target.value)}
                />
              )}
              {f.description && (
                <p className="pl-hint" id={`${id}-desc`}>
                  {f.description}
                </p>
              )}
              {err && (
                <p className="pl-error" id={`${id}-err`} role="status">
                  <CircleAlert size={13} aria-hidden="true" />
                  {err}
                </p>
              )}
            </div>
          );
        })}

      <div className="pl-config-foot">
        <div className="pl-config-actions">
          <button type="submit" className="nx-btn nx-btn--solid nx-btn--sm pl-btn" data-row={40} disabled={invalid || !dirty}>
            <Save size={15} aria-hidden="true" />
            {ru ? "Сохранить локально" : "Save locally"}
          </button>
          <button type="button" className="nx-btn nx-btn--ghost nx-btn--sm pl-btn" data-row={40} disabled={!dirty && savedAt == null} onClick={reset}>
            <RotateCcw size={15} aria-hidden="true" />
            {ru ? "Сбросить" : "Reset"}
          </button>
        </div>
        <p className="pl-hint pl-save-hint">
          {ru ? "Только этот браузер. Серверное хранение конфигурации плагинов — позже." : "This browser only. Server-side plugin config storage is coming later."}
        </p>
        <p className={`pl-config-status${notice === "storage-error" ? " is-bad" : notice ? " is-ok" : ""}`} role="status" aria-live="polite">
          {notice === "saved" && (
            <>
              <Check size={14} aria-hidden="true" />
              {ru ? `Сохранено локально${savedAt ? " в " + formatTs(savedAt, ru) : ""}. На сервер не отправлено.` : `Saved locally${savedAt ? " at " + formatTs(savedAt, ru) : ""}. Not sent to the server.`}
            </>
          )}
          {notice === "reset" && (
            <>
              <RotateCcw size={14} aria-hidden="true" />
              {ru ? "Локальные значения сброшены к значениям по умолчанию." : "Local values were reset to defaults."}
            </>
          )}
          {notice === "storage-error" && (
            <>
              <CircleAlert size={14} aria-hidden="true" />
              {ru ? "Браузер не дал сохранить: localStorage недоступен (приватный режим?)." : "The browser refused to save: localStorage is unavailable (private mode?)."}
            </>
          )}
          {!notice && savedAt && !dirty && (
            <>
              <Check size={14} aria-hidden="true" />
              {ru ? `Локальная копия от ${formatWhen(savedAt, ru)}` : `Local copy from ${formatWhen(savedAt, ru)}`}
            </>
          )}
          {!notice && dirty && (
            <>
              <Info size={14} aria-hidden="true" />
              {ru ? (invalid ? "Исправьте поля с ошибками, чтобы сохранить." : "Есть несохранённые изменения.") : invalid ? "Fix the highlighted fields to save." : "There are unsaved changes."}
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function ConfigForm({ plugin, ru }: { plugin: PluginSummary; ru: boolean }) {
  const uid = useId();
  const fields = useMemo(() => schemaFields(plugin.configSchema, ru), [plugin.configSchema, ru]);
  const initial = useMemo(() => readPluginConfig(plugin.id, plugin.configSchema, ru), [plugin.id, plugin.configSchema, ru]);
  const [values, setValues] = useState<DraftValues>(initial.values);
  const [savedAt, setSavedAt] = useState<string | null>(initial.savedAt);
  const [touched, setTouched] = useState(false);
  const [notice, setNotice] = useState<"saved" | "reset" | "storage-error" | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    setValues(initial.values);
    setSavedAt(initial.savedAt);
    setErrors({});
    setTouched(false);
    setNotice(null);
  }, [initial]);

  const liveErrors = useMemo(() => validatePluginConfig(fields, values, ru), [fields, values, ru]);
  const dirty = JSON.stringify(fieldsToPayload(fields, values)) !== JSON.stringify(fieldsToPayload(fields, initial.values));

  if (fields.length === 0) {
    return (
      <p className="pl-muted">
        {ru
          ? "У плагина нет параметров конфигурации. Сохранение настроек на сервере появится позже — пока форма из configSchema хранит значения только в этом браузере."
          : "This plugin has no configuration fields. Server-side config storage comes later; the configSchema form keeps values in this browser only."}
      </p>
    );
  }

  const setValue = (key: string, next: unknown) => {
    setValues((old) => ({ ...old, [key]: next }));
    setTouched(true);
    setNotice(null);
  };

  const save = () => {
    setTouched(true);
    const errs = validatePluginConfig(fields, values, ru);
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    const now = new Date().toISOString();
    const payload = { version: 1, savedAt: now, values: fieldsToPayload(fields, values) };
    try {
      window.localStorage.setItem(pluginConfigKey(plugin.id), JSON.stringify(payload));
      setSavedAt(now);
      setNotice("saved");
    } catch {
      setNotice("storage-error");
    }
  };

  const reset = () => {
    try {
      window.localStorage.removeItem(pluginConfigKey(plugin.id));
    } catch {
      /* ignore */
    }
    setValues(defaultsFor(plugin.configSchema, ru));
    setSavedAt(null);
    setErrors({});
    setTouched(false);
    setNotice("reset");
  };

  const shownErrors = touched ? { ...liveErrors, ...errors } : liveErrors;
  const invalid = Object.keys(liveErrors).length > 0;

  // Контекст для чистого рендера формы (без хуков внутри рендера).
  ruRef.current = ru;

  return (
    <form
      className="pl-config"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <ConfigFormView
        fields={fields}
        values={values}
        setValue={setValue}
        shownErrors={shownErrors}
        invalid={invalid}
        dirty={dirty}
        uid={uid}
        pluginId={plugin.id}
        savedAt={savedAt}
        reset={reset}
        notice={notice}
      />
    </form>
  );
}

/* ─────────────────────────── Карточка плагина ─────────────────────────── */

function PluginDetailPanel({
  plugin,
  ru,
  onClose,
  onToggle,
  busy,
  onHealth,
  healthBusy,
}: {
  plugin: PluginSummary;
  ru: boolean;
  onClose: () => void;
  onToggle: (plugin: PluginSummary) => void;
  busy: boolean;
  onHealth: (plugin: PluginSummary) => void;
  healthBusy: boolean;
}) {
  const [detail, setDetail] = useState<PluginSummary | null>(null);
  const [logs, setLogs] = useState<PluginLogEntry[] | null>(null);
  const [logsCapacity, setLogsCapacity] = useState(200);
  const [logsState, setLogsState] = useState<"loading" | "ready" | "error">("loading");
  const [logsError, setLogsError] = useState<string>("");
  const reqRef = useRef(0);
  const logsReqRef = useRef(0);

  const loadLogs = useCallback(async () => {
    const req = ++logsReqRef.current;
    setLogsState("loading");
    setLogsError("");
    try {
      const data = await fetchPluginLogs(plugin.id);
      if (req !== logsReqRef.current) return;
      setLogs(data.entries);
      setLogsCapacity(data.capacity);
      setLogsState("ready");
    } catch (error) {
      if (req !== logsReqRef.current) return;
      setLogs([]);
      setLogsState("error");
      setLogsError(errorMessage(error, ru));
    }
  }, [plugin.id, ru]);

  // Детали манифеста и логи: загружаются при выборе плагина и после каждого действия над ним.
  useEffect(() => {
    const req = ++reqRef.current;
    setDetail(null);
    fetchPlugin(plugin.id)
      .then((d) => {
        if (req === reqRef.current) setDetail(d);
      })
      .catch(() => {
        /* детали необязательны: карточка работает и по summary из списка */
      });
    return () => {
      reqRef.current += 1;
    };
  }, [plugin.id, plugin.enabled, plugin.health, plugin.healthCheckedAt, plugin.state]);

  useEffect(() => {
    void loadLogs();
    return () => {
      logsReqRef.current += 1;
    };
  }, [loadLogs, plugin.enabled, plugin.health, plugin.healthCheckedAt, plugin.state]);

  const merged: PluginSummary = detail && detail.id === plugin.id ? { ...detail, ...plugin } : plugin;
  const title = merged.name;
  const description = localized(merged.description, ru);
  const hmeta = healthMeta(merged.health, ru);
  const levelLabel: Record<string, string> = { info: "INFO", warn: "WARN", error: "ERROR" };

  return (
    <aside className="pl-detail" id="plugin-detail" aria-labelledby="pl-detail-title">
      <div className="pl-detail-head">
        <div className="pl-detail-titlewrap">
          <span className="pl-eyebrow">{ru ? "Карточка плагина" : "Plugin card"}</span>
          <h2 className="pl-detail-title" id="pl-detail-title">
            {title}
          </h2>
          <div className="pl-detail-meta">
            <span className="pl-mono">v{merged.version}</span>
            <span className="pl-dot" aria-hidden="true" />
            <span className="pl-mono pl-faint pl-break">{merged.id}</span>
          </div>
        </div>
        <button type="button" className="pl-icon-btn" onClick={onClose} aria-label={ru ? "Закрыть карточку плагина" : "Close plugin card"} data-row={30}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="pl-detail-badges">
        <HealthBadge health={merged.health} ru={ru} />
        <StateBadge plugin={merged} ru={ru} />
        {merged.runtime && <span className="pl-chip pl-chip--quiet">{runtimeText(merged.runtime, ru)}</span>}
        {merged.kinds.map((kind) => (
          <span className="pl-chip" key={kind} title={kind}>
            {kindText(kind, ru)}
          </span>
        ))}
      </div>

      {description ? <p className="pl-description">{description}</p> : <p className="pl-muted">{ru ? "Автор не добавил описание." : "The author did not provide a description."}</p>}

      <div className="pl-actions">
        <button
          type="button"
          className={`nx-btn nx-btn--sm pl-btn ${merged.enabled ? "nx-btn--ghost" : "nx-btn--solid"}`}
          data-row={31}
          disabled={busy || (!merged.valid && !merged.enabled)}
          onClick={() => onToggle(merged)}
          aria-describedby={!merged.valid ? "pl-invalid-reason" : undefined}
        >
          {merged.enabled ? (ru ? "Отключить" : "Disable") : ru ? "Включить" : "Enable"}
        </button>
        <button type="button" className="nx-btn nx-btn--ghost nx-btn--sm pl-btn" data-row={31} disabled={!merged.valid || healthBusy} onClick={() => onHealth(merged)}>
          <HeartPulse size={15} aria-hidden="true" />
          {healthBusy ? (ru ? "Проверяем…" : "Checking…") : ru ? "Проверить состояние" : "Run health check"}
        </button>
      </div>

      {!merged.valid && (
        <div className="pl-callout pl-callout--bad" id="pl-invalid-reason" role="note">
          <ShieldAlert size={16} aria-hidden="true" />
          <div>
            <b>{ru ? "Плагин не прошёл проверку манифеста" : "The plugin failed manifest validation"}</b>
            <p>{merged.lastError || (ru ? "Манифест kadr.plugin.json невалиден." : "The kadr.plugin.json manifest is invalid.")}</p>
            <p className="pl-faint">{ru ? "Включить его нельзя, пока пакет не исправят. Он не участвует в поиске и не запускается." : "It cannot be enabled until the package is fixed. It takes no part in search and never runs."}</p>
          </div>
        </div>
      )}
      {merged.valid && merged.lastError && (
        <div className="pl-callout pl-callout--warn" role="note">
          <CircleAlert size={16} aria-hidden="true" />
          <div>
            <b>{ru ? "Последняя ошибка" : "Last error"}</b>
            <p>{merged.lastError}</p>
          </div>
        </div>
      )}

      <dl className="pl-facts">
        <div>
          <dt>{ru ? "Версия" : "Version"}</dt>
          <dd>
            <span className="pl-mono">{merged.version}</span>
            <span className="pl-faint">
              {" "}
              · {ru ? "API" : "API"} {merged.apiVersion || "—"}
              {merged.schemaVersion ? ` · schema v${merged.schemaVersion}` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>{ru ? "Состояние" : "Health"}</dt>
          <dd>
            {hmeta.label}
            {merged.healthCheckedAt && (
              <span className="pl-faint">
                {" "}
                · {ru ? "проверено " : "checked "}
                {formatWhen(merged.healthCheckedAt, ru)}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>{ru ? "Пакет" : "Package"}</dt>
          <dd>
            <span className="pl-mono">{merged.kinds.join(", ") || "—"}</span>
            {merged.capabilities && merged.capabilities.length > 0 && <span className="pl-faint"> · {merged.capabilities.join(", ")}</span>}
          </dd>
        </div>
        {merged.dir && (
          <div>
            <dt>{ru ? "Папка" : "Folder"}</dt>
            <dd className="pl-mono pl-break">{merged.dir}</dd>
          </div>
        )}
        {(merged.homepage || merged.license) && (
          <div>
            <dt>{ru ? "Ссылки" : "Links"}</dt>
            <dd className="pl-links">
              {merged.homepage && (
                <a className="pl-link" href={merged.homepage} target="_blank" rel="noopener noreferrer">
                  {merged.homepage.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              )}
              {merged.license && (
                <span className="pl-faint">
                  {ru ? "Лицензия" : "License"}: {merged.license}
                </span>
              )}
            </dd>
          </div>
        )}
        {merged.icon && /^https?:\/\//.test(merged.icon) && (
          <div>
            <dt>{ru ? "Иконка" : "Icon"}</dt>
            <dd>
              <img className="pl-icon-img" src={merged.icon} alt="" width={24} height={24} loading="lazy" />
            </dd>
          </div>
        )}
      </dl>

      <section className="pl-section" aria-labelledby="pl-perms-title">
        <h3 className="pl-subtitle" id="pl-perms-title">
          <span className="pl-sub-no" aria-hidden="true">
            01
          </span>
          <span>{ru ? "Разрешения" : "Permissions"}</span>
        </h3>
        <PermissionList plugin={merged} ru={ru} />
        <p className="pl-hint">{ru ? "Плагин получает только перечисленный доступ; сетевые запросы — лишь к разрешённым хостам." : "The plugin gets only the access listed above; network requests go to allow-listed hosts only."}</p>
      </section>

      <section className="pl-section" aria-labelledby="pl-config-title">
        <h3 className="pl-subtitle" id="pl-config-title">
          <span className="pl-sub-no" aria-hidden="true">
            02
          </span>
          <span>{ru ? "Конфигурация" : "Configuration"}</span>
        </h3>
        <ConfigForm plugin={merged} ru={ru} />
      </section>

      <section className="pl-section" aria-labelledby="pl-logs-title">
        <div className="pl-logs-head">
          <h3 className="pl-subtitle" id="pl-logs-title">
            <span className="pl-sub-no" aria-hidden="true">
              03
            </span>
            <span>{ru ? "Журнал плагина" : "Plugin log"}</span>
            {logsState === "ready" && (
              <span className="pl-count">
                {logs?.length ?? 0}/{logsCapacity}
              </span>
            )}
          </h3>
          <button type="button" className="pl-text-btn" onClick={() => void loadLogs()} data-row={32} disabled={logsState === "loading"}>
            <RefreshCw size={13} aria-hidden="true" className={logsState === "loading" ? "pl-spin" : undefined} />
            {ru ? "Обновить" : "Refresh"}
          </button>
        </div>
        <p className="pl-hint">{ru ? "Кольцевой буфер хоста, старые записи сверху. Секреты в логах вырезаны хостом." : "Host ring buffer, oldest first. Secrets are stripped from logs by the host."}</p>
        <div className="pl-logs" role="log" aria-label={ru ? "Журнал плагина" : "Plugin log"} aria-busy={logsState === "loading"}>
          {logsState === "loading" && (
            <div className="pl-logs-skel" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
          )}
          {logsState === "error" && (
            <div className="pl-logs-msg pl-logs-msg--error" role="alert">
              <CircleAlert size={15} aria-hidden="true" />
              <span>
                {ru ? "Не удалось загрузить журнал: " : "Could not load the log: "}
                {logsError}
              </span>
              <button type="button" className="pl-text-btn" onClick={() => void loadLogs()}>
                {ru ? "Повторить" : "Retry"}
              </button>
            </div>
          )}
          {logsState === "ready" && logs && logs.length === 0 && (
            <div className="pl-logs-msg">
              <Info size={15} aria-hidden="true" />
              <span>{ru ? "Журнал пуст: плагин ещё ничего не записывал." : "The log is empty: the plugin has not written anything yet."}</span>
            </div>
          )}
          {logsState === "ready" &&
            logs?.map((entry, index) => (
              <div className={`pl-log pl-log--${entry.level}`} key={index}>
                <time className="pl-log-ts" dateTime={entry.ts || undefined}>
                  {formatTs(entry.ts, ru) || "—"}
                </time>
                <span className="pl-log-level">{levelLabel[entry.level] || entry.level.toUpperCase()}</span>
                <span className="pl-log-msg">{entry.message}</span>
              </div>
            ))}
        </div>
      </section>
    </aside>
  );
}

/* ─────────────────────────── Экран «Плагины» ─────────────────────────── */

type FilterKey = "all" | "enabled" | "disabled" | "invalid";

const ruRef: { current: boolean } = { current: true };

function pluralRu(n: number, forms: [string, string, string]): string {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return forms[0];
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
  return forms[2];
}

function statusTone(plugin: PluginSummary): "ok" | "idle" | "bad" | "warn" {
  if (!plugin.valid || plugin.state === "invalid") return "bad";
  if (plugin.state === "quarantined") return "warn";
  if (!plugin.enabled) return "idle";
  if (plugin.health === "down" || plugin.health === "degraded") return "warn";
  return "ok";
}

export function PluginsView({ ru }: { ru: boolean }) {
  const t = (en: string, ruText: string) => (ru ? ruText : en);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<PluginsApiError | Error | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [scannedAt, setScannedAt] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [healthId, setHealthId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string>("");
  const [rescanning, setRescanning] = useState(false);
  const [rescanNotice, setRescanNotice] = useState<string>("");
  const [rescanError, setRescanError] = useState<string>("");
  const [installUrl, setInstallUrl] = useState("");
  const loadReq = useRef(0);
  const detailRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const req = ++loadReq.current;
    setState("loading");
    setError(null);
    try {
      const data = await fetchPlugins();
      if (req !== loadReq.current) return;
      setPlugins(data.plugins);
      setScannedAt(data.scannedAt);
      setState("ready");
    } catch (e) {
      if (req !== loadReq.current) return;
      setError(e instanceof Error ? e : new Error(String(e)));
      setState("error");
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      loadReq.current += 1;
    };
  }, [load]);

  const selected = useMemo(() => plugins.find((p) => p.id === selectedId) || null, [plugins, selectedId]);

  const counts = useMemo(() => {
    const c = { all: plugins.length, enabled: 0, disabled: 0, invalid: 0 };
    for (const p of plugins) {
      if (!p.valid) c.invalid += 1;
      if (p.enabled) c.enabled += 1;
      else c.disabled += 1;
    }
    return c;
  }, [plugins]);

  const visible = useMemo(() => {
    const list = plugins.filter((p) => {
      if (filter === "enabled") return p.enabled;
      if (filter === "disabled") return !p.enabled;
      if (filter === "invalid") return !p.valid;
      return true;
    });
    // Сначала рабочие включённые, затем выключенные, затем проблемные; внутри — по имени.
    const rank = (p: PluginSummary) => (!p.valid ? 3 : p.enabled ? (p.health === "ok" ? 0 : 1) : 2);
    return list.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, ru ? "ru" : "en"));
  }, [plugins, filter, ru]);

  const replacePlugin = (next: PluginSummary) => {
    setPlugins((old) => old.map((p) => (p.id === next.id ? next : p)));
  };

  const select = (id: string) => {
    setSelectedId(id);
    setActionError("");
  };

  const toggle = async (plugin: PluginSummary) => {
    if (busyId) return;
    setBusyId(plugin.id);
    setActionError("");
    try {
      const res = await setPluginEnabled(plugin.id, !plugin.enabled);
      if (res.plugin) replacePlugin(res.plugin);
      else setPlugins((old) => old.map((p) => (p.id === plugin.id ? { ...p, enabled: !plugin.enabled, state: !plugin.enabled ? "enabled" : "disabled" } : p)));
      setSelectedId(plugin.id);
    } catch (e) {
      const code = isPluginsApiError(e) ? e.code : "";
      setActionError(
        code === "invalid_plugin"
          ? t(
              `“${plugin.name}” cannot be enabled: ${isPluginsApiError(e) && e.reason ? e.reason : "invalid manifest"}`,
              `«${plugin.name}» нельзя включить: ${isPluginsApiError(e) && e.reason ? e.reason : "невалидный манифест"}`,
            )
          : t(`Could not change “${plugin.name}”: `, `Не удалось изменить «${plugin.name}»: `) + errorMessage(e, ru),
      );
    } finally {
      setBusyId(null);
    }
  };

  const runHealth = async (plugin: PluginSummary) => {
    if (healthId) return;
    setHealthId(plugin.id);
    setActionError("");
    try {
      const res = await checkPluginHealth(plugin.id);
      setPlugins((old) =>
        old.map((p) => (p.id === plugin.id ? { ...p, health: res.health ?? p.health, healthCheckedAt: res.checkedAt ?? new Date().toISOString() } : p)),
      );
    } catch (e) {
      setActionError(t("Health check failed: ", "Проверка состояния не удалась: ") + errorMessage(e, ru));
    } finally {
      setHealthId(null);
    }
  };

  const rescan = async () => {
    if (rescanning) return;
    setRescanning(true);
    setRescanNotice("");
    setRescanError("");
    try {
      const report = await rescanPlugins();
      setPlugins(report.plugins);
      setScannedAt(report.scannedAt);
      setState("ready");
      const addedNames = report.added.map((id) => report.plugins.find((p) => p.id === id)?.name || id);
      const parts = [
        t(`total ${report.total}`, `всего ${report.total}`),
        t(`added ${report.added.length}${addedNames.length ? ": " + addedNames.join(", ") : ""}`, `добавлено ${report.added.length}${addedNames.length ? ": " + addedNames.join(", ") : ""}`),
        t(`changed ${report.changed.length}`, `изменено ${report.changed.length}`),
        t(`removed ${report.removed.length}`, `удалено ${report.removed.length}`),
      ];
      setRescanNotice(t("Rescanned: ", "Пересканировано: ") + parts.join(" · "));
      if (selectedId && !report.plugins.some((p) => p.id === selectedId)) setSelectedId(null);
    } catch (e) {
      setRescanError(t("Could not rescan plugins: ", "Не удалось пересканировать плагины: ") + errorMessage(e, ru));
    } finally {
      setRescanning(false);
    }
  };

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (!target.closest(".pl-item")) return;
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(".pl-item-open"));
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" && at >= 0) {
      e.preventDefault();
      e.stopPropagation();
      items[Math.min(items.length - 1, at + 1)]?.focus();
    } else if (e.key === "ArrowUp" && at >= 0) {
      e.preventDefault();
      e.stopPropagation();
      if (at > 0) items[at - 1]?.focus();
    }
  };

  const providerCount = plugins.filter((p) => p.enabled && p.kinds.includes("source-provider")).length;
  const counterText = ru
    ? `${plugins.length} ${pluralRu(plugins.length, ["плагин", "плагина", "плагинов"])} · ${providerCount} ${pluralRu(providerCount, ["источник", "источника", "источников"])}`
    : `${plugins.length} ${plugins.length === 1 ? "plugin" : "plugins"} · ${providerCount} ${providerCount === 1 ? "source" : "sources"}`;
  const installTitle = t("Install from URL", "Установка из URL");
  const diagTitle = t("Playback diagnostics", "Диагностика воспроизведения");

  return (
    <section className="plugins-view" aria-labelledby="plugins-title">
      <header className="pl-head">
        <div className="pl-head-main">
          <span className="pl-eyebrow">{t("Sources · KADR", "Источники · KADR")}</span>
          <h1 className="pl-title" id="plugins-title">
            {t("Plugins", "Плагины")}
          </h1>
          <p className="pl-lead">
            {t(
              "Installed plugins extend KADR: online sources for title pages, metadata, subtitles. They live in the local plugins folder and are scanned automatically on start.",
              "Установленные плагины расширяют KADR: онлайн-источники для карточек тайтлов, метаданные, субтитры. Они лежат в локальной папке plugins и находятся автоматически при запуске.",
            )}
          </p>
        </div>
        <div className="pl-head-side">
          <div className="pl-counter" role="status" aria-live="polite">
            <span className="pl-counter-label">{t("Extensions desk", "Доска расширений")}</span>
            <span className="pl-counter-text">
              {state === "ready" ? counterText : state === "error" ? t("No connection", "Нет связи") : t("Scanning…", "Сканируем…")}
            </span>
            <button type="button" id="pluginsRescan" className="nx-btn nx-btn--ghost nx-btn--sm pl-btn pl-rescan" data-row={1} onClick={() => void rescan()} disabled={rescanning || state === "loading"} aria-busy={rescanning}>
              <RefreshCw size={15} aria-hidden="true" className={rescanning ? "pl-spin" : undefined} />
              {rescanning ? t("Rescanning…", "Пересканируем…") : t("Rescan", "Пересканировать")}
            </button>
          </div>
        </div>
      </header>

      <div className="pl-status" role="status" aria-live="polite">
        {rescanNotice && (
          <span className="pl-note pl-note--ok">
            <Check size={14} aria-hidden="true" />
            {rescanNotice}
          </span>
        )}
        {rescanError && (
          <span className="pl-note pl-note--bad" role="alert">
            <CircleAlert size={14} aria-hidden="true" />
            {rescanError}
          </span>
        )}
        {actionError && (
          <span className="pl-note pl-note--bad" role="alert">
            <CircleAlert size={14} aria-hidden="true" />
            {actionError}
          </span>
        )}
      </div>

      {state === "loading" && (
        <div className="pl-skel-list" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div className="pl-skel" key={i}>
              <span className="pl-skel-line pl-skel-line--title" />
              <span className="pl-skel-line" />
              <span className="pl-skel-line pl-skel-line--short" />
            </div>
          ))}
        </div>
      )}
      {state === "loading" && (
        <span className="sr-only" role="status">
          {t("Loading plugins…", "Загружаем плагины…")}
        </span>
      )}

      {state === "error" && error && (
        <div className="empty-panel pl-empty" role="alert">
          <span className="pl-eyebrow">{t("Directories", "Каталоги")}</span>
          <h2>{isPluginsApiError(error) && error.kind === "offline" ? t("The local server is unreachable", "Нет связи с локальным сервером") : t("Could not load plugins", "Не удалось загрузить плагины")}</h2>
          <p>
            {isPluginsApiError(error) && error.status === 404
              ? t(
                  "This KADR build has no plugins API yet (GET /api/plugins returned 404). The screen will work as soon as the server part is wired up.",
                  "В этой сборке KADR ещё нет API плагинов (GET /api/plugins вернул 404). Раздел заработает, как только серверная часть будет подключена.",
                )
              : errorMessage(error, ru)}
          </p>
          <button type="button" className="nx-btn nx-btn--solid nx-btn--sm pl-btn" onClick={() => void load()} data-row={1}>
            <RefreshCw size={15} aria-hidden="true" />
            {t("Try again", "Повторить")}
          </button>
        </div>
      )}

      {state === "ready" && (
        <>
          {plugins.length === 0 ? (
            <div className="empty-panel pl-empty">
              <span className="pl-eyebrow">{t("No plugins yet", "Пока пусто")}</span>
              <h2>{t("No plugins are installed", "Плагины не установлены")}</h2>
              <p>
                {t(
                  "Put a folder with a kadr.plugin.json manifest into plugins/ next to the KADR library and press “Rescan”. Enabled providers will show up as online sources on title pages.",
                  "Положите папку с манифестом kadr.plugin.json в plugins/ рядом с кинотекой KADR и нажмите «Пересканировать». Включённые провайдеры проявятся как онлайн-источники в карточках тайтлов.",
                )}
              </p>
              <button type="button" className="nx-btn nx-btn--solid nx-btn--sm pl-btn" onClick={() => void rescan()} disabled={rescanning}>
                <RefreshCw size={15} aria-hidden="true" />
                {t("Rescan", "Пересканировать")}
              </button>
            </div>
          ) : (
            <section className="pl-group pl-group--online" aria-labelledby="pl-g-online">
              <div className="pl-group-head">
                <span className="pl-group-no" aria-hidden="true">
                  01
                </span>
                <h2 className="pl-group-title" id="pl-g-online">
                  {t("Online sources", "Онлайн-источники")}
                </h2>
                <span className="pl-group-count">
                  {providerCount} {t("on", "вкл.")} / {plugins.filter((p) => p.kinds.includes("source-provider")).length}
                </span>
              </div>

              <div className="pl-filters" role="group" aria-label={t("Filter plugins", "Фильтр плагинов")}>
                {(
                  [
                    ["all", t("All", "Все"), counts.all],
                    ["enabled", t("Enabled", "Включённые"), counts.enabled],
                    ["disabled", t("Disabled", "Отключённые"), counts.disabled],
                    ["invalid", t("Invalid", "С ошибкой"), counts.invalid],
                  ] as [FilterKey, string, number][]
                ).map(([key, label, count]) => (
                  <button key={key} type="button" className={`pl-filter${filter === key ? " is-active" : ""}`} aria-pressed={filter === key} data-row={2} onClick={() => setFilter(key)}>
                    <span className="pl-filter-label">{label}</span>
                    <span className="pl-filter-count">{count}</span>
                  </button>
                ))}
                <span className="pl-scan-at">
                  {scannedAt
                    ? t(`Scanned ${formatWhen(scannedAt, ru)}`, `Скан: ${formatWhen(scannedAt, ru)}`)
                    : ""}
                </span>
              </div>

              {visible.length === 0 ? (
                <div className="pl-list-empty">
                  <p className="pl-muted">
                    {filter === "enabled"
                      ? t("No plugins are enabled.", "Нет включённых плагинов.")
                      : filter === "disabled"
                        ? t("Every plugin is enabled.", "Все плагины включены.")
                        : t("No plugins match this filter.", "Под этот фильтр плагинов нет.")}
                  </p>
                </div>
              ) : (
                <div className={`pl-layout${selected ? " has-detail" : ""}`}>
                  <div className="pl-list" role="list" aria-label={t("Installed plugins", "Установленные плагины")} aria-busy={rescanning} onKeyDown={onListKeyDown}>
                    {visible.map((plugin, index) => {
                      const active = plugin.id === selectedId;
                      const desc = localized(plugin.description, ru);
                      const hmeta = healthMeta(plugin.health, ru);
                      const smeta = stateMeta(plugin, ru);
                      const tone = statusTone(plugin);
                      return (
                        <article
                          key={plugin.id}
                          role="listitem"
                          className={`pl-item pl-item--${tone}${active ? " is-active" : ""}${!plugin.valid ? " is-invalid" : ""}${!plugin.enabled ? " is-off" : ""}`}
                          data-row={3 + index * 2}
                          aria-current={active ? "true" : undefined}
                        >
                          <span className="pl-item-mark" aria-hidden="true" />
                          <div className="pl-item-main">
                            <div className="pl-item-top">
                              <h3 className="pl-item-name">
                                <button
                                  type="button"
                                  className="pl-item-open"
                                  data-row={3 + index * 2}
                                  aria-expanded={active}
                                  aria-controls="plugin-detail"
                                  title={t(`Open details: ${plugin.name}`, `Открыть карточку: ${plugin.name}`)}
                                  onClick={() => select(plugin.id)}
                                >
                                  <Puzzle size={17} aria-hidden="true" />
                                  <span>{plugin.name}</span>
                                </button>
                              </h3>
                              <span className="pl-eyebrow pl-eyebrow--small">{kindText(plugin.kinds[0] || "extension", ru)}</span>
                              <span className="pl-version pl-mono" title={t("Version", "Версия")}>
                                v{plugin.version}
                              </span>
                            </div>
                            <div className="pl-item-meta">
                              <span className={`pl-state pl-state--${smeta.tone}`}>
                                <span className="pl-state-dot" aria-hidden="true" />
                                {smeta.label}
                              </span>
                              <span className={`pl-badge pl-badge--${hmeta.tone}`} data-health={plugin.health} title={t("Health-check", "Проверка состояния")}>
                                <span className="pl-badge-dot" aria-hidden="true" />
                                {t("Health", "Здоровье")}: {hmeta.label}
                              </span>
                              {plugin.kinds.slice(1).map((kind) => (
                                <span className="pl-chip" key={kind} title={kind}>
                                  {kindText(kind, ru)}
                                </span>
                              ))}
                            </div>
                            {desc && <p className="pl-item-desc">{desc}</p>}
                            <div className="pl-item-perms">
                              {plugin.permissions && typeof plugin.permissions === "object" ? (
                                <PermissionList plugin={plugin} ru={ru} />
                              ) : (
                                <span className="pl-faint pl-small">{t("No permissions requested", "Разрешения не запрашиваются")}</span>
                              )}
                            </div>
                            {!plugin.valid && plugin.lastError && (
                              <p className="pl-item-error">
                                <ShieldAlert size={14} aria-hidden="true" />
                                <span>{plugin.lastError}</span>
                              </p>
                            )}
                          </div>
                          <div className="pl-item-side">
                            <button
                              type="button"
                              className={`pl-toggle${plugin.enabled ? " is-on" : ""}`}
                              data-row={4 + index * 2}
                              role="switch"
                              aria-checked={plugin.enabled}
                              aria-label={plugin.enabled ? t(`Disable ${plugin.name}`, `Отключить «${plugin.name}»`) : t(`Enable ${plugin.name}`, `Включить «${plugin.name}»`)}
                              disabled={busyId === plugin.id || (!plugin.valid && !plugin.enabled)}
                              aria-busy={busyId === plugin.id}
                              title={!plugin.valid ? t("Invalid plugins cannot be enabled", "Невалидный плагин нельзя включить") : plugin.enabled ? t("Disable", "Отключить") : t("Enable", "Включить")}
                              onClick={() => void toggle(plugin)}
                            >
                              <span className="pl-toggle-track" aria-hidden="true">
                                <span className="pl-toggle-thumb" />
                              </span>
                              <span className="pl-toggle-text">{busyId === plugin.id ? t("Saving…", "Сохраняем…") : plugin.enabled ? t("On", "Вкл") : t("Off", "Выкл")}</span>
                            </button>
                            <button type="button" className="pl-more" data-row={4 + index * 2} onClick={() => select(plugin.id)} aria-expanded={active} aria-controls="plugin-detail" tabIndex={-1}>
                              {t("Details", "Подробнее")}
                              <span aria-hidden="true">→</span>
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>

                  {selected && (
                    <div className="pl-detail-col" ref={detailRef}>
                      <PluginDetailPanel
                        plugin={selected}
                        ru={ru}
                        onClose={() => setSelectedId(null)}
                        onToggle={(p) => void toggle(p)}
                        busy={busyId === selected.id}
                        onHealth={(p) => void runHealth(p)}
                        healthBusy={healthId === selected.id}
                      />
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          <div className="pl-sections" aria-label={t("Install and diagnostics", "Установка и диагностика")}>
            <section className="pl-card pl-install" aria-labelledby="pl-g-tools">
              <div className="pl-group-head">
                <span className="pl-group-no" aria-hidden="true">
                  02
                </span>
                <h2 className="pl-group-title" id="pl-g-tools">
                  {t("Tools", "Инструменты")}
                </h2>
                <span className="pl-group-count">{t("Install and diagnostics", "Установка и диагностика")}</span>
              </div>
              <div className="pl-card-head">
                <span className="pl-card-icon" aria-hidden="true">
                  <Download size={18} />
                </span>
                <div className="pl-card-text">
                  <h3 className="pl-card-title">
                    <span>{installTitle}</span>
                    <span className="pl-soon">{t("coming in v1", "будет в v1")}</span>
                  </h3>
                  <p className="pl-muted pl-small">
                    {t(
                      "Registry install with signature and hash verification. Until then plugins are installed as folders in plugins/ and picked up by Rescan.",
                      "Установка из реестра с проверкой подписи и хэша. Пока плагины ставятся папкой в plugins/ и подхватываются кнопкой «Пересканировать».",
                    )}
                  </p>
                </div>
              </div>
              <div className="pl-install-row">
                <label className="sr-only" htmlFor="pl-install-url">
                  {t("Plugin URL", "Адрес плагина")}
                </label>
                <input
                  id="pl-install-url"
                  className="pl-input pl-install-input"
                  type="url"
                  inputMode="url"
                  placeholder="https://registry.example.org/plugins/<id>-<version>.zip"
                  value={installUrl}
                  onChange={(e) => setInstallUrl(e.target.value)}
                  disabled
                  aria-describedby="pl-install-note"
                />
                <button type="button" className="nx-btn nx-btn--ghost nx-btn--sm pl-btn" disabled aria-describedby="pl-install-note">
                  <Download size={15} aria-hidden="true" />
                  {t("Install", "Установить")}
                </button>
              </div>
              <p className="pl-hint" id="pl-install-note">
                {t(
                  "Disabled on purpose: installation from URL arrives in v1 together with the signed registry.",
                  "Неактивно намеренно: установка из URL появится в v1 вместе с подписанным реестром.",
                )}
              </p>
            </section>

            <section className="pl-card pl-diag-card" aria-labelledby="pl-g-diag">
              <div className="pl-card-head">
                <span className="pl-card-icon" aria-hidden="true">
                  <Activity size={18} />
                </span>
                <div className="pl-card-text">
                  <h3 className="pl-card-title" id="pl-g-diag">
                    <span>{diagTitle}</span>
                    <span className="pl-soon">{t("coming in F1", "будет в F1")}</span>
                  </h3>
                  <p className="pl-muted pl-small">
                    {t(
                      "Where online playback is checked: provider, candidate, current level, buffer, bandwidth estimate and switch history. Local-only, nothing is sent anywhere.",
                      "Здесь будет видно, как идёт онлайн-воспроизведение: провайдер, кандидат, текущий уровень, буфер, оценка скорости и история переключений. Данные остаются на этом компьютере.",
                    )}
                  </p>
                </div>
              </div>
              <ul className="pl-diag-list" aria-hidden="true">
                {[
                  [t("Provider & candidate", "Провайдер и кандидат"), "—"],
                  [t("Current level / ABR", "Текущий уровень / ABR"), "—"],
                  [t("Buffer ahead", "Буфер вперёд"), "—"],
                  [t("Bandwidth estimate", "Оценка скорости"), "—"],
                  [t("TTFF, rebuffer, switches", "TTFF, ребуферы, переключения"), "—"],
                ].map(([label, value]) => (
                  <li key={label}>
                    <span>{label}</span>
                    <span className="pl-mono pl-faint">{value}</span>
                  </li>
                ))}
              </ul>
              <p className="pl-hint">
                {t(
                  "Metrics are collected by the source engine into data/playback-metrics.json and shown here once online playback lands.",
                  "Метрики собирает движок источников в data/playback-metrics.json; раздел оживёт вместе с онлайн-воспроизведением.",
                )}
              </p>
            </section>
          </div>
        </>
      )}
    </section>
  );
}
