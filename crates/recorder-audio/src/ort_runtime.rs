use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use ort::environment::Environment;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;

use crate::error::AudioError;

static ORT_ENV: OnceLock<Mutex<Option<Environment>>> = OnceLock::new();

/// Resolves the default `~/.astrake-recorder/models` cache directory.
pub fn default_models_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("ASTRAKE_MODELS_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".astrake-recorder").join("models")
}

/// Resolves an ONNX Runtime shared library path from explicit config, `ORT_DYLIB_PATH`,
/// or standard cache/system locations.
pub fn resolve_ort_dylib_path(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.exists() {
            return Some(p.to_path_buf());
        }
    }

    if let Ok(env_path) = std::env::var("ORT_DYLIB_PATH") {
        let candidate = PathBuf::from(env_path.trim());
        if candidate.exists() {
            return Some(candidate);
        }
    }

    let lib_name = if cfg!(target_os = "windows") {
        "onnxruntime.dll"
    } else if cfg!(target_os = "macos") {
        "libonnxruntime.dylib"
    } else {
        "libonnxruntime.so"
    };

    let models_candidate = default_models_dir().join("ort").join(lib_name);
    if models_candidate.exists() {
        return Some(models_candidate);
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(lib_name);
            if sibling.exists() {
                return Some(sibling);
            }
        }
    }

    None
}

/// Initializes or returns the shared dynamic ONNX Runtime [`Environment`].
///
/// Uses `ort`'s `load-dynamic` backend so builds never require static C++ linkage and
/// missing runtime binaries produce an actionable [`AudioError::RuntimeUnavailable`].
pub fn get_or_init_ort_env(explicit_dylib: Option<&Path>) -> Result<Environment, AudioError> {
    let lock = ORT_ENV.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().map_err(|_| {
        AudioError::RuntimeUnavailable("ONNX Runtime environment mutex poisoned".to_string())
    })?;

    if let Some(env) = guard.as_ref() {
        return Ok(env.clone());
    }

    let dylib_path = resolve_ort_dylib_path(explicit_dylib).ok_or_else(|| {
        AudioError::RuntimeUnavailable(format!(
            "ONNX Runtime shared library not found. Set ORT_DYLIB_PATH or place it under {}",
            default_models_dir().join("ort").display()
        ))
    })?;

    let builder = ort::init_from(&dylib_path).map_err(|e| {
        AudioError::RuntimeUnavailable(format!(
            "Failed to load ONNX Runtime from {}: {e}",
            dylib_path.display()
        ))
    })?;

    let env = builder
        .with_name("astrake-recorder-audio")
        .build()
        .map_err(|e| AudioError::Ort(format!("Failed to initialize ORT environment: {e}")))?;

    *guard = Some(env.clone());
    Ok(env)
}

/// Builds a CPU-optimized ONNX Runtime [`Session`] from `model_path`.
pub fn build_cpu_session(
    env: &Environment,
    model_path: &Path,
    intra_threads: usize,
) -> Result<Session, AudioError> {
    let builder = Session::builder(env)
        .map_err(|e| AudioError::Ort(format!("Failed to create ORT SessionBuilder: {e}")))?;
    let builder = builder
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| AudioError::Ort(format!("Failed to set ORT optimization level: {e}")))?;
    let mut builder = builder
        .with_intra_threads(intra_threads.max(1))
        .map_err(|e| AudioError::Ort(format!("Failed to set ORT intra threads: {e}")))?;
    builder
        .commit_from_file(model_path)
        .map_err(|e| AudioError::Ort(format!("Failed to load ONNX session from {}: {e}", model_path.display())))
}
