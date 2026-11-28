use std::ffi::c_void;
use std::time::Instant;

use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{GetLastError, SetLastError, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    GetWindowDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetDesktopWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
};

use crate::error::OsCaptureError;
use crate::types::{
    bgra_to_rgba, find_matching_window, CaptureFrame, OsCaptureBackend, OsCaptureConfig,
    OsWindowCapturer, PixelFormat, WindowInfo, WindowRect,
};

const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;

#[link(name = "user32")]
extern "system" {
    fn PrintWindow(hwnd: HWND, hdcblt: HDC, nflags: u32) -> BOOL;
}

struct WindowDcGuard {
    hwnd: HWND,
    hdc: HDC,
}

impl Drop for WindowDcGuard {
    fn drop(&mut self) {
        if !self.hdc.is_null() {
            unsafe {
                ReleaseDC(self.hwnd, self.hdc);
            }
        }
    }
}

struct MemDcGuard {
    hdc: HDC,
}

impl Drop for MemDcGuard {
    fn drop(&mut self) {
        if !self.hdc.is_null() {
            unsafe {
                DeleteDC(self.hdc);
            }
        }
    }
}

struct BitmapGuard {
    hbmp: HBITMAP,
}

impl Drop for BitmapGuard {
    fn drop(&mut self) {
        if !self.hbmp.is_null() {
            unsafe {
                DeleteObject(self.hbmp as HGDIOBJ);
            }
        }
    }
}

struct EnumContext {
    backend: OsCaptureBackend,
    windows: Vec<WindowInfo>,
}

unsafe extern "system" fn enum_window_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam as *mut EnumContext);
    let visible = IsWindowVisible(hwnd) != 0;
    if !visible {
        return 1;
    }

    let title_len = GetWindowTextLengthW(hwnd);
    if title_len <= 0 {
        return 1;
    }

    let mut title_buf = vec![0u16; (title_len as usize) + 1];
    let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
    if copied <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&title_buf[..copied as usize])
        .trim()
        .to_string();
    if title.is_empty() {
        return 1;
    }

    let mut class_buf = [0u16; 256];
    let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
    let class_name = if class_len > 0 {
        Some(String::from_utf16_lossy(&class_buf[..class_len as usize]))
    } else {
        None
    };

    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if GetWindowRect(hwnd, &mut rect) == 0 {
        return 1;
    }
    let width = (rect.right - rect.left).max(0) as u32;
    let height = (rect.bottom - rect.top).max(0) as u32;
    if width == 0 || height == 0 {
        return 1;
    }

    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let minimized = IsIconic(hwnd) != 0;

    ctx.windows.push(WindowInfo {
        id: hwnd as usize as u64,
        title,
        class_name,
        process_id: pid,
        bounds: WindowRect {
            x: rect.left,
            y: rect.top,
            width,
            height,
        },
        visible,
        minimized,
        backend: ctx.backend,
    });
    1
}

/// Enumerates visible top-level Win32 windows with non-empty titles and bounds.
pub fn list_windows() -> Result<Vec<WindowInfo>, OsCaptureError> {
    let mut ctx = EnumContext {
        backend: OsCaptureBackend::WindowsGraphicsCapture,
        windows: Vec::new(),
    };
    unsafe { SetLastError(0) };
    let ok = unsafe { EnumWindows(Some(enum_window_proc), &mut ctx as *mut EnumContext as LPARAM) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        // EnumWindows returns 0 when callback returns 0 or when a restricted desktop
        // prevents enumerating other windows; only fail if GetLastError() != 0 and no windows found.
        if err != 0 {
            return Err(OsCaptureError::CaptureFailed(format!(
                "EnumWindows failed on Win32 desktop (GetLastError={err})"
            )));
        }
    }
    Ok(ctx.windows)
}

