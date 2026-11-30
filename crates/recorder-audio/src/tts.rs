use std::collections::HashMap;
use std::f32::consts::TAU;
use std::path::{Path, PathBuf};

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
pub const KOKORO_MAX_CHUNK_TOKENS: usize = 450;

#[derive(Debug, Clone)]
pub struct KokoroTtsConfig {
    pub models_dir: Option<PathBuf>,
    pub model_path: Option<PathBuf>,
    pub voices_path: Option<PathBuf>,
    pub tokenizer_path: Option<PathBuf>,
    pub ort_dylib_path: Option<PathBuf>,
    pub voice_id: String,
    pub speed: f32,
    pub intra_threads: usize,
    pub allow_fallback: bool,
    pub pronunciation_overrides: HashMap<String, String>,
}

impl Default for KokoroTtsConfig {
    fn default() -> Self {
        let base = default_models_dir().join("kokoro-82m-q8");
        Self {
            models_dir: None,
            model_path: Some(base.join("kokoro-v1.0.int8.onnx")),
            voices_path: Some(base.join("voices-v1.0.bin")),
            tokenizer_path: Some(base.join("tokenizer.json")),
            ort_dylib_path: None,
            voice_id: "af_heart".to_string(),
            speed: 1.0,
            intra_threads: 4,
            allow_fallback: true,
            pronunciation_overrides: HashMap::new(),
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
    pack_dir: PathBuf,
    phonemizer: PermissivePhonemizer,
    session: Option<Session>,
    fallback_reason: Option<String>,
}

impl KokoroOnnxEngine {
    pub fn new(config: KokoroTtsConfig) -> Result<Self, AudioError> {
        let pack_dir = resolve_kokoro_pack_dir(&config);
        let mut phonemizer = PermissivePhonemizer::new();

        let tok_path = config
            .tokenizer_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("tokenizer.json"));
        if tok_path.exists() {
            let _ = phonemizer.load_tokenizer_json(&tok_path);
        } else {
            let pack_tok = pack_dir.join("tokenizer.json");
            if pack_tok.exists() {
                let _ = phonemizer.load_tokenizer_json(&pack_tok);
            }
        }

        let us_gold = pack_dir.join("us_gold.json");
        if us_gold.exists() {
            let _ = phonemizer.load_misaki_lexicon(&us_gold, false);
        }
        let gb_gold = pack_dir.join("gb_gold.json");
        if gb_gold.exists() {
            let _ = phonemizer.load_misaki_lexicon(&gb_gold, true);
        }
        if !config.pronunciation_overrides.is_empty() {
            phonemizer.set_pronunciation_overrides(config.pronunciation_overrides.clone());
        }

        let model_path = config
            .model_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("kokoro-v1.0.int8.onnx"));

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
                pack_dir,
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
                    pack_dir,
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
                pack_dir,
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
                    pack_dir,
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

    pub fn phonemizer(&self) -> &PermissivePhonemizer {
        &self.phonemizer
    }

    pub fn synthesize(&mut self, text: &str, locale: &str) -> Result<TtsSynthesisOutput, AudioError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(AudioError::InvalidInput(
                "TTS narration text cannot be empty".to_string(),
            ));
        }
        let speed = self.config.speed.clamp(0.5, 2.0);
        let full_phonemes = self.phonemizer.phonemize(trimmed, locale);
        let chunks = split_text_for_kokoro(&self.phonemizer, trimmed, locale, KOKORO_MAX_CHUNK_TOKENS);

