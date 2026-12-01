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
    clipboard_hwnd_raw: isize,
    settings: &AppSettings,
) -> CaptureSessionContext {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;

    if !crate::os::focus::is_valid_window_raw(prev_hwnd_raw) {
        return CaptureSessionContext::default();
    }
    let hwnd = HWND(prev_hwnd_raw as *mut c_void);

    let source_app = get_process_name(hwnd);
    let source_title = get_window_title(hwnd);

    if is_privacy_blocked(&source_app, &source_title, settings) {
        return CaptureSessionContext {
            source: ContextSource::PrivacyBlocked,
            source_app,
            source_title,
            ..Default::default()
        };
    }

    let clipboard_window = HWND(clipboard_hwnd_raw as *mut c_void);
    let (selected, source_anchor) = read_selection_and_url(hwnd, clipboard_window, &source_app);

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
                ..Default::default()
            }
        }
        _ => CaptureSessionContext {
            source: ContextSource::None,
            source_app,
            source_title,
            source_anchor,
            ..Default::default()
        },
    }
}

#[cfg(not(windows))]
pub fn capture_foreground_context(
    _prev_hwnd_raw: isize,
    _clipboard_hwnd_raw: isize,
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
fn read_selection_and_url(
    hwnd: windows::Win32::Foundation::HWND,
    clipboard_window: windows::Win32::Foundation::HWND,
    source_app: &str,
) -> (Option<String>, Option<String>) {
    use std::time::{Duration, Instant};
    use windows::core::VARIANT;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation2, TreeScope_Descendants, UIA_ControlTypePropertyId,
        UIA_EditControlTypeId, UIA_ValueValuePropertyId,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    let copy = || super::clipboard_probe::probe(hwnd, clipboard_window, MAX_CONTEXT_CHARS);
    if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
        return (copy(), None);
    }
    let _com = ComGuard;

    let Ok(uia): Result<IUIAutomation2, _> =
        (unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) })
    else {
        return (copy(), None);
    };
    let _ = unsafe { uia.SetAutoSetFocus(false) };
    let _ = unsafe { uia.SetConnectionTimeout(60) };
    let _ = unsafe { uia.SetTransactionTimeout(60) };
    let is_browser = matches!(
        source_app.to_ascii_lowercase().as_str(),
        "msedge.exe" | "chrome.exe" | "brave.exe" | "firefox.exe" | "arc.exe"
    );

    let deadline = Instant::now() + Duration::from_millis(90);
    let root = unsafe { uia.ElementFromHandle(hwnd) }.ok();
    let focused = if crate::os::focus::is_window_foreground(hwnd.0 as isize) {
        unsafe { uia.GetFocusedElement() }.ok()
    } else {
        None
    };
    if focused.as_ref().is_some_and(|element| {
        unsafe { element.CurrentIsPassword() }.is_ok_and(|value| value.as_bool())
    }) {
        return (None, None);
    }
    let selection = root.as_ref().and_then(|root| {
        focused
            .and_then(|element| read_scoped_selection(&uia, root, element, None, deadline))
            .or_else(|| {
                if Instant::now() >= deadline
                    || !crate::os::focus::is_window_foreground(hwnd.0 as isize)
                {
                    return None;
                }
                // Alt can move keyboard focus to a menu while the pointer is
                // still over the originally highlighted text.
                let mut point = POINT::default();
                unsafe { GetCursorPos(&mut point) }.ok()?;
                let element = unsafe { uia.ElementFromPoint(point) }.ok()?;
                if unsafe { element.CurrentIsPassword() }.ok()?.as_bool() {
                    return None;
                }
                read_scoped_selection(&uia, root, element, Some(point), deadline)
            })
            .or_else(|| {
                if Instant::now() >= deadline
                    || !crate::os::focus::is_window_foreground(hwnd.0 as isize)
                {
                    return None;
                }
                read_visible_document_selection(&uia, root, deadline)
            })
    });

    let mut anchor: Option<String> = None;
    if is_browser && Instant::now() < deadline {
        if let Some(root) = root {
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

    (selection.or_else(copy), anchor)
}

#[cfg(windows)]
fn read_visible_document_selection(
    uia: &windows::Win32::UI::Accessibility::IUIAutomation2,
    root: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    deadline: std::time::Instant,
) -> Option<String> {
    use std::time::Instant;
    use windows::core::VARIANT;
    use windows::Win32::UI::Accessibility::{
        TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId,
        UIA_IsOffscreenPropertyId,
    };

    // Embedded documents may publish selections on their own providers while
    // focus is on the host app's outer pane.
    let document_type = VARIANT::from(UIA_DocumentControlTypeId.0);
    let visible = VARIANT::from(false);
    let document =
        unsafe { uia.CreatePropertyCondition(UIA_ControlTypePropertyId, &document_type) }.ok()?;
    let onscreen =
        unsafe { uia.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &visible) }.ok()?;
    let condition = unsafe { uia.CreateAndCondition(&document, &onscreen) }.ok()?;
    let documents = unsafe { root.FindAll(TreeScope_Descendants, &condition) }.ok()?;
    let count = unsafe { documents.Length() }.ok()?;
    if !(1..=8).contains(&count) {
        return None;
    }

    let mut selections = Vec::new();
    for index in 0..count {
        if Instant::now() >= deadline {
            return None;
        }
        let element = unsafe { documents.GetElement(index) }.ok()?;
        if let Some(selection) = read_element_selection(&element, None, deadline) {
            selections.push(selection);
        }
    }
    // A partial search cannot rule out a competing selection in another pane.
    if Instant::now() >= deadline {
        return None;
    }
    unambiguous_document_selection(selections)
}

