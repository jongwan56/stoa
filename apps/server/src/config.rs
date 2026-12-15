use std::{net::SocketAddr, path::PathBuf};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use clap::Args;
use jsonwebtoken::EncodingKey;
use serde::Deserialize;
use url::Url;

use stoa_protocol::BuildVersion;

use crate::error::{AppError, AppResult};

/// Version and commit of the running Server as supplied by the release image.
pub fn server_build() -> BuildVersion {
    BuildVersion {
        version: runtime_env("STOA_RELEASE_VERSION")
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into()),
        commit: runtime_env("STOA_BUILD_COMMIT"),
        fingerprint: None,
    }
}

#[expect(clippy::disallowed_methods)]
fn runtime_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.is_empty() && value != "unknown")
}

/// Who may register a new Host on this Server.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, clap::ValueEnum)]
pub enum HostRegistration {
    /// Anyone who reaches the Server.
    Open,
    /// A remembered device already on this Server approves each new Host. The first Host of an
    /// empty Server, with neither connected Hosts nor remembered devices, registers with the setup
    /// code the Server prints instead, since nobody could approve it yet.
    #[default]
    Approval,
    /// No new Hosts; registered ones keep working.
    Closed,
}

// Every setting that reads the environment keeps its value out of `--help`, since several carry
// secrets (`help_never_shows_environment_values` in `main.rs`).
#[derive(Clone, Debug, Args)]
pub struct ServeConfig {
    #[arg(
        long,
        env = "STOA_LISTEN",
        hide_env_values = true,
        default_value = "0.0.0.0:8080"
    )]
    pub listen: SocketAddr,
    #[arg(
        long,
        env = "STOA_DATABASE_URL",
        hide_env_values = true,
        default_value = "sqlite:///var/lib/stoa/stoa.db"
    )]
    pub database_url: String,
    #[arg(long, env = "STOA_PUBLIC_URL", hide_env_values = true)]
    pub public_url: String,
    /// Base origin whose wildcard subdomains (`b-<id>.<host>`) serve authenticated Host localhost
    /// previews. Omitting it disables Host previews.
    #[arg(long, env = "STOA_BROWSER_BASE", hide_env_values = true)]
    pub browser_base: Option<String>,
    #[arg(
        long,
        env = "STOA_WEB_ROOT",
        hide_env_values = true,
        default_value = "/opt/stoa/web"
    )]
    pub web_root: PathBuf,
    /// Who may register a new Host: `open`, `approval` or `closed`.
    #[arg(
        long,
        env = "STOA_HOST_REGISTRATION",
        hide_env_values = true,
        value_enum,
        default_value_t
    )]
    pub host_registration: HostRegistration,
    #[arg(long, env = "STOA_PUSH_TOKEN_KEY", hide_env_values = true)]
    pub push_token_key: Option<String>,
    #[arg(long, env = "STOA_FCM_SERVICE_ACCOUNT", hide_env_values = true)]
    pub fcm_service_account: Option<String>,
    /// Sends Push through the app publisher's relay instead of FCM: that Server's origin. This
    /// Server registers with it by itself (`push_relay_client`).
    #[arg(long, env = "STOA_PUSH_RELAY_URL", hide_env_values = true)]
    pub push_relay_url: Option<String>,
    /// Relays Push for other Servers with this Server's FCM account, to each that proves it serves
    /// its origin (`push_relay`).
    #[arg(
        long,
        env = "STOA_PUSH_RELAY_SERVICE",
        hide_env_values = true,
        action = clap::ArgAction::Set,
        value_parser = clap::builder::BoolishValueParser::new(),
        default_value_t = false
    )]
    pub push_relay_service: bool,
    /// The release metadata and download files the release collector keeps.
    #[arg(
        long,
        env = "STOA_RELEASE_METADATA_DIR",
        hide_env_values = true,
        default_value = "/var/lib/stoa-releases"
    )]
    pub release_dir: PathBuf,
    /// The Server whose release downloads this one lists when it keeps none of its own: its
    /// origin.
    #[arg(long, env = "STOA_RELEASES_URL", hide_env_values = true)]
    pub releases_url: Option<String>,
    /// Start upgrades automatically when a newer Daemon is available.
    #[arg(long, env = "STOA_DAEMON_AUTO_UPDATE", hide_env_values = true, action = clap::ArgAction::Set, default_value_t = true)]
    pub daemon_auto_update: bool,
    /// The OpenTelemetry collector's OTLP/HTTP base URL. The Server exports its own telemetry
    /// there and relays its clients' to it; without it, neither is kept.
    #[arg(long, env = "STOA_OTLP_ENDPOINT", hide_env_values = true)]
    pub otlp_endpoint: Option<String>,
    /// The `Authorization` header value the collector requires.
    #[arg(long, env = "STOA_OTLP_AUTHORIZATION", hide_env_values = true)]
    pub otlp_authorization: Option<String>,
}

