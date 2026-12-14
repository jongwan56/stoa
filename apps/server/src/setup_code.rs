//! The one-time code that registers an empty Server's first Host under
//! `STOA_HOST_REGISTRATION=approval`, where nobody could approve it yet. The Server prints it for
//! its operator and keeps it in memory only, so a restart makes a new one.

use std::sync::Mutex;

use rand::RngExt;
use sha2::{Digest, Sha256};
use url::Url;

use crate::error::{AppError, AppResult};

const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// Four groups of four characters from 32: 80 bits, against guesses the registration limit
/// already slows to ten an hour per client address.
const GROUPS: usize = 4;
const GROUP: usize = 4;

/// The longest `setupCode` a request may carry: the code's 16 characters with room for the spaces
/// or dashes a person types between them.
pub(crate) const MAX_PRESENTED: usize = 64;

#[derive(Default)]
pub struct SetupCode(Mutex<Option<Issued>>);

struct Issued {
    code: String,
    digest: Digest32,
}

type Digest32 = [u8; 32];

/// The code a request presented, reduced to what [`SetupCode::spend`] compares. Made before the
/// request takes the database's write lock or the code's own.
pub(crate) enum Presented {
    None,
    Digest(Digest32),
    /// Longer than any typed code, so never the code; not normalised at all.
    Oversized,
}

impl Presented {
    pub(crate) fn new(presented: Option<&str>) -> Self {
        match presented {
            None => Self::None,
            Some(code) if code.len() > MAX_PRESENTED => Self::Oversized,
            Some(code) => Self::Digest(digest(&normalize(code))),
        }
    }
}

impl SetupCode {
    /// Keeps a code while the Server is empty, printing each new one, and none otherwise. The
    /// caller holds the database's write lock from the check that found `empty` until this
    /// returns, so a Host's registration or removal cannot change it in between.
    pub(crate) fn refresh(&self, empty: bool, public_url: &Url) {
        let mut current = self.current_slot();
        if empty {
            current.get_or_insert_with(|| issue(public_url));
        } else {
            *current = None;
        }
    }

    /// Spends the current code to admit the first Host of an empty Server, when the request
    /// presented it. The caller holds the database's write lock and registers that Host under it.
    pub(crate) fn spend(&self, presented: &Presented, public_url: &Url) -> AppResult<()> {
        let mut current = self.current_slot();
        let issued = current.get_or_insert_with(|| issue(public_url));
        let presented = match presented {
            Presented::None => return Err(AppError::SetupCodeRequired),
            Presented::Oversized => return Err(AppError::SetupCodeInvalid),
            Presented::Digest(digest) => digest,
        };
        // Digests of equal length, compared in constant time.
        aws_lc_rs::constant_time::verify_slices_are_equal(&issued.digest, presented)
            .map_err(|_| AppError::SetupCodeInvalid)?;
        *current = None;
        Ok(())
    }

    /// Drops the code once a Host's Daemon has connected and the Server is no longer empty, so a
    /// later empty period gets a new one. The caller holds the database's write lock.
    pub(crate) fn clear(&self) {
        *self.current_slot() = None;
    }

    /// The code waiting for the first Host, as the Server printed it.
    pub fn current(&self) -> Option<String> {
        self.current_slot()
            .as_ref()
            .map(|issued| issued.code.clone())
    }

    fn current_slot(&self) -> std::sync::MutexGuard<'_, Option<Issued>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn digest(code: &str) -> Digest32 {
    Sha256::digest(code.as_bytes()).into()
}

/// A new code, printed to the Server's standard output for its operator. It never goes through
/// `tracing`, whose events reach the telemetry collector.
fn issue(public_url: &Url) -> Issued {
    let mut random = rand::rng();
    let code = (0..GROUPS)
        .map(|_| {
            (0..GROUP)
                .map(|_| ALPHABET[random.random_range(0..ALPHABET.len())] as char)
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("-");
    let server = public_url.as_str().trim_end_matches('/');
    println!(
        "Setup code for the first Host: {code}\n\
         This Server has no Hosts or devices yet. Install its first Host with:\n  \
         stoa daemon install --server {server} --setup-code {code}\n\
         The code works once. The Server makes a new one when it restarts while still empty."
    );
    Issued {
        digest: digest(&code),
        code,
    }
}

/// The code as issued, whatever case, spaces or dashes it was typed with.
fn normalize(code: &str) -> String {
    let compact = code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_uppercase())
        .collect::<Vec<_>>();
    compact
        .chunks(GROUP)
        .map(|group| group.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url() -> Url {
        "https://stoa.example.com/".parse().unwrap()
    }

    fn presented(code: &str) -> Presented {
        Presented::new(Some(code))
    }

    #[test]
    fn codes_are_grouped_unambiguous_and_read_back_however_they_are_typed() {
        let setup = SetupCode::default();
        setup.refresh(true, &url());
        let code = setup.current().unwrap();
        assert_eq!(code.len(), GROUPS * GROUP + GROUPS - 1);
        assert!(
            code.split('-')
                .all(|group| group.len() == GROUP && group.bytes().all(|b| ALPHABET.contains(&b)))
        );
        assert!(matches!(
            setup.spend(&presented("ABCD-EFGH-JKLM-NPQ"), &url()),
            Err(AppError::SetupCodeInvalid)
        ));
        assert!(matches!(
            setup.spend(&Presented::new(None), &url()),
            Err(AppError::SetupCodeRequired)
        ));
        // Too long to be typed from the log, it is a wrong code the installer asks again for.
        assert!(matches!(
            setup.spend(
                &presented(&format!("{code}{}", " ".repeat(MAX_PRESENTED))),
                &url()
            ),
            Err(AppError::SetupCodeInvalid)
        ));
        let typed = format!("  {}  ", code.to_lowercase().replace('-', " "));
        assert!(typed.len() <= MAX_PRESENTED, "room for what a person types");
        setup.spend(&presented(&typed), &url()).unwrap();
    }

    #[test]
    fn a_code_lasts_while_the_server_is_empty_and_a_spent_one_never_returns() {
        let setup = SetupCode::default();
        setup.refresh(true, &url());
        let first = setup.current().unwrap();
        setup.refresh(true, &url());
        assert_eq!(setup.current().unwrap(), first, "stays while still empty");

        setup.spend(&presented(&first), &url()).unwrap();
        assert_eq!(setup.current(), None);
        assert!(matches!(
            setup.spend(&presented(&first), &url()),
            Err(AppError::SetupCodeInvalid)
        ));
        let second = setup
            .current()
            .expect("a request to an empty Server prints a new code");
        assert_ne!(second, first);

        setup.refresh(false, &url());
        assert_eq!(
            setup.current(),
            None,
            "a Server that is not empty keeps no code"
        );
    }
}
