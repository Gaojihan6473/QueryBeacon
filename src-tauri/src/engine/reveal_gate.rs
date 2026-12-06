use crate::models::{AppSettings, EdgeStatePayload, EdgeVisualState, RevealMode, TimeWindow};
use crate::storage::sqlite::Database;
use chrono::{DateTime, Local, Timelike};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub static EDGE_REVEALED: AtomicBool = AtomicBool::new(false);

pub fn is_within_reveal_windows(now_minutes: u32, windows: &[TimeWindow]) -> bool {
    for win in windows {
        let Some(start) = parse_hhmm(&win.start) else {
            continue;
        };
        let Some(end) = parse_hhmm(&win.end) else {
            continue;
        };
        if start == end {
            continue;
        }
        if start < end {
            if now_minutes >= start && now_minutes < end {
                return true;
            }
        } else if now_minutes >= start || now_minutes < end {
            return true;
        }
    }
    false
}

fn parse_hhmm(value: &str) -> Option<u32> {
    let mut parts = value.trim().split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    if h > 23 || m > 59 || parts.next().is_some() {
        return None;
    }
    Some(h * 60 + m)
}

pub fn compute_edge_state(db: &Database, settings: &AppSettings) -> EdgeStatePayload {
    compute_edge_state_at(db, settings, Local::now())
}

fn compute_edge_state_at(
    db: &Database,
    settings: &AppSettings,
    now: DateTime<Local>,
) -> EdgeStatePayload {
    let mode = settings.effective_reveal_mode();
    let (total_unseen, ready_count, gate_open) = if mode == RevealMode::AfterCapture {
        let delay_ms = i64::from(settings.reveal_delay_hours) * 3_600_000;
        let cutoff_ms = now.timestamp_millis() - delay_ms;
        let (total, due) = db
            .count_unseen_ready_beacons_by_age(cutoff_ms)
            .unwrap_or((0, 0));
        (total, due, due > 0)
    } else {
        let total = db.count_unseen_ready_beacons().unwrap_or(0);
        let now_minutes = now.hour() * 60 + now.minute();
        let open = mode == RevealMode::Immediate
            || is_within_reveal_windows(now_minutes, &settings.reveal_windows);
        (total, total, open)
    };

    let visual_state = if total_unseen == 0 {
        EdgeVisualState::Idle
    } else if gate_open {
        EdgeVisualState::Revealed
    } else {
        EdgeVisualState::Locked
    };

    let estimated_minutes = if ready_count == 0 {
        0
    } else {
        ready_count.saturating_mul(36).div_ceil(60).max(1)
    };

    EdgeStatePayload {
        visual_state,
        ready_count,
        estimated_minutes,
        capture_paused: settings.capture_paused,
    }
}

pub fn evaluate_and_emit(app: &AppHandle, db: &Database) {
    let Ok(settings) = db.get_settings() else {
        return;
    };
    let payload = compute_edge_state(db, &settings);
    let is_revealed = payload.visual_state == EdgeVisualState::Revealed;
    EDGE_REVEALED.store(is_revealed, Ordering::Release);
    let _ = app.emit("beacon:edge-state", payload);
}

