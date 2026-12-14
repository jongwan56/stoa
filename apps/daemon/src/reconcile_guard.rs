//! Keeps a Server Pane list from closing running Terminals and Agents it should not.
//!
//! On every control connection the Daemon closes each runtime the Server's list leaves out, since
//! only that list can prove a Pane is gone. Two lists are held back instead:
//!
//! - one read from a database older than a list this Daemon already saw, as after restoring a
//!   backup. The Server's change sequence only grows, so a lower sequence gives it away;
//! - one that names none of the two or more runtimes this Daemon knows, as an emptied or wrongly
//!   filtered list would.
//!
//! The runtimes such a list leaves out keep running and stay held, through later lists too, until
//! their Pane is listed again, the Host confirms they stopped, or the user accepts the Server's
//! list with `stoa daemon reconcile --accept`.

use std::collections::HashSet;

use sqlx::{Row, SqlitePool};
use stoa_domain::{GlobalSequence, PaneId};

use crate::error::{DaemonError, DaemonResult};

/// A list that names none of this many known runtimes is held.
const EMPTIED_MINIMUM: usize = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeKind {
    Terminal,
    Agent,
}

impl RuntimeKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Agent => "agent",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HoldReason {
    /// The list came from a database older than one this Daemon saw.
    OlderInventory,
    /// The list named none of the runtimes this Daemon knows.
    EmptiedInventory,
}

impl HoldReason {
    const fn as_str(self) -> &'static str {
        match self {
            Self::OlderInventory => "olderInventory",
            Self::EmptiedInventory => "emptiedInventory",
        }
    }

    fn parse(value: &str) -> DaemonResult<Self> {
        match value {
            "olderInventory" => Ok(Self::OlderInventory),
            "emptiedInventory" => Ok(Self::EmptiedInventory),
            other => Err(DaemonError::configuration(format!(
                "unknown reconcile hold reason {other}"
            ))),
        }
    }

    /// How `stoa daemon reconcile` explains the hold.
    pub const fn explanation(self) -> &'static str {
        match self {
            Self::OlderInventory => "the Server's Pane list came from an older database",
            Self::EmptiedInventory => "the Server's Pane list named none of the running Panes",
        }
    }
}

/// A runtime a held list left out.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HeldPane {
    pub kind: RuntimeKind,
    pub pane_id: PaneId,
    pub reason: HoldReason,
    pub held_at: String,
}

/// What the guard remembers between lists of one kind.
#[derive(Debug, Default)]
struct State {
    sequence: Option<u64>,
    accept: bool,
    held: HashSet<PaneId>,
}

/// Only a complete Host inventory can confirm that a held runtime stopped. Inferred Panes
/// still count toward protection, but missing IDs in that set do not release a hold.
pub(crate) enum RuntimeInventory {
    Observed(HashSet<PaneId>),
    Inferred(HashSet<PaneId>),
}

impl RuntimeInventory {
    fn panes(&self) -> &HashSet<PaneId> {
        match self {
            Self::Observed(panes) | Self::Inferred(panes) => panes,
        }
    }

    fn may_still_run(&self, pane_id: &PaneId) -> bool {
        match self {
            Self::Observed(panes) => panes.contains(pane_id),
            Self::Inferred(_) => true,
        }
    }
}

/// What one list may do.
#[derive(Debug, Default, Eq, PartialEq)]
struct Review {
    /// Known runtimes the list leaves out that keep running.
    keep: HashSet<PaneId>,
    /// Runtimes this list holds for the first time.
    held: Option<(HoldReason, Vec<PaneId>)>,
    /// Held runtimes released after being listed again, stopped, or explicitly accepted.
    released: Vec<PaneId>,
    sequence: u64,
    accepted: bool,
}

