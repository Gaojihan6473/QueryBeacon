use crate::engine::reveal_gate;
use crate::export::escape_hatch;
use crate::export::markdown::{MarkdownExporter, NoteExporter};
use crate::llm::client::{is_local_endpoint, LlmClient, LlmError};
use crate::models::{
    AiGenerateMode, ApiKeyStatus, AppSettings, BeaconRecordItem, CaptureDragState,
    CaptureImagePreview, CaptureSessionContext, ContextSource, DiscardReason, DrawerGroupItem,
    EdgeStatePayload, EscapeResult, ExportResult, LlmTestResult, ReviewCardItem, ReviewTab,
    TelemetrySummary, ThemeMode, VoiceCredentialStatus,
};
use crate::os::context::screenshot::{self, CaptureScreenshotState};
use crate::os::edge_probe::{self, CAPTURE_OPEN, EDGE_DRAGGING};
use crate::os::focus;
use crate::os::hotkey::CAPTURE_PAUSED;
use crate::os::window_chrome;
use crate::storage::sqlite::Database;
use crate::storage::{attachments, credentials};
use crate::voice::{xfyun, VoiceSessionManager};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    window::Color, AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindowBuilder,
};
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Debug, Default, Clone, Copy)]
pub struct DragSession {
    pub active: bool,
    pub start_cursor_x: i32,
    pub start_cursor_y: i32,
    pub start_win_x: i32,
    pub start_win_y: i32,
    pub win_w: i32,
    pub win_h: i32,
}

#[derive(Debug, Default)]
pub struct WindowDragState {
    pub edge: DragSession,
    pub capture: DragSession,
}

pub struct AppState {
    pub db: Arc<Database>,
    pub data_dir: PathBuf,
    pub queue_notify: Arc<Notify>,
    pub current_capture: Mutex<CaptureSessionContext>,
    pub capture_screenshot: Mutex<CaptureScreenshotState>,
    pub drag_state: Mutex<WindowDragState>,
    pub voice: VoiceSessionManager,
}

pub(crate) fn sync_screenshot_meta(ctx: &mut CaptureSessionContext, shot: &CaptureScreenshotState) {
    ctx.has_staged_screenshot = shot.staged_window.is_some();
    if let Some(ref img) = shot.attached {
        ctx.has_attached_image = true;
        ctx.attached_image_cropped = shot.is_cropped;
        ctx.attached_image_width = Some(img.width);
        ctx.attached_image_height = Some(img.height);
        ctx.attached_image_bytes = Some(img.jpeg_bytes.len());
    } else {
        ctx.has_attached_image = false;
        ctx.attached_image_cropped = false;
        ctx.attached_image_width = None;
        ctx.attached_image_height = None;
        ctx.attached_image_bytes = None;
    }
}

fn build_capture_image_preview(
    ctx: CaptureSessionContext,
    shot: &CaptureScreenshotState,
) -> CaptureImagePreview {
    CaptureImagePreview {
        context: ctx,
        data_url: shot.attached.as_ref().map(|img| img.to_data_url()),
        original_data_url: shot.attached_original.as_ref().map(|img| img.to_data_url()),
    }
}

const CAPTURE_SNAP_THRESHOLD_LOGICAL: f64 = 48.0;
const CAPTURE_PAD_LEFT: f64 = 32.0;
const CAPTURE_PAD_RIGHT: f64 = 24.0;

fn hide_capture_and_restore_focus(app: &AppHandle, flash_edge: bool, restore_focus: bool) {
    if let Some(win) = app.get_webview_window("beacon-capture") {
        let _ = win.hide();
    }
    CAPTURE_OPEN.store(false, Ordering::Release);

    if let Some(edge_win) = app.get_webview_window("beacon-edge") {
        let _ = edge_win.emit("beacon:edge-capture-open", false);
        if flash_edge {
            let _ = edge_win.emit("beacon:capture-flash", ());
        }
    }

    if restore_focus {
        focus::restore_prev_hwnd();
    }
}

fn persist_edge_anchor_ratio(db: &Database, ratio: f64) {
    let clamped = edge_probe::clamp_anchor_ratio(ratio);
    edge_probe::set_edge_anchor_y_ratio(clamped);
    if let Ok(mut settings) = db.get_settings() {
        if (settings.edge_anchor_y_ratio - clamped).abs() > 0.002 {
            settings.edge_anchor_y_ratio = clamped;
            let _ = db.save_settings(&settings);
        }
    }
}

