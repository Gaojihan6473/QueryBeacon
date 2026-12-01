use std::time::{Duration, Instant};
use windows::Win32::Foundation::{
    GetLastError, GlobalFree, SetLastError, ERROR_SUCCESS, HANDLE, HGLOBAL, HWND,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardFormatNameW, GetClipboardOwner, GetClipboardSequenceNumber, OpenClipboard,
    SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_C, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

const CF_UNICODETEXT: u32 = 13;
pub(super) const MAX_BACKUP_BYTES: usize = 4 * 1024 * 1024;
const COPY_TIMEOUT: Duration = Duration::from_millis(100);
const POLL_INTERVAL: Duration = Duration::from_millis(5);

struct Clipboard;

impl Clipboard {
    fn open(owner: HWND) -> Option<Self> {
        unsafe { OpenClipboard(owner) }.ok().map(|()| Self)
    }
}

impl Drop for Clipboard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

struct GlobalBuffer(HGLOBAL);

impl GlobalBuffer {
    fn copy_bytes(bytes: &[u8]) -> Option<Self> {
        let buffer = Self(unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }.ok()?);
        let locked = LockedBuffer::lock(buffer.0)?;
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), locked.1, bytes.len()) };
        drop(locked);
        Some(buffer)
    }

    fn snapshot_format(format: u32, remaining: &mut usize) -> Option<Self> {
        let data = HGLOBAL(unsafe { GetClipboardData(format) }.ok()?.0);
        let size = unsafe { GlobalSize(data) };
        if size == 0 || size > *remaining {
            return None;
        }
        let source = LockedBuffer::lock(data)?;
        let bytes = unsafe { std::slice::from_raw_parts(source.1, size) };
        let copy = Self::copy_bytes(bytes)?;
        *remaining -= size;
        Some(copy)
    }
}

impl Drop for GlobalBuffer {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { GlobalFree(self.0) };
        }
    }
}

struct LockedBuffer(HGLOBAL, *mut u8);

impl LockedBuffer {
    fn lock(handle: HGLOBAL) -> Option<Self> {
        let address = unsafe { GlobalLock(handle) }.cast::<u8>();
        (!address.is_null()).then(|| Self(handle, address))
    }
}

impl Drop for LockedBuffer {
    fn drop(&mut self) {
        let _ = unsafe { GlobalUnlock(self.0) };
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum FormatKind {
    Flat,
    OleBookkeeping,
    Unsupported,
}

pub(super) fn format_kind(format: u32) -> FormatKind {
    // These standard formats use movable global memory. GDI handles and
    // application objects require separate ownership rules.
    if matches!(format, 1 | 7 | CF_UNICODETEXT | 16) {
        return FormatKind::Flat;
    }
    if format < 0xC000 {
        return FormatKind::Unsupported;
    }
    let mut name = [0u16; 96];
    let len = unsafe { GetClipboardFormatNameW(format, &mut name) };
    if len <= 0 {
        return FormatKind::Unsupported;
    }
    match String::from_utf16_lossy(&name[..len as usize]).as_str() {
        "HTML Format"
        | "Rich Text Format"
        | "Rich Text Format Without Objects"
        | "ExcludeClipboardContentFromMonitorProcessing"
        | "CanIncludeInClipboardHistory"
        | "CanUploadToCloudClipboard"
        | "Chromium Web Custom MIME Data Format"
        | "Chromium internal source RFH token"
        | "Chromium internal source URL" => FormatKind::Flat,
        "DataObject" | "Ole Private Data" => FormatKind::OleBookkeeping,
        _ => FormatKind::Unsupported,
    }
}

struct ClipboardSnapshot {
    sequence: u32,
    owner: HWND,
    formats: Vec<(u32, GlobalBuffer)>,
}

impl ClipboardSnapshot {
    fn read(window: HWND) -> Option<Self> {
        let mut clipboard = Clipboard::open(window)?;
        let mut formats = Vec::new();
        let mut is_ole = false;
        let mut format = 0;
        loop {
            unsafe { SetLastError(ERROR_SUCCESS) };
            format = unsafe { EnumClipboardFormats(format) };
            if format == 0 {
                if unsafe { GetLastError() } != ERROR_SUCCESS {
                    return None;
                }
                break;
            }
            match format_kind(format) {
                FormatKind::Flat => formats.push(format),
                FormatKind::OleBookkeeping => is_ole = true,
                FormatKind::Unsupported => return None,
            }
        }

        let mut ole_data = if is_ole {
            let sequence = unsafe { GetClipboardSequenceNumber() };
            let owner = unsafe { GetClipboardOwner() }.unwrap_or_default();
            drop(clipboard);
            let data = super::ole_clipboard::copy_flat_formats(formats.clone())?;
            // Delayed rendering or another copy may have changed the clipboard
            // while the OLE worker was collecting its formats.
            let reopened = Clipboard::open(window)?;
            if unsafe { GetClipboardSequenceNumber() } != sequence
                || unsafe { GetClipboardOwner() }.unwrap_or_default() != owner
            {
                return None;
            }
            clipboard = reopened;
            data
        } else {
            Vec::new()
        };

        // Stage all the data and allocations before simulating a key press.
        let mut remaining =
            MAX_BACKUP_BYTES - ole_data.iter().map(|(_, bytes)| bytes.len()).sum::<usize>();
        let formats = formats
            .into_iter()
            .map(|format| {
                let copy = if let Some(index) = ole_data.iter().position(|(id, _)| *id == format) {
                    let (_, bytes) = ole_data.swap_remove(index);
                    GlobalBuffer::copy_bytes(&bytes)?
                } else {
                    // Windows synthesizes standard text aliases that the OLE
                    // source may omit from its own format enumeration.
                    GlobalBuffer::snapshot_format(format, &mut remaining)?
                };
                Some((format, copy))
            })
            .collect::<Option<Vec<_>>>()?;
        let snapshot = Self {
            sequence: unsafe { GetClipboardSequenceNumber() },
            owner: unsafe { GetClipboardOwner() }.unwrap_or_default(),
            formats,
        };
        drop(clipboard);
        Some(snapshot)
    }

    fn restore(self, _clipboard: &Clipboard) {
        if unsafe { EmptyClipboard() }.is_err() {
            tracing::error!("Selection copy: clipboard could not be cleared for restoration");
            return;
        }
        for (format, mut buffer) in self.formats {
            if unsafe { SetClipboardData(format, HANDLE(buffer.0 .0)) }.is_ok() {
                // Windows owns the handle after SetClipboardData succeeds.
                buffer.0 = HGLOBAL::default();
            } else {
                tracing::error!("Selection copy: could not restore a clipboard format");
            }
        }
    }
}

fn read_copied_text(max_chars: usize) -> Option<String> {
    let data = HGLOBAL(unsafe { GetClipboardData(CF_UNICODETEXT) }.ok()?.0);
    let size = unsafe { GlobalSize(data) } / std::mem::size_of::<u16>();
    let locked = LockedBuffer::lock(data)?;
    // Bound the amount decoded, leave room for UTF-16 surrogate pairs and trim
    // whitespace before applying the result's character limit.
    let words = unsafe { std::slice::from_raw_parts(locked.1.cast::<u16>(), size.min(65_536)) };
    let len = words
        .iter()
        .position(|&word| word == 0)
        .unwrap_or(words.len());
    let text = String::from_utf16_lossy(&words[..len]);
    let mut chars = text.trim().chars();
    let first = chars.next()?;
    Some(
        std::iter::once(first)
            .chain(chars)
            .take(max_chars)
            .collect(),
    )
}

fn key_input(key: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    Default::default()
                },
                ..Default::default()
            },
        },
    }
}

