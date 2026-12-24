use crate::error::CoreError;
use crate::i18n::Language;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Density {
    Comfortable,
    Compact,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubtitleSize {
    Small,
    Medium,
    Large,
}

/// Allowed default playback speeds. Stored as a plain number (`1.0`, `1.25`,
/// `1.5`) so the UI can send `{"playback_speed": 1.25}` directly; any other
/// value is rejected on deserialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum PlaybackSpeed {
    #[default]
    Normal,
    Fast125,
    Fast150,
}

impl Serialize for PlaybackSpeed {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f32(self.value())
    }
}

impl<'de> Deserialize<'de> for PlaybackSpeed {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = f32::deserialize(deserializer)?;
        Self::from_value(raw).ok_or_else(|| {
            serde::de::Error::custom(format!(
                "playback_speed must be one of 1.0, 1.25, 1.5 (got {raw})"
            ))
        })
    }
}

impl PlaybackSpeed {
    pub const ALL: [Self; 3] = [Self::Normal, Self::Fast125, Self::Fast150];

    pub fn value(self) -> f32 {
        match self {
            Self::Normal => 1.0,
            Self::Fast125 => 1.25,
            Self::Fast150 => 1.5,
        }
    }

    /// Parses a wire value (`1`, `1.0`, `1.25`, `1.5`); anything else is rejected.
    pub fn from_value(value: f32) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        Self::ALL.into_iter().find(|speed| (speed.value() - value).abs() < 1e-6)
    }
}

/// Background behind subtitles in the player.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SubtitleBackground {
    /// No plate: text with a shadow only.
    None,
    /// Slightly dimmed translucent plate (default).
    #[default]
    Translucent,
    /// Nearly opaque plate for bright scenes.
    Solid,
}

/// User settings persisted as JSON in `settings` table. Theme ids are owned by
/// the UI; the core only checks that the value is a sane token, never a fixed
/// list, so the design can add themes without a core change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AppSettings {
    pub schema_version: u32,
    pub language: Language,
    pub theme: String,
    pub reduced_motion: bool,
    pub density: Density,
    pub autoplay_next: bool,
    pub resume_from_position: bool,
    pub preferred_audio_language: Option<String>,
    pub preferred_subtitle_language: Option<String>,
    pub subtitles_enabled: bool,
    pub subtitle_size: SubtitleSize,
    /// Plate behind subtitle lines: `none` | `translucent` | `solid`.
    pub subtitle_background: SubtitleBackground,
    /// Default player speed: `1.0` | `1.25` | `1.5`.
    pub playback_speed: PlaybackSpeed,
    /// Show the "Skip intro" affordance / allow skipping intros.
    pub skip_intro: bool,
    /// task-65 (F6): local «new episode» reminders while KADR is open. Off by
    /// default — nothing pops up until the user opts in.
    #[serde(default)]
    pub calendar_reminders: bool,
    /// Plugin entries the user explicitly allowed on the local network.
    #[serde(default)]
    pub plugin_lan_access: Vec<String>,
    /// Last successfully used source for a title key, so resume can preselect.
    #[serde(default)]
    pub last_source_by_title: std::collections::BTreeMap<String, String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: 1,
            language: Language::Ru,
            theme: "premiere".into(),
            reduced_motion: false,
            density: Density::Comfortable,
            autoplay_next: true,
            resume_from_position: true,
            preferred_audio_language: Some("ru".into()),
            preferred_subtitle_language: Some("ru".into()),
            subtitles_enabled: false,
            subtitle_size: SubtitleSize::Medium,
            subtitle_background: SubtitleBackground::Translucent,
            playback_speed: PlaybackSpeed::Normal,
            skip_intro: false,
            calendar_reminders: false,
            plugin_lan_access: Vec::new(),
            last_source_by_title: Default::default(),
        }
    }
}