#[tauri::command]
pub fn get_capture_context(state: State<'_, AppState>) -> Result<CaptureSessionContext, String> {
    let guard = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
pub fn strip_capture_context(state: State<'_, AppState>) -> Result<CaptureSessionContext, String> {
    let mut guard = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    guard.source = ContextSource::Stripped;
    guard.context_text = None;
    guard.selection_char_len = 0;
    // 用户主动脱钩时同步清空窗口元信息，避免跳跃型念头被无关屏幕标题污染
    guard.source_app.clear();
    guard.source_title.clear();
    guard.source_anchor = None;
    Ok(guard.clone())
}

fn has_llm_configured(db: &Database) -> bool {
    let Ok(settings) = db.get_settings() else {
        return false;
    };
    if is_local_endpoint(&settings.llm_base_url) {
        return true;
    }
    matches!(credentials::load_api_key(), Ok(Some(_)))
}

#[tauri::command]
pub fn attach_capture_screenshot(
    state: State<'_, AppState>,
) -> Result<CaptureImagePreview, String> {
    let mut shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    if shot.attached.is_none() {
        shot.attach_staged()?;
    }
    let mut ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    sync_screenshot_meta(&mut ctx, &shot);
    Ok(build_capture_image_preview(ctx.clone(), &shot))
}

#[tauri::command]
pub fn attach_clipboard_image(
    state: State<'_, AppState>,
    image_data_url: String,
) -> Result<CaptureImagePreview, String> {
    let raw_bytes = attachments::decode_base64_payload(&image_data_url)?;
    let encoded = screenshot::decode_image_bytes_to_jpeg(&raw_bytes)?;
    let mut shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    shot.attach_custom(encoded);
    let mut ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    sync_screenshot_meta(&mut ctx, &shot);
    Ok(build_capture_image_preview(ctx.clone(), &shot))
}

#[tauri::command]
pub fn crop_capture_screenshot(
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<CaptureImagePreview, String> {
    let mut shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    shot.crop_attached(x, y, width, height)?;
    let mut ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    sync_screenshot_meta(&mut ctx, &shot);
    Ok(build_capture_image_preview(ctx.clone(), &shot))
}

#[tauri::command]
pub fn restore_capture_screenshot(
    state: State<'_, AppState>,
) -> Result<CaptureImagePreview, String> {
    let mut shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    shot.restore_original()?;
    let mut ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    sync_screenshot_meta(&mut ctx, &shot);
    Ok(build_capture_image_preview(ctx.clone(), &shot))
}

#[tauri::command]
pub fn remove_capture_screenshot(
    state: State<'_, AppState>,
) -> Result<CaptureSessionContext, String> {
    let mut shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    shot.clear_attached();
    let mut ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?;
    sync_screenshot_meta(&mut ctx, &shot);
    Ok(ctx.clone())
}

#[tauri::command]
pub fn get_capture_image_preview(
    state: State<'_, AppState>,
) -> Result<CaptureImagePreview, String> {
    let shot = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?;
    let ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?
        .clone();
    Ok(build_capture_image_preview(ctx, &shot))
}

#[tauri::command]
pub fn get_beacon_image_data_url(
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<Option<String>, String> {
    let Some(rel) = state
        .db
        .get_beacon_image_path(beacon_id)
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    match attachments::read_attachment_bytes(&state.data_dir, &rel) {
        Ok(bytes) => Ok(Some(attachments::encode_jpeg_data_url(&bytes))),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub fn submit_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    raw_input: String,
    capture_duration_ms: u64,
) -> Result<(), String> {
    state.voice.abort_session();
    let trimmed = raw_input.trim();
    let ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?
        .clone();
    let attached_image = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?
        .attached
        .clone();

    // 文本、选区与截图同时为空时才忽略；有选区或有截图时允许零字/单符号极速插旗
    if trimmed.is_empty() && ctx.selection_text().is_none() && attached_image.is_none() {
        return Ok(());
    }

    let uuid = Uuid::new_v4().to_string();
    let saved_image_path = if let Some(ref img) = attached_image {
        let rel = attachments::save_jpeg_atomic(&state.data_dir, &uuid, &img.jpeg_bytes)
            .map_err(|e| format!("保存现场截图失败：{e}"))?;
        Some(rel)
    } else {
        None
    };

    let llm_ready = has_llm_configured(&state.db);
    let settings = state.db.get_settings().ok();
    let auto_queue = llm_ready
        && settings
            .as_ref()
            .map(|s| {
                s.ai_generate_mode == AiGenerateMode::Auto
                    && state.db.count_analyses_today().unwrap_or(0) < s.daily_ai_limit as usize
            })
            .unwrap_or(true);
    let initial_status = if auto_queue { "queued" } else { "ready" };

    if let Err(err) = state.db.insert_beacon_with_image(
        &uuid,
        trimmed,
        &ctx,
        saved_image_path.as_deref(),
        initial_status,
    ) {
        if let Some(ref rel) = saved_image_path {
            attachments::remove_attachment_quietly(&state.data_dir, rel);
        }
        return Err(err.to_string());
    }

    if let Ok(mut shot) = state.capture_screenshot.lock() {
        shot.clear_all();
    }

    let payload_json = serde_json::json!({
        "context_source": ctx.source.as_db_str(),
        "has_image": saved_image_path.is_some(),
    })
    .to_string();
    let _ = state.db.record_telemetry(
        "capture_done",
        Some(capture_duration_ms),
        Some(&payload_json),
    );

    // 窗口隐藏交由前端播完收回气泡动效后调 finish_capture_hide(true)，避免动画被截断
    if auto_queue {
        state.queue_notify.notify_one();
    } else {
        reveal_gate::evaluate_and_emit(&app, &state.db);
    }
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn escape_to_ai(
    app: AppHandle,
    state: State<'_, AppState>,
    raw_input: String,
    capture_duration_ms: u64,
) -> Result<EscapeResult, String> {
    state.voice.abort_session();
    let ctx = state
        .current_capture
        .lock()
        .map_err(|_| "Capture state locked".to_string())?
        .clone();
    let attached_image = state
        .capture_screenshot
        .lock()
        .map_err(|_| "Screenshot state locked".to_string())?
        .attached
        .clone();
    let selection = ctx.selection_text();
    if raw_input.trim().is_empty() && selection.is_none() && attached_image.is_none() {
        return Err("请输入内容、附带选区或附带画面".to_string());
    }
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;

    let effective_input = if raw_input.trim().is_empty() && selection.is_none() {
        "（附带了当前画面截图，请在页面粘贴查看）"
    } else {
        raw_input.trim()
    };
    let result =
        escape_hatch::launch_escape_hatch(effective_input, selection, &settings.escape_target_url)
            .map_err(|e| e.to_string())?;

    let uuid = Uuid::new_v4().to_string();
    let saved_image_path = attached_image.as_ref().and_then(|img| {
        attachments::save_jpeg_atomic(&state.data_dir, &uuid, &img.jpeg_bytes).ok()
    });
    let _ = state.db.insert_beacon_with_image(
        &uuid,
        raw_input.trim(),
        &ctx,
        saved_image_path.as_deref(),
        "escalated",
    );
    if let Ok(mut shot) = state.capture_screenshot.lock() {
        shot.clear_all();
    }
    let _ = state
        .db
        .record_telemetry("capture_escape", Some(capture_duration_ms), None);
    let _ = app.emit("beacon:data-changed", ());

    Ok(result)
}

#[tauri::command]
pub fn cancel_capture(app: AppHandle, state: State<'_, AppState>) {
    state.voice.abort_session();
    if let Ok(mut shot) = state.capture_screenshot.lock() {
        shot.clear_all();
    }
    hide_capture_and_restore_focus(&app, false, true);
}

#[tauri::command]
pub fn finish_capture_hide(
    app: AppHandle,
    state: State<'_, AppState>,
    flash_edge: bool,
    restore_focus: Option<bool>,
    keep_image_draft: Option<bool>,
) {
    state.voice.abort_session();
    if let Ok(mut shot) = state.capture_screenshot.lock() {
        if keep_image_draft.unwrap_or(false) {
            shot.staged_window = None;
        } else {
            shot.clear_all();
        }
    }
    hide_capture_and_restore_focus(&app, flash_edge, restore_focus.unwrap_or(true));
}

#[tauri::command]
pub fn open_capture_from_edge(app: AppHandle, state: State<'_, AppState>) {
    crate::trigger_capture(&app, &state);
}

/// 按卡片目标高度顶部锚定单向扩缩 `beacon-capture` 窗口，避免双向重定位引起 WebView2 跨帧闪跳。
#[tauri::command]
pub fn resize_capture_window(app: AppHandle, card_height: f64) {
    let Some(win) = app.get_webview_window("beacon-capture") else {
        return;
    };
    let Some(work) = window_chrome::primary_work_area_px() else {
        return;
    };
    let Some(rect) = window_chrome::get_window_rect_px(&win) else {
        return;
    };

    let scale = win.scale_factor().unwrap_or(1.0);
    let clamped_card_h = card_height.clamp(84.0, 460.0);
    let target_h = ((clamped_card_h + crate::CAPTURE_PAD_TOP + crate::CAPTURE_PAD_BOTTOM) * scale)
        .round() as i32;
    if (target_h - rect.height).abs() <= 1 {
        return;
    }

    // 锁死窗口顶边 rect.y 仅向下生长，仅在将超出屏幕底边时做最小向上避让
    let max_y = (work.bottom - target_h).max(work.top);
    let next_y = rect.y.clamp(work.top, max_y);
    let _ = window_chrome::set_window_pos_px(&win, rect.x, next_y, Some((rect.width, target_h)));
}

#[tauri::command]
pub fn begin_edge_drag(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let Some(win) = app.get_webview_window("beacon-edge") else {
        return Ok(());
    };
    let Some((cx, cy)) = window_chrome::get_cursor_pos_px() else {
        return Ok(());
    };
    let Some(rect) = window_chrome::get_window_rect_px(&win) else {
        return Ok(());
    };

    EDGE_DRAGGING.store(true, Ordering::Release);
    if let Ok(mut guard) = state.drag_state.lock() {
        guard.edge = DragSession {
            active: true,
            start_cursor_x: cx,
            start_cursor_y: cy,
            start_win_x: rect.x,
            start_win_y: rect.y,
            win_w: rect.width,
            win_h: rect.height,
        };
    }
    Ok(())
}

#[tauri::command]
pub fn update_edge_drag(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let session = state
        .drag_state
        .lock()
        .map_err(|_| "Drag state locked".to_string())?
        .edge;
    if !session.active {
        return Ok(());
    }
    let Some(win) = app.get_webview_window("beacon-edge") else {
        return Ok(());
    };
    let Some(work) = window_chrome::primary_work_area_px() else {
        return Ok(());
    };
    let Some((_, cy)) = window_chrome::get_cursor_pos_px() else {
        return Ok(());
    };

    let dy = cy - session.start_cursor_y;
    let min_center_y = work.top + (work.height() as f64 * 0.12).round() as i32;
    let max_center_y = work.top + (work.height() as f64 * 0.88).round() as i32;
    let raw_center_y = session.start_win_y + dy + session.win_h / 2;
    let clamped_center_y = raw_center_y.clamp(min_center_y, max_center_y);
    let next_y = (clamped_center_y - session.win_h / 2)
        .clamp(work.top, (work.bottom - session.win_h).max(work.top));
    let next_x = work.right - session.win_w;

    let _ = window_chrome::set_window_pos_px(&win, next_x, next_y, None);

    let ratio = (clamped_center_y - work.top) as f64 / work.height() as f64;
    edge_probe::set_edge_anchor_y_ratio(ratio);
    Ok(())
}

#[tauri::command]
pub fn end_edge_drag(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if let Ok(mut guard) = state.drag_state.lock() {
        guard.edge.active = false;
    }

    if let (Some(win), Some(work)) = (
        app.get_webview_window("beacon-edge"),
        window_chrome::primary_work_area_px(),
    ) {
        if let Some(rect) = window_chrome::get_window_rect_px(&win) {
            let center_y = rect.y + rect.height / 2;
            let ratio = (center_y - work.top) as f64 / work.height() as f64;
            persist_edge_anchor_ratio(&state.db, ratio);
        }
    }

    EDGE_DRAGGING.store(false, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn begin_capture_drag(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let Some(win) = app.get_webview_window("beacon-capture") else {
        return Ok(());
    };
    let Some((cx, cy)) = window_chrome::get_cursor_pos_px() else {
        return Ok(());
    };
    let Some(rect) = window_chrome::get_window_rect_px(&win) else {
        return Ok(());
    };

    if let Ok(mut guard) = state.drag_state.lock() {
        guard.capture = DragSession {
            active: true,
            start_cursor_x: cx,
            start_cursor_y: cy,
            start_win_x: rect.x,
            start_win_y: rect.y,
            win_w: rect.width,
            win_h: rect.height,
        };
    }
    Ok(())
}

#[tauri::command]
pub fn update_capture_drag(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CaptureDragState, String> {
    let session = state
        .drag_state
        .lock()
        .map_err(|_| "Drag state locked".to_string())?
        .capture;
    if !session.active {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    }
    let Some(win) = app.get_webview_window("beacon-capture") else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };
    let Some(work) = window_chrome::primary_work_area_px() else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };
    let Some((cx, cy)) = window_chrome::get_cursor_pos_px() else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };

    let scale = win.scale_factor().unwrap_or(1.0);
    let pad_l = (CAPTURE_PAD_LEFT * scale).round() as i32;
    let pad_r = (CAPTURE_PAD_RIGHT * scale).round() as i32;
    let pad_t = (crate::CAPTURE_PAD_TOP * scale).round() as i32;
    let pad_b = (crate::CAPTURE_PAD_BOTTOM * scale).round() as i32;
    let margin = (8.0 * scale).round() as i32;

    let min_x = work.left - pad_l + margin;
    let max_x = work.right - session.win_w + (pad_r / 2);
    let min_y = work.top - pad_t + margin;
    let max_y = work.bottom - session.win_h + pad_b - margin;

    let next_x =
        (session.start_win_x + (cx - session.start_cursor_x)).clamp(min_x, max_x.max(min_x));
    let next_y =
        (session.start_win_y + (cy - session.start_cursor_y)).clamp(min_y, max_y.max(min_y));

    let _ = window_chrome::set_window_pos_px(&win, next_x, next_y, None);

    let snap_px = (CAPTURE_SNAP_THRESHOLD_LOGICAL * scale).round() as i32;
    let docked_x = work.right - session.win_w;
    let docked_to_edge = (next_x - docked_x).abs() <= snap_px;

    Ok(CaptureDragState { docked_to_edge })
}

#[tauri::command]
pub fn end_capture_drag(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CaptureDragState, String> {
    if let Ok(mut guard) = state.drag_state.lock() {
        guard.capture.active = false;
    }

    let Some(win) = app.get_webview_window("beacon-capture") else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };
    let Some(work) = window_chrome::primary_work_area_px() else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };
    let Some(rect) = window_chrome::get_window_rect_px(&win) else {
        return Ok(CaptureDragState {
            docked_to_edge: true,
        });
    };

    let scale = win.scale_factor().unwrap_or(1.0);
    let snap_px = (CAPTURE_SNAP_THRESHOLD_LOGICAL * scale).round() as i32;
    let docked_x = work.right - rect.width;
    let docked_to_edge = (rect.x - docked_x).abs() <= snap_px;

    if docked_to_edge {
        // 磁吸回标准右缘位置，并同步更新右侧收起小块的停靠高度
        let clamped_y = rect
            .y
            .clamp(work.top, (work.bottom - rect.height).max(work.top));
        let _ = window_chrome::set_window_pos_px(&win, docked_x, clamped_y, None);

        let card_center_offset =
            ((crate::CAPTURE_PAD_TOP + crate::CAPTURE_DEFAULT_CARD_H / 2.0) * scale).round() as i32;
        let card_center_y = clamped_y + card_center_offset;
        let ratio = (card_center_y - work.top) as f64 / work.height() as f64;
        persist_edge_anchor_ratio(&state.db, ratio);
        crate::position_edge_window(&app);
    }

    Ok(CaptureDragState { docked_to_edge })
}

#[tauri::command]
pub fn get_edge_state(state: State<'_, AppState>) -> Result<EdgeStatePayload, String> {
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;
    Ok(reveal_gate::compute_edge_state(&state.db, &settings))
}

fn bring_window_to_front(win: &tauri::WebviewWindow) {
    let was_minimized = win.is_minimized().unwrap_or(false);
    #[cfg(windows)]
    if let Ok(raw_hwnd) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
        };
        let hwnd = HWND(raw_hwnd.0);
        unsafe {
            let _ = ShowWindow(hwnd, if was_minimized { SW_RESTORE } else { SW_SHOW });
            let _ = SetForegroundWindow(hwnd);
        }
    }
    if was_minimized {
        let _ = win.unminimize();
    }
    let _ = win.show();
    let _ = win.set_focus();
}

pub fn open_or_focus_review(app: &AppHandle, tab: ReviewTab) {
    if let Some(existing) = app.get_webview_window("beacon-review") {
        bring_window_to_front(&existing);
        let _ = existing.emit("beacon:review-tab", tab);
        return;
    }

    // 关键：Windows WebView2 严禁在主线程回调（同步 command / 托盘回调 / run_on_main_thread）中
    // 直接调用 WebviewWindowBuilder::build()，否则会引发主线程消息泵重入死锁导致窗口永久空白。
    // 统一派发至异步工作线程执行构建，避免任何路径触发死锁。
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(existing) = app_handle.get_webview_window("beacon-review") {
            bring_window_to_front(&existing);
            let _ = existing.emit("beacon:review-tab", tab);
            return;
        }

        let theme = app_handle
            .state::<AppState>()
            .db
            .get_settings()
            .map_or(ThemeMode::System, |settings| settings.theme);
        let (theme_param, dark) = match theme {
            ThemeMode::Light => ("light", false),
            ThemeMode::Dark => ("dark", true),
            ThemeMode::System => (
                "system",
                app_handle
                    .get_webview_window("beacon-edge")
                    .and_then(|window| window.theme().ok())
                    == Some(Theme::Dark),
            ),
        };
        // Match --bg-canvas while WebView2 is loading the frontend.
        let canvas = if dark {
            Color(26, 27, 30, 255)
        } else {
            Color(250, 248, 244, 255)
        };
        let url = format!(
            "index.html?window=review&tab={}&theme={theme_param}",
            tab.as_str()
        );
        match WebviewWindowBuilder::new(&app_handle, "beacon-review", WebviewUrl::App(url.into()))
            .title("QueryBeacon")
            .inner_size(980.0, 640.0)
            .min_inner_size(720.0, 520.0)
            .decorations(false)
            .background_color(canvas)
            .shadow(true)
            .visible(true)
            .focused(true)
            .resizable(true)
            .maximizable(true)
            .minimizable(true)
            .disable_drag_drop_handler()
            .center()
            .build()
        {
            Ok(win) => {
                let win_for_events = win.clone();
                let last_maximized = Arc::new(AtomicBool::new(win.is_maximized().unwrap_or(false)));
                win.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Resized(_)) {
                        if let Ok(maximized) = win_for_events.is_maximized() {
                            if last_maximized.swap(maximized, Ordering::AcqRel) != maximized {
                                let _ = win_for_events.emit("beacon:review-maximized", maximized);
                            }
                        }
                    }
                });
                bring_window_to_front(&win);
            }
            Err(e) => {
                tracing::error!("Failed to build beacon-review window: {e}");
            }
        }
    });
}

