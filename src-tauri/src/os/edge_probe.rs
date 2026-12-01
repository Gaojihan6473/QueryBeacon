use crate::engine::reveal_gate::EDGE_REVEALED;
use crate::os::window_chrome;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::time::Duration;

/// 停靠小块垂直中心在工作区高度中的千分比位置（默认 500 = 50%，合法范围 120..=880）。
static EDGE_ANCHOR_Y_PERMILLE: AtomicU32 = AtomicU32::new(500);
/// 用户正在上下拖动右侧停靠小块时置 true，保持交互开启。
pub static EDGE_DRAGGING: AtomicBool = AtomicBool::new(false);
/// 气泡输入窗当前展开时置 true，暂停边缘悬停探测。
pub static CAPTURE_OPEN: AtomicBool = AtomicBool::new(false);
/// 用户通过托盘右键隐藏右缘停靠信标时置 true，暂停边缘热区唤醒（不影响键盘双击唤起）。
pub static EDGE_HIDDEN: AtomicBool = AtomicBool::new(false);

pub fn clamp_anchor_ratio(ratio: f64) -> f64 {
    if ratio.is_finite() {
        ratio.clamp(0.12, 0.88)
    } else {
        0.50
    }
}

pub fn set_edge_anchor_y_ratio(ratio: f64) {
    let clamped = clamp_anchor_ratio(ratio);
    let permille = (clamped * 1000.0).round() as u32;
    EDGE_ANCHOR_Y_PERMILLE.store(permille.clamp(120, 880), Ordering::Release);
}

pub fn get_edge_anchor_y_ratio() -> f64 {
    EDGE_ANCHOR_Y_PERMILLE.load(Ordering::Acquire) as f64 / 1000.0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeProbeEvent {
    HoverChanged(bool),
}

/// 25Hz 低频轮询光标坐标（严禁 WH_MOUSE_LL）：
/// 仅围绕动态 `anchor_y` 探测右侧停靠小块悬停，按需切换穿透态以支持点击展开、
/// 上下拖动与开灯提示胶囊交互；鼠标悬停绝不自动展开输入窗。
#[cfg(windows)]
pub fn spawn_edge_probe(tx: SyncSender<EdgeProbeEvent>) {
    std::thread::Builder::new()
        .name("qb-edge-probe".to_string())
        .spawn(move || {
            let mut hovered = false;

            loop {
                std::thread::sleep(Duration::from_millis(40));

                let Some(work) = window_chrome::primary_work_area_px() else {
                    continue;
                };
                let Some((px, py)) = window_chrome::get_cursor_pos_px() else {
                    continue;
                };

                // 展开态或用户手动隐藏右缘信标期间不拦截鼠标，也不维持停靠小块悬停
                if CAPTURE_OPEN.load(Ordering::Acquire) || EDGE_HIDDEN.load(Ordering::Acquire) {
                    if hovered {
                        hovered = false;
                        let _ = tx.try_send(EdgeProbeEvent::HoverChanged(false));
                    }
                    continue;
                }

                // 拖动右侧小块期间保持交互态
                if EDGE_DRAGGING.load(Ordering::Acquire) {
                    if !hovered {
                        hovered = true;
                        let _ = tx.try_send(EdgeProbeEvent::HoverChanged(true));
                    }
                    continue;
                }

                let ratio = get_edge_anchor_y_ratio();
                let anchor_y = work.top + (work.height() as f64 * ratio).round() as i32;
                let half_tab_h = 46;
                let in_tab_y = py >= anchor_y - half_tab_h && py <= anchor_y + half_tab_h;

                // 鼠标移近右侧停靠耳片即激活悬停交互，支持点击展开或上下拖动（绝不自动展开）
                let is_revealed = EDGE_REVEALED.load(Ordering::Acquire);
                let enter_width = if is_revealed { 38 } else { 30 };
                let in_tab_enter =
                    px >= work.right - enter_width && px <= work.right + 4 && in_tab_y;
                // 静默悬停完整抽出 Q 徽章宽 42px，保持热区包覆防抖；开灯待阅时同步包覆左侧待阅胶囊
                let bubble_left = if is_revealed {
                    work.right - 240
                } else {
                    work.right - 50
                };
                let in_keep_hover = px >= bubble_left
                    && px <= work.right + 4
                    && py >= anchor_y - (half_tab_h + 18)
                    && py <= anchor_y + (half_tab_h + 18);

                if !hovered && in_tab_enter {
                    hovered = true;
                    let _ = tx.try_send(EdgeProbeEvent::HoverChanged(true));
                } else if hovered && !in_keep_hover {
                    hovered = false;
                    let _ = tx.try_send(EdgeProbeEvent::HoverChanged(false));
                }
            }
        })
        .ok();
}

#[cfg(not(windows))]
pub fn spawn_edge_probe(_tx: SyncSender<EdgeProbeEvent>) {}
