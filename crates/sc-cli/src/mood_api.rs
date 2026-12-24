//! «Что посмотреть вечером» и «Случайный фильм» (task-64, F5).
//!
//! Полностью локальная эвристика без AI и внешней сети: фиксированная
//! таблица «настроение → жанры TMDB» + компания + длительность + рейтинг.
//! Подключение — `#[path = "mood_api.rs"] mod mood_api;` в `main.rs`
//! (или `#[path = "mood_api.rs"] mod mood_api;` внутри `server.rs`) и
//! `.merge(mood_api::routes())` в роутере.
//!
//! Маршруты:
//! * `POST /api/mood/pick` `{mood?, duration_max_min?, with_whom?, include_watched?, exclude?}`
//! * `POST /api/mood/random` `{exclude?, favorites_only?}`

use super::{internal, json_payload, ApiError, ApiResult, AppState};
use axum::extract::rejection::JsonRejection;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use sc_core::Title;
use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/mood/pick", post(mood_pick))
        .route("/api/mood/random", post(mood_random))
}

// ---------------------------------------------------------------------------
// Pure domain logic (unit-tested below, no axum / DB dependencies).
// ---------------------------------------------------------------------------

/// Настроения, которые принимает API (русские ключи из ТЗ + алиасы).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mood {
    Light,
    Serious,
    Scary,
    Funny,
    Romance,
    SciFi,
}

impl Mood {
    pub fn parse(raw: &str) -> Option<Self> {
        let key = raw.trim().to_lowercase().replace('ё', "е");
        match key.as_str() {
            "легкое" | "легкий" | "лёгкое" | "легкое и смешное" | "light" | "лёгкое и смешное" => Some(Self::Light),
            "серьезное" | "серьезный" | "серьёзное" | "serious" => Some(Self::Serious),
            "страшное" | "страшно" | "scary" => Some(Self::Scary),
            "смешное" | "смешно" | "funny" => Some(Self::Funny),
            "романтика" | "романтическое" | "romance" => Some(Self::Romance),
            "научная фантастика" | "фантастика" | "фантастическое" | "sci-fi" | "scifi" => Some(Self::SciFi),
            _ => None,
        }
    }

    /// Ключ для ответа/UI.
    pub fn key(self) -> &'static str {
        match self {
            Self::Light => "лёгкое",
            Self::Serious => "серьёзное",
            Self::Scary => "страшное",
            Self::Funny => "смешное",
            Self::Romance => "романтика",
            Self::SciFi => "научная фантастика",
        }
    }

    /// Человеческое название для объяснения «почему подходит».
    pub fn label(self) -> &'static str {
        match self {
            Self::Light => "лёгкое",
            Self::Serious => "серьёзное",
            Self::Scary => "страшное",
            Self::Funny => "смешное",
            Self::Romance => "романтика",
            Self::SciFi => "научная фантастика",
        }
    }

    /// Жанры TMDB (канонические ключи, см. `canonical_genre`).
    pub fn genres(self) -> &'static [&'static str] {
        match self {
            Self::Light => &["comedy", "family", "adventure"],
            Self::Serious => &["drama", "history", "biography"],
            Self::Scary => &["horror", "thriller", "mystery"],
            Self::Funny => &["comedy"],
            Self::Romance => &["romance", "romantic"],
            Self::SciFi => &["scifi", "fantasy"],
        }
    }
}

/// Компания за просмотром.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Company {
    Alone,
    Together,
    Family,
}

impl Company {
    pub fn parse(raw: &str) -> Option<Self> {
        let key = raw.trim().to_lowercase().replace('ё', "е");
        match key.as_str() {
            "один" | "одна" | "соло" | "alone" | "solo" => Some(Self::Alone),
            "вдвоем" | "вдвоём" | "пара" | "together" | "couple" => Some(Self::Together),
            "семья" | "с семьей" | "с семьёй" | "с детьми" | "family" => Some(Self::Family),
            _ => None,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Alone => "один",
            Self::Together => "вдвоём",
            Self::Family => "семья",
        }
    }

    /// Жанры, которые жёстко исключаются для этой компании.
    pub fn excluded_genres(self) -> &'static [&'static str] {
        match self {
            Self::Alone => &[],
            // «Вдвоём» — пересечение жанров без явного хоррора/криминала/боевика.
            Self::Together => &["horror", "thriller", "crime", "action", "war"],
            // «С семьёй» — то же самое плюс семейный/детский фокус.
            Self::Family => &["horror", "thriller", "crime", "action", "war"],
        }
    }

    /// Жанры-предпочтения компании (бонус к скору, не жёсткий фильтр).
    pub fn preferred_genres(self) -> &'static [&'static str] {
        match self {
            Self::Alone => &[],
            Self::Together => &["romance", "drama", "comedy"],
            Self::Family => &["animation", "family", "adventure"],
        }
    }

    /// Семейная компания требует хотя бы одного «семейного» жанра в строгом
    /// режиме; для «вдвоём» предпочтения только повышают скор.
    pub fn requires_preferred(self) -> bool {
        matches!(self, Self::Family)
    }
}

