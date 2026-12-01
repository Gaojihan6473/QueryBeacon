use crate::storage::attachments;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, RgbImage};
use std::io::Cursor;

pub const MAX_IMAGE_EDGE_PX: u32 = 1280;
const JPEG_QUALITY: u8 = 82;
const MAX_INPUT_IMAGE_BYTES: usize = 15 * 1024 * 1024;
const MIN_CROP_EDGE_PX: u32 = 24;

#[derive(Debug, Clone)]
pub struct CapturedImage {
    pub jpeg_bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

impl CapturedImage {
    pub fn to_data_url(&self) -> String {
        attachments::encode_jpeg_data_url(&self.jpeg_bytes)
    }
}

#[derive(Debug, Default)]
pub struct CaptureScreenshotState {
    pub staged_window: Option<CapturedImage>,
    pub attached_original: Option<CapturedImage>,
    pub attached: Option<CapturedImage>,
    pub is_cropped: bool,
}

impl CaptureScreenshotState {
    #[cfg(test)]
    pub fn reset_with_staged(&mut self, staged: Option<CapturedImage>) {
        self.staged_window = staged;
        self.attached_original = None;
        self.attached = None;
        self.is_cropped = false;
    }

    pub fn clear_attached(&mut self) {
        self.attached_original = None;
        self.attached = None;
        self.is_cropped = false;
    }

    pub fn clear_all(&mut self) {
        self.staged_window = None;
        self.clear_attached();
    }

    pub fn attach_staged(&mut self) -> Result<&CapturedImage, String> {
        let Some(staged) = self.staged_window.clone() else {
            return Err("当前没有可用的窗口画面，可直接 Ctrl+V 贴图".to_string());
        };
        self.attached_original = Some(staged.clone());
        self.attached = Some(staged);
        self.is_cropped = false;
        self.attached
            .as_ref()
            .ok_or_else(|| "附加窗口画面失败".to_string())
    }

    pub fn attach_custom(&mut self, img: CapturedImage) -> &CapturedImage {
        self.attached_original = Some(img.clone());
        self.is_cropped = false;
        self.attached.insert(img)
    }

    pub fn restore_original(&mut self) -> Result<&CapturedImage, String> {
        let Some(orig) = self.attached_original.clone() else {
            return Err("当前未附带图片".to_string());
        };
        self.attached = Some(orig);
        self.is_cropped = false;
        self.attached
            .as_ref()
            .ok_or_else(|| "恢复整图失败".to_string())
    }

    pub fn crop_attached(
        &mut self,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<&CapturedImage, String> {
        let Some(orig) = self.attached_original.as_ref() else {
            return Err("当前未附带图片，无法裁剪".to_string());
        };
        let cropped = crop_jpeg_normalized(orig, x, y, width, height)?;
        self.attached = Some(cropped);
        self.is_cropped = true;
        self.attached.as_ref().ok_or_else(|| "裁剪失败".to_string())
    }
}

pub fn encode_dynamic_to_jpeg(img: DynamicImage, max_edge: u32) -> Result<CapturedImage, String> {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err("无效的空图片".to_string());
    }
    let resized = if w > max_edge || h > max_edge {
        img.resize(max_edge, max_edge, FilterType::Triangle)
    } else {
        img
    };
    let rgb = resized.to_rgb8();
    let (out_w, out_h) = rgb.dimensions();
    let mut buf = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, JPEG_QUALITY);
    encoder
        .encode_image(&rgb)
        .map_err(|e| format!("JPEG 编码失败：{e}"))?;
    Ok(CapturedImage {
        jpeg_bytes: buf.into_inner(),
        width: out_w,
        height: out_h,
    })
}

pub fn decode_image_bytes_to_jpeg(bytes: &[u8]) -> Result<CapturedImage, String> {
    if bytes.is_empty() {
        return Err("图片数据为空".to_string());
    }
    if bytes.len() > MAX_INPUT_IMAGE_BYTES {
        return Err("图片体积过大（上限 15MB）".to_string());
    }
    let img = image::load_from_memory(bytes).map_err(|e| format!("无法识别的图片格式：{e}"))?;
    encode_dynamic_to_jpeg(img, MAX_IMAGE_EDGE_PX)
}

