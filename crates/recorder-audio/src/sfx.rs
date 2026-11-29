use std::f32::consts::{PI, TAU};

use crate::error::AudioError;
use crate::wav::AudioBuffer;

pub const SFX_DEFAULT_SAMPLE_RATE_HZ: u32 = 48_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SfxKind {
    Click,
    Pop,
    Tick,
    Whoosh,
    Zoom,
    Impact,
    Chime,
    Riser,
}

impl SfxKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::Pop => "pop",
            Self::Tick => "tick",
            Self::Whoosh => "whoosh",
            Self::Zoom => "zoom",
            Self::Impact => "impact",
            Self::Chime => "chime",
            Self::Riser => "riser",
        }
    }

    pub fn default_duration_ms(self) -> f64 {
        match self {
            Self::Click => 55.0,
            Self::Pop => 95.0,
            Self::Tick => 45.0,
            Self::Whoosh => 360.0,
            Self::Zoom => 320.0,
            Self::Impact => 280.0,
            Self::Chime => 520.0,
            Self::Riser => 650.0,
        }
    }
}

pub fn parse_sfx_kind(raw: &str) -> Result<SfxKind, AudioError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "click" => Ok(SfxKind::Click),
        "pop" => Ok(SfxKind::Pop),
        "tick" => Ok(SfxKind::Tick),
        "whoosh" | "swipe" => Ok(SfxKind::Whoosh),
        "zoom" | "whip" => Ok(SfxKind::Zoom),
        "impact" | "sub-drop" | "slam" | "thud" | "rumble" => Ok(SfxKind::Impact),
        "chime" | "ding" | "success" => Ok(SfxKind::Chime),
        "riser" | "swell" => Ok(SfxKind::Riser),
        other => Err(AudioError::InvalidInput(format!(
            "Unsupported SFX kind \"{other}\" (expected click, pop, tick, whoosh, zoom, impact, chime, riser)"
        ))),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AmbientMood {
    Clean,
    Warm,
    Pulse,
    Minimal,
}

impl AmbientMood {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::Warm => "warm",
            Self::Pulse => "pulse",
            Self::Minimal => "minimal",
        }
    }
}

pub fn parse_ambient_mood(raw: &str) -> Result<AmbientMood, AudioError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "clean" | "cosmic" | "default" => Ok(AmbientMood::Clean),
        "warm" => Ok(AmbientMood::Warm),
        "pulse" | "upbeat" | "ad" => Ok(AmbientMood::Pulse),
        "minimal" | "calm" | "focus" => Ok(AmbientMood::Minimal),
        other => Err(AudioError::InvalidInput(format!(
            "Unsupported ambient mood \"{other}\" (expected clean, warm, pulse, minimal)"
        ))),
    }
}

#[derive(Debug, Clone)]
pub struct SfxCueInput {
    pub kind: SfxKind,
    pub start_ms: f64,
    pub gain: f32,
    pub pan: f32,
    pub duration_ms: Option<f64>,
}

struct XorShift64 {
    state: u64,
}

impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 {
                0x9E37_79B9_7F4A_7C15
            } else {
                seed
            },
        }
    }

    fn next_f32(&mut self) -> f32 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        let unit = (x >> 40) as f32 / ((1u32 << 24) as f32);
        unit * 2.0 - 1.0
    }
}

fn one_pole_lowpass(samples: &mut [f32], cutoff_hz: f32, sample_rate_hz: u32) {
    if samples.is_empty() {
        return;
    }
    let rc = 1.0 / (TAU * cutoff_hz.max(20.0));
    let dt = 1.0 / (sample_rate_hz.max(1) as f32);
    let alpha = dt / (rc + dt);
    let mut y = 0.0_f32;
    for s in samples.iter_mut() {
        y += alpha * (*s - y);
        *s = y;
    }
}

fn one_pole_highpass(samples: &mut [f32], cutoff_hz: f32, sample_rate_hz: u32) {
    if samples.is_empty() {
        return;
    }
    let rc = 1.0 / (TAU * cutoff_hz.max(10.0));
    let dt = 1.0 / (sample_rate_hz.max(1) as f32);
    let alpha = rc / (rc + dt);
    let mut prev_x = 0.0_f32;
    let mut prev_y = 0.0_f32;
    for s in samples.iter_mut() {
        let x = *s;
        let y = alpha * (prev_y + x - prev_x);
        prev_x = x;
        prev_y = y;
        *s = y;
    }
}