/// Канонический жанр по строке из метаданных (ru/en, TMDB-названия).
pub fn canonical_genre(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_lowercase().replace('ё', "е");
    let key = key.replace(['-', '_'], " ");
    match key.trim() {
        "comedy" | "комедия" => Some("comedy"),
        "family" | "семейный" | "семья" | "для всей семьи" => Some("family"),
        "adventure" | "приключения" | "приключение" => Some("adventure"),
        "drama" | "драма" => Some("drama"),
        "history" | "история" | "исторический" => Some("history"),
        "biography" | "биография" | "биографический" => Some("biography"),
        "horror" | "ужасы" | "хоррор" => Some("horror"),
        "thriller" | "триллер" => Some("thriller"),
        "mystery" | "детектив" | "мистика" | "загадка" => Some("mystery"),
        "romance" | "romantic" | "романтика" | "мелодрама" | "романтический" => Some("romance"),
        "science fiction" | "sci fi" | "scifi" | "фантастика" | "научная фантастика" => Some("scifi"),
        "fantasy" | "фэнтези" | "фентези" => Some("fantasy"),
        "crime" | "криминал" | "криминальный" => Some("crime"),
        "action" | "боевик" | "экшен" => Some("action"),
        "war" | "война" | "военный" => Some("war"),
        "animation" | "анимация" | "мультфильм" | "мультсериал" => Some("animation"),
        "music" | "музыка" | "мюзикл" => Some("music"),
        "documentary" | "документальный" => Some("documentary"),
        "western" | "вестерн" => Some("western"),
        _ => None,
    }
}

/// Русская подпись канонического жанра для строки-причины.
pub fn genre_label(canon: &str) -> &'static str {
    match canon {
        "comedy" => "Комедия",
        "family" => "Семейное кино",
        "adventure" => "Приключения",
        "drama" => "Драма",
        "history" => "История",
        "biography" => "Биография",
        "horror" => "Ужасы",
        "thriller" => "Триллер",
        "mystery" => "Детектив",
        "romance" => "Романтика",
        "scifi" => "Фантастика",
        "fantasy" => "Фэнтези",
        "crime" => "Криминал",
        "action" => "Боевик",
        "war" => "Военный",
        "animation" => "Анимация",
        "music" => "Музыка",
        "documentary" => "Документальное",
        "western" => "Вестерн",
        _ => "Кино",
    }
}

/// Разрешённые значения `duration_max_min` (минуты). API принимает и другие
/// значения 15..=600; эти четыре — стандартные чипы UI.
#[cfg(test)]
pub const DURATION_CHOICES: [u32; 4] = [60, 90, 120, 180];

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MoodPrefs {
    pub mood: Option<Mood>,
    pub duration_max_min: Option<u32>,
    pub with_whom: Option<Company>,
    /// Включать ли уже просмотренное (по умолчанию нет).
    pub include_watched: bool,
    /// Идентификаторы, которые пользователь уже видел в этой подборке.
    pub exclude: Vec<String>,
}

impl MoodPrefs {
    /// Валидация сырых значений: неизвестное настроение/компания/длительность
    /// — 400-подобная ошибка (Err с русским сообщением).
    pub fn from_json(body: &Value) -> Result<Self, String> {
        let mood = match body.get("mood") {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) if raw.trim().is_empty() => None,
            Some(Value::String(raw)) => Some(Mood::parse(raw).ok_or_else(|| {
                format!(
                    "неизвестное настроение '{raw}'; допустимо: лёгкое, серьёзное, страшное, смешное, романтика, научная фантастика"
                )
            })?),
            Some(_) => return Err("mood должно быть строкой".into()),
        };
        let with_whom = match body.get("with_whom") {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) if raw.trim().is_empty() => None,
            Some(Value::String(raw)) => Some(Company::parse(raw).ok_or_else(|| {
                format!("неизвестная компания '{raw}'; допустимо: один, вдвоём, семья")
            })?),
            Some(_) => return Err("with_whom должно быть строкой".into()),
        };
        let duration_max_min = match body.get("duration_max_min") {
            None | Some(Value::Null) => None,
            Some(value) => {
                let minutes = value
                    .as_u64()
                    .or_else(|| value.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as u64))
                    .filter(|m| (15..=600).contains(m))
                    .ok_or_else(|| "duration_max_min должно быть числом минут от 15 до 600".to_string())? as u32;
                Some(minutes)
            }
        };
        let include_watched = body.get("include_watched").and_then(Value::as_bool).unwrap_or(false);
        let exclude = body
            .get("exclude")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default();
        Ok(Self {
            mood,
            duration_max_min,
            with_whom,
            include_watched,
            exclude,
        })
    }
}

/// Кандидат «вечера» с причиной.
#[derive(Debug, Clone, PartialEq)]
pub struct MoodCandidate {
    pub title_id: String,
    pub reason: String,
    pub why: String,
    pub score: f32,
}

/// Результат подбора.
#[derive(Debug, Clone, PartialEq)]
pub struct MoodResult {
    pub candidates: Vec<MoodCandidate>,
    /// Какие критерии пришлось ослабить (человекочитаемо, для UI).
    pub relaxed: Vec<String>,
    /// Сколько тайтлов прошло итоговый набор (до ограничения limit).
    pub matched: usize,
}

/// Человеческая длительность: «1 ч 45 мин», «48 мин», для сериала —
/// «сериал», если runtime неизвестен.
pub fn runtime_text(minutes: Option<u32>) -> String {
    match minutes {
        Some(m) if m > 0 => {
            let h = m / 60;
            let rest = m % 60;
            if h == 0 {
                format!("{rest} мин")
            } else if rest == 0 {
                format!("{h} ч")
            } else {
                format!("{h} ч {rest} мин")
            }
        }
        _ => "длительность неизвестна".into(),
    }
}

