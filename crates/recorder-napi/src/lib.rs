use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use recorder_audio::{
    decode_audio_bytes, decode_audio_file, encode_wav_pcm16_bytes, mix_narration_and_bgm,
    parse_ambient_mood, parse_sfx_kind, plan_idle_hold_stretch as audio_plan_idle_hold_stretch,
    synthesize_ambient_bed as audio_synthesize_ambient_bed,
    synthesize_sfx_track as audio_synthesize_sfx_track, write_wav_pcm16, AudioMixConfig,
    IndicTtsConfig, IndicVitsOnnxEngine, KokoroOnnxEngine, KokoroTtsConfig, MoonshineAsrConfig,
    MoonshineAsrEngine, NarrationCueAudio, SfxCueInput, SFX_DEFAULT_SAMPLE_RATE_HZ,
};
use recorder_core::brand_kit::BrandKit;
use recorder_core::fscene::{FSceneBundle, FSceneTimeline};
use recorder_core::{IdleHoldMotion, RenderAspect, RenderSceneConfig, SpringConfig};
use recorder_encode::{
    probe_encoders as encode_probe_encoders, render_and_encode, render_multi_aspect_and_encode,
    verify_media as encode_verify_media, MultiAspectOutputSpec, OutputContainer,
    RenderAndEncodeOptions, RenderAndEncodeResult, VerifyMediaOptions,
};
use recorder_os_capture::{
    create_default_capturer, list_capturable_windows as os_list_capturable_windows,
    OsCaptureBackend, OsCaptureConfig, PixelFormat, WindowInfo,
};

