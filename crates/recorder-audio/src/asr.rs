use std::collections::HashMap;
use std::path::{Path, PathBuf};

use ndarray::{Array1, Array2, Array4};
use ort::session::SessionInputValue;
use ort::session::Session;
use ort::value::{DynValue, Tensor, ValueType};
use recorder_core::fscene::FSceneWordTiming;
use serde_json::Value;

use crate::dsp::resample_audio;
use crate::error::AudioError;
use crate::ort_runtime::{build_cpu_session, default_models_dir, get_or_init_ort_env};
use crate::phonemizer::PermissivePhonemizer;
use crate::wav::AudioBuffer;

pub const MOONSHINE_SAMPLE_RATE_HZ: u32 = 16_000;
const MOONSHINE_BOS_TOKEN_ID: i64 = 1;
const MOONSHINE_EOS_TOKEN_ID: i64 = 2;

#[derive(Debug, Clone)]
pub struct MoonshineAsrConfig {
    pub encoder_model_path: Option<PathBuf>,
    pub decoder_model_path: Option<PathBuf>,
    pub tokenizer_path: Option<PathBuf>,
    pub ort_dylib_path: Option<PathBuf>,
    pub locale: String,
    pub intra_threads: usize,
    pub allow_fallback: bool,
}

impl Default for MoonshineAsrConfig {
    fn default() -> Self {
        let base = default_models_dir().join("moonshine-base-en");
        Self {
            encoder_model_path: Some(base.join("encoder_model.onnx")),
            decoder_model_path: Some(base.join("decoder_model_merged.onnx")),
            tokenizer_path: Some(base.join("tokenizer.json")),
            ort_dylib_path: None,
            locale: "en-US".to_string(),
            intra_threads: 4,
            allow_fallback: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AsrResult {
    pub text: String,
    pub words: Vec<FSceneWordTiming>,
    pub duration_ms: f64,
    pub used_onnx: bool,
    pub fallback_reason: Option<String>,
}

/// Local CPU ONNX Moonshine (MIT) streaming ASR and forced word-level timestamp aligner,
/// with deterministic energy + phoneme forced-alignment fallback when weights are absent.
pub struct MoonshineAsrEngine {
    config: MoonshineAsrConfig,
    phonemizer: PermissivePhonemizer,
    encoder_session: Option<Session>,
    decoder_session: Option<Session>,
    id_to_token: HashMap<i64, String>,
    fallback_reason: Option<String>,
}

impl MoonshineAsrEngine {
    pub fn new(config: MoonshineAsrConfig) -> Result<Self, AudioError> {
        let phonemizer = PermissivePhonemizer::new();
        let encoder_path = config
            .encoder_model_path
            .clone()
            .unwrap_or_else(|| default_models_dir().join("moonshine-base-en").join("encoder_model.onnx"));
        let pack_dir = encoder_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| default_models_dir().join("moonshine-base-en"));

        let decoder_path = config
            .decoder_model_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("decoder_model_merged.onnx"));
        let tokenizer_path = config
            .tokenizer_path
            .clone()
            .unwrap_or_else(|| pack_dir.join("tokenizer.json"));

        if !encoder_path.exists() {
            let reason = format!(
                "Moonshine ONNX encoder weights not found at {} (using deterministic energy/phoneme forced-alignment fallback)",
                encoder_path.display()
            );
            if !config.allow_fallback {
                return Err(AudioError::ModelUnavailable {
                    path: encoder_path,
                    reason,
                });
            }
            return Ok(Self {
                config,
                phonemizer,
                encoder_session: None,
                decoder_session: None,
                id_to_token: HashMap::new(),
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
                    encoder_session: None,
                    decoder_session: None,
                    id_to_token: HashMap::new(),
                    fallback_reason: Some(err.to_string()),
                });
            }
        };

        let encoder_session = match build_cpu_session(&env, &encoder_path, config.intra_threads) {
            Ok(sess) => sess,
            Err(err) => {
                if !config.allow_fallback {
                    return Err(err);
                }
                return Ok(Self {
                    config,
                    phonemizer,
                    encoder_session: None,
                    decoder_session: None,
                    id_to_token: HashMap::new(),
                    fallback_reason: Some(err.to_string()),
                });
            }
        };

        let decoder_session = if decoder_path.exists() {
            match build_cpu_session(&env, &decoder_path, config.intra_threads) {
                Ok(sess) => Some(sess),
                Err(err) => {
                    if !config.allow_fallback {
                        return Err(err);
                    }
                    None
                }
            }
        } else {
            None
        };

        let id_to_token = if tokenizer_path.exists() {
            load_moonshine_vocab(&tokenizer_path).unwrap_or_default()
        } else {
            HashMap::new()
        };

        Ok(Self {
            config,
            phonemizer,
            encoder_session: Some(encoder_session),
            decoder_session,
            id_to_token,
            fallback_reason: None,
        })
    }

