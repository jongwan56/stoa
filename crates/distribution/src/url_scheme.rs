//! The check of `appUrlScheme`, which `build.rs` applies and the Android Gradle build and
//! `tooling/distribution.ts` repeat.

/// Schemes that browsers or the operating systems handle themselves, which an app must not claim.
const RESERVED: &[&str] = &[
    "about",
    "android-app",
    "blob",
    "chrome",
    "content",
    "data",
    "file",
    "ftp",
    "http",
    "https",
    "intent",
    "javascript",
    "mailto",
    "market",
    "sms",
    "tel",
    "ws",
    "wss",
];

/// A URL scheme (RFC 3986) in lowercase, as Android matches schemes case-sensitively: a letter,
/// then letters, digits, `+`, `-` or `.`, at most 32 characters, and none of `RESERVED`.
pub fn is_app_url_scheme(value: &str) -> bool {
    value.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        && value.len() <= 32
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"+-.".contains(&b))
        && !RESERVED.contains(&value)
}

#[cfg(test)]
mod tests {
    use super::is_app_url_scheme;

    #[test]
    fn only_lowercase_schemes_of_their_own_are_app_url_schemes() {
        for scheme in ["stoa", "acme-stoa", "com.example.stoa", "x+y", "a1"] {
            assert!(is_app_url_scheme(scheme), "{scheme}");
        }
        for scheme in [
            "",
            "Stoa",
            "1stoa",
            "-stoa",
            "stoa_dev",
            "stoa://",
            "sto a",
            "https",
            "http",
            "file",
            "intent",
            "javascript",
            &"a".repeat(33),
        ] {
            assert!(!is_app_url_scheme(scheme), "{scheme}");
        }
    }
}
