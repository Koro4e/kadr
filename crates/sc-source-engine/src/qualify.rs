//! Strict title qualification for source candidates.
//!
//! Providers match by free-text query only, so a search for a 2026 series can
//! return the 2001 film with the same name. When a query carries the intended
//! `kind`/`year` (the UI passes them from the title detail page), every
//! provider row is checked before it is resolved:
//!
//! * kind must match (`movie` vs `series`), inferred from the provider `kind`
//!   field, the URL slug or title markers;
//! * year must match when both sides are known (movies ±1, series start year
//!   −1..+2); a missing candidate year is accepted only when kind + title are
//!   unambiguous;
//! * title must equal the requested or original title; a longer provider title
//!   is allowed only when the extra part is a part/season marker
//!   («часть 2», «сезон 1», «part II»), never a different subtitle/sequel.
//!
//! Queries without any qualifier (manual free-text search) are left untouched.

use crate::models::{CatalogItem, SearchQuery};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Movie,
    Series,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Movie => "movie",
            Kind::Series => "series",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Qualified {
    pub accepted: bool,
    /// Machine-readable reject reason; `ok` or `unverified_metadata` when accepted.
    pub code: &'static str,
    pub reason: String,
    pub kind: Option<Kind>,
    pub year: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RejectedItem {
    pub provider: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub code: String,
    pub reason: String,
}

pub fn parse_kind(raw: &str) -> Option<Kind> {
    let k = raw.trim().to_lowercase();
    match k.as_str() {
        "movie" | "film" | "movies" | "фильм" | "кино" => Some(Kind::Movie),
        "series" | "tv" | "show" | "serial" | "сериал" | "тв" => Some(Kind::Series),
        _ => None,
    }
}

fn kind_from_url(url: &str) -> Option<Kind> {
    let lower = url.to_lowercase();
    let path = lower.split(['?', '#']).next().unwrap_or(&lower);
    let series_markers = [
        "/serial", "/series", "/tv/", "/tv-", "/shows/", "-serial", "serialy/", "/season",
    ];
    let movie_markers = ["/film", "/movie", "/movies/", "/filmy/", "-film-", "/video/"];
    if series_markers.iter().any(|m| path.contains(m)) {
        return Some(Kind::Series);
    }
    if movie_markers.iter().any(|m| path.contains(m)) {
        return Some(Kind::Movie);
    }
    None
}

fn kind_from_title(title: &str) -> Option<Kind> {
    let lower = fold_text(title);
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let has_series_marker = tokens.iter().any(|t| {
        matches!(*t, "сериал" | "сериала" | "сериалы" | "сезон" | "сезона" | "сезоны" | "season" | "series")
    });
    if has_series_marker {
        return Some(Kind::Series);
    }
    // s01e02 / s1e2 token
    if tokens.iter().any(|t| {
        let b = t.as_bytes();
        b.len() >= 4
            && b[0] == b's'
            && b.iter().skip(1).take_while(|c| c.is_ascii_digit()).count() > 0
            && t.contains('e')
    }) {
        return Some(Kind::Series);
    }
    let has_movie_marker = tokens.iter().any(|t| matches!(*t, "фильм" | "movie"));
    if has_movie_marker {
        return Some(Kind::Movie);
    }
    None
}

fn plausible_year(n: u32) -> Option<u16> {
    (1888..=2035).contains(&n).then_some(n as u16)
}

/// First plausible 4-digit year in a free-form string (field, title or URL).
pub fn parse_year(raw: &str) -> Option<u16> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            // Do not read a year out of a longer numeric id (327760, 40589).
            if i - start == 4 {
                if let Ok(n) = raw[start..i].parse::<u32>() {
                    if let Some(y) = plausible_year(n) {
                        return Some(y);
                    }
                }
            }
        } else {
            i += 1;
        }
    }
    None
}