/// Inspects a specific HWND directly (including `GetDesktopWindow()`).
pub fn inspect_hwnd(hwnd_id: u64, backend: OsCaptureBackend) -> Result<WindowInfo, OsCaptureError> {
    let hwnd = hwnd_id as usize as HWND;
    if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
        return Err(OsCaptureError::WindowNotFound(format!("HWND {hwnd_id:#x}")));
    }

    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
        return Err(OsCaptureError::CaptureFailed(format!(
            "GetWindowRect failed for HWND {hwnd_id:#x}"
        )));
    }
    let width = (rect.right - rect.left).max(0) as u32;
    let height = (rect.bottom - rect.top).max(0) as u32;
    if width == 0 || height == 0 {
        return Err(OsCaptureError::InvalidDimensions { width, height });
    }

    let title_len = unsafe { GetWindowTextLengthW(hwnd) };
    let title = if title_len > 0 {
        let mut buf = vec![0u16; (title_len as usize) + 1];
        let copied = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..copied.max(0) as usize])
    } else if hwnd == unsafe { GetDesktopWindow() } {
        "Desktop".to_string()
    } else {
        format!("HWND-{hwnd_id:#x}")
    };

    let mut class_buf = [0u16; 256];
    let class_len = unsafe { GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32) };
    let class_name = if class_len > 0 {
        Some(String::from_utf16_lossy(&class_buf[..class_len as usize]))
    } else {
        None
    };

    let mut pid: u32 = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };

    Ok(WindowInfo {
        id: hwnd_id,
        title,
        class_name,
        process_id: pid,
        bounds: WindowRect {
            x: rect.left,
            y: rect.top,
            width,
            height,
        },
        visible: unsafe { IsWindowVisible(hwnd) } != 0,
        minimized: unsafe { IsIconic(hwnd) } != 0,
        backend,
    })
}

pub fn desktop_window_id() -> u64 {
    unsafe { GetDesktopWindow() as usize as u64 }
}

pub struct WindowsWindowCapturer {
    backend: OsCaptureBackend,
    config: Option<OsCaptureConfig>,
    target: Option<WindowInfo>,
    started_at: Option<Instant>,
    seq: u64,
    capturing: bool,
}

impl WindowsWindowCapturer {
    pub fn new() -> Self {
        Self {
            backend: OsCaptureBackend::WindowsGraphicsCapture,
            config: None,
            target: None,
            started_at: None,
            seq: 0,
            capturing: false,
        }
    }

    pub fn with_backend(backend: OsCaptureBackend) -> Self {
        let resolved = match backend {
            OsCaptureBackend::WindowsGraphicsCapture | OsCaptureBackend::WindowsGdi => backend,
            _ => OsCaptureBackend::WindowsGdi,
        };
        Self {
            backend: resolved,
            ..Self::new()
        }
    }

    fn capture_hwnd_pixels(
        hwnd: HWND,
        pixel_format: PixelFormat,
    ) -> Result<(u32, u32, Vec<u8>), OsCaptureError> {
        if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
            return Err(OsCaptureError::WindowNotFound(format!(
                "HWND {:#x}",
                hwnd as usize
            )));
        }

        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return Err(OsCaptureError::CaptureFailed(
                "GetWindowRect returned 0".to_string(),
            ));
        }

        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width == 0 || height == 0 {
            return Err(OsCaptureError::InvalidDimensions { width, height });
        }

        let is_desktop = hwnd == unsafe { GetDesktopWindow() };
        let src_dc = unsafe {
            if is_desktop {
                GetDC(std::ptr::null_mut())
            } else {
                GetWindowDC(hwnd)
            }
        };
        if src_dc.is_null() {
            return Err(OsCaptureError::CaptureFailed(
                "failed to acquire source window HDC".to_string(),
            ));
        }
        let _src_guard = WindowDcGuard {
            hwnd: if is_desktop {
                std::ptr::null_mut()
            } else {
                hwnd
            },
            hdc: src_dc,
        };

        let mem_dc = unsafe { CreateCompatibleDC(src_dc) };
        if mem_dc.is_null() {
            return Err(OsCaptureError::CaptureFailed(
                "CreateCompatibleDC failed".to_string(),
            ));
        }
        let _mem_guard = MemDcGuard { hdc: mem_dc };

        let hbmp = unsafe { CreateCompatibleBitmap(src_dc, width as i32, height as i32) };
        if hbmp.is_null() {
            return Err(OsCaptureError::CaptureFailed(
                "CreateCompatibleBitmap failed".to_string(),
            ));
        }
        let _bmp_guard = BitmapGuard { hbmp };

        let prev_obj = unsafe { SelectObject(mem_dc, hbmp as HGDIOBJ) };
        let printed = if !is_desktop {
            unsafe { PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT) != 0 }
        } else {
            false
        };

        if !printed {
            let blitted = unsafe {
                BitBlt(
                    mem_dc,
                    0,
                    0,
                    width as i32,
                    height as i32,
                    src_dc,
                    0,
                    0,
                    SRCCOPY,
                )
            };
            if blitted == 0 {
                unsafe { SelectObject(mem_dc, prev_obj) };
                return Err(OsCaptureError::CaptureFailed(
                    "PrintWindow and BitBlt both failed".to_string(),
                ));
            }
        }
        unsafe { SelectObject(mem_dc, prev_obj) };

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default(); 1],
        };

        let byte_len = (width as usize) * (height as usize) * 4;
        let mut bgra = vec![0u8; byte_len];
        let scanlines = unsafe {
            GetDIBits(
                mem_dc,
                hbmp,
                0,
                height,
                bgra.as_mut_ptr() as *mut c_void,
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if scanlines == 0 {
            return Err(OsCaptureError::CaptureFailed(
                "GetDIBits returned 0 scanlines".to_string(),
            ));
        }

        // GDI 32bpp DIBs sometimes leave alpha byte 0; normalize opaque alpha if fully zeroed.
        if bgra.as_chunks::<4>().0.iter().all(|px| px[3] == 0) {
            for px in bgra.as_chunks_mut::<4>().0 {
                px[3] = 255;
            }
        }

        let pixels = match pixel_format {
            PixelFormat::Bgra8 => bgra,
            PixelFormat::Rgba8 => {
                let mut rgba = vec![0u8; bgra.len()];
                bgra_to_rgba(&bgra, &mut rgba);
                rgba
            }
        };

        Ok((width, height, pixels))
    }
}

