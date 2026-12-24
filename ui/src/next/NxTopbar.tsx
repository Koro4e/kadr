import { useEffect, useState } from "react";
import { Menu, Search, Settings2 } from "lucide-react";

type NxTopbarProps = {
  page: number;
  nav: { label: string }[];
  onNav: (p: number) => void;
  onMenu: () => void;
  onSettings: () => void;
  onSearchFocus: () => void;
  kidsActive: boolean;
  onHall: boolean;
  titleCount: number;
  ru: boolean;
};

const NAV_KEYS = ["home", "films", "series", "mine", "search", "plugins"];

/**
 * KADR «Афиша и Зал» — шапка-программа.
 * На главной поверх кадра прозрачная (светлый текст), на остальных — бумага.
 * Пункты ведут через тот же go(p), что и «Дымка», поэтому логика/kids-PIN не дублируется.
 */
export function NxTopbar(props: NxTopbarProps) {
  const { page, nav, onNav, onMenu, onSettings, onSearchFocus, onHall, titleCount, ru } = props;
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const pane = document.querySelector<HTMLElement>(".main-pane");
    if (!pane) return;
    const onScroll = () => setScrolled(pane.scrollTop > 24);
    onScroll();
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => pane.removeEventListener("scroll", onScroll);
  }, [page]);

  const solid = !onHall || scrolled;

  return (
    <header
      className={"nx-top" + (onHall ? " is-home" : "") + (solid ? " is-solid" : " is-over")}
      data-nx="topbar"
    >
      <a
        className="nx-top__brand"
        href="#/"
        onClick={(e) => {
          e.preventDefault();
          onNav(0);
        }}
        aria-label={ru ? "KADR — на главную" : "KADR — home"}
      >
        <span className="nx-top__mark" aria-hidden="true">K</span>
        <span className="nx-top__word">KADR</span>
        <span className="nx-top__sub" aria-hidden="true">{ru ? "частный кинотеатр" : "private cinema"}</span>
      </a>

      <nav className="nx-top__nav" aria-label={ru ? "Разделы" : "Sections"}>
        {nav.map((item, p) =>
          p === 4 ? null : (
            <button
              key={NAV_KEYS[p] ?? p}
              type="button"
              className={"nx-top__link" + (page === p ? " is-active" : "")}
              aria-current={page === p ? "page" : undefined}
              onClick={() => onNav(p)}
            >
              {item.label}
            </button>
          ),
        )}
      </nav>

      <div className="nx-top__tools">
        <button type="button" className="nx-top__icon" aria-label={ru ? "Поиск" : "Search"} onClick={() => { onNav(4); onSearchFocus(); }}>
          <Search size={19} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button type="button" className="nx-top__icon nx-top__icon--menu" aria-label={ru ? "Меню" : "Menu"} onClick={onMenu}>
          <Menu size={20} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button type="button" className="nx-top__icon" aria-label={ru ? "Настройки" : "Settings"} onClick={onSettings}>
          <Settings2 size={19} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <span className="nx-top__count nx-mono" aria-hidden="true">
          {String(titleCount).padStart(2, "0")} {ru ? "в программе" : "titles"}
        </span>
      </div>
    </header>
  );
}
