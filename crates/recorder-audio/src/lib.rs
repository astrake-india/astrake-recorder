pub mod asr;
pub mod dsp;
pub mod error;
pub mod ort_runtime;
pub mod phonemizer;
pub mod planner;
pub mod sfx;
pub mod tts;
pub mod wav;

pub use asr::{force_align_energy_phonemes, AsrResult, MoonshineAsrConfig, MoonshineAsrEngine};
pub use dsp::{
    db_to_linear, measure_integrated_lufs, mix_narration_and_bgm, normalize_lufs, resample_audio,
    AudioMixConfig, MixedAudioResult, NarrationCueAudio, SpeechWindow, DEFAULT_BGM_DUCK_DB,
    DEFAULT_TARGET_LUFS,
};
pub use error::AudioError;
pub use ort_runtime::{default_models_dir, resolve_ort_dylib_path};
pub use phonemizer::{PermissivePhonemizer, PhonemeResult, WordPhonemes};
pub use planner::{
    plan_idle_hold_stretch, RemappedActionTimestamp, RemappedNarrationCue, TimeStretchPlan,
    TimelineSegment, TimelineSegmentKind,
};
pub use sfx::{
    parse_ambient_mood, parse_sfx_kind, synthesize_ambient_bed, synthesize_sfx,
    synthesize_sfx_track, AmbientMood, SfxCueInput, SfxKind, SFX_DEFAULT_SAMPLE_RATE_HZ,
};
pub use tts::{KokoroOnnxEngine, KokoroTtsConfig, TtsSynthesisOutput, KOKORO_SAMPLE_RATE_HZ};
pub use wav::{
    decode_audio_bytes, decode_audio_file, encode_wav_pcm16_bytes, read_wav_bytes,
    write_wav_pcm16, AudioBuffer,
};

pub fn crate_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn target_loudness_lufs() -> f32 {
    DEFAULT_TARGET_LUFS as f32
}

#[cfg(test)]
mod tests {
    use super::*;
    use recorder_core::fscene::{
        FSceneActionEvent, FSceneActionType, FSceneHoldStrategy, FSceneNarrationCue,
        FSceneTimeline, FSCENE_SCHEMA_VERSION,
    };
    use std::collections::HashMap;
    use std::f32::consts::TAU;
    use tempfile::TempDir;

    fn sine_wave(freq_hz: f32, amplitude: f32, duration_ms: f64, sr: u32, ch: u16) -> AudioBuffer {
        let frames = ((duration_ms / 1000.0) * f64::from(sr)).round() as usize;
        let mut samples = Vec::with_capacity(frames * ch as usize);
        for f in 0..frames {
            let val = amplitude * (TAU * freq_hz * (f as f32 / sr as f32)).sin();
            for _ in 0..ch {
                samples.push(val);
            }
        }
        AudioBuffer::new(samples, sr, ch).unwrap()
    }

    #[test]
    fn crate_version_and_default_lufs() {
        assert_eq!(crate_version(), env!("CARGO_PKG_VERSION"));
        assert!((target_loudness_lufs() + 14.0).abs() < f32::EPSILON);
    }

    #[test]
    fn permissive_g2p_phonemizes_english_and_secondary_locales() {
        let g2p = PermissivePhonemizer::new();

        let en = g2p.phonemize("Click the New Project API button!", "en-US");
        assert_eq!(en.words.len(), 6);
        assert!(en.token_ids.first() == Some(&0));
        assert!(en.token_ids.last() == Some(&0));
        assert!(en.ipa.contains("klˈɪk"));

        let de = g2p.phonemize("Neues Projekt öffnen", "de-DE");
        assert_eq!(de.words.len(), 3);
        assert!(!de.tokens.is_empty());

        let hi = g2p.phonemize("नया प्रोजेक्ट खोलें", "hi-IN");
        assert_eq!(hi.words.len(), 3);
        assert!(hi.token_ids.len() > 4);
    }

    #[test]
    fn wav_pcm16_roundtrip_and_symphonia_decode() {
        let tmp = TempDir::new().unwrap();
        let wav_path = tmp.path().join("tone.wav");
        let original = sine_wave(440.0, 0.5, 500.0, 48_000, 2);

        write_wav_pcm16(&wav_path, &original).unwrap();
        let bytes = std::fs::read(&wav_path).unwrap();
        let parsed_direct = read_wav_bytes(&bytes).unwrap();
        let parsed_symphonia = decode_audio_file(&wav_path).unwrap();

        assert_eq!(parsed_direct.sample_rate_hz, 48_000);
        assert_eq!(parsed_direct.channels, 2);
        assert_eq!(parsed_direct.frame_count(), original.frame_count());
        assert_eq!(parsed_symphonia.sample_rate_hz, 48_000);
        assert_eq!(parsed_symphonia.channels, 2);
        assert_eq!(parsed_symphonia.frame_count(), original.frame_count());

        let max_err = original
            .samples
            .iter()
            .zip(parsed_symphonia.samples.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max);
        assert!(max_err < 1e-3, "max PCM16 quantization error was {max_err}");
    }