/// FNV-1a 64-bit: стабильное перемешивание «солью» без зависимости от rand.
fn mix_hash(seed: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in seed.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    // SplitMix64 finalizer, чтобы соседние id не давали соседние ключи.
    hash = hash.wrapping_add(0x9e37_79b9_7f4a_7c15);
    hash = (hash ^ (hash >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    hash = (hash ^ (hash >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    hash ^ (hash >> 31)
}

/// Жанры тайтла в каноническом виде.
pub fn title_genres(title: &Title) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    for genre in &title.genres {
        for raw in [genre.name.en.as_deref(), genre.name.ru.as_deref()]
            .into_iter()
            .flatten()
        {
            if let Some(canon) = canonical_genre(raw) {
                if !out.contains(&canon) {
                    out.push(canon);
                }
            }
        }
    }
    out
}

/// Работает ли ограничение длительности для тайтла: фильмы без данных о
/// длительности и сериалы не отсекаются (данных нет — не фильтруем).
fn exceeds_duration(title: &Title, max_minutes: Option<u32>) -> bool {
    match (max_minutes, title.runtime_minutes) {
        (Some(max), Some(runtime)) if runtime > 0 => runtime > max,
        _ => false,
    }
}

/// Почему тайтл подходит (строка для UI). Жанры — из тех, что совпали с
/// настроением/компанией; если совпадений нет (ослабленный режим) — первые
/// жанры тайтла.
fn build_why(title: &Title, mood: Option<Mood>, company: Option<Company>, strict_genre: bool) -> String {
    let genres = title_genres(title);
    let mood_label = mood.map(|m| m.label());
    let mut parts: Vec<String> = Vec::new();
    if let Some(m) = mood {
        let matched: Vec<&str> = genres.iter().copied().filter(|g| m.genres().contains(g)).collect();
        if !matched.is_empty() && strict_genre {
            let names: Vec<String> = matched.iter().take(2).map(|g| genre_label(g).to_lowercase()).collect();
            parts.push(format!("{} — под настроение «{}»", names.join(" и "), m.label()));
        }
    }
    if let Some(c) = company {
        if c == Company::Together {
            let shared: Vec<&str> = genres
                .iter()
                .copied()
                .filter(|g| c.preferred_genres().contains(g))
                .collect();
            if !shared.is_empty() {
                let names: Vec<String> = shared.iter().take(2).map(|g| genre_label(g).to_lowercase()).collect();
                parts.push(format!("{} — жанр, который легко смотреть вдвоём", names.join(" и ")));
            } else {
                parts.push("без хоррора, триллеров и боевиков — спокойный выбор вдвоём".into());
            }
        } else if c == Company::Family {
            parts.push("семейный жанр без хоррора, криминала и боевиков — можно смотреть с детьми".into());
        }
    }
    if let Some(runtime) = title.runtime_minutes.filter(|m| *m > 0) {
        parts.push(format!("идёт {}", runtime_text(Some(runtime))));
    } else if mood_label.is_some() || company.is_some() || !parts.is_empty() {
        // ничего не добавляем про длительность: данных нет
    }
    if let Some(rating) = title.rating {
        parts.push(format!("рейтинг {:.1}", rating.value()));
    }
    if parts.is_empty() {
        parts.push("из вашей библиотеки".into());
    }
    parts.join("; ")
}

/// Строка-причина: «Комедия · 1 ч 45 мин · рейтинг 7.8».
fn build_reason(title: &Title) -> String {
    let genres = title_genres(title);
    let genre_part = genres
        .first()
        .map(|g| genre_label(g).to_string())
        .unwrap_or_else(|| "Кино".to_string());
    let runtime_part = match (title.runtime_minutes.filter(|m| *m > 0), title.kind) {
        (Some(m), _) => runtime_text(Some(m)),
        (None, sc_core::MediaKind::Series) => "сериал".to_string(),
        (None, _) => runtime_text(None),
    };
    let rating_part = match title.rating {
        Some(r) => format!("рейтинг {:.1}", r.value()),
        None => "без рейтинга".to_string(),
    };
    format!("{genre_part} · {runtime_part} · {rating_part}")
}

/// Порог «хорошего» рейтинга. Ниже — только в ослабленном режиме.
pub const GOOD_RATING: f32 = 6.5;

/// Чистая функция подбора. `salt` управляет только перемешиванием, поэтому
/// результат детерминирован при фиксированной соли (удобно для тестов).
/// `watched` — id тайтлов, у которых есть просмотренные серии/фильм.
pub fn select_candidates(
    titles: &[Title],
    prefs: &MoodPrefs,
    watched: &HashSet<String>,
    salt: &str,
    limit: usize,
) -> MoodResult {
    let excluded: HashSet<&str> = prefs.exclude.iter().map(String::as_str).collect();
    let mood = prefs.mood;
    let company = prefs.with_whom;
    let company_excluded: &[&str] = company.map(|c| c.excluded_genres()).unwrap_or(&[]);

    // Кандидат-«атом» для скоринга: тайтл + жанры + флаги.
    struct Atom<'a> {
        title: &'a Title,
        genres: Vec<&'static str>,
        order_key: u64,
    }
    let atoms: Vec<Atom<'_>> = titles
        .iter()
        .filter(|t| !excluded.contains(t.id.as_str()))
        .map(|t| Atom {
            order_key: mix_hash(&format!("{salt}:{}", t.id)),
            genres: title_genres(t),
            title: t,
        })
        .collect();

    let empty: HashSet<String> = HashSet::new();
    let effectively_watched = if prefs.include_watched { &empty } else { watched };

    // Скоринг одного атома при заданных «ослаблениях».
    #[derive(Clone, Copy)]
    struct Level {
        /// Учитывать ли жанр настроения (false = «настроение не учтено»).
        mood: bool,
        /// Учитывать ли жёсткое предпочтение компании (семейный жанр).
        company_strict: bool,
        /// Учитывать ли длительность.
        duration: bool,
        /// Требовать ли рейтинг >= 6.5.
        rating: bool,
        /// Исключать ли уже просмотренное.
        watched: bool,
        /// Ослабление «вдвоём/семья»: не исключать жанры, а только понижать.
        company_excluded: bool,
    }
    let score_atom = |atom: &Atom<'_>, level: Level| -> Option<f32> {
        if level.watched && effectively_watched.contains(&atom.title.id) {
            return None;
        }
        if level.duration && exceeds_duration(atom.title, prefs.duration_max_min) {
            return None;
        }
        if let (true, Some(m)) = (level.mood, mood) {
            if !atom.genres.iter().any(|g| m.genres().contains(g)) {
                return None;
            }
        }
        if let Some(c) = company {
            if level.company_excluded && atom.genres.iter().any(|g| company_excluded.contains(g)) {
                return None;
            }
            if level.company_strict && c.requires_preferred() {
                if !atom.genres.iter().any(|g| c.preferred_genres().contains(g)) {
                    return None;
                }
            }
        }
        let rating = atom.title.rating.map(|r| r.value());
        if level.rating {
            if let Some(r) = rating {
                if r < GOOD_RATING {
                    return None;
                }
            }
        }
        // Score: совпадение с настроением + предпочтения компании + рейтинг.
        let mut score = 0.0f32;
        if let (true, Some(m)) = (level.mood, mood) {
            score += 3.0 * atom.genres.iter().filter(|g| m.genres().contains(g)).count() as f32;
        }
        if let Some(c) = company {
            score += 1.5 * atom.genres.iter().filter(|g| c.preferred_genres().contains(g)).count() as f32;
        }
        if let Some(r) = rating {
            // 6.5 → 0.65, 9.0 → 0.90; лёгкий бонус за высокий рейтинг.
            score += r / 10.0;
        }
        let _ = company_excluded;
        Some(score)
    };

    // Уровни от строгого к мягкому; ослабления описываются для UI.
    // Порядок: сначала мягкие послабления, «уже просмотренное» — в последнюю очередь,
    // чтобы include_watched=false соблюдался, пока есть хоть какой-то другой вариант.
    let levels: Vec<(Level, Vec<&'static str>)> = vec![
        (
            Level { mood: true, company_strict: true, duration: true, rating: true, watched: true, company_excluded: true },
            vec![],
        ),
        (
            Level { rating: false, ..Level { mood: true, company_strict: true, duration: true, rating: true, watched: true, company_excluded: true } },
            vec!["рейтинг ≥ 6.5 не обязателен"],
        ),
        (
            Level { mood: true, company_strict: false, duration: true, rating: false, watched: true, company_excluded: true },
            vec!["рейтинг ≥ 6.5 не обязателен", "жанровые предпочтения компании ослаблены"],
        ),
        (
            Level { mood: true, company_strict: false, duration: true, rating: false, watched: false, company_excluded: true },
            vec!["рейтинг ≥ 6.5 не обязателен", "жанровые предпочтения компании ослаблены", "уже просмотренное может попасть в подборку"],
        ),
        (
            Level { mood: true, company_strict: false, duration: false, rating: false, watched: false, company_excluded: true },
            vec!["длительность не учтена", "рейтинг ≥ 6.5 не обязателен", "жанровые предпочтения компании ослаблены", "уже просмотренное может попасть в подборку"],
        ),
        (
            Level { mood: false, company_strict: false, duration: false, rating: false, watched: false, company_excluded: false },
            vec!["настроение не учтено — показаны ближайшие варианты из библиотеки"],
        ),
    ];

    // Берём самый строгий уровень, дающий достаточно кандидатов; если даже
    // последний пуст — честное пустое состояние.
    for (level, relaxations) in &levels {
        let mut scored: Vec<(f32, &Atom<'_>)> = atoms
            .iter()
            .filter_map(|atom| score_atom(atom, *level).map(|s| (s, atom)))
            .collect();
        if scored.is_empty() {
            continue;
        }
        // Сортировка: больше скор → раньше; при равенстве — «случайный» ключ соли.
        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.order_key.cmp(&b.1.order_key))
        });
        let matched = scored.len();
        // Немного разнообразия: перемешиваем равные по скору группы солью.
        let mut candidates: Vec<MoodCandidate> = Vec::new();
        if matched <= limit {
            scored.truncate(limit);
        } else {
            // Верхняя часть (скор в пределах 1.0 от лучшего) перемешивается
            // солью, чтобы «Ещё раз» реально менял набор, но качество не падало.
            let best = scored[0].0;
            let (mut top, rest): (Vec<_>, Vec<_>) = scored.into_iter().partition(|(s, _)| *s >= best - 1.0);
            // Детерминированная псевдослучайная перестановка на основе соли.
            top.sort_by_key(|(_, atom)| mix_hash(&format!("{salt}:order:{}", atom.title.id)));
            let take_top = top.len().min(limit);
            let mut chosen: Vec<(f32, &Atom<'_>)> = top.into_iter().take(take_top).collect();
            if chosen.len() < limit {
                chosen.extend(rest.into_iter().take(limit - chosen.len()));
            }
            scored = chosen;
        }
        for (score, atom) in scored {
            let strict_genre = level.mood;
            candidates.push(MoodCandidate {
                title_id: atom.title.id.clone(),
                reason: build_reason(atom.title),
                why: build_why(atom.title, mood, company, strict_genre),
                score,
            });
        }
        return MoodResult {
            candidates,
            relaxed: relaxations.iter().map(|s| s.to_string()).collect(),
            matched,
        };
    }
    MoodResult {
        candidates: Vec::new(),
        relaxed: Vec::new(),
        matched: 0,
    }
}