fn review(
    state: &State,
    desired: &HashSet<PaneId>,
    inventory: &RuntimeInventory,
    sequence: u64,
) -> Review {
    if state.accept {
        let mut released = state.held.iter().copied().collect::<Vec<_>>();
        released.sort_unstable();
        return Review {
            keep: HashSet::new(),
            held: None,
            released,
            // An accepted list may come from another database; its sequence starts over.
            sequence,
            accepted: true,
        };
    }
    let mut keep = HashSet::new();
    let mut released = Vec::new();
    for &pane_id in &state.held {
        if !desired.contains(&pane_id) && inventory.may_still_run(&pane_id) {
            keep.insert(pane_id);
        } else {
            released.push(pane_id);
        }
    }
    released.sort_unstable();
    let known = inventory.panes();
    let mut leaving = known
        .iter()
        .filter(|pane_id| !desired.contains(pane_id) && !state.held.contains(pane_id))
        .copied()
        .collect::<Vec<_>>();
    leaving.sort_unstable();
    let older = state.sequence.is_some_and(|seen| sequence < seen);
    let reason = if older {
        Some(HoldReason::OlderInventory)
    } else if leaving.len() >= EMPTIED_MINIMUM && known.is_disjoint(desired) {
        Some(HoldReason::EmptiedInventory)
    } else {
        None
    };
    let held = match reason {
        Some(reason) if !leaving.is_empty() => {
            keep.extend(leaving.iter().copied());
            Some((reason, leaving))
        }
        _ => None,
    };
    Review {
        keep,
        held,
        released,
        // An older database does not lower what this Daemon has seen.
        sequence: state.sequence.map_or(sequence, |seen| seen.max(sequence)),
        accepted: false,
    }
}

pub struct ReconcileGuard {
    pool: SqlitePool,
}

impl ReconcileGuard {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Returns the runtimes `desired` leaves out that must keep running.
    pub(crate) async fn review(
        &self,
        kind: RuntimeKind,
        desired: &HashSet<PaneId>,
        inventory: &RuntimeInventory,
        sequence: GlobalSequence,
    ) -> HashSet<PaneId> {
        match self
            .try_review(kind, desired, inventory, sequence.get())
            .await
        {
            Ok(keep) => keep,
            Err(error) => {
                // Without its memory the guard cannot tell a bad list; closing nothing loses nothing.
                tracing::error!(%error, kind = kind.as_str(), "Reconcile guard unavailable; keeping every runtime the Server's list leaves out");
                inventory
                    .panes()
                    .iter()
                    .filter(|pane_id| !desired.contains(pane_id))
                    .copied()
                    .collect()
            }
        }
    }

    async fn try_review(
        &self,
        kind: RuntimeKind,
        desired: &HashSet<PaneId>,
        inventory: &RuntimeInventory,
        sequence: u64,
    ) -> DaemonResult<HashSet<PaneId>> {
        let state = load(&self.pool, kind).await?;
        let review = review(&state, desired, inventory, sequence);
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO reconcile_guard(kind, inventory_sequence, accept_next) VALUES (?, ?, 0)
             ON CONFLICT(kind) DO UPDATE SET
                inventory_sequence = excluded.inventory_sequence,
                accept_next = 0",
        )
        .bind(kind.as_str())
        .bind(i64::try_from(review.sequence).unwrap_or(i64::MAX))
        .execute(&mut *transaction)
        .await?;
        for pane_id in &review.released {
            sqlx::query("DELETE FROM reconcile_held WHERE kind = ? AND pane_id = ?")
                .bind(kind.as_str())
                .bind(pane_id.to_string())
                .execute(&mut *transaction)
                .await?;
        }
        if let Some((reason, pane_ids)) = &review.held {
            for pane_id in pane_ids {
                sqlx::query(
                    "INSERT INTO reconcile_held(kind, pane_id, reason) VALUES (?, ?, ?)
                     ON CONFLICT(kind, pane_id) DO NOTHING",
                )
                .bind(kind.as_str())
                .bind(pane_id.to_string())
                .bind(reason.as_str())
                .execute(&mut *transaction)
                .await?;
            }
        }
        transaction.commit().await?;
        if let Some((reason, pane_ids)) = &review.held {
            tracing::warn!(
                kind = kind.as_str(),
                reason = reason.as_str(),
                held = pane_ids.len(),
                listed = desired.len(),
                known = inventory.panes().len(),
                listed_sequence = ?sequence,
                seen_sequence = ?state.sequence,
                "Keeping runtimes the Server's Pane list leaves out; review them with `stoa daemon reconcile`"
            );
        }
        if review.accepted {
            tracing::info!(
                kind = kind.as_str(),
                released = review.released.len(),
                "Accepted the Server's Pane list"
            );
        } else if !review.released.is_empty() {
            tracing::info!(
                kind = kind.as_str(),
                released = review.released.len(),
                "Reconcile holds released"
            );
        }
        Ok(review.keep)
    }
}

