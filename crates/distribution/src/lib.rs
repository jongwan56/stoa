//! The values that make a build one distribution of Stoa rather than another: identifiers, the
//! App Link origin and the keys its releases are signed with. They come from
//! `distribution/official.json` unless `STOA_DISTRIBUTION` names another file; see
//! `distribution/README.md`.

include!(concat!(env!("OUT_DIR"), "/distribution.rs"));

#[cfg(test)]
mod host_name;
#[cfg(test)]
mod url_scheme;

/// The application identifier as a constant; see [`app_id!`].
pub const APP_ID: &str = app_id!();
