use super::clipboard_probe::{format_kind, FormatKind, MAX_BACKUP_BYTES};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use windows::Win32::System::Com::{
    CoTaskMemFree, IDataObject, DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, TYMED_HGLOBAL,
    TYMED_ISTREAM,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::System::Ole::{
    OleGetClipboard, OleInitialize, OleUninitialize, ReleaseStgMedium,
};

const OLE_BACKUP_TIMEOUT: Duration = Duration::from_millis(65);
const MAX_FORMATS: usize = 32;
static WORKER_BUSY: AtomicBool = AtomicBool::new(false);

struct OleApartment;

impl OleApartment {
    fn enter() -> Option<Self> {
        unsafe { OleInitialize(None) }.ok()?;
        Some(Self)
    }
}

impl Drop for OleApartment {
    fn drop(&mut self) {
        unsafe { OleUninitialize() };
    }
}

struct Medium(STGMEDIUM);

impl Drop for Medium {
    fn drop(&mut self) {
        unsafe { ReleaseStgMedium(&mut self.0) };
    }
}

struct BusyWorker;

impl Drop for BusyWorker {
    fn drop(&mut self) {
        WORKER_BUSY.store(false, Ordering::Release);
    }
}

fn accepts_storage(format: &FORMATETC) -> bool {
    let flat_media = (TYMED_HGLOBAL.0 | TYMED_ISTREAM.0) as u32;
    format.ptd.is_null()
        && format.lindex == -1
        && format.dwAspect == DVASPECT_CONTENT.0
        && format.tymed & TYMED_HGLOBAL.0 as u32 != 0
        && format.tymed & !flat_media == 0
}

fn flat_format(format: u16) -> FORMATETC {
    FORMATETC {
        cfFormat: format,
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
        ..Default::default()
    }
}

fn offered_flat_formats(
    object: &IDataObject,
    formats: &[u32],
    deadline: Instant,
) -> Option<Vec<u32>> {
    let enumerator = unsafe { object.EnumFormatEtc(DATADIR_GET.0 as u32) }.ok()?;
    let mut offered = Vec::with_capacity(formats.len());
    for index in 0..=MAX_FORMATS {
        if Instant::now() >= deadline {
            return None;
        }
        let mut item = [FORMATETC::default()];
        let mut fetched: u32 = 0;
        unsafe { enumerator.Next(&mut item, Some(&mut fetched)) }
            .ok()
            .ok()?;
        if fetched == 0 {
            return Some(offered);
        }
        let format = &item[0];
        let accepts_storage = accepts_storage(format);
        if !format.ptd.is_null() {
            unsafe { CoTaskMemFree(Some(format.ptd.cast())) };
        }
        if index == MAX_FORMATS {
            return None;
        }
        let id = u32::from(format.cfFormat);
        match format_kind(id) {
            FormatKind::Flat if accepts_storage && formats.contains(&id) => {
                if !offered.contains(&id) {
                    offered.push(id);
                }
            }
            // Windows generates these bookkeeping formats. They are not a
            // standalone payload and can refer to the former clipboard owner.
            FormatKind::OleBookkeeping => {}
            _ => return None,
        }
    }
    None
}

type FlatFormats = Vec<(u32, Vec<u8>)>;

fn copy_data_object(
    object: &IDataObject,
    formats: &[u32],
    deadline: Instant,
) -> Option<FlatFormats> {
    let offered = offered_flat_formats(object, formats, deadline)?;
    let mut remaining = MAX_BACKUP_BYTES;
    let mut copies = Vec::with_capacity(offered.len());
    for format in offered {
        if Instant::now() >= deadline {
            return None;
        }
        let request = flat_format(u16::try_from(format).ok()?);
        let medium = Medium(unsafe { object.GetData(&request) }.ok()?);
        if medium.0.tymed != TYMED_HGLOBAL.0 as u32 {
            return None;
        }
        let handle = unsafe { medium.0.u.hGlobal };
        let size = unsafe { GlobalSize(handle) };
        if size == 0 || size > remaining {
            return None;
        }
        let pointer = unsafe { GlobalLock(handle) }.cast::<u8>();
        if pointer.is_null() {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(pointer, size) }.to_vec();
        let _ = unsafe { GlobalUnlock(handle) };
        copies.push((format, bytes));
        remaining -= size;
    }
    (Instant::now() < deadline).then_some(copies)
}

pub(super) fn copy_flat_formats(formats: Vec<u32>) -> Option<FlatFormats> {
    if formats.is_empty() || formats.len() > MAX_FORMATS || WORKER_BUSY.swap(true, Ordering::AcqRel)
    {
        return None;
    }
    let worker_guard = BusyWorker;
    let (sender, receiver) = mpsc::sync_channel(1);
    let deadline = Instant::now() + OLE_BACKUP_TIMEOUT;
    // OLE requires an STA and may call the source application. Give it no
    // clipboard lock and bound the time the capture path spends waiting.
    std::thread::Builder::new()
        .name("qb-ole-clipboard".into())
        .spawn(move || {
            let _worker_guard = worker_guard;
            let backup = (|| {
                let _apartment = OleApartment::enter()?;
                let object = unsafe { OleGetClipboard() }.ok()?;
                copy_data_object(&object, &formats, deadline)
            })();
            let _ = sender.send(backup);
        })
        .ok()?;
    receiver
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::System::Com::{TYMED_ISTORAGE, TYMED_NULL};
    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
    use windows::Win32::System::Memory::{GlobalAlloc, GMEM_MOVEABLE};
    use windows::Win32::UI::Shell::SHCreateDataObject;

    fn fixture() -> IDataObject {
        unsafe { SHCreateDataObject(None, None, None::<&IDataObject>) }
            .expect("create a Windows shell data object in memory")
    }

    fn set_format(object: &IDataObject, format: u32, bytes: &[u8]) {
        let format = flat_format(u16::try_from(format).expect("valid clipboard format"));
        let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }.expect("allocate fixture");
        let mut medium = Medium(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            ..Default::default()
        });
        medium.0.u.hGlobal = handle;
        let target = unsafe { GlobalLock(handle) }.cast::<u8>();
        assert!(!target.is_null());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), target, bytes.len()) };
        let _ = unsafe { GlobalUnlock(handle) };
        unsafe { object.SetData(&format, &medium.0, true) }
            .expect("transfer fixture to data object");
        medium.0.tymed = TYMED_NULL.0 as u32;
    }

    #[test]
    fn copies_text_and_web_formats_independently_of_the_offering_object() {
        let _apartment = OleApartment::enter().expect("initialize Windows OLE");
        let object = fixture();
        let html = unsafe { RegisterClipboardFormatW(w!("HTML Format")) };
        let web = unsafe { RegisterClipboardFormatW(w!("Chromium Web Custom MIME Data Format")) };
        let unicode_text = b"Q\0B\0\0\0";
        let html_text = b"<p>fixture</p>\0";
        let custom_data = b"synthetic fixture bytes\0";
        for (format, data) in [
            (13, unicode_text.as_slice()),
            (html, html_text),
            (web, custom_data),
        ] {
            set_format(&object, format, data);
        }
        // Win32 can synthesize CF_TEXT, CF_OEMTEXT and CF_LOCALE even if the
        // offering data object only advertises CF_UNICODETEXT.
        let staged = copy_data_object(
            &object,
            &[html, 13, web, 1, 7, 16],
            Instant::now() + Duration::from_secs(1),
        )
        .expect("copy the advertised payloads");
        drop(object);
        assert_eq!(staged.len(), 3);
        for (format, data) in [
            (13, unicode_text.as_slice()),
            (html, html_text),
            (web, custom_data),
        ] {
            assert!(staged
                .iter()
                .any(|(id, bytes)| *id == format && bytes.starts_with(data)));
        }
    }

    #[test]
    fn refuses_clipboard_objects_with_an_additional_unknown_format() {
        let _apartment = OleApartment::enter().expect("initialize Windows OLE");
        let object = fixture();
        let private = unsafe { RegisterClipboardFormatW(w!("QueryBeacon test private object")) };
        set_format(&object, 13, b"Q\0\0\0");
        set_format(&object, private, b"private payload\0");
        assert!(
            copy_data_object(&object, &[13], Instant::now() + Duration::from_secs(1)).is_none()
        );
    }

    #[test]
    fn only_accepts_flat_content_with_a_global_memory_representation() {
        let mut item = flat_format(13);
        item.tymed |= TYMED_ISTREAM.0 as u32;
        assert!(accepts_storage(&item));
        item.tymed |= TYMED_ISTORAGE.0 as u32;
        assert!(!accepts_storage(&item));
        item.tymed = TYMED_ISTREAM.0 as u32;
        assert!(!accepts_storage(&item));
        item = flat_format(13);
        item.lindex = 0;
        assert!(!accepts_storage(&item));
    }
}