async fn load(pool: &SqlitePool, kind: RuntimeKind) -> DaemonResult<State> {
    let row =
        sqlx::query("SELECT inventory_sequence, accept_next FROM reconcile_guard WHERE kind = ?")
            .bind(kind.as_str())
            .fetch_optional(pool)
            .await?;
    let (sequence, accept) = match row {
        Some(row) => (
            row.try_get::<Option<i64>, _>("inventory_sequence")?
                .and_then(|value| u64::try_from(value).ok()),
            row.try_get::<i64, _>("accept_next")? != 0,
        ),
        None => (None, false),
    };
    let held = sqlx::query_scalar::<_, String>("SELECT pane_id FROM reconcile_held WHERE kind = ?")
        .bind(kind.as_str())
        .fetch_all(pool)
        .await?
        .iter()
        .map(|value| parse_pane(value))
        .collect::<DaemonResult<HashSet<_>>>()?;
    Ok(State {
        sequence,
        accept,
        held,
    })
}

fn parse_pane(value: &str) -> DaemonResult<PaneId> {
    value
        .parse()
        .map_err(|error| DaemonError::configuration(format!("held Pane ID: {error}")))
}

/// Every runtime a held list left out, oldest first.
pub async fn held(pool: &SqlitePool) -> DaemonResult<Vec<HeldPane>> {
    sqlx::query(
        "SELECT kind, pane_id, reason, held_at FROM reconcile_held ORDER BY held_at, kind, pane_id",
    )
    .fetch_all(pool)
    .await?
    .iter()
    .map(|row| {
        Ok(HeldPane {
            kind: match row.try_get::<String, _>("kind")?.as_str() {
                "terminal" => RuntimeKind::Terminal,
                _ => RuntimeKind::Agent,
            },
            pane_id: parse_pane(&row.try_get::<String, _>("pane_id")?)?,
            reason: HoldReason::parse(&row.try_get::<String, _>("reason")?)?,
            held_at: row.try_get("held_at")?,
        })
    })
    .collect()
}