fn year_from_title(title: &str) -> Option<u16> {
    // Prefer a year in parentheses/brackets: "Гарри Поттер (2026)".
    for (open, close) in [('(', ')'), ('[', ']')] {
        let mut rest = title;
        while let Some(a) = rest.find(open) {
            let after = &rest[a + open.len_utf8()..];
            let Some(b) = after.find(close) else { break };
            if let Some(year) = parse_year(&after[..b]) {
                return Some(year);
            }
            rest = &after[b + close.len_utf8()..];
        }
    }
    // Standalone 4-digit token anywhere: "Серіал Гаррі Поттер (2026) 1 сезон".
    parse_year(title)
}

/// Lowercase, fold ё→е and Ukrainian і/ї/є/ґ to Russian letters so provider
/// spellings («Гаррі Поттер») match the library title («Гарри Поттер»).
fn fold_text(raw: &str) -> String {
    raw.to_lowercase()
        .replace('ё', "е")
        .replace(['і', 'ї'], "и")
        .replace('є', "е")
        .replace('ґ', "г")
        // Ukrainian spelling of -ця endings («Матриця» → «матрица»).
        .replace("ця", "ца")
}

/// Small Russian↔Ukrainian title-word map. Ukrainian catalogs localize film
/// titles lexically («Людина-павук» vs «Человек-паук»), so letter folding alone
/// cannot match them. Words are listed in folded form (after `fold_text`).
/// This is intentionally a title glossary, not a general translator.
const UK_RU_WORDS: &[(&str, &str)] = &[
    ("людина", "человек"), ("павук", "паук"), ("новий", "новый"), ("нова", "новая"),
    ("нове", "новое"), ("нові", "новые"), ("початок", "начало"), ("камiнь", "камень"),
    ("камень", "камень"), ("философський", "философский"), ("таемна", "тайная"),
    ("таемний", "тайный"), ("таемниця", "тайна"), ("кимната", "комната"),
    ("дарів", "даров"), ("смерті", "смерти"), ("частина", "часть"), ("частини", "части"),
    ("крізь", "сквозь"), ("всесвіт", "вселенную"), ("всесвіту", "вселенной"),
    ("додому", "домой"), ("шляху", "пути"), ("нема", "нет"), ("неймовірна", "невероятная"),
    ("війна", "война"), ("світ", "мир"), ("зоряні", "звездные"), ("зоряний", "звездный"),
    ("зірки", "звезды"), ("історія", "история"), ("пригоди", "приключения"),
    ("хлопець", "парень"), ("дівчина", "девушка"), ("життя", "жизнь"), ("кохання", "любовь"),
    ("надія", "надежда"), ("доля", "судьба"), ("вбивця", "убийца"), ("мисливець", "охотник"),
    ("полювання", "охота"), ("захисник", "защитник"), ("захисники", "защитники"),
    ("месник", "мститель"), ("месники", "мстители"), ("машина", "машина"), ("часу", "времени"),
    ("зворотний", "обратный"), ("відлік", "отсчет"), ("минуле", "прошлое"),
    ("майбутнє", "будущее"), ("привид", "призрак"), ("острів", "остров"), ("ліс", "лес"),
    ("ніч", "ночь"), ("вітер", "ветер"), ("вогонь", "огонь"), ("земля", "земля"),
    ("сонце", "солнце"), ("пісня", "песня"), ("мертвий", "мертвый"), ("живий", "живой"),
    ("пекло", "ад"), ("диявол", "дьявол"), ("свідок", "свидетель"), ("кімната", "комната"),
    ("друзі", "друзья"), ("друг", "друг"), ("сім'я", "семья"), ("батько", "отец"),
    ("мати", "мать"), ("брат", "брат"), ("сестра", "сестра"), ("син", "сын"),
];

/// Translate known Ukrainian title words to Russian, returning whether any
/// token actually changed. Used only as a fallback title matcher.
fn translate_ukrainian(tokens: &[String]) -> (Vec<String>, bool) {
    let mut changed = false;
    let out = tokens
        .iter()
        .map(|t| match UK_RU_WORDS.iter().find(|(uk, _)| uk == t) {
            Some((_, ru)) => {
                if *ru != t.as_str() {
                    changed = true;
                }
                (*ru).to_string()
            }
            None => t.clone(),
        })
        .collect();
    (out, changed)
}