impl Default for WindowsWindowCapturer {
    fn default() -> Self {
        Self::new()
    }
}

impl OsWindowCapturer for WindowsWindowCapturer {
    fn backend(&self) -> OsCaptureBackend {
        self.backend
    }

    fn start(&mut self, config: OsCaptureConfig) -> Result<WindowInfo, OsCaptureError> {
        if let Some(pref) = config.preferred_backend {
            if matches!(
                pref,
                OsCaptureBackend::WindowsGraphicsCapture | OsCaptureBackend::WindowsGdi
            ) {
                self.backend = pref;
            }
        }

        let target = if let Some(hwnd_id) = config.window_id {
            inspect_hwnd(hwnd_id, self.backend)?
        } else {
            let windows = list_windows()?;
            if let Some(title) = config.window_title.as_deref() {
                find_matching_window(&windows, None, Some(title))
                    .ok_or_else(|| OsCaptureError::WindowNotFound(title.to_string()))?
            } else if let Some(first) = windows.into_iter().find(|w| !w.minimized) {
                first
            } else {
                inspect_hwnd(desktop_window_id(), self.backend)?
            }
        };

        self.target = Some(target.clone());
        self.config = Some(config);
        self.started_at = Some(Instant::now());
        self.seq = 0;
        self.capturing = true;
        Ok(target)
    }

    fn capture_frame(&mut self) -> Result<CaptureFrame, OsCaptureError> {
        if !self.capturing {
            return Err(OsCaptureError::NotStarted);
        }
        let target = self.target.as_ref().ok_or(OsCaptureError::NotStarted)?;
        let pixel_format = self
            .config
            .as_ref()
            .map(|c| c.pixel_format)
            .unwrap_or(PixelFormat::Rgba8);

        let hwnd = target.id as usize as HWND;
        let (width, height, data) = Self::capture_hwnd_pixels(hwnd, pixel_format)?;
        let elapsed_ms = self
            .started_at
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(0);
        let monotonic_seq = self.seq;
        self.seq += 1;

        Ok(CaptureFrame {
            width,
            height,
            stride: width * 4,
            pixel_format,
            timestamp_ms: elapsed_ms,
            monotonic_seq,
            data,
        })
    }

    fn stop(&mut self) -> Result<(), OsCaptureError> {
        self.capturing = false;
        Ok(())
    }

    fn target_window(&self) -> Option<&WindowInfo> {
        self.target.as_ref()
    }

    fn is_capturing(&self) -> bool {
        self.capturing
    }
}
