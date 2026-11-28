use std::ffi::c_void;
use std::process::Command;
use std::time::Instant;

use crate::error::OsCaptureError;
use crate::types::{
    bgra_to_rgba, find_matching_window, CaptureFrame, OsCaptureBackend, OsCaptureConfig,
    OsWindowCapturer, PixelFormat, WindowInfo, WindowRect,
};

type CFArrayRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFNumberRef = *const c_void;
type CFStringRef = *const c_void;
type CFTypeRef = *const c_void;
type CGDataProviderRef = *const c_void;
type CGImageRef = *const c_void;
type CFDataRef = *const c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
const K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING: u32 = 1 << 0;
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_CF_NUMBER_SINT64_TYPE: isize = 4;
const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGWindowListCreateImage(
        screen_bounds: CGRect,
        list_option: u32,
        window_id: u32,
        image_option: u32,
    ) -> CGImageRef;
    fn CGImageGetWidth(image: CGImageRef) -> usize;
    fn CGImageGetHeight(image: CGImageRef) -> usize;
    fn CGImageGetBytesPerRow(image: CGImageRef) -> usize;
    fn CGImageGetDataProvider(image: CGImageRef) -> CGDataProviderRef;
    fn CGDataProviderCopyData(provider: CGDataProviderRef) -> CFDataRef;
    fn CGImageRelease(image: CGImageRef);
    static CGRectNull: CGRect;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> *const c_void;
    fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
    fn CFStringCreateWithBytes(
        alloc: *const c_void,
        bytes: *const u8,
        num_bytes: isize,
        encoding: u32,
        is_external_representation: u8,
    ) -> CFStringRef;
    fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut i8,
        buffer_size: isize,
        encoding: u32,
    ) -> u8;
    fn CFNumberGetValue(number: CFNumberRef, the_type: isize, value_ptr: *mut c_void) -> u8;
    fn CFDataGetLength(the_data: CFDataRef) -> isize;
    fn CFDataGetBytePtr(the_data: CFDataRef) -> *const u8;
    fn CFRelease(cf: CFTypeRef);
}

unsafe fn cf_string(s: &str) -> CFStringRef {
    CFStringCreateWithBytes(
        std::ptr::null(),
        s.as_ptr(),
        s.len() as isize,
        K_CF_STRING_ENCODING_UTF8,
        0,
    )
}

unsafe fn read_cf_string(ptr: *const c_void) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut buf = vec![0u8; 512];
    let ok = CFStringGetCString(
        ptr as CFStringRef,
        buf.as_mut_ptr() as *mut i8,
        buf.len() as isize,
        K_CF_STRING_ENCODING_UTF8,
    );
    if ok == 0 {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).to_string())
}

unsafe fn read_cf_i64(ptr: *const c_void) -> Option<i64> {
    if ptr.is_null() {
        return None;
    }
    let mut val: i64 = 0;
    let ok = CFNumberGetValue(
        ptr as CFNumberRef,
        K_CF_NUMBER_SINT64_TYPE,
        &mut val as *mut i64 as *mut c_void,
    );
    if ok != 0 {
        Some(val)
    } else {
        None
    }
}

unsafe fn read_cf_f64(ptr: *const c_void) -> Option<f64> {
    if ptr.is_null() {
        return None;
    }
    let mut val: f64 = 0.0;
    let ok = CFNumberGetValue(
        ptr as CFNumberRef,
        K_CF_NUMBER_FLOAT64_TYPE,
        &mut val as *mut f64 as *mut c_void,
    );
    if ok != 0 {
        Some(val)
    } else {
        None
    }
}

/// Enumerates on-screen macOS windows via CoreGraphics (`CGWindowListCopyWindowInfo`),
/// matching window IDs used by ScreenCaptureKit (`SCWindow.windowID`).
pub fn list_windows() -> Result<Vec<WindowInfo>, OsCaptureError> {
    unsafe {
        let array = CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            0,
        );
        if array.is_null() {
            return Err(OsCaptureError::BackendUnavailable {
                backend: "ScreenCaptureKit/CoreGraphics".to_string(),
                reason: "CGWindowListCopyWindowInfo returned null".to_string(),
            });
        }

        let k_number = cf_string("kCGWindowNumber");
        let k_name = cf_string("kCGWindowName");
        let k_owner = cf_string("kCGWindowOwnerName");
        let k_pid = cf_string("kCGWindowOwnerPID");
        let k_bounds = cf_string("kCGWindowBounds");
        let k_x = cf_string("X");
        let k_y = cf_string("Y");
        let k_w = cf_string("Width");
        let k_h = cf_string("Height");

        let count = CFArrayGetCount(array);
        let mut out = Vec::new();

        for idx in 0..count {
            let dict = CFArrayGetValueAtIndex(array, idx) as CFDictionaryRef;
            if dict.is_null() {
                continue;
            }
            let win_num = match read_cf_i64(CFDictionaryGetValue(dict, k_number)) {
                Some(n) if n > 0 => n as u64,
                _ => continue,
            };
            let owner = read_cf_string(CFDictionaryGetValue(dict, k_owner)).unwrap_or_default();
            let title = read_cf_string(CFDictionaryGetValue(dict, k_name))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| owner.clone());
            if title.is_empty() {
                continue;
            }
            let pid = read_cf_i64(CFDictionaryGetValue(dict, k_pid)).unwrap_or(0) as u32;
            let bounds_dict = CFDictionaryGetValue(dict, k_bounds) as CFDictionaryRef;
            let (x, y, w, h) = if !bounds_dict.is_null() {
                (
                    read_cf_f64(CFDictionaryGetValue(bounds_dict, k_x)).unwrap_or(0.0) as i32,
                    read_cf_f64(CFDictionaryGetValue(bounds_dict, k_y)).unwrap_or(0.0) as i32,
                    read_cf_f64(CFDictionaryGetValue(bounds_dict, k_w)).unwrap_or(0.0) as u32,
                    read_cf_f64(CFDictionaryGetValue(bounds_dict, k_h)).unwrap_or(0.0) as u32,
                )
            } else {
                (0, 0, 0, 0)
            };
            if w == 0 || h == 0 {
                continue;
            }

            out.push(WindowInfo {
                id: win_num,
                title,
                class_name: if owner.is_empty() { None } else { Some(owner) },
                process_id: pid,
                bounds: WindowRect {
                    x,
                    y,
                    width: w,
                    height: h,
                },
                visible: true,
                minimized: false,
                backend: OsCaptureBackend::ScreenCaptureKit,
            });
        }

        CFRelease(k_number);
        CFRelease(k_name);
        CFRelease(k_owner);
        CFRelease(k_pid);
        CFRelease(k_bounds);
        CFRelease(k_x);
        CFRelease(k_y);
        CFRelease(k_w);
        CFRelease(k_h);
        CFRelease(array);
        Ok(out)
    }
}

