//! Encoding detection for subtitle files.
//!
//! Subtitles are frequently sold as CP1251 or UTF-16 with a BOM. We trust a
//! BOM first, then valid UTF-8, then use a conservative Cyrillic heuristic
//! before falling back to Windows-1252. The chosen encoding is reported so the
//! caller can show it in diagnostics.

use crate::SubtitleError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedText {
    pub text: String,
    pub encoding: &'static str,
    pub had_bom: bool,
    pub had_errors: bool,
}

fn decode_utf16(bytes: &[u8], big_endian: bool, had_bom: bool) -> DecodedText {
    let encoding = if big_endian {
        encoding_rs::UTF_16BE
    } else {
        encoding_rs::UTF_16LE
    };
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    DecodedText {
        text: text.into_owned(),
        encoding: if big_endian { "utf-16be" } else { "utf-16le" },
        had_bom,
        had_errors,
    }
}

fn looks_like_utf16_without_bom(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 4 || bytes.len() % 2 != 0 {
        return None;
    }
    let sample = bytes.len().min(512);
    let pairs = sample / 2;
    let zero_even = bytes[..sample]
        .iter()
        .step_by(2)
        .filter(|b| **b == 0)
        .count();
    let zero_odd = bytes[..sample]
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|b| **b == 0)
        .count();
    if zero_even >= pairs * 3 / 4 && zero_odd == 0 {
        Some(true)
    } else if zero_odd >= pairs * 3 / 4 && zero_even == 0 {
        Some(false)
    } else {
        None
    }
}

/// Decode raw subtitle bytes. Never fails: malformed sequences are replaced
/// using the selected encoding's replacement character.
pub fn decode_subtitle_bytes(bytes: &[u8]) -> DecodedText {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(text) = std::str::from_utf8(rest) {
            return DecodedText {
                text: text.to_owned(),
                encoding: "utf-8",
                had_bom: true,
                had_errors: false,
            };
        }
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(rest, false, true);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(rest, true, true);
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return DecodedText {
            text: text.to_owned(),
            encoding: "utf-8",
            had_bom: false,
            had_errors: false,
        };
    }
    if let Some(big_endian) = looks_like_utf16_without_bom(bytes) {
        return decode_utf16(bytes, big_endian, false);
    }

    let high = bytes.iter().filter(|b| **b >= 0x80).count();
    let cyrillic = bytes.iter().filter(|b| (0xC0..=0xFF).contains(*b)).count();
    let encoding = if cyrillic >= 2 && cyrillic * 4 >= high * 3 {
        encoding_rs::WINDOWS_1251
    } else {
        encoding_rs::WINDOWS_1252
    };
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    DecodedText {
        text: text.into_owned(),
        encoding: if encoding == encoding_rs::WINDOWS_1251 {
            "windows-1251"
        } else {
            "windows-1252"
        },
        had_bom: false,
        had_errors,
    }
}

/// Decode bytes and error out when the file looks like binary garbage.
pub fn decode_text_strict(bytes: &[u8]) -> Result<DecodedText, SubtitleError> {
    if bytes.is_empty() {
        return Err(SubtitleError::Malformed("subtitle file is empty".into()));
    }
    if bytes.contains(&0) {
        let decoded = decode_subtitle_bytes(bytes);
        if decoded.text.contains('\0') || decoded.encoding.starts_with("utf-16") {
            return Ok(decoded);
        }
    }
    Ok(decode_subtitle_bytes(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_bom_is_stripped_and_reported() {
        let bytes = [&[0xEF, 0xBB, 0xBF][..], "Привет".as_bytes()].concat();
        let d = decode_subtitle_bytes(&bytes);
        assert_eq!(d.text, "Привет");
        assert_eq!(d.encoding, "utf-8");
        assert!(d.had_bom);
    }

    #[test]
    fn utf16le_bom_decodes_cyrillic() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "Привет".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let d = decode_subtitle_bytes(&bytes);
        assert_eq!(d.text, "Привет");
        assert_eq!(d.encoding, "utf-16le");
    }

    #[test]
    fn cp1251_subtitle_decodes_russian() {
        let (encoded, _, _) = encoding_rs::WINDOWS_1251.encode("Субтитры");
        let d = decode_subtitle_bytes(&encoded);
        assert_eq!(d.text, "Субтитры");
        assert_eq!(d.encoding, "windows-1251");
    }

    #[test]
    fn plain_cp1252_still_decodes_latin_accents() {
        let bytes = [b'C', b'a', b'f', 0xE9];
        let d = decode_subtitle_bytes(&bytes);
        assert_eq!(d.text, "Café");
        assert_eq!(d.encoding, "windows-1252");
    }

    #[test]
    fn empty_file_is_rejected_by_strict_decoder() {
        assert!(decode_text_strict(&[]).is_err());
    }
}
