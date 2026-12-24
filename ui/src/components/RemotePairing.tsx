import { useCallback, useEffect, useRef, useState } from "react";
import { X, Smartphone, RefreshCw, LoaderCircle, Check, Copy, WifiOff } from "lucide-react";
import {
  remoteRevokeAll,
  remoteRevokeDevice,
  remoteStartPairing,
  remoteStatus,
  type RemoteStatus,
} from "../remote";

type Props = {
  t: (en: string, ru: string) => string;
  onClose: () => void;
  /** Reports the backend's `enabled` flag upward (lets App stop polling the bridge when it flips). */
  onEnabled?: (enabled: boolean) => void;
};

const pad2 = (n: number) => String(Math.max(0, n)).padStart(2, "0");

/** "482913" → "482 913": easier to read out loud across the room. */
function prettyCode(code: string): string {
  return code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : code;
}

function deviceLabel(name: string): string {
  // Scanners sometimes send a UA string; keep the first readable token.
  const clean = (name || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > 34 ? clean.slice(0, 33) + "…" : clean || "—";
}

/**
 * «Пульт» — pairing and device list for the LAN remote (task-37).
 * The phone page itself is served by the backend; this card only shows what the
 * user needs on the big screen: the address, a one-time six-digit code, and the
 * paired devices with a revoke control. All calls are loopback-only.
 */
export function RemotePairing({ t, onClose, onEnabled }: Props) {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<"" | "pairing" | "revoke" | "revokeAll">("");
  const [code, setCode] = useState<{ code: string; left: number; startedAt: number } | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"" | "url" | "code">("");
  const panelRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);

  const refresh = useCallback(async () => {
    const next = await remoteStatus();
    if (!aliveRef.current) return;
    if (next) {
      setStatus(next);
      setLoadFailed(false);
      setError("");
      onEnabled?.(Boolean(next.enabled));
    } else {
      setLoadFailed(true);
    }
  }, [onEnabled]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 2500);
    return () => {
      aliveRef.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  // Count the code down locally; when it reaches zero the next status poll clears the pairing.
  useEffect(() => {
    if (!code) return;
    const timer = window.setInterval(() => {
      setCode((cur) => {
        if (!cur) return cur;
        if (cur.left <= 1) return null;
        return { ...cur, left: cur.left - 1 };
      });
    }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code?.code]);

  // Initial focus: the panel first (it exists on the very first frame), then — as soon as the
  // server answers and the primary action renders — the primary action takes focus, provided
  // the user hasn't already moved to something else.
  useEffect(() => {
    const id = requestAnimationFrame(() => panelRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const active = document.activeElement;
    if (active && active !== panel && active !== document.body && panel.contains(active)) return;
    const first = panel.querySelector<HTMLElement>(".remote-pair .btn");
    if (first) first.focus();
  }, [status, code]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"),
      ).filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = at + (e.shiftKey ? -1 : 1);
      (next < 0 ? items[items.length - 1] : next >= items.length ? items[0] : items[next]).focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const enabled = Boolean(status?.enabled);
  const devices = status?.devices ?? [];

  // A pairing started here may have expired server-side: trust the server — but ignore a status
  // response that was already in flight when this code was just created (it predates the pairing).
  useEffect(() => {
    if (code && status && !status.pairing?.active && Date.now() - code.startedAt > 1200) setCode(null);
  }, [status, code]);

  const startPairing = async () => {
    if (busy) return;
    setBusy("pairing");
    setError("");
    const res = await remoteStartPairing();
    setBusy("");
    if (res.status === 200 && res.data?.code) {
      setCode({ code: res.data.code, left: Math.max(1, Number(res.data.expires_in) || 120), startedAt: Date.now() });
      void refresh();
      return;
    }
    if (res.status === 409) {
      setError(t("All device slots are taken. Unlink a device below, then try again.", "Все слоты для устройств заняты. Отвяжите устройство в списке ниже и попробуйте снова."));
    } else if (res.status === 503) {
      setError(t("Remote is switched off on the server.", "Пульт выключен на сервере."));
    } else {
      setError(res.data?.error ? String(res.data.error) : t("Could not create a code. Try again.", "Не удалось создать код. Попробуйте ещё раз."));
    }
    void refresh();
  };

  const revoke = async (id: string) => {
    if (busy) return;
    setBusy("revoke");
    setError("");
    const res = await remoteRevokeDevice(id);
    setBusy("");
    if (res.status !== 200) setError(t("Could not unlink the device.", "Не удалось отвязать устройство."));
    void refresh();
  };

  const revokeAll = async () => {
    if (busy) return;
    setBusy("revokeAll");
    setError("");
    const res = await remoteRevokeAll();
    setBusy("");
    if (res.status !== 200) setError(t("Could not unlink the devices.", "Не удалось отвязать устройства."));
    void refresh();
  };

  const copy = (text: string, kind: "url" | "code") => {
    // navigator.clipboard exists only in secure contexts (http://localhost is one); stay quiet otherwise.
    const done = () => {
      setCopied(kind);
      window.setTimeout(() => setCopied(""), 1400);
    };
    try {
      const pending = navigator.clipboard?.writeText(text);
      if (pending) void pending.then(done).catch(() => {});
    } catch {}
  };

  return (
    <div className="remote-layer" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="remote-panel" ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="remote-title" aria-describedby="remote-desc">
        <div className="remote-top">
          <span className="remote-kicker">{t("Living room", "Гостиная")}</span>
          <button type="button" className="remote-close" onClick={onClose} aria-label={t("Close", "Закрыть")}>
            <X aria-hidden="true" />
          </button>
        </div>
        <h2 className="remote-title" id="remote-title">
          <Smartphone size={22} aria-hidden="true" />
          {t("Remote on your phone", "Пульт в телефоне")}
        </h2>
        <p className="remote-desc" id="remote-desc">
          {t(
            "Open the address below on a phone connected to the same home network, enter the six-digit code — and control playback without walking back to the computer.",
            "Откройте адрес ниже на телефоне в той же домашней сети, введите шестизначный код — и управляйте просмотром, не подходя к компьютеру.",
          )}
        </p>

        {status === null && !loadFailed && (
          <p className="remote-note" role="status"><LoaderCircle className="remote-spin" size={15} aria-hidden="true" /> {t("Checking…", "Проверяем…")}</p>
        )}

        {loadFailed && status === null && (
          <div className="remote-off" role="alert">
            <WifiOff size={18} aria-hidden="true" />
            <div>
              <b>{t("The local server is not answering", "Локальный сервер не отвечает")}</b>
              <p>{t("Check that KADR is running, then try again.", "Проверьте, что KADR запущен, и попробуйте ещё раз.")}</p>
            </div>
          </div>
        )}

        {status && !enabled && (
          <div className="remote-off" role="note">
            <WifiOff size={18} aria-hidden="true" />
            <div>
              <b>{t("Remote is off", "Пульт выключен")}</b>
              <p>
                {t(
                  "This is the default: KADR opens no network port unless you ask. To use the phone remote, restart the server with the environment variable SC_REMOTE_ENABLED=1. All data stays on this computer; the phone only receives playback controls.",
                  "Так и должно быть по умолчанию: KADR не открывает сетевых портов без вашего согласия. Чтобы включить пульт, перезапустите сервер с переменной окружения SC_REMOTE_ENABLED=1. Данные остаются на этом компьютере — телефон получает только управление воспроизведением.",
                )}
              </p>
              <code className="remote-env">SC_REMOTE_ENABLED=1</code>
            </div>
          </div>
        )}

        {status && enabled && (
          <>
            <section className="remote-address" aria-labelledby="remote-addr-label">
              <span className="remote-label" id="remote-addr-label">{t("Address for the phone", "Адрес для телефона")}</span>
              <div className="remote-url-row">
                <code className="remote-url">{status.pair_url || t("The network address is unavailable — check the Wi-Fi connection.", "Сетевой адрес не определён — проверьте подключение к Wi-Fi.")}</code>
                {status.pair_url && (
                  <button type="button" className="remote-copy" onClick={() => copy(status.pair_url || "", "url")} aria-label={t("Copy address", "Скопировать адрес")}>
                    {copied === "url" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                    {copied === "url" ? t("Copied", "Готово") : t("Copy", "Копировать")}
                  </button>
                )}
              </div>
              {status.lan_url === false && (
                <p className="remote-hint">
                  {t(
                    "The remote listens on the local machine only right now, so a phone cannot reach this address.",
                    "Сейчас пульт слушает только этот компьютер, поэтому с телефона адрес недоступен.",
                  )}
                </p>
              )}
            </section>

            <section className="remote-pair" aria-labelledby="remote-pair-label">
              <span className="remote-label" id="remote-pair-label">{t("Pairing code", "Код привязки")}</span>
              {code ? (
                <>
                  <div className="remote-code-row">
                    <div className="remote-code" role="status" aria-live="polite" aria-label={t(`Pairing code ${code.code.split("").join(" ")}`, `Код привязки ${code.code.split("").join(" ")}`)}>
                      {prettyCode(code.code)}
                    </div>
                    <div className="remote-code-side">
                      <span className="remote-code-time" aria-live="off">
                        {t("Valid for", "Действует")} <b>{Math.floor(code.left / 60)}:{pad2(code.left % 60)}</b>
                      </span>
                      <button type="button" className="remote-copy" onClick={() => copy(code.code, "code")} aria-label={t("Copy code", "Скопировать код")}>
                        {copied === "code" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        {copied === "code" ? t("Copied", "Готово") : t("Copy code", "Копировать код")}
                      </button>
                    </div>
                  </div>
                  <p className="remote-hint">
                    {t(
                      "Enter this code on the phone page. It works once and only in the next two minutes.",
                      "Введите этот код на странице пульта. Он действует один раз и только ближайшие две минуты.",
                    )}
                  </p>
                </>
              ) : (
                <div className="remote-pair-cta">
                  <p className="remote-hint remote-hint-first">
                    {status.pairing?.active
                      ? t("A code is already on screen. Show it again to get a fresh one.", "Код уже создан. Покажите его снова, чтобы получить новый.")
                      : t("One-time code: the phone needs it to link to this computer.", "Одноразовый код: по нему телефон привяжется к этому компьютеру.")}
                  </p>
                  <button ref={primaryRef} type="button" className="btn btn-primary btn-lg" onClick={() => void startPairing()} disabled={busy === "pairing" || devices.length >= (status.max_devices ?? 5)}>
                    {busy === "pairing" ? <LoaderCircle className="remote-spin" size={17} aria-hidden="true" /> : <Smartphone size={17} aria-hidden="true" />}
                    {busy === "pairing" ? t("Creating…", "Создаём…") : t("Show code", "Показать код")}
                  </button>
                </div>
              )}
            </section>

            <section className="remote-devices" aria-labelledby="remote-dev-label">
              <div className="remote-dev-head">
                <span className="remote-label" id="remote-dev-label">
                  {t("Linked phones", "Привязанные телефоны")} · {devices.length}{(status.max_devices ?? 5) ? " / " + (status.max_devices ?? 5) : ""}
                </span>
                {devices.length > 1 && (
                  <button type="button" className="remote-unlink-all" onClick={() => void revokeAll()} disabled={busy !== ""}>
                    {t("Unlink all", "Отвязать все")}
                  </button>
                )}
              </div>
              {devices.length === 0 ? (
                <p className="remote-hint">{t("No phones yet.", "Пока ни одного телефона.")}</p>
              ) : (
                <ul className="remote-dev-list">
                  {devices.map((d) => (
                    <li key={d.id} className="remote-dev">
                      <span className="remote-dev-name">{deviceLabel(d.name)}</span>
                      <button type="button" className="remote-unlink" onClick={() => void revoke(d.id)} disabled={busy !== ""} aria-label={t(`Unlink ${d.name}`, `Отвязать ${d.name}`)}>
                        {t("Unlink", "Отвязать")}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="remote-foot">
              <span className="remote-privacy">
                {t(
                  "Only playback controls travel over the home network — never the catalogue or files. The list lives in the server's memory and resets on restart.",
                  "По домашней сети идут только команды воспроизведения — без каталога и файлов. Список хранится в памяти сервера и сбрасывается при перезапуске.",
                )}
              </span>
              <button type="button" className="remote-refresh" onClick={() => { void refresh(); }} aria-label={t("Refresh list", "Обновить список")}>
                <RefreshCw size={15} aria-hidden="true" />
                {t("Refresh", "Обновить")}
              </button>
            </div>
          </>
        )}

        {error && (
          <p className="remote-error" role="alert">{error}</p>
        )}
      </div>
    </div>
  );
}
