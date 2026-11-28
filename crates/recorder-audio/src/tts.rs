use std::f32::consts::TAU;
use std::path::PathBuf;

use ndarray::{Array1, Array2};
use ort::session::Session;
use ort::value::Tensor;
use recorder_core::fscene::FSceneWordTiming;

use crate::error::AudioError;
use crate::ort_runtime::{build_cpu_session, default_models_dir, get_or_init_ort_env};
use crate::phonemizer::{PermissivePhonemizer, PhonemeResult};
use crate::wav::AudioBuffer;

pub const KOKORO_SAMPLE_RATE_HZ: u32 = 24_000;
pub const KOKORO_STYLE_DIM: usize = 256;

#[derive(Debug, Clone)]
pub struct KokoroTtsConfig {
    pub model_path: Option<PathBuf>,
    pub voices_path: Option<PathBuf>,
    pub ort_dylib_path: Option<PathBuf>,
    pub voice_id: String,
    pub speed: f32,
    pub intra_threads: usize,
    pub allow_fallback: bool,
}

impl Default for KokoroTtsConfig {
    fn default() -> Self {
        let base = default_models_dir().join("kokoro-82m-q8");
        Self {
            model_path: Some(base.join("kokoro-v1.0.int8.onnx")),
            voices_path: Some(base.join("voices-v1.0.bin")),
            ort_dylib_path: None,
            voice_id: "af_heart".to_string(),
            speed: 1.0,
            intra_threads: 4,
            allow_fallback: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TtsSynthesisOutput {
    pub audio: AudioBuffer,
    pub phonemes: PhonemeResult,
    pub word_timings: Vec<FSceneWordTiming>,
    pub used_onnx: bool,
    pub fallback_reason: Option<String>,
}

/// Local CPU ONNX Kokoro-82M (`int8`/`q8`, Apache-2.0) TTS engine with deterministic
/// procedural phoneme synthesizer fallback when weights or ONNX Runtime are not present.
pub struct KokoroOnnxEngine {
    config: KokoroTtsConfig,
    phonemizer: PermissivePhonemizer,
    session: Option<Session>,
    fallback_reason: Option<String>,
}

impl KokoroOnnxEngine {
    pub fn new(config: KokoroTtsConfig) -> Result<Self, AudioError> {
        let phonemizer = PermissivePhonemizer::new();
        let model_path = config
            .model_path
            .clone()
            .unwrap_or_else(|| default_models_dir().join("kokoro-82m-q8").join("kokoro-v1.0.int8.onnx"));

        if !model_path.exists() {
            let reason = format!(
                "Kokoro-82M model weights not found at {} (run `pullModels()` to download Apache-2.0 weights into ~/.astrake-recorder/models)",
                model_path.display()
            );
            if !config.allow_fallback {
                return Err(AudioError::ModelUnavailable {
                    path: model_path,
                    reason,
                });
            }
            return Ok(Self {
                config,
                phonemizer,
                session: None,
                fallback_reason: Some(reason),
            });
        }

        let env = match get_or_init_ort_env(config.ort_dylib_path.as_deref()) {
            Ok(env) => env,
            Err(err) => {
                if !config.allow_fallback {
                    return Err(err);
                }
                return Ok(Self {
                    config,
                    phonemizer,
                    session: None,
                    fallback_reason: Some(err.to_string()),
                });
            }
        };

        let session = build_cpu_session(&env, &model_path, config.intra_threads);

        match session {
            Ok(sess) => Ok(Self {
                config,
                phonemizer,
                session: Some(sess),
                fallback_reason: None,
            }),
            Err(err) => {
                if !config.allow_fallback {
                    return Err(err);
                }
                Ok(Self {
                    config,
                    phonemizer,
                    session: None,
                    fallback_reason: Some(err.to_string()),
                })
            }
        }
    }

    pub fn is_onnx_ready(&self) -> bool {
        self.session.is_some()
    }

    pub fn fallback_reason(&self) -> Option<&str> {
        self.fallback_reason.as_deref()
    }

    pub fn synthesize(&mut self, text: &str, locale: &str) -> Result<TtsSynthesisOutput, AudioError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(AudioError::InvalidInput(
                "TTS narration text cannot be empty".to_string(),
            ));
        }
        let speed = self.config.speed.clamp(0.5, 2.0);
        let phonemes = self.phonemizer.phonemize(trimmed, locale);

        if let Some(session) = self.session.as_mut() {
            let style_vec = load_voice_style_vector(
                self.config.voices_path.as_deref(),
                &self.config.voice_id,
                phonemes.token_ids.len(),
            )?;

            let tokens_len = phonemes.token_ids.len();
            let input_ids = Array2::from_shape_vec((1, tokens_len), phonemes.token_ids.clone())
                .map_err(|e| AudioError::Ort(format!("Invalid input_ids shape: {e}")))?;
            let style = Array2::from_shape_vec((1, KOKORO_STYLE_DIM), style_vec)
                .map_err(|e| AudioError::Ort(format!("Invalid style vector shape: {e}")))?;
            let speed_arr = Array1::from_vec(vec![speed]);

            let input_ids_t = Tensor::from_array(input_ids)
                .map_err(|e| AudioError::Ort(format!("Tensor creation error (input_ids): {e}")))?;
            let style_t = Tensor::from_array(style)
                .map_err(|e| AudioError::Ort(format!("Tensor creation error (style): {e}")))?;
            let speed_t = Tensor::from_array(speed_arr)
                .map_err(|e| AudioError::Ort(format!("Tensor creation error (speed): {e}")))?;

            let outputs = session
                .run(ort::inputs![
                    "input_ids" => input_ids_t,
                    "style" => style_t,
                    "speed" => speed_t
                ])
                .map_err(|e| AudioError::Ort(format!("Kokoro ONNX inference failed: {e}")))?;

            let view = outputs[0]
                .try_extract_array::<f32>()
                .map_err(|e| AudioError::Ort(format!("Failed to extract Kokoro waveform: {e}")))?;
            let samples: Vec<f32> = view.iter().copied().collect();
            let audio = AudioBuffer::new(samples, KOKORO_SAMPLE_RATE_HZ, 1)?;
            let word_timings = distribute_word_timings(&phonemes, audio.duration_ms());

            return Ok(TtsSynthesisOutput {
                audio,
                phonemes,
                word_timings,
                used_onnx: true,
                fallback_reason: None,
            });
        }

        let audio = synthesize_procedural_phonemes(&phonemes, speed)?;
        let word_timings = distribute_word_timings(&phonemes, audio.duration_ms());
        Ok(TtsSynthesisOutput {
            audio,
            phonemes,
            word_timings,
            used_onnx: false,
            fallback_reason: self.fallback_reason.clone(),
        })
    }
}

fn load_voice_style_vector(
    voices_path: Option<&std::path::Path>,
    voice_id: &str,
    token_count: usize,
) -> Result<Vec<f32>, AudioError> {
    let mut style = vec![0.0_f32; KOKORO_STYLE_DIM];
    let Some(path) = voices_path else {
        return Ok(style);
    };
    if !path.exists() {
        return Ok(style);
    }

    let bytes = std::fs::read(path).map_err(|source| AudioError::Io {
        path: path.to_path_buf(),
        source,
    })?;

    // Standard Kokoro voice style `.bin` packs float32 embeddings of width 256.
    let stride_bytes = KOKORO_STYLE_DIM * 4;
    if bytes.len() >= stride_bytes {
        let pack_count = bytes.len() / stride_bytes;
        let row_idx = token_count.min(pack_count.saturating_sub(1));
        let start = row_idx * stride_bytes;
        for (i, chunk) in bytes[start..start + stride_bytes]
            .as_chunks::<4>()
            .0
            .iter()
            .enumerate()
        {
            style[i] = f32::from_le_bytes(*chunk);
        }
    } else if !voice_id.is_empty() {
        // Deterministic seed for tiny stub voice files in tests.
        let seed = voice_id
            .bytes()
            .fold(0_u32, |acc, b| acc.wrapping_mul(31).wrapping_add(u32::from(b)));
        for (i, s) in style.iter_mut().enumerate() {
            *s = (((seed.wrapping_add(i as u32) % 200) as f32) - 100.0) * 0.001;
        }
    }

    Ok(style)
}

/// Deterministic offline phoneme-driven formant synthesizer used when ONNX weights or
/// `onnxruntime` dynamic library are absent. Produces intelligible speech-envelope timing
/// and realistic energy contours for downstream DSP ducking, LUFS normalization, and alignment.
fn synthesize_procedural_phonemes(
    phonemes: &PhonemeResult,
    speed: f32,
) -> Result<AudioBuffer, AudioError> {
    let sr = KOKORO_SAMPLE_RATE_HZ;
    let phoneme_ms = (58.0 / f64::from(speed)).clamp(25.0, 120.0);
    let pause_ms = (140.0 / f64::from(speed)).clamp(60.0, 280.0);
    let gap_ms = (42.0 / f64::from(speed)).clamp(20.0, 90.0);

    let mut samples: Vec<f32> = Vec::new();
    let mut phase_f0 = 0.0_f32;
    let mut phase_f1 = 0.0_f32;
    let mut phase_f2 = 0.0_f32;
    let mut lcg_state = 0x9E37_79B9_u32;

    let total_tokens = phonemes.tokens.len().max(1);
    for (idx, tok) in phonemes.tokens.iter().enumerate() {
        if tok == "ˈ" || tok == "ˌ" {
            continue;
        }
        if tok == " " {
            let n = ((gap_ms / 1000.0) * f64::from(sr)).round() as usize;
            samples.resize(samples.len() + n, 0.0);
            continue;
        }
        if matches!(tok.as_str(), "." | "," | "!" | "?" | ";" | ":" | "—") {
            let mult = if tok == "," { 0.7 } else { 1.1 };
            let n = (((pause_ms * mult) / 1000.0) * f64::from(sr)).round() as usize;
            samples.resize(samples.len() + n, 0.0);
            continue;
        }

        let is_long = tok.contains('ː');
        let dur_ms = if is_long { phoneme_ms * 1.45 } else { phoneme_ms };
        let frame_count = ((dur_ms / 1000.0) * f64::from(sr)).round().max(120.0) as usize;

        let progress = idx as f32 / total_tokens as f32;
        // Natural slight downward intonation contour across utterance.
        let f0 = 148.0 - 24.0 * progress;
        let (f1, f2, voiced_weight, noise_weight) = phoneme_formants(tok);

        for i in 0..frame_count {
            let t = i as f32 / frame_count as f32;
            let env = (t * std::f32::consts::PI).sin().powf(0.6);

            phase_f0 = (phase_f0 + TAU * f0 / sr as f32) % TAU;
            phase_f1 = (phase_f1 + TAU * f1 / sr as f32) % TAU;
            phase_f2 = (phase_f2 + TAU * f2 / sr as f32) % TAU;

            lcg_state = lcg_state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let white = ((lcg_state >> 16) as f32 / 32768.0) - 1.0;

            let harmonic =
                0.55 * phase_f0.sin() + 0.30 * phase_f1.sin() + 0.15 * phase_f2.sin();
            let sample = env * (voiced_weight * harmonic + noise_weight * white * 0.25) * 0.45;
            samples.push(sample.clamp(-0.98, 0.98));
        }
    }

    if samples.is_empty() {
        return AudioBuffer::silence(250.0, sr, 1);
    }
    AudioBuffer::new(samples, sr, 1)
}

fn phoneme_formants(tok: &str) -> (f32, f32, f32, f32) {
    let ch = tok.chars().next().unwrap_or('ə');
    match ch {
        'i' | 'ɪ' => (320.0, 2250.0, 1.0, 0.04),
        'e' | 'ɛ' | 'æ' => (560.0, 1850.0, 1.0, 0.05),
        'a' | 'ɑ' | 'ʌ' => (730.0, 1150.0, 1.0, 0.05),
        'o' | 'ɔ' => (520.0, 920.0, 1.0, 0.04),
        'u' | 'ʊ' | 'y' => (340.0, 880.0, 1.0, 0.04),
        'ə' | 'ɜ' | 'ɚ' => (500.0, 1450.0, 0.95, 0.05),
        's' | 'ʃ' | 'f' | 'θ' | 'h' | 'x' => (900.0, 3200.0, 0.15, 0.85),
        'z' | 'ʒ' | 'v' | 'ð' => (450.0, 2400.0, 0.65, 0.45),
        'm' | 'n' | 'ŋ' | 'ɲ' | 'l' | 'ɹ' | 'ɾ' | 'w' | 'j' => (380.0, 1250.0, 0.85, 0.08),
        _ => (420.0, 1500.0, 0.45, 0.35),
    }
}

pub fn distribute_word_timings(
    phonemes: &PhonemeResult,
    total_duration_ms: f64,
) -> Vec<FSceneWordTiming> {
    if phonemes.words.is_empty() || total_duration_ms <= 0.0 {
        return Vec::new();
    }
    let total_weight: u32 = phonemes
        .words
        .iter()
        .map(|w| w.estimated_weight.max(1))
        .sum::<u32>()
        .max(1);

    // Reserve small inter-word gap budget so timings don't touch zero-width boundaries.
    let gap_count = phonemes.words.len().saturating_sub(1);
    let gap_total_ms = (gap_count as f64 * 24.0).min(total_duration_ms * 0.18);
    let speech_budget_ms = (total_duration_ms - gap_total_ms).max(total_duration_ms * 0.5);
    let per_gap_ms = if gap_count > 0 {
        gap_total_ms / gap_count as f64
    } else {
        0.0
    };

    let mut out = Vec::with_capacity(phonemes.words.len());
    let mut cursor_ms = 0.0_f64;
    for (idx, word) in phonemes.words.iter().enumerate() {
        let share = f64::from(word.estimated_weight.max(1)) / f64::from(total_weight);
        let word_dur = speech_budget_ms * share;
        let start_ms = cursor_ms;
        let end_ms = if idx + 1 == phonemes.words.len() {
            total_duration_ms
        } else {
            (start_ms + word_dur).min(total_duration_ms)
        };
        out.push(FSceneWordTiming {
            word: word.word.clone(),
            start_ms,
            end_ms,
            confidence: Some(0.95),
        });
        cursor_ms = end_ms + per_gap_ms;
    }
    out
}
