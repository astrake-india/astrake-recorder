use ebur128::{EbuR128, Mode};
use rubato::audioadapter::{Adapter, AdapterMut};
use rubato::audioadapter_buffers::owned::InterleavedOwned;
use rubato::{Async, Fft, FixedSync, Resampler, SincInterpolationParameters, SincInterpolationType, WindowFunction};

use crate::error::AudioError;
use crate::wav::AudioBuffer;

pub const DEFAULT_TARGET_LUFS: f64 = -14.0;
pub const DEFAULT_BGM_DUCK_DB: f32 = -18.0;
pub const DEFAULT_TRUE_PEAK_CEILING_DB: f64 = -1.0;

#[derive(Debug, Clone, PartialEq)]
pub struct SpeechWindow {
    pub id: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Debug, Clone)]
pub struct NarrationCueAudio {
    pub id: String,
    pub start_ms: f64,
    pub audio: AudioBuffer,
    pub gain_db: f32,
}

#[derive(Debug, Clone)]
pub struct AudioMixConfig {
    pub target_sample_rate_hz: u32,
    pub target_channels: u16,
    pub target_lufs: f64,
    pub bgm_base_gain_db: f32,
    pub bgm_duck_db: f32,
    pub duck_attack_ms: f64,
    pub duck_release_ms: f64,
    pub duck_pad_ms: f64,
    pub true_peak_ceiling_db: f64,
    pub min_duration_ms: Option<f64>,
}

