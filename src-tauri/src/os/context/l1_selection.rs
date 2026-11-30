use crate::models::{AppSettings, CaptureSessionContext, ContextSource};

const MAX_CONTEXT_CHARS: usize = 1500;

pub fn is_privacy_blocked(app_name: &str, window_title: &str, settings: &AppSettings) -> bool {
    let app_lower = app_name.trim().to_lowercase();
    let title_lower = window_title.trim().to_lowercase();

    if settings
        .privacy_blacklist_apps
        .iter()
        .any(|item| !item.trim().is_empty() && app_lower == item.trim().to_lowercase())
    {
        return true;
    }

    settings
        .privacy_blacklist_titles
        .iter()
        .any(|kw| !kw.trim().is_empty() && title_lower.contains(&kw.trim().to_lowercase()))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

#[cfg(windows)]
pub fn capture_foreground_context(
    prev_hwnd_raw: isize,
    settings: &AppSettings,
) -> CaptureSessionContext {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;

    let hwnd = if prev_hwnd_raw != 0 && crate::os::focus::is_valid_window_raw(prev_hwnd_raw) {
        HWND(prev_hwnd_raw as *mut c_void)
    } else if !crate::os::focus::is_foreground_current_process() {
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
    } else {
        return CaptureSessionContext::default();
    };

    if hwnd.0.is_null() {
        return CaptureSessionContext::default();
    }

    let source_app = get_process_name(hwnd);
    let source_title = get_window_title(hwnd);

    if is_privacy_blocked(&source_app, &source_title, settings) {
        return CaptureSessionContext {
            source: ContextSource::PrivacyBlocked,
            context_text: None,
            selection_char_len: 0,
            source_app,
            source_title,
            source_anchor: None,
            open_latency_ms: 0,
        };
    }

    let (uia_text, source_anchor) = try_uia_selection_and_url(hwnd, &source_app);
    // 仅当目标外部窗口仍处于系统前台时才执行无损 Ctrl+C 探测，绝不向 QueryBeacon 自身窗口误发快捷键
    let selected = uia_text.or_else(|| {
        if crate::os::focus::is_window_foreground(hwnd.0 as isize) {
            try_lossless_clipboard_probe()
        } else {
            None
        }
    });

    match selected {
        Some(raw_text) if !raw_text.trim().is_empty() => {
            let truncated = truncate_chars(&raw_text, MAX_CONTEXT_CHARS);
            let char_len = truncated.chars().count();
            CaptureSessionContext {
                source: ContextSource::L1Selection,
                context_text: Some(truncated),
                selection_char_len: char_len,
                source_app,
                source_title,
                source_anchor,
                open_latency_ms: 0,
            }
        }
        _ => CaptureSessionContext {
            source: ContextSource::None,
            context_text: None,
            selection_char_len: 0,
            source_app,
            source_title,
            source_anchor,
            open_latency_ms: 0,
        },
    }
}

#[cfg(not(windows))]
pub fn capture_foreground_context(
    _prev_hwnd_raw: isize,
    _settings: &AppSettings,
) -> CaptureSessionContext {
    CaptureSessionContext::default()
}

#[cfg(windows)]
fn get_window_title(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize])
}

#[cfg(windows)]
fn get_process_name(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, MAX_PATH};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    if pid == 0 {
        return String::new();
    }

    let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
        return String::new();
    };
    let _guard = HandleGuard(handle);

    let mut buf = vec![0u16; MAX_PATH as usize];
    let mut len = buf.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .is_err()
    {
        return String::new();
    }

    let full = String::from_utf16_lossy(&buf[..len as usize]);
    std::path::Path::new(&full)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or(full)
}

