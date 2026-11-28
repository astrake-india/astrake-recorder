use std::process::Command;
use std::time::Instant;

use crate::error::OsCaptureError;
use crate::types::{
    find_matching_window, CaptureFrame, OsCaptureBackend, OsCaptureConfig, OsWindowCapturer,
    PixelFormat, WindowInfo, WindowRect,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxDisplaySession {
    WaylandPipeWire,
    X11,
    Headless,
}

pub fn detect_display_session() -> LinuxDisplaySession {
    let session_type = std::env::var("XDG_SESSION_TYPE")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some() || session_type == "wayland";
    if has_wayland {
        return LinuxDisplaySession::WaylandPipeWire;
    }
    if std::env::var_os("DISPLAY").is_some() || session_type == "x11" {
        return LinuxDisplaySession::X11;
    }
    LinuxDisplaySession::Headless
}

/// Parses `xwininfo -root -tree` lines into `WindowInfo` records.
pub fn parse_xwininfo_tree(stdout: &str) -> Vec<WindowInfo> {
    let mut windows = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("0x") {
            continue;
        }
        let Some((hex_id, rest)) = trimmed.split_once(' ') else {
            continue;
        };
        let Ok(id) = u64::from_str_radix(hex_id.trim_start_matches("0x"), 16) else {
            continue;
        };
        let Some(first_quote) = rest.find('"') else {
            continue;
        };
        let after_first = &rest[first_quote + 1..];
        let Some(second_quote) = after_first.find('"') else {
            continue;
        };
        let title = after_first[..second_quote].trim().to_string();
        if title.is_empty() || title == "(has no name)" {
            continue;
        }
        let geom = &after_first[second_quote + 1..];
        if let Some(bounds) = parse_x11_geometry(geom) {
            if bounds.width > 0 && bounds.height > 0 {
                windows.push(WindowInfo {
                    id,
                    title,
                    class_name: None,
                    process_id: 0,
                    bounds,
                    visible: true,
                    minimized: false,
                    backend: OsCaptureBackend::X11,
                });
            }
        }
    }
    windows
}

fn parse_x11_geometry(segment: &str) -> Option<WindowRect> {
    for token in segment.split_whitespace() {
        let Some((wh, xy)) = token.split_once('+') else {
            continue;
        };
        let Some((w_str, h_str)) = wh.split_once('x') else {
            continue;
        };
        let Ok(width) = w_str.parse::<u32>() else {
            continue;
        };
        let Ok(height) = h_str.parse::<u32>() else {
            continue;
        };
        let mut coords = xy.split('+');
        let x = coords.next()?.parse::<i32>().ok()?;
        let y = coords.next()?.parse::<i32>().ok()?;
        return Some(WindowRect {
            x,
            y,
            width,
            height,
        });
    }
    None
}

/// Parses `pw-dump` JSON output for PipeWire video/window stream nodes.
pub fn parse_pw_dump_nodes(json_text: &str) -> Vec<WindowInfo> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_text) else {
        return Vec::new();
    };
    let Some(items) = val.as_array() else {
        return Vec::new();
    };
    let mut windows = Vec::new();
    for item in items {
        let Some(id) = item.get("id").and_then(|v| v.as_u64()) else {
            continue;
        };
        let props = item.get("info").and_then(|i| i.get("props"));
        let Some(props) = props else {
            continue;
        };
        let media_class = props
            .get("media.class")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !media_class.contains("Video") {
            continue;
        }
        let title = props
            .get("node.description")
            .or_else(|| props.get("node.name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        windows.push(WindowInfo {
            id,
            title,
            class_name: Some(media_class.to_string()),
            process_id: props
                .get("application.process.id")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            bounds: WindowRect {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            },
            visible: true,
            minimized: false,
            backend: OsCaptureBackend::PipeWire,
        });
    }
    windows
}