fn apply_fade_edges(samples: &mut [f32], attack_s: f32, release_s: f32, sample_rate_hz: u32) {
    let n = samples.len();
    if n < 2 {
        return;
    }
    let sr = sample_rate_hz.max(1) as f32;
    let na = ((attack_s * sr).round() as usize).clamp(1, n / 2);
    let nr = ((release_s * sr).round() as usize).clamp(1, n / 2);
    if na > 1 {
        let denom = (na - 1) as f32;
        for (i, sample) in samples.iter_mut().take(na).enumerate() {
            let phase = (i as f32) / denom;
            let env = 0.5 * (1.0 - (PI * phase).cos());
            *sample *= env;
        }
    }
    if nr > 1 {
        let denom = (nr - 1) as f32;
        let start = n - nr;
        for (i, sample) in samples[start..].iter_mut().enumerate() {
            let phase = (i as f32) / denom;
            let env = 0.5 * (1.0 + (PI * phase).cos());
            *sample *= env;
        }
    }
}

fn stereo_pan_gains(pan: f32) -> (f32, f32) {
    let clamped = pan.clamp(-1.0, 1.0);
    let angle = (clamped + 1.0) * (PI / 4.0);
    (angle.cos(), angle.sin())
}

fn mono_to_stereo(mono: &[f32], gain: f32, pan: f32) -> Vec<f32> {
    let (left_g, right_g) = stereo_pan_gains(pan);
    let mut stereo = Vec::with_capacity(mono.len() * 2);
    for &s in mono {
        let scaled = s * gain;
        stereo.push((scaled * left_g).clamp(-0.98, 0.98));
        stereo.push((scaled * right_g).clamp(-0.98, 0.98));
    }
    stereo
}