impl AppSettings {
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.schema_version != 1 {
            return Err(CoreError::InvalidSettings(format!(
                "unsupported settings schema_version {}",
                self.schema_version
            )));
        }
        let theme = self.theme.trim();
        if theme.is_empty()
            || theme.len() > 40
            || !theme
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        {
            return Err(CoreError::InvalidSettings(
                "theme must be a lowercase token like 'premiere'".into(),
            ));
        }
        for (label, lang) in [
            ("preferred_audio_language", &self.preferred_audio_language),
            (
                "preferred_subtitle_language",
                &self.preferred_subtitle_language,
            ),
        ] {
            if let Some(code) = lang {
                if code.len() < 2
                    || code.len() > 16
                    || !code
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
                {
                    return Err(CoreError::InvalidSettings(format!(
                        "{label} must be a lowercase language tag"
                    )));
                }
            }
        }
        for id in &self.plugin_lan_access {
            if id.trim().is_empty() || id.len() > 120 {
                return Err(CoreError::InvalidSettings(
                    "plugin id in plugin_lan_access is invalid".into(),
                ));
            }
        }
        Ok(())
    }
}

/// Partial update applied by the Settings screen. `None` means "leave alone".
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SettingsPatch {
    pub language: Option<Language>,
    pub theme: Option<String>,
    pub reduced_motion: Option<bool>,
    pub density: Option<Density>,
    pub autoplay_next: Option<bool>,
    pub resume_from_position: Option<bool>,
    pub preferred_audio_language: Option<Option<String>>,
    pub preferred_subtitle_language: Option<Option<String>>,
    pub subtitles_enabled: Option<bool>,
    pub subtitle_size: Option<SubtitleSize>,
    pub subtitle_background: Option<SubtitleBackground>,
    pub playback_speed: Option<PlaybackSpeed>,
    pub skip_intro: Option<bool>,
    /// task-65: local episode reminders toggle (`PATCH /api/settings`).
    pub calendar_reminders: Option<bool>,
}

impl AppSettings {
    pub fn apply(&mut self, patch: SettingsPatch) -> Result<(), CoreError> {
        let mut next = self.clone();
        if let Some(v) = patch.language {
            next.language = v;
        }
        if let Some(v) = patch.theme {
            next.theme = v;
        }
        if let Some(v) = patch.reduced_motion {
            next.reduced_motion = v;
        }
        if let Some(v) = patch.density {
            next.density = v;
        }
        if let Some(v) = patch.autoplay_next {
            next.autoplay_next = v;
        }
        if let Some(v) = patch.resume_from_position {
            next.resume_from_position = v;
        }
        if let Some(v) = patch.preferred_audio_language {
            next.preferred_audio_language = v.map(|s| s.trim().to_ascii_lowercase());
        }
        if let Some(v) = patch.preferred_subtitle_language {
            next.preferred_subtitle_language = v.map(|s| s.trim().to_ascii_lowercase());
        }
        if let Some(v) = patch.subtitles_enabled {
            next.subtitles_enabled = v;
        }
        if let Some(v) = patch.subtitle_size {
            next.subtitle_size = v;
        }
        if let Some(v) = patch.subtitle_background {
            next.subtitle_background = v;
        }
        if let Some(v) = patch.playback_speed {
            next.playback_speed = v;
        }
        if let Some(v) = patch.skip_intro {
            next.skip_intro = v;
        }
        if let Some(v) = patch.calendar_reminders {
            next.calendar_reminders = v;
        }
        next.validate()?;
        *self = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        AppSettings::default().validate().unwrap();
    }

    #[test]
    fn theme_token_is_validated() {
        let mut s = AppSettings::default();
        for bad in ["", "Premiere", "with space", "a/b", "тема"] {
            s.theme = bad.into();
            assert!(s.validate().is_err(), "{bad:?} must fail");
        }
        for good in ["premiere", "nocturne-blue", "mono_2"] {
            s.theme = good.into();
            assert!(s.validate().is_ok(), "{good:?} must pass");
        }
    }

