use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::error::EncodeError;

/// GPL-free encoder backends supported by `recorder-encode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EncoderBackend {
    VideoToolbox,
    MediaFoundation,
    Nvenc,
    Qsv,
    Vaapi,
    OpenH264,
    SvtAv1,
}

impl EncoderBackend {
    pub fn ffmpeg_h264_or_av1_name(self) -> &'static str {
        match self {
            Self::VideoToolbox => "h264_videotoolbox",
            Self::MediaFoundation => "h264_mf",
            Self::Nvenc => "h264_nvenc",
            Self::Qsv => "h264_qsv",
            Self::Vaapi => "h264_vaapi",
            Self::OpenH264 => "libopenh264",
            Self::SvtAv1 => "libsvtav1",
        }
    }

    pub fn tier(self) -> EncoderTier {
        match self {
            Self::OpenH264 | Self::SvtAv1 => EncoderTier::LgplSoftware,
            _ => EncoderTier::Hardware,
        }
    }
}

pub fn available_safe_backends() -> &'static [EncoderBackend] {
    &[
        EncoderBackend::VideoToolbox,
        EncoderBackend::MediaFoundation,
        EncoderBackend::Nvenc,
        EncoderBackend::Qsv,
        EncoderBackend::Vaapi,
        EncoderBackend::OpenH264,
        EncoderBackend::SvtAv1,
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EncoderTier {
    Hardware,
    LgplSoftware,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodecKind {
    H264,
    Av1,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbedEncoder {
    pub name: String,
    pub codec: VideoCodecKind,
    pub tier: EncoderTier,
    pub listed_by_ffmpeg: bool,
    pub functional: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderProbeResult {
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub encoders: Vec<ProbedEncoder>,
    pub selected_h264: Option<String>,
    pub selected_av1: Option<String>,
    pub supports_gif: bool,
    pub supports_webp: bool,
}

/// Safe GPL-free candidate list in platform-aware priority order.
pub fn safe_h264_candidates() -> Vec<(String, EncoderTier)> {
    let mut list = Vec::new();
    if cfg!(target_os = "macos") {
        list.push(("h264_videotoolbox".into(), EncoderTier::Hardware));
    } else if cfg!(target_os = "windows") {
        list.push(("h264_nvenc".into(), EncoderTier::Hardware));
        list.push(("h264_qsv".into(), EncoderTier::Hardware));
        list.push(("h264_mf".into(), EncoderTier::Hardware));
    } else {
        list.push(("h264_nvenc".into(), EncoderTier::Hardware));
        list.push(("h264_qsv".into(), EncoderTier::Hardware));
        list.push(("h264_vaapi".into(), EncoderTier::Hardware));
    }
    list.push(("libopenh264".into(), EncoderTier::LgplSoftware));
    list
}

pub fn safe_av1_candidates() -> Vec<(String, EncoderTier)> {
    let mut list = Vec::new();
    if cfg!(target_os = "windows") || cfg!(target_os = "linux") {
        list.push(("av1_nvenc".into(), EncoderTier::Hardware));
        list.push(("av1_qsv".into(), EncoderTier::Hardware));
        if cfg!(target_os = "linux") {
            list.push(("av1_vaapi".into(), EncoderTier::Hardware));
        }
    }
    list.push(("libsvtav1".into(), EncoderTier::LgplSoftware));
    list
}

pub fn is_safe_encoder_name(name: &str) -> bool {
    matches!(
        name,
        "h264_videotoolbox"
            | "h264_mf"
            | "h264_nvenc"
            | "h264_qsv"
            | "h264_vaapi"
            | "libopenh264"
            | "av1_nvenc"
            | "av1_qsv"
            | "av1_vaapi"
            | "libsvtav1"
    )
}

pub fn find_ffmpeg(custom_path: Option<&Path>) -> Result<PathBuf, EncodeError> {
    if let Some(p) = custom_path {
        if p.exists() {
            return Ok(p.to_path_buf());
        }
        return Err(EncodeError::FfmpegNotFound(format!(
            " at custom ffmpegPath \"{}\"",
            p.display()
        )));
    }

    for env_key in ["ASTRAKE_FFMPEG_PATH", "FFMPEG_PATH"] {
        if let Some(val) = std::env::var_os(env_key) {
            let p = PathBuf::from(val);
            if p.exists() {
                return Ok(p);
            }
        }
    }

    let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    if let Some(found) = find_in_path(exe_name) {
        return Ok(found);
    }

    if cfg!(windows) {
        let win_default = PathBuf::from(r"C:\ffmpeg\bin\ffmpeg.exe");
        if win_default.exists() {
            return Ok(win_default);
        }
    }

    Err(EncodeError::FfmpegNotFound(
        " in PATH (or ASTRAKE_FFMPEG_PATH / FFMPEG_PATH)".to_string(),
    ))
}

pub fn find_ffprobe(ffmpeg_path: &Path) -> Result<PathBuf, EncodeError> {
    if let Some(parent) = ffmpeg_path.parent() {
        let sibling_name = if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        };
        let sibling = parent.join(sibling_name);
        if sibling.exists() {
            return Ok(sibling);
        }
    }

    for env_key in ["ASTRAKE_FFPROBE_PATH", "FFPROBE_PATH"] {
        if let Some(val) = std::env::var_os(env_key) {
            let p = PathBuf::from(val);
            if p.exists() {
                return Ok(p);
            }
        }
    }

    let exe_name = if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" };
    if let Some(found) = find_in_path(exe_name) {
        return Ok(found);
    }

    if cfg!(windows) {
        let win_default = PathBuf::from(r"C:\ffmpeg\bin\ffprobe.exe");
        if win_default.exists() {
            return Ok(win_default);
        }
    }

    Err(EncodeError::FfprobeNotFound(
        " in PATH or sibling to ffmpeg".to_string(),
    ))
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn probe_encoders(custom_ffmpeg: Option<&Path>) -> Result<EncoderProbeResult, EncodeError> {
    let ffmpeg_path = find_ffmpeg(custom_ffmpeg)?;
    let ffprobe_path = find_ffprobe(&ffmpeg_path).unwrap_or_else(|_| PathBuf::from("ffprobe"));

    let out = Command::new(&ffmpeg_path)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|source| EncodeError::Io {
            path: ffmpeg_path.clone(),
            source,
        })?;

    if !out.status.success() {
        return Err(EncodeError::FfmpegFailed {
            code: out.status.code(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        });
    }

    let listing = String::from_utf8_lossy(&out.stdout);
    let has_listed = |enc: &str| -> bool {
        listing.lines().any(|line| {
            let trimmed = line.trim_start();
            // FFmpeg encoder rows look like: " V....D h264_mf ..."
            trimmed
                .split_whitespace()
                .nth(1)
                .is_some_and(|tok| tok == enc)
        })
    };

    let supports_gif = has_listed("gif");
    let supports_webp = has_listed("libwebp_anim") || has_listed("libwebp");

    let mut probed = Vec::new();
    let mut selected_h264: Option<String> = None;
    let mut selected_av1: Option<String> = None;

    for (name, tier) in safe_h264_candidates() {
        let listed = has_listed(&name);
        let (functional, detail) = if listed {
            test_encoder_functional(&ffmpeg_path, &name)
        } else {
            (false, Some("not compiled into this FFmpeg binary".into()))
        };
        if functional && selected_h264.is_none() {
            selected_h264 = Some(name.clone());
        }
        probed.push(ProbedEncoder {
            name,
            codec: VideoCodecKind::H264,
            tier,
            listed_by_ffmpeg: listed,
            functional,
            detail,
        });
    }

    for (name, tier) in safe_av1_candidates() {
        let listed = has_listed(&name);
        let (functional, detail) = if listed {
            test_encoder_functional(&ffmpeg_path, &name)
        } else {
            (false, Some("not compiled into this FFmpeg binary".into()))
        };
        if functional && selected_av1.is_none() {
            selected_av1 = Some(name.clone());
        }
        probed.push(ProbedEncoder {
            name,
            codec: VideoCodecKind::Av1,
            tier,
            listed_by_ffmpeg: listed,
            functional,
            detail,
        });
    }

    Ok(EncoderProbeResult {
        ffmpeg_path: ffmpeg_path.to_string_lossy().into_owned(),
        ffprobe_path: ffprobe_path.to_string_lossy().into_owned(),
        encoders: probed,
        selected_h264,
        selected_av1,
        supports_gif,
        supports_webp,
    })
}

/// Runs a fast 2-frame raw RGBA -> null muxer test to verify an encoder actually initializes
/// on the current host hardware/drivers (e.g. catches missing NVENC driver DLLs).
fn test_encoder_functional(ffmpeg_path: &Path, encoder_name: &str) -> (bool, Option<String>) {
    let mut cmd = Command::new(ffmpeg_path);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-s",
        "128x128",
        "-r",
        "10",
        "-i",
        "pipe:0",
        "-frames:v",
        "2",
        "-c:v",
        encoder_name,
        "-pix_fmt",
        "yuv420p",
        "-f",
        "null",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        return (false, Some("failed to spawn ffmpeg".into()));
    };

    if let Some(mut stdin) = child.stdin.take() {
        let frame = vec![0u8; 128 * 128 * 4];
        let _ = stdin.write_all(&frame);
        let _ = stdin.write_all(&frame);
    }

    match child.wait_with_output() {
        Ok(output) if output.status.success() => (true, None),
        Ok(output) => {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let first_line = err.lines().next().unwrap_or("initialization failed").to_string();
            (false, Some(first_line))
        }
        Err(e) => (false, Some(e.to_string())),
    }
}
