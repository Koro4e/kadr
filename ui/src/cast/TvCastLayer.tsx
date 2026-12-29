// KADR · Android/TV cast: экран «На ТВ» — привязка телевизора по 6-значному коду
// и пульт (сейчас на ТВ, таймлайн, ±10 с, серии, источники, звук, стоп/отключить).
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  Loader2,
  Tv,
  X,
} from "lucide-react";
import {
  castErrorText,
  castPendingText,
  type CastCommandInput,
  type CastReceiver,
} from "./cast";
import type { CastActionResult, CastCommandResult } from "./useTvCast";
import { CastRemote } from "./CastRemote";
import "./tv-cast.css";

export type TvCastLayerProps = {
  ru: boolean;
  /** KADR Android app (the phone itself is the host): phone-friendly copy, no server flags. */
  androidHost?: boolean;
  loaded: boolean;
  enabled: boolean;
  receivers: CastReceiver[];
  activeReceiver: CastReceiver | null;
  linked: boolean;
  armed: boolean;
  canPickEpisodes: boolean;
  /** true — «На ТВ» работает через облачный relay (/api/cloud/*), false — LAN-хаб. */
  cloud?: boolean;
  onToggleCloud?: (on: boolean) => void;
  externalError?: string;
  onClose: () => void;
  onRefresh: () => void;
  onSelect: (id: string) => void;
  onClaimCode: (code: string) => Promise<CastActionResult>;
  onCastCurrent: (receiverId: string) => Promise<boolean>;
  onCommand: (input: CastCommandInput) => Promise<CastCommandResult>;
  onClearPending: () => Promise<void>;
  onRequest: (kind: string) => boolean;
  onRelease: (receiverId: string) => Promise<CastActionResult>;
  onForget: (receiverId: string) => Promise<CastActionResult>;
  onStop: () => Promise<CastCommandResult>;
  onOpenEpisodes: () => void;
  onOpenSources: () => void;
};