    #[test]
    fn patch_updates_only_specified_fields() {
        let mut s = AppSettings::default();
        s.apply(SettingsPatch {
            language: Some(Language::En),
            reduced_motion: Some(true),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(s.language, Language::En);
        assert!(s.reduced_motion);
        assert_eq!(s.density, Density::Comfortable);
        assert!(s.autoplay_next);
    }

    #[test]
    fn invalid_patch_leaves_settings_untouched() {
        let mut s = AppSettings::default();
        let before = s.clone();
        assert!(s
            .apply(SettingsPatch {
                language: Some(Language::En),
                theme: Some("Bad Theme".into()),
                ..Default::default()
            })
            .is_err());
        assert_eq!(s, before);
    }

    #[test]
    fn unknown_json_fields_are_rejected() {
        let raw = r#"{"schema_version":1,"language":"ru","theme":"premiere","telemetry":true}"#;
        assert!(serde_json::from_str::<AppSettings>(raw).is_err());
    }

    #[test]
    fn missing_fields_use_defaults_when_loading_old_json() {
        let raw = r#"{"language":"en"}"#;
        let s: AppSettings = serde_json::from_str(raw).unwrap();
        assert_eq!(s.language, Language::En);
        assert_eq!(s.theme, "premiere");
        assert_eq!(s.schema_version, 1);
    }

    #[test]
    fn language_tag_is_normalized() {
        let mut s = AppSettings::default();
        s.apply(SettingsPatch {
            preferred_audio_language: Some(Some(" RU ".into())),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(s.preferred_audio_language.as_deref(), Some("ru"));
    }

    #[test]
    fn playback_fields_have_safe_defaults_and_round_trip() {
        let s = AppSettings::default();
        assert_eq!(s.playback_speed, PlaybackSpeed::Normal);
        assert_eq!(s.playback_speed.value(), 1.0);
        assert_eq!(s.subtitle_background, SubtitleBackground::Translucent);
        assert!(!s.skip_intro);
        assert!(s.autoplay_next, "autoplay stays on by default");
        assert!(s.resume_from_position);

        // Wire values as the UI sends them.
        let patch: SettingsPatch = serde_json::from_str(
            r#"{"playback_speed":1.25,"subtitle_background":"solid","skip_intro":true,"subtitle_size":"large","reduced_motion":true}"#,
        )
        .unwrap();
        let mut updated = s.clone();
        updated.apply(patch).unwrap();
        assert_eq!(updated.playback_speed, PlaybackSpeed::Fast125);
        assert_eq!(updated.subtitle_background, SubtitleBackground::Solid);
        assert!(updated.skip_intro);
        assert_eq!(updated.subtitle_size, SubtitleSize::Large);
        assert!(updated.reduced_motion);
        let wire = serde_json::to_string(&updated).unwrap();
        assert!(wire.contains(r#""playback_speed":1.25"#), "{wire}");
        assert!(wire.contains(r#""subtitle_background":"solid""#), "{wire}");
        assert!(wire.contains(r#""skip_intro":true"#), "{wire}");
        let back: AppSettings = serde_json::from_str(&wire).unwrap();
        assert_eq!(back, updated);

        // Legacy JSON without the new keys loads with defaults (no migration).
        let old: AppSettings = serde_json::from_str(r#"{"language":"en","subtitle_size":"small"}"#).unwrap();
        assert_eq!(old.language, Language::En);
        assert_eq!(old.playback_speed, PlaybackSpeed::Normal);
        assert_eq!(old.subtitle_background, SubtitleBackground::Translucent);
        assert!(!old.skip_intro);
    }

    #[test]
    fn invalid_playback_values_are_rejected() {
        for raw in [
            r#"{"playback_speed":2.0}"#,
            r#"{"playback_speed":0.5}"#,
            r#"{"playback_speed":-1}"#,
            r#"{"playback_speed":"fast"}"#,
            r#"{"subtitle_background":"opaque"}"#,
            r#"{"skip_intro":"yes"}"#,
        ] {
            assert!(serde_json::from_str::<SettingsPatch>(raw).is_err(), "{raw} must be rejected");
        }
        assert!(PlaybackSpeed::from_value(1.0) == Some(PlaybackSpeed::Normal));
        assert!(PlaybackSpeed::from_value(1.25) == Some(PlaybackSpeed::Fast125));
        assert!(PlaybackSpeed::from_value(1.5) == Some(PlaybackSpeed::Fast150));
        assert!(PlaybackSpeed::from_value(1.1).is_none());
        assert!(PlaybackSpeed::from_value(f32::NAN).is_none());
        // Integer 1 is accepted as 1.0.
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"playback_speed":1}"#).is_ok());
    }
}
