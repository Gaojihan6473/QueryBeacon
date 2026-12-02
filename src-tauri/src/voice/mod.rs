pub mod audio;
pub mod xfyun;

use crate::models::{VoiceStatePayload, VoiceTranscriptPayload};
use futures_util::{SinkExt, StreamExt};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

const MAX_RECORDING_DURATION: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const FINAL_FLUSH_WAIT: Duration = Duration::from_millis(1200);

struct ActiveSession {
    session_id: u64,
    stop_tx: Option<oneshot::Sender<bool>>,
}

#[derive(Default)]
pub struct VoiceSessionManager {
    active: Arc<Mutex<Option<ActiveSession>>>,
    next_id: AtomicU64,
}

impl VoiceSessionManager {
    pub fn start_session(
        &self,
        app: AppHandle,
        creds: xfyun::XfyunCredentials,
    ) -> Result<u64, String> {
        self.abort_session();

        let session_id = self.next_id.fetch_add(1, Ordering::AcqRel) + 1;
        let (stop_tx, stop_rx) = oneshot::channel::<bool>();

        if let Ok(mut guard) = self.active.lock() {
            *guard = Some(ActiveSession {
                session_id,
                stop_tx: Some(stop_tx),
            });
        }

        emit_voice_state(&app, session_id, "connecting", None);

        let app_for_task = app.clone();
        let active_slot = Arc::clone(&self.active);
        tauri::async_runtime::spawn(async move {
            run_voice_session(app_for_task, session_id, creds, stop_rx).await;
            if let Ok(mut guard) = active_slot.lock() {
                if guard
                    .as_ref()
                    .map(|s| s.session_id == session_id)
                    .unwrap_or(false)
                {
                    *guard = None;
                }
            }
        });

        Ok(session_id)
    }

    /// 优雅停止当前录音：先停采麦并发送结束帧，等待尾部定稿字返回后结束。
    pub fn stop_session(&self) {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(mut session) = guard.take() {
                if let Some(tx) = session.stop_tx.take() {
                    let _ = tx.send(true);
                }
            }
        }
    }

    /// 立即中止当前录音与连接（用于 Esc / 提交 / 窗口隐藏 / 退出），绝不后台残留占麦。
    pub fn abort_session(&self) {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(mut session) = guard.take() {
                if let Some(tx) = session.stop_tx.take() {
                    let _ = tx.send(false);
                }
            }
        }
    }
}

fn emit_voice_state(app: &AppHandle, session_id: u64, state: &str, message: Option<String>) {
    let _ = app.emit_to(
        "beacon-capture",
        "beacon:voice-state",
        VoiceStatePayload {
            session_id,
            state: state.to_string(),
            message,
        },
    );
}

fn emit_voice_transcript(
    app: &AppHandle,
    session_id: u64,
    committed_text: String,
    partial_text: String,
) {
    let _ = app.emit_to(
        "beacon-capture",
        "beacon:voice-transcript",
        VoiceTranscriptPayload {
            session_id,
            committed_text,
            partial_text,
        },
    );
}

