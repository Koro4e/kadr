import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  Check,
  Copy,
  LoaderCircle,
  MonitorSmartphone,
  RefreshCw,
  Smartphone,
  Unlink,
  WifiOff,
} from "lucide-react";
import {
  remoteRevokeAll,
  remoteRevokeDevice,
  remoteStartPairing,
  remoteStatus,
  type RemoteStatus,
} from "../remote";

type Props = {
  t: (en: string, ru: string) => string;
  onEnabled?: (enabled: boolean) => void;
};

const pad2 = (n: number) => String(Math.max(0, n)).padStart(2, "0");

/** «482913» → «482 913»: легче прочитать вслух через комнату. */
function prettyCode(code: string): string {
  return code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : code;
}

function deviceLabel(name: string): string {
  const clean = (name || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > 34 ? clean.slice(0, 33) + "…" : clean || "—";
}

function clock(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${pad2(m)}:${pad2(s)}`;
}

function ageLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const diff = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (diff < 60) return "только что";
  if (diff < 3600) return `${Math.floor(diff / 60)} мин назад`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} ч назад`;
  return `${Math.floor(diff / 86400)} дн назад`;
}

/**
 * «Пульт» — вкладка настроек: телефон как пульт для этого экрана.
 * Показывает QR-код (ссылка с одноразовым кодом), сам код, срок жизни,
 * список привязанных устройств и управление отвязкой.
 */
export function V9Remote({ t, onEnabled }: Props) {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<"" | "pairing" | "revoke" | "revokeAll">("");
  const [code, setCode] = useState<{ code: string; left: number; startedAt: number } | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"" | "url" | "code">("");
  const [qr, setQr] = useState<string>("");
  const aliveRef = useRef(true);

  const refresh = useCallback(async () => {
    const next = await remoteStatus();
    if (!aliveRef.current) return;
    if (next) {
      setStatus(next);
      setLoadFailed(false);
      onEnabled?.(Boolean(next.enabled));
    } else {
      setLoadFailed(true);
    }
  }, [onEnabled]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, 2500);
    return () => {
      aliveRef.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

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

  useEffect(() => {
    if (code && status && !status.pairing?.active && Date.now() - code.startedAt > 1200) setCode(null);
  }, [status, code]);

  const enabled = Boolean(status?.enabled);
  const devices = status?.devices ?? [];
  const baseUrl = status?.pair_url || "";
  const scanUrl = useMemo(() => (code && baseUrl ? `${baseUrl}?code=${encodeURIComponent(code.code)}` : ""), [code, baseUrl]);

  useEffect(() => {
    let cancelled = false;
    if (!scanUrl) {
      setQr("");
      return;
    }
    void (QRCode as { toDataURL: (text: string, opts?: Record<string, unknown>) => Promise<string> }).toDataURL(scanUrl, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 360,
      color: { dark: "#0b0c0fff", light: "#f1f4f7ff" },
    })
      .then((url) => {
        if (!cancelled) setQr(url);
      })
      .catch(() => {
        if (!cancelled) setQr("");
      });
    return () => {
      cancelled = true;
    };
  }, [scanUrl]);

  // Когда код появился — автоматически поднимаем его ещё раз, чтобы освежить срок.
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
    const done = () => {
      setCopied(kind);
      window.setTimeout(() => setCopied(""), 1400);
    };
    try {
      const pending = navigator.clipboard?.writeText(text);
      if (pending) void pending.then(done).catch(() => {});
    } catch {}
  };

  if (loadFailed) {
    return (
      <div className="v9-remote v9-remote--failed" role="status">
        <div className="v9-remote__hint">
          <WifiOff size={18} aria-hidden="true" />
          <span>{t("The local server did not answer. Check that it is running.", "Локальный сервер не ответил. Проверьте, что он запущен.")}</span>
        </div>
        <button type="button" className="v9-btn" onClick={() => void refresh()}>
          <RefreshCw size={16} aria-hidden="true" /> {t("Retry", "Повторить")}
        </button>
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="v9-remote v9-remote--off">
        <div className="v9-remote__offcard">
          <MonitorSmartphone size={22} aria-hidden="true" />
          <div>
            <b>{t("Phone remote is off", "Пульт в телефоне выключен")}</b>
            <p>
              {t("The server is running without the LAN remote.", "Сервер запущен без LAN-пульта.")}
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="v9-remote">
      <div className="v9-remote__grid">
        <section className={`v9-glass v9-remote__qr${code ? " is-live" : ""}`} aria-live="polite">
          {code && qr ? (
            <>
              <div className="v9-remote__qrbox">
                <img src={qr} width={220} height={220} alt={t("QR code to open the remote on a phone", "QR-код для пульта в телефоне")} />
                <span className="v9-remote__scan" aria-hidden="true" />
              </div>
              <div className="v9-remote__code">{prettyCode(code.code)}</div>
              <div className="v9-remote__timer">
                <span className="v9-remote__pulse" aria-hidden="true" />
                {t("Code valid", "Код действует")} <b>{clock(code.left)}</b>
              </div>
            </>
          ) : (
            <>
              <div className="v9-remote__phone" aria-hidden="true">
                <Smartphone size={46} strokeWidth={1.2} />
              </div>
              <div className="v9-remote__lead">
                {t("Scan the code with your phone camera and control this screen", "Наведите камеру телефона — и управляйте этим экраном")}
              </div>
              <button type="button" className="v9-btn v9-btn--silver" id="v9RemoteStart" onClick={() => void startPairing()} disabled={busy === "pairing"}>
                {busy === "pairing" ? <LoaderCircle className="v9-spin" size={16} aria-hidden="true" /> : <Smartphone size={16} aria-hidden="true" />}
                {code ? t("New code", "Новый код") : t("Show QR code", "Показать QR-код")}
              </button>
            </>
          )}
          {error && <div className="v9-remote__err" role="alert">{error}</div>}
        </section>

        <section className="v9-remote__side">
          <div className="v9-remote__linkrow">
            <div className="v9-remote__field">
              <span className="v9-remote__field-label">{t("Address", "Адрес")}</span>
              <code className="v9-remote__url">{baseUrl || "—"}</code>
            </div>
            {baseUrl && (
              <button type="button" className="v9-iconbtn" onClick={() => copy(scanUrl || baseUrl, "url")} aria-label={t("Copy address", "Скопировать адрес")} title={t("Copy address", "Скопировать адрес")}>
                {copied === "url" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              </button>
            )}
          </div>
          {code && (
            <div className="v9-remote__actions">
              <button type="button" className="v9-btn" onClick={() => void startPairing()} disabled={busy === "pairing"}>
                <RefreshCw size={15} aria-hidden="true" /> {t("New code", "Новый код")}
              </button>
            </div>
          )}
        </section>
      </div>

      <section className="v9-remote__devices">
        <div className="v9-remote__devices-head">
          <h3>
            {t("Connected devices", "Подключённые устройства")} <span>{devices.length}</span>
          </h3>
          {devices.length > 0 && (
            <button type="button" className="v9-btn v9-btn--ghost" onClick={() => void revokeAll()} disabled={busy === "revokeAll"}>
              <Unlink size={14} aria-hidden="true" /> {t("Unlink all", "Отвязать все")}
            </button>
          )}
        </div>
        {devices.length === 0 ? (
          <div className="v9-remote__empty">{t("No devices yet. The phone appears here right after pairing.", "Пока ни одного устройства. Телефон появится здесь сразу после привязки.")}</div>
        ) : (
          <ul className="v9-remote__list">
            {devices.map((d) => (
              <li key={d.id} className="v9-remote__device">
                <span className="v9-remote__devicon" aria-hidden="true"><Smartphone size={16} /></span>
                <span className="v9-remote__devname">
                  <b>{deviceLabel(d.name)}</b>
                  <small>{ageLabel(d.last_seen || d.created_at)}</small>
                </span>
                <button type="button" className="v9-btn v9-btn--ghost" onClick={() => void revoke(d.id)} disabled={busy === "revoke"}>
                  <Unlink size={14} aria-hidden="true" /> {t("Unlink", "Отвязать")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