        if let Some(session) = self.session.as_mut() {
            let voices_file = resolve_voice_file_path(
                &self.pack_dir,
                self.config.voices_path.as_deref(),
                &self.config.voice_id,
            );
            let mut combined_samples: Vec<f32> = Vec::new();
            let mut combined_words: Vec<FSceneWordTiming> = Vec::new();
            let mut cursor_ms = 0.0_f64;

            for (idx, chunk_text) in chunks.iter().enumerate() {
                let chunk_phonemes = self.phonemizer.phonemize(chunk_text, locale);
                if chunk_phonemes.token_ids.len() < 2 {
                    continue;
                }
                let style_vec = load_voice_style_vector(
                    voices_file.as_deref(),
                    &self.config.voice_id,
                    chunk_phonemes.tokens.len(),
                )?;

                let tokens_len = chunk_phonemes.token_ids.len();
                let input_ids =
                    Array2::from_shape_vec((1, tokens_len), chunk_phonemes.token_ids.clone())
                        .map_err(|e| AudioError::Ort(format!("Invalid input_ids shape: {e}")))?;
                let style = Array2::from_shape_vec((1, KOKORO_STYLE_DIM), style_vec)
                    .map_err(|e| AudioError::Ort(format!("Invalid style vector shape: {e}")))?;
                let speed_arr = Array1::from_vec(vec![speed]);

                let input_ids_t = Tensor::from_array(input_ids).map_err(|e| {
                    AudioError::Ort(format!("Tensor creation error (input_ids): {e}"))
                })?;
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
                let chunk_samples: Vec<f32> = view.iter().copied().collect();
                let chunk_dur_ms =
                    (chunk_samples.len() as f64 / f64::from(KOKORO_SAMPLE_RATE_HZ)) * 1000.0;
                combined_samples.extend_from_slice(&chunk_samples);

                let chunk_words = distribute_word_timings(&chunk_phonemes, chunk_dur_ms);
                for mut w in chunk_words {
                    w.start_ms += cursor_ms;
                    w.end_ms += cursor_ms;
                    combined_words.push(w);
                }
                cursor_ms += chunk_dur_ms;

                if idx + 1 < chunks.len() {
                    let pause_ms = if chunk_text.ends_with(',') || chunk_text.ends_with(';') {
                        75.0
                    } else {
                        160.0
                    } / f64::from(speed);
                    let pause_samples =
                        ((pause_ms / 1000.0) * f64::from(KOKORO_SAMPLE_RATE_HZ)).round() as usize;
                    combined_samples.resize(combined_samples.len() + pause_samples, 0.0);
                    cursor_ms += (pause_samples as f64 / f64::from(KOKORO_SAMPLE_RATE_HZ)) * 1000.0;
                }
            }

            let audio = AudioBuffer::new(combined_samples, KOKORO_SAMPLE_RATE_HZ, 1)?;
            return Ok(TtsSynthesisOutput {
                audio,
                phonemes: full_phonemes,
                word_timings: combined_words,
                used_onnx: true,
                fallback_reason: None,
            });
        }

        let audio = synthesize_procedural_phonemes(&full_phonemes, speed)?;
        let word_timings = distribute_word_timings(&full_phonemes, audio.duration_ms());
        Ok(TtsSynthesisOutput {
            audio,
            phonemes: full_phonemes,
            word_timings,
            used_onnx: false,
            fallback_reason: self.fallback_reason.clone(),
        })
    }
}

fn resolve_kokoro_pack_dir(config: &KokoroTtsConfig) -> PathBuf {
    if let Some(dir) = config.models_dir.as_ref() {
        return dir.join("kokoro-82m-q8");
    }
    if let Some(mp) = config.model_path.as_ref() {
        if let Some(parent) = mp.parent() {
            return parent.to_path_buf();
        }
    }
    default_models_dir().join("kokoro-82m-q8")
}

fn resolve_voice_file_path(
    pack_dir: &Path,
    explicit_voices_path: Option<&Path>,
    voice_id: &str,
) -> Option<PathBuf> {
    let clean_voice = voice_id.trim();
    if let Some(vp) = explicit_voices_path {
        let is_generic_default = vp
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("voices-v1.0.bin"));
        if !is_generic_default && vp.exists() {
            return Some(vp.to_path_buf());
        }
    }
    if !clean_voice.is_empty() {
        let specific = pack_dir.join("voices").join(format!("{clean_voice}.bin"));
        if specific.exists() {
            return Some(specific);
        }
        let flat_specific = pack_dir.join(format!("{clean_voice}.bin"));
        if flat_specific.exists() {
            return Some(flat_specific);
        }
    }
    if let Some(vp) = explicit_voices_path {
        if vp.exists() {
            return Some(vp.to_path_buf());
        }
    }
    let fallback = pack_dir.join("voices-v1.0.bin");
    if fallback.exists() {
        Some(fallback)
    } else {
        None
    }
}