pub fn list_windows() -> Result<Vec<WindowInfo>, OsCaptureError> {
    match detect_display_session() {
        LinuxDisplaySession::WaylandPipeWire => {
            if let Ok(output) = Command::new("pw-dump").output() {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    let nodes = parse_pw_dump_nodes(&stdout);
                    if !nodes.is_empty() {
                        return Ok(nodes);
                    }
                }
            }
            if let Ok(output) = Command::new("xwininfo").args(["-root", "-tree"]).output() {
                if output.status.success() {
                    return Ok(parse_xwininfo_tree(&String::from_utf8_lossy(&output.stdout)));
                }
            }
            Err(OsCaptureError::BackendUnavailable {
                backend: "PipeWire".to_string(),
                reason: "pw-dump/XWayland window enumeration unavailable".to_string(),
            })
        }
        LinuxDisplaySession::X11 => {
            let output = Command::new("xwininfo")
                .args(["-root", "-tree"])
                .output()
                .map_err(|e| OsCaptureError::BackendUnavailable {
                    backend: "X11".to_string(),
                    reason: format!("failed to run xwininfo: {e}"),
                })?;
            if !output.status.success() {
                return Err(OsCaptureError::BackendUnavailable {
                    backend: "X11".to_string(),
                    reason: String::from_utf8_lossy(&output.stderr).trim().to_string(),
                });
            }
            Ok(parse_xwininfo_tree(&String::from_utf8_lossy(&output.stdout)))
        }
        LinuxDisplaySession::Headless => Err(OsCaptureError::BackendUnavailable {
            backend: "PipeWire/X11".to_string(),
            reason: "no WAYLAND_DISPLAY or DISPLAY environment variable detected".to_string(),
        }),
    }
}

pub struct LinuxWindowCapturer {
    backend: OsCaptureBackend,
    config: Option<OsCaptureConfig>,
    target: Option<WindowInfo>,
    started_at: Option<Instant>,
    seq: u64,
    capturing: bool,
}

impl LinuxWindowCapturer {
    pub fn new() -> Self {
        let backend = match detect_display_session() {
            LinuxDisplaySession::WaylandPipeWire => OsCaptureBackend::PipeWire,
            LinuxDisplaySession::X11 | LinuxDisplaySession::Headless => OsCaptureBackend::X11,
        };
        Self {
            backend,
            config: None,
            target: None,
            started_at: None,
            seq: 0,
            capturing: false,
        }
    }

    fn capture_x11_import(
        window_id: u64,
        pixel_format: PixelFormat,
    ) -> Result<(u32, u32, Vec<u8>), OsCaptureError> {
        let id_arg = format!("{window_id:#x}");
        let output = Command::new("import")
            .args(["-window", &id_arg, "png:-"])
            .output()
            .map_err(|e| OsCaptureError::BackendUnavailable {
                backend: "X11".to_string(),
                reason: format!("ImageMagick 'import' unavailable for X11 window capture: {e}"),
            })?;
        if !output.status.success() {
            return Err(OsCaptureError::CaptureFailed(
                String::from_utf8_lossy(&output.stderr).trim().to_string(),
            ));
        }

        let decoded = image::load_from_memory(&output.stdout)
            .map_err(|e| OsCaptureError::CaptureFailed(format!("PNG decode error: {e}")))?;
        let rgba = decoded.to_rgba8();
        let (width, height) = rgba.dimensions();
        let raw = rgba.into_raw();
        let data = match pixel_format {
            PixelFormat::Rgba8 => raw,
            PixelFormat::Bgra8 => {
                let mut bgra = vec![0u8; raw.len()];
                crate::types::bgra_to_rgba(&raw, &mut bgra);
                bgra
            }
        };
        Ok((width, height, data))
    }
}

impl Default for LinuxWindowCapturer {
    fn default() -> Self {
        Self::new()
    }
}

impl OsWindowCapturer for LinuxWindowCapturer {
    fn backend(&self) -> OsCaptureBackend {
        self.backend
    }

    fn start(&mut self, config: OsCaptureConfig) -> Result<WindowInfo, OsCaptureError> {
        if let Some(pref) = config.preferred_backend {
            if matches!(pref, OsCaptureBackend::PipeWire | OsCaptureBackend::X11) {
                self.backend = pref;
            }
        }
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
                    .unwrap_or_else(|| "no Linux windows found".to_string()),
            )
        })?;

        self.backend = target.backend;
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

        if self.backend == OsCaptureBackend::PipeWire {
            return Err(OsCaptureError::BackendUnavailable {
                backend: "PipeWire".to_string(),
                reason: "Wayland ScreenCast portal frame stream must be opened via xdg-desktop-portal"
                    .to_string(),
            });
        }

        let (width, height, data) = Self::capture_x11_import(target.id, pixel_format)?;
        let timestamp_ms = self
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
