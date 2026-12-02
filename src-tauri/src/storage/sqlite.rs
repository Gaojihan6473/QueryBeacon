use crate::models::{
    classify_input_mode, normalize_topic_tags, AnalysisOutput, AppSettings, BeaconRecordItem,
    CaptureSessionContext, DiscardReason, PerspectiveModule, QueuedBeacon, ReviewCardItem,
    TelemetrySummary, MAX_USER_TOPIC_TAGS,
};
use chrono::Utc;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use thiserror::Error;
#[cfg(test)]
use uuid::Uuid;

const BEACON_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
pub const DELETE_UNDO_WINDOW: Duration = Duration::from_secs(5);

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("SQLite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Storage mutex poisoned")]
    LockPoisoned,
    #[error("Record not found")]
    NotFound,
    #[error("当前没有可撤销的删除")]
    DeleteUndoUnavailable,
}

struct DeletedBeacon {
    id: i64,
    deadline: Instant,
    image_path: Option<String>,
    beacon: Vec<Value>,
    analyses: Vec<Vec<Value>>,
}

pub struct Database {
    conn: Mutex<Connection>,
    deleted_beacon: Mutex<Option<DeletedBeacon>>,
    default_export_dir: String,
}

impl Database {
    pub fn open(db_path: &Path, default_export_dir: String) -> Result<Self, StorageError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let conn = Connection::open(db_path)?;
        Self::init_with_conn(conn, default_export_dir)
    }

    #[cfg(test)]
    pub fn open_in_memory(default_export_dir: String) -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        Self::init_with_conn(conn, default_export_dir)
    }

    fn init_with_conn(conn: Connection, default_export_dir: String) -> Result<Self, StorageError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;

        Self::run_migrations(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
            deleted_beacon: Mutex::new(None),
            default_export_dir,
        })
    }

    fn run_migrations(conn: &Connection) -> Result<(), StorageError> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version     INTEGER PRIMARY KEY,
                applied_at  INTEGER NOT NULL
            );",
        )?;

        let current_version: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);

        if current_version < 1 {
            conn.execute_batch(
                "BEGIN;
                CREATE TABLE IF NOT EXISTS beacons (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    uuid            TEXT NOT NULL UNIQUE,
                    raw_input       TEXT NOT NULL,
                    input_mode      TEXT NOT NULL,
                    context_source  TEXT NOT NULL,
                    context_text    TEXT,
                    image_path      TEXT,
                    source_app      TEXT NOT NULL,
                    source_title    TEXT NOT NULL,
                    source_anchor   TEXT,
                    status          TEXT NOT NULL,
                    discard_reason  TEXT,
                    cluster_id      INTEGER,
                    created_at      INTEGER NOT NULL,
                    analyzed_at     INTEGER,
                    reviewed_at     INTEGER,
                    expires_at      INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_beacons_status_created
                    ON beacons(status, created_at);

                CREATE TABLE IF NOT EXISTS beacon_analyses (
                    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                    beacon_id           INTEGER NOT NULL REFERENCES beacons(id) ON DELETE CASCADE,
                    version             INTEGER NOT NULL DEFAULT 1,
                    user_hint           TEXT,
                    restored_question   TEXT NOT NULL,
                    hook_sentence       TEXT NOT NULL,
                    core_insights_json  TEXT NOT NULL,
                    modules_json        TEXT NOT NULL,
                    topic_tags_json     TEXT NOT NULL,
                    model_used          TEXT NOT NULL,
                    total_tokens        INTEGER DEFAULT 0,
                    created_at          INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_analyses_beacon_ver
                    ON beacon_analyses(beacon_id, version DESC);

                CREATE TABLE IF NOT EXISTS telemetry_events (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_name      TEXT NOT NULL,
                    duration_ms     INTEGER,
                    payload_json    TEXT,
                    created_at      INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_telemetry_event_time
                    ON telemetry_events(event_name, created_at);

                CREATE TABLE IF NOT EXISTS settings (
                    key             TEXT PRIMARY KEY,
                    value_json      TEXT NOT NULL
                );
                COMMIT;",
            )?;

            let now = Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?1)",
                params![now],
            )?;
        }

        if current_version < 2 {
            conn.execute_batch(
                "BEGIN;
                ALTER TABLE beacons ADD COLUMN user_note TEXT;
                ALTER TABLE beacons ADD COLUMN pending_hint TEXT;
                CREATE INDEX IF NOT EXISTS idx_beacons_status_expires
                    ON beacons(status, expires_at);
                COMMIT;",
            )?;

            let now = Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?1)",
                params![now],
            )?;
        }

        if current_version < 3 {
            conn.execute_batch(
                "BEGIN;
                ALTER TABLE beacons ADD COLUMN custom_tags_json TEXT;
                COMMIT;",
            )?;

            let now = Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?1)",
                params![now],
            )?;
        }

        Ok(())
    }

    #[cfg(test)]
    pub fn insert_beacon(
        &self,
        raw_input: &str,
        ctx: &CaptureSessionContext,
        status: &str,
    ) -> Result<i64, StorageError> {
        let uuid = Uuid::new_v4().to_string();
        self.insert_beacon_with_image(&uuid, raw_input, ctx, None, status)
    }

    pub fn insert_beacon_with_image(
        &self,
        uuid: &str,
        raw_input: &str,
        ctx: &CaptureSessionContext,
        image_path: Option<&str>,
        status: &str,
    ) -> Result<i64, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let expires_at = now + BEACON_TTL_MS;
        let input_mode = classify_input_mode(raw_input);

        conn.execute(
            "INSERT INTO beacons (
                uuid, raw_input, input_mode, context_source, context_text, image_path,
                source_app, source_title, source_anchor, status, discard_reason, cluster_id,
                created_at, analyzed_at, reviewed_at, expires_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11, NULL, NULL, ?12)",
            params![
                uuid,
                raw_input,
                input_mode,
                ctx.source.as_db_str(),
                ctx.context_text,
                image_path,
                ctx.source_app,
                ctx.source_title,
                ctx.source_anchor,
                status,
                now,
                expires_at,
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn record_telemetry(
        &self,
        event_name: &str,
        duration_ms: Option<u64>,
        payload_json: Option<&str>,
    ) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let dur = duration_ms.map(|d| d as i64);
        conn.execute(
            "INSERT INTO telemetry_events (event_name, duration_ms, payload_json, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![event_name, dur, payload_json, now],
        )?;
        Ok(())
    }

    pub fn reset_stale_processing(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE beacons SET status = 'queued' WHERE status = 'processing'",
            [],
        )?;
        Ok(changed)
    }

    pub fn claim_next_queued(&self) -> Result<Option<QueuedBeacon>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let next: Option<QueuedBeacon> = conn
            .query_row(
                "SELECT id, raw_input, input_mode, context_source, context_text, image_path, pending_hint
                 FROM beacons
                 WHERE status = 'queued'
                 ORDER BY created_at ASC
                 LIMIT 1",
                [],
                |row| {
                    Ok(QueuedBeacon {
                        id: row.get(0)?,
                        raw_input: row.get(1)?,
                        input_mode: row.get(2)?,
                        context_source: row.get(3)?,
                        context_text: row.get(4)?,
                        image_path: row.get(5)?,
                        user_hint: row.get(6)?,
                    })
                },
            )
            .optional()?;

        if let Some(ref item) = next {
            conn.execute(
                "UPDATE beacons SET status = 'processing' WHERE id = ?1",
                params![item.id],
            )?;
        }
        Ok(next)
    }

    pub fn mark_beacon_ready_without_analysis(&self, beacon_id: i64) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let updated = conn.execute(
            "UPDATE beacons
             SET status = 'ready',
                 pending_hint = NULL,
                 expires_at = CASE WHEN expires_at < ?1 THEN ?1 ELSE expires_at END
             WHERE id = ?2 AND status = 'processing'",
            params![next_expires_at, beacon_id],
        )?;
        Ok(updated > 0)
    }

    pub fn promote_queued_to_ready_without_llm(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let changed = conn.execute(
            "UPDATE beacons
             SET status = 'ready',
                 pending_hint = NULL,
                 expires_at = CASE WHEN expires_at < ?1 THEN ?1 ELSE expires_at END
             WHERE status = 'queued'",
            params![next_expires_at],
        )?;
        Ok(changed)
    }

    pub fn peek_next_ready_without_analysis(
        &self,
        skip_ids: &[i64],
    ) -> Result<Option<QueuedBeacon>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT b.id, b.raw_input, b.input_mode, b.context_source, b.context_text, b.image_path, b.pending_hint
             FROM beacons b
             WHERE b.status = 'ready'
               AND NOT EXISTS (
                   SELECT 1 FROM beacon_analyses a WHERE a.beacon_id = b.id
               )
             ORDER BY b.created_at DESC, b.id DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(QueuedBeacon {
                id: row.get(0)?,
                raw_input: row.get(1)?,
                input_mode: row.get(2)?,
                context_source: row.get(3)?,
                context_text: row.get(4)?,
                image_path: row.get(5)?,
                user_hint: row.get(6)?,
            })
        })?;
        for row in rows {
            let item = row?;
            if !skip_ids.contains(&item.id) {
                return Ok(Some(item));
            }
        }
        Ok(None)
    }

    pub fn attach_analysis_preserving_status(
        &self,
        beacon_id: i64,
        output: &AnalysisOutput,
        model_used: &str,
        total_tokens: i64,
        user_hint: Option<&str>,
    ) -> Result<bool, StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let core_json = serde_json::to_string(&output.core_insights)?;
        let modules_json = serde_json::to_string(&output.modules)?;
        let tags_json = serde_json::to_string(&output.topic_tags)?;
        let cleaned_hint = user_hint.map(str::trim).filter(|s| !s.is_empty());

        let tx = conn.transaction()?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT id FROM beacons WHERE id = ?1",
                params![beacon_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(false);
        }

        let existing_analyses: i64 = tx.query_row(
            "SELECT COUNT(*) FROM beacon_analyses WHERE beacon_id = ?1",
            params![beacon_id],
            |r| r.get(0),
        )?;
        if existing_analyses > 0 {
            return Ok(false);
        }

        tx.execute(
            "UPDATE beacons
             SET analyzed_at = ?1,
                 pending_hint = NULL
             WHERE id = ?2",
            params![now, beacon_id],
        )?;

        tx.execute(
            "INSERT INTO beacon_analyses (
                beacon_id, version, user_hint, restored_question, hook_sentence,
                core_insights_json, modules_json, topic_tags_json, model_used, total_tokens, created_at
            ) VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                beacon_id,
                cleaned_hint,
                output.restored_question,
                output.hook_sentence,
                core_json,
                modules_json,
                tags_json,
                model_used,
                total_tokens,
                now,
            ],
        )?;

        tx.commit()?;
        Ok(true)
    }

    pub fn mark_beacon_ready(
        &self,
        beacon_id: i64,
        output: &AnalysisOutput,
        model_used: &str,
        total_tokens: i64,
        user_hint: Option<&str>,
    ) -> Result<(), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let core_json = serde_json::to_string(&output.core_insights)?;
        let modules_json = serde_json::to_string(&output.modules)?;
        let tags_json = serde_json::to_string(&output.topic_tags)?;
        let cleaned_hint = user_hint.map(str::trim).filter(|s| !s.is_empty());

        let tx = conn.transaction()?;
        let changed = tx.execute(
            "UPDATE beacons
             SET status = 'ready',
                 analyzed_at = ?1,
                 pending_hint = NULL,
                 expires_at = CASE WHEN expires_at < ?2 THEN ?2 ELSE expires_at END
             WHERE id = ?3 AND status = 'processing'",
            params![now, next_expires_at, beacon_id],
        )?;
        if changed == 0 {
            return Ok(());
        }

        let next_ver: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM beacon_analyses WHERE beacon_id = ?1",
            params![beacon_id],
            |r| r.get(0),
        )?;

        tx.execute(
            "INSERT INTO beacon_analyses (
                beacon_id, version, user_hint, restored_question, hook_sentence,
                core_insights_json, modules_json, topic_tags_json, model_used, total_tokens, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                beacon_id,
                next_ver,
                cleaned_hint,
                output.restored_question,
                output.hook_sentence,
                core_json,
                modules_json,
                tags_json,
                model_used,
                total_tokens,
                now,
            ],
        )?;

        tx.commit()?;
        Ok(())
    }

    pub fn requeue_beacon(&self, beacon_id: i64) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE beacons SET status = 'queued' WHERE id = ?1 AND status = 'processing'",
            params![beacon_id],
        )?;
        Ok(changed != 0)
    }

    pub fn mark_beacon_failed(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "UPDATE beacons SET status = 'failed' WHERE id = ?1 AND status = 'processing'",
            params![beacon_id],
        )?;
        Ok(())
    }

    pub fn retry_failed_beacons(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE beacons SET status = 'queued' WHERE status = 'failed'",
            [],
        )?;
        Ok(changed)
    }

    pub fn retry_single_beacon(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let affected = conn.execute(
            "UPDATE beacons SET status = 'queued', discard_reason = NULL, reviewed_at = NULL WHERE id = ?1",
            params![beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn restore_beacon_to_ready(&self, beacon_id: i64) -> Result<String, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let next_status = "ready";
        let affected = conn.execute(
            "UPDATE beacons SET status = ?1, discard_reason = NULL, reviewed_at = NULL, expires_at = ?2 WHERE id = ?3",
            params![next_status, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(next_status.to_string())
    }

    pub fn update_beacon_text(&self, beacon_id: i64, raw_input: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let affected = conn.execute(
            "UPDATE beacons SET raw_input = ?1, input_mode = ?2 WHERE id = ?3",
            params![raw_input, classify_input_mode(raw_input), beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn update_user_note(
        &self,
        beacon_id: i64,
        user_note: &str,
    ) -> Result<Option<String>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let value = if user_note.trim().is_empty() {
            None
        } else {
            Some(user_note.to_string())
        };
        let affected = conn.execute(
            "UPDATE beacons SET user_note = ?1 WHERE id = ?2",
            params![value, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(value)
    }

    pub fn update_beacon_tags(
        &self,
        beacon_id: i64,
        tags: &[String],
    ) -> Result<Vec<String>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let normalized = normalize_topic_tags(tags, MAX_USER_TOPIC_TAGS);
        let tags_json = serde_json::to_string(&normalized)?;
        let affected = conn.execute(
            "UPDATE beacons SET custom_tags_json = ?1 WHERE id = ?2",
            params![tags_json, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(normalized)
    }

    /// 统计全库出现频次达到 `min_count` 的常用标签，供 AI 推演软词表参考。
    pub fn list_frequent_topic_tags(
        &self,
        min_count: usize,
        limit: usize,
    ) -> Result<Vec<String>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT COALESCE(b.custom_tags_json, a.topic_tags_json)
             FROM beacons b
             LEFT JOIN beacon_analyses a ON a.id = (
                SELECT a2.id FROM beacon_analyses a2
                WHERE a2.beacon_id = b.id
                ORDER BY a2.version DESC
                LIMIT 1
             )
             WHERE COALESCE(b.custom_tags_json, a.topic_tags_json) IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut counts: HashMap<String, (String, usize)> = HashMap::new();
        for row in rows {
            let json = row?;
            let Ok(tags) = serde_json::from_str::<Vec<String>>(&json) else {
                continue;
            };
            let mut per_record_seen = HashSet::new();
            for tag in normalize_topic_tags(tags, MAX_USER_TOPIC_TAGS) {
                let key = tag.to_lowercase();
                if !per_record_seen.insert(key.clone()) {
                    continue;
                }
                counts
                    .entry(key)
                    .and_modify(|(_, count)| *count += 1)
                    .or_insert((tag, 1));
            }
        }
        let mut ranked: Vec<(String, usize)> = counts
            .into_values()
            .filter(|(_, count)| *count >= min_count)
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(limit);
        Ok(ranked.into_iter().map(|(tag, _)| tag).collect())
    }

    pub fn queue_reanalyze_with_hint(
        &self,
        beacon_id: i64,
        user_hint: &str,
    ) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let cleaned = user_hint.trim();
        let hint_value = if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        };
        let affected = conn.execute(
            "UPDATE beacons
             SET status = 'queued',
                 pending_hint = ?1,
                 discard_reason = NULL,
                 reviewed_at = NULL,
                 expires_at = ?2
             WHERE id = ?3",
            params![hint_value, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn expire_stale_beacons(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        // 若旧版本曾有残留 deep_dive 状态记录，平滑归还至待批阅以免丢失
        let _ = conn.execute(
            "UPDATE beacons SET status = 'ready' WHERE status = 'deep_dive'",
            [],
        );
        let changed = conn.execute(
            "UPDATE beacons
             SET status = 'expired'
             WHERE status = 'ready' AND expires_at <= ?1",
            params![now],
        )?;
        Ok(changed)
    }

    pub fn delete_beacon(&self, beacon_id: i64) -> Result<(Instant, Option<String>), StorageError> {
        let mut deleted = self
            .deleted_beacon
            .lock()
            .map_err(|_| StorageError::LockPoisoned)?;
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;
        // Read complete rows in table column order so that undo preserves every analysis version.
        let read_row = |row: &rusqlite::Row<'_>| {
            (0..row.as_ref().column_count())
                .map(|index| row.get(index))
                .collect()
        };
        let image_path: Option<String> = tx
            .query_row(
                "SELECT image_path FROM beacons WHERE id = ?1",
                [beacon_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        let beacon = tx
            .query_row("SELECT * FROM beacons WHERE id = ?1", [beacon_id], read_row)
            .optional()?
            .ok_or(StorageError::NotFound)?;
        let analyses = {
            let mut stmt = tx.prepare("SELECT * FROM beacon_analyses WHERE beacon_id = ?1")?;
            let rows = stmt.query_map([beacon_id], read_row)?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        tx.execute("DELETE FROM beacons WHERE id = ?1", [beacon_id])?;
        tx.commit()?;

        let superseded_image = deleted.as_ref().and_then(|item| item.image_path.clone());
        let deadline = Instant::now() + DELETE_UNDO_WINDOW;
        *deleted = Some(DeletedBeacon {
            id: beacon_id,
            deadline,
            image_path,
            beacon,
            analyses,
        });
        Ok((deadline, superseded_image))
    }

    pub fn undo_delete_beacon(&self, beacon_id: i64) -> Result<bool, StorageError> {
        let mut deleted = self
            .deleted_beacon
            .lock()
            .map_err(|_| StorageError::LockPoisoned)?;
        let snapshot = deleted
            .as_ref()
            .filter(|item| item.id == beacon_id && Instant::now() < item.deadline)
            .ok_or(StorageError::DeleteUndoUnavailable)?;
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;

        let insert_row = |table, values: &[Value]| -> rusqlite::Result<usize> {
            let placeholders = vec!["?"; values.len()].join(", ");
            tx.execute(
                &format!("INSERT INTO {table} VALUES ({placeholders})"),
                params_from_iter(values),
            )
        };
        insert_row("beacons", &snapshot.beacon)?;
        for analysis in &snapshot.analyses {
            insert_row("beacon_analyses", analysis)?;
        }

        tx.execute(
            "UPDATE beacons SET status = 'queued' WHERE id = ?1 AND status = 'processing'",
            [beacon_id],
        )?;
        let queued = tx.query_row(
            "SELECT status = 'queued' FROM beacons WHERE id = ?1",
            [beacon_id],
            |row| row.get(0),
        )?;
        tx.commit()?;
        *deleted = None;
        Ok(queued)
    }

    pub fn discard_delete_undo(&self, deadline: Instant) -> Option<String> {
        if let Ok(mut deleted) = self.deleted_beacon.lock() {
            if deleted
                .as_ref()
                .is_some_and(|item| item.deadline == deadline)
            {
                return deleted.take().and_then(|item| item.image_path);
            }
        }
        None
    }

    pub fn list_all_image_paths(&self) -> Result<HashSet<String>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT image_path FROM beacons WHERE image_path IS NOT NULL AND image_path != ''",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut paths = HashSet::new();
        for item in rows {
            paths.insert(item?);
        }
        Ok(paths)
    }

    pub fn get_beacon_image_path(&self, beacon_id: i64) -> Result<Option<String>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let path: Option<Option<String>> = conn
            .query_row(
                "SELECT image_path FROM beacons WHERE id = ?1",
                params![beacon_id],
                |row| row.get(0),
            )
            .optional()?;
        match path {
            Some(inner) => Ok(inner.filter(|s| !s.trim().is_empty())),
            None => Err(StorageError::NotFound),
        }
    }

    pub fn list_all_records(&self) -> Result<Vec<BeaconRecordItem>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT
                b.id, b.uuid, b.status, b.discard_reason, b.raw_input, b.user_note,
                b.context_source, b.context_text, b.image_path, b.source_app, b.source_title,
                b.source_anchor, b.created_at, b.analyzed_at, b.reviewed_at,
                a.restored_question, a.hook_sentence, a.core_insights_json,
                a.modules_json, COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
             FROM beacons b
             LEFT JOIN beacon_analyses a ON a.id = (
                SELECT a2.id FROM beacon_analyses a2
                WHERE a2.beacon_id = b.id
                ORDER BY a2.version DESC
                LIMIT 1
             )
             ORDER BY b.created_at DESC",
        )?;

        let rows = stmt.query_map([], map_record_row)?;
        let mut result = Vec::new();
        for item in rows {
            result.push(item?);
        }
        Ok(result)
    }

    pub fn get_record_by_id(&self, beacon_id: i64) -> Result<BeaconRecordItem, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let item = conn
            .query_row(
                "SELECT
                    b.id, b.uuid, b.status, b.discard_reason, b.raw_input, b.user_note,
                    b.context_source, b.context_text, b.image_path, b.source_app, b.source_title,
                    b.source_anchor, b.created_at, b.analyzed_at, b.reviewed_at,
                    a.restored_question, a.hook_sentence, a.core_insights_json,
                    a.modules_json, COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
                 FROM beacons b
                 LEFT JOIN beacon_analyses a ON a.id = (
                    SELECT a2.id FROM beacon_analyses a2
                    WHERE a2.beacon_id = b.id
                    ORDER BY a2.version DESC
                    LIMIT 1
                 )
                 WHERE b.id = ?1",
                params![beacon_id],
                map_record_row,
            )
            .optional()?;
        item.ok_or(StorageError::NotFound)
    }

    pub fn count_ready_beacons(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'ready'",
            [],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn count_ready_beacons_by_age(
        &self,
        cutoff_ms: i64,
    ) -> Result<(usize, usize), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let counts = conn.query_row(
            "SELECT COUNT(*), COUNT(CASE WHEN created_at <= ?1 THEN 1 END)
             FROM beacons WHERE status = 'ready'",
            [cutoff_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(counts)
    }

    pub fn list_ready_cards(&self) -> Result<Vec<ReviewCardItem>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        query_cards_by_status(&conn, "ready", "b.created_at DESC, b.id DESC")
    }

    pub fn get_ready_card_by_id(&self, beacon_id: i64) -> Result<ReviewCardItem, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let item = conn
            .query_row(
                "SELECT
                    b.id, b.uuid, b.raw_input, b.user_note, b.context_source, b.context_text,
                    b.image_path, b.source_app, b.source_title, b.source_anchor, b.created_at,
                    b.analyzed_at, b.reviewed_at, a.restored_question, a.hook_sentence,
                    a.core_insights_json, a.modules_json,
                    COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
                 FROM beacons b
                 LEFT JOIN beacon_analyses a ON a.id = (
                    SELECT a2.id FROM beacon_analyses a2
                    WHERE a2.beacon_id = b.id
                    ORDER BY a2.version DESC
                    LIMIT 1
                 )
                 WHERE b.id = ?1",
                params![beacon_id],
                map_review_card_row,
            )
            .optional()?;

        item.ok_or(StorageError::NotFound)
    }

    pub fn mark_exported(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE beacons SET status = 'exported', reviewed_at = ?1 WHERE id = ?2",
            params![now, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn mark_archived(&self, beacon_id: i64, reason: DiscardReason) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE beacons SET status = 'archived', discard_reason = ?1, reviewed_at = ?2 WHERE id = ?3",
            params![reason.as_db_str(), now, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn get_settings(&self) -> Result<AppSettings, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = 'app_settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;

        match raw {
            Some(json) => {
                let parsed: AppSettings = serde_json::from_str(&json)?;
                Ok(parsed)
            }
            None => Ok(AppSettings::with_default_export_dir(
                self.default_export_dir.clone(),
            )),
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let json = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO settings (key, value_json) VALUES ('app_settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![json],
        )?;
        Ok(())
    }

    pub fn get_telemetry_summary(&self) -> Result<TelemetrySummary, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;

        let total_captured: i64 =
            conn.query_row("SELECT COUNT(*) FROM beacons", [], |r| r.get(0))?;
        let queued_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status IN ('queued', 'processing')",
            [],
            |r| r.get(0),
        )?;
        let ready_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'ready'",
            [],
            |r| r.get(0),
        )?;
        let expired_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'expired'",
            [],
            |r| r.get(0),
        )?;
        let failed_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'failed'",
            [],
            |r| r.get(0),
        )?;
        let exported_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'exported'",
            [],
            |r| r.get(0),
        )?;
        let archived_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'archived'",
            [],
            |r| r.get(0),
        )?;
        let escalated_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status = 'escalated'",
            [],
            |r| r.get(0),
        )?;
        let l1_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE context_source = 'L1_selection'",
            [],
            |r| r.get(0),
        )?;
        let drift_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE discard_reason = 'context_drift'",
            [],
            |r| r.get(0),
        )?;
        let total_tokens: i64 = conn.query_row(
            "SELECT COALESCE(SUM(total_tokens), 0) FROM beacon_analyses",
            [],
            |r| r.get(0),
        )?;

        let avg_capture: f64 = conn.query_row(
            "SELECT COALESCE(AVG(duration_ms), 0.0)
             FROM telemetry_events
             WHERE event_name IN ('capture_done', 'capture_escape') AND duration_ms IS NOT NULL",
            [],
            |r| r.get(0),
        )?;

        let mut stmt = conn.prepare(
            "SELECT duration_ms FROM telemetry_events
             WHERE event_name = 'capture_open' AND duration_ms IS NOT NULL
             ORDER BY duration_ms ASC",
        )?;
        let open_latencies: Vec<i64> = stmt
            .query_map([], |r| r.get(0))?
            .filter_map(Result::ok)
            .collect();
        let p95_open_latency_ms = if open_latencies.is_empty() {
            0
        } else {
            let idx = ((open_latencies.len() as f64) * 0.95).ceil() as usize;
            let clamped = idx.saturating_sub(1).min(open_latencies.len() - 1);
            open_latencies[clamped].max(0) as u64
        };

        let total = total_captured.max(0) as f64;
        let round1 = |v: f64| (v * 10.0).round() / 10.0;

        let l1_capture_rate_pct = if total > 0.0 {
            round1((l1_count as f64 / total) * 100.0)
        } else {
            0.0
        };
        let escape_rate_pct = if total > 0.0 {
            round1((escalated_count as f64 / total) * 100.0)
        } else {
            0.0
        };
        let reviewed_total = (exported_count + archived_count) as f64;
        let context_drift_rate_pct = if reviewed_total > 0.0 {
            round1((drift_count as f64 / reviewed_total) * 100.0)
        } else {
            0.0
        };
        let export_conversion_rate_pct = if reviewed_total > 0.0 {
            round1((exported_count as f64 / reviewed_total) * 100.0)
        } else {
            0.0
        };

        Ok(TelemetrySummary {
            total_captured: total_captured.max(0) as usize,
            queued_count: queued_count.max(0) as usize,
            ready_count: ready_count.max(0) as usize,
            expired_count: expired_count.max(0) as usize,
            failed_count: failed_count.max(0) as usize,
            exported_count: exported_count.max(0) as usize,
            archived_count: archived_count.max(0) as usize,
            escalated_count: escalated_count.max(0) as usize,
            avg_capture_duration_ms: avg_capture.round().max(0.0) as u64,
            p95_open_latency_ms,
            l1_capture_rate_pct,
            escape_rate_pct,
            escape_rate_alert: escape_rate_pct > 30.0,
            context_drift_rate_pct,
            export_conversion_rate_pct,
            total_tokens,
        })
    }

    pub fn count_analyses_today(&self) -> Result<usize, StorageError> {
        let now_local = chrono::Local::now();
        let today_start_ms = now_local
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .and_then(|dt| dt.and_local_timezone(chrono::Local).earliest())
            .map(|dt| dt.timestamp_millis())
            .unwrap_or_else(|| Utc::now().timestamp_millis() - 86_400_000);
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacon_analyses WHERE created_at >= ?1",
            params![today_start_ms],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }
}

