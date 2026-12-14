//! Live cache of the Daemon's per-person HTTP-only cookies. The browser holds the preview
//! credential and ordinary document cookies. The gateway sends managed cookies only to their
//! original Host port and never exposes their values to a browser origin.
use super::{AppError, AppResult, AppState, MAX_LIFETIME, RESERVED_COOKIES};
use axum::http::{HeaderMap, HeaderValue, Method, header};
use cookie::{Cookie, SameSite};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use stoa_domain::DaemonId;
use stoa_protocol::{
    PREVIEW_COOKIE_BYTES, PREVIEW_COOKIE_CHANGES, PreviewCookie, PreviewSameSite,
    PreviewStateAction, PreviewStateResponse,
};
use tokio::sync::{Mutex, MutexGuard};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Profiles(Mutex<HashMap<(DaemonId, Uuid), Weak<Profile>>>);

pub(super) struct Profile {
    daemon: DaemonId,
    bundle: Uuid,
    attached: Mutex<Option<Vec<PreviewCookie>>>,
}

impl Profiles {
    pub(super) async fn open(
        &self,
        state: &AppState,
        daemon: DaemonId,
        bundle: Uuid,
    ) -> AppResult<Option<Arc<Profile>>> {
        let profile = {
            let mut profiles = self.0.lock().await;
            profiles.retain(|_, profile| profile.strong_count() > 0);
            if let Some(profile) = profiles.get(&(daemon, bundle)).and_then(Weak::upgrade) {
                profile
            } else {
                let profile = Arc::new(Profile {
                    daemon,
                    bundle,
                    attached: Mutex::new(None),
                });
                profiles.insert((daemon, bundle), Arc::downgrade(&profile));
                profile
            }
        };
        let supported = profile.load(state).await?.is_some();
        Ok(supported.then_some(profile))
    }
}

#[derive(Clone, Copy)]
pub(super) struct RequestSite {
    same_site: bool,
    top_level_safe: bool,
}

impl RequestSite {
    pub(super) fn new(
        headers: &HeaderMap,
        method: &Method,
        preview_origin: &str,
        same_site_cookie: bool,
    ) -> Self {
        let metadata = headers
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok());
        // WebKit may omit Fetch Metadata, particularly on WebSocket handshakes. Only an exact
        // preview Origin or Referer can stand in for missing metadata.
        let same_site = match metadata {
            Some("same-origin" | "same-site") => true,
            Some("cross-site") => false,
            _ => {
                same_site_cookie
                    || headers
                        .get(header::ORIGIN)
                        .is_some_and(|value| value == preview_origin)
                    || headers
                        .get(header::REFERER)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| url::Url::parse(value).ok())
                        .is_some_and(|referer| {
                            referer.origin().ascii_serialization() == preview_origin
                        })
            }
        };
        // Without metadata, the authenticated Lax preview cookie permits a safe navigation.
        // It does not prove same-site, so this never authorizes a Strict app cookie.
        let top_level_safe = matches!(*method, Method::GET | Method::HEAD)
            && (metadata.is_none()
                || headers
                    .get("sec-fetch-dest")
                    .is_some_and(|value| value == "document"));
        Self {
            same_site,
            top_level_safe,
        }
    }
}

impl Profile {
    async fn request(
        &self,
        state: &AppState,
        action: PreviewStateAction,
    ) -> AppResult<Vec<PreviewCookie>> {
        match state
            .hub
            .preview_state(self.daemon, self.bundle, action)
            .await
            .map_err(AppError::Conflict)?
        {
            PreviewStateResponse::Cookies { cookies } => Ok(cookies),
            _ => Err(AppError::internal("unexpected preview cookie response")),
        }
    }