#[tauri::command]
pub fn trigger_capture_test(app: AppHandle, state: State<'_, AppState>) {
    crate::trigger_capture(&app, &state);
}

#[tauri::command]
pub async fn open_review_window(
    app: AppHandle,
    state: State<'_, AppState>,
    initial_tab: Option<ReviewTab>,
) -> Result<(), String> {
    let tab = match initial_tab {
        Some(t) => t,
        None => {
            let ready = state.db.count_ready_beacons().unwrap_or(0);
            if ready > 0 {
                ReviewTab::Review
            } else {
                ReviewTab::Records
            }
        }
    };
    open_or_focus_review(&app, tab);
    Ok(())
}

#[tauri::command]
pub fn close_review_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("beacon-review") {
        let _ = win.close();
    }
    focus::restore_prev_hwnd();
}

#[tauri::command]
pub fn minimize_review_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("beacon-review") {
        win.minimize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn toggle_maximize_review_window(app: AppHandle) -> Result<bool, String> {
    let Some(win) = app.get_webview_window("beacon-review") else {
        return Ok(false);
    };
    let maximized = win.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        win.unmaximize().map_err(|e| e.to_string())?;
    } else {
        win.maximize().map_err(|e| e.to_string())?;
    }
    let next = win.is_maximized().unwrap_or(!maximized);
    let _ = win.emit("beacon:review-maximized", next);
    Ok(next)
}