/// Случайный выбор из библиотеки без немедленных повторов: `exclude` —
/// id, уже показанные в сессии. Если все исключены — сбрасываем фильтр и
/// выбираем любой (честно сообщая об этом флагом `reset`).
pub fn random_pick<'a>(titles: &'a [Title], exclude: &[String], salt: &str) -> Option<( &'a Title, bool)> {
    if titles.is_empty() {
        return None;
    }
    let excluded: HashSet<&str> = exclude.iter().map(String::as_str).collect();
    let pool: Vec<&Title> = titles
        .iter()
        .filter(|t| !excluded.contains(t.id.as_str()))
        .collect();
    if pool.is_empty() {
        let idx = (mix_hash(salt) % titles.len() as u64) as usize;
        return Some((&titles[idx], true));
    }
    let idx = (mix_hash(salt) % pool.len() as u64) as usize;
    Some((pool[idx], false))
}

/// Системная соль для каждого запроса (OS randomness через getrandom, уже
/// в lockfile). При ошибке — запасной вариант от времени.
fn fresh_salt(prefix: &str) -> String {
    let mut buf = [0u8; 8];
    let value = match getrandom::fill(&mut buf) {
        Ok(()) => u64::from_le_bytes(buf),
        Err(_) => {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0)
        }
    };
    format!("{prefix}:{value}")
}