#[cfg(any(windows, test))]
fn unambiguous_document_selection(selections: impl IntoIterator<Item = String>) -> Option<String> {
    let mut selections = selections.into_iter();
    let first = selections.next()?;
    selections
        .all(|selection| selection == first)
        .then_some(first)
}

#[cfg(windows)]
fn read_scoped_selection(
    uia: &windows::Win32::UI::Accessibility::IUIAutomation2,
    root: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    mut element: windows::Win32::UI::Accessibility::IUIAutomationElement,
    selection_point: Option<windows::Win32::Foundation::POINT>,
    deadline: std::time::Instant,
) -> Option<String> {
    use std::time::Instant;

    let walker = unsafe { uia.RawViewWalker() }.ok()?;
    let mut scoped = Vec::new();
    let mut reached_root = false;
    for _ in 0..12 {
        if Instant::now() >= deadline {
            return None;
        }
        reached_root = unsafe { uia.CompareElements(&element, root) }
            .ok()?
            .as_bool();
        scoped.push(element);
        if reached_root {
            break;
        }
        element = unsafe { walker.GetParentElement(scoped.last()?) }.ok()?;
    }
    if !reached_root {
        return None;
    }

    for element in scoped {
        if Instant::now() >= deadline {
            break;
        }
        if let Some(selection) = read_element_selection(&element, selection_point, deadline) {
            return Some(selection);
        }
    }
    None
}

#[cfg(windows)]
fn read_element_selection(
    element: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    selection_point: Option<windows::Win32::Foundation::POINT>,
    deadline: std::time::Instant,
) -> Option<String> {
    use std::time::Instant;
    use windows::Win32::UI::Accessibility::{
        IUIAutomationTextPattern, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
        UIA_TextPatternId,
    };

    let pattern =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
            .ok()?;
    let ranges = unsafe { pattern.GetSelection() }.ok()?;
    let point_range = match selection_point {
        Some(point) => Some(unsafe { pattern.RangeFromPoint(point) }.ok()?),
        None => None,
    };
    let mut covers_point = point_range.is_none();
    let mut selection = String::new();
    let mut remaining = MAX_CONTEXT_CHARS;
    for index in 0..unsafe { ranges.Length() }.ok()?.min(32) {
        if remaining == 0 || Instant::now() >= deadline {
            break;
        }
        let Ok(range) = (unsafe { ranges.GetElement(index) }) else {
            continue;
        };
        if let Some(point) = point_range.as_ref().filter(|_| !covers_point) {
            covers_point = unsafe {
                range.CompareEndpoints(
                    TextPatternRangeEndpoint_Start,
                    point,
                    TextPatternRangeEndpoint_Start,
                )
            }
            .is_ok_and(|order| order <= 0)
                && unsafe {
                    range.CompareEndpoints(
                        TextPatternRangeEndpoint_End,
                        point,
                        TextPatternRangeEndpoint_Start,
                    )
                }
                .is_ok_and(|order| order > 0);
        }
        let Ok(text) = (unsafe { range.GetText(remaining as i32) }) else {
            continue;
        };
        let text = text.to_string();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !selection.is_empty() {
            selection.push('\n');
            remaining -= 1;
        }
        let count = trimmed.chars().take(remaining).count();
        selection.extend(trimmed.chars().take(count));
        remaining -= count;
    }
    (covers_point && !selection.is_empty()).then_some(selection)
}

#[cfg(test)]
mod tests {
    use super::{is_privacy_blocked, unambiguous_document_selection};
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

    #[test]
    fn accepts_a_single_document_selection_or_matching_provider_ranges() {
        assert_eq!(unambiguous_document_selection([]), None);
        for selections in [
            ["selected text"].as_slice(),
            &["selected text", "selected text"],
        ] {
            assert_eq!(
                unambiguous_document_selection(selections.iter().map(|text| text.to_string())),
                Some("selected text".to_string())
            );
        }
    }

    #[test]
    fn declines_conflicting_visible_document_selections() {
        let selections = [String::from("AI reply"), String::from("document preview")];
        assert_eq!(unambiguous_document_selection(selections), None);
    }
}