pub fn spawn_reveal_gate_scheduler(app: AppHandle, db: Arc<Database>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            evaluate_and_emit(&app, &db);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::CaptureSessionContext;
    use chrono::{Duration, TimeZone};

    #[test]
    fn checks_regular_and_overnight_windows() {
        let windows = vec![
            TimeWindow {
                start: "12:00".to_string(),
                end: "13:30".to_string(),
            },
            TimeWindow {
                start: "22:30".to_string(),
                end: "01:00".to_string(),
            },
        ];

        assert!(is_within_reveal_windows(12 * 60 + 15, &windows));
        assert!(!is_within_reveal_windows(14 * 60, &windows));
        assert!(is_within_reveal_windows(23 * 60, &windows));
        assert!(is_within_reveal_windows(30, &windows));
        assert!(!is_within_reveal_windows(90, &windows));
    }

    #[test]
    fn delayed_reveal_counts_only_ready_records_past_the_capture_deadline() {
        let db = Database::open_in_memory(String::new()).expect("open database");
        let ctx = CaptureSessionContext::default();
        let first = db
            .insert_beacon("first", &ctx, "ready")
            .expect("first card");
        db.insert_beacon("queued", &ctx, "queued")
            .expect("queued card");
        let captured_at = db.get_record_by_id(first).expect("record").created_at;
        let deadline = Local
            .timestamp_millis_opt(captured_at)
            .single()
            .expect("capture time")
            + Duration::hours(5);
        let settings = AppSettings {
            reveal_mode: Some(RevealMode::AfterCapture),
            ..AppSettings::with_default_export_dir(String::new())
        };

        let before = compute_edge_state_at(&db, &settings, deadline - Duration::milliseconds(1));
        assert_eq!(before.visual_state, EdgeVisualState::Locked);
        assert_eq!(before.ready_count, 0);

        let at_deadline = compute_edge_state_at(&db, &settings, deadline);
        assert_eq!(at_deadline.visual_state, EdgeVisualState::Revealed);
        assert_eq!(at_deadline.ready_count, 1);

        db.mark_exported(first, None).expect("export card");
        let after = compute_edge_state_at(&db, &settings, deadline);
        assert_eq!(after.visual_state, EdgeVisualState::Idle);
        assert_eq!(after.ready_count, 0);
    }

    #[test]
    fn viewing_or_grouping_draft_silences_edge_per_record() {
        let db = Database::open_in_memory(String::new()).expect("open database");
        let ctx = CaptureSessionContext::default();
        let first = db
            .insert_beacon("first draft", &ctx, "ready")
            .expect("first draft");
        let second = db
            .insert_beacon("second draft", &ctx, "ready")
            .expect("second draft");
        let settings = AppSettings {
            reveal_mode: Some(RevealMode::Immediate),
            ..AppSettings::with_default_export_dir(String::new())
        };

        let lit = compute_edge_state_at(&db, &settings, Local::now());
        assert_eq!(lit.visual_state, EdgeVisualState::Revealed);
        assert_eq!(lit.ready_count, 2);

        // 点开第一条草稿查看后，仅减少 1 条未读，剩余未读草稿继续亮灯
        assert!(db.mark_beacon_viewed(first).expect("mark first viewed"));
        assert!(!db.mark_beacon_viewed(first).expect("idempotent mark"));
        let partial = compute_edge_state_at(&db, &settings, Local::now());
        assert_eq!(partial.visual_state, EdgeVisualState::Revealed);
        assert_eq!(partial.ready_count, 1);

        // 将第二条直接拖进分组后，所有未读草稿清空，立刻熄灯
        let group = db
            .create_drawer_group("产品设计", Some("slate"), &[second])
            .expect("group second");
        assert_eq!(group.name, "产品设计");
        let silent = compute_edge_state_at(&db, &settings, Local::now());
        assert_eq!(silent.visual_state, EdgeVisualState::Idle);
        assert_eq!(silent.ready_count, 0);

        // 再捕获一条新草稿后重新亮起微光
        let _third = db
            .insert_beacon("third draft", &ctx, "ready")
            .expect("third draft");
        let relit = compute_edge_state_at(&db, &settings, Local::now());
        assert_eq!(relit.visual_state, EdgeVisualState::Revealed);
        assert_eq!(relit.ready_count, 1);
    }

    #[test]
    fn legacy_settings_keep_their_reveal_mode() {
        let defaults = AppSettings::with_default_export_dir(String::new());
        let mut legacy = serde_json::to_value(defaults).expect("settings JSON");
        let fields = legacy.as_object_mut().expect("settings fields");
        fields.remove("revealMode");
        fields.remove("revealDelayHours");

        for (always, mode) in [
            (false, RevealMode::FixedWindow),
            (true, RevealMode::Immediate),
        ] {
            legacy["alwaysReveal"] = always.into();
            let restored: AppSettings =
                serde_json::from_value(legacy.clone()).expect("old settings");
            assert_eq!(restored.effective_reveal_mode(), mode);
            assert_eq!(restored.reveal_delay_hours, 5);
        }
    }
}