impl Default for AudioMixConfig {
    fn default() -> Self {
        Self {
            target_sample_rate_hz: 48_000,
            target_channels: 2,
            target_lufs: DEFAULT_TARGET_LUFS,
            bgm_base_gain_db: -6.0,
            bgm_duck_db: DEFAULT_BGM_DUCK_DB,
            duck_attack_ms: 80.0,
            duck_release_ms: 220.0,
            duck_pad_ms: 60.0,
            true_peak_ceiling_db: DEFAULT_TRUE_PEAK_CEILING_DB,
            min_duration_ms: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct MixedAudioResult {
    pub audio: AudioBuffer,
    pub speech_windows: Vec<SpeechWindow>,
    pub integrated_lufs: f64,
    pub peak_dbfs: f64,
}

/// Resamples `input` to `target_sample_rate_hz` using `rubato` FFT/sinc resampling.
pub fn resample_audio(input: &AudioBuffer, target_sample_rate_hz: u32) -> Result<AudioBuffer, AudioError> {
    if target_sample_rate_hz == 0 {
        return Err(AudioError::Resample(
            "target_sample_rate_hz must be > 0".to_string(),
        ));
    }
    if input.sample_rate_hz == target_sample_rate_hz || input.is_empty() {
        return AudioBuffer::new(input.samples.clone(), target_sample_rate_hz, input.channels);
    }

    let channels = input.channels as usize;
    let frames_in = input.frame_count();
    let mut adapter_in = InterleavedOwned::<f32>::new(0.0_f32, channels, frames_in);
    for frame in 0..frames_in {
        let base = frame * channels;
        for ch in 0..channels {
            adapter_in.write_sample(ch, frame, &input.samples[base + ch]);
        }
    }

    let output_adapter = if let Ok(mut fft) = Fft::<f32>::new_custom(
        input.sample_rate_hz as usize,
        target_sample_rate_hz as usize,
        1024,
        1,
        channels,
        WindowFunction::BlackmanHarris2,
        FixedSync::Both,
    ) {
        fft.process_all(&adapter_in, frames_in, None)
            .map_err(|e| AudioError::Resample(format!("rubato FFT process_all failed: {e}")))?
    } else {
        let params = SincInterpolationParameters {
            sinc_len: 128,
            f_cutoff: Some(0.95),
            interpolation: SincInterpolationType::Linear,
            oversampling_factor: 128,
            window: WindowFunction::BlackmanHarris2,
        };
        let ratio = f64::from(target_sample_rate_hz) / f64::from(input.sample_rate_hz);
        let mut sinc = Async::<f32>::new_sinc(
            ratio,
            2.0,
            &params,
            1024,
            channels,
            rubato::FixedAsync::Input,
        )
        .map_err(|e| AudioError::Resample(format!("rubato sinc init failed: {e}")))?;
        sinc.process_all(&adapter_in, frames_in, None)
            .map_err(|e| AudioError::Resample(format!("rubato sinc process_all failed: {e}")))?
    };

    let frames_out = output_adapter.frames();
    let mut out_samples = Vec::with_capacity(frames_out * channels);
    for frame in 0..frames_out {
        for ch in 0..channels {
            let s = output_adapter.read_sample(ch, frame).unwrap_or(0.0);
            out_samples.push(s);
        }
    }

    AudioBuffer::new(out_samples, target_sample_rate_hz, input.channels)
}

/// Measures EBU R128 integrated loudness (LUFS) of an [`AudioBuffer`].
pub fn measure_integrated_lufs(buffer: &AudioBuffer) -> Result<f64, AudioError> {
    if buffer.is_empty() {
        return Ok(-70.0);
    }

    let mut ebu = EbuR128::new(
        u32::from(buffer.channels),
        buffer.sample_rate_hz,
        Mode::I | Mode::TRUE_PEAK,
    )
    .map_err(|e| AudioError::Loudness(format!("Failed to create EbuR128 analyzer: {e}")))?;

    // EBU R128 integrated loudness requires >= 400ms gating block; repeat short buffers
    // solely for gating measurement so short clips still produce accurate steady-state LUFS.
    let min_frames = (buffer.sample_rate_hz as usize * 45) / 100;
    let frame_count = buffer.frame_count();
    if frame_count >= min_frames {
        ebu.add_frames_f32(&buffer.samples)
            .map_err(|e| AudioError::Loudness(format!("EbuR128 add_frames_f32 failed: {e}")))?;
    } else if let Some(quotient) = min_frames.checked_div(frame_count) {
        let repeats = quotient + 1;
        for _ in 0..repeats {
            ebu.add_frames_f32(&buffer.samples)
                .map_err(|e| AudioError::Loudness(format!("EbuR128 add_frames_f32 failed: {e}")))?;
        }
    }

    let lufs = ebu
        .loudness_global()
        .map_err(|e| AudioError::Loudness(format!("EbuR128 loudness_global failed: {e}")))?;
    if lufs.is_finite() {
        Ok(lufs)
    } else {
        Ok(-70.0)
    }
}

/// Normalizes `buffer` to `target_lufs` (EBU R128, typically `-14.0 LUFS`) with peak limiting.
pub fn normalize_lufs(
    buffer: &AudioBuffer,
    target_lufs: f64,
    true_peak_ceiling_db: f64,
) -> Result<(AudioBuffer, f64), AudioError> {
    if buffer.is_empty() || buffer.peak_linear() < 1e-7 {
        return Ok((buffer.clone(), -70.0));
    }

    let measured = measure_integrated_lufs(buffer)?;
    if measured <= -65.0 {
        return Ok((buffer.clone(), measured));
    }

    let gain_db = (target_lufs - measured).clamp(-40.0, 40.0);
    let gain_linear = 10.0_f64.powf(gain_db / 20.0) as f32;
    let ceiling_linear = 10.0_f64.powf(true_peak_ceiling_db / 20.0) as f32;

    let mut out_samples: Vec<f32> = buffer
        .samples
        .iter()
        .map(|&s| {
            let scaled = s * gain_linear;
            if scaled.abs() > ceiling_linear {
                // Smooth soft-knee limiting above ceiling to avoid hard digital clipping.
                let sign = scaled.signum();
                let excess = scaled.abs() - ceiling_linear;
                sign * (ceiling_linear + (excess / (1.0 + excess * 4.0)) * 0.08).min(0.995)
            } else {
                scaled
            }
        })
        .collect();

    // Ensure no sample exceeds 1.0 even on extreme transients.
    for s in &mut out_samples {
        *s = s.clamp(-0.995, 0.995);
    }

    let normalized = AudioBuffer::new(out_samples, buffer.sample_rate_hz, buffer.channels)?;
    let final_lufs = measure_integrated_lufs(&normalized)?;
    Ok((normalized, final_lufs))
}

/// Mixes frame-accurate narration cues with optional background music, applies `-18 dB`
/// speech-window ducking to the BGM track, and normalizes the final master to `-14 LUFS`.
pub fn mix_narration_and_bgm(
    cues: &[NarrationCueAudio],
    bgm: Option<&AudioBuffer>,
    config: &AudioMixConfig,
) -> Result<MixedAudioResult, AudioError> {
    let sr = config.target_sample_rate_hz;
    let ch = config.target_channels;

    // 1. Resample/conform all narration cues and compute exact placement windows.
    let mut prepared_cues: Vec<(usize, f64, AudioBuffer)> = Vec::with_capacity(cues.len());
    let mut speech_windows: Vec<SpeechWindow> = Vec::with_capacity(cues.len());
    let mut max_end_frames = config
        .min_duration_ms
        .map(|ms| ((ms.max(0.0) / 1000.0) * f64::from(sr)).ceil() as usize)
        .unwrap_or(0);

    for cue in cues {
        let conformed = conform_audio(&cue.audio, sr, ch)?;
        let start_frame = ((cue.start_ms.max(0.0) / 1000.0) * f64::from(sr)).round() as usize;
        let end_frame = start_frame + conformed.frame_count();
        max_end_frames = max_end_frames.max(end_frame);

        let end_ms = cue.start_ms.max(0.0) + conformed.duration_ms();
        speech_windows.push(SpeechWindow {
            id: cue.id.clone(),
            start_ms: cue.start_ms.max(0.0),
            end_ms,
        });
        prepared_cues.push((start_frame, f64::from(cue.gain_db), conformed));
    }

    if max_end_frames == 0 {
        if let Some(bg) = bgm {
            let conformed_bg = conform_audio(bg, sr, ch)?;
            max_end_frames = conformed_bg.frame_count();
        }
    }
    if max_end_frames == 0 {
        let silent = AudioBuffer::silence(100.0, sr, ch)?;
        return Ok(MixedAudioResult {
            audio: silent,
            speech_windows,
            integrated_lufs: -70.0,
            peak_dbfs: -120.0,
        });
    }

    let mut mix_samples = vec![0.0_f32; max_end_frames * ch as usize];

    // 2. Mix background music with smooth -18 dB ducking envelope over speech windows.
    if let Some(bg) = bgm {
        let conformed_bg = conform_audio(bg, sr, ch)?;
        let bg_frames = conformed_bg.frame_count();
        if bg_frames > 0 {
            let base_gain = db_to_linear(config.bgm_base_gain_db);
            let duck_ratio = db_to_linear(config.bgm_duck_db);
            let envelope = build_ducking_envelope(
                max_end_frames,
                sr,
                &speech_windows,
                duck_ratio,
                config.duck_attack_ms,
                config.duck_release_ms,
                config.duck_pad_ms,
            );

            for frame in 0..max_end_frames {
                let src_frame = frame % bg_frames;
                let gain = base_gain * envelope[frame];
                for c in 0..ch as usize {
                    mix_samples[frame * ch as usize + c] +=
                        conformed_bg.samples[src_frame * ch as usize + c] * gain;
                }
            }
        }
    }

    // 3. Layer frame-accurate narration cues onto the master buffer.
    for (start_frame, gain_db, cue_audio) in prepared_cues {
        let cue_gain = db_to_linear(gain_db as f32);
        let frames = cue_audio.frame_count();
        for frame in 0..frames {
            let dst_frame = start_frame + frame;
            if dst_frame >= max_end_frames {
                break;
            }
            for c in 0..ch as usize {
                mix_samples[dst_frame * ch as usize + c] +=
                    cue_audio.samples[frame * ch as usize + c] * cue_gain;
            }
        }
    }

    let raw_mix = AudioBuffer::new(mix_samples, sr, ch)?;
    let (normalized, integrated_lufs) =
        normalize_lufs(&raw_mix, config.target_lufs, config.true_peak_ceiling_db)?;
    let peak = normalized.peak_linear();
    let peak_dbfs = 20.0 * f64::from(peak.max(1e-6)).log10();

    Ok(MixedAudioResult {
        audio: normalized,
        speech_windows,
        integrated_lufs,
        peak_dbfs,
    })
}

fn conform_audio(input: &AudioBuffer, sr: u32, ch: u16) -> Result<AudioBuffer, AudioError> {
    let channel_conformed = input.to_channels(ch)?;
    if channel_conformed.sample_rate_hz == sr {
        Ok(channel_conformed)
    } else {
        resample_audio(&channel_conformed, sr)
    }
}

fn build_ducking_envelope(
    total_frames: usize,
    sample_rate_hz: u32,
    windows: &[SpeechWindow],
    duck_ratio: f32,
    attack_ms: f64,
    release_ms: f64,
    pad_ms: f64,
) -> Vec<f32> {
    let mut target = vec![1.0_f32; total_frames];
    let sr = f64::from(sample_rate_hz);

    for win in windows {
        let start_f = (((win.start_ms - pad_ms).max(0.0) / 1000.0) * sr).floor() as usize;
        let end_f = (((win.end_ms + pad_ms) / 1000.0) * sr).ceil() as usize;
        let start_idx = start_f.min(total_frames);
        let end_idx = end_f.min(total_frames).max(start_idx);
        for slot in &mut target[start_idx..end_idx] {
            *slot = duck_ratio;
        }
    }

    let attack_coeff = smoothing_coeff(attack_ms, sample_rate_hz);
    let release_coeff = smoothing_coeff(release_ms, sample_rate_hz);

    let mut env = vec![1.0_f32; total_frames];
    let mut current = target.first().copied().unwrap_or(1.0);
    for (idx, &desired) in target.iter().enumerate() {
        let coeff = if desired < current {
            attack_coeff
        } else {
            release_coeff
        };
        current += (desired - current) * coeff;
        env[idx] = current;
    }
    env
}

fn smoothing_coeff(time_ms: f64, sample_rate_hz: u32) -> f32 {
    if time_ms <= 0.1 {
        return 1.0;
    }
    let samples = (time_ms / 1000.0) * f64::from(sample_rate_hz);
    (1.0 - (-2.2 / samples.max(1.0)).exp()) as f32
}

pub fn db_to_linear(db: f32) -> f32 {
    10.0_f32.powf(db / 20.0)
}
