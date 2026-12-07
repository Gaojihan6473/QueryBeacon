use crate::engine::reveal_gate;
use crate::llm::client::{is_local_endpoint, LlmClient, LlmError};
use crate::models::{AiGenerateMode, ContextSource, QueuedBeacon};
use crate::storage::sqlite::Database;
use crate::storage::{attachments, credentials};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

const BACKOFF_SECS: [u64; 4] = [10, 30, 120, 600];
const IN_PLACE_BACKOFF_SECS: [u64; 2] = [15, 60];

fn load_beacon_image_data_url(data_dir: &Path, image_path: Option<&str>) -> Option<String> {
    let rel = image_path?.trim();
    if rel.is_empty() {
        return None;
    }
    match attachments::read_attachment_bytes(data_dir, rel) {
        Ok(bytes) => Some(attachments::encode_jpeg_data_url(&bytes)),
        Err(err) => {
            tracing::warn!("Failed to read attachment '{rel}', falling back to text-only: {err}");
            None
        }
    }
}

fn load_effective_api_key(base_url: &str) -> Option<String> {
    match credentials::load_api_key() {
        Ok(Some(k)) => Some(k),
        Ok(None) if is_local_endpoint(base_url) => Some(String::new()),
        Ok(None) => None,
        Err(err) => {
            tracing::warn!("Failed to load API key from keyring: {err}");
            None
        }
    }
}

fn load_candidate_topic_tags(db: &Database, beacon: &QueuedBeacon) -> Vec<String> {
    let mut query_text = String::from(beacon.raw_input.trim());
    if beacon.context_source == ContextSource::L1Selection.as_db_str() {
        if let Some(ctx) = beacon
            .context_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !query_text.is_empty() {
                query_text.push(' ');
            }
            query_text.push_str(ctx);
        }
    }
    if let Some(hint) = beacon
        .user_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !query_text.is_empty() {
            query_text.push(' ');
        }
        query_text.push_str(hint);
    }
    db.list_candidate_topic_tags(beacon.id, &query_text, 20, 6)
        .unwrap_or_default()
}