/// Relaxed matcher for localized titles: every request token must appear in
/// order inside the translated candidate title, with a bounded number of
/// extra localized words/aliases (e.g. «Людина-павук: Абсолютно новий день /
/// Людина павук 4»). Only used when the translation glossary actually fired.
fn localized_title_matches(request: &[String], candidate: &[String]) -> bool {
    if request.is_empty() || candidate.len() < request.len() {
        return false;
    }
    let extras = candidate.len() - request.len();
    if extras > 5 {
        return false;
    }
    let mut pos = 0usize;
    for token in request {
        let Some(found) = candidate[pos..].iter().position(|c| c == token) else {
            return false;
        };
        pos += found + 1;
    }
    true
}

fn normalize_title(raw: &str) -> Vec<String> {
    let lower = fold_text(raw);
    // Noise is written in folded form (after `fold_text`), so Ukrainian words
    // are listed as they look after і/ї/є/ґ folding.
    let noise = [
        "смотреть", "дивитися", "дивиться", "онлайн", "бесплатно", "hd", "full", "1080", "1080p",
        "720", "720p", "480", "480p", "4k", "сериал", "сериала", "сериалы", "фильм", "фильма",
        "season", "series", "все", "серии", "серия", "украинскою", "украинской", "украинском",
        "украинский", "украинською", "украинський", "украинськом", "мовою", "языке", "языком",
        "высокой", "высоком", "високий", "високой", "хорошей", "хорошем", "качестве", "якости",
        "в", "у",
    ];
    lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .filter(|t| !noise.contains(t))
        .filter(|t| {
            // Drop standalone plausible year tokens; part/season handling is below.
            !(t.len() == 4 && t.parse::<u32>().ok().and_then(plausible_year).is_some())
        })
        .map(str::to_string)
        .collect()
}

fn is_season_word(token: &str) -> bool {
    matches!(
        token,
        "сезон" | "сезона" | "сезоны" | "сезонов" | "season" | "seasons"
    )
}

fn is_numberish(token: &str) -> bool {
    token.chars().all(|c| c.is_ascii_digit()) && !token.is_empty()
}

/// Drop season groups ("1 сезон", "сезон 1", "season 1") and s01e02 tokens.
fn strip_season_groups(tokens: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(tokens.len());
    let mut i = 0;
    while i < tokens.len() {
        let token = &tokens[i];
        // "N сезон" / "N season"
        if is_numberish(token) && i + 1 < tokens.len() && is_season_word(&tokens[i + 1]) {
            i += 2;
            continue;
        }
        // "сезон N" / "season N"
        if is_season_word(token) {
            i += 1;
            if i < tokens.len() && is_numberish(&tokens[i]) {
                i += 1;
            }
            continue;
        }
        // "s01e02" style token
        if token.starts_with('s')
            && token.contains('e')
            && token.len() > 2
            && token.as_bytes()[1].is_ascii_digit()
        {
            i += 1;
            continue;
        }
        out.push(token.clone());
        i += 1;
    }
    out
}

fn clean_title(raw: &str) -> Vec<String> {
    let cleaned = strip_season_groups(normalize_title(raw));
    if !cleaned.is_empty() {
        return cleaned;
    }
    // A title that is only a number ("1917") must not vanish after year removal.
    fold_text(raw)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

fn is_part_marker(tokens: &[String]) -> bool {
    let Some(first) = tokens.first() else { return false };
    if matches!(
        first.as_str(),
        "часть" | "part" | "глава" | "chapter" | "том" | "выпуск" | "фильм" | "film" | "эпизод" | "episode"
    ) {
        return true;
    }
    tokens.iter().all(|t| {
        t.chars().all(|c| c.is_ascii_digit())
            || matches!(t.as_str(), "i" | "ii" | "iii" | "iv" | "v" | "vi" | "vii" | "viii" | "ix" | "x")
    })
}

fn title_matches(request: &[String], candidate: &[String]) -> bool {
    if request.is_empty() || candidate.is_empty() {
        return false;
    }
    if request == candidate {
        return true;
    }
    // Candidate adds only a part/season marker: "Гарри Поттер" ≈ "Гарри Поттер часть 1".
    if candidate.len() > request.len() && candidate[..request.len()] == request[..] {
        if is_part_marker(&candidate[request.len()..]) {
            return true;
        }
    }
    // Request adds only a part marker and candidate is the base title.
    if request.len() > candidate.len() && request[..candidate.len()] == candidate[..] {
        if is_part_marker(&request[candidate.len()..]) {
            return true;
        }
    }
    false
}

/// True when the query asks for strict qualification (came from a title page).
pub fn query_is_strict(query: &SearchQuery) -> bool {
    query.kind.as_deref().map(|k| !k.trim().is_empty()).unwrap_or(false)
        || query.year.is_some()
        || query.alt_title.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false)
}