    async fn load(
        &self,
        state: &AppState,
    ) -> AppResult<MutexGuard<'_, Option<Vec<PreviewCookie>>>> {
        let mut cache = self.attached.lock().await;
        if cache.is_none() {
            *cache = Some(self.request(state, PreviewStateAction::GetCookies).await?);
        }
        Ok(cache)
    }

    pub(super) async fn request_cookies(
        &self,
        state: &AppState,
        headers: &mut HeaderMap,
        site: RequestSite,
        port: u16,
        path: &str,
        secure: bool,
    ) -> AppResult<()> {
        let profile = self.load(state).await?;
        let cookies = profile.as_deref().expect("load fills the cookie cache");
        let now = crate::hub::unix_time() as i64;
        let mut selected: Vec<_> = cookies
            .iter()
            .filter(|cookie| {
                cookie.port == port
                    && cookie.expires_at > now
                    && (!cookie.secure || secure)
                    && path_matches(path, &cookie.path)
                    && match cookie.same_site {
                        PreviewSameSite::None => secure,
                        PreviewSameSite::Lax => site.same_site || site.top_level_safe,
                        PreviewSameSite::Strict => site.same_site,
                    }
            })
            .collect();
        selected.sort_by_key(|cookie| std::cmp::Reverse(cookie.path.len()));
        let mut retained: Vec<String> = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .map(str::trim)
            .filter(|pair| !pair.is_empty())
            .filter(|pair| {
                let Some((name, _)) = pair.split_once('=') else {
                    return false;
                };
                !cookies.iter().any(|cookie| {
                    cookie.port == port
                        && cookie.expires_at > now
                        && path_matches(path, &cookie.path)
                        && cookie.name == name.trim()
                })
            })
            .map(str::to_owned)
            .collect();
        for cookie in selected {
            retained.push(format!("{}={}", cookie.name, cookie.value));
        }
        headers.remove(header::COOKIE);
        if !retained.is_empty() {
            headers.insert(
                header::COOKIE,
                HeaderValue::from_str(&retained.join("; "))
                    .map_err(|_| AppError::internal("invalid preview cookie header"))?,
            );
        }
        Ok(())
    }

    pub(super) async fn response_cookies(
        &self,
        state: &AppState,
        headers: &mut HeaderMap,
        port: u16,
        path: &str,
        secure: bool,
    ) -> AppResult<()> {
        if !headers.contains_key(header::SET_COOKIE) {
            return Ok(());
        }
        let mut cache = self.load(state).await?;
        let current = cache.as_deref().expect("load fills the cookie cache");
        let now = crate::hub::unix_time() as i64;
        let mut changes = Vec::new();
        let mut browser = Vec::new();
        for raw in headers.get_all(header::SET_COOKIE) {
            let Some((cookie, managed)) = raw
                .to_str()
                .ok()
                .and_then(|raw| read_cookie(raw, port, path, secure, now))
            else {
                browser.push(raw.clone());
                continue;
            };
            let replaces_managed =
                current
                    .iter()
                    .chain(&changes)
                    .any(|previous: &PreviewCookie| {
                        previous.port == port
                            && previous.name == cookie.name
                            && previous.path == cookie.path
                    });
            if managed || replaces_managed {
                changes.push(cookie);
            }
            if !managed {
                browser.push(raw.clone());
            }
        }
        if changes.is_empty() {
            return Ok(());
        }
        // Once the request has been sent, a timeout cannot tell us whether the Daemon applied
        // the change. Clear the cache before awaiting it so the next request reloads the vault.
        for batch in changes.chunks(PREVIEW_COOKIE_CHANGES) {
            *cache = None;
            *cache = Some(
                self.request(
                    state,
                    PreviewStateAction::UpdateCookies {
                        cookies: batch.to_vec(),
                    },
                )
                .await?,
            );
        }
        headers.remove(header::SET_COOKIE);
        for value in browser {
            headers.append(header::SET_COOKIE, value);
        }
        Ok(())
    }
}

fn path_matches(path: &str, scope: &str) -> bool {
    path == scope
        || path
            .strip_prefix(scope)
            .is_some_and(|suffix| scope.ends_with('/') || suffix.starts_with('/'))
}

fn read_cookie(
    raw: &str,
    port: u16,
    request_path: &str,
    secure: bool,
    now: i64,
) -> Option<(PreviewCookie, bool)> {
    let cookie = Cookie::parse(raw).ok()?;
    let name = cookie.name();
    let value = cookie.value();
    let only_secure = cookie.secure() == Some(true);
    if raw.len() > 4096
        || RESERVED_COOKIES.contains(&name)
        || name.is_empty()
        || name
            .bytes()
            .any(|byte| !byte.is_ascii_graphic() || matches!(byte, b'=' | b';' | b','))
        || value
            .bytes()
            .any(|byte| !(0x20..=0x7e).contains(&byte) || byte == b';')
        || cookie
            .domain()
            .is_some_and(|domain| !domain.eq_ignore_ascii_case("localhost"))
        || cookie.partitioned() == Some(true)
        || (only_secure && !secure)
    {
        return None;
    }
    let path = cookie
        .path()
        .filter(|path| path.starts_with('/'))
        .unwrap_or_else(|| {
            request_path
                .rsplit_once('/')
                .map(|(directory, _)| directory)
                .filter(|path| !path.is_empty())
                .unwrap_or("/")
        });
    let lowercase = name.to_ascii_lowercase();
    if (lowercase.starts_with("__secure-") && !only_secure)
        || (lowercase.starts_with("__host-")
            && (!only_secure || cookie.path() != Some("/") || cookie.domain().is_some()))
    {
        return None;
    }
    let same_site = match cookie.same_site() {
        Some(SameSite::None) if !only_secure => return None,
        Some(SameSite::None) => PreviewSameSite::None,
        Some(SameSite::Strict) => PreviewSameSite::Strict,
        Some(SameSite::Lax) | None => PreviewSameSite::Lax,
    };
    let managed = cookie.http_only() == Some(true);
    let expires_at = if managed {
        let expires = cookie
            .max_age()
            .map(|age| now.saturating_add(age.whole_seconds()))
            .or_else(|| {
                cookie
                    .expires_datetime()
                    .map(|expiry| expiry.unix_timestamp())
            })
            .unwrap_or_else(|| now + MAX_LIFETIME.as_secs() as i64);
        if expires <= now { 0 } else { expires }
    } else {
        0
    };
    let stored = PreviewCookie {
        port,
        name: name.to_owned(),
        value: value.to_owned(),
        path: path.to_owned(),
        secure: only_secure,
        same_site,
        expires_at,
    };
    (serde_json::to_vec(&stored).ok()?.len() <= PREVIEW_COOKIE_BYTES).then_some((stored, managed))
}