    #[test]
    fn rubato_resampling_preserves_duration_across_rates() {
        let src = sine_wave(440.0, 0.4, 1000.0, 24_000, 1);
        let resampled = resample_audio(&src, 48_000).unwrap();
        assert_eq!(resampled.sample_rate_hz, 48_000);
        assert_eq!(resampled.channels, 1);
        assert!(
            (resampled.duration_ms() - 1000.0).abs() < 35.0,
            "unexpected duration {} ms",
            resampled.duration_ms()
        );
    }

    #[test]
    fn dsp_mixer_applies_18db_bgm_ducking_and_14_lufs_normalization() {
        // Steady 220 Hz BGM across 4 seconds; speech cue occupies [1000ms..2500ms].
        let bgm = sine_wave(220.0, 0.25, 4000.0, 48_000, 2);
        let speech = sine_wave(660.0, 0.45, 1500.0, 24_000, 1);

        // Measure pure BGM ducking gain by comparing speech-window vs idle-window with silent cue
        // and then test full mix LUFS normalization.
        let silent_speech = AudioBuffer::silence(1500.0, 24_000, 1).unwrap();
        let duck_only = mix_narration_and_bgm(
            &[NarrationCueAudio {
                id: "cue-1".to_string(),
                start_ms: 1000.0,
                audio: silent_speech,
                gain_db: 0.0,
            }],
            Some(&bgm),
            &AudioMixConfig {
                min_duration_ms: Some(4000.0),
                ..AudioMixConfig::default()
            },
        )
        .unwrap();

        let idle_db = duck_only.audio.rms_db_in_window(200.0, 750.0);
        let ducked_db = duck_only.audio.rms_db_in_window(1250.0, 2250.0);
        let reduction_db = ducked_db - idle_db;
        assert!(
            (reduction_db + 18.0).abs() < 1.2,
            "expected ~ -18 dB ducking, got {reduction_db:.2} dB (idle={idle_db:.2}, ducked={ducked_db:.2})"
        );

        let full_mix = mix_narration_and_bgm(
            &[NarrationCueAudio {
                id: "cue-1".to_string(),
                start_ms: 1000.0,
                audio: speech,
                gain_db: 0.0,
            }],
            Some(&bgm),
            &AudioMixConfig {
                min_duration_ms: Some(4000.0),
                ..AudioMixConfig::default()
            },
        )
        .unwrap();

        assert!(
            (full_mix.integrated_lufs - (-14.0)).abs() < 0.6,
            "expected -14.0 LUFS, got {:.2}",
            full_mix.integrated_lufs
        );
        assert!(full_mix.audio.peak_linear() <= 0.996);
    }

