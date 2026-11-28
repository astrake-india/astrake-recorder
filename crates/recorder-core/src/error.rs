use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("JSON parse error in {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },

    #[error("Unsupported .fscene schemaVersion \"{0}\" (expected \"1.0.0\")")]
    UnsupportedSchemaVersion(String),

    #[error("Invalid .fscene bundle: {0}")]
    InvalidScene(String),

    #[error("Image decode error for {path}: {message}")]
    ImageDecode { path: PathBuf, message: String },

    #[error("Image resize error: {0}")]
    Resize(String),

    #[error("Invalid render configuration: {0}")]
    InvalidConfig(String),
}
