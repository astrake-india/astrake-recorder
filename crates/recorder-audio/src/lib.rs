pub mod asr;
pub mod dsp;
pub mod error;
pub mod indic_tts;
pub mod ort_runtime;
pub mod phonemizer;
pub mod planner;
pub mod sfx;
pub mod tts;
pub mod wav;

pub use asr::{force_align_energy_phonemes, AsrResult, MoonshineAsrConfig, MoonshineAsrEngine};
pub use dsp::{
    db_to_linear, measure_integrated_lufs, measure_loudness_and_true_peak, mix_narration_and_bgm,
    normalize_lufs, resample_audio, AudioMixConfig, MixedAudioResult, NarrationCueAudio,
    SpeechWindow, DEFAULT_BGM_DUCK_DB, DEFAULT_TARGET_LUFS, DEFAULT_TRUE_PEAK_CEILING_DB,
};
pub use error::AudioError;
pub use indic_tts::{
    encode_indic_tokens, parse_sherpa_tokens_file, IndicSynthesisOutput, IndicTtsConfig,
    IndicVitsOnnxEngine, INDIC_SAMPLE_RATE_HZ,
};
pub use ort_runtime::{default_models_dir, resolve_ort_dylib_path};
pub use phonemizer::{PermissivePhonemizer, PhonemeResult, WordPhonemes, KOKORO_V1_VOCAB_PAIRS};
pub use planner::{
    plan_idle_hold_stretch, RemappedActionTimestamp, RemappedNarrationCue, TimeStretchPlan,
    TimelineSegment, TimelineSegmentKind,
};
pub use sfx::{
    parse_ambient_mood, parse_sfx_kind, synthesize_ambient_bed, synthesize_sfx,
    synthesize_sfx_track, AmbientMood, SfxCueInput, SfxKind, SFX_DEFAULT_SAMPLE_RATE_HZ,
};
pub use tts::{
    split_text_for_kokoro, KokoroOnnxEngine, KokoroTtsConfig, TtsSynthesisOutput,
    KOKORO_MAX_CHUNK_TOKENS, KOKORO_SAMPLE_RATE_HZ,
};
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
        assert!(!hi.ipa.contains('ɦ'));

        // Verify Devanagari matra + halant + final schwa deletion produce accurate syllables
        let namaste = g2p.phonemize("नमस्ते", "hi-IN");
        assert!(namaste.ipa.contains("nəməsteː"), "got {}", namaste.ipa);
        let kamal = g2p.phonemize("कमल", "hi-IN");
        assert!(kamal.ipa.contains("kəməl"), "got {}", kamal.ipa);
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
                ducks_bgm: true,
                role: Some("speech".to_string()),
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
                ducks_bgm: true,
                role: Some("speech".to_string()),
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
        assert!(full_mix.true_peak_dbfs <= -1.1);
        assert!(full_mix.audio.peak_linear() <= 0.88);
    }

    #[test]
    fn kokoro_vocab_ids_and_token_splitting_match_official_spec() {
        let mut g2p = PermissivePhonemizer::new();
        assert_eq!(g2p.vocab_id(" "), Some(16));
        assert_eq!(g2p.vocab_id("A"), Some(24));
        assert_eq!(g2p.vocab_id("a"), Some(43));
        assert_eq!(g2p.vocab_id("b"), Some(44));
        assert_eq!(g2p.vocab_id("d"), Some(46));
        assert_eq!(g2p.vocab_id("i"), Some(51));
        assert_eq!(g2p.vocab_id("k"), Some(53));
        assert_eq!(g2p.vocab_id("s"), Some(61));
        assert_eq!(g2p.vocab_id("t"), Some(62));
        assert_eq!(g2p.vocab_id("ə"), Some(83));
        assert_eq!(g2p.vocab_id("ɹ"), Some(123));
        assert_eq!(g2p.vocab_id("ˈ"), Some(156));
        assert_eq!(g2p.vocab_id("ː"), Some(158));
        // Synthetic multi-codepoint tokens must never exist and unknown chars must return None.
        assert_eq!(g2p.vocab_id("iː"), None);
        assert_eq!(g2p.vocab_id("uː"), None);
        assert_eq!(g2p.vocab_id("★"), None);

        // Long vowels must split cleanly into vowel + 158 ("ː") rather than fake tokens.
        let res = g2p.phonemize("see", "en-US");
        assert!(res.tokens.contains(&"i".to_string()));
        assert!(res.tokens.contains(&"ː".to_string()));
        assert!(!res.tokens.contains(&"iː".to_string()));
        assert!(res.token_ids.contains(&51));
        assert!(res.token_ids.contains(&158));

        // Currency/numbers + pronunciation overrides + long sentence chunking (>450 tokens).
        g2p.set_pronunciation_overrides(HashMap::from([(
            "gstin".to_string(),
            "G S T I N".to_string(),
        )]));
        let invoice = g2p.phonemize("GSTIN total ₹24,960", "en-US");
        let spoken_words: Vec<String> = invoice
            .words
            .iter()
            .map(|w| w.word.to_ascii_lowercase())
            .collect();
        assert!(spoken_words.contains(&"twenty".to_string()));
        assert!(spoken_words.contains(&"rupees".to_string()));

        let long_text = vec!["Click New Project and approve invoice total.".to_string(); 16].join(" ");
        let chunks = split_text_for_kokoro(&g2p, &long_text, "en-US", KOKORO_MAX_CHUNK_TOKENS);
        assert!(chunks.len() >= 2);
        for c in chunks {
            assert!(g2p.phonemize(&c, "en-US").token_ids.len() <= KOKORO_MAX_CHUNK_TOKENS + 2);
        }
    }

    #[test]
    fn oversampled_true_peak_limiter_and_non_ducking_sfx_bus() {
        // Construct sharp Nyquist impulses atop low RMS sine to trigger inter-sample overshoot.
        let sr = 48_000_u32;
        let frames = (sr as usize) * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for f in 0..frames {
            let mut v = 0.08 * (TAU * 220.0 * (f as f32 / sr as f32)).sin();
            if f % 4800 == 1200 {
                v = 0.99;
            }
            samples.push(v);
            samples.push(v);
        }
        let plosive = AudioBuffer::new(samples, sr, 2).unwrap();
        let (limited, lufs) = normalize_lufs(&plosive, -14.0, DEFAULT_TRUE_PEAK_CEILING_DB).unwrap();
        let (_measured_lufs, measured_tp) = measure_loudness_and_true_peak(&limited).unwrap();
        assert!(
            measured_tp <= -1.1,
            "expected true peak <= -1.1 dBTP, got {measured_tp:.2} dBTP"
        );
        assert!(
            (lufs - (-14.0)).abs() < 0.8,
            "expected LUFS near -14.0, got {lufs:.2}"
        );

        // Full-duration non-ducking SFX bus must NOT duck BGM outside real speech windows.
        let bgm = sine_wave(220.0, 0.25, 3000.0, 48_000, 2);
        let silent_sfx = AudioBuffer::silence(3000.0, 48_000, 2).unwrap();
        let speech = AudioBuffer::silence(600.0, 48_000, 1).unwrap();
        let mixed = mix_narration_and_bgm(
            &[
                NarrationCueAudio {
                    id: "sfx-master".to_string(),
                    start_ms: 0.0,
                    audio: silent_sfx,
                    gain_db: 0.0,
                    ducks_bgm: false,
                    role: Some("sfx".to_string()),
                },
                NarrationCueAudio {
                    id: "turn-1".to_string(),
                    start_ms: 1500.0,
                    audio: speech,
                    gain_db: 0.0,
                    ducks_bgm: true,
                    role: Some("speech".to_string()),
                },
            ],
            Some(&bgm),
            &AudioMixConfig::default(),
        )
        .unwrap();

        assert_eq!(mixed.speech_windows.len(), 1);
        assert_eq!(mixed.speech_windows[0].id, "turn-1");
        let idle_db = mixed.audio.rms_db_in_window(200.0, 1000.0);
        let ducked_db = mixed.audio.rms_db_in_window(1650.0, 1950.0);
        assert!(
            idle_db - ducked_db > 15.0,
            "expected BGM un-ducked outside turn-1 (idle={idle_db:.2}, ducked={ducked_db:.2})"
        );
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

    fn word_error_rate(reference: &str, hypothesis: &str) -> f64 {
        let norm = |s: &str| -> Vec<String> {
            s.split(|c: char| !c.is_alphanumeric())
                .filter(|w| !w.is_empty())
                .map(|w| w.to_ascii_lowercase())
                .collect()
        };
        let r = norm(reference);
        let h = norm(hypothesis);
        if r.is_empty() {
            return if h.is_empty() { 0.0 } else { 1.0 };
        }
        let mut dp = vec![vec![0usize; h.len() + 1]; r.len() + 1];
        for (i, row) in dp.iter_mut().enumerate() {
            row[0] = i;
        }
        for (j, cell) in dp[0].iter_mut().enumerate() {
            *cell = j;
        }
        for i in 1..=r.len() {
            for j in 1..=h.len() {
                let cost = if r[i - 1] == h[j - 1] { 0 } else { 1 };
                dp[i][j] = (dp[i - 1][j] + 1)
                    .min(dp[i][j - 1] + 1)
                    .min(dp[i - 1][j - 1] + cost);
            }
        }
        dp[r.len()][h.len()] as f64 / r.len() as f64
    }

    #[test]
    fn live_kokoro_to_moonshine_wer_under_15_percent() {
        let models_dir = crate::default_models_dir();
        let kokoro_dir = models_dir.join("kokoro-82m-q8");
        let moonshine_dir = models_dir.join("moonshine-base-en");
        if !kokoro_dir.join("kokoro-v1.0.int8.onnx").exists()
            || !kokoro_dir.join("tokenizer.json").exists()
            || !kokoro_dir.join("us_gold.json").exists()
            || !kokoro_dir.join("voices").join("af_heart.bin").exists()
            || !moonshine_dir.join("encoder_model.onnx").exists()
            || !moonshine_dir.join("decoder_model_merged.onnx").exists()
            || !moonshine_dir.join("tokenizer.json").exists()
        {
            return;
        }

        let prompt = "Welcome to Astrake Recorder. Capture smooth sixty frame per second product demos with zero friction.";
        let mut tts_heart = KokoroOnnxEngine::new(KokoroTtsConfig {
            models_dir: Some(models_dir.clone()),
            voice_id: "af_heart".to_string(),
            allow_fallback: false,
            ..KokoroTtsConfig::default()
        })
        .unwrap();
        let out_heart = tts_heart.synthesize(prompt, "en-US").unwrap();
        assert!(out_heart.used_onnx);
        assert!(out_heart.audio.duration_ms() > 2500.0);

        if kokoro_dir.join("voices").join("am_michael.bin").exists() {
            let mut tts_michael = KokoroOnnxEngine::new(KokoroTtsConfig {
                models_dir: Some(models_dir.clone()),
                voice_id: "am_michael".to_string(),
                allow_fallback: false,
                ..KokoroTtsConfig::default()
            })
            .unwrap();
            let out_michael = tts_michael.synthesize("Hello from operator.", "en-US").unwrap();
            let out_heart_short = tts_heart.synthesize("Hello from operator.", "en-US").unwrap();
            assert_ne!(
                out_heart_short.audio.samples, out_michael.audio.samples,
                "different voices must resolve distinct style vectors"
            );
        }

        let mut asr = MoonshineAsrEngine::new(MoonshineAsrConfig {
            encoder_model_path: Some(moonshine_dir.join("encoder_model.onnx")),
            decoder_model_path: Some(moonshine_dir.join("decoder_model_merged.onnx")),
            tokenizer_path: Some(moonshine_dir.join("tokenizer.json")),
            allow_fallback: false,
            ..MoonshineAsrConfig::default()
        })
        .unwrap();
        let transcribed = asr.transcribe(&out_heart.audio).unwrap();
        assert!(transcribed.used_onnx);
        assert!(!transcribed.text.trim().is_empty());

        let wer = word_error_rate(prompt, &transcribed.text);
        eprintln!(
            "Live Kokoro->Moonshine transcript: {:?} (WER: {:.2}%)",
            transcribed.text,
            wer * 100.0
        );
        assert!(
            wer < 0.15,
            "expected WER < 15%, got {:.2}% (transcript: {:?})",
            wer * 100.0,
            transcribed.text
        );
    }

    #[test]
    fn indic_tokens_parser_preserves_space_and_add_blank() {
        let tmp = TempDir::new().unwrap();
        let tok_path = tmp.path().join("tokens.txt");
        std::fs::write(&tok_path, "  16\nक 169\nा 210\nম 316\n").unwrap();
        let vocab = parse_sherpa_tokens_file(&tok_path).unwrap();
        assert_eq!(vocab.get(" "), Some(&16));
        assert_eq!(vocab.get("क"), Some(&169));
        let encoded = encode_indic_tokens("का।", &vocab, true);
        assert_eq!(encoded, vec![0, 169, 0, 210, 0]);
    }
}
