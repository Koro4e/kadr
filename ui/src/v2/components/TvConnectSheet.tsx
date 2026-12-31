import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, CircleAlert, Cloud, Copy, Loader2, RefreshCw, Tv, Wifi } from "lucide-react";
import { displayTitle } from "../../data";
import { castErrorText, type CastReceiver } from "../../cast/cast";
import { useApp } from "../state/AppContext";
import { navigate } from "../lib/router";
import { pickTvUrl, useNativeServerInfo } from "../lib/native";
import { Button, Sheet } from "./ui";

function normalizeCode(raw: string): string {
  // Сервер выдаёт только шестизначные цифровые коды (и в LAN, и в облаке).
  return raw.replace(/\D+/g, "").slice(0, 6);
}

/** Делит адрес на схему, хост и хвост: хост на «экране» набран крупно. */
function splitAddress(url: string | null): { scheme: string; host: string; rest: string } {
  const match = /^([a-z]+:\/\/)?([^/:]*)(.*)$/i.exec(url || "");
  return { scheme: match?.[1] || "", host: match?.[2] || "", rest: match?.[3] || "" };
}

/**
 * Подключение телевизора: сначала автопоиск уже открытого KADR‑ТВ в LAN
 * (одно нажатие, без кода), затем ручной ввод кода как запасной путь,
 * сохранённые экраны и переключатель LAN / облако.
 */