fn query_cards_by_status(
    conn: &Connection,
    status: &str,
    order_by: &str,
) -> Result<Vec<ReviewCardItem>, StorageError> {
    let sql = format!(
        "SELECT
            b.id, b.uuid, b.raw_input, b.user_note, b.context_source, b.context_text,
            b.image_path, b.source_app, b.source_title, b.source_anchor, b.created_at,
            b.analyzed_at, b.reviewed_at, a.restored_question, a.hook_sentence,
            a.core_insights_json, a.modules_json,
            COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
         FROM beacons b
         LEFT JOIN beacon_analyses a ON a.id = (
            SELECT a2.id FROM beacon_analyses a2
            WHERE a2.beacon_id = b.id
            ORDER BY a2.version DESC
            LIMIT 1
         )
         WHERE b.status = ?1
         ORDER BY {order_by}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![status], map_review_card_row)?;
    let mut result = Vec::new();
    for item in rows {
        result.push(item?);
    }
    Ok(result)
}

fn map_review_card_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReviewCardItem> {
    let core_json: Option<String> = row.get(15)?;
    let modules_json: Option<String> = row.get(16)?;
    let tags_json: Option<String> = row.get(17)?;

    Ok(ReviewCardItem {
        id: row.get(0)?,
        uuid: row.get(1)?,
        raw_input: row.get(2)?,
        user_note: row.get(3)?,
        context_source: row.get(4)?,
        context_text: row.get(5)?,
        image_path: row.get(6)?,
        source_app: row.get(7)?,
        source_title: row.get(8)?,
        source_anchor: row.get(9)?,
        created_at: row.get(10)?,
        analyzed_at: row.get(11)?,
        reviewed_at: row.get(12)?,
        restored_question: row.get::<_, Option<String>>(13)?.unwrap_or_default(),
        hook_sentence: row.get::<_, Option<String>>(14)?.unwrap_or_default(),
        core_insights: core_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default(),
        modules: modules_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default(),
        topic_tags: tags_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default(),
        model_used: row.get::<_, Option<String>>(18)?.unwrap_or_default(),
    })
}

