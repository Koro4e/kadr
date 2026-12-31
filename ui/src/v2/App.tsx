import { useDpad } from "./lib/dpad";
import { useEffect, useMemo, useState } from "react";
import {
  Bookmark,
  CircleAlert,
  House,
  LayoutGrid,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Smartphone,
  Tv,
} from "lucide-react";
import { AppProvider, useApp } from "./state/AppContext";
import { navigate, useRoute, useScrollOnNavigate, type Route } from "./lib/router";
import { cn } from "./lib/cn";
import { Button } from "./components/ui";
import { TvConnectSheet } from "./components/TvConnectSheet";
import { SourcePickerSheet } from "./components/SourcePickerSheet";
import { useSourceLaunchRev } from "./lib/sourcePicker";
import HomePage from "./pages/HomePage";
import CatalogPage from "./pages/CatalogPage";
import SearchPage from "./pages/SearchPage";
import DetailPage from "./pages/DetailPage";
import PlayerPage from "./pages/PlayerPage";
import MyPage from "./pages/MyPage";
import SettingsPage from "./pages/SettingsPage";
import TvPage from "./pages/TvPage";

type NavItem = {
  key: string;
  to: string;
  label: string;
  icon: typeof House;
  isActive: (r: Route) => boolean;
};

const NAV: NavItem[] = [
  { key: "home", to: "/", label: "Главная", icon: House, isActive: (r) => r.name === "home" },
  { key: "catalog", to: "/catalog", label: "Каталог", icon: LayoutGrid, isActive: (r) => r.name === "catalog" || r.name === "title" },
  { key: "search", to: "/search", label: "Поиск", icon: Search, isActive: (r) => r.name === "search" },
  { key: "mine", to: "/mine", label: "Моё", icon: Bookmark, isActive: (r) => r.name === "mine" },
  { key: "tv", to: "/tv", label: "Телевизор", icon: Tv, isActive: (r) => r.name === "tv" },
];

function Brand() {
  return (
    <a className="brand" href="#/" aria-label="KADR — на главную">
      <span className="brand__frame" aria-hidden="true">
        KADR
      </span>
    </a>
  );
}

/** Экраны, где под шапкой лежит кадр фильма: шапка прозрачна, пока страница не прокручена. */
function useHeaderOnImage(route: Route): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 24);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  return (route.name === "home" || route.name === "title") && !scrolled;
}

function TopNav({ route }: { route: Route }) {
  const { output, cast } = useApp();
  const tvMode = output === "tv";
  const linked = cast.linked;

  const outputLabel = tvMode ? (linked && cast.activeReceiver?.name) || "ТВ не подключён" : "На этом устройстве";
  return (
    <header className="topbar">
      <Brand />
      <nav className="topbar__nav" aria-label="Основная навигация">
        {NAV.map((item) => {
          const active = item.isActive(route);
          return (
            <a key={item.key} href={`#${item.to}`} className={cn("topbar__link", active && "is-active")} aria-current={active ? "page" : undefined}>
              <item.icon size={24} strokeWidth={active ? 2.25 : 1.8} aria-hidden="true" />
              {item.label}
            </a>
          );
        })}
      </nav>
      <div className="topbar__tools">
        <a
          href="#/tv"
          className={cn("topbar__output", tvMode && "is-tv")}
          aria-label={tvMode ? `Видео идёт на телевизор: ${outputLabel}. Открыть управление` : "Видео идёт на это устройство. Открыть управление"}
          title={outputLabel}
        >
          {tvMode ? <Tv size={18} strokeWidth={1.9} aria-hidden="true" /> : <Smartphone size={18} strokeWidth={1.9} aria-hidden="true" />}
          <span className="topbar__output-label">{tvMode ? "На ТВ" : "Устройство"}</span>
          {tvMode && <span className={cn("topbar__dot", linked && "is-on")} aria-hidden="true" />}
        </a>
        <a href="#/settings" className={cn("topbar__icon", route.name === "settings" && "is-active")} aria-current={route.name === "settings" ? "page" : undefined} aria-label="Настройки" title="Настройки">
          <SettingsIcon size={22} strokeWidth={1.8} aria-hidden="true" />Настройки
        </a>
      </div>
    </header>
  );
}

function MobileTop({ route }: { route: Route }) {
  const { output, cast } = useApp();
  const tvMode = output === "tv";
  const onImage = useHeaderOnImage(route);
  return (
    <header className={cn("mobile-top", onImage && "mobile-top--clear")}>
      <Brand />
      <div className="mobile-top__actions">
        <a
          href="#/tv"
          className={cn("mobile-top__btn", tvMode && "is-tv")}
          aria-label={tvMode ? (cast.linked ? "Телевизор подключён — пульт" : "Телевизор не подключён — подключить") : "Смотреть на телевизоре"}
        >
          <Tv size={21} strokeWidth={1.8} />
          {tvMode && <span className={cn("topbar__dot", cast.linked && "is-on")} aria-hidden="true" />}
        </a>
        <a href="#/settings" className={cn("mobile-top__btn", route.name === "settings" && "is-tv")} aria-label="Настройки">
          <SettingsIcon size={21} strokeWidth={1.8} />
        </a>
      </div>
    </header>
  );
}