impl ServeConfig {
    /// The collector, when `STOA_OTLP_ENDPOINT` names one.
    pub fn otlp(&self) -> AppResult<Option<OtlpCollector>> {
        let authorization = non_empty(self.otlp_authorization.as_deref());
        let Some(endpoint) = non_empty(self.otlp_endpoint.as_deref()) else {
            if authorization.is_some() {
                return Err(AppError::configuration(
                    "the OTLP authorization needs an OTLP endpoint",
                ));
            }
            return Ok(None);
        };
        let url = Url::parse(endpoint)
            .map_err(|error| AppError::configuration(format!("invalid OTLP endpoint: {error}")))?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (url.scheme() != "https" && !(loopback && url.scheme() == "http"))
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(AppError::configuration(
                "the OTLP endpoint must be an HTTPS base URL",
            ));
        }
        if let Some(value) = authorization
            && http::HeaderValue::from_str(value).is_err()
        {
            return Err(AppError::configuration(
                "the OTLP authorization is not a valid header value",
            ));
        }
        Ok(Some(OtlpCollector {
            endpoint: url.as_str().trim_end_matches('/').to_owned(),
            authorization: authorization.map(String::from),
        }))
    }

    pub fn validate(&self) -> AppResult<ValidatedConfig> {
        let public_url = Url::parse(&self.public_url)
            .map_err(|error| AppError::configuration(format!("invalid public URL: {error}")))?;
        let is_local = public_url.host_str().is_some_and(|host| {
            host == "localhost"
                || host.ends_with(".localhost")
                || matches!(host, "127.0.0.1" | "[::1]")
        });
        if public_url.scheme() != "https" && !(is_local && public_url.scheme() == "http") {
            return Err(AppError::configuration(
                "public URL must use HTTPS except for localhost development",
            ));
        }
        let origin = public_url.origin().ascii_serialization();
        let push_token_key = self
            .push_token_key
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(parse_push_key)
            .transpose()?;
        let fcm_service_account = self
            .fcm_service_account
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(parse_fcm_service_account)
            .transpose()?;
        let push_relay = non_empty(self.push_relay_url.as_deref())
            .map(parse_push_relay)
            .transpose()?;
        if fcm_service_account.is_some() && push_relay.is_some() {
            return Err(AppError::configuration(
                "send Push either with an FCM service account or through a relay, not both",
            ));
        }
        if push_token_key.is_some() != (fcm_service_account.is_some() || push_relay.is_some()) {
            return Err(AppError::configuration(
                "Push token encryption needs an FCM service account or a Push relay, and they need it",
            ));
        }
        let releases_url = non_empty(self.releases_url.as_deref())
            .map(parse_releases_url)
            .transpose()?;
        if self.push_relay_service && fcm_service_account.is_none() {
            return Err(AppError::configuration(
                "relaying Push for other Servers needs this Server's FCM service account",
            ));
        }
        let browser_base = non_empty(self.browser_base.as_deref())
            .map(parse_browser_base)
            .transpose()?;
        Ok(ValidatedConfig {
            listen: self.listen,
            database_url: self.database_url.clone(),
            public_url,
            allowed_origin: origin,
            browser_base,
            web_root: self.web_root.clone(),
            host_registration: self.host_registration,
            push_token_key,
            fcm_service_account,
            push_relay,
            push_relay_service: self.push_relay_service,
            release_dir: self.release_dir.clone(),
            releases_url,
            daemon_auto_update: self.daemon_auto_update,
            otlp: self.otlp()?,
        })
    }
}