pub fn synthesize_sfx(
    kind: SfxKind,
    duration_ms: Option<f64>,
    gain: f32,
    pan: f32,
    sample_rate_hz: u32,
) -> Result<AudioBuffer, AudioError> {
    if sample_rate_hz == 0 {
        return Err(AudioError::InvalidInput(
            "sample_rate_hz must be > 0".to_string(),
        ));
    }
    let dur_ms = duration_ms
        .unwrap_or_else(|| kind.default_duration_ms())
        .clamp(15.0, 10_000.0);
    let frames = ((dur_ms / 1000.0) * f64::from(sample_rate_hz)).round() as usize;
    let frames = frames.max(64);
    let sr_f = sample_rate_hz as f32;
    let dur_s = (frames as f32) / sr_f;
    let mut rng = XorShift64::new(0xA57A_0001_u64.wrapping_add((kind as u64 + 1) * 97));
    let mut mono = vec![0.0_f32; frames];

    match kind {
        SfxKind::Click => {
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let decay = (-t * 145.0).exp();
                let body = (TAU * (1_100.0 - 650.0 * (t / dur_s).min(1.0)) * t).sin();
                let transient = rng.next_f32() * (-t * 320.0).exp() * 0.45;
                *sample = (body * 0.55 + transient) * decay * 0.48;
            }
            one_pole_highpass(&mut mono, 240.0, sample_rate_hz);
            apply_fade_edges(&mut mono, 0.001, 0.01, sample_rate_hz);
        }
        SfxKind::Pop => {
            let mut phase = 0.0_f32;
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let u = (t / dur_s).min(1.0);
                let freq = 280.0 + 540.0 * (1.0 - (-u * 8.0).exp());
                phase += TAU * freq / sr_f;
                let env = (-t * 48.0).exp();
                *sample = (phase.sin() + 0.25 * (phase * 2.0).sin()) * env * 0.45;
            }
            apply_fade_edges(&mut mono, 0.002, 0.018, sample_rate_hz);
        }
        SfxKind::Tick => {
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let env = (-t * 210.0).exp();
                let tone = (TAU * 2_400.0 * t).sin() * 0.6 + (TAU * 4_200.0 * t).sin() * 0.3;
                let snap = rng.next_f32() * (-t * 400.0).exp() * 0.2;
                *sample = (tone + snap) * env * 0.42;
            }
            apply_fade_edges(&mut mono, 0.001, 0.008, sample_rate_hz);
        }
        SfxKind::Whoosh => {
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let u = (t / dur_s).min(1.0);
                let arch = (PI * u).sin().powf(1.35);
                let air = rng.next_f32() * 0.45;
                let sweep = (TAU * (180.0 + 360.0 * u) * t).sin() * 0.14;
                *sample = (air + sweep) * arch * 0.5;
            }
            one_pole_highpass(&mut mono, 220.0, sample_rate_hz);
            one_pole_lowpass(&mut mono, 2_400.0, sample_rate_hz);
            apply_fade_edges(&mut mono, 0.015, 0.045, sample_rate_hz);
        }
        SfxKind::Zoom => {
            let mut phase = 0.0_f32;
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let u = (t / dur_s).min(1.0);
                let arch = (PI * u).sin();
                let freq = 140.0 + 620.0 * (u * u);
                phase += TAU * freq / sr_f;
                let noise = rng.next_f32() * 0.25;
                *sample = (phase.sin() * 0.42 + noise) * arch * 0.48;
            }
            one_pole_lowpass(&mut mono, 2_200.0, sample_rate_hz);
            apply_fade_edges(&mut mono, 0.012, 0.04, sample_rate_hz);
        }
        SfxKind::Impact => {
            let mut phase = 0.0_f32;
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let u = (t / dur_s).min(1.0);
                let freq = 145.0 * (1.0 - 0.68 * u) + 38.0;
                phase += TAU * freq / sr_f;
                let sub = phase.sin() * (-t * 14.0).exp();
                let punch = rng.next_f32() * (-t * 95.0).exp() * 0.35;
                *sample = (sub * 0.72 + punch) * 0.6;
            }
            one_pole_lowpass(&mut mono, 1_400.0, sample_rate_hz);
            apply_fade_edges(&mut mono, 0.002, 0.04, sample_rate_hz);
        }
        SfxKind::Chime => {
            let notes = [523.25_f32, 659.25_f32, 783.99_f32, 1046.5_f32];
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let mut sum = 0.0_f32;
                for (idx, &freq) in notes.iter().enumerate() {
                    let offset = (idx as f32) * 0.032;
                    if t >= offset {
                        let dt = t - offset;
                        let env = (-dt * 7.5).exp() * (1.0 - (-dt * 120.0).exp());
                        sum += (TAU * freq * dt).sin() * env * 0.28;
                        sum += (TAU * freq * 2.0 * dt).sin() * env * 0.07;
                    }
                }
                *sample = sum;
            }
            apply_fade_edges(&mut mono, 0.003, 0.06, sample_rate_hz);
        }
        SfxKind::Riser => {
            let mut phase = 0.0_f32;
            for (i, sample) in mono.iter_mut().enumerate() {
                let t = (i as f32) / sr_f;
                let u = (t / dur_s).min(1.0);
                let swell = u.powf(1.8);
                let freq = 110.0 + 550.0 * (u * u);
                phase += TAU * freq / sr_f;
                let harmonic = phase.sin() * 0.4 + (phase * 1.5).sin() * 0.22;
                let shimmer = rng.next_f32() * 0.16 * u;
                *sample = (harmonic + shimmer) * swell * 0.45;
            }
            one_pole_lowpass(&mut mono, 2_800.0, sample_rate_hz);
            apply_fade_edges(&mut mono, 0.015, 0.035, sample_rate_hz);
        }
    }

    let safe_gain = gain.clamp(0.0, 2.0);
    let stereo = mono_to_stereo(&mono, safe_gain, pan);
    AudioBuffer::new(stereo, sample_rate_hz, 2)
}

