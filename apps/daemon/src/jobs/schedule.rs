//! Cron, interval (`every`), one-shot (`once`) and sleep catch-up scheduling using `croner` + `jiff`.
use std::str::FromStr;

use croner::Cron;
use jiff::{Timestamp, Zoned, tz::TimeZone};
use stoa_protocol::agent_text;

use crate::{
    error::{DaemonError, DaemonResult},
    jobs::{
        definition::{CatchUpPolicy, LoadedJob, parse_duration_ms, parse_every_secs},
        store::TriggerStateRow,
    },
};

const MIN_AUTO_CATCHUP_SECS: i64 = 120;
const MAX_AUTO_CATCHUP_SECS: i64 = 12 * 3600;
const ONCE_AUTO_CATCHUP_SECS: i64 = 24 * 3600;
const SKIP_GRACE_SECS: i64 = 120;

pub fn resolve_timezone(tz: Option<&str>) -> DaemonResult<TimeZone> {
    match tz.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => TimeZone::get(name).map_err(|error| {
            DaemonError::said(agent_text!(
                "daemon.jobs.definition.timezoneInvalid",
                name = name,
                error = error
            ))
        }),
        None => Ok(TimeZone::system()),
    }
}

pub fn validate_cron(expr: &str, tz: Option<&str>) -> DaemonResult<()> {
    resolve_timezone(tz)?;
    parse_cron(expr)?;
    Ok(())
}

fn parse_cron(expr: &str) -> DaemonResult<Cron> {
    Cron::from_str(expr.trim()).map_err(|error| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.cronInvalid",
            expression = expr,
            error = error
        ))
    })
}

pub fn parse_timestamp(raw: &str) -> DaemonResult<i64> {
    let trimmed = raw.trim();
    if let Ok(ts) = Timestamp::from_str(trimmed) {
        return Ok(ts.as_second());
    }
    if let Ok(zoned) = Zoned::from_str(trimmed) {
        return Ok(zoned.timestamp().as_second());
    }
    Err(DaemonError::said(agent_text!(
        "daemon.jobs.definition.timestampInvalid",
        value = raw
    )))
}

/// Formats a Unix timestamp (seconds) as an RFC3339 string in the Host's local timezone.
pub fn format_local_rfc3339(unix_secs: i64) -> String {
    Timestamp::from_second(unix_secs)
        .map(|ts| {
            ts.to_zoned(TimeZone::system())
                .strftime("%Y-%m-%dT%H:%M:%S%:z")
                .to_string()
        })
        .unwrap_or_else(|_| unix_secs.to_string())
}

/// Resolves `--at` / `once.at`: accepts either RFC3339 or a relative offset like `+10m`, `+2h`, `+1d`.
pub fn resolve_once_input(raw: &str, now_unix: i64) -> DaemonResult<String> {
    let trimmed = raw.trim();
    if let Some(rel) = trimmed.strip_prefix('+') {
        let ms = parse_duration_ms(rel)?;
        let secs = i64::try_from(ms.div_ceil(1000)).map_err(|_| {
            DaemonError::said(agent_text!("daemon.jobs.definition.relativeTimeTooFar"))
        })?;
        let target_ts = Timestamp::from_second(now_unix + secs).map_err(|error| {
            DaemonError::said(agent_text!(
                "daemon.jobs.definition.timeOutOfRange",
                error = error
            ))
        })?;
        let zoned = target_ts.to_zoned(TimeZone::system());
        // Format RFC3339 with offset (without IANA bracket suffix so standard parsers accept it).
        return Ok(zoned.strftime("%Y-%m-%dT%H:%M:%S%:z").to_string());
    }
    // Validate RFC3339 and preserve normalized timestamp string.
    parse_timestamp(trimmed)?;
    Ok(trimmed.to_owned())
}

/// Unix timestamp of midnight (00:00:00) today in `tz` (or system local timezone).
pub fn start_of_today_unix(tz: Option<&str>, now_unix: i64) -> i64 {
    let zone = resolve_timezone(tz).unwrap_or_else(|_| TimeZone::system());
    let Ok(ts) = Timestamp::from_second(now_unix) else {
        return now_unix - 86_400;
    };
    let zoned = ts.to_zoned(zone.clone());
    zoned
        .date()
        .at(0, 0, 0, 0)
        .to_zoned(zone)
        .map(|midnight| midnight.timestamp().as_second())
        .unwrap_or(now_unix - 86_400)
}

pub fn next_cron_after(expr: &str, tz: Option<&str>, after_unix: i64) -> DaemonResult<Option<i64>> {
    let zone = resolve_timezone(tz)?;
    let cron = parse_cron(expr)?;
    let ts = Timestamp::from_second(after_unix).map_err(|error| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.timeOutOfRange",
            error = error
        ))
    })?;
    let zoned = ts.to_zoned(zone);
    match cron.find_next_occurrence(&zoned, false) {
        Ok(next) => Ok(Some(next.timestamp().as_second())),
        Err(_) => Ok(None),
    }
}

