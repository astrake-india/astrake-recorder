pub mod error;
pub mod types;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "linux")]
pub mod linux;

pub use error::OsCaptureError;
pub use types::{
    bgra_to_rgba, find_matching_window, CaptureFrame, OsCaptureBackend, OsCaptureConfig,
    OsWindowCapturer, PixelFormat, WindowInfo, WindowRect,
};

pub fn crate_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn supported_backends() -> Vec<OsCaptureBackend> {
    #[cfg(target_os = "windows")]
    {
        vec![
            OsCaptureBackend::WindowsGraphicsCapture,
            OsCaptureBackend::WindowsGdi,
        ]
    }
    #[cfg(target_os = "macos")]
    {
        vec![OsCaptureBackend::ScreenCaptureKit]
    }
    #[cfg(target_os = "linux")]
    {
        vec![OsCaptureBackend::PipeWire, OsCaptureBackend::X11]
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Vec::new()
    }
}

pub fn list_capturable_windows() -> Result<Vec<WindowInfo>, OsCaptureError> {
    #[cfg(target_os = "windows")]
    {
        windows::list_windows()
    }
    #[cfg(target_os = "macos")]
    {
        macos::list_windows()
    }
    #[cfg(target_os = "linux")]
    {
        linux::list_windows()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err(OsCaptureError::UnsupportedPlatform(
            std::env::consts::OS.to_string(),
        ))
    }
}

pub fn create_default_capturer() -> Result<Box<dyn OsWindowCapturer>, OsCaptureError> {
    #[cfg(target_os = "windows")]
    {
        Ok(Box::new(windows::WindowsWindowCapturer::new()))
    }
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(macos::MacOsWindowCapturer::new()))
    }
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux::LinuxWindowCapturer::new()))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err(OsCaptureError::UnsupportedPlatform(
            std::env::consts::OS.to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_populated() {
        assert_eq!(crate_version(), env!("CARGO_PKG_VERSION"));
        assert!(!crate_version().is_empty());
    }

    #[test]
    fn bgra_rgba_roundtrip_and_image_encoding() {
        let bgra = vec![
            10, 20, 200, 255, // B=10, G=20, R=200, A=255
            40, 80, 120, 255, // B=40, G=80, R=120, A=255
            0, 255, 0, 255, // G=255
            255, 0, 0, 255, // B=255
        ];
        let frame = CaptureFrame {
            width: 2,
            height: 2,
            stride: 8,
            pixel_format: PixelFormat::Bgra8,
            timestamp_ms: 16,
            monotonic_seq: 1,
            data: bgra,
        };

        let rgba = frame.to_rgba8().expect("rgba conversion");
        assert_eq!(&rgba[0..4], &[200, 20, 10, 255]);
        assert_eq!(&rgba[4..8], &[120, 80, 40, 255]);

        let png = frame.encode_png().expect("png encoding");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));

        let webp = frame.encode_webp().expect("webp encoding");
        assert_eq!(&webp[0..4], b"RIFF");

        let jpeg = frame.encode_jpeg(85).expect("jpeg encoding");
        assert_eq!(&jpeg[0..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn find_matching_window_prefers_id_then_exact_then_substring() {
        let windows = vec![
            WindowInfo {
                id: 101,
                title: "Astrake Recorder — Settings".to_string(),
                class_name: Some("Chrome_WidgetWin_1".to_string()),
                process_id: 1234,
                bounds: WindowRect {
                    x: 0,
                    y: 0,
                    width: 1280,
                    height: 720,
                },
                visible: true,
                minimized: false,
                backend: OsCaptureBackend::WindowsGraphicsCapture,
            },
            WindowInfo {
                id: 202,
                title: "Astrake".to_string(),
                class_name: Some("TauriWindow".to_string()),
                process_id: 5678,
                bounds: WindowRect {
                    x: 100,
                    y: 100,
                    width: 800,
                    height: 600,
                },
                visible: true,
                minimized: false,
                backend: OsCaptureBackend::WindowsGraphicsCapture,
            },
        ];

        assert_eq!(
            find_matching_window(&windows, Some(101), Some("Astrake")).map(|w| w.id),
            Some(101)
        );
        assert_eq!(
            find_matching_window(&windows, None, Some("astrake")).map(|w| w.id),
            Some(202)
        );
        assert_eq!(
            find_matching_window(&windows, None, Some("settings")).map(|w| w.id),
            Some(101)
        );
        assert!(find_matching_window(&windows, None, Some("missing")).is_none());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_live_enumeration_and_desktop_capture_smoke() {
        let windows = list_capturable_windows().expect("EnumWindows must succeed on Windows");
        // Verify enumeration returns valid structs when windows exist
        for win in &windows {
            assert_ne!(win.id, 0);
            assert!(!win.title.is_empty());
            assert!(win.bounds.width > 0 && win.bounds.height > 0);
        }

        let mut capturer = windows::WindowsWindowCapturer::new();
        assert!(!capturer.is_capturing());
        let desktop_id = windows::desktop_window_id();
        let target = capturer
            .start(OsCaptureConfig {
                window_id: Some(desktop_id),
                pixel_format: PixelFormat::Rgba8,
                ..Default::default()
            })
            .expect("starting capturer on GetDesktopWindow");
        assert!(capturer.is_capturing());
        assert!(target.bounds.width > 0 && target.bounds.height > 0);

        // In interactive desktop sessions BitBlt captures pixels; in headless Session 0
        // BitBlt may return a valid buffer or GDI error depending on session station.
        if let Ok(frame) = capturer.capture_frame() {
            assert_eq!(frame.pixel_format, PixelFormat::Rgba8);
            assert_eq!(frame.width, target.bounds.width);
            assert_eq!(frame.height, target.bounds.height);
            assert_eq!(
                frame.data.len(),
                (frame.width as usize) * (frame.height as usize) * 4
            );
        }
        capturer.stop().expect("stop capturer");
        assert!(!capturer.is_capturing());
    }
}