pub fn synthesize_sfx_track(
    cues: &[SfxCueInput],
    total_duration_ms: f64,
    sample_rate_hz: u32,
) -> Result<AudioBuffer, AudioError> {
    if sample_rate_hz == 0 {
        return Err(AudioError::InvalidInput(
            "sample_rate_hz must be > 0".to_string(),
        ));
    }
    let min_end_ms = cues
        .iter()
        .map(|cue| {
            cue.start_ms.max(0.0) + cue.duration_ms.unwrap_or_else(|| cue.kind.default_duration_ms())
        })
        .fold(total_duration_ms.max(200.0), f64::max);

    let total_frames = ((min_end_ms / 1000.0) * f64::from(sample_rate_hz)).ceil() as usize;
    let total_frames = total_frames.max(64);
    let mut mix = vec![0.0_f32; total_frames * 2];

    for cue in cues {
        let rendered = synthesize_sfx(
            cue.kind,
            cue.duration_ms,
            cue.gain,
            cue.pan,
            sample_rate_hz,
        )?;
        let start_frame =
            ((cue.start_ms.max(0.0) / 1000.0) * f64::from(sample_rate_hz)).round() as usize;
        let offset = start_frame.saturating_mul(2);
        if offset >= mix.len() {
            continue;
        }
        let copy_len = rendered.samples.len().min(mix.len() - offset);
        for (dst, &src) in mix[offset..offset + copy_len]
            .iter_mut()
            .zip(rendered.samples[..copy_len].iter())
        {
            *dst += src;
        }
    }

    for s in &mut mix {
        if *s > 0.96 || *s < -0.96 {
            *s = s.tanh() * 0.96;
        }
    }

    AudioBuffer::new(mix, sample_rate_hz, 2)
}

