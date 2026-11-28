use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum EncodeError {
    #[error("FFmpeg executable not found{0}")]
    FfmpegNotFound(String),

    #[error("FFprobe executable not found{0}")]
    FfprobeNotFound(String),

    #[error("No GPL-free hardware or LGPL software video encoder available on this host. Probed: {probed}. Install an FFmpeg build with libopenh264/libsvtav1 or a working hardware encoder, or provide ffmpegPath.")]
    NoSafeEncoderAvailable { probed: String },

    #[error("Encoder \"{0}\" is not in the GPL-free encoder allowlist")]
    DisallowedEncoder(String),

    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("FFmpeg execution failed (exit {code:?}): {stderr}")]
    FfmpegFailed { code: Option<i32>, stderr: String },

    #[error("FFprobe failed for {path}: {message}")]
    FfprobeFailed { path: PathBuf, message: String },

    #[error("Media verification failed for {path}: {reason}")]
    VerificationFailed { path: PathBuf, reason: String },

    #[error("Core compositor error: {0}")]
    Core(#[from] recorder_core::CoreError),
}