pub fn qualify(query: &SearchQuery, item: &CatalogItem) -> Qualified {
    let cand_kind = item
        .kind
        .as_deref()
        .and_then(parse_kind)
        .or_else(|| kind_from_url(&item.item_id))
        .or_else(|| kind_from_title(&item.title));
    let cand_year = item
        .year
        .as_deref()
        .and_then(parse_year)
        .or_else(|| year_from_title(&item.title))
        .or_else(|| parse_year(&item.item_id));

    if !query_is_strict(query) {
        return Qualified {
            accepted: true,
            code: "ok",
            reason: String::new(),
            kind: cand_kind,
            year: cand_year,
        };
    }

    let req_kind = query.kind.as_deref().and_then(parse_kind);
    let req_year = query.year;

    if let (Some(want), Some(got)) = (req_kind, cand_kind) {
        if want != got {
            return Qualified {
                accepted: false,
                code: "kind_mismatch",
                reason: format!("expected {}, provider returned {}", want.as_str(), got.as_str()),
                kind: cand_kind,
                year: cand_year,
            };
        }
    }
    if req_kind == Some(Kind::Series) && cand_kind.is_none() {
        // A bare title without series markers could be the old film with the
        // same name: never auto-offer it for a series request.
        return Qualified {
            accepted: false,
            code: "kind_mismatch",
            reason: "expected series, provider row has no series marker".to_string(),
            kind: cand_kind,
            year: cand_year,
        };
    }

    if let (Some(want), Some(got)) = (req_year, cand_year) {
        let ok = match req_kind {
            Some(Kind::Series) => got + 1 >= want && got <= want + 2,
            _ => got.abs_diff(want) <= 1,
        };
        if !ok {
            return Qualified {
                accepted: false,
                code: "year_mismatch",
                reason: format!("expected {want}, provider returned {got}"),
                kind: cand_kind,
                year: cand_year,
            };
        }
    }

    let cand_title = clean_title(&item.title);
    let mut request_titles = vec![clean_title(&query.q)];
    if let Some(alt) = query.alt_title.as_deref() {
        let alt_clean = clean_title(alt);
        if !alt_clean.is_empty() && !request_titles.contains(&alt_clean) {
            request_titles.push(alt_clean);
        }
    }
    let title_ok = request_titles
        .iter()
        .any(|request| title_matches(request, &cand_title));
    // Localized (Ukrainian) catalogs: try the glossary translation fallback.
    let title_ok = title_ok || {
        let (cand_tr, cand_changed) = translate_ukrainian(&cand_title);
        cand_changed
            && request_titles.iter().any(|request| {
                let (req_tr, _) = translate_ukrainian(request);
                localized_title_matches(&req_tr, &cand_tr)
            })
    };
    if !title_ok {
        return Qualified {
            accepted: false,
            code: "title_mismatch",
            reason: format!("provider title '{}' does not match '{}'", item.title, query.q),
            kind: cand_kind,
            year: cand_year,
        };
    }

    let verified = req_year.is_none() || cand_year.is_some();
    Qualified {
        accepted: true,
        code: if verified { "ok" } else { "unverified_metadata" },
        reason: if verified {
            String::new()
        } else {
            "provider did not expose a year; accepted by exact title + kind".to_string()
        },
        kind: cand_kind,
        year: cand_year,
    }
}