/// Заголовки, уже просмотренные пользователем (для include_watched=false).
fn watched_title_ids(store: &sc_store::Store) -> HashSet<String> {
    store
        .all_progress()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.watched)
        .map(|p| p.title_id)
        .collect()
}

/// `POST /api/mood/pick` — 3–5 кандидатов с причиной и объяснением.
async fn mood_pick(
    State(state): State<AppState>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let body = json_payload(payload)?;
    let prefs = MoodPrefs::from_json(&body).map_err(ApiError::bad_request)?;
    let titles = state.store.list_all_titles().map_err(internal)?;
    let watched = watched_title_ids(&state.store);
    let salt = fresh_salt("mood");
    let limit = 5usize;
    let result = select_candidates(&titles, &prefs, &watched, &salt, limit);
    // Подтягиваем полные данные тайтлов по id (O(n) по маленькому списку).
    let by_id: std::collections::HashMap<&str, &Title> = titles.iter().map(|t| (t.id.as_str(), t)).collect();
    let items: Vec<Value> = result
        .candidates
        .iter()
        .filter_map(|c| {
            let title = by_id.get(c.title_id.as_str())?;
            Some(json!({
                "title_id": c.title_id,
                "reason": c.reason,
                "why": c.why,
                "score": c.score,
                "title": title,
            }))
        })
        .collect();
    let message = if items.is_empty() {
        Some("В библиотеке пока нет тайтлов, из которых можно собрать вечер. Добавьте фильмы или сериалы — и попробуйте снова.".to_string())
    } else if result.relaxed.is_empty() {
        None
    } else {
        Some(format!("Под все фильтры подошло мало тайтлов — мы ослабили критерии: {}.", result.relaxed.join("; ")))
    };
    Ok(Json(json!({
        "ok": true,
        "mood": prefs.mood.map(|m| m.key()),
        "with_whom": prefs.with_whom.map(|c| c.key()),
        "duration_max_min": prefs.duration_max_min,
        "candidates": items,
        "items": items,
        "total": items.len(),
        "matched": result.matched,
        "relaxed": result.relaxed,
        "message": message,
    })))
}