export function TvCastLayer(props: TvCastLayerProps) {
  const {
    ru,
    androidHost = false,
    loaded,
    enabled,
    receivers,
    activeReceiver: active,
    linked,
    cloud = false,
    onToggleCloud,
    externalError,
    onClose,
    onRefresh,
    onSelect,
    onClaimCode,
    onCastCurrent,
    onCommand,
    onClearPending,
    onRequest,
    onRelease: _legacyOnRelease, // release is handled directly by CastRemote
    onForget,
    onStop,
    onStop: _legacyOnStop, // CastRemote uses onStop directly; kept in the public legacy contract.
    onOpenEpisodes,
    onOpenSources,
  } = props;
  const tr = (en: string, ruText: string) => (ru ? ruText : en);

  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"" | "claim" | "cast" | "stop" | "release" | "forget" | "arm">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const noticeTimer = useRef(0);
  const pendingHandledRef = useRef("");
  const wasOpenRef = useRef(false);

  // Linked TV always gets the full remote: it handles idle/loading/paused/
  // offline states itself, independent of stale `armed`/`now` snapshots.
  const remoteReady = Boolean(linked && active && enabled);
  // externalError comes from the app-level cast attempt (e.g. cloud_https_only) and wins over the generic text.
  const shownError = externalError || error || "";

  const flashNotice = useCallback((text: string, ms = 3200) => {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), ms);
  }, []);

  useEffect(() => {
    return () => window.clearTimeout(noticeTimer.current);
  }, []);

  // Сброс локального ввода при открытии/смене ТВ.
  useEffect(() => {
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setError("");
      setNotice("");
    }
  }, []);

  useEffect(() => {
    setError("");
  }, [active?.id, linked]);

  // Фокус: поле кода на экране привязки, иначе крестик.
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (!linked && enabled && inputRef.current) inputRef.current.focus();
      else closeRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(t);
  }, [linked, enabled, remoteReady]);

  // Запрос с ТВ (next/prev/episode с кнопок пульта или из панели серий на ТВ).
  useEffect(() => {
    if (!remoteReady || !active) {
      pendingHandledRef.current = "";
      return;
    }
    const pending = active.pending_request || "";
    if (!pending) {
      pendingHandledRef.current = "";
      return;
    }
    const key = `${active.id}|${pending}`;
    if (pendingHandledRef.current === key) return;
    pendingHandledRef.current = key;
    void onClearPending();
    const opened = onRequest(pending);
    if (!opened) flashNotice(castPendingText(pending, ru), 4200);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteReady, active?.id, active?.pending_request, ru]);

  const submitCode = async () => {
    if (busy) return;
    const digits = code.replace(/\D/g, "");
    if (digits.length !== 6) {
      setError(tr("Enter the 6-digit code shown on the TV screen.", "Введите 6 цифр, показанные на экране телевизора."));
      return;
    }
    setBusy("claim");
    setError("");
    setNotice("");
    const res = await onClaimCode(digits);
    if (!res.ok || !res.receiver) {
      setBusy("");
      setError(castErrorText(res.error || "code is invalid or expired", ru));
      return;
    }
    setCode("");
    const ok = await startCasting(res.receiver.id, true);
    if (!ok) {
      // Paired without an active video: that is fine, the phone is armed for the next Play.
      setBusy("");
      setError("");
      flashNotice(
        tr(
          "TV linked. Open a movie and press Play — it will start on the TV, while the phone stays the remote.",
          "ТВ привязан. Откройте фильм и нажмите «Смотреть» — видео пойдёт на телевизоре, а телефон станет пультом.",
        ),
        5600,
      );
    }
  };

  const startCasting = async (receiverId?: string, keepBusy = false): Promise<boolean> => {
    const id = receiverId || active?.id;
    if (!id || busy) return false;
    if (!keepBusy) setBusy("cast");
    setError("");
    setNotice("");
    const ok = await onCastCurrent(id);
    setBusy("");
    if (!ok) {
      setError(
        tr(
          "Could not send the video to the TV. Open a movie in the player first, then try again.",
          "Не удалось отправить видео на ТВ. Сначала откройте фильм в плеере, затем повторите.",
        ),
      );
      return false;
    }
    if (!active?.online) {
      flashNotice(tr("Sent. The TV is offline and will start when it reconnects.", "Отправлено. ТВ не в сети — видео запустится, когда он подключится."));
    }
    return true;
  };

  const handleForget = async (id: string) => {
    if (busy) return;
    setBusy("forget");
    setError("");
    const res = await onForget(id);
    setBusy("");
    if (!res.ok) setError(castErrorText(res.error, ru));
  };

  const onLayerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const headerTitle = linked
    ? remoteReady
      ? tr("Remote", "Пульт")
      : tr("Ready to cast", "Готов к показу")
    : tr("Watch on TV", "Смотреть на ТВ");

  let body: ReactNode = null;

  if (!loaded) {
    body = (
      <div className="tvc-center">
        <Loader2 className="tvc-spin" size={22} />
        <span>{tr("Checking TV mode…", "Проверяем ТВ-режим…")}</span>
      </div>
    );
  } else if (!enabled) {
    body = androidHost ? (
      <div className="tvc-setup">
        <div className="tvc-setup-ico">
          <Tv size={30} />
        </div>
        <div className="tvc-setup-title">{tr("TV mode is off", "ТВ-режим выключен")}</div>
        <p className="tvc-setup-text">
          {tr(
            "Turn on “LAN gateway for TV and remote” in server setup (“Change address”) and restart KADR. The phone and the TV must be on the same Wi-Fi.",
            "Включите «Открывать LAN-шлюз для ТВ и пульта» в настройке сервера («Сменить адрес») и перезапустите KADR. Телефон и ТВ — в одной Wi‑Fi сети.",
          )}
        </p>
        <button type="button" className="tvc-btn" onClick={onRefresh}>
          {tr("Check again", "Проверить снова")}
        </button>
      </div>
    ) : (
      <div className="tvc-setup">
        <div className="tvc-setup-ico">
          <Tv size={30} />
        </div>
        <div className="tvc-setup-title">{tr("TV mode is off on the server", "ТВ-режим выключен на сервере")}</div>
        <p className="tvc-setup-text">
          {tr(
            "Start KADR with the LAN gateway enabled — set SC_REMOTE_ENABLED=1 (and SC_REMOTE_PORT, default 8791) and restart the server. Then open http://<this computer's LAN address>:<port>/tv on the TV.",
            "Запустите KADR с LAN-шлюзом: переменные SC_REMOTE_ENABLED=1 и SC_REMOTE_PORT (по умолчанию 8791), затем перезапустите сервер. После этого откройте на телевизоре http://<адрес компьютера в локальной сети>:<порт>/tv.",
          )}
        </p>
        <p className="tvc-setup-text tvc-setup-muted">
          {tr("Details: docs/android-tv.md in the repository.", "Подробности — docs/android-tv.md в репозитории.")}
        </p>
      </div>
    );
  } else if (remoteReady && active) {
    body = (
      <CastRemote
        ru={ru}
        receiver={active}
        cloud={cloud}
        externalBusy={busy === "cast" || busy === "arm"}
        externalBusyText={tr("Preparing the stream for your TV…", "Готовим поток для телевизора…")}
        externalError={shownError}
        onCommand={async (input) => {
          const res = await onCommand(input);
          return { ok: res.ok, delivered: res.delivered, error: res.error };
        }}
        onStop={async () => {
          const res = await onStop();
          return { ok: res.ok, delivered: res.delivered, error: res.error };
        }}
        onRelease={async () => {
          const res = await _legacyOnRelease(active.id);
          return { ok: res.ok, error: res.error };
        }}
        onRefresh={onRefresh}
        onClearPending={async () => { await onClearPending(); }}
        onPlayIdle={() => onCastCurrent(active.id)}
        onOpenEpisodes={onOpenEpisodes}
        onOpenSources={onOpenSources}
        idPrefix="tvCast"
        className="tv-remote--overlay"
      />
    );
  } else {
    body = (
      <div className="tvc-claim">
        {onToggleCloud && (
          <div className="tvc-mode" role="group" aria-label={tr("Connection mode", "Режим связи с ТВ")}>
            <button
              type="button"
              id="tvCastLanBtn"
              className={"tvc-mode-btn" + (!cloud ? " is-active" : "")}
              aria-pressed={!cloud}
              onClick={() => {
                if (cloud) onToggleCloud(false);
              }}
            >
              {tr("LAN", "LAN")}
            </button>
            <button
              type="button"
              id="tvCastCloudBtn"
              className={"tvc-mode-btn" + (cloud ? " is-active" : "")}
              aria-pressed={cloud}
              onClick={() => {
                if (!cloud) onToggleCloud(true);
              }}
            >
              {tr("KADR Cloud", "Облако KADR")}
            </button>
          </div>
        )}
        <form
          className="tvc-code-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode();
          }}
        >
          <label className="tvc-code-label" htmlFor="tvCastCode">
            {tr("Code from the TV screen", "Код с экрана телевизора")}
          </label>
          <div className="tvc-code-row">
            <input
              id="tvCastCode"
              ref={inputRef}
              className="tvc-code-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="••••••"
              value={code}
              aria-invalid={Boolean(error)}
              onChange={(e) => {
                setCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                if (error) setError("");
              }}
            />
            <button
              type="submit"
              id="tvCastConnectBtn"
              className="tvc-btn tvc-btn--primary"
              disabled={busy !== "" || code.replace(/\D/g, "").length !== 6}
            >
              {busy === "claim" || busy === "cast" ? <Loader2 className="tvc-spin" size={18} /> : null}
              <span>{tr("Connect TV", "Подключить ТВ")}</span>
            </button>
          </div>
        </form>

        {shownError && (
          <div className="tvc-error" role="alert">
            {shownError}
          </div>
        )}
        {notice && (
          <div className="tvc-notice" role="status">
            {notice}
          </div>
        )}

        <p className="tvc-hint">
          {cloud
            ? tr(
                "Open https://koro4e.eu.cc/tv/ on the TV — it shows a 6-digit code. Enter it here: the TV remembers this phone and connects to it by itself next time. Video goes straight to the TV (HTTPS MP4/HLS only).",
                "Откройте на телевизоре https://koro4e.eu.cc/tv/ — на экране появится код из 6 цифр. Введите его здесь: ТВ запомнит этот телефон и в следующий раз подключится сам. Видео идёт напрямую на ТВ (только HTTPS MP4/HLS).",
              )
            : androidHost
              ? tr(
                  "On the TV (same Wi-Fi) open http://<phone IP>:8791/tv and enter the 6-digit code shown there.",
                  "На телевизоре в той же Wi‑Fi сети откройте http://<IP телефона>:8791/tv и введите код из 6 цифр с его экрана.",
                )
              : tr(
                  "Open the KADR TV page on the TV: http://<LAN address of this computer>:<gateway port>/tv (default port 8791). A 6-digit code appears on its screen — enter it here.",
                  "Откройте на телевизоре страницу KADR‑ТВ: http://<адрес этого компьютера в локальной сети>:<порт шлюза>/tv (по умолчанию 8791). На его экране появится код из 6 цифр — введите его здесь.",
                )}
        </p>

        <div className="tvc-list-head">
          <span className="tvc-label">{tr("TVs on the network", "Телевизоры в сети")}</span>
          <button type="button" className="tvc-refresh" onClick={onRefresh} title={tr("Refresh", "Обновить")}>
            {tr("Refresh", "Обновить")}
          </button>
        </div>
        <div className="tvc-list">
          {receivers.length === 0 ? (
            <div className="tvc-empty">
              {tr(
                "No TVs yet. Open the KADR TV page on the TV and keep it on the pairing screen.",
                "Телевизоров пока нет. Откройте страницу KADR‑ТВ на телевизоре и оставьте её на экране привязки.",
              )}
            </div>
          ) : (
            receivers.map((r) => {
              const mine = Boolean(r.claimed && r.mine);
              const busyRow = busy === "forget";
              return (
                <div key={r.id} className={"tvc-row" + (r.online ? "" : " is-offline") + (mine ? " is-mine" : "")}>
                  <div className="tvc-row-icon">
                    <Tv size={18} />
                  </div>
                  <div className="tvc-row-main">
                    <div className="tvc-row-name">{r.name}</div>
                    <div className="tvc-row-sub">
                      {r.online ? tr("online", "в сети") : tr("offline", "не в сети")}
                      {" · "}
                      {mine
                        ? tr("linked to you", "привязан к вам")
                        : r.claimed
                          ? tr("used by another phone", "занят другим телефоном")
                          : tr("waiting for pairing", "ждёт привязки")}
                    </div>
                  </div>
                  {mine && (
                    <button type="button" className="tvc-btn tvc-btn--ghost tvc-btn--sm" onClick={() => onSelect(r.id)}>
                      {tr("Open", "Открыть")}
                    </button>
                  )}
                  {mine && !r.online && (
                    <button
                      type="button"
                      className="tvc-btn tvc-btn--unlink tvc-btn--sm"
                      disabled={busyRow}
                      onClick={() => void handleForget(r.id)}
                    >
                      {tr("Forget", "Забыть")}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="tvc-root"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tvCastTitle"
      onKeyDown={onLayerKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="tvc-sheet" onMouseDown={(e) => e.stopPropagation()}>
        <header className="tvc-head">
          <div className="tvc-head-main">
            <div className="tvc-kicker">KADR · {tr("TV", "ТЕЛЕВИЗОР")}</div>
            <h2 className="tvc-head-title" id="tvCastTitle">
              {headerTitle}
            </h2>
          </div>
          <div className="tvc-head-right">
            {linked && active && (
              <div className="tvc-head-tv">
                <span className={"tvc-dot" + (active.online ? " is-on" : "")} />
                <span className="tvc-head-tvname">{active.name}</span>
              </div>
            )}
            <button ref={closeRef} type="button" className="tvc-close" aria-label={tr("Close", "Закрыть")} onClick={onClose}>
              <X size={20} />
            </button>
          </div>
        </header>
        <div className="tvc-body">{body}</div>
        {remoteReady && (
          <div className="tvc-foot-note">
            {tr(
              "The film plays on the TV. Switch sources, episodes or audio here — the TV updates instantly.",
              "Фильм идёт на телевизоре. Меняйте серии, источники и звук здесь — ТВ обновится сразу.",
            )}
          </div>
        )}
      </div>
    </div>
  );
}