/// Splits long narration into sentence/clause chunks guaranteed to stay within `max_tokens`.
pub fn split_text_for_kokoro(
    phonemizer: &PermissivePhonemizer,
    text: &str,
    locale: &str,
    max_tokens: usize,
) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let full = phonemizer.phonemize(trimmed, locale);
    if full.tokens.len() <= max_tokens {
        return vec![trimmed.to_string()];
    }

    let mut sentences: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in trimmed.chars() {
        cur.push(ch);
        if matches!(ch, '.' | '!' | '?' | '।' | '\n') {
            let s = cur.trim().to_string();
            if !s.is_empty() {
                sentences.push(s);
            }
            cur.clear();
        }
    }
    if !cur.trim().is_empty() {
        sentences.push(cur.trim().to_string());
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut buffer = String::new();
    for sent in sentences {
        let candidate = if buffer.is_empty() {
            sent.clone()
        } else {
            format!("{buffer} {sent}")
        };
        if phonemizer.phonemize(&candidate, locale).tokens.len() <= max_tokens {
            buffer = candidate;
            continue;
        }
        if !buffer.is_empty() {
            chunks.push(std::mem::take(&mut buffer));
        }
        if phonemizer.phonemize(&sent, locale).tokens.len() <= max_tokens {
            buffer = sent;
        } else {
            // Split oversized single sentence by words cleanly.
            let mut word_buf = String::new();
            for word in sent.split_whitespace() {
                let cand = if word_buf.is_empty() {
                    word.to_string()
                } else {
                    format!("{word_buf} {word}")
                };
                if phonemizer.phonemize(&cand, locale).tokens.len() <= max_tokens {
                    word_buf = cand;
                } else {
                    if !word_buf.is_empty() {
                        chunks.push(std::mem::take(&mut word_buf));
                    }
                    word_buf = word.to_string();
                }
            }
            if !word_buf.is_empty() {
                chunks.push(word_buf);
            }
        }
    }
    if !buffer.is_empty() {
        chunks.push(buffer);
    }

    if chunks.is_empty() {
        vec![trimmed.to_string()]
    } else {
        chunks
    }
}

fn load_voice_style_vector(
    voices_path: Option<&Path>,
    voice_id: &str,
    phoneme_count: usize,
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
        let row_idx = phoneme_count.min(pack_count.saturating_sub(1));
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
/// `onnxruntime` dynamic library are absent.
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
        if tok == "ˈ" || tok == "ˌ" || tok == "ː" {
            continue;
        }
        if tok == " " {
            let n = ((gap_ms / 1000.0) * f64::from(sr)).round() as usize;
            samples.resize(samples.len() + n, 0.0);
            continue;
        }
        if matches!(
            tok.as_str(),
            "." | "," | "!" | "?" | ";" | ":" | "—" | "…" | "\"" | "“" | "”" | "(" | ")"
        ) {
            let mult = if tok == "," { 0.7 } else { 1.1 };
            let n = (((pause_ms * mult) / 1000.0) * f64::from(sr)).round() as usize;
            samples.resize(samples.len() + n, 0.0);
            continue;
        }

        let has_length_after = phonemes
            .tokens
            .get(idx + 1)
            .is_some_and(|next| next == "ː");
        let dur_ms = if has_length_after {
            phoneme_ms * 1.45
        } else {
            phoneme_ms
        };
        let frame_count = ((dur_ms / 1000.0) * f64::from(sr)).round().max(120.0) as usize;

        let progress = idx as f32 / total_tokens as f32;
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
        'i' | 'ɪ' | 'I' => (320.0, 2250.0, 1.0, 0.04),
        'e' | 'ɛ' | 'æ' | 'A' => (560.0, 1850.0, 1.0, 0.05),
        'a' | 'ɑ' | 'ʌ' | 'W' => (730.0, 1150.0, 1.0, 0.05),
        'o' | 'ɔ' | 'O' | 'Y' => (520.0, 920.0, 1.0, 0.04),
        'u' | 'ʊ' | 'y' => (340.0, 880.0, 1.0, 0.04),
        'ə' | 'ɜ' | 'ɚ' | 'ᵊ' | 'ᵻ' => (500.0, 1450.0, 0.95, 0.05),
        's' | 'ʃ' | 'f' | 'θ' | 'h' | 'x' | 'ʧ' => (900.0, 3200.0, 0.15, 0.85),
        'z' | 'ʒ' | 'v' | 'ð' | 'ʤ' => (450.0, 2400.0, 0.65, 0.45),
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
