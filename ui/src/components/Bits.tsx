type CreditProps = {
  lang: "ru" | "en";
  compact?: boolean;
};

export function TmdbCredit({ lang, compact }: CreditProps) {
  return (
    <p className={"tmdb-credit" + (compact ? " tmdb-credit-compact" : "")}>
      <a
        className="tmdb-credit-mark"
        href="https://www.themoviedb.org/"
        target="_blank"
        rel="noreferrer"
        aria-label="TMDB"
      >
        TMDB
      </a>
      <span>
        {lang === "ru" ? "Данные и изображения: TMDB. " : ""}
        This product uses the TMDB API but is not endorsed or certified by TMDB.
      </span>
    </p>
  );
}