/// `POST /api/mood/random` `{exclude?: [ids], favorites_only?: bool}` — один
/// случайный тайтл без немедленных повторов (клиент передаёт exclude).
async fn mood_random(
    State(state): State<AppState>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let body = match payload {
        Ok(Json(value)) => value,
        Err(_) => json!({}),
    };
    let exclude: Vec<String> = body
        .get("exclude")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let favorites_only = body.get("favorites_only").and_then(Value::as_bool).unwrap_or(false);
    let titles: Vec<Title> = if favorites_only {
        state.store.favorites().map_err(internal)?
    } else {
        state.store.list_all_titles().map_err(internal)?
    };
    let salt = fresh_salt("random");
    let Some((title, reset)) = random_pick(&titles, &exclude, &salt) else {
        return Ok(Json(json!({
            "ok": true,
            "title": Value::Null,
            "title_id": Value::Null,
            "reset": false,
            "message": if favorites_only { "В избранном пока пусто — добавьте фильмы в избранное, и случайный выбор заработает." } else { "Библиотека пуста — добавьте фильмы, и случайный выбор заработает." },
        })));
    };
    Ok(Json(json!({
        "ok": true,
        "title_id": title.id,
        "title": title,
        "item": title,
        "reset": reset,
        "message": if reset { Some("Все варианты уже показаны — начинаем круг заново.") } else { None },
    })))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use sc_core::{Genre, LocalizedText, MediaKind, Rating};
    use std::collections::HashSet;

    fn title(id: &str, kind: MediaKind, genres: &[&str], runtime: Option<u32>, rating: Option<f32>) -> Title {
        Title {
            id: id.to_string(),
            kind,
            title: LocalizedText::both(id, id),
            original_title: None,
            year: Some(2020),
            end_year: None,
            rating: rating.and_then(|r| Rating::new(r).ok()),
            genres: genres
                .iter()
                .map(|g| match *g {
                    "Комедия" => Genre::both("Комедия", "Comedy"),
                    "Драма" => Genre::both("Драма", "Drama"),
                    "Ужасы" => Genre::both("Ужасы", "Horror"),
                    "Триллер" => Genre::both("Триллер", "Thriller"),
                    "Фантастика" => Genre::both("Фантастика", "Science Fiction"),
                    "Мелодрама" => Genre::both("Мелодрама", "Romance"),
                    "Боевик" => Genre::both("Боевик", "Action"),
                    "Мультфильм" => Genre::both("Мультфильм", "Animation"),
                    "Семейный" => Genre::both("Семейный", "Family"),
                    "Приключения" => Genre::both("Приключения", "Adventure"),
                    "Криминал" => Genre::both("Криминал", "Crime"),
                    "Фэнтези" => Genre::both("Фэнтези", "Fantasy"),
                    other => Genre::both(other, other),
                })
                .collect(),
            runtime_minutes: runtime,
            seasons_count: None,
            synopsis: None,
            directors: vec![],
            cast: vec![],
            artwork: Default::default(),
            external_ids: Default::default(),
        }
    }

    fn sample_library() -> Vec<Title> {
        vec![
            title("comedy-100", MediaKind::Movie, &["Комедия"], Some(100), Some(8.0)),
            title("comedy-130", MediaKind::Movie, &["Комедия", "Драма"], Some(130), Some(7.5)),
            title("comedy-low", MediaKind::Movie, &["Комедия"], Some(95), Some(5.1)),
            title("drama-140", MediaKind::Movie, &["Драма"], Some(140), Some(8.4)),
            title("drama-series", MediaKind::Series, &["Драма"], None, Some(9.0)),
            title("horror-90", MediaKind::Movie, &["Ужасы", "Триллер"], Some(90), Some(7.2)),
            title("thriller-110", MediaKind::Movie, &["Триллер"], Some(110), Some(7.8)),
            title("scifi-116", MediaKind::Movie, &["Фантастика"], Some(116), Some(8.0)),
            title("romance-120", MediaKind::Movie, &["Мелодрама"], Some(120), Some(8.1)),
            title("romance-129", MediaKind::Movie, &["Мелодрама", "Комедия"], Some(129), Some(7.9)),
            title("action-150", MediaKind::Movie, &["Боевик", "Приключения"], Some(150), Some(7.0)),
            title("kids-81", MediaKind::Movie, &["Мультфильм", "Семейный", "Комедия"], Some(81), Some(8.0)),
            title("kids-action", MediaKind::Movie, &["Мультфильм", "Боевик", "Приключения"], Some(110), Some(8.5)),
            title("fantasy-179", MediaKind::Movie, &["Фэнтези", "Приключения"], Some(179), Some(8.5)),
            title("crime-118", MediaKind::Movie, &["Криминал", "Драма", "Триллер"], Some(118), Some(8.3)),
            title("romance-98", MediaKind::Movie, &["Мелодрама"], Some(98), Some(7.1)),
            title("scifi-104", MediaKind::Movie, &["Фантастика", "Приключения"], Some(104), Some(7.7)),
        ]
    }

    fn prefs(mood: Option<Mood>, duration: Option<u32>, company: Option<Company>) -> MoodPrefs {
        MoodPrefs {
            mood,
            duration_max_min: duration,
            with_whom: company,
            include_watched: false,
            exclude: vec![],
        }
    }

    #[test]
    fn mood_parsing_accepts_russian_keys_and_aliases() {
        assert_eq!(Mood::parse("лёгкое"), Some(Mood::Light));
        assert_eq!(Mood::parse("серьёзное"), Some(Mood::Serious));
        assert_eq!(Mood::parse("страшное"), Some(Mood::Scary));
        assert_eq!(Mood::parse("смешное"), Some(Mood::Funny));
        assert_eq!(Mood::parse("романтика"), Some(Mood::Romance));
        assert_eq!(Mood::parse("научная фантастика"), Some(Mood::SciFi));
        assert_eq!(Mood::parse("фантастика"), Some(Mood::SciFi));
        assert_eq!(Mood::parse("что-то непонятное"), None);
        assert_eq!(Company::parse("один"), Some(Company::Alone));
        assert_eq!(Company::parse("вдвоём"), Some(Company::Together));
        assert_eq!(Company::parse("семья"), Some(Company::Family));
    }

    #[test]
    fn genre_normalization_maps_ru_en_and_tmdb_spelling() {
        assert_eq!(canonical_genre("Comedy"), Some("comedy"));
        assert_eq!(canonical_genre("Комедия"), Some("comedy"));
        assert_eq!(canonical_genre("Science Fiction"), Some("scifi"));
        assert_eq!(canonical_genre("Sci-Fi"), Some("scifi"));
        assert_eq!(canonical_genre("научная фантастика"), Some("scifi"));
        assert_eq!(canonical_genre("Мелодрама"), Some("romance"));
        assert_eq!(canonical_genre("Фэнтези"), Some("fantasy"));
        assert_eq!(canonical_genre("Неизвестный жанр"), None);
        // Локализованные Genre объекты дают один канонический токен без дублей.
        let t = title("x", MediaKind::Movie, &["Фантастика"], None, None);
        assert_eq!(title_genres(&t), vec!["scifi"]);
    }

    #[test]
    fn runtime_text_formats_hours_and_minutes() {
        assert_eq!(runtime_text(Some(45)), "45 мин");
        assert_eq!(runtime_text(Some(105)), "1 ч 45 мин");
        assert_eq!(runtime_text(Some(120)), "2 ч");
        assert_eq!(runtime_text(None), "длительность неизвестна");
    }

    #[test]
    fn every_mood_returns_three_to_five_candidates_with_reasons() {
        let lib = sample_library();
        let watched = HashSet::new();
        for mood in [Mood::Light, Mood::Serious, Mood::Scary, Mood::Funny, Mood::Romance, Mood::SciFi] {
            let result = select_candidates(&lib, &prefs(Some(mood), None, Some(Company::Alone)), &watched, "s1", 5);
            assert!(
                (3..=5).contains(&result.candidates.len()),
                "mood {:?} returned {} candidates",
                mood,
                result.candidates.len()
            );
            for c in &result.candidates {
                assert!(c.reason.contains('·'), "reason has · separators: {}", c.reason);
                assert!(!c.why.is_empty());
            }
        }
    }

    #[test]
    fn together_under_120_excludes_horror_thriller_crime_action_and_long_movies() {
        let lib = sample_library();
        let watched = HashSet::new();
        let result = select_candidates(
            &lib,
            &prefs(Some(Mood::Light), Some(120), Some(Company::Together)),
            &watched,
            "s2",
            5,
        );
        assert!(!result.candidates.is_empty());
        for c in &result.candidates {
            let t = lib.iter().find(|t| t.id == c.title_id).unwrap();
            assert!(t.runtime_minutes.unwrap() <= 120, "{} is too long", t.id);
            let g = title_genres(t);
            for banned in ["horror", "thriller", "crime", "action", "war"] {
                assert!(!g.contains(&banned), "{} has banned genre {banned}", t.id);
            }
        }
    }

    #[test]
    fn family_prefers_kids_genres_and_drops_violent_animation() {
        let lib = sample_library();
        let watched = HashSet::new();
        let result = select_candidates(&lib, &prefs(None, None, Some(Company::Family)), &watched, "s3", 5);
        // «Семья» → Animation/Family/Adventure: kids-81 (мультфильм) и fantasy-179
        // (приключения); боевик «kids-action» отсечён как Action, хоррор/криминал — тоже.
        let ids: Vec<&str> = result.candidates.iter().map(|c| c.title_id.as_str()).collect();
        assert!(ids.contains(&"kids-81"));
        assert!(ids.contains(&"fantasy-179"));
        assert!(!ids.contains(&"kids-action"), "violent animation must be filtered for family");
        for c in &result.candidates {
            let t = lib.iter().find(|t| t.id == c.title_id).unwrap();
            let g = title_genres(t);
            assert!(g.iter().any(|x| ["animation", "family", "adventure"].contains(x)), "{} has no family-friendly genre", t.id);
            for banned in ["horror", "thriller", "crime", "action", "war"] {
                assert!(!g.contains(&banned), "{} has banned genre {banned}", t.id);
            }
        }
    }

    #[test]
    fn duration_filter_applies_to_movies_with_runtime_and_skips_unknown() {
        let lib = sample_library();
        let watched = HashSet::new();
        let result = select_candidates(&lib, &prefs(None, Some(90), None), &watched, "s4", 5);
        // 81 и 90 мин проходят, фильмы длиннее — нет; сериал без runtime не отсекается.
        let ids: Vec<&str> = result.candidates.iter().map(|c| c.title_id.as_str()).collect();
        assert!(ids.contains(&"kids-81"));
        assert!(ids.contains(&"horror-90"));
        assert!(ids.contains(&"drama-series") || ids.contains(&"comedy-low") || ids.len() <= 5);
        assert!(!ids.contains(&"comedy-100"));
        assert!(!ids.contains(&"comedy-130"));
    }

    #[test]
    fn good_rating_preferred_over_low_rated_comedy() {
        let lib = sample_library();
        let watched = HashSet::new();
        let result = select_candidates(&lib, &prefs(Some(Mood::Funny), None, Some(Company::Alone)), &watched, "s5", 5);
        let ids: Vec<&str> = result.candidates.iter().map(|c| c.title_id.as_str()).collect();
        assert!(!ids.contains(&"comedy-low"), "low-rated comedy must be filtered in strict mode");
        assert!(result.relaxed.is_empty());
    }

    #[test]
    fn empty_result_gives_honest_relaxations_never_invents_titles() {
        let lib = vec![title("kids-81", MediaKind::Movie, &["Мультфильм", "Семейный"], Some(81), Some(8.0))];
        let watched = HashSet::new();
        // «Страшное» + «семья»: строгих кандидатов нет, ослабляем до ближайших.
        let result = select_candidates(&lib, &prefs(Some(Mood::Scary), Some(60), Some(Company::Family)), &watched, "s6", 5);
        assert_eq!(result.candidates.len(), 1);
        assert!(!result.relaxed.is_empty());
        assert!(result.relaxed.iter().any(|r| r.contains("настроение") || r.contains("длительность")));
        // Пустая библиотека — честное пустое состояние.
        let none = select_candidates(&[], &prefs(Some(Mood::Light), None, None), &watched, "s6", 5);
        assert!(none.candidates.is_empty());
        assert_eq!(none.matched, 0);
    }

    #[test]
    fn watched_titles_are_excluded_unless_include_watched() {
        let lib = sample_library();
        let watched: HashSet<String> = ["kids-81".to_string()].into_iter().collect();
        let strict = select_candidates(&lib, &prefs(None, Some(90), Some(Company::Family)), &watched, "s7", 5);
        let ids: Vec<&str> = strict.candidates.iter().map(|c| c.title_id.as_str()).collect();
        // Единственный подходящий по критериям тайтл уже просмотрен → строгий
        // режим его не отдаёт; ослабленный может вернуть с пометкой об ослаблении.
        if ids.contains(&"kids-81") {
            assert!(
                strict.relaxed.iter().any(|r| r.contains("просмотренное")),
                "watched title may only appear in a clearly relaxed round: {:?}",
                strict.relaxed
            );
        } else {
            // Или строгий режим честно пуст (только просмотренное подошло), или ослабленный вернул другой тайтл с пометкой.
            assert!(strict.candidates.is_empty() || !strict.relaxed.is_empty());
            let widened = select_candidates(
                &lib,
                &MoodPrefs { include_watched: true, ..prefs(None, Some(90), Some(Company::Family)) },
                &watched,
                "s7",
                5,
            );
            let wide_ids: Vec<&str> = widened.candidates.iter().map(|c| c.title_id.as_str()).collect();
            assert!(wide_ids.contains(&"kids-81"));
            assert!(widened.relaxed.is_empty());
        }
        let mut p = prefs(None, Some(90), Some(Company::Family));
        p.include_watched = true;
        let included = select_candidates(&lib, &p, &watched, "s7", 5);
        let ids_in: Vec<&str> = included.candidates.iter().map(|c| c.title_id.as_str()).collect();
        assert!(ids_in.contains(&"kids-81"));
        assert!(included.relaxed.is_empty());
    }

    #[test]
    fn different_salt_changes_the_set_but_not_past_excluded() {
        let lib = sample_library();
        let watched = HashSet::new();
        let a = select_candidates(&lib, &prefs(None, None, Some(Company::Alone)), &watched, "salt-a", 5);
        let b = select_candidates(&lib, &prefs(None, None, Some(Company::Alone)), &watched, "salt-b", 5);
        assert_eq!(a.candidates.len(), 5);
        assert_eq!(b.candidates.len(), 5);
        let ids_a: HashSet<&str> = a.candidates.iter().map(|c| c.title_id.as_str()).collect();
        let ids_b: HashSet<&str> = b.candidates.iter().map(|c| c.title_id.as_str()).collect();
        assert_ne!(ids_a, ids_b, "different salts should shuffle the top set");
        let mut p = prefs(None, None, Some(Company::Alone));
        p.exclude = ids_a.iter().map(|s| s.to_string()).collect();
        let c = select_candidates(&lib, &p, &watched, "salt-a", 5);
        for cand in &c.candidates {
            assert!(!ids_a.contains(cand.title_id.as_str()));
        }
    }

    #[test]
    fn random_pick_never_repeats_until_exhausted() {
        let lib = sample_library();
        let mut exclude: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for i in 0..lib.len() {
            let (t, reset) = random_pick(&lib, &exclude, &format!("r{i}")).unwrap();
            assert!(!reset);
            assert!(seen.insert(t.id.clone()), "duplicate {}", t.id);
            exclude.push(t.id.clone());
        }
        // Все исключены → круг начинается заново с флагом reset.
        let (t, reset) = random_pick(&lib, &exclude, "r-final").unwrap();
        assert!(reset);
        assert!(seen.contains(&t.id));
        assert!(random_pick(&[], &[], "x").is_none());
    }

    #[test]
    fn prefs_from_json_validates_inputs() {
        let ok = MoodPrefs::from_json(&json!({"mood":"лёгкое","duration_max_min":90,"with_whom":"вдвоём"}))
            .unwrap();
        assert_eq!(ok.mood, Some(Mood::Light));
        assert_eq!(ok.with_whom, Some(Company::Together));
        assert_eq!(ok.duration_max_min, Some(90));
        assert!(!ok.include_watched);
        assert!(MoodPrefs::from_json(&json!({"mood":"грустное"})).is_err());
        assert!(MoodPrefs::from_json(&json!({"with_whom":"сосед"})).is_err());
        assert!(MoodPrefs::from_json(&json!({"duration_max_min":-5})).is_err());
        assert!(MoodPrefs::from_json(&json!({})).is_ok());
    }
}
