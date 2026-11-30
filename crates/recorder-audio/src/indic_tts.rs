use std::collections::HashMap;
use std::path::{Path, PathBuf};

use ndarray::{Array0, Array1, Array2};
use ort::session::Session;
use ort::value::Tensor;
use recorder_core::fscene::FSceneWordTiming;

use crate::error::AudioError;
use crate::ort_runtime::{build_cpu_session, default_models_dir, get_or_init_ort_env};
use crate::wav::AudioBuffer;

pub const INDIC_SAMPLE_RATE_HZ: u32 = 22_050;
pub const INDIC_MAX_CHUNK_CHARS: usize = 160;

#[derive(Debug, Clone)]
pub struct IndicTtsConfig {
    pub models_dir: Option<PathBuf>,
    pub model_path: Option<PathBuf>,
    pub tokens_path: Option<PathBuf>,
    pub ort_dylib_path: Option<PathBuf>,
    pub speaker_id: i64,
    pub emotion_id: i64,
    pub speed: f32,
    pub noise_scale: f32,
    pub noise_scale_w: f32,
    pub intra_threads: usize,
    pub allow_fallback: bool,
}

impl Default for IndicTtsConfig {
    fn default() -> Self {
        let base = default_models_dir().join("indic-rasa-13");
        Self {
            models_dir: None,
            model_path: Some(base.join("model.onnx")),
            tokens_path: Some(base.join("tokens.txt")),
            ort_dylib_path: None,
            speaker_id: 0,
            emotion_id: 0,
            speed: 1.0,
            noise_scale: 0.667,
            noise_scale_w: 0.8,
            intra_threads: 4,
            allow_fallback: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct IndicSynthesisOutput {
    pub audio: AudioBuffer,
    pub word_timings: Vec<FSceneWordTiming>,
    pub used_onnx: bool,
    pub fallback_reason: Option<String>,
}

/// Offline 13-language Indic VITS ONNX TTS engine (`ai4bharat/vits_rasa_13`, CC-BY-4.0)
/// executing purely via native `ort` CPU inference with Unicode `tokens.txt` mapping (zero GPL deps).
pub struct IndicVitsOnnxEngine {
    config: IndicTtsConfig,
    tokens: HashMap<String, i64>,
    session: Option<Session>,
    expects_emotion_id: bool,
    fallback_reason: Option<String>,
}

impl IndicVitsOnnxEngine {
    pub fn new(config: IndicTtsConfig) -> Result<Self, AudioError> {
        let pack_dir = resolve_indic_pack_dir(&config);
        let model_path = config
            .model_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("model.onnx"));
        let tokens_path = config
            .tokens_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("tokens.txt"));

        if !model_path.exists() || !tokens_path.exists() {
            let reason = format!(
                "Indic Rasa-13 weights or tokens missing under {} (run `astrake-recorder models pull indic-rasa-13`)",
                pack_dir.display()
            );
            if !config.allow_fallback {
                return Err(AudioError::ModelUnavailable {
                    path: if !model_path.exists() {
                        model_path
                    } else {
                        tokens_path
                    },
                    reason,
                });
            }
            return Ok(Self {
                config,
                tokens: HashMap::new(),
                session: None,
                expects_emotion_id: false,
                fallback_reason: Some(reason),
            });
        }

        let tokens = parse_sherpa_tokens_file(&tokens_path)?;

        let ort_env = match get_or_init_ort_env(config.ort_dylib_path.as_deref()) {
            Ok(env) => env,
            Err(err) => {
                let reason = format!("ONNX Runtime unavailable for Indic Rasa-13: {err}");
                if !config.allow_fallback {
                    return Err(err);
                }
                return Ok(Self {
                    config,
                    tokens,
                    session: None,
                    expects_emotion_id: false,
                    fallback_reason: Some(reason),
                });
            }
        };

        let session = match build_cpu_session(&ort_env, &model_path, config.intra_threads) {
            Ok(s) => s,
            Err(err) => {
                let reason = format!("Failed to load Indic Rasa-13 ONNX model: {err}");
                if !config.allow_fallback {
                    return Err(err);
                }
                return Ok(Self {
                    config,
                    tokens,
                    session: None,
                    expects_emotion_id: false,
                    fallback_reason: Some(reason),
                });
            }
        };

        let expects_emotion_id = session
            .inputs()
            .iter()
            .any(|inp| inp.name() == "emotion_id");

        Ok(Self {
            config,
            tokens,
            session: Some(session),
            expects_emotion_id,
            fallback_reason: None,
        })
    }

    pub fn is_onnx_ready(&self) -> bool {
        self.session.is_some() && !self.tokens.is_empty()
    }

    pub fn synthesize(&mut self, text: &str) -> Result<IndicSynthesisOutput, AudioError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(AudioError::InvalidInput(
                "Indic TTS narration text cannot be empty".to_string(),
            ));
        }