pub fn spawn_inference_worker(
    app: AppHandle,
    db: Arc<Database>,
    data_dir: PathBuf,
    notify: Arc<Notify>,
) {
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
        let mut in_place_retries: HashMap<i64, (usize, Instant)> = HashMap::new();
        let mut in_place_skipped: HashSet<i64> = HashSet::new();
        let mut in_place_paused = false;

        loop {
            let settings = match db.get_settings() {
                Ok(s) => s,
                Err(err) => {
                    tracing::warn!("Failed to read settings in worker: {err}");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    continue;
                }
            };

            let Some(api_key) = load_effective_api_key(&settings.llm_base_url) else {
                // 未配置 AI 时：不空转、不阻塞本地闭环，将滞留的 queued 记录顺滑放行到待批阅
                if let Ok(promoted) = db.promote_queued_to_ready_without_llm() {
                    if promoted > 0 {
                        tracing::info!(
                            "Promoted {promoted} queued beacon(s) to ready in local-only mode"
                        );
                        reveal_gate::evaluate_and_emit(&app, &db);
                        let _ = app.emit("beacon:data-changed", ());
                    }
                }
                retries.clear();
                in_place_retries.clear();
                in_place_skipped.clear();
                in_place_paused = false;
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                }
                continue;
            };

            let now = Instant::now();
            let mut processed_any = false;

            // 1) 优先处理常规 queued 队列（新捕获 / 手动重算 / 补词重算）
            if let Ok(Some(beacon)) = db.claim_next_queued() {
                if let Some((_attempts, ready_at)) = retries.get(&beacon.id) {
                    if now < *ready_at {
                        let _ = db.requeue_beacon(beacon.id);
                        let woke_by_notify = tokio::select! {
                            _ = notify.notified() => true,
                            _ = tokio::time::sleep(Duration::from_secs(5)) => false,
                        };
                        if woke_by_notify {
                            in_place_paused = false;
                            in_place_skipped.clear();
                            in_place_retries.clear();
                        }
                        continue;
                    }
                }

                processed_any = true;
                let _ = app.emit("beacon:data-changed", ());
                let image_data_url =
                    load_beacon_image_data_url(&data_dir, beacon.image_path.as_deref());
                let frequent_tags = load_candidate_topic_tags(&db, &beacon);

                match client
                    .analyze_beacon(
                        &settings.llm_base_url,
                        &api_key,
                        &settings.llm_model,
                        &beacon,
                        image_data_url.as_deref(),
                        &frequent_tags,
                    )
                    .await
                {
                    Ok((analysis, tokens)) => {
                        retries.remove(&beacon.id);
                        in_place_retries.remove(&beacon.id);
                        in_place_skipped.remove(&beacon.id);
                        in_place_paused = false;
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
                    Err(LlmError::VisionNotSupported) => {
                        // 纯图零字且当前模型暂不支持看图：静默转入待批阅保留本地查看，待切换视觉模型后可原位补算或手动重试
                        tracing::info!(
                            "Beacon {} requires vision model; promoting to ready for local review",
                            beacon.id
                        );
                        retries.remove(&beacon.id);
                        in_place_retries.remove(&beacon.id);
                        in_place_skipped.insert(beacon.id);
                        let _ = db.mark_beacon_ready_without_analysis(beacon.id);
                        reveal_gate::evaluate_and_emit(&app, &db);
                        let _ = app.emit("beacon:data-changed", ());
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
            } else if !in_place_paused
                && settings.ai_generate_mode == AiGenerateMode::Auto
                && db.count_analyses_today().unwrap_or(0) < settings.daily_ai_limit as usize
            {
                // 2) 常规队列空闲且为自动模式未超当日上限时：对尚在「待批阅」且缺 AI 线索的记录做无闪烁原位补算
                let mut skip_ids: Vec<i64> = in_place_skipped.iter().copied().collect();
                for (&id, &(_attempts, ready_at)) in &in_place_retries {
                    if now < ready_at && !skip_ids.contains(&id) {
                        skip_ids.push(id);
                    }
                }

                if let Ok(Some(beacon)) = db.peek_next_ready_without_analysis(&skip_ids) {
                    processed_any = true;
                    let image_data_url =
                        load_beacon_image_data_url(&data_dir, beacon.image_path.as_deref());
                    let frequent_tags = load_candidate_topic_tags(&db, &beacon);
                    match client
                        .analyze_beacon(
                            &settings.llm_base_url,
                            &api_key,
                            &settings.llm_model,
                            &beacon,
                            image_data_url.as_deref(),
                            &frequent_tags,
                        )
                        .await
                    {
                        Ok((analysis, tokens)) => {
                            in_place_retries.remove(&beacon.id);
                            match db.attach_analysis_preserving_status(
                                beacon.id,
                                &analysis,
                                &settings.llm_model,
                                tokens,
                                beacon.user_hint.as_deref(),
                            ) {
                                Ok(true) => {
                                    reveal_gate::evaluate_and_emit(&app, &db);
                                    let _ = app.emit("beacon:data-changed", ());
                                }
                                Ok(false) => {}
                                Err(err) => {
                                    tracing::error!(
                                        "Failed to attach in-place analysis for beacon {}: {err}",
                                        beacon.id
                                    );
                                    in_place_skipped.insert(beacon.id);
                                }
                            }
                        }
                        Err(LlmError::VisionNotSupported) => {
                            in_place_retries.remove(&beacon.id);
                            in_place_skipped.insert(beacon.id);
                        }
                        Err(err) => {
                            if matches!(err, LlmError::ApiStatus(401 | 403)) {
                                tracing::warn!(
                                    "In-place backfill paused due to auth error ({err})"
                                );
                                in_place_paused = true;
                            } else {
                                let next_attempt = in_place_retries
                                    .get(&beacon.id)
                                    .map(|(c, _)| *c + 1)
                                    .unwrap_or(1);
                                if next_attempt > IN_PLACE_BACKOFF_SECS.len() {
                                    tracing::warn!(
                                        "In-place backfill skipped beacon {} after {} attempts: {err}",
                                        beacon.id,
                                        next_attempt
                                    );
                                    in_place_retries.remove(&beacon.id);
                                    in_place_skipped.insert(beacon.id);
                                } else {
                                    let delay = IN_PLACE_BACKOFF_SECS[next_attempt - 1];
                                    tracing::warn!(
                                        "In-place backfill for beacon {} failed (attempt {}): {err}; retrying in {delay}s",
                                        beacon.id,
                                        next_attempt
                                    );
                                    in_place_retries.insert(
                                        beacon.id,
                                        (next_attempt, Instant::now() + Duration::from_secs(delay)),
                                    );
                                }
                            }
                        }
                    }
                }
            }

            if !processed_any {
                let woke_by_notify = tokio::select! {
                    _ = notify.notified() => true,
                    _ = tokio::time::sleep(Duration::from_secs(10)) => false,
                };
                if woke_by_notify {
                    in_place_paused = false;
                    in_place_skipped.clear();
                    in_place_retries.clear();
                }
            }
        }
    });
}