pub fn has_screencapture_cli() -> bool {
    Command::new("screencapture")
        .arg("-h")
        .output()
        .map(|o| o.status.success() || !o.stderr.is_empty())
        .unwrap_or(false)
}

pub struct MacOsWindowCapturer {
    config: Option<OsCaptureConfig>,
    target: Option<WindowInfo>,
    started_at: Option<Instant>,
    seq: u64,
    capturing: bool,
}

impl MacOsWindowCapturer {
    pub fn new() -> Self {
        Self {
            config: None,
            target: None,
            started_at: None,
            seq: 0,
            capturing: false,
        }
    }

    fn capture_cg_window(
        window_id: u32,
        pixel_format: PixelFormat,
    ) -> Result<(u32, u32, u32, Vec<u8>), OsCaptureError> {
        unsafe {
            let image = CGWindowListCreateImage(
                CGRectNull,
                K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW,
                window_id,
                K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING,
            );
            if image.is_null() {
                return Err(OsCaptureError::BackendUnavailable {
                    backend: "ScreenCaptureKit/CoreGraphics".to_string(),
                    reason: format!(
                        "CGWindowListCreateImage returned null for window {window_id} (check Screen Recording permission)"
                    ),
                });
            }

            let width = CGImageGetWidth(image) as u32;
            let height = CGImageGetHeight(image) as u32;
            let bytes_per_row = CGImageGetBytesPerRow(image) as u32;
            let provider = CGImageGetDataProvider(image);
            let data_ref = CGDataProviderCopyData(provider);
            if data_ref.is_null() {
                CGImageRelease(image);
                return Err(OsCaptureError::CaptureFailed(
                    "CGDataProviderCopyData returned null".to_string(),
                ));
            }

            let len = CFDataGetLength(data_ref) as usize;
            let ptr = CFDataGetBytePtr(data_ref);
            let raw = std::slice::from_raw_parts(ptr, len).to_vec();
            CFRelease(data_ref);
            CGImageRelease(image);

            if width == 0 || height == 0 {
                return Err(OsCaptureError::InvalidDimensions { width, height });
            }

            let tight_stride = width * 4;
            let mut tightly_packed = vec![0u8; (tight_stride as usize) * (height as usize)];
            for row in 0..(height as usize) {
                let src_start = row * (bytes_per_row as usize);
                let src_end = src_start + (tight_stride as usize);
                if src_end > raw.len() {
                    return Err(OsCaptureError::CaptureFailed(
                        "CoreGraphics pixel buffer truncated".to_string(),
                    ));
                }
                let dst_start = row * (tight_stride as usize);
                let dst_slice = &mut tightly_packed[dst_start..dst_start + (tight_stride as usize)];
                match pixel_format {
                    PixelFormat::Bgra8 => dst_slice.copy_from_slice(&raw[src_start..src_end]),
                    PixelFormat::Rgba8 => bgra_to_rgba(&raw[src_start..src_end], dst_slice),
                }
            }

            Ok((width, height, tight_stride, tightly_packed))
        }
    }
}

impl Default for MacOsWindowCapturer {
    fn default() -> Self {
        Self::new()
    }
}

impl OsWindowCapturer for MacOsWindowCapturer {
    fn backend(&self) -> OsCaptureBackend {
        OsCaptureBackend::ScreenCaptureKit
    }

    fn start(&mut self, config: OsCaptureConfig) -> Result<WindowInfo, OsCaptureError> {
        let windows = list_windows()?;
        let target = find_matching_window(
            &windows,
            config.window_id,
            config.window_title.as_deref(),
        )
        .or_else(|| windows.into_iter().next())
        .ok_or_else(|| {
            OsCaptureError::WindowNotFound(
                config
                    .window_title
                    .clone()
                    .unwrap_or_else(|| "no visible macOS windows".to_string()),
            )
        })?;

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
        let (width, height, stride, data) = Self::capture_cg_window(target.id as u32, pixel_format)?;
        let timestamp_ms = self
            .started_at
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(0);
        let monotonic_seq = self.seq;
        self.seq += 1;

        Ok(CaptureFrame {
            width,
            height,
            stride,
            pixel_format,
            timestamp_ms,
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
