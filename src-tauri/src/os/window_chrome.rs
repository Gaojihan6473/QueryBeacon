use tauri::WebviewWindow;

#[derive(Debug, Clone, Copy)]
pub struct WorkAreaPx {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl WorkAreaPx {
    pub fn height(self) -> i32 {
        (self.bottom - self.top).max(1)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct WindowRectPx {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 剥离 Windows 11 DWM 给透明无边框窗口自动叠加的 1px 淡矩形系统边框与默认圆角裁切。
#[cfg(windows)]
pub fn strip_transparent_window_frame(win: &WebviewWindow) {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0);
        unsafe {
            let no_border = DWMWA_COLOR_NONE;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                (&no_border as *const u32).cast::<c_void>(),
                size_of::<u32>() as u32,
            );

            let corner_pref = DWMWCP_DONOTROUND.0 as u32;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&corner_pref as *const u32).cast::<c_void>(),
                size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn strip_transparent_window_frame(_win: &WebviewWindow) {}

/// 为边缘停靠耳片等辅助浮窗设置 `WS_EX_NOACTIVATE`，点击时不主动抢占外部应用焦点，
/// 保障「先划词 → 点右侧耳片」时原窗口选区与前台状态不被破坏。
#[cfg(windows)]
pub fn apply_no_activate_style(win: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_NOACTIVATE,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0);
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next_style = ex_style | (WS_EX_NOACTIVATE.0 as isize);
            if next_style != ex_style {
                let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_style);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

#[cfg(not(windows))]
pub fn apply_no_activate_style(_win: &WebviewWindow) {}

/// 获取主屏工作区物理像素范围（自动避开任务栏）。
#[cfg(windows)]
pub fn primary_work_area_px() -> Option<WorkAreaPx> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETWORKAREA, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };

    let mut rect = RECT::default();
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some((&mut rect as *mut RECT).cast::<c_void>()),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    if ok.is_ok() && rect.right > rect.left && rect.bottom > rect.top {
        Some(WorkAreaPx {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        })
    } else {
        None
    }
}

#[cfg(not(windows))]
pub fn primary_work_area_px() -> Option<WorkAreaPx> {
    None
}

#[cfg(windows)]
pub fn get_cursor_pos_px() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_ok() {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
pub fn get_cursor_pos_px() -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
pub fn get_window_rect_px(win: &WebviewWindow) -> Option<WindowRectPx> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let raw_hwnd = win.hwnd().ok()?;
    let hwnd = HWND(raw_hwnd.0);
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok() {
        Some(WindowRectPx {
            x: rect.left,
            y: rect.top,
            width: (rect.right - rect.left).max(1),
            height: (rect.bottom - rect.top).max(1),
        })
    } else {
        None
    }
}

#[cfg(not(windows))]
pub fn get_window_rect_px(_win: &WebviewWindow) -> Option<WindowRectPx> {
    None
}

/// 原子移动窗口（可选同时更新宽高），物理像素 1:1 零抖动、零 DPI 漂移、不触发 Aero Snap。
#[cfg(windows)]
pub fn set_window_pos_px(win: &WebviewWindow, x: i32, y: i32, size: Option<(i32, i32)>) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let Ok(raw_hwnd) = win.hwnd() else {
        return false;
    };
    let hwnd = HWND(raw_hwnd.0);
    let (w, h, flags) = match size {
        Some((w, h)) => (w.max(1), h.max(1), SWP_NOZORDER | SWP_NOACTIVATE),
        None => (0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE),
    };
    unsafe { SetWindowPos(hwnd, None, x, y, w, h, flags).is_ok() }
}

#[cfg(not(windows))]
pub fn set_window_pos_px(
    _win: &WebviewWindow,
    _x: i32,
    _y: i32,
    _size: Option<(i32, i32)>,
) -> bool {
    false
}