#[derive(Clone)]
pub struct ValidatedConfig {
    pub listen: SocketAddr,
    pub database_url: String,
    pub public_url: Url,
    pub allowed_origin: String,
    /// Base origin for per-session Host loopback preview subdomains (`b-<id>.<host>`).
    pub browser_base: Option<Url>,
    pub web_root: PathBuf,
    pub host_registration: HostRegistration,
    pub push_token_key: Option<[u8; 32]>,
    pub fcm_service_account: Option<FcmServiceAccount>,
    /// Where this Server sends Push when it has no FCM service account of its own.
    pub push_relay: Option<PushRelay>,
    /// Whether this Server relays Push for other Servers with its FCM service account.
    pub push_relay_service: bool,
    pub release_dir: PathBuf,
    /// `GET /api/releases` on the Server whose downloads this one lists when it has none.
    pub releases_url: Option<Url>,
    pub daemon_auto_update: bool,
    /// Where OpenTelemetry goes, when anywhere.
    pub otlp: Option<OtlpCollector>,
}

impl ValidatedConfig {
    /// The one session cookie this Server sets and reads, named by its public URL.
    pub(crate) fn session_cookie(&self) -> stoa_protocol::SessionCookie {
        stoa_protocol::SessionCookie::of(&self.public_url)
    }

    /// WKWebView does not reliably accept frame cookies on HTTP development origins.
    pub(crate) fn can_embed_host_preview(&self) -> bool {
        let Some(base) = &self.browser_base else {
            return false;
        };
        if self.public_url.scheme() != "https" || base.scheme() != "https" {
            return false;
        }
        let Some(app_host) = self.public_url.domain() else {
            return false;
        };
        let Some(preview_host) = base.domain() else {
            return false;
        };
        let site = psl::domain_str(app_host);
        site.is_some()
            && site == psl::domain_str(preview_host)
            && app_host.ends_with('.') == preview_host.ends_with('.')
    }
}

/// The OpenTelemetry collector this Server exports to and relays for.
#[derive(Clone, Eq, PartialEq)]
pub struct OtlpCollector {
    /// OTLP/HTTP base URL without a trailing slash; `/v1/{signal}` follows it.
    pub endpoint: String,
    /// `Authorization` header value. Secret.
    pub authorization: Option<String>,
}

