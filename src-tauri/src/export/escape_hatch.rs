use crate::llm::prompts::build_capture_prompt;
use crate::models::{classify_input_mode, EscapeResult};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum EscapeError {
    #[error("Clipboard write failed: {0}")]
    Clipboard(String),
    #[error("Failed to open external target: {0}")]
    Launch(String),
}

pub fn launch_escape_hatch(
    raw_input: &str,
    selection: Option<&str>,
    template_url: &str,
) -> Result<EscapeResult, EscapeError> {
    let prompt = build_capture_prompt(raw_input, classify_input_mode(raw_input), selection);
    write_clipboard_unicode(&prompt)?;

    let encoded = urlencoding::encode(&prompt);
    let template = template_url.trim();
    let base_fallback = if template.is_empty() {
        "https://chatgpt.com/".to_string()
    } else if let Some(idx) = template.find('?') {
        template[..idx].to_string()
    } else {
        template.to_string()
    };

    let (target_url, used_url_param) = if template.contains("{encoded_prompt}") {
        let candidate = template.replace("{encoded_prompt}", &encoded);
        if candidate.len() <= 2000 {
            (candidate, true)
        } else {
            (base_fallback, false)
        }
    } else if !template.is_empty() {
        (template.to_string(), false)
    } else {
        (base_fallback, false)
    };

    open_external_url(&target_url)?;
    Ok(EscapeResult {
        used_url_param,
        target_url,
    })
}

/// 安全打开外部链接（仅放行 http/https）或已存在的本地文件/目录路径。
pub fn open_external_target(target: &str) -> Result<(), EscapeError> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(EscapeError::Launch("目标地址为空".to_string()));
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_http = lower.starts_with("http://") || lower.starts_with("https://");
    let is_existing_path = std::path::Path::new(trimmed).exists();
    if !is_http && !is_existing_path {
        return Err(EscapeError::Launch(
            "仅支持打开 http(s) 链接或已存在的本地路径".to_string(),
        ));
    }
    open_external_url(trimmed)
}

#[cfg(windows)]
pub fn write_clipboard_unicode(text: &str) -> Result<(), EscapeError> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT_U32: u32 = 13;

    let mut utf16: Vec<u16> = text.encode_utf16().collect();
    utf16.push(0);
    let byte_len = utf16.len() * std::mem::size_of::<u16>();

    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return Err(EscapeError::Clipboard("OpenClipboard failed".to_string()));
        }

        struct ClipboardGuard;
        impl Drop for ClipboardGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CloseClipboard();
                }
            }
        }
        let _guard = ClipboardGuard;

        if EmptyClipboard().is_err() {
            return Err(EscapeError::Clipboard("EmptyClipboard failed".to_string()));
        }

        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
            .map_err(|e| EscapeError::Clipboard(e.to_string()))?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            return Err(EscapeError::Clipboard(
                "GlobalLock returned null".to_string(),
            ));
        }
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        let _ = GlobalUnlock(hmem);

        let handle = windows::Win32::Foundation::HANDLE(hmem.0);
        SetClipboardData(CF_UNICODETEXT_U32, handle)
            .map_err(|e| EscapeError::Clipboard(e.to_string()))?;
    }

    Ok(())
}

#[cfg(not(windows))]
pub fn write_clipboard_unicode(_text: &str) -> Result<(), EscapeError> {
    Ok(())
}

#[cfg(windows)]
fn open_external_url(url: &str) -> Result<(), EscapeError> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let op: Vec<u16> = "open\0".encode_utf16().collect();
    let target: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();

    let res = unsafe {
        ShellExecuteW(
            HWND::default(),
            PCWSTR(op.as_ptr()),
            PCWSTR(target.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) <= 32 {
        return Err(EscapeError::Launch(format!(
            "ShellExecuteW returned code {}",
            res.0 as isize
        )));
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_external_url(_url: &str) -> Result<(), EscapeError> {
    Ok(())
}