/// Filter provider rows in place, filling parsed `year`/`kind` when missing so
/// resolved candidates carry them to the UI. Returns rejected rows with reasons.
pub fn retain_qualified(query: &SearchQuery, items: &mut Vec<CatalogItem>) -> Vec<RejectedItem> {
    if items.is_empty() {
        return Vec::new();
    }
    let mut accepted = Vec::with_capacity(items.len());
    let mut rejected = Vec::new();
    for mut item in items.drain(..) {
        let verdict = qualify(query, &item);
        if verdict.accepted {
            if item.year.is_none() {
                if let Some(year) = verdict.year {
                    item.year = Some(year.to_string());
                }
            }
            if item.kind.is_none() {
                if let Some(kind) = verdict.kind {
                    item.kind = Some(kind.as_str().to_string());
                }
            }
            accepted.push(item);
        } else {
            rejected.push(RejectedItem {
                provider: String::new(),
                title: item.title,
                year: verdict.year.map(|y| y.to_string()).or(item.year),
                kind: verdict.kind.map(|k| k.as_str().to_string()).or(item.kind),
                code: verdict.code.to_string(),
                reason: verdict.reason,
            });
        }
    }
    *items = accepted;
    rejected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(title: &str, url: &str, kind: Option<&str>, year: Option<&str>) -> CatalogItem {
        CatalogItem {
            item_id: url.to_string(),
            title: title.to_string(),
            subtitle: None,
            year: year.map(str::to_string),
            poster: None,
            kind: kind.map(str::to_string),
        }
    }

    fn strict(q: &str, kind: &str, year: Option<u16>) -> SearchQuery {
        SearchQuery {
            q: q.to_string(),
            page: 1,
            kind: Some(kind.to_string()),
            row: None,
            year,
            alt_title: None,
        }
    }

    #[test]
    fn harry_potter_series_rejects_old_films_and_spin_offs() {
        let q = strict("Гарри Поттер", "series", Some(2026));
        let lf = [
            ("Гарри Поттер: Волшебники выпечки", "https://rh.lordfilm5.pro/serialy/51927-garri-potter-volshebniki-vypechki-2024.html", Some("series")),
            ("Гарри Поттер 20 лет спустя: Возвращение в Хогвартс", "https://rh.lordfilm5.pro/filmy/43835-garri-potter-20-let-spustja-2022.html", Some("movie")),
            ("Гарри Поттер и Дары Смерти: Часть II", "https://rh.lordfilm5.pro/filmy/40589-garri-potter-i-dary-smerti-chast-ii-2011.html", Some("movie")),
            ("Гарри Поттер и Тайная комната", "https://rh.lordfilm5.pro/filmy/40584-garri-potter-i-tajnaja-komnata-2002.html", Some("movie")),
        ];
        for (title, url, kind) in lf {
            let v = qualify(&q, &item(title, url, kind, None));
            assert!(!v.accepted, "{title} should be rejected, got {v:?}");
        }
        // Kinobase returns the right series with no year: accepted as unverified.
        let kb = qualify(
            &q,
            &item("Гарри Поттер", "https://kinobase.org/serial/327760-garri-potter", Some("series"), None),
        );
        assert!(kb.accepted, "{kb:?}");
        assert_eq!(kb.code, "unverified_metadata");
        assert_eq!(kb.year, None);
    }

    #[test]
    fn kind_is_inferred_from_url_and_title() {
        let q = strict("Гарри Поттер", "series", None);
        let ok = qualify(
            &q,
            &item("Гарри Поттер", "https://rh.lordfilm5.pro/serialy/1-garri-potter.html", None, None),
        );
        assert!(ok.accepted);
        assert_eq!(ok.kind, Some(Kind::Series));
        let old_film = qualify(
            &q,
            &item("Гарри Поттер", "https://rh.lordfilm5.pro/filmy/1-garri-potter-2001.html", None, None),
        );
        assert!(!old_film.accepted);
        assert_eq!(old_film.code, "kind_mismatch");
    }

    #[test]
    fn same_title_remake_is_filtered_by_year() {
        let q = strict("Дюна", "movie", Some(2021));
        let old = qualify(&q, &item("Дюна", "https://x/filmy/1-duna-1984.html", Some("movie"), None));
        assert!(!old.accepted);
        assert_eq!(old.code, "year_mismatch");
        let new = qualify(&q, &item("Дюна", "https://x/filmy/1-duna-2021.html", Some("movie"), None));
        assert!(new.accepted);
        // ±1 year tolerance for festival/release differences.
        let near = qualify(&q, &item("Дюна", "https://x/filmy/1-duna.html", Some("movie"), Some("2022")));
        assert!(near.accepted);
    }

    #[test]
    fn part_markers_are_allowed_but_subtitles_are_not() {
        let q = strict("Гарри Поттер", "movie", None);
        let part = qualify(
            &q,
            &item("Гарри Поттер. Часть 1", "https://x/filmy/1-garri-potter-chast-1.html", Some("movie"), None),
        );
        assert!(part.accepted, "{part:?}");
        let other = qualify(
            &q,
            &item("Гарри Поттер и философский камень", "https://x/filmy/1-garri-potter-i-filosofskij-kamen.html", Some("movie"), None),
        );
        assert!(!other.accepted);
        assert_eq!(other.code, "title_mismatch");
    }

    #[test]
    fn ukrainian_decorated_titles_are_folded_and_cleaned() {
        let q = strict("Гарри Поттер", "series", Some(2026));
        let right = qualify(
            &q,
            &item(
                "Серіал Гаррі Поттер (2026) 1 сезон дивитися онлайн українською мовою у високій якості HD",
                "https://eneyida.tv/serial/garri-potter-2026.html",
                None,
                None,
            ),
        );
        assert!(right.accepted, "{right:?}");
        assert_eq!(right.year, Some(2026));
        assert_eq!(right.kind, Some(Kind::Series));
        let spin_off = qualify(
            &q,
            &item(
                "Серіал Гаррі Поттер: Чарівники випічки (2026) 3 сезон дивитися онлайн",
                "https://eneyida.tv/serial/garri-potter-vypechki.html",
                Some("series"),
                None,
            ),
        );
        assert!(!spin_off.accepted);
        assert_eq!(spin_off.code, "title_mismatch");
    }

    #[test]
    fn original_title_matches_too() {
        let mut q = strict("Интерстеллар", "movie", Some(2014));
        q.alt_title = Some("Interstellar".into());
        let v = qualify(
            &q,
            &item("Interstellar (2014)", "https://archive.org/details/interstellar", Some("movie"), None),
        );
        assert!(v.accepted, "{v:?}");
    }

    #[test]
    fn localized_ukrainian_title_matches_russian_request_with_year() {
        let mut q = strict("Человек-паук: Новый день", "movie", Some(2026));
        q.alt_title = Some("Spider-Man: Brand New Day".into());
        let v = qualify(
            &q,
            &item(
                "Фільм Людина-павук: Абсолютно новий день (2026) — дивитися онлайн українською",
                "https://klonua.com/filmy/1-liudyna-pavuk.html",
                Some("movie"),
                Some("2026"),
            ),
        );
        assert!(v.accepted, "{v:?}");
        // A different localized title still fails.
        let wrong = qualify(
            &q,
            &item("Фільм Людина-павук: Крізь всесвіт (2023)", "https://klonua.com/filmy/2.html", Some("movie"), Some("2023")),
        );
        assert!(!wrong.accepted);
    }

    #[test]
    fn manual_search_without_qualifiers_is_not_filtered() {
        let q = SearchQuery::new("гарри поттер");
        let v = qualify(&q, &item("Гарри Поттер и Тайная комната", "https://x/1", None, None));
        assert!(v.accepted);
        assert_eq!(v.code, "ok");
    }
}
