use serde::{Deserialize, Serialize};

/// UI and metadata languages supported by v1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    #[default]
    Ru,
    En,
}

impl Language {
    pub fn code(self) -> &'static str {
        match self {
            Self::Ru => "ru",
            Self::En => "en",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "ru" | "rus" | "russian" => Some(Self::Ru),
            "en" | "eng" | "english" => Some(Self::En),
            _ => None,
        }
    }

    pub fn other(self) -> Self {
        match self {
            Self::Ru => Self::En,
            Self::En => Self::Ru,
        }
    }
}

/// A text that exists in Russian and/or English.
///
/// Metadata genuinely may lack one of the languages (a local file with only an
/// NFO in English, say), so both sides are optional. `get` falls back to the
/// other language instead of failing; `validate` only requires that at least
/// one side is non-empty.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LocalizedText {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ru: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub en: Option<String>,
}

impl LocalizedText {
    pub fn both(ru: impl Into<String>, en: impl Into<String>) -> Self {
        Self {
            ru: Some(ru.into()),
            en: Some(en.into()),
        }
    }

    pub fn ru_only(ru: impl Into<String>) -> Self {
        Self {
            ru: Some(ru.into()),
            en: None,
        }
    }

    pub fn en_only(en: impl Into<String>) -> Self {
        Self {
            ru: None,
            en: Some(en.into()),
        }
    }

    pub fn get(&self, lang: Language) -> Option<&str> {
        let primary = match lang {
            Language::Ru => self.ru.as_deref(),
            Language::En => self.en.as_deref(),
        };
        primary
            .filter(|s| !s.trim().is_empty())
            .or(match lang {
                Language::Ru => self.en.as_deref(),
                Language::En => self.ru.as_deref(),
            })
            .filter(|s| !s.trim().is_empty())
    }

    pub fn is_empty(&self) -> bool {
        self.get(Language::Ru).is_none() && self.get(Language::En).is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_available_language() {
        let t = LocalizedText::en_only("Only English");
        assert_eq!(t.get(Language::Ru), Some("Only English"));
        assert_eq!(t.get(Language::En), Some("Only English"));
    }

    #[test]
    fn blank_strings_do_not_count_as_translation() {
        let t = LocalizedText {
            ru: Some("   ".into()),
            en: Some("Title".into()),
        };
        assert_eq!(t.get(Language::Ru), Some("Title"));
        assert!(!t.is_empty());
    }

    #[test]
    fn empty_flag_is_true_when_nothing_usable() {
        assert!(LocalizedText::default().is_empty());
        assert!(LocalizedText::ru_only("  ").is_empty());
    }

    #[test]
    fn parses_language_codes() {
        assert_eq!(Language::parse("RU"), Some(Language::Ru));
        assert_eq!(Language::parse("eng"), Some(Language::En));
        assert_eq!(Language::parse("de"), None);
    }
}
