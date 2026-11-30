use std::sync::atomic::{AtomicIsize, Ordering};

static PREV_HWND: AtomicIsize = AtomicIsize::new(0);

#[cfg(windows)]
pub fn capture_prev_hwnd() {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != GetCurrentProcessId() {
            PREV_HWND.store(hwnd.0 as isize, Ordering::Release);
        }
    }
}

#[cfg(not(windows))]
pub fn capture_prev_hwnd() {}

pub fn current_prev_hwnd_raw() -> isize {
    PREV_HWND.load(Ordering::Acquire)
}

/// 判断当前系统前台窗口是否属于 QueryBeacon 自身进程。
#[cfg(windows)]
pub fn is_foreground_current_process() -> bool {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid == GetCurrentProcessId()
    }
}

#[cfg(not(windows))]
pub fn is_foreground_current_process() -> bool {
    false
}

/// 判断指定窗口句柄是否为当前系统前台窗口。
#[cfg(windows)]
pub fn is_window_foreground(raw_hwnd: isize) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    if raw_hwnd == 0 {
        return false;
    }
    unsafe { GetForegroundWindow().0 as isize == raw_hwnd }
}

#[cfg(not(windows))]
pub fn is_window_foreground(_raw_hwnd: isize) -> bool {
    false
}

/// 判断记录的上一个外部窗口句柄是否仍然有效存活。
#[cfg(windows)]
pub fn is_valid_window_raw(raw_hwnd: isize) -> bool {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;

    if raw_hwnd == 0 {
        return false;
    }
    unsafe { IsWindow(HWND(raw_hwnd as *mut c_void)).as_bool() }
}

#[cfg(not(windows))]
pub fn is_valid_window_raw(_raw_hwnd: isize) -> bool {
    false
}

/// 若外部记录窗口已关闭，清零缓存避免后续误引用失效句柄。
pub fn clear_prev_hwnd_if_invalid() {
    let raw = PREV_HWND.load(Ordering::Acquire);
    if raw != 0 && !is_valid_window_raw(raw) {
        PREV_HWND.store(0, Ordering::Release);
    }
}

#[cfg(windows)]
pub fn restore_prev_hwnd() {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SetForegroundWindow,
    };

    let raw = PREV_HWND.load(Ordering::Acquire);
    if raw == 0 {
        return;
    }
    let target = HWND(raw as *mut c_void);

    unsafe {
        if !IsWindow(target).as_bool() {
            return;
        }
        if SetForegroundWindow(target).as_bool() {
            return;
        }
        let fg = GetForegroundWindow();
        let fg_tid = if fg.0.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg, None)
        };
        let cur_tid = GetCurrentThreadId();
        if fg_tid != 0 && fg_tid != cur_tid {
            let attached = AttachThreadInput(cur_tid, fg_tid, true).as_bool();
            let _ = SetForegroundWindow(target);
            if attached {
                let _ = AttachThreadInput(cur_tid, fg_tid, false);
            }
        }
    }
}

#[cfg(not(windows))]
pub fn restore_prev_hwnd() {}