pub(super) fn probe(source: HWND, clipboard_window: HWND, max_chars: usize) -> Option<String> {
    if clipboard_window.0.is_null() || unsafe { GetForegroundWindow() } != source {
        return None;
    }
    let mut source_pid = 0;
    if unsafe { GetWindowThreadProcessId(source, Some(&mut source_pid)) } == 0 {
        return None;
    }
    let copy_epoch = crate::os::hotkey::physical_copy_epoch();
    let backup = ClipboardSnapshot::read(clipboard_window)?;

    if [VK_MENU, VK_CONTROL, VK_SHIFT, VK_LWIN, VK_RWIN]
        .iter()
        .any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) } < 0)
        || unsafe { GetForegroundWindow() } != source
        || unsafe { GetClipboardSequenceNumber() } != backup.sequence
        || crate::os::hotkey::physical_copy_epoch() != copy_epoch
    {
        return None;
    }
    let inputs = [
        key_input(VK_CONTROL, false),
        key_input(VK_C, false),
        key_input(VK_C, true),
        key_input(VK_CONTROL, true),
    ];
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        if sent > 0 {
            let _ = unsafe { SendInput(&inputs[2..], std::mem::size_of::<INPUT>() as i32) };
        }
        if sent < 2 {
            return None;
        }
    }

    let deadline = Instant::now() + COPY_TIMEOUT;
    while Instant::now() < deadline {
        if crate::os::hotkey::physical_copy_epoch() != copy_epoch {
            return None;
        }
        let changed = unsafe { GetClipboardSequenceNumber() } != backup.sequence
            || unsafe { GetClipboardOwner() }.unwrap_or_default() != backup.owner;
        if !changed {
            std::thread::sleep(POLL_INTERVAL);
            continue;
        }
        if let Some(clipboard) = Clipboard::open(clipboard_window) {
            let owner = unsafe { GetClipboardOwner() }.unwrap_or_default();
            let sequence = unsafe { GetClipboardSequenceNumber() };
            if (sequence != backup.sequence || owner != backup.owner) && !owner.0.is_null() {
                let mut owner_pid = 0;
                unsafe { GetWindowThreadProcessId(owner, Some(&mut owner_pid)) };
                if owner_pid == source_pid {
                    let copied = read_copied_text(max_chars);
                    if crate::os::hotkey::physical_copy_epoch() != copy_epoch {
                        return None;
                    }
                    backup.restore(&clipboard);
                    return copied;
                }
                // Another application replaced the clipboard while the copy was pending.
                return None;
            }
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    None
}