        let speed = self.config.speed.clamp(0.5, 2.0);
        let sid = self.config.speaker_id.clamp(0, 1023);
        let eid = self.config.emotion_id.clamp(0, 31);
        let noise_scale = self.config.noise_scale;
        let noise_scale_w = self.config.noise_scale_w;
        let length_scale = 1.0_f32 / speed;

        let Some(session) = self.session.as_mut() else {
            return Err(AudioError::RuntimeUnavailable(
                self.fallback_reason
                    .clone()
                    .unwrap_or_else(|| "Indic Rasa-13 ONNX session unavailable".to_string()),
            ));
        };

        let chunks = split_text_for_indic(trimmed, INDIC_MAX_CHUNK_CHARS);
        let mut combined_samples: Vec<f32> = Vec::new();
        let mut combined_words: Vec<FSceneWordTiming> = Vec::new();
        let mut cursor_ms = 0.0_f64;

        for (idx, chunk) in chunks.iter().enumerate() {
            let token_ids = encode_indic_tokens(chunk, &self.tokens, true);
            if token_ids.len() < 3 {
                continue;
            }
            let seq_len = token_ids.len() as i64;
            let x_t = Tensor::from_array(
                Array2::from_shape_vec((1, token_ids.len()), token_ids)
                    .map_err(|e| AudioError::Ort(format!("Invalid Indic x shape: {e}")))?,
            )
            .map_err(|e| AudioError::Ort(format!("Tensor creation (x): {e}")))?;
            let x_len_t = Tensor::from_array(Array1::from_vec(vec![seq_len]))
                .map_err(|e| AudioError::Ort(format!("Tensor creation (x_length): {e}")))?;
            let noise_scale_t = Tensor::from_array(Array0::from_elem((), noise_scale))
                .map_err(|e| AudioError::Ort(format!("Tensor creation (noise_scale): {e}")))?;
            let length_scale_t = Tensor::from_array(Array0::from_elem((), length_scale))
                .map_err(|e| AudioError::Ort(format!("Tensor creation (length_scale): {e}")))?;
            let noise_scale_w_t = Tensor::from_array(Array0::from_elem((), noise_scale_w))
                .map_err(|e| AudioError::Ort(format!("Tensor creation (noise_scale_w): {e}")))?;
            let sid_t = Tensor::from_array(Array1::from_vec(vec![sid]))
                .map_err(|e| AudioError::Ort(format!("Tensor creation (sid): {e}")))?;

            let outputs = if self.expects_emotion_id {
                let eid_t = Tensor::from_array(Array1::from_vec(vec![eid]))
                    .map_err(|e| AudioError::Ort(format!("Tensor creation (emotion_id): {e}")))?;
                session
                    .run(ort::inputs![
                        "x" => x_t,
                        "x_length" => x_len_t,
                        "noise_scale" => noise_scale_t,
                        "length_scale" => length_scale_t,
                        "noise_scale_w" => noise_scale_w_t,
                        "sid" => sid_t,
                        "emotion_id" => eid_t,
                    ])
                    .map_err(|e| AudioError::Ort(format!("Indic VITS ONNX inference failed: {e}")))?
            } else {
                session
                    .run(ort::inputs![
                        "x" => x_t,
                        "x_length" => x_len_t,
                        "noise_scale" => noise_scale_t,
                        "length_scale" => length_scale_t,
                        "noise_scale_w" => noise_scale_w_t,
                        "sid" => sid_t,
                    ])
                    .map_err(|e| AudioError::Ort(format!("Indic VITS ONNX inference failed: {e}")))?
            };

            let view = outputs[0]
                .try_extract_array::<f32>()
                .map_err(|e| AudioError::Ort(format!("Failed to extract Indic waveform: {e}")))?;
            let chunk_samples: Vec<f32> = view.iter().copied().collect();
            let chunk_dur_ms =
                (chunk_samples.len() as f64 / f64::from(INDIC_SAMPLE_RATE_HZ)) * 1000.0;
            combined_samples.extend_from_slice(&chunk_samples);

            for mut w in align_indic_words(chunk, chunk_dur_ms) {
                w.start_ms += cursor_ms;
                w.end_ms += cursor_ms;
                combined_words.push(w);
            }
            cursor_ms += chunk_dur_ms;

            if idx + 1 < chunks.len() {
                let pause_ms = 140.0 / f64::from(speed);
                let pause_samples =
                    ((pause_ms / 1000.0) * f64::from(INDIC_SAMPLE_RATE_HZ)).round() as usize;
                combined_samples.resize(combined_samples.len() + pause_samples, 0.0);
                cursor_ms += (pause_samples as f64 / f64::from(INDIC_SAMPLE_RATE_HZ)) * 1000.0;
            }
        }