pub fn crop_jpeg_normalized(
    original: &CapturedImage,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<CapturedImage, String> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err("裁剪参数无效".to_string());
    }
    let nx = x.clamp(0.0, 1.0);
    let ny = y.clamp(0.0, 1.0);
    let nw = width.clamp(0.0, 1.0 - nx);
    let nh = height.clamp(0.0, 1.0 - ny);

    let img =
        image::load_from_memory(&original.jpeg_bytes).map_err(|e| format!("读取原图失败：{e}"))?;
    let (img_w, img_h) = img.dimensions();
    let px = (nx * img_w as f64).round() as u32;
    let py = (ny * img_h as f64).round() as u32;
    let pw = ((nw * img_w as f64).round() as u32).min(img_w.saturating_sub(px));
    let ph = ((nh * img_h as f64).round() as u32).min(img_h.saturating_sub(py));

    if pw < MIN_CROP_EDGE_PX || ph < MIN_CROP_EDGE_PX {
        return Err("裁剪区域过小，请框选更大范围".to_string());
    }

    let sub = img.crop_imm(px, py, pw, ph);
    encode_dynamic_to_jpeg(sub, MAX_IMAGE_EDGE_PX)
}

#[cfg(windows)]
pub fn capture_window_jpeg(prev_hwnd_raw: isize) -> Option<CapturedImage> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{BOOL, HWND, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HBITMAP, HDC, HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic};

    #[link(name = "user32")]
    extern "system" {
        fn PrintWindow(hwnd: HWND, hdcblt: HDC, nflags: u32) -> BOOL;
    }

    const PW_RENDERFULLCONTENT_FLAG: u32 = 2;

    struct ScreenDcGuard(HDC);
    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = ReleaseDC(HWND::default(), self.0);
                }
            }
        }
    }

    struct MemDcGuard(HDC);
    impl Drop for MemDcGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteDC(self.0);
                }
            }
        }
    }

    struct BitmapGuard(HBITMAP);
    impl Drop for BitmapGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteObject(HGDIOBJ(self.0 .0));
                }
            }
        }
    }

    struct SelectGuard {
        dc: HDC,
        prev: HGDIOBJ,
    }
    impl Drop for SelectGuard {
        fn drop(&mut self) {
            if !self.dc.is_invalid() && !self.prev.is_invalid() {
                unsafe {
                    let _ = SelectObject(self.dc, self.prev);
                }
            }
        }
    }

    if !crate::os::focus::is_valid_window_raw(prev_hwnd_raw) {
        return None;
    }
    let hwnd = HWND(prev_hwnd_raw as *mut c_void);
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return None;
    }

    // 优先使用 DWM 实际可见边框（排除 Windows 10/11 不可见阴影边），失败回退 GetWindowRect
    let mut rect = RECT::default();
    let got_dwm = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut c_void,
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if !got_dwm && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return None;
    }

    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width < 32 || height < 32 || width > 16384 || height > 16384 {
        return None;
    }

    let screen_dc = unsafe { GetDC(HWND::default()) };
    if screen_dc.is_invalid() {
        return None;
    }
    let _screen_guard = ScreenDcGuard(screen_dc);

    let mem_dc = unsafe { CreateCompatibleDC(screen_dc) };
    if mem_dc.is_invalid() {
        return None;
    }
    let _mem_guard = MemDcGuard(mem_dc);

    let bitmap = unsafe { CreateCompatibleBitmap(screen_dc, width, height) };
    if bitmap.is_invalid() {
        return None;
    }
    let _bmp_guard = BitmapGuard(bitmap);

    let prev_obj = unsafe { SelectObject(mem_dc, HGDIOBJ(bitmap.0)) };
    let _select_guard = SelectGuard {
        dc: mem_dc,
        prev: prev_obj,
    };

    // 先尝试 PrintWindow(PW_RENDERFULLCONTENT) 捕获硬件加速窗口；若失败或纯黑则回退屏幕 BitBlt
    let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let printed = unsafe { PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT_FLAG).as_bool() };
    let mut captured_valid = false;
    if printed {
        let lines = unsafe {
            GetDIBits(
                mem_dc,
                bitmap,
                0,
                height as u32,
                Some(bgra.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if lines > 0 && !is_buffer_all_black(&bgra) {
            captured_valid = true;
        }
    }

    if !captured_valid {
        if unsafe {
            BitBlt(
                mem_dc, 0, 0, width, height, screen_dc, rect.left, rect.top, SRCCOPY,
            )
        }
        .is_err()
        {
            return None;
        }
        let lines = unsafe {
            GetDIBits(
                mem_dc,
                bitmap,
                0,
                height as u32,
                Some(bgra.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if lines <= 0 {
            return None;
        }
    }

    // 显式提前释放全部 GDI 句柄，再做 RGB 转换与 JPEG 压缩
    drop(_select_guard);
    drop(_bmp_guard);
    drop(_mem_guard);
    drop(_screen_guard);

    let mut rgb_bytes = Vec::with_capacity((width as usize) * (height as usize) * 3);
    for chunk in bgra.as_chunks::<4>().0 {
        rgb_bytes.push(chunk[2]); // R
        rgb_bytes.push(chunk[1]); // G
        rgb_bytes.push(chunk[0]); // B
    }
    drop(bgra);

    let rgb = RgbImage::from_raw(width as u32, height as u32, rgb_bytes)?;
    encode_dynamic_to_jpeg(DynamicImage::ImageRgb8(rgb), MAX_IMAGE_EDGE_PX).ok()
}

#[cfg(windows)]
fn is_buffer_all_black(bgra: &[u8]) -> bool {
    let pixel_count = bgra.len() / 4;
    if pixel_count == 0 {
        return true;
    }
    let step = (pixel_count / 256).max(1);
    for idx in (0..pixel_count).step_by(step) {
        let base = idx * 4;
        if bgra[base] != 0 || bgra[base + 1] != 0 || bgra[base + 2] != 0 {
            return false;
        }
    }
    true
}

#[cfg(not(windows))]
pub fn capture_window_jpeg(_prev_hwnd_raw: isize) -> Option<CapturedImage> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn sample_image(w: u32, h: u32) -> CapturedImage {
        let mut rgb = RgbImage::new(w, h);
        for (x, y, px) in rgb.enumerate_pixels_mut() {
            *px = Rgb([(x % 255) as u8, (y % 255) as u8, 120]);
        }
        encode_dynamic_to_jpeg(DynamicImage::ImageRgb8(rgb), MAX_IMAGE_EDGE_PX).expect("encode")
    }

    #[test]
    fn resizes_large_image_and_crops_normalized_region() {
        let big = sample_image(2000, 1000);
        assert_eq!(big.width, 1280);
        assert_eq!(big.height, 640);
        assert!(!big.jpeg_bytes.is_empty());

        let cropped = crop_jpeg_normalized(&big, 0.25, 0.25, 0.5, 0.5).expect("crop");
        assert_eq!(cropped.width, 640);
        assert_eq!(cropped.height, 320);

        let err = crop_jpeg_normalized(&big, 0.0, 0.0, 0.001, 0.001);
        assert!(err.is_err());
    }

    #[test]
    fn screenshot_state_attach_crop_and_restore() {
        let mut st = CaptureScreenshotState::default();
        st.reset_with_staged(Some(sample_image(800, 400)));
        assert!(st.attached.is_none());

        let attached = st.attach_staged().expect("attach");
        assert_eq!(attached.width, 800);
        assert!(!st.is_cropped);

        let cropped = st.crop_attached(0.0, 0.0, 0.5, 0.5).expect("crop");
        assert_eq!(cropped.width, 400);
        assert!(st.is_cropped);

        let restored = st.restore_original().expect("restore");
        assert_eq!(restored.width, 800);
        assert!(!st.is_cropped);
    }
}
