use std::io::Cursor;

use image::{ImageEncoder, ImageFormat, RgbImage, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::error::OsCaptureError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OsCaptureBackend {
    ScreenCaptureKit,
    WindowsGraphicsCapture,
    WindowsGdi,
    PipeWire,
    X11,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PixelFormat {
    #[default]
    Rgba8,
    Bgra8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub id: u64,
    pub title: String,
    pub class_name: Option<String>,
    pub process_id: u32,
    pub bounds: WindowRect,
    pub visible: bool,
    pub minimized: bool,
    pub backend: OsCaptureBackend,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsCaptureConfig {
    pub window_id: Option<u64>,
    pub window_title: Option<String>,
    pub pixel_format: PixelFormat,
    pub include_cursor: bool,
    pub target_fps: u32,
    pub preferred_backend: Option<OsCaptureBackend>,
}

impl Default for OsCaptureConfig {
    fn default() -> Self {
        Self {
            window_id: None,
            window_title: None,
            pixel_format: PixelFormat::Rgba8,
            include_cursor: false,
            target_fps: 60,
            preferred_backend: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureFrame {
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub pixel_format: PixelFormat,
    pub timestamp_ms: u64,
    pub monotonic_seq: u64,
    pub data: Vec<u8>,
}

impl CaptureFrame {
    /// Converts pixel buffer into tightly packed RGBA8 bytes (`width * height * 4`).
    pub fn to_rgba8(&self) -> Result<Vec<u8>, OsCaptureError> {
        validate_frame_buffer(self)?;
        let row_bytes = (self.width as usize) * 4;
        let stride = self.stride as usize;
        let mut out = vec![0u8; row_bytes * (self.height as usize)];

        for row in 0..(self.height as usize) {
            let src_row = &self.data[row * stride..row * stride + row_bytes];
            let dst_row = &mut out[row * row_bytes..(row + 1) * row_bytes];
            match self.pixel_format {
                PixelFormat::Rgba8 => dst_row.copy_from_slice(src_row),
                PixelFormat::Bgra8 => bgra_to_rgba(src_row, dst_row),
            }
        }
        Ok(out)
    }

    /// Converts pixel buffer into tightly packed BGRA8 bytes (`width * height * 4`).
    pub fn to_bgra8(&self) -> Result<Vec<u8>, OsCaptureError> {
        validate_frame_buffer(self)?;
        let row_bytes = (self.width as usize) * 4;
        let stride = self.stride as usize;
        let mut out = vec![0u8; row_bytes * (self.height as usize)];

        for row in 0..(self.height as usize) {
            let src_row = &self.data[row * stride..row * stride + row_bytes];
            let dst_row = &mut out[row * row_bytes..(row + 1) * row_bytes];
            match self.pixel_format {
                PixelFormat::Bgra8 => dst_row.copy_from_slice(src_row),
                PixelFormat::Rgba8 => bgra_to_rgba(src_row, dst_row),
            }
        }
        Ok(out)
    }

    pub fn encode_png(&self) -> Result<Vec<u8>, OsCaptureError> {
        let rgba = self.to_rgba8()?;
        let img = RgbaImage::from_raw(self.width, self.height, rgba)
            .ok_or_else(|| OsCaptureError::Encoding("RGBA buffer size mismatch".to_string()))?;
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, ImageFormat::Png)
            .map_err(|e| OsCaptureError::Encoding(e.to_string()))?;
        Ok(buf.into_inner())
    }

    pub fn encode_webp(&self) -> Result<Vec<u8>, OsCaptureError> {
        let rgba = self.to_rgba8()?;
        let img = RgbaImage::from_raw(self.width, self.height, rgba)
            .ok_or_else(|| OsCaptureError::Encoding("RGBA buffer size mismatch".to_string()))?;
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, ImageFormat::WebP)
            .map_err(|e| OsCaptureError::Encoding(e.to_string()))?;
        Ok(buf.into_inner())
    }

    pub fn encode_jpeg(&self, quality: u8) -> Result<Vec<u8>, OsCaptureError> {
        let rgba = self.to_rgba8()?;
        let mut rgb = Vec::with_capacity((self.width as usize) * (self.height as usize) * 3);
        for px in rgba.as_chunks::<4>().0 {
            rgb.extend_from_slice(&px[0..3]);
        }
        let img = RgbImage::from_raw(self.width, self.height, rgb)
            .ok_or_else(|| OsCaptureError::Encoding("RGB buffer size mismatch".to_string()))?;
        let mut out = Vec::new();
        let encoder =
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality.clamp(1, 100));
        encoder
            .write_image(
                img.as_raw(),
                self.width,
                self.height,
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| OsCaptureError::Encoding(e.to_string()))?;
        Ok(out)
    }
}

pub trait OsWindowCapturer: Send {
    fn backend(&self) -> OsCaptureBackend;
    fn start(&mut self, config: OsCaptureConfig) -> Result<WindowInfo, OsCaptureError>;
    fn capture_frame(&mut self) -> Result<CaptureFrame, OsCaptureError>;
    fn stop(&mut self) -> Result<(), OsCaptureError>;
    fn target_window(&self) -> Option<&WindowInfo>;
    fn is_capturing(&self) -> bool;
}

pub fn bgra_to_rgba(src: &[u8], dst: &mut [u8]) {
    for (s, d) in src.as_chunks::<4>().0.iter().zip(dst.as_chunks_mut::<4>().0) {
        d[0] = s[2];
        d[1] = s[1];
        d[2] = s[0];
        d[3] = s[3];
    }
}

pub fn find_matching_window(
    windows: &[WindowInfo],
    window_id: Option<u64>,
    title_query: Option<&str>,
) -> Option<WindowInfo> {
    if let Some(id) = window_id {
        if let Some(found) = windows.iter().find(|w| w.id == id) {
            return Some(found.clone());
        }
    }
    if let Some(query) = title_query {
        let needle = query.trim().to_ascii_lowercase();
        if !needle.is_empty() {
            if let Some(exact) = windows
                .iter()
                .find(|w| w.title.to_ascii_lowercase() == needle)
            {
                return Some(exact.clone());
            }
            if let Some(partial) = windows
                .iter()
                .find(|w| w.title.to_ascii_lowercase().contains(&needle))
            {
                return Some(partial.clone());
            }
        }
    }
    None
}

fn validate_frame_buffer(frame: &CaptureFrame) -> Result<(), OsCaptureError> {
    if frame.width == 0 || frame.height == 0 {
        return Err(OsCaptureError::InvalidDimensions {
            width: frame.width,
            height: frame.height,
        });
    }
    let min_stride = frame.width.saturating_mul(4);
    if frame.stride < min_stride {
        return Err(OsCaptureError::CaptureFailed(format!(
            "stride {} smaller than row byte width {}",
            frame.stride, min_stride
        )));
    }
    let required = (frame.stride as usize) * (frame.height as usize);
    if frame.data.len() < required {
        return Err(OsCaptureError::CaptureFailed(format!(
            "frame buffer truncated: got {} bytes, expected at least {}",
            frame.data.len(),
            required
        )));
    }
    Ok(())
}