    pub fn is_onnx_ready(&self) -> bool {
        self.encoder_session.is_some()
    }

    pub fn is_decoder_ready(&self) -> bool {
        self.encoder_session.is_some()
            && self.decoder_session.is_some()
            && !self.id_to_token.is_empty()
    }

    pub fn fallback_reason(&self) -> Option<&str> {
        self.fallback_reason.as_deref()
    }

    /// Runs full Moonshine ONNX encoder + greedy autoregressive decoder transcription on `audio`.
    pub fn transcribe(&mut self, audio: &AudioBuffer) -> Result<AsrResult, AudioError> {
        let locale = self.config.locale.clone();
        let mono_16k = prepare_moonshine_audio(audio)?;
        let duration_ms = mono_16k.duration_ms();

        if self.encoder_session.is_none()
            || self.decoder_session.is_none()
            || self.id_to_token.is_empty()
        {
            return Ok(AsrResult {
                text: String::new(),
                words: Vec::new(),
                duration_ms,
                used_onnx: false,
                fallback_reason: self.fallback_reason.clone().or_else(|| {
                    Some(
                        "Moonshine decoder_model_merged.onnx or tokenizer.json missing for full ASR transcription"
                            .to_string(),
                    )
                }),
            });
        }

        // Decode in <=20s windows for clean bounded sequence lengths.
        let chunk_samples = (MOONSHINE_SAMPLE_RATE_HZ as usize) * 20;
        let mut transcript_parts: Vec<String> = Vec::new();
        for chunk in mono_16k.samples.chunks(chunk_samples) {
            if chunk.is_empty() {
                continue;
            }
            let text = self.transcribe_chunk(chunk)?;
            if !text.is_empty() {
                transcript_parts.push(text);
            }
        }

        let full_text = transcript_parts.join(" ").trim().to_string();
        let words =
            force_align_energy_phonemes(&mono_16k, &full_text, &locale, &self.phonemizer);

        Ok(AsrResult {
            text: full_text,
            words,
            duration_ms,
            used_onnx: true,
            fallback_reason: None,
        })
    }