/// Estimates the interval in seconds for `auto` catch-up calculation.
fn estimate_interval_secs(job: &LoadedJob, due_unix: i64) -> i64 {
    if let Some(sched) = &job.front_matter.schedule {
        if let Some(every) = &sched.every
            && let Ok(secs) = parse_every_secs(every)
        {
            return i64::try_from(secs).unwrap_or(MAX_AUTO_CATCHUP_SECS);
        }
        if let Some(cron) = &sched.cron
            && let Ok(Some(following)) = next_cron_after(cron, sched.timezone.as_deref(), due_unix)
        {
            return (following - due_unix).max(60);
        }
    }
    3600
}

fn catch_up_window_secs(job: &LoadedJob, due_unix: i64) -> i64 {
    if job.front_matter.schedule.is_some() {
        let policy = job
            .front_matter
            .schedule
            .as_ref()
            .map(|s| s.catch_up)
            .unwrap_or_default();
        match policy {
            CatchUpPolicy::Skip => SKIP_GRACE_SECS,
            CatchUpPolicy::Auto => {
                let half = estimate_interval_secs(job, due_unix) / 2;
                half.clamp(MIN_AUTO_CATCHUP_SECS, MAX_AUTO_CATCHUP_SECS)
            }
        }
    } else if job.front_matter.once.is_some() {
        ONCE_AUTO_CATCHUP_SECS
    } else {
        SKIP_GRACE_SECS
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DueEvaluation {
    pub should_fire: bool,
    pub trigger_kind: &'static str,
    pub missed_and_skipped: bool,
    pub next_state: TriggerStateRow,
}

/// Evaluates whether `job`'s `schedule` or `once` trigger should fire at `now_unix` and computes
/// the updated `TriggerStateRow` to persist. Returns `Ok(None)` if the job has neither `schedule`
/// nor `once`.
pub fn evaluate_time_trigger(
    job: &LoadedJob,
    existing: Option<&TriggerStateRow>,
    now_unix: i64,
) -> DaemonResult<Option<DueEvaluation>> {
    let Some(signature) = job.schedule_signature() else {
        return Ok(None);
    };

    if let Some(sched) = &job.front_matter.schedule {
        let trigger_kind = if sched.cron.is_some() {
            "cron"
        } else {
            "every"
        };
        let same_sig = existing.filter(|row| row.signature == signature);

        let Some(prev) = same_sig else {
            // First time seeing this schedule (or schedule changed): schedule next future fire.
            let next_fire = next_schedule_after(sched, now_unix)?;
            return Ok(Some(DueEvaluation {
                should_fire: false,
                trigger_kind,
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: existing.and_then(|r| r.last_fired_at),
                    next_fire_at: next_fire,
                    updated_at: now_unix,
                },
            }));
        };

        let Some(due_at) = prev.next_fire_at else {
            let next_fire = next_schedule_after(sched, now_unix)?;
            return Ok(Some(DueEvaluation {
                should_fire: false,
                trigger_kind,
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: prev.last_fired_at,
                    next_fire_at: next_fire,
                    updated_at: now_unix,
                },
            }));
        };

        if now_unix < due_at {
            return Ok(Some(DueEvaluation {
                should_fire: false,
                trigger_kind,
                missed_and_skipped: false,
                next_state: prev.clone(),
            }));
        }

        let lateness = now_unix - due_at;
        let window = catch_up_window_secs(job, due_at);
        let next_fire = next_schedule_after(sched, now_unix)?;
        if lateness <= window {
            return Ok(Some(DueEvaluation {
                should_fire: true,
                trigger_kind,
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: Some(now_unix),
                    next_fire_at: next_fire,
                    updated_at: now_unix,
                },
            }));
        }
        return Ok(Some(DueEvaluation {
            should_fire: false,
            trigger_kind,
            missed_and_skipped: true,
            next_state: TriggerStateRow {
                job_id: job.id,
                signature,
                last_fired_at: prev.last_fired_at,
                next_fire_at: next_fire,
                updated_at: now_unix,
            },
        }));
    }

    if let Some(once) = &job.front_matter.once {
        let target_at = parse_timestamp(&once.at)?;
        let same_sig = existing.filter(|row| row.signature == signature);
        if let Some(prev) = same_sig
            && prev.last_fired_at.is_some()
        {
            return Ok(Some(DueEvaluation {
                should_fire: false,
                trigger_kind: "once",
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: prev.last_fired_at,
                    next_fire_at: None,
                    updated_at: now_unix,
                },
            }));
        }
        if now_unix < target_at {
            return Ok(Some(DueEvaluation {
                should_fire: false,
                trigger_kind: "once",
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: None,
                    next_fire_at: Some(target_at),
                    updated_at: now_unix,
                },
            }));
        }
        let lateness = now_unix - target_at;
        if lateness <= ONCE_AUTO_CATCHUP_SECS {
            return Ok(Some(DueEvaluation {
                should_fire: true,
                trigger_kind: "once",
                missed_and_skipped: false,
                next_state: TriggerStateRow {
                    job_id: job.id,
                    signature,
                    last_fired_at: Some(now_unix),
                    next_fire_at: None,
                    updated_at: now_unix,
                },
            }));
        }
        return Ok(Some(DueEvaluation {
            should_fire: false,
            trigger_kind: "once",
            missed_and_skipped: true,
            next_state: TriggerStateRow {
                job_id: job.id,
                signature,
                last_fired_at: Some(now_unix),
                next_fire_at: None,
                updated_at: now_unix,
            },
        }));
    }

    Ok(None)
}

