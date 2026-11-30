use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::OnceLock;

pub static CAPTURE_PAUSED: AtomicBool = AtomicBool::new(false);

const DOUBLE_TAP_WINDOW_MS: i64 = 300;
const VK_RMENU_CODE: u32 = 0xA5;
static PHYSICAL_COPY_EPOCH: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
pub(super) fn physical_copy_epoch() -> u32 {
    PHYSICAL_COPY_EPOCH.load(Ordering::Relaxed)
}

/// 无锁原子状态机：仅在低级键盘钩子回调内执行，零 I/O、零内存分配。
pub struct DoubleTapState {
    rmenu_down: AtomicBool,
    other_key_pressed: AtomicBool,
    last_release_ms: AtomicI64,
}

impl DoubleTapState {
    pub const fn new() -> Self {
        Self {
            rmenu_down: AtomicBool::new(false),
            other_key_pressed: AtomicBool::new(false),
            last_release_ms: AtomicI64::new(0),
        }
    }

    pub fn process_key(&self, vk_code: u32, is_down: bool, is_up: bool, now_ms: i64) -> bool {
        if vk_code == VK_RMENU_CODE {
            if is_down {
                if !self.rmenu_down.swap(true, Ordering::AcqRel) {
                    self.other_key_pressed.store(false, Ordering::Release);
                }
                return false;
            }
            if is_up {
                let was_down = self.rmenu_down.swap(false, Ordering::AcqRel);
                let dirty = self.other_key_pressed.swap(false, Ordering::AcqRel);
                if !was_down || dirty {
                    self.last_release_ms.store(0, Ordering::Release);
                    return false;
                }
                let prev = self.last_release_ms.swap(now_ms, Ordering::AcqRel);
                if prev > 0 && (now_ms - prev) > 0 && (now_ms - prev) <= DOUBLE_TAP_WINDOW_MS {
                    self.last_release_ms.store(0, Ordering::Release);
                    return true;
                }
            }
            return false;
        }

        if is_down {
            self.other_key_pressed.store(true, Ordering::Release);
            self.last_release_ms.store(0, Ordering::Release);
        }
        false
    }
}

static HOOK_STATE: DoubleTapState = DoubleTapState::new();
static TRIGGER_TX: OnceLock<SyncSender<()>> = OnceLock::new();

#[cfg(windows)]
unsafe extern "system" fn ll_keyboard_proc(
    code: i32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Input::KeyboardAndMouse::VK_C;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, HHOOK, KBDLLHOOKSTRUCT, LLKHF_INJECTED, WM_KEYDOWN, WM_KEYUP,
        WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    if code >= 0 && !CAPTURE_PAUSED.load(Ordering::Acquire) {
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let msg = wparam.0 as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        if is_down && info.vkCode == u32::from(VK_C.0) && !info.flags.contains(LLKHF_INJECTED) {
            PHYSICAL_COPY_EPOCH.fetch_add(1, Ordering::Relaxed);
        }
        if HOOK_STATE.process_key(info.vkCode, is_down, is_up, info.time as i64) {
            if let Some(tx) = TRIGGER_TX.get() {
                let _ = tx.try_send(());
            }
        }
    }

    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}

#[cfg(windows)]
pub fn spawn_hotkey_listener(tx: SyncSender<()>) {
    let _ = TRIGGER_TX.set(tx);
    std::thread::Builder::new()
        .name("qb-hotkey".to_string())
        .spawn(|| unsafe {
            use windows::Win32::Foundation::{HINSTANCE, HWND};
            use windows::Win32::UI::WindowsAndMessaging::{
                GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, MSG, WH_KEYBOARD_LL,
            };

            let Ok(hook) = SetWindowsHookExW(
                WH_KEYBOARD_LL,
                Some(ll_keyboard_proc),
                HINSTANCE::default(),
                0,
            ) else {
                tracing::error!("Failed to install WH_KEYBOARD_LL hook");
                return;
            };

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {}
            let _ = UnhookWindowsHookEx(hook);
        })
        .ok();
}

#[cfg(not(windows))]
pub fn spawn_hotkey_listener(tx: SyncSender<()>) {
    let _ = TRIGGER_TX.set(tx);
}

#[cfg(test)]
mod tests {
    use super::{DoubleTapState, VK_RMENU_CODE};

    #[test]
    fn triggers_on_clean_double_tap_only() {
        let st = DoubleTapState::new();
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 100));
        assert!(!st.process_key(VK_RMENU_CODE, false, true, 160));
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 240));
        assert!(st.process_key(VK_RMENU_CODE, false, true, 310));
    }

    #[test]
    fn ignores_alt_combo_like_alt_tab() {
        let st = DoubleTapState::new();
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 100));
        assert!(!st.process_key(0x09, true, false, 120));
        assert!(!st.process_key(VK_RMENU_CODE, false, true, 160));
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 210));
        assert!(!st.process_key(VK_RMENU_CODE, false, true, 260));
    }

    #[test]
    fn ignores_slow_double_tap() {
        let st = DoubleTapState::new();
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 100));
        assert!(!st.process_key(VK_RMENU_CODE, false, true, 150));
        assert!(!st.process_key(VK_RMENU_CODE, true, false, 520));
        assert!(!st.process_key(VK_RMENU_CODE, false, true, 570));
    }
}