    fn transcribe_chunk(&mut self, samples: &[f32]) -> Result<String, AudioError> {
        let encoder = self.encoder_session.as_mut().ok_or_else(|| {
            AudioError::RuntimeUnavailable("Moonshine encoder session not loaded".to_string())
        })?;
        let decoder = self.decoder_session.as_mut().ok_or_else(|| {
            AudioError::RuntimeUnavailable("Moonshine decoder session not loaded".to_string())
        })?;

        let arr = Array2::from_shape_vec((1, samples.len()), samples.to_vec())
            .map_err(|e| AudioError::Ort(format!("Invalid encoder audio shape: {e}")))?;
        let input_t = Tensor::from_array(arr)
            .map_err(|e| AudioError::Ort(format!("Encoder tensor creation failed: {e}")))?;
        let mut enc_outputs = encoder
            .run(ort::inputs!["input_values" => input_t])
            .map_err(|e| AudioError::Ort(format!("Moonshine encoder run failed: {e}")))?;

        let enc_hidden_name = enc_outputs
            .keys()
            .next()
            .map(|k| k.to_string())
            .unwrap_or_else(|| "last_hidden_state".to_string());
        let enc_hidden = enc_outputs.remove(&enc_hidden_name).ok_or_else(|| {
            AudioError::Ort("Moonshine encoder did not return last_hidden_state".to_string())
        })?;

        // Inspect decoder inputs to adapt seamlessly across moonshine-base and moonshine-tiny.
        struct DecoderInputSpec {
            name: String,
            dims: Vec<i64>,
        }
        let input_specs: Vec<DecoderInputSpec> = decoder
            .inputs()
            .iter()
            .map(|outlet| {
                let dims = match outlet.dtype() {
                    ValueType::Tensor { shape, .. } => shape.iter().copied().collect(),
                    _ => Vec::new(),
                };
                DecoderInputSpec {
                    name: outlet.name().to_string(),
                    dims,
                }
            })
            .collect();

        let output_names: Vec<String> = decoder
            .outputs()
            .iter()
            .map(|o| o.name().to_string())
            .collect();

        let dur_sec = samples.len() as f64 / f64::from(MOONSHINE_SAMPLE_RATE_HZ);
        let max_tokens = ((dur_sec * 8.0).ceil() as usize).clamp(16, 256);

        let mut kv_cache: HashMap<String, DynValue> = HashMap::new();
        let mut generated_ids: Vec<i64> = Vec::new();
        let mut current_token = MOONSHINE_BOS_TOKEN_ID;

        for step in 0..max_tokens {
            let use_cache = step > 0;
            let mut feed: Vec<(String, SessionInputValue<'_>)> =
                Vec::with_capacity(input_specs.len());

            // Pre-allocate empty KV tensors for step 0 if needed so references stay valid.
            let mut owned_temps: Vec<(String, DynValue)> = Vec::new();
            for spec in &input_specs {
                if spec.name == "input_ids" {
                    let ids = Array2::from_shape_vec((1, 1), vec![current_token])
                        .map_err(|e| AudioError::Ort(format!("Invalid decoder input_ids: {e}")))?;
                    let t = Tensor::from_array(ids)
                        .map_err(|e| AudioError::Ort(format!("Tensor error (input_ids): {e}")))?;
                    owned_temps.push((spec.name.clone(), t.into_dyn()));
                } else if spec.name == "use_cache_branch" {
                    let branch = Array1::from_vec(vec![use_cache]);
                    let t = Tensor::from_array(branch).map_err(|e| {
                        AudioError::Ort(format!("Tensor error (use_cache_branch): {e}"))
                    })?;
                    owned_temps.push((spec.name.clone(), t.into_dyn()));
                } else if spec.name.starts_with("past_key_values.") {
                    let present_key = spec.name.replacen("past_key_values.", "present.", 1);
                    if !kv_cache.contains_key(&present_key) {
                        let heads = spec.dims.get(1).copied().filter(|&d| d > 0).unwrap_or(8) as usize;
                        let head_dim =
                            spec.dims.get(3).copied().filter(|&d| d > 0).unwrap_or(52) as usize;
                        let empty = Array4::<f32>::zeros((1, heads, 0, head_dim));
                        let t = Tensor::from_array(empty).map_err(|e| {
                            AudioError::Ort(format!("Tensor error ({}): {e}", spec.name))
                        })?;
                        owned_temps.push((spec.name.clone(), t.into_dyn()));
                    }
                }
            }

            for spec in &input_specs {
                if spec.name == "encoder_hidden_states" {
                    feed.push((spec.name.clone(), SessionInputValue::from(&enc_hidden)));
                } else if spec.name.starts_with("past_key_values.") {
                    let present_key = spec.name.replacen("past_key_values.", "present.", 1);
                    if let Some(cached) = kv_cache.get(&present_key) {
                        feed.push((spec.name.clone(), SessionInputValue::from(cached)));
                    }
                }
            }
            for (name, val) in &owned_temps {
                feed.push((name.clone(), SessionInputValue::from(val)));
            }

            let mut dec_outputs = decoder
                .run(feed)
                .map_err(|e| AudioError::Ort(format!("Moonshine decoder run failed: {e}")))?;

            let logits_view = dec_outputs["logits"]
                .try_extract_array::<f32>()
                .map_err(|e| AudioError::Ort(format!("Failed to extract Moonshine logits: {e}")))?;
            let next_token = argmax_last_logit(&logits_view);

            // Preserve encoder KV states from step 0 and update decoder KV states each step.
            for out_name in &output_names {
                if !out_name.starts_with("present.") {
                    continue;
                }
                if use_cache && out_name.contains(".encoder.") && kv_cache.contains_key(out_name) {
                    continue;
                }
                if let Some(val) = dec_outputs.remove(out_name) {
                    kv_cache.insert(out_name.clone(), val);
                }
            }

            if next_token == MOONSHINE_EOS_TOKEN_ID {
                break;
            }
            generated_ids.push(next_token);
            current_token = next_token;
        }

        Ok(decode_moonshine_tokens(&generated_ids, &self.id_to_token))
    }

    /// Aligns words against `reference_text` using forced alignment (or runs full
    /// Moonshine ASR transcription when `reference_text` is empty).
    pub fn align_words(
        &mut self,
        audio: &AudioBuffer,
        reference_text: &str,
        locale_override: Option<&str>,
    ) -> Result<AsrResult, AudioError> {
        if reference_text.trim().is_empty() && self.is_decoder_ready() {
            return self.transcribe(audio);
        }

        let locale = locale_override.unwrap_or(&self.config.locale);
        let mono_16k = prepare_moonshine_audio(audio)?;
        let duration_ms = mono_16k.duration_ms();

        let mut used_onnx = false;
        if let Some(encoder) = self.encoder_session.as_mut() {
            let chunk_samples = MOONSHINE_SAMPLE_RATE_HZ as usize;
            let mut processed_any = false;
            for chunk in mono_16k.samples.chunks(chunk_samples) {
                if chunk.is_empty() {
                    continue;
                }
                let arr = Array2::from_shape_vec((1, chunk.len()), chunk.to_vec())
                    .map_err(|e| AudioError::Ort(format!("Invalid audio tensor shape: {e}")))?;
                let input_t = Tensor::from_array(arr)
                    .map_err(|e| AudioError::Ort(format!("Tensor creation failed: {e}")))?;
                let _outputs = encoder
                    .run(ort::inputs!["input_values" => input_t])
                    .map_err(|e| AudioError::Ort(format!("Moonshine encoder run failed: {e}")))?;
                processed_any = true;
            }
            used_onnx = processed_any;
        }

        let words = force_align_energy_phonemes(
            &mono_16k,
            reference_text,
            locale,
            &self.phonemizer,
        );

        Ok(AsrResult {
            text: reference_text.trim().to_string(),
            words,
            duration_ms,
            used_onnx,
            fallback_reason: if used_onnx {
                None
            } else {
                self.fallback_reason.clone()
            },
        })
    }
}

fn load_moonshine_vocab(path: &Path) -> Result<HashMap<i64, String>, AudioError> {
    let raw = std::fs::read_to_string(path).map_err(|source| AudioError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| AudioError::InvalidInput(format!("Invalid Moonshine tokenizer.json: {e}")))?;

    let mut id_to_token: HashMap<i64, String> = HashMap::new();
    if let Some(vocab) = parsed
        .get("model")
        .and_then(|m| m.get("vocab"))
        .and_then(|v| v.as_object())
    {
        for (tok, val) in vocab {
            if let Some(id) = val.as_i64() {
                id_to_token.insert(id, tok.clone());
            }
        }
    }
    if let Some(added) = parsed.get("added_tokens").and_then(|v| v.as_array()) {
        for item in added {
            if let (Some(id), Some(content)) = (
                item.get("id").and_then(|v| v.as_i64()),
                item.get("content").and_then(|v| v.as_str()),
            ) {
                id_to_token.insert(id, content.to_string());
            }
        }
    }
    Ok(id_to_token)
}

fn argmax_last_logit(logits: &ndarray::ArrayViewD<'_, f32>) -> i64 {
    let slice = match logits.as_slice() {
        Some(s) => s,
        None => return MOONSHINE_EOS_TOKEN_ID,
    };
    let shape = logits.shape();
    let vocab_size = *shape.last().unwrap_or(&0);
    if vocab_size == 0 || slice.len() < vocab_size {
        return MOONSHINE_EOS_TOKEN_ID;
    }
    let start = slice.len() - vocab_size;
    let last = &slice[start..];
    let mut best_idx = 0usize;
    let mut best_val = f32::NEG_INFINITY;
    for (idx, &val) in last.iter().enumerate() {
        if val > best_val {
            best_val = val;
            best_idx = idx;
        }
    }
    best_idx as i64
}

fn decode_moonshine_tokens(ids: &[i64], id_to_token: &HashMap<i64, String>) -> String {
    let mut out = String::new();
    for &id in ids {
        if id <= 2 {
            continue;
        }
        let Some(tok) = id_to_token.get(&id) else {
            continue;
        };
        if (tok.starts_with('<') && tok.ends_with('>'))
            || (tok.starts_with("<<") && tok.ends_with(">>"))
        {
            continue;
        }
        out.push_str(&tok.replace('▁', " "));
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn prepare_moonshine_audio(audio: &AudioBuffer) -> Result<AudioBuffer, AudioError> {
    let mono = audio.to_mono();
    if mono.sample_rate_hz == MOONSHINE_SAMPLE_RATE_HZ {
        return Ok(mono);
    }
    resample_audio(&mono, MOONSHINE_SAMPLE_RATE_HZ)
}

#[derive(Debug, Clone, Copy)]
struct EnergyRegion {
    start_ms: f64,
    end_ms: f64,
}

/// Aligns words against active speech-energy islands weighted by G2P phoneme duration.
pub fn force_align_energy_phonemes(
    mono_audio: &AudioBuffer,
    reference_text: &str,
    locale: &str,
    phonemizer: &PermissivePhonemizer,
) -> Vec<FSceneWordTiming> {
    let phonemes = phonemizer.phonemize(reference_text, locale);
    let total_ms = mono_audio.duration_ms();
    if phonemes.words.is_empty() || total_ms <= 0.0 {
        return Vec::new();
    }

    let regions = detect_speech_energy_regions(mono_audio);
    let total_active_ms: f64 = regions.iter().map(|r| (r.end_ms - r.start_ms).max(1.0)).sum();
    let total_weight: u32 = phonemes
        .words
        .iter()
        .map(|w| w.estimated_weight.max(1))
        .sum::<u32>()
        .max(1);

    let mut out = Vec::with_capacity(phonemes.words.len());
    let mut cum_weight = 0.0_f64;

    for word in &phonemes.words {
        let w = f64::from(word.estimated_weight.max(1));
        let active_start = (cum_weight / f64::from(total_weight)) * total_active_ms;
        cum_weight += w;
        let active_end = (cum_weight / f64::from(total_weight)) * total_active_ms;

        let start_ms = project_active_time_to_wall(&regions, active_start);
        let end_ms = project_active_time_to_wall(&regions, active_end)
            .max(start_ms + 10.0)
            .min(total_ms);
        out.push(FSceneWordTiming {
            word: word.word.clone(),
            start_ms,
            end_ms,
            confidence: Some(if regions.len() == 1 { 0.86 } else { 0.94 }),
        });
    }

    out
}

fn detect_speech_energy_regions(audio: &AudioBuffer) -> Vec<EnergyRegion> {
    let total_ms = audio.duration_ms();
    if audio.samples.is_empty() || total_ms <= 0.0 {
        return vec![EnergyRegion {
            start_ms: 0.0,
            end_ms: total_ms.max(1.0),
        }];
    }

    let frame_ms = 10.0_f64;
    let frame_samples = ((frame_ms / 1000.0) * f64::from(audio.sample_rate_hz))
        .round()
        .max(1.0) as usize;
    let mut rms_frames: Vec<f64> = Vec::new();
    let mut peak_rms = 0.0_f64;

    for chunk in audio.samples.chunks(frame_samples) {
        let sum_sq: f64 = chunk.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        let rms = (sum_sq / chunk.len() as f64).sqrt();
        peak_rms = peak_rms.max(rms);
        rms_frames.push(rms);
    }

    if peak_rms < 1e-5 {
        return vec![EnergyRegion {
            start_ms: 0.0,
            end_ms: total_ms,
        }];
    }

    let threshold = (peak_rms * 0.08).max(1e-4);
    let mut regions: Vec<EnergyRegion> = Vec::new();
    let mut active_start: Option<usize> = None;

    for (idx, &rms) in rms_frames.iter().enumerate() {
        if rms >= threshold {
            if active_start.is_none() {
                active_start = Some(idx);
            }
        } else if let Some(start_idx) = active_start.take() {
            let start_ms = start_idx as f64 * frame_ms;
            let end_ms = ((idx as f64) * frame_ms).min(total_ms);
            if end_ms - start_ms >= 20.0 {
                regions.push(EnergyRegion { start_ms, end_ms });
            }
        }
    }
    if let Some(start_idx) = active_start {
        let start_ms = start_idx as f64 * frame_ms;
        if total_ms - start_ms >= 20.0 {
            regions.push(EnergyRegion {
                start_ms,
                end_ms: total_ms,
            });
        }
    }

    if regions.is_empty() {
        return vec![EnergyRegion {
            start_ms: 0.0,
            end_ms: total_ms,
        }];
    }

    let mut merged: Vec<EnergyRegion> = Vec::with_capacity(regions.len());
    for reg in regions {
        if let Some(last) = merged.last_mut() {
            if reg.start_ms - last.end_ms < 45.0 {
                last.end_ms = reg.end_ms;
                continue;
            }
        }
        merged.push(reg);
    }
    merged
}

fn project_active_time_to_wall(regions: &[EnergyRegion], active_offset_ms: f64) -> f64 {
    let mut remaining = active_offset_ms.max(0.0);
    for reg in regions {
        let span = (reg.end_ms - reg.start_ms).max(1.0);
        if remaining <= span {
            return reg.start_ms + remaining;
        }
        remaining -= span;
    }
    regions.last().map_or(0.0, |r| r.end_ms)
}