fn next_schedule_after(
    sched: &crate::jobs::definition::ScheduleTrigger,
    after_unix: i64,
) -> DaemonResult<Option<i64>> {
    if let Some(cron) = &sched.cron {
        next_cron_after(cron, sched.timezone.as_deref(), after_unix)
    } else if let Some(every) = &sched.every {
        let secs = i64::try_from(parse_every_secs(every)?).unwrap_or(3600);
        Ok(Some(after_unix + secs))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use uuid::Uuid;

    use super::*;
    use crate::jobs::definition::{JobFrontMatter, JobTargetKind, OnceTrigger, ScheduleTrigger};

    fn make_job(schedule: Option<ScheduleTrigger>, once: Option<OnceTrigger>) -> LoadedJob {
        let id = Uuid::now_v7();
        LoadedJob {
            id,
            path: PathBuf::from("/tmp/test.md"),
            source: "".into(),
            front_matter: JobFrontMatter {
                id: Some(id),
                name: "Test".into(),
                enabled: true,
                schedule,
                once,
                file: None,
                pane_trigger: None,
                job_trigger: None,
                webhook: None,
                gate: None,
                target: JobTargetKind::Command,
                agent: None,
                cwd: Some("/tmp".into()),
                workspace: None,
                model: None,
                mode: None,
                effort: None,
                options: Default::default(),
                notifications: None,
                isolation: Default::default(),
                base: None,
                pane: None,
                command: Some("true".into()),
                overlap: Default::default(),
                daily_limit: None,
                max_runs: None,
                expires_at: None,
            },
            body: String::new(),
        }
    }

    #[test]
    fn cron_schedules_and_respects_catch_up_policies() {
        // Daily at 09:00 UTC -> half-interval is 12h.
        let job_auto = make_job(
            Some(ScheduleTrigger {
                cron: Some("0 9 * * *".into()),
                every: None,
                timezone: Some("UTC".into()),
                catch_up: CatchUpPolicy::Auto,
            }),
            None,
        );
        // 2026-11-25T08:00:00Z
        let t0 = parse_timestamp("2026-11-25T08:00:00Z").unwrap();
        let t9 = parse_timestamp("2026-11-25T09:00:00Z").unwrap();
        let init = evaluate_time_trigger(&job_auto, None, t0).unwrap().unwrap();
        assert!(!init.should_fire);
        assert_eq!(init.next_state.next_fire_at, Some(t9));

        // Waking 30 minutes late with Auto catches up.
        let late_30m = evaluate_time_trigger(&job_auto, Some(&init.next_state), t9 + 1800)
            .unwrap()
            .unwrap();
        assert!(late_30m.should_fire);
        assert!(!late_30m.missed_and_skipped);

        // Same lateness with Skip skips.
        let job_skip = make_job(
            Some(ScheduleTrigger {
                cron: Some("0 9 * * *".into()),
                every: None,
                timezone: Some("UTC".into()),
                catch_up: CatchUpPolicy::Skip,
            }),
            None,
        );
        let init_skip = evaluate_time_trigger(&job_skip, None, t0).unwrap().unwrap();
        let skipped = evaluate_time_trigger(&job_skip, Some(&init_skip.next_state), t9 + 1800)
            .unwrap()
            .unwrap();
        assert!(!skipped.should_fire);
        assert!(skipped.missed_and_skipped);
    }

    #[test]
    fn once_fires_once_and_resolves_relative_offsets() {
        let now = parse_timestamp("2026-11-25T10:00:00Z").unwrap();
        let rel = resolve_once_input("+15m", now).unwrap();
        assert_eq!(parse_timestamp(&rel).unwrap(), now + 900);

        let job = make_job(
            None,
            Some(OnceTrigger {
                at: "2026-11-25T10:15:00Z".into(),
            }),
        );
        let before = evaluate_time_trigger(&job, None, now).unwrap().unwrap();
        assert!(!before.should_fire);
        assert_eq!(before.next_state.next_fire_at, Some(now + 900));

        let due = evaluate_time_trigger(&job, Some(&before.next_state), now + 905)
            .unwrap()
            .unwrap();
        assert!(due.should_fire);
        assert_eq!(due.next_state.next_fire_at, None);

        let after = evaluate_time_trigger(&job, Some(&due.next_state), now + 960)
            .unwrap()
            .unwrap();
        assert!(!after.should_fire);
    }
}
