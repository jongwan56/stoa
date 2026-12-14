use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;

pub const PREVIEW_COOKIE_CHANGES: usize = 32;
pub const PREVIEW_COOKIE_BYTES: usize = 24 * 1024;

/// A proxied HTTP-only cookie. Debug output must never include its value.
#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PreviewCookie {
    pub port: u16,
    pub name: String,
    pub value: String,
    pub path: String,
    pub secure: bool,
    pub same_site: PreviewSameSite,
    /// Unix seconds. An already expired entry removes the corresponding cookie.
    pub expires_at: i64,
}

impl std::fmt::Debug for PreviewCookie {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("PreviewCookie(..)")
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PreviewSameSite {
    Lax,
    Strict,
    None,
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PreviewStateAction {
    GetAddress { pane_id: PaneId },
    SetAddress { pane_id: PaneId, address: String },
    ForgetPane { pane_id: PaneId },
    GetCookies,
    UpdateCookies { cookies: Vec<PreviewCookie> },
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PreviewStateResponse {
    Cookies { cookies: Vec<PreviewCookie> },
    Saved,
}

impl std::fmt::Debug for PreviewStateAction {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::GetAddress { .. } => "GetPreviewAddress(..)",
            Self::SetAddress { .. } => "SetPreviewAddress(..)",
            Self::ForgetPane { .. } => "ForgetPreviewPane(..)",
            Self::GetCookies => "GetPreviewCookies",
            Self::UpdateCookies { .. } => "UpdatePreviewCookies(..)",
        })
    }
}

impl std::fmt::Debug for PreviewStateResponse {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Cookies { .. } => "PreviewCookies(..)",
            Self::Saved => "PreviewStateSaved",
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct PreviewAddress {
    pub supported: bool,
    pub address: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SavePreviewAddress {
    pub address: String,
}

/// Validates and normalizes a Host loopback HTTP target (`http://localhost:5173/app`,
/// `127.0.0.1:3000`, `[::1]:8080`, etc.).
pub fn parse_preview_loopback(value: &str) -> Result<(u16, String, String), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 || trimmed.chars().any(char::is_control) {
        return Err(stoa_text::text!("daemon.preview.enterLocalhost"));
    }
    let normalized = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    };
    let url = url::Url::parse(&normalized)
        .map_err(|_| stoa_text::text!("daemon.preview.enterLocalhost"))?;
    if url.scheme() != "http"
        || !is_preview_loopback_host(url.host_str())
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(stoa_text::text!("daemon.preview.loopbackOnly"));
    }
    let port = url
        .port_or_known_default()
        .filter(|port| *port != 0)
        .ok_or_else(|| stoa_text::text!("daemon.preview.portRequired"))?;
    let path = format!(
        "{}{}{}",
        url.path(),
        url.query().map(|q| format!("?{q}")).unwrap_or_default(),
        url.fragment().map(|f| format!("#{f}")).unwrap_or_default()
    );
    if path.starts_with("//") || path.len() > 8192 {
        return Err(stoa_text::text!("daemon.preview.addressTooLong"));
    }
    let address = format!("http://localhost:{port}{path}");
    Ok((port, path, address))
}

pub fn is_preview_loopback_host(host: Option<&str>) -> bool {
    matches!(
        host.map(str::to_ascii_lowercase).as_deref(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    )
}

pub fn is_preview_html_file(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, extension)| {
        extension.eq_ignore_ascii_case("html") || extension.eq_ignore_ascii_case("htm")
    })
}

pub fn normalize_preview_address(
    address: &str,
    files: bool,
    gateway: Option<&str>,
) -> Option<String> {
    if address.len() > 8192 || address.chars().any(char::is_control) {
        return None;
    }
    if let Ok((_, _, address)) = parse_preview_loopback(address) {
        return Some(address);
    }
    let address = address.trim();
    if let Ok(mut remote) = url::Url::parse(address)
        && matches!(remote.scheme(), "http" | "https")
    {
        if !remote.username().is_empty() || remote.password().is_some() || remote.port() == Some(0)
        {
            return None;
        }
        let safe_host = match remote.host()? {
            url::Host::Domain(host) => {
                let host = host.trim_end_matches('.');
                host != "localhost"
                    && !host.ends_with(".localhost")
                    && host != "stoa-html.document"
                    && host != "stoa-html.invalid"
                    && !gateway.is_some_and(|base| {
                        let base = base.trim_end_matches('.');
                        host == base
                            || host
                                .strip_suffix(base)
                                .is_some_and(|prefix| prefix.ends_with('.'))
                    })
            }
            url::Host::Ipv4(ip) => !ip.is_loopback() && !ip.is_unspecified(),
            url::Host::Ipv6(ip) => {
                !ip.is_loopback()
                    && !ip.is_unspecified()
                    && !ip
                        .to_ipv4_mapped()
                        .is_some_and(|ip| ip.is_loopback() || ip.is_unspecified())
            }
        };
        if !safe_host {
            return None;
        }
        remote.set_query(None);
        remote.set_fragment(None);
        return (remote.as_str().len() <= 8192).then(|| remote.to_string());
    }
    let rooted = address.starts_with('/')
        || address.starts_with("~/")
        || address.starts_with("~\\")
        || address.starts_with("\\\\")
        || (address.as_bytes().get(1) == Some(&b':')
            && matches!(address.as_bytes().get(2), Some(b'/' | b'\\'))
            && address.as_bytes()[0].is_ascii_alphabetic());
    (files && rooted && is_preview_html_file(address)).then(|| address.to_owned())
}
