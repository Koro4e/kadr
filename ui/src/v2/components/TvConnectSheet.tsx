import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, Check, Cloud, Copy, KeyRound, Loader2, RefreshCw, Tv, Wifi } from "lucide-react";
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

/**
 * Подключение телевизора: сначала автопоиск уже открытого KADR‑ТВ в LAN
 * (одно нажатие, без кода), затем ручной ввод кода как запасной путь,
 * сохранённые экраны и переключатель LAN / облако.
 */
export function ConnectFlow({ autoFocus = false }: { autoFocus?: boolean }) {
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
  const discovered = cast.receivers.filter(
    (r) => !cast.cloud && r.online === true && r.claimed === false && r.mine !== true,
  );
  const hasDiscovered = discovered.length > 0;

  const copyLanUrl = async () => {
    if (!lanTvUrl) return;
    try {
      await navigator.clipboard.writeText(lanTvUrl);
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
  const others = discovered.filter((r) => !saved.some((s) => s.id === r.id));
  const autoError = cast.autoClaimError
    ? cast.autoUnavailable
      ? ru
        ? "Автоподключение недоступно на этом сервере. Введите 6‑значный код с экрана телевизора."
        : "One-tap pairing isn’t available on this server. Enter the 6-digit code from the TV."
      : castErrorText(cast.autoClaimError, ru)
    : null;

  return (
    <div className="tv-connect">
      {!cast.enabled && cast.loaded ? (
        <div className="tv-note tv-note--warn" role="status">
          {ru
            ? "ТВ‑подключение сейчас недоступно: сервер не видит модуль трансляции. Проверьте, что телефон и компьютер в одной сети, и обновите статус."
            : "TV pairing is unavailable right now: the server can’t see the casting module. Make sure your phone and computer share a network and refresh the status."}
        </div>
      ) : null}

      {discovered.length > 0 && (
        <section className="tv-discovered" aria-label={ru ? "Найденные телевизоры" : "Discovered TVs"} data-cast="discovered">
          <div className="tv-discovered__head">
            <span className="tv-discovered__icon" aria-hidden="true"><Tv size={20} strokeWidth={1.6} /></span>
            <div>
              <div className="tv-discovered__title">
                {discovered.length === 1
                  ? ru ? "Телевизор найден" : "TV found"
                  : ru ? "Найдены телевизоры" : "TVs found"}
              </div>
              <div className="tv-discovered__sub">
                {ru
                  ? "KADR‑ТВ уже открыт на этом экране. Подключитесь в одно касание — код не нужен."
                  : "KADR TV is already open on this screen. Connect with one tap — no code needed."}
              </div>
            </div>
          </div>
          <ul className="tv-discovered__list">
            {discovered.map((r) => {
              const claiming = cast.autoClaimingId === r.id || (busy && cast.autoClaimingId === r.id);
              return (
                <li key={r.id} className="tv-discovered__row">
                  <span className="tv-receiver__dot is-online" aria-hidden="true" />
                  <span className="tv-receiver__icon"><Tv size={18} strokeWidth={1.6} /></span>
                  <span className="tv-receiver__text">
                    <span className="tv-receiver__name">{r.name || (ru ? "Телевизор" : "TV")}</span>
                    <span className="tv-receiver__meta">{ru ? "в сети · ждёт подключения" : "online · waiting to connect"}</span>
                  </span>
                  <Button
                    variant="primary"
                    size="md"
                    onClick={() => void connectFound(r)}
                    disabled={busy || Boolean(cast.autoClaimingId)}
                    data-cast="auto-claim"
                  >
                    {claiming ? <Loader2 size={16} className="cast-spin" aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
                    {claiming ? (ru ? "Подключаем…" : "Connecting…") : ru ? "Подключить" : "Connect"}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {discovered.length === 0 && !cast.cloud && autoError && !error && (
        <div className="tv-note tv-note--warn" role="status" data-cast="auto-claim-note">{autoError}</div>
      )}

      <ol className="tv-steps">
        <li className="tv-step">
          <span className="tv-step__num" aria-hidden="true">1</span>
          <div className="tv-step__body">
            <div className="tv-step__title">{ru ? "Откройте KADR‑ТВ на телевизоре" : "Open KADR TV on your television"}</div>
            {lanTvUrl ? (
              <>
                <p className="tv-step__text">
                  {ru
                    ? "На телевизоре или ТВ‑приставке в той же Wi‑Fi сети откройте в браузере страницу KADR‑ТВ:"
                    : "On your TV or TV box on the same Wi‑Fi network, open the KADR TV page in its browser:"}
                </p>
                <div className="tv-lan-link">
                  <code>{lanTvUrl}</code>
                  <Button variant="soft" size="sm" onClick={() => void copyLanUrl()} aria-label={ru ? "Скопировать адрес для телевизора" : "Copy TV address"}>
                    {copiedUrl ? <Check size={15} strokeWidth={1.8} aria-hidden="true" /> : <Copy size={15} strokeWidth={1.8} aria-hidden="true" />}
                    {ru ? (copiedUrl ? "Скопировано" : "Копировать") : copiedUrl ? "Copied" : "Copy"}
                  </Button>
                </div>
                <p className="tv-step__text">
                  {ru
                    ? "Ничего устанавливать и нажимать на телевизоре не нужно: он сам появится в списке выше. Если автопоиск не сработал, на экране ТВ появится шестизначный код."
                    : "Nothing needs to be installed or pressed on the TV: it will show up above by itself. If discovery doesn’t work, a six-digit code appears on the TV screen."}
                </p>
              </>
            ) : (
              <p className="tv-step__text">
                {ru
                  ? "На телевизоре или ТВ‑приставке в той же Wi‑Fi сети откройте в браузере страницу KADR‑ТВ (адрес показан в KADR на компьютере). Ничего устанавливать и нажимать на телевизоре не нужно: телефон найдёт экран сам."
                  : "On your TV or TV box on the same Wi‑Fi network, open the KADR TV page in its browser (the address is shown in KADR on your computer). Nothing needs to be installed or pressed on the TV: the phone finds the screen automatically."}
              </p>
            )}
          </div>
        </li>
        <li className="tv-step">
          <span className="tv-step__num" aria-hidden="true">2</span>
          <div className="tv-step__body">
            <div className="tv-step__title">
              {cast.cloud
                ? ru ? "Введите код с экрана ТВ" : "Enter the code from the TV"
                : ru ? "Не нашёлся сам? Введите код с экрана ТВ" : "Not found automatically? Enter the code from the TV"}
            </div>
            <p className="tv-step__text tv-step__text--tight">
              {cast.cloud
                ? ru ? "В облачном режиме экран подключается по шестизначному коду." : "In cloud mode a screen is paired with its six-digit code."
                : ru ? "Это запасной способ. Обычно достаточно нажать «Подключить» в карточке найденного телевизора выше." : "This is the fallback. Usually one tap on “Connect” in the discovered TV card above is enough."}
            </p>
            <form className="tv-code" onSubmit={submit} noValidate>
              <div className={`tv-code__field${error ? " has-error" : ""}`}>
                <KeyRound size={18} strokeWidth={1.6} aria-hidden="true" />
                <input
                  ref={inputRef}
                  value={code}
                  onChange={(e) => { setCode(normalizeCode(e.target.value)); if (error) setError(null); }}
                  placeholder={ru ? "Например, 482913" : "For example, 482913"}
                  aria-label={ru ? "Код подключения с телевизора" : "TV pairing code"}
                  aria-invalid={Boolean(error)}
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
              <Button type="submit" variant="soft" size="lg" disabled={busy || !cast.enabled || code.length !== 6} data-cast="claim-code">
                {busy && !cast.autoClaimingId ? <span className="spinner" aria-hidden="true" /> : <ArrowRight size={18} aria-hidden="true" />}
                {busy && !cast.autoClaimingId ? (ru ? "Подключаем…" : "Pairing…") : ru ? "Подключить по коду" : "Pair with code"}
              </Button>
            </form>
            {error && <div className="tv-error" role="alert">{error}</div>}
          </div>
        </li>
      </ol>

      <div className="tv-flow-row">
        <button
          type="button"
          className={`tv-cloud${cast.cloud ? " is-on" : ""}`}
          onClick={() => cast.setCloudMode(!cast.cloud)}
          role="switch"
          aria-checked={cast.cloud}
        >
          <span className="tv-cloud__icon">{cast.cloud ? <Cloud size={18} strokeWidth={1.6} /> : <Wifi size={18} strokeWidth={1.6} />}</span>
          <span className="tv-cloud__text">
            <span className="tv-cloud__title">{ru ? "Через облако" : "Via cloud relay"}</span>
            <span className="tv-cloud__hint">
              {cast.cloud
                ? ru ? "Работает из любой сети. В облачном режиме доступны только онлайн‑источники по HTTPS." : "Works from any network. Cloud mode supports online HTTPS streams only."
                : ru ? "Обычно быстрее: телефон и ТВ в одной Wi‑Fi сети. Автопоиск работает только в LAN." : "Usually faster: phone and TV share one Wi‑Fi network. Auto-discovery works on LAN only."}
            </span>
          </span>
          <span className="switch" aria-hidden="true"><span className="switch__thumb" /></span>
        </button>
        <Button variant="quiet" size="sm" onClick={() => void cast.refresh()} aria-label={ru ? "Обновить список устройств" : "Refresh devices"}>
          <RefreshCw size={15} aria-hidden="true" /> {ru ? "Обновить" : "Refresh"}
        </Button>
      </div>

      {cast.pollError && !error && (
        <p className="tv-note tv-note--muted">
          {ru ? "Не удалось обновить статус: " : "Couldn’t refresh status: "}{cast.pollError}
        </p>
      )}

      {saved.length > 0 && (
        <div className="tv-saved">
          <div className="tv-saved__title">{ru ? "Сохранённые экраны" : "Saved screens"}</div>
          <ul className="tv-saved__list">
            {saved.map((r) => {
              const active = r.id === cast.activeId && cast.linked;
              return (
                <li key={r.id} className="tv-receiver">
                  <span className={`tv-receiver__dot${r.online ? " is-online" : ""}`} aria-hidden="true" />
                  <span className="tv-receiver__icon"><Tv size={18} strokeWidth={1.6} /></span>
                  <span className="tv-receiver__text">
                    <span className="tv-receiver__name">{r.name || (ru ? "Телевизор" : "TV")}</span>
                    <span className="tv-receiver__meta">{r.online ? (ru ? "в сети" : "online") : ru ? "не в сети" : "offline"}</span>
                  </span>
                  {active ? (
                    <span className="tv-receiver__active">{ru ? "Активен" : "Active"}</span>
                  ) : (
                    <Button variant="soft" size="sm" onClick={() => cast.select(r.id)}>{ru ? "Выбрать" : "Use"}</Button>
                  )}
                </li>
              );
            })}
          </ul>
          {others.length > 0 && discovered.length === 0 && (
            <p className="tv-saved__more">
              {ru ? `Ещё экранов поблизости: ${others.length}.` : `More screens nearby: ${others.length}.`}
            </p>
          )}
        </div>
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
          <div className="tv-success__badge" aria-hidden="true"><Tv size={30} strokeWidth={1.4} /></div>
          <div className="tv-success__name">{activeName}</div>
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
              {ru ? "Открыть пульт" : "Open remote"} <ArrowRight size={18} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="lg" onClick={closeTvSheet}>{ru ? "Готово" : "Done"}</Button>
          </div>
        </div>
      ) : (
        <>
          {pendingName && (
            <div className="tv-pending">
              <div className="tv-pending__eyebrow">{waitingOffline ? (ru ? "Ждёт телевизор" : "Waiting for TV") : ru ? "Ждёт отправки" : "Queued"}</div>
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
            <Button variant="soft" size="lg" onClick={closeTvSheet}>{ru ? "Скрыть окно" : "Hide"}</Button>
          )}
          <ConnectFlow autoFocus={!pendingTv} />
        </>
      )}
    </Sheet>
  );
}