        let audio = AudioBuffer::new(combined_samples, INDIC_SAMPLE_RATE_HZ, 1)?;
        Ok(IndicSynthesisOutput {
            audio,
            word_timings: combined_words,
            used_onnx: true,
            fallback_reason: None,
        })
    }
}

fn resolve_indic_pack_dir(config: &IndicTtsConfig) -> PathBuf {
    if let Some(dir) = config.models_dir.as_ref() {
        return dir.join("indic-rasa-13");
    }
    if let Some(mp) = config.model_path.as_ref() {
        if let Some(parent) = mp.parent() {
            return parent.to_path_buf();
        }
    }
    default_models_dir().join("indic-rasa-13")
}

/// Parses sherpa-onnx `tokens.txt` lines (`<symbol> <id>`), using `rsplit_once(' ')` so
/// the literal space token line (`"  16"`) is preserved as symbol `" "`.
pub fn parse_sherpa_tokens_file(path: &Path) -> Result<HashMap<String, i64>, AudioError> {
    let raw = std::fs::read_to_string(path).map_err(|source| AudioError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut map = HashMap::new();
    for line in raw.lines() {
        let clean = line.trim_end_matches('\r');
        if clean.is_empty() {
            continue;
        }
        if let Some((sym, id_str)) = clean.rsplit_once(' ') {
            if !sym.is_empty() {
                if let Ok(id) = id_str.trim().parse::<i64>() {
                    map.insert(sym.to_string(), id);
                }
            }
        }
    }
    Ok(map)
}

/// Encodes text into sherpa-onnx VITS token IDs with optional `add_blank = 1` interleaving.
/// Strips trailing sentence punctuation (`।`, `.`, `!`, `?`) per sherpa-onnx-vits-rasa-13 notes
/// so trailing noise frames are avoided.
pub fn encode_indic_tokens(
    text: &str,
    vocab: &HashMap<String, i64>,
    add_blank: bool,
) -> Vec<i64> {
    let clean = text
        .trim()
        .trim_end_matches(['.', '!', '?', '।', '॥'])
        .trim();
    let mut ids: Vec<i64> = Vec::new();
    if add_blank {
        ids.push(0);
    }
    for ch in clean.chars() {
        let mut buf = [0_u8; 4];
        let s = ch.encode_utf8(&mut buf);
        let matched = vocab.get(s).copied().or_else(|| {
            if ch == '।' || ch == '॥' {
                vocab.get(".").copied()
            } else if ch == '—' {
                vocab.get("-").copied()
            } else {
                None
            }
        });
        if let Some(id) = matched {
            ids.push(id);
            if add_blank {
                ids.push(0);
            }
        }
    }
    ids
}

fn split_text_for_indic(text: &str, max_chars: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return vec![trimmed.to_string()];
    }
    let mut chunks = Vec::new();
    let mut cur = String::new();
    for ch in trimmed.chars() {
        cur.push(ch);
        if matches!(ch, '.' | '!' | '?' | '।' | '॥' | '\n')
            || (cur.chars().count() >= max_chars && matches!(ch, ',' | ';' | ' '))
        {
            let s = cur.trim().to_string();
            if !s.is_empty() {
                chunks.push(s);
            }
            cur.clear();
        }
    }
    let rem = cur.trim().to_string();
    if !rem.is_empty() {
        chunks.push(rem);
    }
    chunks
}

fn align_indic_words(text: &str, total_dur_ms: f64) -> Vec<FSceneWordTiming> {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() || total_dur_ms <= 0.0 {
        return Vec::new();
    }
    let weights: Vec<usize> = words
        .iter()
        .map(|w| w.chars().filter(|c| c.is_alphanumeric()).count().max(2))
        .collect();
    let total_w: usize = weights.iter().sum::<usize>().max(1);
    let mut cursor = 0.0_f64;
    let mut out = Vec::with_capacity(words.len());
    for (idx, word) in words.iter().enumerate() {
        let dur = (weights[idx] as f64 / total_w as f64) * total_dur_ms;
        let start_ms = (cursor * 100.0).round() / 100.0;
        cursor += dur;
        let end_ms = ((cursor.min(total_dur_ms)) * 100.0).round() / 100.0;
        out.push(FSceneWordTiming {
            word: (*word).to_string(),
            start_ms,
            end_ms,
            confidence: Some(0.8),
        });
    }
    out
}