#[cfg(windows)]
fn try_uia_selection_and_url(
    hwnd: windows::Win32::Foundation::HWND,
    source_app: &str,
) -> (Option<String>, Option<String>) {
    use windows::core::VARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, TreeScope_Descendants,
        UIA_ControlTypePropertyId, UIA_EditControlTypeId, UIA_TextPatternId,
        UIA_ValueValuePropertyId,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let com_guard = ComGuard(hr.is_ok());
    let _ = &com_guard;

    let Ok(uia): Result<IUIAutomation, _> =
        (unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) })
    else {
        return (None, None);
    };

    let mut selection: Option<String> = None;
    if let Ok(focused) = unsafe { uia.GetFocusedElement() } {
        if let Ok(pattern) =
            unsafe { focused.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
        {
            if let Ok(ranges) = unsafe { pattern.GetSelection() } {
                let count = unsafe { ranges.Length() }.unwrap_or(0);
                if count > 0 {
                    if let Ok(range) = unsafe { ranges.GetElement(0) } {
                        if let Ok(bstr) = unsafe { range.GetText(MAX_CONTEXT_CHARS as i32) } {
                            let s = bstr.to_string();
                            if !s.trim().is_empty() {
                                selection = Some(s);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut anchor: Option<String> = None;
    let app_lower = source_app.to_lowercase();
    let is_browser = matches!(
        app_lower.as_str(),
        "msedge.exe" | "chrome.exe" | "brave.exe" | "firefox.exe" | "arc.exe"
    );
    if is_browser {
        if let Ok(root) = unsafe { uia.ElementFromHandle(hwnd) } {
            let edit_type = VARIANT::from(UIA_EditControlTypeId.0);
            if let Ok(cond) =
                unsafe { uia.CreatePropertyCondition(UIA_ControlTypePropertyId, &edit_type) }
            {
                if let Ok(edit) = unsafe { root.FindFirst(TreeScope_Descendants, &cond) } {
                    if let Ok(val) =
                        unsafe { edit.GetCurrentPropertyValue(UIA_ValueValuePropertyId) }
                    {
                        let candidate = val.to_string();
                        if candidate.starts_with("http://") || candidate.starts_with("https://") {
                            anchor = Some(candidate);
                        } else if !candidate.is_empty()
                            && candidate.contains('.')
                            && !candidate.contains(' ')
                        {
                            anchor = Some(format!("https://{candidate}"));
                        }
                    }
                }
            }
        }
    }

    (selection, anchor)
}

#[cfg(windows)]
fn try_lossless_clipboard_probe() -> Option<String> {
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HANDLE, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
        IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_C,
        VK_CONTROL, VK_RMENU,
    };

    const CF_UNICODETEXT_U32: u32 = 13;

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    let read_unicode_clipboard = || -> Option<String> {
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT_U32).is_err() {
                return None;
            }
            if OpenClipboard(HWND::default()).is_err() {
                return None;
            }
            let _guard = ClipboardGuard;
            let handle = GetClipboardData(CF_UNICODETEXT_U32).ok()?;
            let hglobal = windows::Win32::Foundation::HGLOBAL(handle.0);
            let ptr = GlobalLock(hglobal) as *const u16;
            if ptr.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *ptr.add(len) != 0 && len < 65536 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(ptr, len);
            let text = String::from_utf16_lossy(slice);
            let _ = GlobalUnlock(hglobal);
            Some(text)
        }
    };

    let restore_unicode_clipboard = |backup: Option<String>| unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return;
        }
        let _guard = ClipboardGuard;
        let _ = EmptyClipboard();
        if let Some(text) = backup {
            let mut utf16: Vec<u16> = text.encode_utf16().collect();
            utf16.push(0);
            let byte_len = utf16.len() * std::mem::size_of::<u16>();
            if let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, byte_len) {
                let ptr = GlobalLock(hmem) as *mut u16;
                if !ptr.is_null() {
                    std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
                    let _ = GlobalUnlock(hmem);
                    let handle = HANDLE(hmem.0);
                    let _ = SetClipboardData(CF_UNICODETEXT_U32, handle);
                }
            }
        }
    };

    let had_unicode = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT_U32).is_ok() };
    let backup = if had_unicode {
        read_unicode_clipboard()
    } else {
        None
    };
    let seq_before = unsafe { GetClipboardSequenceNumber() };

    let key_input = |vk: VIRTUAL_KEY, up: bool| -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        Default::default()
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    };

    // 先释放可能残留的右 Alt，再发送极短 Ctrl+C
    let inputs = [
        key_input(VK_RMENU, true),
        key_input(VK_CONTROL, false),
        key_input(VK_C, false),
        key_input(VK_C, true),
        key_input(VK_CONTROL, true),
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }

    let deadline = Instant::now() + Duration::from_millis(50);
    let mut changed = false;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
        if unsafe { GetClipboardSequenceNumber() } != seq_before {
            changed = true;
            break;
        }
    }

    if !changed {
        return None;
    }

    let copied = read_unicode_clipboard();
    if had_unicode || backup.is_some() {
        restore_unicode_clipboard(backup);
    } else {
        unsafe {
            if OpenClipboard(HWND::default()).is_ok() {
                let _guard = ClipboardGuard;
                let _ = EmptyClipboard();
            }
        }
    }

    copied.filter(|s| !s.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::is_privacy_blocked;
    use crate::models::AppSettings;

    #[test]
    fn privacy_blacklist_matches_apps_and_titles() {
        let settings = AppSettings::with_default_export_dir("C:\\tmp".to_string());
        assert!(is_privacy_blocked("1Password.exe", "Main Vault", &settings));
        assert!(is_privacy_blocked(
            "msedge.exe",
            "InPrivate - Bank",
            &settings
        ));
        assert!(is_privacy_blocked("chrome.exe", "无痕浏览", &settings));
        assert!(!is_privacy_blocked(
            "msedge.exe",
            "Attention Is All You Need",
            &settings
        ));
    }
}