fn map_record_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BeaconRecordItem> {
    let core_json: Option<String> = row.get(17)?;
    let modules_json: Option<String> = row.get(18)?;
    let tags_json: Option<String> = row.get(19)?;

    let core_insights = core_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default();
    let modules = modules_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<PerspectiveModule>>(s).ok())
        .unwrap_or_default();
    let topic_tags = tags_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default();

    Ok(BeaconRecordItem {
        id: row.get(0)?,
        uuid: row.get(1)?,
        status: row.get(2)?,
        discard_reason: row.get(3)?,
        raw_input: row.get(4)?,
        user_note: row.get(5)?,
        context_source: row.get(6)?,
        context_text: row.get(7)?,
        image_path: row.get(8)?,
        source_app: row.get(9)?,
        source_title: row.get(10)?,
        source_anchor: row.get(11)?,
        created_at: row.get(12)?,
        analyzed_at: row.get(13)?,
        reviewed_at: row.get(14)?,
        restored_question: row.get(15)?,
        hook_sentence: row.get(16)?,
        core_insights,
        modules,
        topic_tags,
        model_used: row.get(20)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ContextSource, PerspectiveKind};

    #[test]
    fn migration_and_lifecycle_work() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext {
            source: ContextSource::L1Selection,
            context_text: Some("selected text".to_string()),
            selection_char_len: 13,
            source_app: "msedge.exe".to_string(),
            source_title: "Paper".to_string(),
            source_anchor: Some("https://example.com".to_string()),
            open_latency_ms: 18,
            ..Default::default()
        };

        let id = db
            .insert_beacon("Why does this happen?", &ctx, "queued")
            .expect("insert");
        db.record_telemetry("capture_done", Some(1800), None)
            .expect("telemetry");
        db.record_telemetry("capture_open", Some(18), None)
            .expect("telemetry open");

        let claimed = db.claim_next_queued().expect("claim").expect("one item");
        assert_eq!(claimed.id, id);

        let analysis = AnalysisOutput {
            restored_question: "为什么在并发场景下会出现该问题？".to_string(),
            hook_sentence: "核心矛盾在于状态竞态而非吞吐量。".to_string(),
            core_insights: vec!["要点一".to_string()],
            modules: vec![PerspectiveModule {
                kind: PerspectiveKind::Challenge,
                label: "反例压测".to_string(),
                content: "若采用单写者队列则不会触发。".to_string(),
            }],
            topic_tags: vec!["并发".to_string()],
        };

        db.mark_beacon_ready(id, &analysis, "gpt-4o-mini", 320, None)
            .expect("ready");
        assert_eq!(db.count_ready_beacons().expect("count"), 1);

        let cards = db.list_ready_cards().expect("list");
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].restored_question, analysis.restored_question);

        db.mark_exported(id).expect("export");
        assert_eq!(db.count_ready_beacons().expect("count after"), 0);

        let summary = db.get_telemetry_summary().expect("summary");
        assert_eq!(summary.total_captured, 1);
        assert_eq!(summary.exported_count, 1);
        assert_eq!(summary.l1_capture_rate_pct, 100.0);
        assert_eq!(summary.export_conversion_rate_pct, 100.0);
        assert_eq!(summary.total_tokens, 320);
        assert_eq!(summary.p95_open_latency_ms, 18);
    }

    #[test]
    fn ready_cards_are_ordered_by_capture_time_newest_first() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();
        let analysis = AnalysisOutput {
            restored_question: "question".to_string(),
            hook_sentence: "hook".to_string(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec![],
        };
        let first = db.insert_beacon("first", &ctx, "queued").expect("first");
        let second = db.insert_beacon("second", &ctx, "queued").expect("second");
        let third = db.insert_beacon("third", &ctx, "queued").expect("third");

        for (id, created_at) in [(second, 2000), (first, 2000), (third, 1000)] {
            db.conn
                .lock()
                .expect("lock db")
                .execute(
                    "UPDATE beacons SET created_at = ?1, status = 'processing' WHERE id = ?2",
                    params![created_at, id],
                )
                .expect("set capture time");
            db.mark_beacon_ready(id, &analysis, "test-model", 0, None)
                .expect("ready");
        }

        let cards = db.list_ready_cards().expect("list ready cards");
        let ids: Vec<_> = cards.into_iter().map(|card| card.id).collect();
        assert_eq!(ids, [second, first, third]);
    }

    #[test]
    fn telemetry_escape_rate_alert_triggers_above_30_pct() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();
        db.insert_beacon("q1", &ctx, "queued").expect("q1");
        db.insert_beacon("q2", &ctx, "escalated").expect("q2");

        let summary = db.get_telemetry_summary().expect("summary");
        assert_eq!(summary.escape_rate_pct, 50.0);
        assert!(summary.escape_rate_alert);
    }

    #[test]
    fn all_records_restore_retry_and_delete_work() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();
        let id1 = db.insert_beacon("问题一", &ctx, "queued").expect("id1");
        let id2 = db.insert_beacon("问题二", &ctx, "failed").expect("id2");

        let analysis = AnalysisOutput {
            restored_question: "还原后的问题一".to_string(),
            hook_sentence: "核心洞察一句".to_string(),
            core_insights: vec!["要点A".to_string()],
            modules: vec![],
            topic_tags: vec!["测试".to_string()],
        };
        assert_eq!(
            db.claim_next_queued().expect("claim").expect("item").id,
            id1
        );
        db.mark_beacon_ready(id1, &analysis, "deepseek-chat", 100, None)
            .expect("ready");
        db.mark_archived(id1, DiscardReason::LowValue)
            .expect("archive");

        let all = db.list_all_records().expect("list all");
        assert_eq!(all.len(), 2);

        let restored_status = db.restore_beacon_to_ready(id1).expect("restore");
        assert_eq!(restored_status, "ready");
        assert_eq!(db.count_ready_beacons().expect("count ready"), 1);

        db.retry_single_beacon(id2).expect("retry single");
        let rec2 = db.get_record_by_id(id2).expect("get rec2");
        assert_eq!(rec2.status, "queued");

        db.delete_beacon(id2).expect("delete");
        assert_eq!(db.list_all_records().expect("list after delete").len(), 1);
    }

    #[test]
    fn undo_delete_restores_original_status_notes_and_all_analysis_versions() {
        let db = Database::open_in_memory(String::new()).expect("db");
        let ctx = CaptureSessionContext::default();
        let id = db.insert_beacon("原话", &ctx, "queued").expect("insert");
        let analysis = AnalysisOutput {
            restored_question: "问题".into(),
            hook_sentence: "线索".into(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec![],
        };
        for model in ["first", "second"] {
            assert_eq!(db.claim_next_queued().expect("claim").expect("item").id, id);
            db.mark_beacon_ready(id, &analysis, model, 20, None)
                .expect("ready");
            db.retry_single_beacon(id).expect("requeue");
        }
        db.update_user_note(id, "我的批注").expect("note");
        db.mark_archived(id, DiscardReason::LowValue)
            .expect("archive");
        let before = db.get_record_by_id(id).expect("before");
        let (deadline, _) = db.delete_beacon(id).expect("delete");
        assert!(db.list_all_records().expect("list").is_empty());
        assert!(!db.undo_delete_beacon(id).expect("undo"));
        let restored = db.get_record_by_id(id).expect("restored");
        assert_eq!(restored.uuid, before.uuid);
        assert_eq!(restored.status, "archived");
        assert_eq!(restored.reviewed_at, before.reviewed_at);
        assert_eq!(restored.user_note.as_deref(), Some("我的批注"));
        assert_eq!(restored.restored_question, before.restored_question);
        assert_eq!(
            db.get_telemetry_summary().expect("summary").total_tokens,
            40
        );
        assert!(matches!(
            db.undo_delete_beacon(id),
            Err(StorageError::DeleteUndoUnavailable)
        ));

        let (next_deadline, _) = db.delete_beacon(id).expect("delete again");
        assert!(db.discard_delete_undo(deadline).is_none());
        assert!(!db.undo_delete_beacon(id).expect("undo still available"));
        db.delete_beacon(id).expect("delete for expiry");
        {
            let mut deleted = db.deleted_beacon.lock().expect("lock");
            deleted.as_mut().expect("snapshot").deadline = next_deadline - DELETE_UNDO_WINDOW;
        }
        assert!(matches!(
            db.undo_delete_beacon(id),
            Err(StorageError::DeleteUndoUnavailable)
        ));
    }

    #[test]
    fn undo_delete_requeues_processing_and_ignores_late_worker_updates() {
        let db = Database::open_in_memory(String::new()).expect("db");
        let ctx = CaptureSessionContext::default();
        let previous = db
            .insert_beacon("previous", &ctx, "failed")
            .expect("insert previous");
        let id = db
            .insert_beacon("current", &ctx, "queued")
            .expect("insert current");
        db.queue_reanalyze_with_hint(id, "补充重算").expect("hint");
        assert_eq!(db.claim_next_queued().expect("claim").expect("item").id, id);
        db.delete_beacon(previous).expect("delete previous");
        db.delete_beacon(id).expect("delete current");
        assert!(matches!(
            db.undo_delete_beacon(previous),
            Err(StorageError::DeleteUndoUnavailable)
        ));
        assert!(db.undo_delete_beacon(id).expect("undo current"));

        let stale_analysis = AnalysisOutput {
            restored_question: "旧结果".into(),
            hook_sentence: String::new(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec![],
        };
        db.mark_beacon_ready(id, &stale_analysis, "old model", 20, None)
            .expect("late success");
        db.mark_beacon_failed(id).expect("late failure");
        assert!(!db.requeue_beacon(id).expect("late retry"));
        let queued = db.get_record_by_id(id).expect("restored queued");
        assert_eq!(queued.status, "queued");
        assert!(queued.restored_question.is_none());
        let claimed = db.claim_next_queued().expect("claim again").expect("item");
        assert_eq!(claimed.user_hint.as_deref(), Some("补充重算"));
    }

    #[test]
    fn classifies_zero_and_symbol_flag_modes() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext {
            source: ContextSource::L1Selection,
            context_text: Some("定价策略片段".to_string()),
            selection_char_len: 6,
            source_app: "msedge.exe".to_string(),
            source_title: "Report".to_string(),
            source_anchor: None,
            open_latency_ms: 10,
            ..Default::default()
        };
        db.insert_beacon("", &ctx, "queued").expect("zero");
        let first = db.claim_next_queued().expect("claim1").expect("item1");
        assert_eq!(first.input_mode, "zero_flag");
        assert_eq!(first.context_source, "L1_selection");

        db.insert_beacon("?", &ctx, "queued").expect("symbol");
        let second = db.claim_next_queued().expect("claim2").expect("item2");
        assert_eq!(second.input_mode, "symbol_flag");
    }

    #[test]
    fn user_note_reanalyze_and_expiration_work() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();
        let analysis = AnalysisOutput {
            restored_question: "核心问题".to_string(),
            hook_sentence: "一条切入线索".to_string(),
            core_insights: vec!["权衡点".to_string()],
            modules: vec![],
            topic_tags: vec!["思考".to_string()],
        };

        let id = db.insert_beacon("想法 1", &ctx, "queued").expect("insert");
        assert_eq!(db.claim_next_queued().expect("claim").expect("item").id, id);
        db.mark_beacon_ready(id, &analysis, "deepseek-chat", 50, None)
            .expect("ready");

        // 1. 手动批注读写
        let note = "  - **我自己的判断**  \n    - 补充";
        let saved = db.update_user_note(id, note).expect("note");
        assert_eq!(saved.as_deref(), Some(note));

        // 2. 补词重算
        db.queue_reanalyze_with_hint(id, "从定价心理角度重算")
            .expect("reanalyze");
        let claimed = db.claim_next_queued().expect("claim").expect("queued");
        assert_eq!(claimed.id, id);
        assert_eq!(claimed.user_hint.as_deref(), Some("从定价心理角度重算"));
        db.mark_beacon_ready(
            id,
            &analysis,
            "deepseek-chat",
            60,
            claimed.user_hint.as_deref(),
        )
        .expect("re-ready");

        // 3. 14 天自然代谢：把 expires_at 调为过去时间，触发自动过期归档
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "UPDATE beacons SET expires_at = 1 WHERE id = ?1",
                params![id],
            )
            .expect("backdate");
        }
        let expired = db.expire_stale_beacons().expect("expire");
        assert_eq!(expired, 1);
        let rec = db.get_record_by_id(id).expect("get expired");
        assert_eq!(rec.status, "expired");
    }

    #[test]
    fn local_only_ready_cards_and_in_place_backfill_work() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();

        // 1. 无 AI 配置时直接写入 ready 也能被待批阅与单卡查询读取
        let local_id = db
            .insert_beacon("离线速记想法", &ctx, "ready")
            .expect("insert ready");
        let archived_id = db
            .insert_beacon("已阅历史速记", &ctx, "ready")
            .expect("insert archived");
        db.mark_archived(archived_id, DiscardReason::LowValue)
            .expect("archive");

        // 2. 滞留 queued 在无 AI 模式下可顺滑放行到 ready
        let queued_id = db
            .insert_beacon("滞留排队记录", &ctx, "queued")
            .expect("insert queued");
        assert_eq!(
            db.promote_queued_to_ready_without_llm().expect("promote"),
            1
        );

        let cards = db.list_ready_cards().expect("list ready");
        assert_eq!(cards.len(), 2);
        assert!(cards.iter().all(|c| c.hook_sentence.is_empty()));
        assert_eq!(
            db.get_ready_card_by_id(local_id)
                .expect("get card")
                .raw_input,
            "离线速记想法"
        );

        // 3. 补填 Key 后仅原位补算仍在 ready 中且无分析的卡片，不碰已 archived 的历史记录
        let first_pending = db
            .peek_next_ready_without_analysis(&[])
            .expect("peek")
            .expect("some");
        assert_eq!(first_pending.id, queued_id);
        let analysis = AnalysisOutput {
            restored_question: "滞留排队记录".to_string(),
            hook_sentence: "补算后的核心线索".to_string(),
            core_insights: vec!["具体启发点".to_string()],
            modules: vec![],
            topic_tags: vec!["速记".to_string()],
        };
        assert!(db
            .attach_analysis_preserving_status(queued_id, &analysis, "deepseek-flash", 80, None)
            .expect("attach"));
        // 补算期间若用户刚把卡片归档，不应把状态强拉回 ready
        db.mark_archived(local_id, DiscardReason::LowValue)
            .expect("archive during backfill");
        assert!(db
            .attach_analysis_preserving_status(local_id, &analysis, "deepseek-flash", 70, None)
            .expect("attach preserving status"));
        assert_eq!(
            db.get_record_by_id(local_id).expect("get").status,
            "archived"
        );
        assert!(db
            .peek_next_ready_without_analysis(&[])
            .expect("peek none")
            .is_none());
    }

    #[test]
    fn custom_tags_override_ai_tags_survive_reanalysis_and_undo_and_rank_frequent() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();

        // 1. 纯本地无 AI 记录也可以手动添加标签
        let local_id = db
            .insert_beacon("散会确认接口超时", &ctx, "ready")
            .expect("insert local");
        let saved_local = db
            .update_beacon_tags(
                local_id,
                &[
                    " #职场 ".to_string(),
                    "会议,".to_string(),
                    "职场".to_string(),
                ],
            )
            .expect("save local tags");
        assert_eq!(saved_local, vec!["职场", "会议"]);
        assert_eq!(
            db.get_ready_card_by_id(local_id)
                .expect("get local card")
                .topic_tags,
            vec!["职场", "会议"]
        );

        // 2. 带 AI 标签的记录被用户编辑后，覆盖 AI 标签并在补词重算后仍保留用户编辑结果
        let ai_id = db
            .insert_beacon("为什么非职权影响力更持久", &ctx, "queued")
            .expect("insert ai");
        let _ = db.claim_next_queued().expect("claim");
        let first_analysis = AnalysisOutput {
            restored_question: "为什么非职权影响力更持久".to_string(),
            hook_sentence: "核心是可靠感。".to_string(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec!["职场魅力".to_string()],
        };
        db.mark_beacon_ready(ai_id, &first_analysis, "model-a", 50, None)
            .expect("ready v1");
        assert_eq!(
            db.get_record_by_id(ai_id).expect("record v1").topic_tags,
            vec!["职场魅力"]
        );

        db.update_beacon_tags(ai_id, &["职场".to_string(), "沟通".to_string()])
            .expect("override tags");
        assert_eq!(
            db.get_record_by_id(ai_id)
                .expect("record custom")
                .topic_tags,
            vec!["职场", "沟通"]
        );

        db.queue_reanalyze_with_hint(ai_id, "偏管理视角")
            .expect("queue reanalyze");
        let _ = db.claim_next_queued().expect("claim v2");
        let second_analysis = AnalysisOutput {
            restored_question: "为什么非职权影响力更持久".to_string(),
            hook_sentence: "核心是降低不确定性。".to_string(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec!["领导力".to_string()],
        };
        db.mark_beacon_ready(ai_id, &second_analysis, "model-b", 60, Some("偏管理视角"))
            .expect("ready v2");
        assert_eq!(
            db.get_record_by_id(ai_id)
                .expect("record after reanalyze")
                .topic_tags,
            vec!["职场", "沟通"]
        );

        // 3. 高频标签软词表按频次排序且过滤单次标签
        let frequent = db.list_frequent_topic_tags(2, 20).expect("frequent");
        assert_eq!(frequent, vec!["职场"]);

        // 4. 删除并撤销后，手工标签完整恢复
        let _ = db.delete_beacon(local_id).expect("delete");
        db.undo_delete_beacon(local_id).expect("undo");
        assert_eq!(
            db.get_record_by_id(local_id).expect("restored").topic_tags,
            vec!["职场", "会议"]
        );
    }
}
