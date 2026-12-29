import { useEffect, useState } from "react";
import {
  ChevronRight, Cloud, Film, KeyRound, MonitorPlay, Play, Power, RefreshCw, Smartphone, Tv,
} from "lucide-react";
import { displayTitle } from "../../data";
import { CastRemote } from "../../cast/CastRemote";
import { useApp } from "../state/AppContext";
import { navigate } from "../lib/router";
import { openSourcePicker } from "../lib/sourcePicker";
import { pickTvUrl, readNativeServerInfo } from "../lib/native";
import { ConnectFlow } from "../components/TvConnectSheet";
import { Button, Segmented, Skeleton } from "../components/ui";
import { fetchRemoteStatus } from "../lib/api";

type OutputMode = "device" | "tv";

export default function TvPage() {
  const app = useApp();
  const { cast, ru, setOutput, lang } = app;
  const [showDevices, setShowDevices] = useState(false);
  // Local view state for THIS visit: opening #/tv always shows the remote /
  // discovery chrome, but it must NOT rewrite the persisted output preference
  // (otherwise a mere visit would silently redirect every catalog Play to TV).
  const [view, setView] = useState<OutputMode>("tv");
  const [tvUrl, setTvUrl] = useState<string | null>(null);
  const [copiedTvUrl, setCopiedTvUrl] = useState(false);
  const { requestAutoClaim, cancelAutoClaim } = cast;

  const receiver = cast.activeReceiver;
  const linked = cast.linked;
  const online = Boolean(receiver && receiver.online !== false);
  const pendingQueued = app.pendingTv;
  const queuedTitle = pendingQueued?.title ? displayTitle(pendingQueued.title, lang) : null;

  // Opening the TV tab is a user action: if exactly one LAN TV is waiting for a
  // controller, pair with it automatically and start a queued film. Leaving the
  // tab cancels an unfulfilled discovery request.
  useEffect(() => {
    requestAutoClaim();
    return () => cancelAutoClaim();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestAutoClaim, cancelAutoClaim]);

  // Always show a working TV address: the direct numeric LAN IP URL
  // (`http://192.168.x.x:<port>/tv`). It does not depend on mDNS/`.local`
  // or router DNS names, which many phones, TVs and routers cannot resolve.
  // The Android bridge knows the live gateway port; a regular browser learns
  // it from the loopback backend status. `kadr.local` stays only as an
  // optional mDNS alias (and old backends may still expose it as tv_url).
  useEffect(() => {
    let alive = true;
    const apply = (ipUrl: string | null, primaryUrl: string | null) => {
      if (!alive) return;
      // Never display a `.local` alias as the working URL.
      setTvUrl(pickTvUrl(ipUrl, primaryUrl));
    };
    const load = () => {
      const native = readNativeServerInfo();
      if (native && native.localMode) {
        apply(native.tvIpUrl || null, native.tvUrl || null);
        return;
      }
      fetchRemoteStatus()
        .then((s) => {
          apply(s.tv_ip_url || null, s.tv_url || null);
        })
        .catch(() => undefined);
    };
    load();
    const t = window.setInterval(load, 2500);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [cast.linked, cast.cloud, lang]);

  const copyText = async (text: string | null, done: (v: boolean) => void) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      done(true);
      window.setTimeout(() => done(false), 1800);
    } catch {
      // clipboard may be blocked in an insecure context
    }
  };

  // Explicit user gesture on the segment only: persist the global output pref.
  const onPickOutput = (mode: OutputMode) => {
    setView(mode);
    setOutput(mode);
  };

  useEffect(() => {
    if (!linked) setShowDevices(false);
  }, [linked]);

  const retryPending = () => {
    if (app.pendingTv && !app.tvCastStatus.busy) void app.startTvPlay(app.pendingTv);
  };

  /**
   * Выбор серии на пульте. У онлайн-сериалов в load на ТВ уходит только список
   * серий (без `stream`), поэтому команда `episode` не может переключить
   * воспроизведение. Вместо неё телефон заново резолвит выбранную серию через
   * startTvPlay (он умеет season/episode и шлёт на ТВ load+play).
   */
  const pickEpisodeForTv = async (season: number, episode: number, _index: number): Promise<boolean> => {
    const item = cast.activeReceiver?.now || cast.load?.item;
    const titleId = item?.title_id || "";
    if (!titleId) {
      app.toast(
        ru
          ? "Этот поток запущен не из каталога — откройте карточку сериала и выберите серию там."
          : "This stream wasn’t started from the catalog — open the show’s page and pick the episode there.",
      );
      return false;
    }
    if (app.tvCastStatus.busy) return false;
    const ok = await app.startTvPlay({ titleId, season, episode });
    if (!ok) {
      // startTvPlay could not start (offline TV / no linked receiver) without
      // setting an error — surface it so the open picker explains itself.
      if (!app.tvCastStatus.error && !cast.linked) {
        app.toast(ru ? "Телевизор сейчас не подключён." : "The TV isn’t connected right now.");
      }
    }
    return ok;
  };

  /** «Источники» на пульте: смена источника/озвучки текущего фильма или серии без выхода из пульта. */
  const openSourcesForTv = () => {
    const item = cast.activeReceiver?.now || cast.load?.item;
    if (!item) {
      void cast.refresh();
      return;
    }
    const titleId = item.title_id || "";
    if (!titleId) {
      app.toast(ru ? "У этого потока нет карточки в каталоге — выберите фильм через поиск." : "This stream has no catalog entry — pick a film via search.");
      return;
    }
    const series = /series|tv/.test(String(item.kind || "").toLowerCase()) || item.season != null || item.episode != null;
    const title = String(item.title || "");
    openSourcePicker({
      titleId,
      title,
      apiTitle: {
        id: titleId,
        title: { ru: title, en: title },
        kind: series ? "series" : "movie",
        year: item.year ? Number(item.year) : undefined,
      },
      year: item.year ? String(item.year) : undefined,
      series,
      episode: series && item.episode != null ? { season: item.season ?? 1, episode: item.episode } : undefined,
      poster: item.poster || undefined,
    });
  };

  return (
    <div className={`page tv-page${view === "tv" && linked && receiver ? " tv-page--remote" : ""}`}>
      <header className="page-head tv-head">
        <div>
          <div className="eyebrow page-head__eyebrow">{ru ? "Телевизор" : "TV"}</div>
          <h1 className="page-title">
            {view === "tv"
              ? linked ? (ru ? "Ваш пульт" : "Your remote") : ru ? "Большой экран" : "The big screen"
              : ru ? "Где смотреть" : "Where to watch"}
          </h1>
          <p className="page-head__sub">
            {view === "tv"
              ? ru
                ? "Фильмы запускаются на телевизоре, а управление остаётся в приложении."
                : "Films play on your TV while the controls stay in this app."
              : ru
                ? "Плеер работает прямо в KADR. Переключите вывод, когда захотите смотреть на телевизоре."
                : "Playback happens right inside KADR. Switch the output whenever you want to watch on TV."}
          </p>
        </div>
      </header>

      <div className="tv-output">
        <Segmented<OutputMode>
          ariaLabel={ru ? "Куда выводить видео" : "Where to play video"}
          value={view}
          onChange={(mode) => onPickOutput(mode)}
          options={[
            {
              value: "device",
              label: (
                <span className="tv-output__opt">
                  <Smartphone size={16} strokeWidth={1.7} aria-hidden="true" />
                  <span>
                    <strong>{ru ? "На этом устройстве" : "This device"}</strong>
                    <em>{ru ? "плеер внутри приложения" : "in-app player"}</em>
                  </span>
                </span>
              ),
            },
            {
              value: "tv",
              label: (
                <span className="tv-output__opt">
                  <Tv size={16} strokeWidth={1.7} aria-hidden="true" />
                  <span>
                    <strong>{ru ? "На телевизоре" : "On TV"}</strong>
                    <em>
                      {cast.linked
                        ? (online ? cast.activeReceiver?.name || (ru ? "подключён" : "connected") : `${cast.activeReceiver?.name || (ru ? "ТВ" : "TV")} · ${ru ? "не в сети" : "offline"}`)
                        : ru ? "пульт и трансляция" : "remote & casting"}
                    </em>
                  </span>
                </span>
              ),
            },
          ]}
        />
      </div>

      {view === "device" ? (
        <section className="tv-device" aria-label={ru ? "Плеер на этом устройстве" : "Player on this device"}>
          <div className="tv-device__art" aria-hidden="true">
            <div className="tv-device__glow" />
            <div className="tv-device__screen">
              <span className="tv-device__play"><Play size={28} fill="currentColor" strokeWidth={0} /></span>
              <span className="tv-device__bar"><span /></span>
            </div>
          </div>
          <div className="tv-device__body">
            <div className="eyebrow">{ru ? "Онлайн-плеер" : "Online player"}</div>
            <h2 className="tv-device__title">{ru ? "Смотрите прямо здесь — на телефоне или компьютере" : "Watch right here — on your phone or computer"}</h2>
            <p className="tv-device__text">
              {ru
                ? "Один и тот же интерфейс на всех экранах. Нажмите «Смотреть» у любого фильма или серии — плеер откроется в KADR, с паузой, перемоткой, выбором озвучки и субтитров."
                : "The same interface on every screen. Press “Watch” on any film or episode — playback opens inside KADR with pause, seeking, audio tracks and subtitles."}
            </p>
            <ul className="tv-device__list">
              <li><Play size={15} aria-hidden="true" /> {ru ? "Продолжение с места остановки" : "Resume where you left off"}</li>
              <li><Film size={15} aria-hidden="true" /> {ru ? "Онлайн-источники и сериалы" : "Online sources and series"}</li>
              <li><Tv size={15} aria-hidden="true" /> {ru ? "На телевизор можно переключиться в любой момент" : "You can switch to TV at any time"}</li>
            </ul>
            <div className="tv-device__actions">
              <Button variant="primary" size="lg" onClick={() => navigate("/catalog")}>{ru ? "Открыть каталог" : "Open catalog"} <ChevronRight size={18} aria-hidden="true" /></Button>
              <Button variant="ghost" size="lg" onClick={() => setOutput("tv")}>{ru ? "Смотреть на телевизоре" : "Watch on TV"} <Tv size={17} aria-hidden="true" /></Button>
            </div>
            {cast.linked && cast.activeReceiver && (
              <div className="tv-device__paired">
                <span className={`tv-receiver__dot${online ? " is-online" : ""}`} aria-hidden="true" />
                {ru ? "Подключён телевизор: " : "Paired TV: "}<strong>{cast.activeReceiver.name}</strong>
              </div>
            )}
          </div>
        </section>
      ) : !cast.loaded && !receiver ? (
        <div className="tv-remote tv-remote--loading" aria-busy="true">
          <div className="tv-remote__stage">
            <Skeleton className="tv-skel tv-skel--poster" />
            <div className="tv-skel-body"><Skeleton className="tv-skel tv-skel--line" /><Skeleton className="tv-skel tv-skel--title" /></div>
          </div>
          <Skeleton className="tv-skel tv-skel--pad" />
        </div>
      ) : linked && receiver ? (
        <div className="tv-remote-wrap">
          <CastRemote
            ru={ru}
            receiver={receiver}
            cloud={cast.cloud}
            load={cast.load}
            pendingRequest={cast.pendingRequest}
            externalBusy={app.tvCastStatus.busy}
            externalError={app.tvCastStatus.error}
            queuedTitle={queuedTitle}
            onRetry={pendingQueued ? retryPending : undefined}
            onDismissError={app.clearTvCastError}
            onCommand={(input, id) => cast.command(input, id)}
            onStop={() => cast.stop()}
            onRelease={() => cast.release()}
            onRefresh={() => void cast.refresh()}
            onToast={app.toast}
            onClearPending={() => void cast.clearPending()}
            onPlayIdle={() => {
              if (app.tvCastStatus.busy) return undefined;
              if (app.pendingTv) return app.startTvPlay(app.pendingTv);
              return false;
            }}
            onPickEpisode={pickEpisodeForTv}
            onOpenSources={openSourcesForTv}
          />

          <div className="tv-morebar">
            <button
              type="button"
              className="tv-linkbtn"
              onClick={() => { setShowDevices((v) => !v); void cast.refresh(); }}
              aria-expanded={showDevices}
            >
              <Tv size={15} aria-hidden="true" /> {ru ? "Подключить другой телевизор" : "Connect another TV"}
            </button>
            <span className="tv-morebar__hint">
              <MonitorPlay size={14} aria-hidden="true" /> {ru ? "Код с экрана ТВ нужен только если автопоиск не сработал." : "A TV code is only needed if auto-discovery didn’t work."}
            </span>
          </div>

          {showDevices && (
            <div className="tv-more">
              <div className="tv-more__head">
                <div>
                  <div className="tv-more__title">{ru ? "Подключиться к другому экрану" : "Pair with another screen"}</div>
                  <p className="tv-more__hint">{ru ? "Выберите найденный телевизор или введите код с его экрана — текущая связь заменится." : "Pick a discovered TV or enter the code from its screen — it replaces the current link."}</p>
                </div>
                <Button variant="quiet" size="sm" onClick={() => { setShowDevices(false); void cast.refresh(); }}><RefreshCw size={15} aria-hidden="true" /> {ru ? "Обновить" : "Refresh"}</Button>
              </div>
              <ConnectFlow />
            </div>
          )}
        </div>
      ) : (
        <div className="tv-connect-wrap">
          {app.tvCastStatus.error && (
            <div className="tv-error" role="alert">
              <span>{app.tvCastStatus.error}</span>
              <span className="tv-remote__alert-actions">
                {pendingQueued && <button type="button" onClick={retryPending} disabled={app.tvCastStatus.busy}>{ru ? "Повторить" : "Retry"}</button>}
                <button type="button" onClick={app.clearTvCastError}>{ru ? "Скрыть" : "Dismiss"}</button>
              </span>
            </div>
          )}
          {pendingQueued && (
            <div className="tv-pending tv-pending--page">
              <div className="tv-pending__eyebrow">{ru ? "Ждёт отправки" : "Queued"}</div>
              <div className="tv-pending__name">{queuedTitle || (ru ? "Выбранный фильм" : "Selected film")}</div>
              <p className="tv-pending__text">
                {ru
                  ? "Подключите телевизор — и фильм запустится на нём сразу после ввода кода."
                  : "Pair your TV and the film will start on it as soon as the code is accepted."}
              </p>
            </div>
          )}
          <div className="tv-connect-card">
            <div className="tv-connect-card__head">
              <span className="tv-connect-card__icon" aria-hidden="true"><Power size={20} strokeWidth={1.6} /></span>
              <div>
                <h2 className="tv-connect-card__title">{ru ? "Подключите телевизор" : "Connect your TV"}</h2>
                <p className="tv-connect-card__sub">
                  {ru
                    ? "Откройте KADR‑ТВ на телевизоре в той же Wi‑Fi сети — телефон найдёт его сам. Код нужен только для ручного подключения."
                    : "Open KADR TV on your television on the same Wi-Fi network — this phone will find it automatically. A code is only needed for manual pairing."}
                </p>
              </div>
            </div>
            <ConnectFlow autoFocus={false} />
          </div>
          {tvUrl && !cast.cloud && (
            <div className="tv-bookmark" role="note">
              <div className="tv-bookmark__head">
                <span className="tv-bookmark__kicker">{ru ? "Адрес для телевизора" : "TV address"}</span>
                <span className="tv-bookmark__badge">{ru ? "прямой IP в вашей Wi‑Fi сети" : "direct IP on your Wi‑Fi"}</span>
              </div>
              <div className="tv-bookmark__row">
                <code className="tv-bookmark__url" data-tv-url="">{tvUrl}</code>
                <button type="button" className="tv-bookmark__copy" onClick={() => void copyText(tvUrl, setCopiedTvUrl)}>
                  {copiedTvUrl ? (ru ? "Скопировано" : "Copied") : ru ? "Скопировать" : "Copy"}
                </button>
              </div>
              <p className="tv-bookmark__hint">
                {ru
                  ? "Откройте этот адрес в браузере на телевизоре или ТВ‑приставке в той же Wi‑Fi сети. Это прямой IP телефона — адреса с окончанием .local для него не нужны."
                  : "Open this address in the browser on the TV or TV box on the same Wi‑Fi network. This is the phone’s direct IP — no .local name lookup is needed."}
              </p>
            </div>
          )}
          <div className="tv-connect-foot">
            <button type="button" className="tv-linkbtn" onClick={() => app.openTvSheet("pair")}>
              <KeyRound size={15} aria-hidden="true" /> {ru ? "Ввести код в отдельном окне" : "Enter code in a dialog"}
            </button>
            <span className="tv-connect-foot__sep" aria-hidden="true">·</span>
            <span className="tv-connect-foot__hint"><Cloud size={14} aria-hidden="true" /> {ru ? "Плеер на этом устройстве остаётся доступен — переключите вывод выше." : "In-app playback stays available — switch the output above."}</span>
          </div>
        </div>
      )}
    </div>
  );
}
