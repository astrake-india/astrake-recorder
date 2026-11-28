use std::fs;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::error::EncodeError;
use crate::probe::{find_ffmpeg, find_ffprobe};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyMediaOptions {
    pub path: String,
    #[serde(default)]
    pub expected_width: Option<u32>,
    #[serde(default)]
    pub expected_height: Option<u32>,
    #[serde(default = "default_min_duration")]
    pub min_duration_sec: f64,
    #[serde(default)]
    pub expected_codec: Option<String>,
    #[serde(default = "default_require_yuv420p")]
    pub require_yuv420p: bool,
    #[serde(default)]
    pub ffmpeg_path: Option<String>,
}

fn default_min_duration() -> f64 {
    0.2
}

fn default_require_yuv420p() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaVerification {
    pub path: String,
    pub codec_name: String,
    pub pix_fmt: String,
    pub width: u32,
    pub height: u32,
    pub duration_sec: f64,
    pub byte_size: u64,
    pub passed: bool,
}

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
    #[serde(default)]
    format: Option<FfprobeFormat>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    #[serde(default)]
    codec_name: Option<String>,
    #[serde(default)]
    pix_fmt: Option<String>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    duration: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    #[serde(default)]
    duration: Option<String>,
}

pub fn verify_media(opts: &VerifyMediaOptions) -> Result<MediaVerification, EncodeError> {
    let media_path = Path::new(&opts.path);
    let meta = fs::metadata(media_path).map_err(|source| EncodeError::Io {
        path: media_path.to_path_buf(),
        source,
    })?;
    if meta.len() == 0 {
        return Err(EncodeError::VerificationFailed {
            path: media_path.to_path_buf(),
            reason: "output file is 0 bytes".into(),
        });
    }

    let custom_ffmpeg = opts.ffmpeg_path.as_deref().map(Path::new);
    let ffprobe_path = if let Ok(ffmpeg) = find_ffmpeg(custom_ffmpeg) {
        find_ffprobe(&ffmpeg)?
    } else {
        find_ffprobe(Path::new("ffmpeg"))?
    };

    let output = Command::new(&ffprobe_path)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,pix_fmt,width,height,duration",
            "-show_entries",
            "format=duration",
            "-of",
            "json",
        ])
        .arg(media_path)
        .output()
        .map_err(|source| EncodeError::Io {
            path: ffprobe_path.clone(),
            source,
        })?;

    if !output.status.success() {
        return Err(EncodeError::FfprobeFailed {
            path: media_path.to_path_buf(),
            message: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }

    let parsed: FfprobeOutput =
        serde_json::from_slice(&output.stdout).map_err(|e| EncodeError::FfprobeFailed {
            path: media_path.to_path_buf(),
            message: format!("invalid ffprobe JSON: {e}"),
        })?;

    let stream = parsed
        .streams
        .into_iter()
        .next()
        .ok_or_else(|| EncodeError::VerificationFailed {
            path: media_path.to_path_buf(),
            reason: "no video stream found".into(),
        })?;

    let codec_name = stream.codec_name.unwrap_or_default();
    let pix_fmt = stream.pix_fmt.unwrap_or_default();
    let width = stream.width.unwrap_or(0);
    let height = stream.height.unwrap_or(0);

    let duration_sec = parsed
        .format
        .and_then(|f| f.duration)
        .or(stream.duration)
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);

    if let Some(exp_codec) = opts.expected_codec.as_deref() {
        if !codec_name.eq_ignore_ascii_case(exp_codec) {
            return Err(EncodeError::VerificationFailed {
                path: media_path.to_path_buf(),
                reason: format!("expected codec \"{exp_codec}\", got \"{codec_name}\""),
            });
        }
    }

    let is_mp4_video = matches!(codec_name.as_str(), "h264" | "av1");
    if opts.require_yuv420p && is_mp4_video && pix_fmt != "yuv420p" {
        return Err(EncodeError::VerificationFailed {
            path: media_path.to_path_buf(),
            reason: format!("expected pix_fmt \"yuv420p\", got \"{pix_fmt}\""),
        });
    }

    if let Some(ew) = opts.expected_width {
        if width != ew {
            return Err(EncodeError::VerificationFailed {
                path: media_path.to_path_buf(),
                reason: format!("expected width {ew}, got {width}"),
            });
        }
    }

    if let Some(eh) = opts.expected_height {
        if height != eh {
            return Err(EncodeError::VerificationFailed {
                path: media_path.to_path_buf(),
                reason: format!("expected height {eh}, got {height}"),
            });
        }
    }

    if duration_sec <= opts.min_duration_sec {
        return Err(EncodeError::VerificationFailed {
            path: media_path.to_path_buf(),
            reason: format!(
                "duration {duration_sec:.3}s is not > minimum {:.3}s",
                opts.min_duration_sec
            ),
        });
    }

    Ok(MediaVerification {
        path: opts.path.clone(),
        codec_name,
        pix_fmt,
        width,
        height,
        duration_sec,
        byte_size: meta.len(),
        passed: true,
    })
}
