//! Stable, dependency-free hashing for opaque local identifiers.
//!
//! Local library files are addressed by `local:<hash>` where the hash is the
//! FNV-1a 64-bit value of the stored path (case-sensitive). Everything that
//! mints or resolves such ids goes through this one function so the server,
//! the store and tests can never drift apart.

/// FNV-1a 64-bit of `value`, formatted as 16 lowercase hex digits.
pub fn stable_hash(value: &str) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_hash_keeps_case_sensitive_paths_distinct() {
        assert_ne!(
            stable_hash("Movies/Case.mkv"),
            stable_hash("movies/case.mkv")
        );
        assert_eq!(stable_hash(""), "cbf29ce484222325");
        assert_eq!(stable_hash("a").len(), 16);
        assert_eq!(stable_hash("D:\\Demo\\film.mp4"), stable_hash("D:\\Demo\\film.mp4"));
    }
}
