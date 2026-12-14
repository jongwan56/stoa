//! The host of `appLinkOrigin`, which `build.rs` checks and the Android Gradle build checks alike.

/// A lowercase DNS host name: at most 253 characters of dot-separated labels of 1 to 63 lowercase
/// letters, digits and inner hyphens, the last of which is not a number. The Android manifest
/// declares an App Link host alone, verifies it on port 443 and matches it case-sensitively, and a
/// certificate names no other kind of host. The Web's URL parser reads a host whose last label is
/// decimal or `0x` hexadecimal as an IPv4 address, which it rejects or rewrites, so the app would
/// never see the origin it was built with.
pub fn is_host_name(value: &str) -> bool {
    let labels_ok = value.split('.').all(|label| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    });
    let last = value.rsplit('.').next().unwrap_or_default();
    let numeric = last.bytes().all(|byte| byte.is_ascii_digit())
        || last
            .strip_prefix("0x")
            .is_some_and(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
    labels_ok && value.len() <= 253 && !numeric
}

#[cfg(test)]
mod tests {
    use super::is_host_name;

    #[test]
    fn only_lowercase_dns_host_names_are_app_link_hosts() {
        for host in [
            "stoa.example.com",
            "localhost",
            "a-1.b2.example",
            "xn--bcher-kva.example",
            "stoa.example.x1",
            "stoa.0xg",
            // 253 characters.
            &format!("{}.{}", vec!["a".repeat(63); 3].join("."), "a".repeat(61)),
        ] {
            assert!(is_host_name(host), "{host}");
        }
        for host in [
            "",
            "Stoa.example.com",
            "stoa_dev.example.com",
            "stoa.example.com:443",
            "stoa.example.com.",
            "stoa..example.com",
            "-stoa.example.com",
            "stoa-.example.com",
            "user@stoa.example.com",
            "stoa.example.com/",
            "[::1]",
            "bücher.example",
            &format!("{}.example", "a".repeat(64)),
            &format!("{}.{}", vec!["a".repeat(63); 3].join("."), "a".repeat(62)),
            "12345",
            "example.123",
            "1.2.3.999",
            "1.2.3.4",
            "stoa.0x1f",
            "stoa.0x",
        ] {
            assert!(!is_host_name(host), "{host}");
        }
    }
}