#[tauri::command]
pub fn is_review_window_maximized(app: AppHandle) -> Result<bool, String> {
    let Some(win) = app.get_webview_window("beacon-review") else {
        return Ok(false);
    };
    win.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_ready_beacons(state: State<'_, AppState>) -> Result<Vec<ReviewCardItem>, String> {
    state.db.list_ready_cards().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_beacon_text(
    state: State<'_, AppState>,
    beacon_id: i64,
    raw_input: String,
) -> Result<String, String> {
    let text = raw_input.trim();
    if text.is_empty() {
        return Err("记录正文不能为空".into());
    }
    state
        .db
        .update_beacon_text(beacon_id, text)
        .map_err(|e| e.to_string())?;
    Ok(text.to_string())
}

#[tauri::command]
pub fn save_user_note(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
    user_note: String,
) -> Result<Option<String>, String> {
    let saved = state
        .db
        .update_user_note(beacon_id, &user_note)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:data-changed", ());
    Ok(saved)
}

#[tauri::command]
pub fn save_beacon_tags(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
    tags: Vec<String>,
) -> Result<Vec<String>, String> {
    let saved = state
        .db
        .update_beacon_tags(beacon_id, &tags)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:data-changed", ());
    Ok(saved)
}

#[tauri::command]
pub fn reanalyze_beacon_with_hint(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
    hint: String,
) -> Result<(), String> {
    state
        .db
        .queue_reanalyze_with_hint(beacon_id, &hint)
        .map_err(|e| e.to_string())?;
    state.queue_notify.notify_one();
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn mark_beacon_viewed(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<bool, String> {
    let changed = state
        .db
        .mark_beacon_viewed(beacon_id)
        .map_err(|e| e.to_string())?;
    if changed {
        reveal_gate::evaluate_and_emit(&app, &state.db);
        let _ = app.emit("beacon:data-changed", ());
    }
    Ok(changed)
}

#[tauri::command]
pub fn create_blank_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    raw_input: String,
    user_note: Option<String>,
) -> Result<ReviewCardItem, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("草稿正文不能为空".into());
    }
    let uuid = Uuid::new_v4().to_string();
    let id = state
        .db
        .create_blank_draft(&uuid, trimmed, user_note.as_deref())
        .map_err(|e| e.to_string())?;
    let card = state
        .db
        .get_ready_card_by_id(id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(card)
}

#[tauri::command]
pub fn list_all_records(state: State<'_, AppState>) -> Result<Vec<BeaconRecordItem>, String> {
    state.db.list_all_records().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_trashed_records(state: State<'_, AppState>) -> Result<Vec<BeaconRecordItem>, String> {
    state.db.list_trashed_records().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_drawer_groups(state: State<'_, AppState>) -> Result<Vec<DrawerGroupItem>, String> {
    state.db.list_drawer_groups().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_drawer_unfiled_sort_order(state: State<'_, AppState>) -> Result<Option<i64>, String> {
    state
        .db
        .get_drawer_unfiled_sort_order()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_drawer_group(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    palette: Option<String>,
    beacon_ids: Vec<i64>,
) -> Result<DrawerGroupItem, String> {
    let created = state
        .db
        .create_drawer_group(&name, palette.as_deref(), &beacon_ids)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(created)
}

#[tauri::command]
pub fn rename_drawer_group(
    app: AppHandle,
    state: State<'_, AppState>,
    group_id: i64,
    name: String,
) -> Result<DrawerGroupItem, String> {
    let updated = state
        .db
        .rename_drawer_group(group_id, &name)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:data-changed", ());
    Ok(updated)
}

#[tauri::command]
pub fn delete_drawer_group(
    app: AppHandle,
    state: State<'_, AppState>,
    group_id: i64,
) -> Result<(), String> {
    state
        .db
        .delete_drawer_group(group_id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn move_beacon_to_group(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
    group_id: Option<i64>,
) -> Result<(), String> {
    state
        .db
        .move_beacon_to_group(beacon_id, group_id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn move_beacon_to_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    state
        .db
        .move_beacon_to_draft(beacon_id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn reorder_drawer_groups(
    app: AppHandle,
    state: State<'_, AppState>,
    group_ids: Vec<Option<i64>>,
) -> Result<(), String> {
    state
        .db
        .reorder_drawer_groups(&group_ids)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn trash_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    state
        .db
        .trash_beacon(beacon_id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn undo_trash_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    let queued = state
        .db
        .undo_trash_beacon(beacon_id)
        .map_err(|e| e.to_string())?;
    if queued {
        state.queue_notify.notify_one();
    }
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn restore_from_trash(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    state
        .db
        .restore_from_trash(beacon_id)
        .map_err(|e| e.to_string())?;
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn permanently_delete_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    if let Some(rel) = state
        .db
        .permanently_delete_beacon(beacon_id)
        .map_err(|e| e.to_string())?
    {
        attachments::remove_attachment_quietly(&state.data_dir, &rel);
    }
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn empty_trash(app: AppHandle, state: State<'_, AppState>) -> Result<usize, String> {
    let (removed, image_paths) = state.db.empty_trash().map_err(|e| e.to_string())?;
    for rel in image_paths {
        attachments::remove_attachment_quietly(&state.data_dir, &rel);
    }
    if removed > 0 {
        reveal_gate::evaluate_and_emit(&app, &state.db);
        let _ = app.emit("beacon:data-changed", ());
    }
    Ok(removed)
}

#[tauri::command]
pub fn review_export_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<ExportResult, String> {
    let card = state
        .db
        .get_ready_card_by_id(beacon_id)
        .map_err(|e| e.to_string())?;
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;

    let exporter = MarkdownExporter::with_data_dir(state.data_dir.clone());
    let file_path = exporter
        .export_card(
            &card,
            &PathBuf::from(&settings.export_dir),
            settings.export_mode,
        )
        .map_err(|e| e.to_string())?;
    let file_path_str = file_path.to_string_lossy().into_owned();

    state
        .db
        .mark_exported(beacon_id, Some(&file_path_str))
        .map_err(|e| e.to_string())?;
    let _ = state
        .db
        .record_telemetry("review_action", None, Some(r#"{"action":"exported"}"#));
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());

    Ok(ExportResult {
        file_path: file_path_str,
    })
}

#[tauri::command]
pub fn review_archive_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
    reason: DiscardReason,
) -> Result<(), String> {
    state
        .db
        .mark_archived(beacon_id, reason)
        .map_err(|e| e.to_string())?;
    let payload_json = serde_json::json!({
        "action": "archived",
        "discard_reason": reason.as_db_str()
    })
    .to_string();
    let _ = state
        .db
        .record_telemetry("review_action", None, Some(&payload_json));
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn restore_beacon_to_ready(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<String, String> {
    let status = state
        .db
        .restore_beacon_to_ready(beacon_id)
        .map_err(|e| e.to_string())?;
    state.queue_notify.notify_one();
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(status)
}

#[tauri::command]
pub fn retry_single_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    state
        .db
        .retry_single_beacon(beacon_id)
        .map_err(|e| e.to_string())?;
    state.queue_notify.notify_one();
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn delete_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<u64, String> {
    let (deadline, superseded_image) = state
        .db
        .delete_beacon(beacon_id)
        .map_err(|e| e.to_string())?;
    if let Some(rel) = superseded_image {
        attachments::remove_attachment_quietly(&state.data_dir, &rel);
    }
    let db = Arc::clone(&state.db);
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(deadline.into()).await;
        if let Some(rel) = db.discard_delete_undo(deadline) {
            attachments::remove_attachment_quietly(&data_dir, &rel);
        }
    });
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(deadline
        .saturating_duration_since(std::time::Instant::now())
        .as_millis() as u64)
}

#[tauri::command]
pub fn undo_delete_beacon(
    app: AppHandle,
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<(), String> {
    let queued = state
        .db
        .undo_delete_beacon(beacon_id)
        .map_err(|e| e.to_string())?;
    if queued {
        state.queue_notify.notify_one();
    }
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn escape_record_to_ai(
    state: State<'_, AppState>,
    beacon_id: i64,
) -> Result<EscapeResult, String> {
    let rec = state
        .db
        .get_record_by_id(beacon_id)
        .map_err(|e| e.to_string())?;
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;

    let selection = if rec.context_source == ContextSource::L1Selection.as_db_str() {
        rec.context_text.as_deref()
    } else {
        None
    };

    let mut prompt_question = rec
        .restored_question
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| rec.raw_input.clone());
    if let Some(note) = rec
        .user_note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        prompt_question.push_str(&format!("\n\n我目前的想法与判断：{note}"));
    }
    if let Some(hook) = rec
        .hook_sentence
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        prompt_question.push_str(&format!("\n\n（已有初步线索供参考：{hook}）"));
    }

    escape_hatch::launch_escape_hatch(&prompt_question, selection, &settings.escape_target_url)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_external_anchor(target: String) -> Result<(), String> {
    escape_hatch::open_external_target(&target).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_export_directory(state: State<'_, AppState>) -> Result<String, String> {
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;
    let dir = settings.export_dir.trim().to_string();
    if dir.is_empty() {
        return Err("导出目录为空，请先填写保存路径".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建导出目录：{e}"))?;
    escape_hatch::open_external_target(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[tauri::command]
pub fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    escape_hatch::write_clipboard_unicode(&text).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn test_llm_connection(
    base_url: String,
    model: String,
    api_key_override: Option<String>,
) -> Result<LlmTestResult, String> {
    let trimmed_url = base_url.trim().to_string();
    let trimmed_model = model.trim().to_string();
    if trimmed_url.is_empty() || trimmed_model.is_empty() {
        return Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: "请先填写接口地址（Base URL）与模型名称".to_string(),
        });
    }

    let override_key = api_key_override
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());

    let api_key = match override_key {
        Some(k) => k,
        None => match credentials::load_api_key() {
            Ok(Some(k)) => k,
            Ok(None) if is_local_endpoint(&trimmed_url) => String::new(),
            Ok(None) => {
                return Ok(LlmTestResult {
                    ok: false,
                    latency_ms: 0,
                    message: "尚未配置 API Key，请先输入后再测试".to_string(),
                });
            }
            Err(err) => {
                return Ok(LlmTestResult {
                    ok: false,
                    latency_ms: 0,
                    message: format!("读取系统凭据库失败：{err}"),
                });
            }
        },
    };

    let client = LlmClient::new().map_err(|e| e.to_string())?;
    match client
        .test_connection(&trimmed_url, &api_key, &trimmed_model)
        .await
    {
        Ok(latency_ms) => Ok(LlmTestResult {
            ok: true,
            latency_ms,
            message: format!("连接成功（耗时 {latency_ms} ms），模型可正常推演"),
        }),
        Err(LlmError::ApiStatus(401 | 403)) => Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: "鉴权失败（401/403）：请检查 API Key 是否有效或有对应模型权限".to_string(),
        }),
        Err(LlmError::ApiStatus(404)) => Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: "接口或模型不存在（404）：请核对 Base URL（通常以 /v1 结尾）和模型名称"
                .to_string(),
        }),
        Err(LlmError::ApiStatus(code)) => Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: format!("服务返回异常状态码 {code}，请稍后重试或检查账户额度"),
        }),
        Err(err) => Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: format!("连接失败：{err}"),
        }),
    }
}

#[tauri::command]
pub fn get_telemetry_summary(state: State<'_, AppState>) -> Result<TelemetrySummary, String> {
    state.db.get_telemetry_summary().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn retry_failed_beacons(app: AppHandle, state: State<'_, AppState>) -> Result<usize, String> {
    let count = state.db.retry_failed_beacons().map_err(|e| e.to_string())?;
    if count > 0 {
        state.queue_notify.notify_one();
        let _ = app.emit("beacon:data-changed", ());
    }
    Ok(count)
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<AppSettings, String> {
    state.db.get_settings().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: AppSettings,
) -> Result<(), String> {
    if !(1..=24).contains(&settings.reveal_delay_hours) {
        return Err("记录后的提醒延迟须为 1–24 小时".to_string());
    }
    if !(1..=500).contains(&settings.daily_ai_limit) {
        return Err("每日自动整理上限须为 1–500 条".to_string());
    }
    // 保留用户通过托盘右键或拖拽停靠小块调整的最新状态，避免被设置页旧快照覆盖
    settings.edge_anchor_y_ratio = edge_probe::get_edge_anchor_y_ratio();
    settings.edge_hidden = edge_probe::EDGE_HIDDEN.load(Ordering::Acquire);
    state
        .db
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;
    CAPTURE_PAUSED.store(settings.capture_paused, Ordering::Release);
    state.queue_notify.notify_one();
    reveal_gate::evaluate_and_emit(&app, &state.db);
    let voice_configured = credentials::get_voice_credential_status(&settings.voice_app_id)
        .map(|s| s.configured)
        .unwrap_or(false);
    let _ = app.emit("beacon:theme-changed", settings.theme);
    let _ = app.emit("beacon:voice-config-changed", voice_configured);
    let _ = app.emit("beacon:data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn get_api_key_status() -> Result<ApiKeyStatus, String> {
    credentials::get_api_key_status().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_api_key(
    app: AppHandle,
    state: State<'_, AppState>,
    api_key: String,
) -> Result<ApiKeyStatus, String> {
    let status = credentials::save_api_key(&api_key).map_err(|e| e.to_string())?;
    state.queue_notify.notify_one();
    let _ = app.emit("beacon:data-changed", ());
    Ok(status)
}

#[tauri::command]
pub fn delete_api_key(app: AppHandle, state: State<'_, AppState>) -> Result<ApiKeyStatus, String> {
    let status = credentials::delete_api_key().map_err(|e| e.to_string())?;
    state.queue_notify.notify_one();
    let _ = app.emit("beacon:data-changed", ());
    Ok(status)
}

#[tauri::command]
pub fn get_voice_credential_status(
    state: State<'_, AppState>,
) -> Result<VoiceCredentialStatus, String> {
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;
    credentials::get_voice_credential_status(&settings.voice_app_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_voice_credentials(
    app: AppHandle,
    state: State<'_, AppState>,
    app_id: String,
    api_key: Option<String>,
    api_secret: Option<String>,
) -> Result<VoiceCredentialStatus, String> {
    let trimmed_app_id = app_id.trim().to_string();
    let mut settings = state.db.get_settings().map_err(|e| e.to_string())?;
    settings.voice_app_id = trimmed_app_id.clone();
    state
        .db
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;

    let status = credentials::save_voice_credentials(
        &trimmed_app_id,
        api_key.as_deref(),
        api_secret.as_deref(),
    )
    .map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:voice-config-changed", status.configured);
    Ok(status)
}

#[tauri::command]
pub fn delete_voice_credentials(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<VoiceCredentialStatus, String> {
    state.voice.abort_session();
    if let Ok(mut settings) = state.db.get_settings() {
        settings.voice_app_id.clear();
        let _ = state.db.save_settings(&settings);
    }
    let status = credentials::delete_voice_credentials().map_err(|e| e.to_string())?;
    let _ = app.emit("beacon:voice-config-changed", false);
    Ok(status)
}

#[tauri::command]
pub async fn test_voice_connection(
    app_id: String,
    api_key_override: Option<String>,
    api_secret_override: Option<String>,
) -> Result<LlmTestResult, String> {
    let trimmed_app_id = app_id.trim().to_string();
    let (saved_key, saved_secret) =
        credentials::load_voice_credentials().map_err(|e| format!("读取系统凭据库失败：{e}"))?;

    let api_key = api_key_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(saved_key)
        .unwrap_or_default();
    let api_secret = api_secret_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(saved_secret)
        .unwrap_or_default();

    if trimmed_app_id.is_empty() || api_key.is_empty() || api_secret.is_empty() {
        return Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message: "请先填写 APPID、APIKey 与 APISecret".to_string(),
        });
    }

    let creds = xfyun::XfyunCredentials {
        app_id: trimmed_app_id,
        api_key,
        api_secret,
    };

    match xfyun::test_connection(&creds).await {
        Ok(latency_ms) => Ok(LlmTestResult {
            ok: true,
            latency_ms,
            message: format!("连接正常（{latency_ms} ms）"),
        }),
        Err(message) => Ok(LlmTestResult {
            ok: false,
            latency_ms: 0,
            message,
        }),
    }
}

#[tauri::command]
pub fn start_voice_input(app: AppHandle, state: State<'_, AppState>) -> Result<u64, String> {
    let settings = state.db.get_settings().map_err(|e| e.to_string())?;
    let app_id = settings.voice_app_id.trim().to_string();
    let (api_key, api_secret) =
        credentials::load_voice_credentials().map_err(|e| format!("读取语音密钥失败：{e}"))?;

    let (Some(api_key), Some(api_secret)) = (api_key, api_secret) else {
        return Err("请先在设置中配置语音密钥".to_string());
    };
    if app_id.is_empty() {
        return Err("请先在设置中配置语音 APPID".to_string());
    }

    state.voice.start_session(
        app,
        xfyun::XfyunCredentials {
            app_id,
            api_key,
            api_secret,
        },
    )
}

#[tauri::command]
pub fn stop_voice_input(state: State<'_, AppState>, abort: Option<bool>) {
    if abort.unwrap_or(false) {
        state.voice.abort_session();
    } else {
        state.voice.stop_session();
    }
}

#[tauri::command]
pub fn splash_ready(app: AppHandle) {
    crate::reveal_splash_window(&app);
}

#[tauri::command]
pub fn finish_splash(app: AppHandle) {
    crate::complete_splash_handoff(&app);
}

#[tauri::command]
pub fn edge_dock_prepared() -> bool {
    crate::mark_edge_dock_prepared()
}