export function ConnectFlow({ autoFocus = false, address = null }: { autoFocus?: boolean; address?: string | null }) {
  const app = useApp();
  const { cast, ru } = app;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const native = useNativeServerInfo();
  // Prefer the direct-IP URL so the phone never sends the TV to a `.local`
  // name that the TV/router may not resolve.
  const lanTvUrl = native?.localMode ? pickTvUrl(native.tvIpUrl, native.tvUrl) : null;
  // Страница «Телевизор» знает рабочий адрес и в обычном браузере (из статуса сервера).
  const tvAddress = (cast.cloud ? null : address) || lanTvUrl;
  const addressParts = splitAddress(tvAddress);
  const errorId = useId();
  const discovered = cast.receivers.filter(
    (r) => !cast.cloud && r.online === true && r.claimed === false && r.mine !== true,
  );
  const hasDiscovered = discovered.length > 0;

  const copyAddress = async () => {
    if (!tvAddress) return;
    try {
      await navigator.clipboard.writeText(tvAddress);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // Clipboard may be unavailable in an insecure context.
    }
  };

  useEffect(() => {
    if (!autoFocus) return;
    // Sheet opens to pair quickly, so focus the code field only when there is
    // no discovered TV card above it (otherwise the keyboard would cover it).
    if (hasDiscovered) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 220);
    return () => window.clearTimeout(t);
  }, [autoFocus, hasDiscovered]);

  useEffect(() => {
    if (!cast.linked) setError(null);
  }, [cast.linked]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const value = normalizeCode(code);
    if (value.length !== 6) {
      setError(ru ? "Введите все 6 цифр с экрана телевизора." : "Enter all 6 digits shown on your TV.");
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const res = await cast.claimByCode(value);
    setBusy(false);
    if (!res.ok) {
      setError(castErrorText(res.error || "claim_failed", ru));
      inputRef.current?.focus();
    }
  };

  const connectFound = async (receiver: CastReceiver) => {
    if (busy || cast.autoClaimingId) return;
    // Explicit tap on «Подключить»: the user re-requests this TV, lifting any
    // "recently released" automatic blacklist.
    cast.requestAutoClaimFresh();
    setBusy(true);
    setError(null);
    const res = await cast.autoClaim(receiver.id);
    setBusy(false);
    if (res.ok) return;
    if (res.unavailable) {
      setError(
        ru
          ? "Автоподключение недоступно на этом сервере или экран уже закрылся. Обновите список или введите 6‑значный код с экрана ТВ."
          : "One-tap pairing isn’t available on this server or the screen went away. Refresh the list or enter the 6-digit code from the TV.",
      );
    } else {
      const raw = castErrorText(res.error || "claim_failed", ru);
      setError(
        res.error && /already linked|already claimed/i.test(res.error)
          ? ru
            ? "Этот телевизор уже подключён к другому телефону. Отключите его там или введите новый код после отвязки."
            : "This TV is already linked to another phone. Unlink it there or enter a fresh code after it is released."
          : raw,
      );
    }
  };

  const saved = cast.receivers.filter((r) => r.mine);
  const autoError = cast.autoClaimError
    ? cast.autoUnavailable
      ? ru
        ? "Автоподключение недоступно на этом сервере. Введите 6‑значный код с экрана телевизора."
        : "One-tap pairing isn’t available on this server. Enter the 6-digit code from the TV."
      : castErrorText(cast.autoClaimError, ru)
    : null;

  const connectingByCode = busy && !cast.autoClaimingId;

  return (
    <div className="tv-connect">
      <div className="tv-connect__grid">
        {!cast.enabled && cast.loaded ? (
          <div className="tv-note tv-note--warn" role="status">
            <CircleAlert size={18} aria-hidden="true" />
            <span>
              {ru
                ? "ТВ‑подключение сейчас недоступно: сервер не видит модуль трансляции. Проверьте, что телефон и компьютер в одной сети, и обновите статус."
                : "TV pairing is unavailable right now: the server can’t see the casting module. Make sure your phone and computer share a network and refresh the status."}
            </span>
          </div>
        ) : null}

        {hasDiscovered ? (
          <section className="tv-found" aria-label={ru ? "Найденные телевизоры" : "Discovered TVs"} data-cast="discovered">
            <p className="tv-found__lead">
              {discovered.length === 1
                ? ru ? "Телевизор найден. Код не нужен." : "TV found. No code needed."
                : ru ? "Найдены телевизоры. Код не нужен." : "TVs found. No code needed."}
            </p>
            <ul className="tv-found__list">
              {discovered.map((r) => {
                const claiming = cast.autoClaimingId === r.id;
                return (
                  <li key={r.id} className="tv-found__row">
                    <span className="tv-found__text">
                      <span className="tv-found__name">{r.name || (ru ? "Телевизор" : "TV")}</span>
                      <span className="tv-found__meta">{ru ? "В сети, ждёт подключения" : "Online, waiting to connect"}</span>
                    </span>
                    <Button
                      className="tv-found__btn"
                      variant="primary"
                      size="lg"
                      onClick={() => void connectFound(r)}
                      disabled={busy || Boolean(cast.autoClaimingId)}
                      data-cast="auto-claim"
                    >
                      {claiming ? <Loader2 size={18} className="cast-spin" aria-hidden="true" /> : <Tv size={18} aria-hidden="true" />}
                      {claiming ? (ru ? "Подключаем…" : "Connecting…") : ru ? "Подключить" : "Connect"}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : !cast.cloud && autoError && !error ? (
          <div className="tv-note tv-note--warn" role="status" data-cast="auto-claim-note">
            <CircleAlert size={18} aria-hidden="true" />
            <span>{autoError}</span>
          </div>
        ) : null}

        <section className="tv-open">
          <h3 className="tv-connect__title">{ru ? "Откройте KADR‑ТВ на телевизоре" : "Open KADR TV on your television"}</h3>
          {tvAddress ? (
            <>
              <p className="tv-connect__text">
                {ru
                  ? "Наберите этот адрес в браузере на телевизоре или ТВ‑приставке в той же Wi‑Fi сети."
                  : "Enter this address in the browser on your TV or TV box on the same Wi‑Fi network."}
              </p>
              <div className="tv-screen on-image">
                <code className="tv-screen__url" data-tv-url="" aria-label={tvAddress}>
                  <span className="tv-screen__scheme">{addressParts.scheme}</span>
                  <span className="tv-screen__host">{addressParts.host}</span>
                  <span className="tv-screen__rest">{addressParts.rest}</span>
                </code>
                <Button size="sm" className="tv-screen__copy" onClick={() => void copyAddress()} aria-label={ru ? "Скопировать адрес для телевизора" : "Copy TV address"}>
                  {copiedUrl ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />}
                  {ru ? (copiedUrl ? "Скопировано" : "Скопировать") : copiedUrl ? "Copied" : "Copy"}
                </Button>
              </div>
              <p className="tv-connect__fine">
                {ru
                  ? "Ничего устанавливать не нужно: телевизор сам появится здесь. Это прямой IP в вашей сети, адреса с окончанием .local не понадобятся."
                  : "Nothing to install: the TV will show up here by itself. This is a direct IP on your network, no .local name is needed."}
              </p>
            </>
          ) : (
            <p className="tv-connect__text">
              {ru
                ? "На телевизоре или ТВ‑приставке в той же Wi‑Fi сети откройте в браузере страницу KADR‑ТВ (адрес показан в KADR на компьютере). Ничего устанавливать и нажимать на телевизоре не нужно: телефон найдёт экран сам."
                : "On your TV or TV box on the same Wi‑Fi network, open the KADR TV page in its browser (the address is shown in KADR on your computer). Nothing needs to be installed or pressed on the TV: the phone finds the screen automatically."}
            </p>
          )}
        </section>

        <section className="tv-bycode">
          <h3 className="tv-connect__title">
            {cast.cloud
              ? ru ? "Введите код с экрана ТВ" : "Enter the code from the TV"
              : ru ? "Не нашёлся сам? Введите код с экрана ТВ" : "Not found automatically? Enter the code from the TV"}
          </h3>
          <p className="tv-connect__text">
            {cast.cloud
              ? ru ? "В облачном режиме экран подключается по шестизначному коду." : "In cloud mode a screen is paired with its six-digit code."
              : ru ? "Это запасной способ: шесть цифр появятся на экране телевизора." : "This is the fallback: six digits appear on the TV screen."}
          </p>
          <form className="tv-code" onSubmit={submit} noValidate>
            <div className={`tv-code__field${error ? " has-error" : ""}`}>
              {Array.from({ length: 6 }, (_, i) => (
                <span
                  key={i}
                  className={`tv-code__cell${i === Math.min(code.length, 5) ? " is-next" : ""}`}
                  aria-hidden="true"
                >
                  {code[i] ?? ""}
                </span>
              ))}
              <input
                ref={inputRef}
                className="tv-code__input"
                value={code}
                onChange={(e) => { setCode(normalizeCode(e.target.value)); if (error) setError(null); }}
                aria-label={ru ? "Код подключения с телевизора" : "TV pairing code"}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                inputMode="numeric"
                pattern="[0-9]*"
                enterKeyHint="go"
                maxLength={6}
                disabled={busy || !cast.enabled}
              />
            </div>
            {error && <div className="tv-code__error" id={errorId} role="alert">{error}</div>}
            <Button type="submit" variant={code.length === 6 ? "primary" : "soft"} size="lg" block disabled={busy || !cast.enabled || code.length !== 6} data-cast="claim-code">
              {connectingByCode && <span className="spinner" aria-hidden="true" />}
              {connectingByCode ? (ru ? "Подключаем…" : "Pairing…") : ru ? "Подключить по коду" : "Pair with code"}
            </Button>
          </form>
        </section>
      </div>

      {saved.length > 0 && (
        <section className="tv-saved">
          <h3 className="tv-connect__title">{ru ? "Сохранённые экраны" : "Saved screens"}</h3>
          <ul className="tv-saved__list">
            {saved.map((r) => {
              const active = r.id === cast.activeId && cast.linked;
              return (
                <li key={r.id} className="tv-saved__row">
                  <Tv size={20} aria-hidden="true" />
                  <span className="tv-saved__text">
                    <span className="tv-saved__name">{r.name || (ru ? "Телевизор" : "TV")}</span>
                    <span className={`tv-saved__meta${r.online ? " is-online" : ""}`}>{r.online ? (ru ? "В сети" : "Online") : ru ? "Не в сети" : "Offline"}</span>
                  </span>
                  {active ? (
                    <span className="tv-saved__active"><Check size={17} aria-hidden="true" /> {ru ? "Активен" : "Active"}</span>
                  ) : (
                    <Button onClick={() => cast.select(r.id)}>{ru ? "Выбрать" : "Use"}</Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="tv-options">
        <button
          type="button"
          className={`tv-cloud${cast.cloud ? " is-on" : ""}`}
          onClick={() => cast.setCloudMode(!cast.cloud)}
          role="switch"
          aria-checked={cast.cloud}
        >
          {cast.cloud ? <Cloud size={20} aria-hidden="true" /> : <Wifi size={20} aria-hidden="true" />}
          <span className="tv-cloud__text">
            <span className="tv-cloud__title">{ru ? "Через облако" : "Via cloud relay"}</span>
            <span className="tv-cloud__hint">
              {cast.cloud
                ? ru ? "Работает из любой сети. В облачном режиме доступны только онлайн‑источники по HTTPS." : "Works from any network. Cloud mode supports online HTTPS streams only."
                : ru ? "Включите, если телефон и ТВ в разных сетях. В одной Wi‑Fi сети быстрее без облака, и автопоиск работает только так." : "Turn on if your phone and TV are on different networks. On one Wi‑Fi network it is faster without the cloud, and auto-discovery works only that way."}
            </span>
          </span>
          <span className="switch" aria-hidden="true"><span className="switch__thumb" /></span>
        </button>
        <Button className="tv-options__refresh" onClick={() => void cast.refresh()} aria-label={ru ? "Обновить список устройств" : "Refresh devices"}>
          <RefreshCw size={17} aria-hidden="true" /> {ru ? "Обновить список" : "Refresh list"}
        </Button>
      </div>

      {cast.pollError && !error && (
        <p className="tv-connect__fine" role="status">
          {ru ? "Не удалось обновить статус: " : "Couldn’t refresh status: "}{cast.pollError}
        </p>
      )}
    </div>
  );
}

/** Шторка подключения ТВ, которая открывается при попытке смотреть фильм в ТВ-режиме. */
export function TvConnectSheet() {
  const app = useApp();
  const { cast, tvSheetOpen, closeTvSheet, pendingTv, ru, lang, tvSheetReason } = app;
  const linked = cast.linked;
  const [wasLinked, setWasLinked] = useState(false);

  useEffect(() => {
    if (!tvSheetOpen) setWasLinked(false);
  }, [tvSheetOpen]);

  // AppContext owns launching the queued film: it fires once as soon as this
  // sheet's pairing makes the TV linked and online. The sheet only gets out of
  // the way; it must NOT call startTvPlay itself (that used to double-send load).
  useEffect(() => {
    if (!tvSheetOpen) return;
    if (linked) setWasLinked(true);
    if (!linked) return;
    if (pendingTv) {
      if (cast.activeReceiver?.online !== false && !app.tvCastStatus.error) closeTvSheet();
      return;
    }
    if (app.output !== "tv") app.setOutput("tv");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tvSheetOpen, linked, pendingTv, cast.activeReceiver?.online, app.tvCastStatus.error]);

  const pendingName = pendingTv?.title ? displayTitle(pendingTv.title, lang) : null;
  const waitingOffline = Boolean(pendingTv && linked && cast.activeReceiver?.online === false);
  const showSuccess = Boolean((linked || wasLinked) && !pendingTv && !waitingOffline);
  const title = pendingTv
    ? waitingOffline
      ? ru ? "Ждём телевизор" : "Waiting for the TV"
      : ru ? "Отправить на телевизор" : "Send to TV"
    : showSuccess
      ? ru ? "Телевизор подключён" : "TV connected"
      : tvSheetReason === "mode"
        ? ru ? "Смотреть на телевизоре" : "Watch on TV"
        : ru ? "Подключить телевизор" : "Connect your TV";

  const activeName = cast.activeReceiver?.name || (ru ? "Ваш телевизор" : "Your TV");

  return (
    <Sheet open={tvSheetOpen} onClose={closeTvSheet} title={title} wide>
      {showSuccess ? (
        <div className="tv-success">
          <div className="tv-success__name"><Tv size={22} aria-hidden="true" /> {activeName}</div>
          <p className="tv-success__text">
            {linked
              ? ru
                ? "Экран готов принимать фильмы. Выберите любой фильм или сериал в каталоге — он запустится на телевизоре, а пульт останется в вашем приложении."
                : "Your screen is ready. Pick any film or show in the catalog — it will start on the TV, and the remote stays in this app."
              : ru
                ? "Если экран не отвечает, обновите список устройств и выберите его снова."
                : "If the screen stopped responding, refresh the device list and pick it again."}
          </p>
          <div className="tv-success__actions">
            <Button
              variant="primary"
              size="lg"
              onClick={() => {
                closeTvSheet();
                navigate("/tv");
              }}
            >
              {ru ? "Открыть пульт" : "Open remote"}
            </Button>
            <Button size="lg" onClick={closeTvSheet}>{ru ? "Готово" : "Done"}</Button>
          </div>
        </div>
      ) : (
        <>
          {pendingName && (
            <div className="tv-pending">
              <div className="tv-pending__label">{waitingOffline ? (ru ? "Ждёт телевизор" : "Waiting for TV") : ru ? "Ждёт отправки" : "Queued"}</div>
              <div className="tv-pending__name">{pendingName}</div>
              <p className="tv-pending__text">
                {waitingOffline
                  ? ru
                    ? "Телевизор сейчас не в сети. Как только он снова откроет KADR‑ТВ, фильм запустится на нём автоматически — эта шторка закроется сама."
                    : "The TV is offline right now. As soon as it opens KADR TV again, the film starts on it automatically and this sheet closes itself."
                  : ru
                    ? "Откройте KADR‑ТВ на телевизоре в этой же сети — телефон найдёт экран сам. Нажмите «Подключить», и фильм сразу запустится на большом экране."
                    : "Open KADR TV on your television on the same network — the phone finds it automatically. Tap “Connect” and the film starts on the big screen right away."}
              </p>
            </div>
          )}
          {waitingOffline && (
            <Button className="tv-sheet__hide" variant="soft" size="lg" onClick={closeTvSheet}>{ru ? "Скрыть окно" : "Hide"}</Button>
          )}
          <ConnectFlow autoFocus={!pendingTv} />
        </>
      )}
    </Sheet>
  );
}