    #[test]
    fn offline_kokoro_tts_and_moonshine_asr_align_full_pipeline() {
        let tmp = TempDir::new().unwrap();
        let mut tts = KokoroOnnxEngine::new(KokoroTtsConfig {
            model_path: Some(tmp.path().join("missing-kokoro.onnx")),
            allow_fallback: true,
            ..KokoroTtsConfig::default()
        })
        .unwrap();
        assert!(!tts.is_onnx_ready());
        assert!(tts.fallback_reason().is_some());

        let synth = tts
            .synthesize("Click New Project to open the workspace.", "en-US")
            .unwrap();
        assert!(!synth.used_onnx);
        assert_eq!(synth.audio.sample_rate_hz, KOKORO_SAMPLE_RATE_HZ);
        assert!(synth.audio.duration_ms() > 500.0);
        assert_eq!(synth.word_timings.len(), 7);

        let mut asr = MoonshineAsrEngine::new(MoonshineAsrConfig {
            encoder_model_path: Some(tmp.path().join("missing-moonshine.onnx")),
            allow_fallback: true,
            ..MoonshineAsrConfig::default()
        })
        .unwrap();
        assert!(!asr.is_onnx_ready());

        let aligned = asr
            .align_words(
                &synth.audio,
                "Click New Project to open the workspace.",
                Some("en-US"),
            )
            .unwrap();
        assert!(!aligned.used_onnx);
        assert_eq!(aligned.words.len(), 7);
        for pair in aligned.words.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms + 0.01);
        }

        // Strict mode without weights must fail with actionable ModelUnavailable error.
        let strict_err = KokoroOnnxEngine::new(KokoroTtsConfig {
            model_path: Some(tmp.path().join("missing-kokoro.onnx")),
            allow_fallback: false,
            ..KokoroTtsConfig::default()
        });
        assert!(matches!(strict_err, Err(AudioError::ModelUnavailable { .. })));
    }

    #[test]
    fn idle_hold_time_stretch_planner_preserves_actions_and_stretches_gaps() {
        let timeline = FSceneTimeline {
            schema_version: FSCENE_SCHEMA_VERSION.to_string(),
            pointer_samples: vec![],
            action_events: vec![
                FSceneActionEvent {
                    id: "act-1".to_string(),
                    timestamp_ms: 400.0,
                    end_timestamp_ms: Some(800.0),
                    action_type: FSceneActionType::Click,
                    selector: Some("#btn".to_string()),
                    label: None,
                    value: None,
                    key: None,
                    url: None,
                    rect: None,
                    a11y: None,
                    pace_hint: None,
                    metadata: None,
                },
                FSceneActionEvent {
                    id: "act-2".to_string(),
                    timestamp_ms: 1500.0,
                    end_timestamp_ms: Some(2000.0),
                    action_type: FSceneActionType::Type,
                    selector: Some("#name".to_string()),
                    label: None,
                    value: None,
                    key: None,
                    url: None,
                    rect: None,
                    a11y: None,
                    pace_hint: None,
                    metadata: None,
                },
            ],
            keystrokes: vec![],
            dom_rects: vec![],
            narration_cues: vec![
                FSceneNarrationCue {
                    id: "cue-1".to_string(),
                    timestamp_ms: 0.0,
                    end_timestamp_ms: Some(1200.0),
                    text: "Klicken Sie auf Neues Projekt".to_string(),
                    locale: Some("de-DE".to_string()),
                    voice: None,
                    action_event_id: Some("act-1".to_string()),
                    hold_strategy: FSceneHoldStrategy::StretchIdle,
                },
                FSceneNarrationCue {
                    id: "cue-2".to_string(),
                    timestamp_ms: 1200.0,
                    end_timestamp_ms: Some(2400.0),
                    text: "Geben Sie den Namen ein".to_string(),
                    locale: Some("de-DE".to_string()),
                    voice: None,
                    action_event_id: Some("act-2".to_string()),
                    hold_strategy: FSceneHoldStrategy::StretchIdle,
                },
            ],
            captions: HashMap::new(),
        };

        // German cue-1 takes 2800ms (+1600ms over the 1200ms slot); cue-2 fits in 1200ms.
        let durations = HashMap::from([
            ("cue-1".to_string(), 2800.0),
            ("cue-2".to_string(), 1100.0),
        ]);
        let plan = plan_idle_hold_stretch(&timeline, 2500.0, 60.0, "de-DE", &durations);

        assert_eq!(plan.total_added_idle_frames, 96); // 1600ms * 60fps = 96 frames
        assert!((plan.total_added_idle_ms - 1600.0).abs() < 0.01);
        assert!((plan.stretched_duration_ms - 4100.0).abs() < 0.01);

        // Action 1 (at 400..800ms) happens BEFORE the 1200ms idle hold, so it is untouched.
        assert!((plan.remapped_actions[0].output_timestamp_ms - 400.0).abs() < 0.01);
        assert!((plan.remapped_actions[0].output_end_timestamp_ms.unwrap() - 800.0).abs() < 0.01);
        // Action 2 (at 1500..2000ms) shifts by +1600ms to 3100..3600ms without distortion!
        assert!((plan.remapped_actions[1].output_timestamp_ms - 3100.0).abs() < 0.01);
        assert!((plan.remapped_actions[1].output_end_timestamp_ms.unwrap() - 3600.0).abs() < 0.01);

        // Sampling during the idle-hold window [1200..2800ms] holds source frame at 1200ms.
        assert!((plan.map_output_to_source_ms(2000.0) - 1200.0).abs() < 0.01);
        assert!((plan.map_output_to_source_ms(3200.0) - 1600.0).abs() < 0.01);

        let stretched_tl = plan.apply_to_timeline(&timeline);
        assert!((stretched_tl.action_events[1].timestamp_ms - 3100.0).abs() < 0.01);
    }
}