/// Lets the next list of each kind through unchecked and starts the sequence over from it.
pub async fn accept_next(pool: &SqlitePool) -> DaemonResult<()> {
    let mut transaction = pool.begin().await?;
    for kind in [RuntimeKind::Terminal, RuntimeKind::Agent] {
        sqlx::query(
            "INSERT INTO reconcile_guard(kind, inventory_sequence, accept_next) VALUES (?, NULL, 1)
             ON CONFLICT(kind) DO UPDATE SET accept_next = 1",
        )
        .bind(kind.as_str())
        .execute(&mut *transaction)
        .await?;
    }
    transaction.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn panes(count: usize) -> Vec<PaneId> {
        (0..count).map(|_| PaneId::new()).collect()
    }

    fn set(panes: &[PaneId]) -> HashSet<PaneId> {
        panes.iter().copied().collect()
    }

    #[test]
    fn an_ordinary_list_closes_what_it_leaves_out() {
        let p = panes(3);
        let review = review(
            &State::default(),
            &set(&p[..2]),
            &RuntimeInventory::Inferred(set(&p)),
            7,
        );
        assert!(review.keep.is_empty());
        assert_eq!(review.held, None);
        assert_eq!(review.sequence, 7);
    }

    #[test]
    fn a_list_from_an_older_database_closes_nothing() {
        let p = panes(3);
        let state = State {
            sequence: Some(100),
            ..State::default()
        };
        let review = review(
            &state,
            &set(&p[..2]),
            &RuntimeInventory::Inferred(set(&p)),
            90,
        );
        assert_eq!(review.keep, set(&p[2..]));
        assert_eq!(review.held, Some((HoldReason::OlderInventory, vec![p[2]])));
        assert_eq!(review.sequence, 100);
    }

    #[test]
    fn a_list_naming_no_known_runtime_closes_nothing() {
        let p = panes(2);
        let review = review(
            &State::default(),
            &HashSet::new(),
            &RuntimeInventory::Inferred(set(&p)),
            5,
        );
        assert_eq!(review.keep, set(&p));
        assert!(matches!(
            review.held,
            Some((HoldReason::EmptiedInventory, ref held)) if held.len() == 2
        ));
    }

    #[test]
    fn closing_the_only_runtime_is_ordinary() {
        let p = panes(1);
        let review = review(
            &State::default(),
            &HashSet::new(),
            &RuntimeInventory::Inferred(set(&p)),
            5,
        );
        assert!(review.keep.is_empty());
        assert_eq!(review.held, None);
    }

    #[test]
    fn held_runtimes_stay_held_through_later_lists() {
        let p = panes(3);
        let state = State {
            sequence: Some(10),
            held: set(&p[2..]),
            ..State::default()
        };
        // The sequence has caught up again, but the held Pane is still not listed.
        let later = review(
            &state,
            &set(&p[..2]),
            &RuntimeInventory::Inferred(set(&p)),
            200,
        );
        assert_eq!(later.keep, set(&p[2..]));
        assert_eq!(later.held, None);
        assert!(later.released.is_empty());

        // Inferred state can omit a live Pane. A complete Host inventory can release just
        // the stopped Pane while retaining the one still running.
        let state = State {
            held: set(&p[1..]),
            ..state
        };
        let desired = set(&p[..1]);
        let live = set(&p[2..]);
        let inferred = review(
            &state,
            &desired,
            &RuntimeInventory::Inferred(live.clone()),
            200,
        );
        assert_eq!(inferred.keep, state.held);
        let observed = review(
            &state,
            &desired,
            &RuntimeInventory::Observed(live.clone()),
            200,
        );
        assert_eq!(observed.keep, live);
        assert_eq!(observed.released, vec![p[1]]);
    }

    #[test]
    fn a_held_runtime_listed_again_is_released() {
        let p = panes(2);
        let state = State {
            sequence: Some(10),
            held: set(&p[1..]),
            ..State::default()
        };
        let review = review(&state, &set(&p), &RuntimeInventory::Inferred(set(&p)), 11);
        assert!(review.keep.is_empty());
        assert_eq!(review.released, vec![p[1]]);
    }

    #[test]
    fn an_accepted_list_closes_what_it_leaves_out_and_starts_the_sequence_over() {
        let p = panes(3);
        let state = State {
            sequence: Some(100),
            accept: true,
            held: set(&p[1..]),
        };
        let review = review(
            &state,
            &HashSet::new(),
            &RuntimeInventory::Inferred(set(&p)),
            3,
        );
        assert!(review.keep.is_empty());
        assert!(review.accepted);
        assert_eq!(review.released.len(), 2);
        assert_eq!(review.sequence, 3);
    }

    #[tokio::test]
    async fn the_guard_remembers_holds_and_accepts_once() {
        let pool = crate::db::test_pool().await;
        let guard = ReconcileGuard::new(pool.clone());
        let p = panes(2);
        let known = RuntimeInventory::Inferred(set(&p));
        let keep = guard
            .review(
                RuntimeKind::Terminal,
                &set(&p),
                &known,
                GlobalSequence::new(50).unwrap(),
            )
            .await;
        assert!(keep.is_empty());
        let keep = guard
            .review(
                RuntimeKind::Terminal,
                &HashSet::new(),
                &known,
                GlobalSequence::new(40).unwrap(),
            )
            .await;
        assert_eq!(&keep, known.panes());
        let held = held(&pool).await.unwrap();
        assert_eq!(held.len(), 2);
        assert!(
            held.iter()
                .all(|pane| pane.reason == HoldReason::OlderInventory)
        );
        // Agents keep their own memory.
        let agents = guard
            .review(
                RuntimeKind::Agent,
                &HashSet::new(),
                &RuntimeInventory::Inferred(set(&p[..1])),
                GlobalSequence::new(40).unwrap(),
            )
            .await;
        assert!(agents.is_empty());
        accept_next(&pool).await.unwrap();
        let keep = guard
            .review(
                RuntimeKind::Terminal,
                &HashSet::new(),
                &known,
                GlobalSequence::new(40).unwrap(),
            )
            .await;
        assert!(keep.is_empty());
        assert!(super::held(&pool).await.unwrap().is_empty());
        // The accepted list's sequence is the new baseline, and acceptance was used up.
        let keep = guard
            .review(
                RuntimeKind::Terminal,
                &set(&p[..1]),
                &known,
                GlobalSequence::new(41).unwrap(),
            )
            .await;
        assert!(keep.is_empty());
        let keep = guard
            .review(
                RuntimeKind::Terminal,
                &set(&p[..1]),
                &known,
                GlobalSequence::new(39).unwrap(),
            )
            .await;
        assert_eq!(keep, set(&p[1..]));
    }
}
