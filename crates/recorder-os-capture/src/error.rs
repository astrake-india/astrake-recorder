use thiserror::Error;

#[derive(Debug, Error)]
pub enum OsCaptureError {
    #[error("target window not found: {0}")]
    WindowNotFound(String),

    #[error("invalid capture dimensions: {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },

    #[error("capture backend '{backend}' unavailable: {reason}")]
    BackendUnavailable { backend: String, reason: String },

    #[error("OS capture failed: {0}")]
    CaptureFailed(String),

    #[error("capturer has not been started")]
    NotStarted,

    #[error("unsupported platform: {0}")]
    UnsupportedPlatform(String),

    #[error("frame encoding failed: {0}")]
    Encoding(String),
}
