use std::path::PathBuf;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("JSON parse error at {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },

    #[error("Audio decode error: {0}")]
    Decode(String),

    #[error("WAV format error: {0}")]
    WavFormat(String),

    #[error("Resampling error: {0}")]
    Resample(String),

    #[error("Loudness analysis error: {0}")]
    Loudness(String),

    #[error("ONNX Runtime shared library unavailable: {0}")]
    RuntimeUnavailable(String),

    #[error("Model weights unavailable at {path}: {reason}")]
    ModelUnavailable { path: PathBuf, reason: String },

    #[error("ONNX inference error: {0}")]
    Ort(String),

    #[error("Invalid audio input: {0}")]
    InvalidInput(String),
}
