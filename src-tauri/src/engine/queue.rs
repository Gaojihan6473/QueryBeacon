use crate::engine::reveal_gate;
use crate::llm::client::{is_local_endpoint, LlmClient, LlmError};
use crate::storage::credentials;
use crate::storage::sqlite::Database;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

const BACKOFF_SECS: [u64; 4] = [10, 30, 120, 600];

pub fn spawn_inference_worker(app: AppHandle, db: Arc<Database>, notify: Arc<Notify>) {
    if let Err(err) = db.reset_stale_processing() {
        tracing::warn!("Failed to reset stale processing beacons: {err}");
    }

    tauri::async_runtime::spawn(async move {
        let client = match LlmClient::new() {
            Ok(c) => c,
            Err(err) => {
                tracing::error!("Failed to initialize LLM client: {err}");
                return;
            }
        };

        let mut retries: HashMap<i64, (usize, Instant)> = HashMap::new();

        loop {
            let now = Instant::now();
            let mut processed_any = false;

            if let Ok(Some(beacon)) = db.claim_next_queued() {
                if let Some((attempts, ready_at)) = retries.get(&beacon.id) {
                    if now < *ready_at {
                        let _ = db.requeue_beacon(beacon.id);
                        tokio::select! {
                            _ = notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        }
                        continue;
                    }
                    let _ = attempts;
                }

                processed_any = true;
                let _ = app.emit("beacon:data-changed", ());
                let settings = match db.get_settings() {
                    Ok(s) => s,
                    Err(err) => {
                        tracing::warn!("Failed to read settings in worker: {err}");
                        let _ = db.requeue_beacon(beacon.id);
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        continue;
                    }
                };

                let api_key = match credentials::load_api_key() {
                    Ok(Some(k)) => k,
                    Ok(None) if is_local_endpoint(&settings.llm_base_url) => String::new(),
                    Ok(None) => {
                        tracing::info!("LLM API Key not configured yet; keeping beacon queued");
                        let _ = db.requeue_beacon(beacon.id);
                        let _ = app.emit("beacon:data-changed", ());
                        tokio::select! {
                            _ = notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(15)) => {}
                        }
                        continue;
                    }
                    Err(err) => {
                        tracing::warn!("Failed to load API key from keyring: {err}");
                        let _ = db.requeue_beacon(beacon.id);
                        let _ = app.emit("beacon:data-changed", ());
                        tokio::time::sleep(Duration::from_secs(15)).await;
                        continue;
                    }
                };

                match client
                    .analyze_beacon(
                        &settings.llm_base_url,
                        &api_key,
                        &settings.llm_model,
                        &beacon,
                    )
                    .await
                {
                    Ok((analysis, tokens)) => {
                        retries.remove(&beacon.id);
                        if let Err(err) = db.mark_beacon_ready(
                            beacon.id,
                            &analysis,
                            &settings.llm_model,
                            tokens,
                            beacon.user_hint.as_deref(),
                        ) {
                            tracing::error!("Failed to persist analysis result: {err}");
                        } else {
                            reveal_gate::evaluate_and_emit(&app, &db);
                            let _ = app.emit("beacon:data-changed", ());
                        }
                    }
                    Err(err) => {
                        let next_attempt =
                            retries.get(&beacon.id).map(|(c, _)| *c + 1).unwrap_or(1);
                        let is_fatal_auth = matches!(err, LlmError::ApiStatus(401 | 403));
                        if is_fatal_auth || next_attempt > BACKOFF_SECS.len() {
                            tracing::warn!(
                                "Beacon {} failed permanently after {} attempts: {err}",
                                beacon.id,
                                next_attempt
                            );
                            retries.remove(&beacon.id);
                            let _ = db.mark_beacon_failed(beacon.id);
                            let _ = app.emit("beacon:data-changed", ());
                        } else {
                            let delay = BACKOFF_SECS[next_attempt - 1];
                            tracing::warn!(
                                "Beacon {} failed (attempt {}): {err}; retrying in {delay}s",
                                beacon.id,
                                next_attempt
                            );
                            if matches!(db.requeue_beacon(beacon.id), Ok(true)) {
                                retries.insert(
                                    beacon.id,
                                    (next_attempt, Instant::now() + Duration::from_secs(delay)),
                                );
                            } else {
                                retries.remove(&beacon.id);
                            }
                            let _ = app.emit("beacon:data-changed", ());
                        }
                    }
                }
            }

            if !processed_any {
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
            }
        }
    });
}
