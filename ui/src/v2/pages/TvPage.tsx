import { useEffect, useMemo, useState } from "react";
import { CircleAlert, Film, KeyRound, Play, RefreshCw, Smartphone, Tv } from "lucide-react";
import { resolveArtwork } from "../../artworkUrls";
import { displayTitle } from "../../data";
import { CastRemote } from "../../cast/CastRemote";
import { useApp } from "../state/AppContext";
import { useAmbient } from "../lib/ambient";
import { resolvedTheme, usePrefs } from "../lib/prefs";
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

  // Кадр фильма, который сейчас на телевизоре: он же задаёт цвет прогресса и света.
  const remoteView = view === "tv" && linked && Boolean(receiver);
  const nowItem = receiver?.now || cast.load?.item;
  const nowTitle = nowItem?.title_id ? app.catalogById.get(nowItem.title_id) : undefined;
  const nowArt = nowTitle ? resolveArtwork(nowTitle) : { poster: null, backdrop: null };
  const nowImage = nowArt.backdrop ?? nowItem?.poster ?? null;
  const deviceArt = useMemo(() => {
    for (const title of app.catalog) {
      const art = resolveArtwork(title).backdrop;
      if (art) return art;
    }
    return null;
  }, [app.catalog]);
  const [brokenDeviceArt, setBrokenDeviceArt] = useState<string | null>(null);
  const showDeviceArt = Boolean(deviceArt) && brokenDeviceArt !== deviceArt;
  useAmbient(remoteView ? nowImage : null, resolvedTheme(usePrefs().theme));

  return (
    <div className={`page tv-page${remoteView ? " tv-page--remote" : ""}`}>
      <header className="page-head tv-head">
        <div className="tv-head__text">
          <h1 className="page-title">
            {view === "tv"
              ? linked ? (ru ? "Ваш пульт" : "Your remote") : ru ? "Большой экран" : "The big screen"
              : ru ? "Где смотреть" : "Where to watch"}
          </h1>
          {!remoteView && (
            <p className="page-head__sub">
              {view === "tv"
                ? ru
                  ? "Откройте KADR‑ТВ на телевизоре в той же Wi‑Fi сети — телефон найдёт его сам. Фильм пойдёт на экране, а управление останется в приложении."
                  : "Open KADR TV on your television on the same Wi-Fi network — this phone will find it automatically. The film plays on the TV while the controls stay in this app."
                : ru
                  ? "Плеер работает прямо в KADR. Переключите вывод, когда захотите смотреть на телевизоре."
                  : "Playback happens right inside KADR. Switch the output whenever you want to watch on TV."}
            </p>
          )}
        </div>
        <Segmented<OutputMode>
          className="tv-output"
          ariaLabel={ru ? "Куда выводить видео" : "Where to play video"}
          value={view}
          onChange={(mode) => onPickOutput(mode)}
          options={[
            {
              value: "device",
              title: ru ? "Плеер внутри приложения" : "In-app player",
              label: <><Smartphone size={17} aria-hidden="true" /> {ru ? "На этом устройстве" : "This device"}</>,
            },
            {
              value: "tv",
              title: cast.linked
                ? `${cast.activeReceiver?.name || (ru ? "ТВ" : "TV")}${online ? "" : ` · ${ru ? "не в сети" : "offline"}`}`
                : ru ? "Пульт и трансляция" : "Remote & casting",
              label: <><Tv size={17} aria-hidden="true" /> {ru ? "На телевизоре" : "On TV"}</>,
            },
          ]}
        />
      </header>

      {view === "device" ? (
        <section className={`tv-device${showDeviceArt ? " on-image" : ""}`} aria-label={ru ? "Плеер на этом устройстве" : "Player on this device"}>
          {showDeviceArt && deviceArt && (
            <div className="tv-device__media" aria-hidden="true">
              <img src={deviceArt} alt="" onError={() => setBrokenDeviceArt(deviceArt)} />
            </div>
          )}
          <div className="tv-device__body">
            <h2 className="tv-device__title">{ru ? "Смотрите прямо здесь" : "Watch right here"}</h2>
            <p className="tv-device__text">
              {ru
                ? "Нажмите «Смотреть» у любого фильма или серии — на телефоне или компьютере плеер откроется в KADR, с паузой, перемоткой, выбором озвучки и субтитров."
                : "Press “Watch” on any film or episode — on your phone or computer, playback opens inside KADR with pause, seeking, audio tracks and subtitles."}
            </p>
            <ul className="tv-device__list">
              <li><Play size={17} aria-hidden="true" /> {ru ? "Продолжение с места остановки" : "Resume where you left off"}</li>
              <li><Film size={17} aria-hidden="true" /> {ru ? "Онлайн-источники и сериалы" : "Online sources and series"}</li>
              <li><Tv size={17} aria-hidden="true" /> {ru ? "На телевизор можно переключиться в любой момент" : "You can switch to TV at any time"}</li>
            </ul>
            <div className="tv-device__actions">
              <Button variant="primary" size="lg" onClick={() => navigate("/catalog")}>{ru ? "Открыть каталог" : "Open catalog"}</Button>
              <Button size="lg" onClick={() => setOutput("tv")}><Tv size={18} aria-hidden="true" /> {ru ? "Смотреть на телевизоре" : "Watch on TV"}</Button>
            </div>
            {cast.linked && cast.activeReceiver && (
              <p className="tv-device__paired">
                {ru ? "Подключён телевизор: " : "Paired TV: "}<strong>{cast.activeReceiver.name}</strong>
                {!online && (ru ? ", не в сети" : ", offline")}
              </p>
            )}
          </div>
        </section>
      ) : !cast.loaded && !receiver ? (
        <div className="tv-remote__grid tv-loading" aria-busy="true" aria-label={ru ? "Загрузка" : "Loading"}>
          <Skeleton className="tv-loading__stage" />
          <div className="tv-loading__pad">
            <Skeleton className="tv-loading__main" />
            <Skeleton /><Skeleton /><Skeleton />
          </div>
        </div>
      ) : linked && receiver ? (
        <>
          <CastRemote
            ru={ru}
            receiver={receiver}
            cloud={cast.cloud}
            load={cast.load}
            backdrop={nowArt.backdrop}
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
            <Button
              aria-expanded={showDevices}
              onClick={() => { setShowDevices((v) => !v); void cast.refresh(); }}
            >
              <Tv size={18} aria-hidden="true" /> {ru ? "Подключить другой телевизор" : "Connect another TV"}
            </Button>
            <Button variant="quiet" onClick={() => void cast.refresh()}>
              <RefreshCw size={17} aria-hidden="true" /> {ru ? "Обновить" : "Refresh"}
            </Button>
          </div>

          {showDevices && (
            <section className="tv-more">
              <h2 className="tv-more__title">{ru ? "Другой экран" : "Another screen"}</h2>
              <p className="tv-more__hint">{ru ? "Выберите найденный телевизор или введите код с его экрана — текущая связь заменится." : "Pick a discovered TV or enter the code from its screen — it replaces the current link."}</p>
              <ConnectFlow address={tvUrl} />
            </section>
          )}
        </>
      ) : (
        <div className="tv-setup">
          {app.tvCastStatus.error && (
            <div className="tv-error" role="alert">
              <CircleAlert size={18} aria-hidden="true" />
              <span className="tv-error__text">{app.tvCastStatus.error}</span>
              <span className="tv-error__actions">
                {pendingQueued && <button type="button" className="btn btn--sm" onClick={retryPending} disabled={app.tvCastStatus.busy}>{ru ? "Повторить" : "Retry"}</button>}
                <button type="button" className="btn btn--sm" onClick={app.clearTvCastError}>{ru ? "Скрыть" : "Dismiss"}</button>
              </span>
            </div>
          )}
          {pendingQueued && (
            <div className="tv-pending">
              <div className="tv-pending__label">{ru ? "Ждёт отправки" : "Queued"}</div>
              <div className="tv-pending__name">{queuedTitle || (ru ? "Выбранный фильм" : "Selected film")}</div>
              <p className="tv-pending__text">
                {ru
                  ? "Подключите телевизор — и фильм запустится на нём сразу."
                  : "Pair your TV and the film will start on it right away."}
              </p>
            </div>
          )}
          <h2 className="sr-only">{ru ? "Подключите телевизор" : "Connect your TV"}</h2>
          <ConnectFlow autoFocus={false} address={tvUrl} />
          <div className="tv-setup__foot">
            <Button variant="quiet" onClick={() => app.openTvSheet("pair")}>
              <KeyRound size={17} aria-hidden="true" /> {ru ? "Ввести код в отдельном окне" : "Enter code in a dialog"}
            </Button>
            <p>{ru ? "Плеер на этом устройстве остаётся доступен — переключите вывод выше." : "In-app playback stays available — switch the output above."}</p>
          </div>
        </div>
      )}
    </div>
  );
}
