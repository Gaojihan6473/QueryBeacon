use crate::models::{
    classify_input_mode, normalize_drawer_group_name, normalize_drawer_group_palette,
    normalize_topic_tags, AnalysisOutput, AppSettings, BeaconRecordItem, CaptureSessionContext,
    DiscardReason, DrawerGroupItem, PerspectiveModule, QueuedBeacon, ReviewCardItem,
    TelemetrySummary, DRAWER_GROUP_PALETTES, MAX_USER_TOPIC_TAGS,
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
const TRASH_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const DRAWER_UNFILED_SORT_ORDER_KEY: &str = "drawer_unfiled_sort_order";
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
    #[error("{0}")]
    Validation(String),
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

        if current_version < 4 {
            conn.execute_batch(
                "BEGIN;
                ALTER TABLE beacons ADD COLUMN touched_at INTEGER;
                ALTER TABLE beacons ADD COLUMN exported_at INTEGER;
                ALTER TABLE beacons ADD COLUMN exported_path TEXT;
                ALTER TABLE beacons ADD COLUMN trashed_at INTEGER;
                ALTER TABLE beacons ADD COLUMN pre_trash_status TEXT;
                UPDATE beacons
                   SET touched_at = COALESCE(reviewed_at, analyzed_at, created_at)
                 WHERE touched_at IS NULL;
                UPDATE beacons
                   SET exported_at = COALESCE(reviewed_at, created_at)
                 WHERE status = 'exported' AND exported_at IS NULL;
                CREATE INDEX IF NOT EXISTS idx_beacons_status_trashed
                    ON beacons(status, trashed_at);
                COMMIT;",
            )?;

            let now = Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (4, ?1)",
                params![now],
            )?;
        }

        if current_version < 5 {
            conn.execute_batch(
                "BEGIN;
                CREATE TABLE IF NOT EXISTS drawer_groups (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    name        TEXT NOT NULL,
                    palette     TEXT NOT NULL DEFAULT 'amber',
                    sort_order  INTEGER NOT NULL DEFAULT 0,
                    created_at  INTEGER NOT NULL,
                    updated_at  INTEGER NOT NULL
                );
                ALTER TABLE beacons ADD COLUMN group_locked INTEGER NOT NULL DEFAULT 0;
                CREATE INDEX IF NOT EXISTS idx_beacons_cluster ON beacons(cluster_id);
                COMMIT;",
            )?;

            let now = Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (5, ?1)",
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

        let initial_reviewed_at = if status == "escalated" {
            Some(now)
        } else {
            None
        };

        conn.execute(
            "INSERT INTO beacons (
                uuid, raw_input, input_mode, context_source, context_text, image_path,
                source_app, source_title, source_anchor, status, discard_reason, cluster_id,
                created_at, touched_at, analyzed_at, reviewed_at, expires_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11, ?11, NULL, ?12, ?13)",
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
                initial_reviewed_at,
                expires_at,
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// 在主面板「草稿」栏原地新建一张纯草稿，默认不进入自动 AI 排队，随时可手动生成线索。
    pub fn create_blank_draft(
        &self,
        uuid: &str,
        raw_input: &str,
        user_note: Option<&str>,
    ) -> Result<i64, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let expires_at = now + BEACON_TTL_MS;
        let trimmed = raw_input.trim();
        let note_value = user_note
            .map(str::to_string)
            .filter(|value| !value.trim().is_empty());
        let input_mode = classify_input_mode(trimmed);

        conn.execute(
            "INSERT INTO beacons (
                uuid, raw_input, input_mode, context_source, context_text, image_path,
                source_app, source_title, source_anchor, status, discard_reason, cluster_id,
                user_note, created_at, touched_at, analyzed_at, reviewed_at, expires_at
            ) VALUES (?1, ?2, ?3, 'none', NULL, NULL, '', '', NULL, 'ready', NULL, NULL, ?4, ?5, ?5, NULL, ?5, ?6)",
            params![uuid, trimmed, input_mode, note_value, now, expires_at],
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
            "UPDATE beacons SET status = 'queued', discard_reason = NULL WHERE id = ?1",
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
            "UPDATE beacons
             SET status = ?1,
                 cluster_id = NULL,
                 group_locked = 0,
                 discard_reason = NULL,
                 reviewed_at = NULL,
                 trashed_at = NULL,
                 pre_trash_status = NULL,
                 touched_at = ?2,
                 expires_at = ?3
             WHERE id = ?4",
            params![next_status, now, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(next_status.to_string())
    }

    /// 将抽屉（「未分组」或自定义分组）记录移回前场「草稿」：
    /// 重置为 ready 并续期 14 天，保留已有已读态避免重新亮灯。
    pub fn move_beacon_to_draft(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let affected = conn.execute(
            "UPDATE beacons
             SET status = CASE
                    WHEN status IN ('queued', 'processing', 'failed') THEN status
                    ELSE 'ready'
                 END,
                 cluster_id = NULL,
                 group_locked = 0,
                 discard_reason = NULL,
                 reviewed_at = COALESCE(reviewed_at, ?1),
                 trashed_at = NULL,
                 pre_trash_status = NULL,
                 touched_at = ?1,
                 expires_at = ?2
             WHERE id = ?3",
            params![now, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn update_beacon_text(&self, beacon_id: i64, raw_input: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let affected = conn.execute(
            "UPDATE beacons
             SET raw_input = ?1,
                 input_mode = ?2,
                 touched_at = ?3,
                 expires_at = CASE WHEN status = 'ready' THEN ?4 ELSE expires_at END
             WHERE id = ?5",
            params![
                raw_input,
                classify_input_mode(raw_input),
                now,
                next_expires_at,
                beacon_id
            ],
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
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let value = if user_note.trim().is_empty() {
            None
        } else {
            Some(user_note.to_string())
        };
        let affected = conn.execute(
            "UPDATE beacons
             SET user_note = ?1,
                 touched_at = ?2,
                 expires_at = CASE WHEN status = 'ready' THEN ?3 ELSE expires_at END
             WHERE id = ?4",
            params![value, now, next_expires_at, beacon_id],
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
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let normalized = normalize_topic_tags(tags, MAX_USER_TOPIC_TAGS);
        let tags_json = serde_json::to_string(&normalized)?;
        let affected = conn.execute(
            "UPDATE beacons
             SET custom_tags_json = ?1,
                 touched_at = ?2,
                 expires_at = CASE WHEN status = 'ready' THEN ?3 ELSE expires_at END
             WHERE id = ?4",
            params![tags_json, now, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(normalized)
    }

    /// 统计全库非废纸篓记录中出现频次达到 `min_count` 的常用标签，供 AI 推演软词表参考。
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
             WHERE b.trashed_at IS NULL
               AND COALESCE(b.custom_tags_json, a.topic_tags_json) IS NOT NULL",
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

    /// 组合「全库非废纸篓高频标签」与「本地最相似历史记录的标签」（仅取标签，不外发原文）。
    pub fn list_candidate_topic_tags(
        &self,
        exclude_beacon_id: i64,
        query_text: &str,
        frequent_limit: usize,
        related_limit: usize,
    ) -> Result<Vec<String>, StorageError> {
        let frequent = self.list_frequent_topic_tags(2, frequent_limit)?;
        let mut combined = frequent;
        let mut seen: HashSet<String> = combined.iter().map(|t| t.to_lowercase()).collect();

        if related_limit == 0 {
            return Ok(combined);
        }

        let related =
            self.list_related_topic_tags(exclude_beacon_id, query_text, related_limit, &seen)?;
        for tag in related {
            if seen.insert(tag.to_lowercase()) {
                combined.push(tag);
            }
        }
        Ok(combined)
    }

    /// 在最近 500 条非废纸篓且带标签的历史记录中做轻量字面相似度匹配，仅返回命中的历史标签。
    fn list_related_topic_tags(
        &self,
        exclude_beacon_id: i64,
        query_text: &str,
        limit: usize,
        already_seen: &HashSet<String>,
    ) -> Result<Vec<String>, StorageError> {
        const SCAN_LIMIT: i64 = 500;
        const MAX_MATCHED_RECORDS: usize = 3;

        let trimmed_query = query_text.trim();
        if trimmed_query.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let query_lower = trimmed_query.to_lowercase();
        let query_terms = extract_similarity_terms(trimmed_query);

        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT b.raw_input,
                    COALESCE(a.restored_question, ''),
                    COALESCE(b.custom_tags_json, a.topic_tags_json),
                    (b.custom_tags_json IS NOT NULL OR b.cluster_id IS NOT NULL)
             FROM beacons b
             LEFT JOIN beacon_analyses a ON a.id = (
                SELECT a2.id FROM beacon_analyses a2
                WHERE a2.beacon_id = b.id
                ORDER BY a2.version DESC
                LIMIT 1
             )
             WHERE b.trashed_at IS NULL
               AND b.id != ?1
               AND COALESCE(b.custom_tags_json, a.topic_tags_json) IS NOT NULL
             ORDER BY COALESCE(b.touched_at, b.created_at) DESC
             LIMIT ?2",
        )?;

        let rows = stmt.query_map(params![exclude_beacon_id, SCAN_LIMIT], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)? != 0,
            ))
        })?;

        let mut scored: Vec<(f64, Vec<String>)> = Vec::new();
        for row in rows {
            let (raw_input, restored_question, tags_json, is_curated) = row?;
            let Ok(raw_tags) = serde_json::from_str::<Vec<String>>(&tags_json) else {
                continue;
            };
            let tags = normalize_topic_tags(raw_tags, MAX_USER_TOPIC_TAGS);
            if tags.is_empty() {
                continue;
            }

            let direct_tag_hits = tags
                .iter()
                .filter(|t| t.chars().count() >= 2 && query_lower.contains(&t.to_lowercase()))
                .count();

            let mut shared_terms = 0usize;
            let mut overlap_ratio = 0.0f64;
            if !query_terms.is_empty() {
                let mut record_text =
                    String::with_capacity(raw_input.len() + restored_question.len() + 32);
                record_text.push_str(&raw_input);
                if !restored_question.is_empty() {
                    record_text.push(' ');
                    record_text.push_str(&restored_question);
                }
                for tag in &tags {
                    record_text.push(' ');
                    record_text.push_str(tag);
                }
                let record_terms = extract_similarity_terms(&record_text);
                if !record_terms.is_empty() {
                    shared_terms = query_terms.intersection(&record_terms).count();
                    let denom = query_terms.len().min(record_terms.len()) as f64;
                    overlap_ratio = shared_terms as f64 / denom;
                }
            }

            let qualifies = direct_tag_hits > 0 || (shared_terms >= 2 && overlap_ratio >= 0.12);
            if !qualifies {
                continue;
            }

            let mut score =
                (direct_tag_hits as f64) * 3.0 + (shared_terms as f64) + overlap_ratio * 2.0;
            if is_curated {
                score *= 1.25;
            }
            scored.push((score, tags));
        }

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));

        let mut out = Vec::new();
        let mut local_seen = HashSet::new();
        for (_, tags) in scored.into_iter().take(MAX_MATCHED_RECORDS) {
            for tag in tags {
                let key = tag.to_lowercase();
                if already_seen.contains(&key) || !local_seen.insert(key) {
                    continue;
                }
                out.push(tag);
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
        Ok(out)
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
                 touched_at = ?2,
                 expires_at = ?3
             WHERE id = ?4",
            params![hint_value, now, next_expires_at, beacon_id],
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
             WHERE status = 'ready' AND cluster_id IS NULL AND expires_at <= ?1",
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
                b.id, b.uuid, b.status, b.discard_reason, b.cluster_id, b.raw_input, b.user_note,
                b.context_source, b.context_text, b.image_path, b.source_app, b.source_title,
                b.source_anchor, b.created_at, COALESCE(b.touched_at, b.created_at),
                b.analyzed_at, b.reviewed_at, b.exported_at, b.exported_path, b.trashed_at,
                a.restored_question, a.hook_sentence, a.core_insights_json,
                a.modules_json, COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
             FROM beacons b
             LEFT JOIN beacon_analyses a ON a.id = (
                SELECT a2.id FROM beacon_analyses a2
                WHERE a2.beacon_id = b.id
                ORDER BY a2.version DESC
                LIMIT 1
             )
             WHERE b.status != 'trashed'
             ORDER BY b.created_at DESC",
        )?;

        let rows = stmt.query_map([], map_record_row)?;
        let mut result = Vec::new();
        for item in rows {
            result.push(item?);
        }
        Ok(result)
    }

    pub fn list_trashed_records(&self) -> Result<Vec<BeaconRecordItem>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT
                b.id, b.uuid, b.status, b.discard_reason, b.cluster_id, b.raw_input, b.user_note,
                b.context_source, b.context_text, b.image_path, b.source_app, b.source_title,
                b.source_anchor, b.created_at, COALESCE(b.touched_at, b.created_at),
                b.analyzed_at, b.reviewed_at, b.exported_at, b.exported_path, b.trashed_at,
                a.restored_question, a.hook_sentence, a.core_insights_json,
                a.modules_json, COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
             FROM beacons b
             LEFT JOIN beacon_analyses a ON a.id = (
                SELECT a2.id FROM beacon_analyses a2
                WHERE a2.beacon_id = b.id
                ORDER BY a2.version DESC
                LIMIT 1
             )
             WHERE b.status = 'trashed'
             ORDER BY COALESCE(b.trashed_at, b.created_at) DESC",
        )?;

        let rows = stmt.query_map([], map_record_row)?;
        let mut result = Vec::new();
        for item in rows {
            result.push(item?);
        }
        Ok(result)
    }

    pub fn trash_beacon(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE beacons
             SET pre_trash_status = CASE
                    WHEN status = 'trashed' THEN pre_trash_status
                    WHEN status = 'processing' THEN 'queued'
                    ELSE status
                 END,
                 status = 'trashed',
                 trashed_at = ?1
             WHERE id = ?2",
            params![now, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    /// 撤销「扔纸篓」，恢复到扔进前的原位置；返回是否需要重新唤醒推理队列。
    pub fn undo_trash_beacon(&self, beacon_id: i64) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let prev: Option<Option<String>> = conn
            .query_row(
                "SELECT pre_trash_status FROM beacons WHERE id = ?1 AND status = 'trashed'",
                params![beacon_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(prev_status_opt) = prev else {
            return Err(StorageError::NotFound);
        };
        let target_status = prev_status_opt
            .filter(|s| !s.trim().is_empty() && s != "trashed")
            .unwrap_or_else(|| "ready".to_string());
        let target_status = if target_status == "processing" {
            "queued".to_string()
        } else {
            target_status
        };
        conn.execute(
            "UPDATE beacons
             SET status = ?1,
                 trashed_at = NULL,
                 pre_trash_status = NULL,
                 touched_at = CASE WHEN ?1 = 'ready' THEN ?2 ELSE touched_at END,
                 expires_at = CASE WHEN ?1 = 'ready' THEN ?3 ELSE expires_at END
             WHERE id = ?4",
            params![target_status, now, next_expires_at, beacon_id],
        )?;
        Ok(target_status == "queued")
    }

    /// 从废纸篓捡回草稿：统一回到「草稿」组（已浏览态，不误触发未读提醒）并续满 14 天保鲜期。
    pub fn restore_from_trash(&self, beacon_id: i64) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let next_expires_at = now + BEACON_TTL_MS;
        let affected = conn.execute(
            "UPDATE beacons
             SET status = 'ready',
                 discard_reason = NULL,
                 cluster_id = NULL,
                 group_locked = 0,
                 reviewed_at = COALESCE(reviewed_at, ?1),
                 trashed_at = NULL,
                 pre_trash_status = NULL,
                 touched_at = ?1,
                 expires_at = ?2
             WHERE id = ?3 AND status = 'trashed'",
            params![now, next_expires_at, beacon_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        Ok(())
    }

    pub fn permanently_delete_beacon(
        &self,
        beacon_id: i64,
    ) -> Result<Option<String>, StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;
        let image_path: Option<String> = tx
            .query_row(
                "SELECT image_path FROM beacons WHERE id = ?1",
                params![beacon_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        let affected = tx.execute("DELETE FROM beacons WHERE id = ?1", params![beacon_id])?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        tx.commit()?;
        Ok(image_path.filter(|s| !s.trim().is_empty()))
    }

    pub fn empty_trash(&self) -> Result<(usize, Vec<String>), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;
        let images = {
            let mut stmt = tx.prepare(
                "SELECT image_path FROM beacons
                 WHERE status = 'trashed' AND image_path IS NOT NULL AND image_path != ''",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let removed = tx.execute("DELETE FROM beacons WHERE status = 'trashed'", [])?;
        tx.commit()?;
        Ok((removed, images))
    }

    pub fn purge_expired_trash(&self) -> Result<(usize, Vec<String>), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let cutoff = Utc::now().timestamp_millis() - TRASH_TTL_MS;
        let tx = conn.transaction()?;
        let images = {
            let mut stmt = tx.prepare(
                "SELECT image_path FROM beacons
                 WHERE status = 'trashed'
                   AND COALESCE(trashed_at, created_at) <= ?1
                   AND image_path IS NOT NULL AND image_path != ''",
            )?;
            let rows = stmt.query_map(params![cutoff], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let removed = tx.execute(
            "DELETE FROM beacons
             WHERE status = 'trashed' AND COALESCE(trashed_at, created_at) <= ?1",
            params![cutoff],
        )?;
        tx.commit()?;
        Ok((removed, images))
    }

    pub fn get_record_by_id(&self, beacon_id: i64) -> Result<BeaconRecordItem, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let item = conn
            .query_row(
                "SELECT
                    b.id, b.uuid, b.status, b.discard_reason, b.cluster_id, b.raw_input, b.user_note,
                    b.context_source, b.context_text, b.image_path, b.source_app, b.source_title,
                    b.source_anchor, b.created_at, COALESCE(b.touched_at, b.created_at),
                    b.analyzed_at, b.reviewed_at, b.exported_at, b.exported_path, b.trashed_at,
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

    pub fn get_drawer_unfiled_sort_order(&self) -> Result<Option<i64>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                params![DRAWER_UNFILED_SORT_ORDER_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|value| serde_json::from_str::<i64>(&value).ok()))
    }

    pub fn list_drawer_groups(&self) -> Result<Vec<DrawerGroupItem>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, palette, sort_order, created_at, updated_at
             FROM drawer_groups
             ORDER BY sort_order ASC, updated_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], map_drawer_group_row)?;
        let mut groups = Vec::new();
        for row in rows {
            groups.push(row?);
        }
        Ok(groups)
    }

    pub fn create_drawer_group(
        &self,
        name: &str,
        palette: Option<&str>,
        beacon_ids: &[i64],
    ) -> Result<DrawerGroupItem, StorageError> {
        let cleaned_name = normalize_drawer_group_name(name)
            .map_err(|msg| StorageError::Validation(msg.to_string()))?;
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let tx = conn.transaction()?;

        let resolved_palette = match palette {
            Some(raw) => normalize_drawer_group_palette(Some(raw)),
            None => {
                let count: i64 =
                    tx.query_row("SELECT COUNT(*) FROM drawer_groups", [], |row| row.get(0))?;
                DRAWER_GROUP_PALETTES[(count.max(0) as usize) % DRAWER_GROUP_PALETTES.len()]
            }
        };

        let min_group_order: Option<i64> =
            tx.query_row("SELECT MIN(sort_order) FROM drawer_groups", [], |row| {
                row.get::<_, Option<i64>>(0)
            })?;
        let unfiled_order: Option<i64> = tx
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                params![DRAWER_UNFILED_SORT_ORDER_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .and_then(|value| serde_json::from_str::<i64>(&value).ok());
        let next_sort_order: i64 = match (min_group_order, unfiled_order) {
            (Some(min_group), Some(unfiled)) => min_group.min(unfiled) - 1,
            (Some(min_group), None) => min_group - 1,
            (None, Some(unfiled)) => unfiled - 1,
            (None, None) => 0,
        };

        tx.execute(
            "INSERT INTO drawer_groups (name, palette, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)",
            params![cleaned_name, resolved_palette, next_sort_order, now],
        )?;
        let group_id = tx.last_insert_rowid();

        let mut seen = HashSet::new();
        for &beacon_id in beacon_ids {
            if !seen.insert(beacon_id) {
                continue;
            }
            tx.execute(
                "UPDATE beacons
                 SET cluster_id = ?1,
                     group_locked = 1,
                     reviewed_at = COALESCE(reviewed_at, ?2),
                     status = CASE
                         WHEN status IN ('ready', 'failed') THEN 'archived'
                         ELSE status
                     END
                 WHERE id = ?3",
                params![group_id, now, beacon_id],
            )?;
        }

        let created = tx.query_row(
            "SELECT id, name, palette, sort_order, created_at, updated_at
             FROM drawer_groups WHERE id = ?1",
            params![group_id],
            map_drawer_group_row,
        )?;
        tx.commit()?;
        Ok(created)
    }

    pub fn rename_drawer_group(
        &self,
        group_id: i64,
        name: &str,
    ) -> Result<DrawerGroupItem, StorageError> {
        let cleaned_name = normalize_drawer_group_name(name)
            .map_err(|msg| StorageError::Validation(msg.to_string()))?;
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE drawer_groups SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![cleaned_name, now, group_id],
        )?;
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        conn.query_row(
            "SELECT id, name, palette, sort_order, created_at, updated_at
             FROM drawer_groups WHERE id = ?1",
            params![group_id],
            map_drawer_group_row,
        )
        .map_err(StorageError::from)
    }

    pub fn delete_drawer_group(&self, group_id: i64) -> Result<(), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT id FROM drawer_groups WHERE id = ?1",
                params![group_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StorageError::NotFound);
        }
        tx.execute(
            "UPDATE beacons
             SET cluster_id = NULL,
                 group_locked = 0,
                 status = CASE
                     WHEN status IN ('ready', 'failed') THEN 'archived'
                     ELSE status
                 END
             WHERE cluster_id = ?1",
            params![group_id],
        )?;
        tx.execute("DELETE FROM drawer_groups WHERE id = ?1", params![group_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn move_beacon_to_group(
        &self,
        beacon_id: i64,
        group_id: Option<i64>,
    ) -> Result<(), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let tx = conn.transaction()?;
        if let Some(gid) = group_id {
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT id FROM drawer_groups WHERE id = ?1",
                    params![gid],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(StorageError::NotFound);
            }
        }
        let affected = if group_id.is_some() {
            tx.execute(
                "UPDATE beacons
                 SET cluster_id = ?1,
                     group_locked = 1,
                     reviewed_at = COALESCE(reviewed_at, ?2),
                     status = CASE
                         WHEN status IN ('ready', 'failed') THEN 'archived'
                         ELSE status
                     END
                 WHERE id = ?3",
                params![group_id, now, beacon_id],
            )?
        } else {
            tx.execute(
                "UPDATE beacons
                 SET cluster_id = NULL,
                     group_locked = 1,
                     reviewed_at = COALESCE(reviewed_at, ?1),
                     status = CASE
                         WHEN status IN ('ready', 'failed') THEN 'archived'
                         ELSE status
                     END
                 WHERE id = ?2",
                params![now, beacon_id],
            )?
        };
        if affected == 0 {
            return Err(StorageError::NotFound);
        }
        if let Some(gid) = group_id {
            tx.execute(
                "UPDATE drawer_groups SET updated_at = ?1 WHERE id = ?2",
                params![now, gid],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_drawer_groups(&self, group_ids: &[Option<i64>]) -> Result<(), StorageError> {
        let mut conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction()?;
        let existing_ids: Vec<i64> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM drawer_groups ORDER BY sort_order ASC, updated_at DESC, id DESC",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, i64>(0))?;
            let mut ids = Vec::new();
            for row in rows {
                ids.push(row?);
            }
            ids
        };

        let existing_set: HashSet<i64> = existing_ids.iter().copied().collect();
        let mut seen_groups = HashSet::with_capacity(existing_ids.len());
        let mut seen_unfiled = false;
        let mut final_order: Vec<Option<i64>> = Vec::with_capacity(existing_ids.len() + 1);

        for &bucket in group_ids {
            match bucket {
                None => {
                    if !seen_unfiled {
                        seen_unfiled = true;
                        final_order.push(None);
                    }
                }
                Some(gid) => {
                    if existing_set.contains(&gid) && seen_groups.insert(gid) {
                        final_order.push(Some(gid));
                    }
                }
            }
        }
        if !seen_unfiled {
            let existing_unfiled: Option<i64> = tx
                .query_row(
                    "SELECT value_json FROM settings WHERE key = ?1",
                    params![DRAWER_UNFILED_SORT_ORDER_KEY],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .and_then(|value| serde_json::from_str::<i64>(&value).ok());
            if existing_unfiled.is_none() {
                final_order.insert(0, None);
            } else {
                final_order.push(None);
            }
        }
        for gid in existing_ids {
            if seen_groups.insert(gid) {
                final_order.push(Some(gid));
            }
        }

        for (index, bucket) in final_order.into_iter().enumerate() {
            match bucket {
                None => {
                    tx.execute(
                        "INSERT INTO settings (key, value_json)
                         VALUES (?1, ?2)
                         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                        params![DRAWER_UNFILED_SORT_ORDER_KEY, (index as i64).to_string()],
                    )?;
                }
                Some(gid) => {
                    tx.execute(
                        "UPDATE drawer_groups SET sort_order = ?1 WHERE id = ?2",
                        params![index as i64, gid],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(())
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

    /// 标记指定草稿已被用户点开查看（幂等：已标记过则跳过写入）。
    pub fn mark_beacon_viewed(&self, beacon_id: i64) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE beacons SET reviewed_at = ?1 WHERE id = ?2 AND reviewed_at IS NULL",
            params![now, beacon_id],
        )?;
        Ok(affected > 0)
    }

    pub fn count_unseen_ready_beacons(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons
             WHERE status = 'ready' AND cluster_id IS NULL AND reviewed_at IS NULL",
            [],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn count_unseen_ready_beacons_by_age(
        &self,
        cutoff_ms: i64,
    ) -> Result<(usize, usize), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let counts = conn.query_row(
            "SELECT COUNT(*), COUNT(CASE WHEN created_at <= ?1 THEN 1 END)
             FROM beacons
             WHERE status = 'ready' AND cluster_id IS NULL AND reviewed_at IS NULL",
            params![cutoff_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(counts)
    }

    pub fn list_ready_cards(&self) -> Result<Vec<ReviewCardItem>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        query_draft_cards(&conn, "b.created_at DESC, b.id DESC")
    }

    pub fn get_ready_card_by_id(&self, beacon_id: i64) -> Result<ReviewCardItem, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let item = conn
            .query_row(
                "SELECT
                    b.id, b.uuid, b.status, b.raw_input, b.user_note, b.context_source, b.context_text,
                    b.image_path, b.source_app, b.source_title, b.source_anchor, b.created_at,
                    COALESCE(b.touched_at, b.created_at), b.analyzed_at, b.reviewed_at,
                    b.exported_at, b.exported_path, a.restored_question, a.hook_sentence,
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

    pub fn mark_exported(
        &self,
        beacon_id: i64,
        exported_path: Option<&str>,
    ) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE beacons
             SET status = 'exported',
                 reviewed_at = ?1,
                 touched_at = ?1,
                 exported_at = ?1,
                 exported_path = COALESCE(?2, exported_path)
             WHERE id = ?3",
            params![now, exported_path, beacon_id],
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

        let total_captured: i64 = conn.query_row(
            "SELECT COUNT(*) FROM beacons WHERE status != 'trashed'",
            [],
            |r| r.get(0),
        )?;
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
            "SELECT COUNT(*) FROM beacons WHERE exported_at IS NOT NULL AND status != 'trashed'",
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
            "SELECT COUNT(*) FROM beacons WHERE context_source = 'L1_selection' AND status != 'trashed'",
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

fn query_draft_cards(
    conn: &Connection,
    order_by: &str,
) -> Result<Vec<ReviewCardItem>, StorageError> {
    let sql = format!(
        "SELECT
            b.id, b.uuid, b.status, b.raw_input, b.user_note, b.context_source, b.context_text,
            b.image_path, b.source_app, b.source_title, b.source_anchor, b.created_at,
            COALESCE(b.touched_at, b.created_at), b.analyzed_at, b.reviewed_at,
            b.exported_at, b.exported_path, a.restored_question, a.hook_sentence,
            a.core_insights_json, a.modules_json,
            COALESCE(b.custom_tags_json, a.topic_tags_json), a.model_used
         FROM beacons b
         LEFT JOIN beacon_analyses a ON a.id = (
            SELECT a2.id FROM beacon_analyses a2
            WHERE a2.beacon_id = b.id
            ORDER BY a2.version DESC
            LIMIT 1
         )
         WHERE b.status IN ('queued', 'processing', 'ready', 'failed')
         ORDER BY {order_by}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_review_card_row)?;
    let mut result = Vec::new();
    for item in rows {
        result.push(item?);
    }
    Ok(result)
}

fn map_review_card_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReviewCardItem> {
    let core_json: Option<String> = row.get(19)?;
    let modules_json: Option<String> = row.get(20)?;
    let tags_json: Option<String> = row.get(21)?;

    Ok(ReviewCardItem {
        id: row.get(0)?,
        uuid: row.get(1)?,
        status: row.get(2)?,
        raw_input: row.get(3)?,
        user_note: row.get(4)?,
        context_source: row.get(5)?,
        context_text: row.get(6)?,
        image_path: row.get(7)?,
        source_app: row.get(8)?,
        source_title: row.get(9)?,
        source_anchor: row.get(10)?,
        created_at: row.get(11)?,
        touched_at: row.get(12)?,
        analyzed_at: row.get(13)?,
        reviewed_at: row.get(14)?,
        exported_at: row.get(15)?,
        exported_path: row.get(16)?,
        restored_question: row.get::<_, Option<String>>(17)?.unwrap_or_default(),
        hook_sentence: row.get::<_, Option<String>>(18)?.unwrap_or_default(),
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
        model_used: row.get::<_, Option<String>>(22)?.unwrap_or_default(),
    })
}

fn map_drawer_group_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DrawerGroupItem> {
    let raw_palette: String = row.get(2)?;
    Ok(DrawerGroupItem {
        id: row.get(0)?,
        name: row.get(1)?,
        palette: normalize_drawer_group_palette(Some(&raw_palette)).to_string(),
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn map_record_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BeaconRecordItem> {
    let core_json: Option<String> = row.get(22)?;
    let modules_json: Option<String> = row.get(23)?;
    let tags_json: Option<String> = row.get(24)?;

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
        drawer_group_id: row.get(4)?,
        raw_input: row.get(5)?,
        user_note: row.get(6)?,
        context_source: row.get(7)?,
        context_text: row.get(8)?,
        image_path: row.get(9)?,
        source_app: row.get(10)?,
        source_title: row.get(11)?,
        source_anchor: row.get(12)?,
        created_at: row.get(13)?,
        touched_at: row.get(14)?,
        analyzed_at: row.get(15)?,
        reviewed_at: row.get(16)?,
        exported_at: row.get(17)?,
        exported_path: row.get(18)?,
        trashed_at: row.get(19)?,
        restored_question: row.get(20)?,
        hook_sentence: row.get(21)?,
        core_insights,
        modules,
        topic_tags,
        model_used: row.get(25)?,
    })
}

fn is_cjk_ideograph(ch: char) -> bool {
    matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF)
}

fn is_cjk_stop_char(ch: char) -> bool {
    matches!(
        ch,
        '的' | '了'
            | '吗'
            | '呢'
            | '啊'
            | '吧'
            | '呀'
            | '是'
            | '在'
            | '有'
            | '和'
            | '与'
            | '或'
            | '也'
            | '都'
            | '就'
            | '这'
            | '那'
            | '个'
            | '一'
            | '不'
            | '我'
            | '你'
            | '他'
            | '她'
            | '它'
            | '们'
            | '为'
            | '什'
            | '么'
            | '怎'
            | '样'
            | '如'
            | '何'
            | '可'
            | '以'
            | '会'
            | '要'
            | '到'
            | '对'
            | '把'
            | '被'
            | '让'
            | '从'
            | '给'
            | '里'
            | '中'
            | '上'
            | '下'
            | '很'
            | '太'
            | '更'
            | '最'
            | '还'
            | '只'
            | '但'
            | '而'
            | '并'
            | '且'
            | '所'
            | '因'
            | '果'
            | '用'
            | '做'
            | '说'
            | '看'
            | '想'
            | '觉'
            | '得'
            | '能'
            | '没'
            | '好'
            | '多'
            | '少'
            | '大'
            | '小'
    )
}

fn is_ascii_stop_word(word: &str) -> bool {
    matches!(
        word,
        "the"
            | "and"
            | "for"
            | "with"
            | "this"
            | "that"
            | "from"
            | "have"
            | "what"
            | "how"
            | "why"
            | "are"
            | "not"
            | "but"
            | "you"
            | "can"
            | "was"
            | "were"
            | "will"
            | "into"
            | "about"
            | "when"
            | "where"
    )
}

/// 提取用于轻量本地相似匹配的词元：英文/数字词（≥2 且非停用词）与去停用字后的中文二字切分。
fn extract_similarity_terms(text: &str) -> HashSet<String> {
    let mut terms = HashSet::new();
    let mut ascii_buf = String::new();
    let mut cjk_buf: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut HashSet<String>| {
        if buf.len() >= 2 {
            let lower = buf.to_ascii_lowercase();
            if !lower.chars().all(|c| c.is_ascii_digit()) && !is_ascii_stop_word(&lower) {
                out.insert(lower);
            }
        }
        buf.clear();
    };

    let flush_cjk = |buf: &mut Vec<char>, out: &mut HashSet<String>| {
        if buf.len() >= 2 {
            for pair in buf.windows(2) {
                let mut token = String::with_capacity(6);
                token.push(pair[0]);
                token.push(pair[1]);
                out.insert(token);
            }
        }
        buf.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_buf, &mut terms);
            ascii_buf.push(ch);
        } else if is_cjk_ideograph(ch) {
            flush_ascii(&mut ascii_buf, &mut terms);
            if is_cjk_stop_char(ch) {
                flush_cjk(&mut cjk_buf, &mut terms);
            } else {
                cjk_buf.push(ch);
            }
        } else {
            flush_ascii(&mut ascii_buf, &mut terms);
            flush_cjk(&mut cjk_buf, &mut terms);
        }
    }
    flush_ascii(&mut ascii_buf, &mut terms);
    flush_cjk(&mut cjk_buf, &mut terms);
    terms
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

        db.mark_exported(id, Some("C:\\tmp\\qb\\note.md"))
            .expect("export");
        assert_eq!(db.count_ready_beacons().expect("count after"), 0);
        let exported_rec = db.get_record_by_id(id).expect("exported record");
        assert!(exported_rec.exported_at.is_some());
        assert_eq!(
            exported_rec.exported_path.as_deref(),
            Some("C:\\tmp\\qb\\note.md")
        );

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

        // 3. 高频标签软词表按频次排序、过滤单次标签且排除废纸篓记录
        let frequent = db.list_frequent_topic_tags(2, 20).expect("frequent");
        assert_eq!(frequent, vec!["职场"]);

        let trashed_a = db
            .insert_beacon("废纸篓测试一", &ctx, "ready")
            .expect("insert trashed a");
        let trashed_b = db
            .insert_beacon("废纸篓测试二", &ctx, "ready")
            .expect("insert trashed b");
        db.update_beacon_tags(trashed_a, &["噪声标签".to_string()])
            .expect("tag trashed a");
        db.update_beacon_tags(trashed_b, &["噪声标签".to_string()])
            .expect("tag trashed b");
        db.trash_beacon(trashed_a).expect("trash a");
        db.trash_beacon(trashed_b).expect("trash b");
        let frequent_after_trash = db.list_frequent_topic_tags(2, 20).expect("frequent");
        assert_eq!(frequent_after_trash, vec!["职场"]);

        // 4. 相似历史记录补漏：仅出现 1 次的新主题在字面相似时被召回，废纸篓和无关记录不混入
        let sleep_id = db
            .insert_beacon("熬夜后第二天午睡醒来为什么更累", &ctx, "ready")
            .expect("insert sleep");
        db.update_beacon_tags(sleep_id, &["睡眠".to_string(), "昼夜节律".to_string()])
            .expect("tag sleep");
        let new_sleep_id = db
            .insert_beacon("午睡超过40分钟醒来头昏的原因", &ctx, "queued")
            .expect("insert new sleep");
        let candidates = db
            .list_candidate_topic_tags(new_sleep_id, "午睡超过40分钟醒来头昏的原因", 20, 6)
            .expect("candidates");
        assert!(candidates.contains(&"职场".to_string()));
        assert!(candidates.contains(&"睡眠".to_string()));
        assert!(candidates.contains(&"昼夜节律".to_string()));
        assert!(!candidates.contains(&"噪声标签".to_string()));

        // 无关记录（仅撞常见虚词“为什么”）不误召回单次标签
        let unrelated_id = db
            .insert_beacon("为什么咖啡豆要中度烘焙", &ctx, "queued")
            .expect("insert unrelated");
        let unrelated_candidates = db
            .list_candidate_topic_tags(unrelated_id, "为什么咖啡豆要中度烘焙", 20, 6)
            .expect("unrelated candidates");
        assert_eq!(unrelated_candidates, vec!["职场"]);

        // 5. 删除并撤销后，手工标签完整恢复
        let _ = db.delete_beacon(local_id).expect("delete");
        db.undo_delete_beacon(local_id).expect("undo");
        assert_eq!(
            db.get_record_by_id(local_id).expect("restored").topic_tags,
            vec!["职场", "会议"]
        );
    }

    #[test]
    fn draft_freshen_blank_draft_and_trash_lifecycle_work() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let uuid = Uuid::new_v4().to_string();
        let draft_id = db
            .create_blank_draft(&uuid, "原地新草稿", Some("初始批注"))
            .expect("create blank draft");
        let created = db.get_record_by_id(draft_id).expect("get draft");
        assert_eq!(created.status, "ready");
        assert_eq!(created.user_note.as_deref(), Some("初始批注"));

        // 编辑正文会刷新保鲜期，避免 14 天到期被自动滑进抽屉
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "UPDATE beacons SET expires_at = 1, touched_at = 1 WHERE id = ?1",
                params![draft_id],
            )
            .expect("backdate");
        }
        db.update_beacon_text(draft_id, "续命后的草稿")
            .expect("edit text");
        assert_eq!(db.expire_stale_beacons().expect("expire check"), 0);
        let freshened = db.get_record_by_id(draft_id).expect("freshened");
        assert!(freshened.touched_at > 1);
        assert_eq!(freshened.status, "ready");

        // 导出后收进抽屉并保留独立导出印记，拿回草稿后印记不丢失
        db.mark_exported(draft_id, Some("C:\\tmp\\qb\\draft.md"))
            .expect("export");
        assert_eq!(db.count_ready_beacons().expect("after export"), 0);
        db.restore_beacon_to_ready(draft_id)
            .expect("bring back to draft");
        let back = db.get_record_by_id(draft_id).expect("back");
        assert_eq!(back.status, "ready");
        assert!(back.exported_at.is_some());
        assert_eq!(back.exported_path.as_deref(), Some("C:\\tmp\\qb\\draft.md"));

        // 扔进废纸篓 -> 从抽屉全库隐藏 -> 撤销回到原位 -> 再扔进废纸篓 -> 捡回草稿
        db.trash_beacon(draft_id).expect("trash");
        assert!(db.list_all_records().expect("all excl trash").is_empty());
        assert_eq!(db.list_trashed_records().expect("trash list").len(), 1);
        assert!(!db.undo_trash_beacon(draft_id).expect("undo trash"));
        assert_eq!(
            db.get_record_by_id(draft_id).expect("undone").status,
            "ready"
        );

        db.mark_archived(draft_id, DiscardReason::LowValue)
            .expect("archive");
        db.trash_beacon(draft_id).expect("trash archived");
        db.restore_from_trash(draft_id).expect("restore from trash");
        assert_eq!(
            db.get_record_by_id(draft_id).expect("picked").status,
            "ready"
        );

        // 30 天过期废纸篓自动清理
        db.trash_beacon(draft_id).expect("trash for purge");
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "UPDATE beacons SET trashed_at = 1 WHERE id = ?1",
                params![draft_id],
            )
            .expect("backdate trash");
        }
        let (purged, _) = db.purge_expired_trash().expect("purge");
        assert_eq!(purged, 1);
        assert!(db.list_trashed_records().expect("empty trash").is_empty());
    }

    #[test]
    fn draft_cards_include_pending_and_failed_but_exclude_drawer_and_trash() {
        let db = Database::open_in_memory("C:\\tmp\\qb".to_string()).expect("open db");
        let ctx = CaptureSessionContext::default();

        let queued_id = db
            .insert_beacon("排队中草稿", &ctx, "queued")
            .expect("queued");
        let processing_id = db
            .insert_beacon("整理中草稿", &ctx, "queued")
            .expect("processing");
        let _ = db.claim_next_queued().expect("claim1");
        let _ = db.claim_next_queued().expect("claim2");
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "UPDATE beacons SET status = 'queued' WHERE id = ?1",
                params![queued_id],
            )
            .expect("restore queued");
        }
        let failed_id = db
            .insert_beacon("失败草稿", &ctx, "queued")
            .expect("failed");
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "UPDATE beacons SET status = 'failed' WHERE id = ?1",
                params![failed_id],
            )
            .expect("mark failed");
        }
        let ready_id = db.insert_beacon("常规草稿", &ctx, "ready").expect("ready");
        let archived_id = db
            .insert_beacon("抽屉旧稿", &ctx, "ready")
            .expect("archived");
        db.mark_archived(archived_id, DiscardReason::LowValue)
            .expect("archive");
        let exported_id = db
            .insert_beacon("已导出旧稿", &ctx, "ready")
            .expect("exported");
        db.mark_exported(exported_id, None).expect("export");
        let escalated_id = db
            .insert_beacon("直抛 AI 底稿", &ctx, "escalated")
            .expect("escalated");
        let trashed_id = db
            .insert_beacon("废纸篓记录", &ctx, "ready")
            .expect("trashed");
        db.trash_beacon(trashed_id).expect("trash");

        let cards = db.list_ready_cards().expect("list draft cards");
        let status_by_id: std::collections::HashMap<i64, String> =
            cards.into_iter().map(|c| (c.id, c.status)).collect();

        assert_eq!(status_by_id.len(), 4);
        assert_eq!(
            status_by_id.get(&queued_id).map(String::as_str),
            Some("queued")
        );
        assert_eq!(
            status_by_id.get(&processing_id).map(String::as_str),
            Some("processing")
        );
        assert_eq!(
            status_by_id.get(&failed_id).map(String::as_str),
            Some("failed")
        );
        assert_eq!(
            status_by_id.get(&ready_id).map(String::as_str),
            Some("ready")
        );
        assert!(!status_by_id.contains_key(&archived_id));
        assert!(!status_by_id.contains_key(&exported_id));
        assert!(!status_by_id.contains_key(&escalated_id));
        assert!(!status_by_id.contains_key(&trashed_id));
    }

    #[test]
    fn migration_v4_to_v5_and_drawer_groups_lifecycle_work() {
        // 1. 模拟已运行至 v4 的旧数据库并执行升级迁移至 v5
        let conn = Connection::open_in_memory().expect("open raw conn");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
             CREATE TABLE beacons (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uuid TEXT NOT NULL UNIQUE,
                raw_input TEXT NOT NULL,
                input_mode TEXT NOT NULL,
                context_source TEXT NOT NULL,
                context_text TEXT,
                image_path TEXT,
                source_app TEXT NOT NULL,
                source_title TEXT NOT NULL,
                source_anchor TEXT,
                status TEXT NOT NULL,
                discard_reason TEXT,
                cluster_id INTEGER,
                user_note TEXT,
                pending_hint TEXT,
                custom_tags_json TEXT,
                created_at INTEGER NOT NULL,
                touched_at INTEGER,
                analyzed_at INTEGER,
                reviewed_at INTEGER,
                expires_at INTEGER NOT NULL,
                exported_at INTEGER,
                exported_path TEXT,
                trashed_at INTEGER,
                pre_trash_status TEXT
             );
             CREATE TABLE beacon_analyses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                beacon_id INTEGER NOT NULL REFERENCES beacons(id) ON DELETE CASCADE,
                version INTEGER NOT NULL DEFAULT 1,
                user_hint TEXT,
                restored_question TEXT NOT NULL,
                hook_sentence TEXT NOT NULL,
                core_insights_json TEXT NOT NULL,
                modules_json TEXT NOT NULL,
                topic_tags_json TEXT NOT NULL,
                model_used TEXT NOT NULL,
                total_tokens INTEGER DEFAULT 0,
                created_at INTEGER NOT NULL
             );
             CREATE TABLE telemetry_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_name TEXT NOT NULL,
                duration_ms INTEGER,
                payload_json TEXT,
                created_at INTEGER NOT NULL
             );
             CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
             INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1), (2, 1), (3, 1), (4, 1);
             INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app, source_title, status, created_at, expires_at)
             VALUES ('legacy-v4', '旧版抽屉记录', 'text', 'none', '', '', 'archived', 1000, 2000);",
        )
        .expect("seed v4 schema");

        let db = Database::init_with_conn(conn, String::new()).expect("migrate v4 -> v5");
        let legacy_records = db.list_all_records().expect("list legacy");
        assert_eq!(legacy_records.len(), 1);
        let legacy_id = legacy_records[0].id;
        assert_eq!(legacy_records[0].drawer_group_id, None);
        {
            let guard = db.conn.lock().expect("lock");
            let version: i64 = guard
                .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                    r.get(0)
                })
                .expect("schema version");
            assert_eq!(version, 5);
            let locked: i64 = guard
                .query_row(
                    "SELECT group_locked FROM beacons WHERE id = ?1",
                    params![legacy_id],
                    |r| r.get(0),
                )
                .expect("group_locked default");
            assert_eq!(locked, 0);
        }

        // 2. 创建分组（空建、非法色系回落 amber、带记录建组并设置 group_locked = 1）
        let ctx = CaptureSessionContext::default();
        let b1 = db.insert_beacon("提示词一", &ctx, "archived").expect("b1");
        let b2 = db.insert_beacon("提示词二", &ctx, "archived").expect("b2");

        let g_empty = db
            .create_drawer_group("  AI 提示词  ", Some("invalid_color"), &[])
            .expect("empty group");
        assert_eq!(g_empty.name, "AI 提示词");
        assert_eq!(g_empty.palette, "amber");

        let g_with_cards = db
            .create_drawer_group("问题排查", None, &[b1, b2, b1])
            .expect("group with cards");
        assert_eq!(g_with_cards.palette, "slate");
        assert_eq!(
            db.get_record_by_id(b1).expect("b1").drawer_group_id,
            Some(g_with_cards.id)
        );
        assert_eq!(
            db.get_record_by_id(b2).expect("b2").drawer_group_id,
            Some(g_with_cards.id)
        );

        // 3. 重命名校验（空名/超 32 字符报错，合法成功）
        assert!(matches!(
            db.rename_drawer_group(g_empty.id, "   "),
            Err(StorageError::Validation(_))
        ));
        let over_limit = "字".repeat(33);
        assert!(matches!(
            db.rename_drawer_group(g_empty.id, &over_limit),
            Err(StorageError::Validation(_))
        ));
        let renamed = db
            .rename_drawer_group(g_empty.id, "  精选提示词 ")
            .expect("rename");
        assert_eq!(renamed.name, "精选提示词");

        // 4. 移动记录进组 & 拖回未归类（两者均置 group_locked = 1）
        db.move_beacon_to_group(legacy_id, Some(g_empty.id))
            .expect("move into group");
        assert_eq!(
            db.get_record_by_id(legacy_id)
                .expect("legacy")
                .drawer_group_id,
            Some(g_empty.id)
        );
        db.move_beacon_to_group(b2, None)
            .expect("move back to ungrouped");
        assert_eq!(
            db.get_record_by_id(b2)
                .expect("b2 ungrouped")
                .drawer_group_id,
            None
        );
        {
            let guard = db.conn.lock().expect("lock");
            let locked_b2: i64 = guard
                .query_row(
                    "SELECT group_locked FROM beacons WHERE id = ?1",
                    params![b2],
                    |r| r.get(0),
                )
                .expect("b2 locked");
            assert_eq!(locked_b2, 1);
        }

        // 5. 删除分组只退回本组记录，其他组及其记录保留原归属。
        db.delete_drawer_group(g_empty.id).expect("delete group");
        assert_eq!(
            db.get_record_by_id(b1)
                .expect("b1 retained")
                .drawer_group_id,
            Some(g_with_cards.id)
        );
        assert_eq!(
            db.get_record_by_id(legacy_id)
                .expect("legacy survives group deletion")
                .drawer_group_id,
            None
        );

        db.delete_drawer_group(g_with_cards.id)
            .expect("delete remaining group");
        assert!(db.list_drawer_groups().expect("no groups left").is_empty());
        assert_eq!(
            db.get_record_by_id(b1)
                .expect("b1 survives")
                .drawer_group_id,
            None
        );
        {
            let guard = db.conn.lock().expect("lock");
            let locked_b1: i64 = guard
                .query_row(
                    "SELECT group_locked FROM beacons WHERE id = ?1",
                    params![b1],
                    |r| r.get(0),
                )
                .expect("b1 unlocked after group delete");
            assert_eq!(locked_b1, 0);
        }
    }

    #[test]
    fn draft_settlement_and_cross_zone_moves_preserve_front_back_boundary() {
        let db = Database::open_in_memory(String::new()).expect("db");
        let ctx = CaptureSessionContext::default();
        let stale_draft = db
            .insert_beacon("14 天未动草稿", &ctx, "ready")
            .expect("stale draft");
        let fresh_draft = db
            .insert_beacon("新鲜草稿", &ctx, "ready")
            .expect("fresh draft");
        let grouped = db
            .insert_beacon("分组内记录", &ctx, "ready")
            .expect("grouped");
        let group = db
            .create_drawer_group("产品灵感", Some("sage"), &[grouped])
            .expect("create group");
        assert_eq!(
            db.get_record_by_id(grouped).expect("grouped rec").status,
            "archived"
        );

        // 将 stale_draft 调为已过期，验证仅前场草稿沉降为 expired（抽屉「未分组」）
        {
            let guard = db.conn.lock().expect("lock");
            let past = Utc::now().timestamp_millis() - 1_000;
            guard
                .execute(
                    "UPDATE beacons SET expires_at = ?1 WHERE id = ?2",
                    params![past, stale_draft],
                )
                .expect("backdate expires_at");
        }
        let expired_count = db.expire_stale_beacons().expect("expire stale");
        assert_eq!(expired_count, 1);
        let settled = db.get_record_by_id(stale_draft).expect("settled");
        assert_eq!(settled.status, "expired");
        assert_eq!(settled.drawer_group_id, None);
        assert_eq!(
            db.get_record_by_id(fresh_draft).expect("fresh").status,
            "ready"
        );

        // 手动拖入抽屉「未分组」：转为 archived 且熄灯
        db.move_beacon_to_group(fresh_draft, None)
            .expect("move draft to unfiled");
        let unfiled = db.get_record_by_id(fresh_draft).expect("unfiled");
        assert_eq!(unfiled.status, "archived");
        assert_eq!(unfiled.drawer_group_id, None);
        assert!(unfiled.reviewed_at.is_some());
        assert_eq!(db.count_unseen_ready_beacons().expect("unseen"), 0);

        // 从「未分组」拖回前场「草稿」：恢复 ready、续期 14 天、且不重新亮灯
        db.move_beacon_to_draft(stale_draft)
            .expect("move back to draft");
        let revived = db.get_record_by_id(stale_draft).expect("revived");
        assert_eq!(revived.status, "ready");
        assert_eq!(revived.drawer_group_id, None);
        assert!(revived.reviewed_at.is_some());
        assert_eq!(db.count_unseen_ready_beacons().expect("still unseen 0"), 0);
        assert_eq!(
            db.expire_stale_beacons().expect("renewed ttl not expired"),
            0
        );

        // 删除分组后，组内记录退回抽屉「未分组」（archived），不反灌草稿
        db.delete_drawer_group(group.id).expect("delete group");
        let back_to_unfiled = db.get_record_by_id(grouped).expect("back to unfiled");
        assert_eq!(back_to_unfiled.drawer_group_id, None);
        assert_eq!(back_to_unfiled.status, "archived");
    }

    #[test]
    fn reorder_drawer_groups_persists_custom_order_and_keeps_new_group_on_top() {
        let db = Database::open_in_memory(String::new()).expect("db");
        let b1 = db
            .insert_beacon(
                "测试拖拽分组排序",
                &CaptureSessionContext::default(),
                "ready",
            )
            .expect("insert beacon");

        let g_a = db
            .create_drawer_group("分组 A", Some("amber"), &[])
            .expect("create A");
        let g_b = db
            .create_drawer_group("分组 B", Some("slate"), &[])
            .expect("create B");
        let g_c = db
            .create_drawer_group("分组 C", Some("sage"), &[])
            .expect("create C");

        // 新建分组默认插在最上方，且「未分组」默认未自定义顺序（排在抽屉最顶）
        assert_eq!(
            db.get_drawer_unfiled_sort_order().expect("default unfiled"),
            None
        );
        let initial_ids: Vec<i64> = db
            .list_drawer_groups()
            .expect("initial order")
            .into_iter()
            .map(|g| g.id)
            .collect();
        assert_eq!(initial_ids, vec![g_c.id, g_b.id, g_a.id]);

        // 手动混排自定义分组与「未分组」（None），同时检验去重与忽略非法 id
        db.reorder_drawer_groups(&[
            Some(g_a.id),
            Some(999_999),
            None,
            Some(g_c.id),
            Some(g_a.id),
            None,
        ])
        .expect("reorder");
        assert_eq!(
            db.get_drawer_unfiled_sort_order().expect("unfiled order"),
            Some(1)
        );
        let reordered = db.list_drawer_groups().expect("after reorder");
        let reordered_ids: Vec<i64> = reordered.iter().map(|g| g.id).collect();
        let reordered_orders: Vec<i64> = reordered.iter().map(|g| g.sort_order).collect();
        assert_eq!(reordered_ids, vec![g_a.id, g_c.id, g_b.id]);
        assert_eq!(reordered_orders, vec![0, 2, 3]);

        // 往靠后分组移入卡片或改名，不应破坏用户排好的顺序
        db.move_beacon_to_group(b1, Some(g_b.id))
            .expect("move into B");
        db.rename_drawer_group(g_b.id, "分组 B2").expect("rename B");
        let stable_ids: Vec<i64> = db
            .list_drawer_groups()
            .expect("stable order")
            .into_iter()
            .map(|g| g.id)
            .collect();
        assert_eq!(stable_ids, vec![g_a.id, g_c.id, g_b.id]);
        assert_eq!(
            db.get_drawer_unfiled_sort_order()
                .expect("stable unfiled order"),
            Some(1)
        );

        // 再新建分组 D 仍自然插在最上方（小于所有已有项 sort_order），原有相对顺序保持不变
        let g_d = db
            .create_drawer_group("分组 D", Some("ivory"), &[])
            .expect("create D");
        assert!(g_d.sort_order < 0);
        let with_new_ids: Vec<i64> = db
            .list_drawer_groups()
            .expect("with new group")
            .into_iter()
            .map(|g| g.id)
            .collect();
        assert_eq!(with_new_ids, vec![g_d.id, g_a.id, g_c.id, g_b.id]);
    }
}