impl std::fmt::Debug for OtlpCollector {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OtlpCollector")
            .field("endpoint", &self.endpoint)
            .field("authorization", &self.authorization.as_ref().map(|_| "…"))
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PushRelay {
    /// The relaying Server's origin, with a trailing slash.
    pub origin: Url,
}

/// The releases endpoint of a Server origin given as `STOA_RELEASES_URL`.
fn parse_releases_url(value: &str) -> AppResult<Url> {
    let url = Url::parse(value)
        .map_err(|error| AppError::configuration(format!("invalid releases URL: {error}")))?;
    let is_local = url.host_str().is_some_and(|host| {
        host == "localhost" || host.ends_with(".localhost") || host == "127.0.0.1"
    });
    if url.scheme() != "https" && !(is_local && url.scheme() == "http") {
        return Err(AppError::configuration(
            "the releases URL must use HTTPS except for localhost development",
        ));
    }
    Url::parse(&url.origin().ascii_serialization())
        .and_then(|origin| origin.join("api/releases"))
        .map_err(|error| AppError::configuration(format!("invalid releases URL: {error}")))
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// Validates `STOA_BROWSER_BASE`: an origin whose host can carry `b-<id>.` subdomains.
fn parse_browser_base(value: &str) -> AppResult<Url> {
    let url = Url::parse(value).map_err(|error| {
        AppError::configuration(format!("invalid browser preview base: {error}"))
    })?;
    let Some(url::Host::Domain(host)) = url.host() else {
        return Err(AppError::configuration(
            "the browser preview base must use a domain name, not an IP address",
        ));
    };
    let is_local = host == "localhost" || host.ends_with(".localhost");
    if (url.scheme() != "https" && !(is_local && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AppError::configuration(
            "the browser preview base must be an HTTPS origin (or HTTP localhost for development)",
        ));
    }
    Url::parse(&url.origin().ascii_serialization())
        .map_err(|error| AppError::configuration(format!("invalid browser preview base: {error}")))
}

fn parse_push_relay(url: &str) -> AppResult<PushRelay> {
    let url = Url::parse(url)
        .map_err(|error| AppError::configuration(format!("invalid Push relay URL: {error}")))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (url.scheme() != "https" && !(loopback && url.scheme() == "http"))
        || url.path() != "/"
        || url.query().is_some()
    {
        return Err(AppError::configuration(
            "the Push relay URL must be an HTTPS origin",
        ));
    }
    Ok(PushRelay { origin: url })
}

#[derive(Clone, Deserialize)]
pub struct FcmServiceAccount {
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    pub token_uri: String,
}

fn parse_push_key(value: &str) -> AppResult<[u8; 32]> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| AppError::configuration("push token key must be unpadded base64url"))?;
    bytes
        .try_into()
        .map_err(|_| AppError::configuration("push token key must decode to 32 bytes"))
}

