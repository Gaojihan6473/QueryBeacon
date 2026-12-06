use crate::engine::reveal_gate;
use crate::storage::attachments;
use crate::storage::sqlite::Database;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

/// 启动时立即执行一次，之后每 30 分钟静默将超过 14 天未编辑的草稿滑进抽屉，并清理超过 30 天的废纸篓记录。
pub fn spawn_metabolism_scheduler(app: AppHandle, db: Arc<Database>, data_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(30 * 60));
        loop {
            interval.tick().await;
            let mut changed = false;

            match db.expire_stale_beacons() {
                Ok(expired) if expired > 0 => {
                    tracing::info!("Metabolism moved {expired} stale draft(s) to drawer");
                    changed = true;
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!("Metabolism sweep failed: {err}");
                }
            }

            match db.purge_expired_trash() {
                Ok((purged, image_paths)) if purged > 0 => {
                    for rel in image_paths {
                        attachments::remove_attachment_quietly(&data_dir, &rel);
                    }
                    tracing::info!("Metabolism purged {purged} expired trash item(s)");
                    changed = true;
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!("Trash purge failed: {err}");
                }
            }

            if changed {
                reveal_gate::evaluate_and_emit(&app, &db);
                let _ = app.emit("beacon:data-changed", ());
            }
        }
    });
}