pub fn native_abi_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[napi]
pub fn get_native_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
pub struct ProbeEncodersJsOptions {
    pub ffmpeg_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct ProbedEncoderJs {
    pub name: String,
    pub codec: String,
    pub tier: String,
    pub listed_by_ffmpeg: bool,
    pub functional: bool,
    pub detail: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct EncoderProbeJsResult {
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub encoders: Vec<ProbedEncoderJs>,
    pub selected_h264: Option<String>,
    pub selected_av1: Option<String>,
    pub supports_gif: bool,
    pub supports_webp: bool,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct VerifyMediaJsOptions {
    pub path: String,
    pub expected_width: Option<u32>,
    pub expected_height: Option<u32>,
    pub min_duration_sec: Option<f64>,
    pub expected_codec: Option<String>,
    pub require_yuv420p: Option<bool>,
    pub ffmpeg_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct MediaVerificationJs {
    pub path: String,
    pub codec_name: String,
    pub pix_fmt: String,
    pub width: u32,
    pub height: u32,
    pub duration_sec: f64,
    pub byte_size: f64,
    pub passed: bool,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct RenderSceneJsOptions {
    pub scene_dir: String,
    pub output_path: String,
    pub aspect: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub format: Option<String>,
    pub fps: Option<f64>,
    pub brand_kit_json: Option<String>,
    pub spring_stiffness: Option<f64>,
    pub spring_damping: Option<f64>,
    pub spring_mass: Option<f64>,
    pub max_zoom: Option<f64>,
    pub enable_camera_zoom: Option<bool>,
    pub idle_hold_motion: Option<String>,
    pub caption_locale: Option<String>,
    pub ffmpeg_path: Option<String>,
    pub preferred_encoder: Option<String>,
    pub verify: Option<bool>,
    pub audio_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct MultiAspectOutputJsSpec {
    pub aspect: String,
    pub output_path: String,
    pub format: Option<String>,
    pub audio_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct RenderMultiAspectJsOptions {
    pub scene_dir: String,
    pub outputs: Vec<MultiAspectOutputJsSpec>,
    pub fps: Option<f64>,
    pub brand_kit_json: Option<String>,
    pub spring_stiffness: Option<f64>,
    pub spring_damping: Option<f64>,
    pub spring_mass: Option<f64>,
    pub max_zoom: Option<f64>,
    pub enable_camera_zoom: Option<bool>,
    pub idle_hold_motion: Option<String>,
    pub caption_locale: Option<String>,
    pub ffmpeg_path: Option<String>,
    pub preferred_encoder: Option<String>,
    pub verify: Option<bool>,
    pub audio_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct RenderResultJs {
    pub aspect: String,
    pub output_path: String,
    pub format: String,
    pub encoder_used: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frame_count: u32,
    pub duration_ms: f64,
    pub verification: Option<MediaVerificationJs>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct MultiAspectRenderResultJs {
    pub results: Vec<RenderResultJs>,
    pub total_duration_ms: f64,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct WordTimingJs {
    pub word: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub confidence: Option<f64>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SynthesizeSpeechJsOptions {
    pub text: String,
    pub locale: Option<String>,
    pub voice: Option<String>,
    pub speed: Option<f64>,
    pub output_path: Option<String>,
    pub models_dir: Option<String>,
    pub model_path: Option<String>,
    pub voices_path: Option<String>,
    pub tokenizer_path: Option<String>,
    pub ort_dylib_path: Option<String>,
    pub allow_fallback: Option<bool>,
    pub pronunciation_overrides: Option<HashMap<String, String>>,
}

#[napi(object)]
pub struct SynthesizeSpeechJsResult {
    pub wav_bytes: Buffer,
    pub sample_rate_hz: u32,
    pub channels: u32,
    pub duration_ms: f64,
    pub output_path: Option<String>,
    pub used_onnx: bool,
    pub fallback_reason: Option<String>,
    pub word_timings: Vec<WordTimingJs>,
}

#[napi(object)]
pub struct AlignCaptionsJsOptions {
    pub audio_path: Option<String>,
    pub wav_bytes: Option<Buffer>,
    pub reference_text: String,
    pub locale: Option<String>,
    pub models_dir: Option<String>,
    pub encoder_model_path: Option<String>,
    pub decoder_model_path: Option<String>,
    pub tokenizer_path: Option<String>,
    pub ort_dylib_path: Option<String>,
    pub allow_fallback: Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct AlignCaptionsJsResult {
    pub text: String,
    pub duration_ms: f64,
    pub words: Vec<WordTimingJs>,
    pub used_onnx: bool,
    pub fallback_reason: Option<String>,
}

#[napi(object)]
pub struct MixNarrationCueJsInput {
    pub id: String,
    pub start_ms: f64,
    pub audio_path: Option<String>,
    pub wav_bytes: Option<Buffer>,
    pub gain_db: Option<f64>,
    pub ducks_bgm: Option<bool>,
    pub role: Option<String>,
}

#[napi(object)]
pub struct MixAudioTrackJsOptions {
    pub cues: Vec<MixNarrationCueJsInput>,
    pub bgm_path: Option<String>,
    pub bgm_wav_bytes: Option<Buffer>,
    pub output_path: String,
    pub target_sample_rate_hz: Option<u32>,
    pub target_channels: Option<u32>,
    pub target_lufs: Option<f64>,
    pub bgm_base_gain_db: Option<f64>,
    pub bgm_duck_db: Option<f64>,
    pub true_peak_ceiling_db: Option<f64>,
    pub min_duration_ms: Option<f64>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SpeechWindowJs {
    pub id: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SfxCueJsInput {
    pub kind: String,
    pub start_ms: f64,
    pub gain: Option<f64>,
    pub pan: Option<f64>,
    pub duration_ms: Option<f64>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SynthesizeSfxTrackJsOptions {
    pub cues: Vec<SfxCueJsInput>,
    pub total_duration_ms: f64,
    pub sample_rate_hz: Option<u32>,
    pub output_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SynthesizeAmbientBedJsOptions {
    pub mood: Option<String>,
    pub duration_ms: f64,
    pub sample_rate_hz: Option<u32>,
    pub seed: Option<u32>,
    pub output_path: Option<String>,
}

#[napi(object)]
pub struct SynthesizeAudioTrackJsResult {
    pub wav_bytes: Buffer,
    pub sample_rate_hz: u32,
    pub channels: u32,
    pub duration_ms: f64,
    pub output_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct MixAudioTrackJsResult {
    pub output_path: String,
    pub sample_rate_hz: u32,
    pub channels: u32,
    pub duration_ms: f64,
    pub integrated_lufs: f64,
    pub peak_dbfs: f64,
    pub true_peak_dbfs: f64,
    pub speech_windows: Vec<SpeechWindowJs>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct PlanIdleHoldStretchJsOptions {
    pub scene_dir: Option<String>,
    pub timeline_json: Option<String>,
    pub original_duration_ms: Option<f64>,
    pub fps: Option<f64>,
    pub locale: String,
    pub cue_durations_ms: HashMap<String, f64>,
    pub apply_to_timeline_out_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct TimelineSegmentJs {
    pub kind: String,
    pub source_start_ms: f64,
    pub source_end_ms: f64,
    pub output_start_ms: f64,
    pub output_end_ms: f64,
    pub hold_cue_id: Option<String>,
    pub hold_frames: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct RemappedNarrationCueJs {
    pub id: String,
    pub original_start_ms: f64,
    pub original_end_ms: f64,
    pub output_start_ms: f64,
    pub output_end_ms: f64,
    pub audio_duration_ms: f64,
    pub added_idle_ms: f64,
    pub added_idle_frames: u32,
    pub overflow_ms: f64,
    pub strategy: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct RemappedActionTimestampJs {
    pub id: String,
    pub original_timestamp_ms: f64,
    pub output_timestamp_ms: f64,
    pub output_end_timestamp_ms: Option<f64>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct TimeStretchPlanJs {
    pub locale: String,
    pub fps: f64,
    pub original_duration_ms: f64,
    pub stretched_duration_ms: f64,
    pub total_added_idle_ms: f64,
    pub total_added_idle_frames: u32,
    pub segments: Vec<TimelineSegmentJs>,
    pub remapped_cues: Vec<RemappedNarrationCueJs>,
    pub remapped_actions: Vec<RemappedActionTimestampJs>,
    pub warnings: Vec<String>,
    pub stretched_timeline_json: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct WindowRectJs {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct WindowInfoJs {
    pub id: f64,
    pub title: String,
    pub class_name: Option<String>,
    pub process_id: u32,
    pub bounds: WindowRectJs,
    pub visible: bool,
    pub minimized: bool,
    pub backend: String,
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
pub struct CaptureWindowFrameJsOptions {
    pub window_id: Option<f64>,
    pub window_title: Option<String>,
    pub format: Option<String>,
    pub jpeg_quality: Option<u8>,
    pub include_cursor: Option<bool>,
    pub output_path: Option<String>,
}

#[napi(object)]
pub struct CaptureWindowFrameJsResult {
    pub window: WindowInfoJs,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub timestamp_ms: f64,
    pub data: Buffer,
    pub output_path: Option<String>,
}

fn parse_aspect(aspect: Option<&str>, width: Option<u32>, height: Option<u32>) -> Result<RenderAspect> {
    if let (Some(w), Some(h)) = (width, height) {
        return Ok(RenderAspect::Custom {
            width: w,
            height: h,
        });
    }
    match aspect.unwrap_or("16:9").trim().to_ascii_lowercase().as_str() {
        "16:9" | "landscape" => Ok(RenderAspect::Landscape16x9),
        "9:16" | "portrait" => Ok(RenderAspect::Portrait9x16),
        "1:1" | "square" => Ok(RenderAspect::Square1x1),
        other => {
            if let Some((w_str, h_str)) = other.split_once('x') {
                if let (Ok(w), Ok(h)) = (w_str.parse::<u32>(), h_str.parse::<u32>()) {
                    return Ok(RenderAspect::Custom {
                        width: w,
                        height: h,
                    });
                }
            }
            Err(Error::from_reason(format!(
                "Unsupported aspect \"{other}\" (expected 16:9, 9:16, 1:1, or WxH)"
            )))
        }
    }
}

fn parse_idle_hold_motion(raw: Option<&str>) -> Result<Option<IdleHoldMotion>> {
    match raw {
        None => Ok(None),
        Some(v) => match v.trim().to_ascii_lowercase().as_str() {
            "" => Ok(None),
            "none" | "off" | "false" => Ok(Some(IdleHoldMotion::None)),
            "subtle" => Ok(Some(IdleHoldMotion::Subtle)),
            "ken-burns" | "ken_burns" | "kenburns" => Ok(Some(IdleHoldMotion::KenBurns)),
            other => Err(Error::from_reason(format!(
                "Unsupported idleHoldMotion \"{other}\" (expected none, subtle, ken-burns)"
            ))),
        },
    }
}

fn parse_format(fmt: Option<&str>) -> Result<OutputContainer> {
    match fmt.unwrap_or("mp4-auto").trim().to_ascii_lowercase().as_str() {
        "mp4-h264" | "h264" => Ok(OutputContainer::Mp4H264),
        "mp4-av1" | "av1" => Ok(OutputContainer::Mp4Av1),
        "mp4" | "mp4-auto" | "auto" => Ok(OutputContainer::Mp4Auto),
        "gif" => Ok(OutputContainer::Gif),
        "webp" => Ok(OutputContainer::Webp),
        other => Err(Error::from_reason(format!(
            "Unsupported output format \"{other}\" (expected mp4-h264, mp4-av1, mp4-auto, gif, webp)"
        ))),
    }
}

fn format_to_str(fmt: OutputContainer) -> &'static str {
    match fmt {
        OutputContainer::Mp4H264 => "mp4-h264",
        OutputContainer::Mp4Av1 => "mp4-av1",
        OutputContainer::Mp4Auto => "mp4-auto",
        OutputContainer::Gif => "gif",
        OutputContainer::Webp => "webp",
    }
}

fn build_spring(
    stiffness: Option<f64>,
    damping: Option<f64>,
    mass: Option<f64>,
    max_zoom: Option<f64>,
) -> SpringConfig {
    let mut cfg = SpringConfig::default();
    if let Some(k) = stiffness {
        cfg.stiffness = k;
        if damping.is_none() {
            cfg.damping = 2.0 * (k * mass.unwrap_or(cfg.mass)).sqrt();
        }
    }
    if let Some(m) = mass {
        cfg.mass = m;
        if damping.is_none() {
            cfg.damping = 2.0 * (cfg.stiffness * m).sqrt();
        }
    }
    if let Some(d) = damping {
        cfg.damping = d;
    }
    if let Some(z) = max_zoom {
        cfg.max_zoom = z;
    }
    cfg
}

fn parse_brand_kit(json_opt: Option<&str>) -> Result<BrandKit> {
    match json_opt {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str(raw)
            .map_err(|e| Error::from_reason(format!("Invalid brandKitJson: {e}"))),
        _ => Ok(BrandKit::default()),
    }
}

fn map_verification(v: recorder_encode::MediaVerification) -> MediaVerificationJs {
    MediaVerificationJs {
        path: v.path,
        codec_name: v.codec_name,
        pix_fmt: v.pix_fmt,
        width: v.width,
        height: v.height,
        duration_sec: v.duration_sec,
        byte_size: v.byte_size as f64,
        passed: v.passed,
    }
}

fn map_render_result(r: RenderAndEncodeResult) -> RenderResultJs {
    RenderResultJs {
        aspect: r.aspect,
        output_path: r.output_path,
        format: format_to_str(r.format).to_string(),
        encoder_used: r.encoder_used,
        width: r.width,
        height: r.height,
        fps: r.fps,
        frame_count: r.frame_count as u32,
        duration_ms: r.duration_ms,
        verification: r.verification.map(map_verification),
    }
}

fn map_window_info(w: WindowInfo) -> WindowInfoJs {
    let backend = match w.backend {
        OsCaptureBackend::ScreenCaptureKit => "screen-capture-kit",
        OsCaptureBackend::WindowsGraphicsCapture => "windows-graphics-capture",
        OsCaptureBackend::WindowsGdi => "windows-gdi",
        OsCaptureBackend::PipeWire => "pipewire",
        OsCaptureBackend::X11 => "x11",
    };
    WindowInfoJs {
        id: w.id as f64,
        title: w.title,
        class_name: w.class_name,
        process_id: w.process_id,
        bounds: WindowRectJs {
            x: w.bounds.x,
            y: w.bounds.y,
            width: w.bounds.width,
            height: w.bounds.height,
        },
        visible: w.visible,
        minimized: w.minimized,
        backend: backend.to_string(),
    }
}

pub struct ProbeEncodersTask {
    ffmpeg_path: Option<String>,
}

#[napi]
impl Task for ProbeEncodersTask {
    type Output = EncoderProbeJsResult;
    type JsValue = EncoderProbeJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let res = encode_probe_encoders(self.ffmpeg_path.as_deref().map(Path::new))
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(EncoderProbeJsResult {
            ffmpeg_path: res.ffmpeg_path,
            ffprobe_path: res.ffprobe_path,
            encoders: res
                .encoders
                .into_iter()
                .map(|e| ProbedEncoderJs {
                    name: e.name,
                    codec: match e.codec {
                        recorder_encode::VideoCodecKind::H264 => "h264".into(),
                        recorder_encode::VideoCodecKind::Av1 => "av1".into(),
                    },
                    tier: match e.tier {
                        recorder_encode::EncoderTier::Hardware => "hardware".into(),
                        recorder_encode::EncoderTier::LgplSoftware => "lgplSoftware".into(),
                    },
                    listed_by_ffmpeg: e.listed_by_ffmpeg,
                    functional: e.functional,
                    detail: e.detail,
                })
                .collect(),
            selected_h264: res.selected_h264,
            selected_av1: res.selected_av1,
            supports_gif: res.supports_gif,
            supports_webp: res.supports_webp,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn probe_encoders(options: Option<ProbeEncodersJsOptions>) -> AsyncTask<ProbeEncodersTask> {
    AsyncTask::new(ProbeEncodersTask {
        ffmpeg_path: options.and_then(|o| o.ffmpeg_path),
    })
}

pub struct VerifyMediaTask {
    opts: VerifyMediaOptions,
}

#[napi]
impl Task for VerifyMediaTask {
    type Output = MediaVerificationJs;
    type JsValue = MediaVerificationJs;

    fn compute(&mut self) -> Result<Self::Output> {
        let res =
            encode_verify_media(&self.opts).map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(map_verification(res))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn verify_media(options: VerifyMediaJsOptions) -> AsyncTask<VerifyMediaTask> {
    AsyncTask::new(VerifyMediaTask {
        opts: VerifyMediaOptions {
            path: options.path,
            expected_width: options.expected_width,
            expected_height: options.expected_height,
            min_duration_sec: options.min_duration_sec.unwrap_or(0.2),
            expected_codec: options.expected_codec,
            require_yuv420p: options.require_yuv420p.unwrap_or(true),
            ffmpeg_path: options.ffmpeg_path,
        },
    })
}

pub struct RenderSceneTask {
    opts: RenderAndEncodeOptions,
}

#[napi]
impl Task for RenderSceneTask {
    type Output = RenderResultJs;
    type JsValue = RenderResultJs;

    fn compute(&mut self) -> Result<Self::Output> {
        let res = render_and_encode(&self.opts).map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(map_render_result(res))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn render_scene(options: RenderSceneJsOptions) -> Result<AsyncTask<RenderSceneTask>> {
    let aspect = parse_aspect(options.aspect.as_deref(), options.width, options.height)?;
    let format = parse_format(options.format.as_deref())?;
    let brand_kit = parse_brand_kit(options.brand_kit_json.as_deref())?;
    let spring = build_spring(
        options.spring_stiffness,
        options.spring_damping,
        options.spring_mass,
        options.max_zoom,
    );

    let enable_camera_zoom = options.enable_camera_zoom.unwrap_or(true);
    let idle_hold_motion = parse_idle_hold_motion(options.idle_hold_motion.as_deref())?;

    let encode_opts = RenderAndEncodeOptions {
        scene_dir: options.scene_dir,
        output_path: options.output_path,
        format,
        render_config: RenderSceneConfig {
            aspect,
            fps: options.fps.unwrap_or(60.0),
            brand_kit,
            spring,
            enable_camera_zoom,
            idle_hold_motion,
            caption_locale: options.caption_locale,
        },
        ffmpeg_path: options.ffmpeg_path,
        preferred_encoder: options.preferred_encoder,
        verify: options.verify.unwrap_or(true),
        audio_path: options.audio_path,
    };

    Ok(AsyncTask::new(RenderSceneTask { opts: encode_opts }))
}

pub struct RenderMultiAspectTask {
    scene_dir: String,
    outputs: Vec<MultiAspectOutputSpec>,
    base_config: RenderSceneConfig,
    ffmpeg_path: Option<String>,
    preferred_encoder: Option<String>,
    verify: bool,
    audio_path: Option<String>,
}

#[napi]
impl Task for RenderMultiAspectTask {
    type Output = MultiAspectRenderResultJs;
    type JsValue = MultiAspectRenderResultJs;

    fn compute(&mut self) -> Result<Self::Output> {
        let started = std::time::Instant::now();
        let results = render_multi_aspect_and_encode(
            &self.scene_dir,
            &self.outputs,
            &self.base_config,
            self.ffmpeg_path.as_deref(),
            self.preferred_encoder.as_deref(),
            self.verify,
            self.audio_path.as_deref(),
        )
        .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(MultiAspectRenderResultJs {
            results: results.into_iter().map(map_render_result).collect(),
            total_duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn render_multi_aspect(
    options: RenderMultiAspectJsOptions,
) -> Result<AsyncTask<RenderMultiAspectTask>> {
    if options.outputs.is_empty() {
        return Err(Error::from_reason(
            "renderMultiAspect requires at least one output spec",
        ));
    }
    let mut specs = Vec::with_capacity(options.outputs.len());
    for o in options.outputs {
        specs.push(MultiAspectOutputSpec {
            aspect: parse_aspect(Some(&o.aspect), None, None)?,
            output_path: o.output_path,
            format: parse_format(o.format.as_deref())?,
            audio_path: o.audio_path,
        });
    }

    let brand_kit = parse_brand_kit(options.brand_kit_json.as_deref())?;
    let spring = build_spring(
        options.spring_stiffness,
        options.spring_damping,
        options.spring_mass,
        options.max_zoom,
    );

    let enable_camera_zoom = options.enable_camera_zoom.unwrap_or(true);
    let idle_hold_motion = parse_idle_hold_motion(options.idle_hold_motion.as_deref())?;
    let default_aspect = specs[0].aspect;
    Ok(AsyncTask::new(RenderMultiAspectTask {
        scene_dir: options.scene_dir,
        outputs: specs,
        base_config: RenderSceneConfig {
            aspect: default_aspect,
            fps: options.fps.unwrap_or(60.0),
            brand_kit,
            spring,
            enable_camera_zoom,
            idle_hold_motion,
            caption_locale: options.caption_locale,
        },
        ffmpeg_path: options.ffmpeg_path,
        preferred_encoder: options.preferred_encoder,
        verify: options.verify.unwrap_or(true),
        audio_path: options.audio_path,
    }))
}

pub struct SynthesizeSpeechOutput {
    wav_bytes: Vec<u8>,
    sample_rate_hz: u32,
    channels: u32,
    duration_ms: f64,
    output_path: Option<String>,
    used_onnx: bool,
    fallback_reason: Option<String>,
    word_timings: Vec<WordTimingJs>,
}

pub struct SynthesizeSpeechTask {
    opts: SynthesizeSpeechJsOptions,
}

#[napi]
impl Task for SynthesizeSpeechTask {
    type Output = SynthesizeSpeechOutput;
    type JsValue = SynthesizeSpeechJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut cfg = KokoroTtsConfig::default();
        if let Some(dir) = self.opts.models_dir.as_deref() {
            let dir_path = PathBuf::from(dir);
            let base = dir_path.join("kokoro-82m-q8");
            cfg.models_dir = Some(dir_path);
            cfg.model_path = Some(base.join("kokoro-v1.0.int8.onnx"));
            cfg.voices_path = Some(base.join("voices-v1.0.bin"));
            cfg.tokenizer_path = Some(base.join("tokenizer.json"));
        }
        if let Some(mp) = self.opts.model_path.as_deref() {
            cfg.model_path = Some(PathBuf::from(mp));
        }
        if let Some(vp) = self.opts.voices_path.as_deref() {
            cfg.voices_path = Some(PathBuf::from(vp));
        }
        if let Some(tp) = self.opts.tokenizer_path.as_deref() {
            cfg.tokenizer_path = Some(PathBuf::from(tp));
        }
        if let Some(ov) = self.opts.pronunciation_overrides.as_ref() {
            cfg.pronunciation_overrides = ov.clone();
        }
        if let Some(ort) = self.opts.ort_dylib_path.as_deref() {
            cfg.ort_dylib_path = Some(PathBuf::from(ort));
        }
        if let Some(voice) = self.opts.voice.as_deref() {
            cfg.voice_id = voice.to_string();
        }
        if let Some(speed) = self.opts.speed {
            cfg.speed = speed as f32;
        }
        if let Some(allow) = self.opts.allow_fallback {
            cfg.allow_fallback = allow;
        }

        let mut engine =
            KokoroOnnxEngine::new(cfg).map_err(|e| Error::from_reason(e.to_string()))?;
        let locale = self.opts.locale.as_deref().unwrap_or("en-US");
        let out = engine
            .synthesize(&self.opts.text, locale)
            .map_err(|e| Error::from_reason(e.to_string()))?;

        let duration_ms = out.audio.duration_ms();
        let sample_rate_hz = out.audio.sample_rate_hz;
        let channels = u32::from(out.audio.channels);
        let wav_bytes =
            encode_wav_pcm16_bytes(&out.audio).map_err(|e| Error::from_reason(e.to_string()))?;

        if let Some(out_path) = self.opts.output_path.as_deref() {
            let p = Path::new(out_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
                }
            }
            fs::write(p, &wav_bytes)
                .map_err(|e| Error::from_reason(format!("Failed to write WAV: {e}")))?;
        }

        Ok(SynthesizeSpeechOutput {
            wav_bytes,
            sample_rate_hz,
            channels,
            duration_ms,
            output_path: self.opts.output_path.clone(),
            used_onnx: out.used_onnx,
            fallback_reason: out.fallback_reason,
            word_timings: out
                .word_timings
                .into_iter()
                .map(|w| WordTimingJs {
                    word: w.word,
                    start_ms: w.start_ms,
                    end_ms: w.end_ms,
                    confidence: w.confidence,
                })
                .collect(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(SynthesizeSpeechJsResult {
            wav_bytes: Buffer::from(output.wav_bytes),
            sample_rate_hz: output.sample_rate_hz,
            channels: output.channels,
            duration_ms: output.duration_ms,
            output_path: output.output_path,
            used_onnx: output.used_onnx,
            fallback_reason: output.fallback_reason,
            word_timings: output.word_timings,
        })
    }
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SynthesizeIndicSpeechJsOptions {
    pub text: String,
    pub speaker_id: Option<i64>,
    pub emotion_id: Option<i64>,
    pub speed: Option<f64>,
    pub output_path: Option<String>,
    pub models_dir: Option<String>,
    pub model_path: Option<String>,
    pub tokens_path: Option<String>,
    pub ort_dylib_path: Option<String>,
    pub allow_fallback: Option<bool>,
}

#[napi]
pub fn synthesize_speech(options: SynthesizeSpeechJsOptions) -> AsyncTask<SynthesizeSpeechTask> {
    AsyncTask::new(SynthesizeSpeechTask { opts: options })
}

pub struct SynthesizeIndicSpeechTask {
    opts: SynthesizeIndicSpeechJsOptions,
}

#[napi]
impl Task for SynthesizeIndicSpeechTask {
    type Output = SynthesizeSpeechOutput;
    type JsValue = SynthesizeSpeechJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut cfg = IndicTtsConfig::default();
        if let Some(dir) = self.opts.models_dir.as_deref() {
            let dir_path = PathBuf::from(dir);
            let base = dir_path.join("indic-rasa-13");
            cfg.models_dir = Some(dir_path);
            cfg.model_path = Some(base.join("model.onnx"));
            cfg.tokens_path = Some(base.join("tokens.txt"));
        }
        if let Some(mp) = self.opts.model_path.as_deref() {
            cfg.model_path = Some(PathBuf::from(mp));
        }
        if let Some(tp) = self.opts.tokens_path.as_deref() {
            cfg.tokens_path = Some(PathBuf::from(tp));
        }
        if let Some(ort) = self.opts.ort_dylib_path.as_deref() {
            cfg.ort_dylib_path = Some(PathBuf::from(ort));
        }
        if let Some(sid) = self.opts.speaker_id {
            cfg.speaker_id = sid;
        }
        if let Some(eid) = self.opts.emotion_id {
            cfg.emotion_id = eid;
        }
        if let Some(speed) = self.opts.speed {
            cfg.speed = speed as f32;
        }
        if let Some(allow) = self.opts.allow_fallback {
            cfg.allow_fallback = allow;
        }

        let mut engine =
            IndicVitsOnnxEngine::new(cfg).map_err(|e| Error::from_reason(e.to_string()))?;
        let out = engine
            .synthesize(&self.opts.text)
            .map_err(|e| Error::from_reason(e.to_string()))?;

        let duration_ms = out.audio.duration_ms();
        let sample_rate_hz = out.audio.sample_rate_hz;
        let channels = u32::from(out.audio.channels);
        let wav_bytes =
            encode_wav_pcm16_bytes(&out.audio).map_err(|e| Error::from_reason(e.to_string()))?;

        if let Some(out_path) = self.opts.output_path.as_deref() {
            let p = Path::new(out_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
                }
            }
            fs::write(p, &wav_bytes)
                .map_err(|e| Error::from_reason(format!("Failed to write WAV: {e}")))?;
        }

        Ok(SynthesizeSpeechOutput {
            wav_bytes,
            sample_rate_hz,
            channels,
            duration_ms,
            output_path: self.opts.output_path.clone(),
            used_onnx: out.used_onnx,
            fallback_reason: out.fallback_reason,
            word_timings: out
                .word_timings
                .into_iter()
                .map(|w| WordTimingJs {
                    word: w.word,
                    start_ms: w.start_ms,
                    end_ms: w.end_ms,
                    confidence: w.confidence,
                })
                .collect(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(SynthesizeSpeechJsResult {
            wav_bytes: Buffer::from(output.wav_bytes),
            sample_rate_hz: output.sample_rate_hz,
            channels: output.channels,
            duration_ms: output.duration_ms,
            output_path: output.output_path,
            used_onnx: output.used_onnx,
            fallback_reason: output.fallback_reason,
            word_timings: output.word_timings,
        })
    }
}

#[napi]
pub fn synthesize_indic_speech(
    options: SynthesizeIndicSpeechJsOptions,
) -> AsyncTask<SynthesizeIndicSpeechTask> {
    AsyncTask::new(SynthesizeIndicSpeechTask { opts: options })
}

pub struct AlignCaptionsTask {
    audio_path: Option<String>,
    wav_bytes: Option<Vec<u8>>,
    reference_text: String,
    locale: String,
    cfg: MoonshineAsrConfig,
}

#[napi]
impl Task for AlignCaptionsTask {
    type Output = AlignCaptionsJsResult;
    type JsValue = AlignCaptionsJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let audio = if let Some(bytes) = self.wav_bytes.as_deref() {
            decode_audio_bytes(bytes, Some("wav")).map_err(|e| Error::from_reason(e.to_string()))?
        } else if let Some(path) = self.audio_path.as_deref() {
            decode_audio_file(Path::new(path)).map_err(|e| Error::from_reason(e.to_string()))?
        } else {
            return Err(Error::from_reason(
                "alignCaptions requires either audioPath or wavBytes",
            ));
        };

        let mut engine = MoonshineAsrEngine::new(self.cfg.clone())
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let res = engine
            .align_words(&audio, &self.reference_text, Some(&self.locale))
            .map_err(|e| Error::from_reason(e.to_string()))?;

        Ok(AlignCaptionsJsResult {
            text: res.text,
            duration_ms: res.duration_ms,
            words: res
                .words
                .into_iter()
                .map(|w| WordTimingJs {
                    word: w.word,
                    start_ms: w.start_ms,
                    end_ms: w.end_ms,
                    confidence: w.confidence,
                })
                .collect(),
            used_onnx: res.used_onnx,
            fallback_reason: res.fallback_reason,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn align_captions(options: AlignCaptionsJsOptions) -> AsyncTask<AlignCaptionsTask> {
    let locale = options.locale.unwrap_or_else(|| "en-US".to_string());
    let mut cfg = MoonshineAsrConfig {
        locale: locale.clone(),
        ..MoonshineAsrConfig::default()
    };
    if let Some(dir) = options.models_dir.as_deref() {
        let base = Path::new(dir).join("moonshine-base-en");
        cfg.encoder_model_path = Some(base.join("encoder_model.onnx"));
        cfg.decoder_model_path = Some(base.join("decoder_model_merged.onnx"));
        cfg.tokenizer_path = Some(base.join("tokenizer.json"));
    }
    if let Some(enc) = options.encoder_model_path.as_deref() {
        cfg.encoder_model_path = Some(PathBuf::from(enc));
    }
    if let Some(dec) = options.decoder_model_path.as_deref() {
        cfg.decoder_model_path = Some(PathBuf::from(dec));
    }
    if let Some(tok) = options.tokenizer_path.as_deref() {
        cfg.tokenizer_path = Some(PathBuf::from(tok));
    }
    if let Some(ort) = options.ort_dylib_path.as_deref() {
        cfg.ort_dylib_path = Some(PathBuf::from(ort));
    }
    if let Some(allow) = options.allow_fallback {
        cfg.allow_fallback = allow;
    }

    AsyncTask::new(AlignCaptionsTask {
        audio_path: options.audio_path,
        wav_bytes: options.wav_bytes.map(|b| b.to_vec()),
        reference_text: options.reference_text,
        locale,
        cfg,
    })
}

struct OwnedMixCue {
    id: String,
    start_ms: f64,
    audio_path: Option<String>,
    wav_bytes: Option<Vec<u8>>,
    gain_db: f32,
    ducks_bgm: bool,
    role: Option<String>,
}

pub struct MixAudioTrackTask {
    cues: Vec<OwnedMixCue>,
    bgm_path: Option<String>,
    bgm_wav_bytes: Option<Vec<u8>>,
    output_path: String,
    config: AudioMixConfig,
}

#[napi]
impl Task for MixAudioTrackTask {
    type Output = MixAudioTrackJsResult;
    type JsValue = MixAudioTrackJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut narration_cues = Vec::with_capacity(self.cues.len());
        for cue in &self.cues {
            let audio = if let Some(bytes) = cue.wav_bytes.as_deref() {
                decode_audio_bytes(bytes, Some("wav"))
                    .map_err(|e| Error::from_reason(e.to_string()))?
            } else if let Some(path) = cue.audio_path.as_deref() {
                decode_audio_file(Path::new(path)).map_err(|e| Error::from_reason(e.to_string()))?
            } else {
                return Err(Error::from_reason(format!(
                    "Narration cue \"{}\" requires audioPath or wavBytes",
                    cue.id
                )));
            };
            narration_cues.push(NarrationCueAudio {
                id: cue.id.clone(),
                start_ms: cue.start_ms,
                audio,
                gain_db: cue.gain_db,
                ducks_bgm: cue.ducks_bgm,
                role: cue.role.clone(),
            });
        }

        let bgm = if let Some(bytes) = self.bgm_wav_bytes.as_deref() {
            Some(decode_audio_bytes(bytes, Some("wav")).map_err(|e| Error::from_reason(e.to_string()))?)
        } else if let Some(path) = self.bgm_path.as_deref() {
            Some(decode_audio_file(Path::new(path)).map_err(|e| Error::from_reason(e.to_string()))?)
        } else {
            None
        };

        let mixed = mix_narration_and_bgm(&narration_cues, bgm.as_ref(), &self.config)
            .map_err(|e| Error::from_reason(e.to_string()))?;

        let out_path = Path::new(&self.output_path);
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
            }
        }
        write_wav_pcm16(out_path, &mixed.audio).map_err(|e| Error::from_reason(e.to_string()))?;

        Ok(MixAudioTrackJsResult {
            output_path: self.output_path.clone(),
            sample_rate_hz: mixed.audio.sample_rate_hz,
            channels: u32::from(mixed.audio.channels),
            duration_ms: mixed.audio.duration_ms(),
            integrated_lufs: mixed.integrated_lufs,
            peak_dbfs: mixed.peak_dbfs,
            true_peak_dbfs: mixed.true_peak_dbfs,
            speech_windows: mixed
                .speech_windows
                .into_iter()
                .map(|w| SpeechWindowJs {
                    id: w.id,
                    start_ms: w.start_ms,
                    end_ms: w.end_ms,
                })
                .collect(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn mix_audio_track(options: MixAudioTrackJsOptions) -> AsyncTask<MixAudioTrackTask> {
    let mut cfg = AudioMixConfig::default();
    if let Some(sr) = options.target_sample_rate_hz {
        cfg.target_sample_rate_hz = sr;
    }
    if let Some(ch) = options.target_channels {
        cfg.target_channels = ch.clamp(1, 8) as u16;
    }
    if let Some(lufs) = options.target_lufs {
        cfg.target_lufs = lufs;
    }
    if let Some(base_db) = options.bgm_base_gain_db {
        cfg.bgm_base_gain_db = base_db as f32;
    }
    if let Some(duck_db) = options.bgm_duck_db {
        cfg.bgm_duck_db = duck_db as f32;
    }
    if let Some(tp_db) = options.true_peak_ceiling_db {
        cfg.true_peak_ceiling_db = tp_db;
    }
    cfg.min_duration_ms = options.min_duration_ms;

    let cues = options
        .cues
        .into_iter()
        .map(|c| {
            let default_ducks = !c
                .role
                .as_deref()
                .is_some_and(|r| r.eq_ignore_ascii_case("sfx"));
            OwnedMixCue {
                id: c.id,
                start_ms: c.start_ms,
                audio_path: c.audio_path,
                wav_bytes: c.wav_bytes.map(|b| b.to_vec()),
                gain_db: c.gain_db.unwrap_or(0.0) as f32,
                ducks_bgm: c.ducks_bgm.unwrap_or(default_ducks),
                role: c.role,
            }
        })
        .collect();

    AsyncTask::new(MixAudioTrackTask {
        cues,
        bgm_path: options.bgm_path,
        bgm_wav_bytes: options.bgm_wav_bytes.map(|b| b.to_vec()),
        output_path: options.output_path,
        config: cfg,
    })
}

pub struct SynthesizeAudioTrackOutput {
    wav_bytes: Vec<u8>,
    sample_rate_hz: u32,
    channels: u32,
    duration_ms: f64,
    output_path: Option<String>,
}

pub struct SynthesizeSfxTrackTask {
    cues: Vec<SfxCueJsInput>,
    total_duration_ms: f64,
    sample_rate_hz: u32,
    output_path: Option<String>,
}

#[napi]
impl Task for SynthesizeSfxTrackTask {
    type Output = SynthesizeAudioTrackOutput;
    type JsValue = SynthesizeAudioTrackJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut parsed = Vec::with_capacity(self.cues.len());
        for cue in &self.cues {
            let kind = parse_sfx_kind(&cue.kind).map_err(|e| Error::from_reason(e.to_string()))?;
            parsed.push(SfxCueInput {
                kind,
                start_ms: cue.start_ms,
                gain: cue.gain.unwrap_or(0.85) as f32,
                pan: cue.pan.unwrap_or(0.0) as f32,
                duration_ms: cue.duration_ms,
            });
        }
        let buf = audio_synthesize_sfx_track(&parsed, self.total_duration_ms, self.sample_rate_hz)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let duration_ms = buf.duration_ms();
        let sample_rate_hz = buf.sample_rate_hz;
        let channels = u32::from(buf.channels);
        let wav_bytes =
            encode_wav_pcm16_bytes(&buf).map_err(|e| Error::from_reason(e.to_string()))?;

        if let Some(out_path) = self.output_path.as_deref() {
            let p = Path::new(out_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
                }
            }
            fs::write(p, &wav_bytes)
                .map_err(|e| Error::from_reason(format!("Failed to write SFX WAV: {e}")))?;
        }

        Ok(SynthesizeAudioTrackOutput {
            wav_bytes,
            sample_rate_hz,
            channels,
            duration_ms,
            output_path: self.output_path.clone(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(SynthesizeAudioTrackJsResult {
            wav_bytes: Buffer::from(output.wav_bytes),
            sample_rate_hz: output.sample_rate_hz,
            channels: output.channels,
            duration_ms: output.duration_ms,
            output_path: output.output_path,
        })
    }
}

#[napi]
pub fn synthesize_sfx_track(
    options: SynthesizeSfxTrackJsOptions,
) -> AsyncTask<SynthesizeSfxTrackTask> {
    AsyncTask::new(SynthesizeSfxTrackTask {
        cues: options.cues,
        total_duration_ms: options.total_duration_ms,
        sample_rate_hz: options.sample_rate_hz.unwrap_or(SFX_DEFAULT_SAMPLE_RATE_HZ),
        output_path: options.output_path,
    })
}

pub struct SynthesizeAmbientBedTask {
    mood: String,
    duration_ms: f64,
    sample_rate_hz: u32,
    seed: u64,
    output_path: Option<String>,
}

#[napi]
impl Task for SynthesizeAmbientBedTask {
    type Output = SynthesizeAudioTrackOutput;
    type JsValue = SynthesizeAudioTrackJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mood = parse_ambient_mood(&self.mood).map_err(|e| Error::from_reason(e.to_string()))?;
        let buf = audio_synthesize_ambient_bed(mood, self.duration_ms, self.sample_rate_hz, self.seed)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let duration_ms = buf.duration_ms();
        let sample_rate_hz = buf.sample_rate_hz;
        let channels = u32::from(buf.channels);
        let wav_bytes =
            encode_wav_pcm16_bytes(&buf).map_err(|e| Error::from_reason(e.to_string()))?;

        if let Some(out_path) = self.output_path.as_deref() {
            let p = Path::new(out_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
                }
            }
            fs::write(p, &wav_bytes)
                .map_err(|e| Error::from_reason(format!("Failed to write ambient WAV: {e}")))?;
        }

        Ok(SynthesizeAudioTrackOutput {
            wav_bytes,
            sample_rate_hz,
            channels,
            duration_ms,
            output_path: self.output_path.clone(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(SynthesizeAudioTrackJsResult {
            wav_bytes: Buffer::from(output.wav_bytes),
            sample_rate_hz: output.sample_rate_hz,
            channels: output.channels,
            duration_ms: output.duration_ms,
            output_path: output.output_path,
        })
    }
}

#[napi]
pub fn synthesize_ambient_bed(
    options: SynthesizeAmbientBedJsOptions,
) -> AsyncTask<SynthesizeAmbientBedTask> {
    AsyncTask::new(SynthesizeAmbientBedTask {
        mood: options.mood.unwrap_or_else(|| "clean".to_string()),
        duration_ms: options.duration_ms,
        sample_rate_hz: options.sample_rate_hz.unwrap_or(SFX_DEFAULT_SAMPLE_RATE_HZ),
        seed: u64::from(options.seed.unwrap_or(42)),
        output_path: options.output_path,
    })
}

pub struct PlanIdleHoldStretchTask {
    opts: PlanIdleHoldStretchJsOptions,
}

#[napi]
impl Task for PlanIdleHoldStretchTask {
    type Output = TimeStretchPlanJs;
    type JsValue = TimeStretchPlanJs;

    fn compute(&mut self) -> Result<Self::Output> {
        let (timeline, default_dur, default_fps) = if let Some(dir) = self.opts.scene_dir.as_deref()
        {
            let bundle =
                FSceneBundle::load(dir).map_err(|e| Error::from_reason(e.to_string()))?;
            let dur = bundle.manifest.duration_ms;
            let fps = bundle.manifest.nominal_fps;
            (bundle.timeline, dur, fps)
        } else if let Some(raw_tl) = self.opts.timeline_json.as_deref() {
            let tl: FSceneTimeline = serde_json::from_str(raw_tl)
                .map_err(|e| Error::from_reason(format!("Invalid timelineJson: {e}")))?;
            (tl, 0.0, 60.0)
        } else {
            return Err(Error::from_reason(
                "planIdleHoldStretch requires either sceneDir or timelineJson",
            ));
        };

        let orig_dur = self.opts.original_duration_ms.unwrap_or(default_dur);
        let fps = self.opts.fps.unwrap_or(default_fps);
        let plan = audio_plan_idle_hold_stretch(
            &timeline,
            orig_dur,
            fps,
            &self.opts.locale,
            &self.opts.cue_durations_ms,
        );
        let stretched_tl = plan.apply_to_timeline(&timeline);
        let stretched_timeline_json = serde_json::to_string_pretty(&stretched_tl)
            .map_err(|e| Error::from_reason(e.to_string()))?;

        if let Some(out_path) = self.opts.apply_to_timeline_out_path.as_deref() {
            fs::write(out_path, &stretched_timeline_json)
                .map_err(|e| Error::from_reason(format!("Failed to write stretched timeline: {e}")))?;
        }

        Ok(TimeStretchPlanJs {
            locale: plan.locale,
            fps: plan.fps,
            original_duration_ms: plan.original_duration_ms,
            stretched_duration_ms: plan.stretched_duration_ms,
            total_added_idle_ms: plan.total_added_idle_ms,
            total_added_idle_frames: plan.total_added_idle_frames as u32,
            segments: plan
                .segments
                .into_iter()
                .map(|s| TimelineSegmentJs {
                    kind: match s.kind {
                        recorder_audio::TimelineSegmentKind::Playback => "playback".to_string(),
                        recorder_audio::TimelineSegmentKind::IdleHold => "idle-hold".to_string(),
                    },
                    source_start_ms: s.source_start_ms,
                    source_end_ms: s.source_end_ms,
                    output_start_ms: s.output_start_ms,
                    output_end_ms: s.output_end_ms,
                    hold_cue_id: s.hold_cue_id,
                    hold_frames: s.hold_frames as u32,
                })
                .collect(),
            remapped_cues: plan
                .remapped_cues
                .into_iter()
                .map(|c| RemappedNarrationCueJs {
                    id: c.id,
                    original_start_ms: c.original_start_ms,
                    original_end_ms: c.original_end_ms,
                    output_start_ms: c.output_start_ms,
                    output_end_ms: c.output_end_ms,
                    audio_duration_ms: c.audio_duration_ms,
                    added_idle_ms: c.added_idle_ms,
                    added_idle_frames: c.added_idle_frames as u32,
                    overflow_ms: c.overflow_ms,
                    strategy: match c.strategy {
                        recorder_core::fscene::FSceneHoldStrategy::StretchIdle => {
                            "stretch-idle".to_string()
                        }
                        recorder_core::fscene::FSceneHoldStrategy::Trim => "trim".to_string(),
                        recorder_core::fscene::FSceneHoldStrategy::OverlapWarn => {
                            "overlap-warn".to_string()
                        }
                    },
                })
                .collect(),
            remapped_actions: plan
                .remapped_actions
                .into_iter()
                .map(|a| RemappedActionTimestampJs {
                    id: a.id,
                    original_timestamp_ms: a.original_timestamp_ms,
                    output_timestamp_ms: a.output_timestamp_ms,
                    output_end_timestamp_ms: a.output_end_timestamp_ms,
                })
                .collect(),
            warnings: plan.warnings,
            stretched_timeline_json,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn plan_idle_hold_stretch(
    options: PlanIdleHoldStretchJsOptions,
) -> AsyncTask<PlanIdleHoldStretchTask> {
    AsyncTask::new(PlanIdleHoldStretchTask { opts: options })
}

pub struct ListCapturableWindowsTask;

#[napi]
impl Task for ListCapturableWindowsTask {
    type Output = Vec<WindowInfoJs>;
    type JsValue = Vec<WindowInfoJs>;

    fn compute(&mut self) -> Result<Self::Output> {
        let windows =
            os_list_capturable_windows().map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(windows.into_iter().map(map_window_info).collect())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_capturable_windows() -> AsyncTask<ListCapturableWindowsTask> {
    AsyncTask::new(ListCapturableWindowsTask)
}

pub struct CaptureWindowFrameOutput {
    window: WindowInfoJs,
    width: u32,
    height: u32,
    format: String,
    timestamp_ms: f64,
    data: Vec<u8>,
    output_path: Option<String>,
}

pub struct CaptureWindowFrameTask {
    opts: CaptureWindowFrameJsOptions,
}

#[napi]
impl Task for CaptureWindowFrameTask {
    type Output = CaptureWindowFrameOutput;
    type JsValue = CaptureWindowFrameJsResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut capturer =
            create_default_capturer().map_err(|e| Error::from_reason(e.to_string()))?;
        let cfg = OsCaptureConfig {
            window_id: self.opts.window_id.map(|id| id.max(0.0).round() as u64),
            window_title: self.opts.window_title.clone(),
            pixel_format: PixelFormat::Rgba8,
            include_cursor: self.opts.include_cursor.unwrap_or(false),
            target_fps: 30,
            preferred_backend: None,
        };
        let target = capturer
            .start(cfg)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let frame_res = capturer.capture_frame();
        let _ = capturer.stop();
        let frame = frame_res.map_err(|e| Error::from_reason(e.to_string()))?;

        let fmt = self
            .opts
            .format
            .as_deref()
            .unwrap_or("png")
            .trim()
            .to_ascii_lowercase();
        let data = match fmt.as_str() {
            "rgba" | "rgba8" => frame
                .to_rgba8()
                .map_err(|e| Error::from_reason(e.to_string()))?,
            "png" => frame
                .encode_png()
                .map_err(|e| Error::from_reason(e.to_string()))?,
            "webp" => frame
                .encode_webp()
                .map_err(|e| Error::from_reason(e.to_string()))?,
            "jpeg" | "jpg" => frame
                .encode_jpeg(self.opts.jpeg_quality.unwrap_or(85))
                .map_err(|e| Error::from_reason(e.to_string()))?,
            other => {
                return Err(Error::from_reason(format!(
                    "Unsupported capture frame format \"{other}\" (expected rgba, png, webp, jpeg)"
                )));
            }
        };

        if let Some(out_path) = self.opts.output_path.as_deref() {
            let p = Path::new(out_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| Error::from_reason(format!("Failed to create dir: {e}")))?;
                }
            }
            fs::write(p, &data)
                .map_err(|e| Error::from_reason(format!("Failed to write capture frame: {e}")))?;
        }

        Ok(CaptureWindowFrameOutput {
            window: map_window_info(target),
            width: frame.width,
            height: frame.height,
            format: fmt,
            timestamp_ms: frame.timestamp_ms as f64,
            data,
            output_path: self.opts.output_path.clone(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(CaptureWindowFrameJsResult {
            window: output.window,
            width: output.width,
            height: output.height,
            format: output.format,
            timestamp_ms: output.timestamp_ms,
            data: Buffer::from(output.data),
            output_path: output.output_path,
        })
    }
}

#[napi]
pub fn capture_window_frame(
    options: Option<CaptureWindowFrameJsOptions>,
) -> AsyncTask<CaptureWindowFrameTask> {
    AsyncTask::new(CaptureWindowFrameTask {
        opts: options.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_version_matches_core() {
        assert_eq!(native_abi_version(), recorder_core::crate_version());
        assert_eq!(get_native_version(), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn parses_aspects_and_formats() {
        assert_eq!(
            parse_aspect(Some("16:9"), None, None).unwrap(),
            RenderAspect::Landscape16x9
        );
        assert_eq!(
            parse_aspect(Some("9:16"), None, None).unwrap(),
            RenderAspect::Portrait9x16
        );
        assert_eq!(
            parse_aspect(Some("1:1"), None, None).unwrap(),
            RenderAspect::Square1x1
        );
        assert_eq!(
            parse_format(Some("mp4-h264")).unwrap(),
            OutputContainer::Mp4H264
        );
        assert_eq!(parse_format(Some("gif")).unwrap(), OutputContainer::Gif);
    }
}