function BottomNav({ route }: { route: Route }) {
  return (
    <nav className="bottom-nav" aria-label="Навигация">
      <div className="bottom-nav__inner">
        {NAV.map((item) => {
          const Icon = item.icon;
          const active = item.isActive(route);
          return (
            <a key={item.key} href={`#${item.to}`} className={cn("bottom-nav__link", active && "is-active")} aria-current={active ? "page" : undefined}>
              <span className="bottom-nav__icon"><Icon size={21} strokeWidth={active ? 2.1 : 1.7} /></span>
              <span>{item.key === "tv" ? "ТВ" : item.label}</span>
            </a>
          );
        })}
      </div>
    </nav>
  );
}

function NotFound() {
  return (
    <div className="page page--narrow">
      <div className="empty" style={{ paddingTop: 120 }}>
        <div className="empty__title">Страница не найдена</div>
        <p className="empty__text">Возможно, ссылка устарела. Вернитесь на главную и попробуйте снова.</p>
        <a className="btn btn--primary" href="#/" style={{ marginTop: 10 }}>На главную</a>
      </div>
    </div>
  );
}

function Shell() {
  const app = useApp();
  const { route, raw } = useRoute();
  useScrollOnNavigate(raw);
  useDpad(raw);
  const launchRev = useSourceLaunchRev();

  const isWatch = route.name === "watch";
  const tvOutput = app.output === "tv";

  // A /watch route has no inline player when the output is a TV. Send the user to the
  // TV remote (replace: Back must not bounce into this route again). The shell renders
  // the full TV page right away, so there is never an empty black `.player` frame.
  useEffect(() => {
    if (route.name === "watch" && tvOutput) navigate("/tv", { replace: true });
  }, [route.name, tvOutput]);

  // Unknown/stale hashes (empty history entry, truncated link) fall back to the home
  // screen with replace instead of trapping the app on an empty route.
  const notFoundRaw = route.name === "notfound" ? route.raw : "";
  useEffect(() => {
    if (notFoundRaw !== "") navigate("/", { replace: true });
  }, [notFoundRaw]);

  const page = useMemo(() => {
    switch (route.name) {
      case "home":
        return <HomePage />;
      case "catalog":
        return <CatalogPage key={route.kind ?? "all"} initialKind={route.kind} />;
      case "search":
        return <SearchPage />;
      case "mine":
        return <MyPage tab={route.tab} />;
      case "settings":
        return <SettingsPage section={route.section} />;
      case "title":
        return <DetailPage key={route.id} id={route.id} />;
      case "tv":
        return <TvPage />;
      case "watch":
        // TV output: full TV remote instead of an empty hidden player.
        if (tvOutput) return <TvPage />;
        return <PlayerPage key={`${route.id}:${route.season ?? ""}:${route.episode ?? ""}#${launchRev}`} id={route.id} season={route.season} episode={route.episode} position={route.position} source={route.source} />;
      default:
        return <NotFound />;
    }
  }, [route, launchRev, tvOutput]);

  if (app.loading) {
    return (
      <div className="boot" role="status" aria-live="polite">
        <span className="brand__frame boot__frame" aria-hidden="true">KADR</span>
        <span className="boot__bar" aria-hidden="true" />
        <span className="sr-only">Загружаем KADR</span>
      </div>
    );
  }

  if (app.error && app.catalog.length === 0) {
    return (
      <div className="boot" role="alert">
        <div className="boot__error">
          <CircleAlert size={30} strokeWidth={1.4} className="muted" />
          <h1>Нет связи с KADR</h1>
          <p>{app.error}</p>
          <Button variant="primary" onClick={() => void app.reload()}>
            <RefreshCw size={16} strokeWidth={1.8} />
            Попробовать снова
          </Button>
        </div>
      </div>
    );
  }

  if (isWatch && !tvOutput) {
    return (
      <>
        <div className="app-content" style={{ paddingBottom: 0 }}>
          {page}
        </div>
        {/* Шит «Выберите источник» доступен и поверх плеера («Другой источник» / выбор из ошибки). */}
        <SourcePickerSheet />
        {app.toastMessage && (
          <div className="toast" role="status" aria-live="polite">
            {app.toastMessage}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="app-shell">
      <TopNav route={route} />
      <div className="app-main">
        <MobileTop route={route} />
        <main className="app-content" id="main">
          {page}
        </main>
      </div>
      <BottomNav route={route} />
      <SourcePickerSheet />
      <TvConnectSheet />
      {app.toastMessage && (
        <div className="toast" role="status" aria-live="polite">
          {app.toastMessage}
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