async fn run_voice_session(
    app: AppHandle,
    session_id: u64,
    creds: xfyun::XfyunCredentials,
    mut stop_rx: oneshot::Receiver<bool>,
) {
    let utc_str = xfyun::format_beijing_utc_now();
    let req_uuid = Uuid::new_v4().simple().to_string();
    let url = match xfyun::build_signed_ws_url(&creds, &utc_str, &req_uuid) {
        Ok(u) => u,
        Err(msg) => {
            emit_voice_state(&app, session_id, "error", Some(msg));
            return;
        }
    };

    // 先建立 WebSocket 握手，避免鉴权失败时白开麦克风
    let connect_fut = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(&url));
    let ws_stream = tokio::select! {
        res = connect_fut => {
            match res {
                Ok(Ok((ws, _))) => ws,
                Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) => {
                    let status = resp.status().as_u16();
                    let msg = if status == 401 || status == 403 {
                        "讯飞鉴权失败，请检查语音密钥".to_string()
                    } else {
                        format!("讯飞连接被拒绝（HTTP {status}）")
                    };
                    emit_voice_state(&app, session_id, "error", Some(msg));
                    return;
                }
                Ok(Err(_)) => {
                    emit_voice_state(&app, session_id, "error", Some("无法连接讯飞语音服务，请检查网络".to_string()));
                    return;
                }
                Err(_) => {
                    emit_voice_state(&app, session_id, "error", Some("连接语音服务超时，请稍后重试".to_string()));
                    return;
                }
            }
        }
        _ = &mut stop_rx => {
            emit_voice_state(&app, session_id, "idle", None);
            return;
        }
    };

    // 有界音频缓冲（约 2.5 秒 PCM），防网络抖动时内存膨胀
    let (pcm_tx, mut pcm_rx) = mpsc::channel::<Vec<u8>>(64);
    let mic_handle = match audio::spawn_mic_capture(pcm_tx) {
        Ok(handle) => handle,
        Err(msg) => {
            emit_voice_state(&app, session_id, "error", Some(msg));
            return;
        }
    };

    emit_voice_state(&app, session_id, "recording", None);

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let mut accumulator = xfyun::TranscriptAccumulator::default();
    let mut server_session_id: Option<String> = None;
    let deadline = tokio::time::sleep(MAX_RECORDING_DURATION);
    tokio::pin!(deadline);

    let mut graceful_finish = false;
    let mut error_message: Option<String> = None;

    loop {
        tokio::select! {
            stop_signal = &mut stop_rx => {
                graceful_finish = stop_signal.unwrap_or(false);
                break;
            }
            _ = &mut deadline => {
                graceful_finish = true;
                break;
            }
            maybe_pcm = pcm_rx.recv() => {
                match maybe_pcm {
                    Some(frame) => {
                        if ws_sink.send(Message::Binary(frame)).await.is_err() {
                            error_message = Some("语音连接已断开，请重试".to_string());
                            break;
                        }
                    }
                    None => {
                        error_message = Some("麦克风采集意外中断".to_string());
                        break;
                    }
                }
            }
            maybe_msg = ws_source.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(text))) => {
                        match xfyun::parse_server_message(&text) {
                            xfyun::XfyunServerEvent::Started { session_id: sid } => {
                                if sid.is_some() {
                                    server_session_id = sid;
                                }
                            }
                            xfyun::XfyunServerEvent::Transcript { seg_id, text, is_final, is_last } => {
                                let (committed, partial) = accumulator.apply(seg_id, text, is_final);
                                emit_voice_transcript(&app, session_id, committed, partial);
                                if is_last {
                                    break;
                                }
                            }
                            xfyun::XfyunServerEvent::Error { code, desc } => {
                                error_message = Some(xfyun::friendly_error_message(&code, &desc));
                                break;
                            }
                            xfyun::XfyunServerEvent::Ignored => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break;
                    }
                    Some(Err(_)) => {
                        error_message = Some("语音连接中断，请重试".to_string());
                        break;
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    // 第一时间释放麦克风硬件句柄
    mic_handle.stop();
    drop(mic_handle);

    if error_message.is_none() && graceful_finish {
        let end_frame = xfyun::build_end_frame(server_session_id.as_deref());
        let _ = ws_sink.send(Message::Text(end_frame)).await;

        let flush_deadline = tokio::time::sleep(FINAL_FLUSH_WAIT);
        tokio::pin!(flush_deadline);
        loop {
            tokio::select! {
                _ = &mut flush_deadline => break,
                maybe_msg = ws_source.next() => {
                    match maybe_msg {
                        Some(Ok(Message::Text(text))) => {
                            if let xfyun::XfyunServerEvent::Transcript { seg_id, text, is_final, is_last } = xfyun::parse_server_message(&text) {
                                let (committed, partial) = accumulator.apply(seg_id, text, is_final);
                                emit_voice_transcript(&app, session_id, committed, partial);
                                if is_last {
                                    break;
                                }
                            }
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                        Some(Ok(_)) => {}
                    }
                }
            }
        }
        let (committed, partial) = accumulator.flush_partial_to_committed();
        emit_voice_transcript(&app, session_id, committed, partial);
    }

    let _ = ws_sink.close().await;

    if let Some(msg) = error_message {
        emit_voice_state(&app, session_id, "error", Some(msg));
    } else {
        emit_voice_state(&app, session_id, "idle", None);
    }
}