pub fn synthesize_ambient_bed(
    mood: AmbientMood,
    duration_ms: f64,
    sample_rate_hz: u32,
    seed: u64,
) -> Result<AudioBuffer, AudioError> {
    if sample_rate_hz == 0 {
        return Err(AudioError::InvalidInput(
            "sample_rate_hz must be > 0".to_string(),
        ));
    }
    let dur_ms = duration_ms.clamp(250.0, 600_000.0);
    let frames = ((dur_ms / 1000.0) * f64::from(sample_rate_hz)).round() as usize;
    let frames = frames.max(256);
    let sr_f = sample_rate_hz as f32;

    let chords: [[f32; 4]; 4] = match mood {
        AmbientMood::Clean => [
            [146.83, 220.00, 261.63, 329.63],
            [116.54, 174.61, 220.00, 293.66],
            [174.61, 261.63, 329.63, 392.00],
            [130.81, 196.00, 246.94, 329.63],
        ],
        AmbientMood::Warm => [
            [174.61, 220.00, 261.63, 392.00],
            [146.83, 220.00, 261.63, 329.63],
            [116.54, 174.61, 220.00, 293.66],
            [130.81, 196.00, 220.00, 329.63],
        ],
        AmbientMood::Pulse => [
            [110.00, 164.81, 220.00, 261.63],
            [98.00, 146.83, 196.00, 246.94],
            [130.81, 196.00, 246.94, 329.63],
            [146.83, 220.00, 261.63, 329.63],
        ],
        AmbientMood::Minimal => [
            [146.83, 220.00, 329.63, 440.00],
            [130.81, 196.00, 293.66, 392.00],
            [116.54, 174.61, 261.63, 349.23],
            [130.81, 196.00, 293.66, 392.00],
        ],
    };

    let bar_seconds = match mood {
        AmbientMood::Pulse => 2.0_f32,
        AmbientMood::Minimal => 5.0_f32,
        _ => 4.0_f32,
    };
    let detune_seed = ((seed % 100) as f32) * 0.00025;
    let mut left = vec![0.0_f32; frames];
    let mut right = vec![0.0_f32; frames];

    for i in 0..frames {
        let t = (i as f32) / sr_f;
        let bar_pos = t / bar_seconds;
        let chord_idx = (bar_pos.floor() as usize) % chords.len();
        let next_idx = (chord_idx + 1) % chords.len();
        let bar_frac = bar_pos.fract();
        let blend = if bar_frac > 0.85 {
            (bar_frac - 0.85) / 0.15
        } else {
            0.0
        };

        let cur = chords[chord_idx];
        let nxt = chords[next_idx];
        let pulse_env = match mood {
            AmbientMood::Pulse => {
                let beat = (t * 2.0).fract();
                0.68 + 0.32 * (-beat * 5.0).exp()
            }
            _ => 0.9 + 0.1 * (TAU * 0.18 * t).sin(),
        };

        let mut l_val = 0.0_f32;
        let mut r_val = 0.0_f32;
        for voice_idx in 0..4 {
            let f = cur[voice_idx] * (1.0 - blend) + nxt[voice_idx] * blend;
            let drift = 1.0 + detune_seed + 0.0018 * ((voice_idx as f32) - 1.5);
            let s_l = (TAU * f * t).sin();
            let s_r = (TAU * (f * drift) * t + (voice_idx as f32) * 0.35).sin();
            let weight = if voice_idx == 0 { 0.32 } else { 0.18 };
            l_val += s_l * weight;
            r_val += s_r * weight;
        }
        left[i] = l_val * pulse_env * 0.42;
        right[i] = r_val * pulse_env * 0.42;
    }

    // Speech-pocketed low-pass keeps voiceover frequencies clear by default.
    let cutoff = match mood {
        AmbientMood::Pulse => 1_100.0,
        _ => 780.0,
    };
    one_pole_lowpass(&mut left, cutoff, sample_rate_hz);
    one_pole_lowpass(&mut right, cutoff, sample_rate_hz);
    apply_fade_edges(&mut left, 0.25, 0.45, sample_rate_hz);
    apply_fade_edges(&mut right, 0.25, 0.45, sample_rate_hz);

    let mut interleaved = Vec::with_capacity(frames * 2);
    for (l, r) in left.into_iter().zip(right.into_iter()) {
        interleaved.push(l.clamp(-0.95, 0.95));
        interleaved.push(r.clamp(-0.95, 0.95));
    }

    AudioBuffer::new(interleaved, sample_rate_hz, 2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthesizes_all_sfx_kinds_deterministically() {
        let kinds = [
            SfxKind::Click,
            SfxKind::Pop,
            SfxKind::Tick,
            SfxKind::Whoosh,
            SfxKind::Zoom,
            SfxKind::Impact,
            SfxKind::Chime,
            SfxKind::Riser,
        ];
        for kind in kinds {
            let a = synthesize_sfx(kind, None, 0.85, 0.1, SFX_DEFAULT_SAMPLE_RATE_HZ).unwrap();
            let b = synthesize_sfx(kind, None, 0.85, 0.1, SFX_DEFAULT_SAMPLE_RATE_HZ).unwrap();
            assert_eq!(a.channels, 2);
            assert_eq!(a.sample_rate_hz, 48_000);
            assert_eq!(a.samples, b.samples);
            assert!(a.peak_linear() > 0.01, "{:?} had zero signal", kind);
            assert!(a.peak_linear() <= 1.0, "{:?} clipped", kind);
        }
    }

    #[test]
    fn synthesizes_sfx_track_at_cue_offsets() {
        let cues = vec![
            SfxCueInput {
                kind: SfxKind::Click,
                start_ms: 200.0,
                gain: 0.8,
                pan: -0.25,
                duration_ms: None,
            },
            SfxCueInput {
                kind: SfxKind::Chime,
                start_ms: 1_200.0,
                gain: 0.75,
                pan: 0.25,
                duration_ms: Some(400.0),
            },
        ];
        let track = synthesize_sfx_track(&cues, 2_000.0, SFX_DEFAULT_SAMPLE_RATE_HZ).unwrap();
        assert_eq!(track.channels, 2);
        assert!(track.duration_ms() >= 1_990.0);
        assert!(track.rms_in_window(200.0, 260.0) > 0.01);
        assert!(track.rms_in_window(1_200.0, 1_550.0) > 0.01);
        assert!(track.rms_in_window(600.0, 1_000.0) < 0.001);
    }

    #[test]
    fn synthesizes_all_ambient_moods_in_stereo() {
        for mood in [
            AmbientMood::Clean,
            AmbientMood::Warm,
            AmbientMood::Pulse,
            AmbientMood::Minimal,
        ] {
            let bed = synthesize_ambient_bed(mood, 3_000.0, SFX_DEFAULT_SAMPLE_RATE_HZ, 42).unwrap();
            assert_eq!(bed.channels, 2);
            assert_eq!(bed.sample_rate_hz, 48_000);
            assert!((bed.duration_ms() - 3_000.0).abs() < 20.0);
            assert!(bed.rms_in_window(500.0, 2_400.0) > 0.01);
            assert!(bed.peak_linear() <= 1.0);
        }
    }
}