fn parse_fcm_service_account(value: &str) -> AppResult<FcmServiceAccount> {
    let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| {
        AppError::configuration("FCM service account must be unpadded base64url JSON")
    })?;
    let account: FcmServiceAccount = serde_json::from_slice(&bytes)
        .map_err(|_| AppError::configuration("FCM service account JSON is invalid"))?;
    if account.project_id.trim().is_empty()
        || account.client_email.trim().is_empty()
        || account.private_key.trim().is_empty()
    {
        return Err(AppError::configuration(
            "FCM service account is missing required fields",
        ));
    }
    let token_uri = Url::parse(&account.token_uri)
        .map_err(|_| AppError::configuration("FCM token URI is invalid"))?;
    if token_uri.scheme() != "https" {
        return Err(AppError::configuration("FCM token URI must use HTTPS"));
    }
    EncodingKey::from_rsa_pem(account.private_key.as_bytes())
        .map_err(|_| AppError::configuration("FCM private key is not a valid RSA PEM key"))?;
    Ok(account)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> ServeConfig {
        ServeConfig {
            listen: "127.0.0.1:8080".parse().unwrap(),
            database_url: "sqlite::memory:".into(),
            public_url: "https://stoa.example.com".into(),
            browser_base: None,
            web_root: "/tmp/stoa-web".into(),
            host_registration: HostRegistration::Open,
            push_token_key: None,
            fcm_service_account: None,
            push_relay_url: None,
            push_relay_service: false,
            release_dir: "/var/lib/stoa-releases".into(),
            releases_url: None,
            daemon_auto_update: true,
            otlp_endpoint: None,
            otlp_authorization: None,
        }
    }

    #[test]
    fn a_releases_url_names_its_servers_release_list() {
        let mut value = config();
        value.releases_url = Some("https://central.example/".into());
        assert_eq!(
            value.validate().unwrap().releases_url.unwrap().as_str(),
            "https://central.example/api/releases"
        );
        value.releases_url = Some("http://central.example".into());
        assert!(value.validate().is_err());
        value.releases_url = Some(" ".into());
        assert!(value.validate().unwrap().releases_url.is_none());
    }

    const PUSH_KEY: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn a_server_without_fcm_sends_push_through_a_relay() {
        let mut value = config();
        value.push_token_key = Some(PUSH_KEY.into());
        value.push_relay_url = Some("https://central.example".into());
        let relay = value.validate().unwrap().push_relay.unwrap();
        assert_eq!(relay.origin.as_str(), "https://central.example/");
        // The relay is an origin.
        value.push_relay_url = Some("https://central.example/api".into());
        assert!(value.validate().is_err());
        value.push_relay_url = Some("http://central.example".into());
        assert!(value.validate().is_err());
        // Without the token key the relay is not enough.
        value.push_relay_url = Some("https://central.example".into());
        value.push_token_key = None;
        assert!(value.validate().is_err());
    }

    #[test]
    fn relaying_for_other_servers_needs_this_servers_fcm_account() {
        let mut value = config();
        value.push_relay_service = true;
        assert!(value.validate().is_err());
    }

    #[test]
    fn an_otlp_collector_is_an_https_base_url_with_an_optional_authorization() {
        let mut value = config();
        assert!(value.validate().unwrap().otlp.is_none());
        value.otlp_authorization = Some("Bearer secret".into());
        // Authorization alone names no collector.
        assert!(value.validate().is_err());
        value.otlp_endpoint = Some("https://telemetry.example/".into());
        assert_eq!(
            value.validate().unwrap().otlp,
            Some(OtlpCollector {
                endpoint: "https://telemetry.example".into(),
                authorization: Some("Bearer secret".into()),
            })
        );
        value.otlp_endpoint = Some("http://telemetry.example".into());
        assert!(value.validate().is_err());
        value.otlp_endpoint = Some("http://127.0.0.1:4318".into());
        assert!(value.validate().is_ok());
        value.otlp_authorization = Some("bad\nvalue".into());
        assert!(value.validate().is_err());
        value.otlp_authorization = Some(" ".into());
        value.otlp_endpoint = Some(" ".into());
        assert!(value.validate().unwrap().otlp.is_none());
    }

    #[test]
    fn push_encryption_cannot_be_enabled_without_delivery_credentials() {
        let mut value = config();
        value.push_token_key = Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into());

        assert!(value.validate().is_err());
    }

    #[test]
    fn empty_optional_push_environment_values_keep_push_disabled() {
        let mut value = config();
        value.push_token_key = Some(String::new());
        value.fcm_service_account = Some(String::new());

        let validated = value.validate().unwrap();
        assert!(validated.push_token_key.is_none());
        assert!(validated.fcm_service_account.is_none());
    }

    #[test]
    fn browser_base_requires_an_https_domain_origin_or_http_localhost() {
        let mut value = config();
        assert!(value.validate().unwrap().browser_base.is_none());
        value.browser_base = Some("https://preview.stoa.example.com/".into());
        assert_eq!(
            value.validate().unwrap().browser_base.unwrap().as_str(),
            "https://preview.stoa.example.com/"
        );
        value.browser_base = Some("http://stoa.localhost:58321".into());
        assert_eq!(
            value.validate().unwrap().browser_base.unwrap().as_str(),
            "http://stoa.localhost:58321/"
        );
        assert!(!value.validate().unwrap().can_embed_host_preview());
        value.browser_base = Some("https://preview.example.com".into());
        assert!(value.validate().unwrap().can_embed_host_preview());
        value.browser_base = Some("https://preview.example.com.".into());
        assert!(!value.validate().unwrap().can_embed_host_preview());
        value.public_url = "https://stoa.example.com.".into();
        assert!(value.validate().unwrap().can_embed_host_preview());
        value.public_url = "https://stoa.example.com".into();
        value.browser_base = Some("https://preview.another-example.com".into());
        assert!(!value.validate().unwrap().can_embed_host_preview());
        value.public_url = "https://first.github.io".into();
        value.browser_base = Some("https://second.github.io".into());
        assert!(!value.validate().unwrap().can_embed_host_preview());
        for bad in [
            "http://preview.stoa.example.com",
            "https://127.0.0.1:8443",
            "https://preview.stoa.example.com/path",
            "https://preview.stoa.example.com?a=1",
            "https://user:pass@preview.stoa.example.com",
        ] {
            value.browser_base = Some(bad.into());
            assert!(value.validate().is_err(), "{bad}");
        }
    }
}
