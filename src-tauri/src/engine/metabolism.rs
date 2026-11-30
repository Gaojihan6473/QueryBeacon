use crate::engine::reveal_gate;
use crate::storage::sqlite::Database;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

/// 启动时立即执行一次，之后每 30 分钟静默清理一次超过 14 天未批阅的记录。
pub fn spawn_metabolism_scheduler(app: AppHandle, db: Arc<Database>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(30 * 60));
        loop {
            interval.tick().await;
            match db.expire_stale_beacons() {
                Ok(expired) if expired > 0 => {
                    tracing::info!("Metabolism archived {expired} stale ready beacon(s)");
                    reveal_gate::evaluate_and_emit(&app, &db);
                    let _ = app.emit("beacon:data-changed", ());
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!("Metabolism sweep failed: {err}");
                }
            }
        }
    });
}
