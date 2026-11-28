use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};

use recorder_core::{
    FSceneBundle, RenderAspect, RenderSceneConfig, StudioCompositor,
};
use serde::{Deserialize, Serialize};

use crate::error::EncodeError;
use crate::probe::{is_safe_encoder_name, probe_encoders};
use crate::verify::{verify_media, MediaVerification, VerifyMediaOptions};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum OutputContainer {
    #[default]
    Mp4H264,
    Mp4Av1,
    Mp4Auto,
    Gif,
    Webp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderAndEncodeOptions {
    pub scene_dir: String,
    pub output_path: String,
    #[serde(default)]
    pub format: OutputContainer,
    #[serde(default)]
    pub render_config: RenderSceneConfig,
    #[serde(default)]
    pub ffmpeg_path: Option<String>,
    #[serde(default)]
    pub preferred_encoder: Option<String>,
    #[serde(default = "default_true")]
    pub verify: bool,
    #[serde(default)]
    pub audio_path: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderAndEncodeResult {
    pub aspect: String,
    pub output_path: String,
    pub format: OutputContainer,
    pub encoder_used: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frame_count: usize,
    pub duration_ms: f64,
    pub verification: Option<MediaVerification>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiAspectOutputSpec {
    pub aspect: RenderAspect,
    pub output_path: String,
    #[serde(default)]
    pub format: OutputContainer,
    #[serde(default)]
    pub audio_path: Option<String>,
}

pub fn render_and_encode(opts: &RenderAndEncodeOptions) -> Result<RenderAndEncodeResult, EncodeError> {
    let bundle = FSceneBundle::load(&opts.scene_dir)?;
    let compositor = StudioCompositor::new(bundle, &opts.render_config);
    render_with_compositor(&compositor, opts)
}

#[allow(clippy::too_many_arguments)]
pub fn render_multi_aspect_and_encode(
    scene_dir: &str,
    outputs: &[MultiAspectOutputSpec],
    base_config: &RenderSceneConfig,
    ffmpeg_path: Option<&str>,
    preferred_encoder: Option<&str>,
    verify: bool,
    default_audio_path: Option<&str>,
) -> Result<Vec<RenderAndEncodeResult>, EncodeError> {
    let bundle = FSceneBundle::load(scene_dir)?;
    let mut results = Vec::with_capacity(outputs.len());

    for spec in outputs {
        let mut cfg = base_config.clone();
        cfg.aspect = spec.aspect;
        let single_opts = RenderAndEncodeOptions {
            scene_dir: scene_dir.to_string(),
            output_path: spec.output_path.clone(),
            format: spec.format,
            render_config: cfg.clone(),
            ffmpeg_path: ffmpeg_path.map(|s| s.to_string()),
            preferred_encoder: preferred_encoder.map(|s| s.to_string()),
            verify,
            audio_path: spec
                .audio_path
                .clone()
                .or_else(|| default_audio_path.map(|s| s.to_string())),
        };
        let compositor = StudioCompositor::new(bundle.clone(), &cfg);
        results.push(render_with_compositor(&compositor, &single_opts)?);
    }

    Ok(results)
}

fn render_with_compositor(
    compositor: &StudioCompositor,
    opts: &RenderAndEncodeOptions,
) -> Result<RenderAndEncodeResult, EncodeError> {
    let custom_ffmpeg = opts.ffmpeg_path.as_deref().map(Path::new);
    let probe = probe_encoders(custom_ffmpeg)?;

    let assets = compositor.prepare_assets(&opts.render_config)?;
    let summary_probe_w = opts.render_config.aspect.dimensions().0;
    let summary_probe_h = opts.render_config.aspect.dimensions().1;
    let _ = (summary_probe_w, summary_probe_h);

    let encoder_used = select_encoder(&probe, opts.format, opts.preferred_encoder.as_deref())?;

    let out_path = Path::new(&opts.output_path);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|source| EncodeError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
    }

    // Resolve audio input if requested or present in manifest
    let audio_input = resolve_audio_input(compositor.bundle(), opts.audio_path.as_deref());
    let intro_offset_sec = if opts.render_config.brand_kit.intro_slate.enabled {
        opts.render_config.brand_kit.intro_slate.duration_ms as f64 / 1000.0
    } else {
        0.0
    };

    // Determine exact output dimensions from assets (respecting policy gate if active)
    let _total_frames = compositor.total_frame_count(&opts.render_config, &assets);
    let (out_w, out_h) = (
        opts.render_config.aspect.dimensions().0,
        opts.render_config.aspect.dimensions().1,
    );
    // Use actual policy-clamped dimensions if commercial-gate is active
    let policy = recorder_core::evaluate_policy();
    let (actual_w, actual_h) = if let (Some(mw), Some(mh)) = (policy.max_width, policy.max_height) {
        if out_w > mw || out_h > mh {
            let scale = (mw as f64 / out_w as f64).min(mh as f64 / out_h as f64);
            let ew = ((out_w as f64 * scale).round() as u32).max(64);
            let eh = ((out_h as f64 * scale).round() as u32).max(64);
            (ew + (ew % 2), eh + (eh % 2))
        } else {
            (out_w, out_h)
        }
    } else {
        (out_w, out_h)
    };

    let mut pipe = FfmpegPipe::spawn(
        Path::new(&probe.ffmpeg_path),
        out_path,
        opts.format,
        &encoder_used,
        actual_w,
        actual_h,
        opts.render_config.fps,
        audio_input.as_deref(),
        intro_offset_sec,
    )?;

    let summary = compositor
        .render_streaming(&opts.render_config, |_idx, rgba| {
            pipe.write_frame(rgba).map_err(|e| {
                recorder_core::CoreError::InvalidConfig(format!("FFmpeg pipe write failed: {e}"))
            })
        })
        .map_err(EncodeError::Core)?;

    pipe.finish()?;

    let verification = if opts.verify {
        let expected_codec = match opts.format {
            OutputContainer::Mp4H264 => Some("h264".to_string()),
            OutputContainer::Mp4Av1 => Some("av1".to_string()),
            OutputContainer::Mp4Auto => None,
            OutputContainer::Gif => Some("gif".to_string()),
            OutputContainer::Webp => Some("webp".to_string()),
        };
        let v = verify_media(&VerifyMediaOptions {
            path: opts.output_path.clone(),
            expected_width: Some(summary.width),
            expected_height: Some(summary.height),
            min_duration_sec: 0.2,
            expected_codec,
            require_yuv420p: matches!(
                opts.format,
                OutputContainer::Mp4H264 | OutputContainer::Mp4Av1 | OutputContainer::Mp4Auto
            ),
            ffmpeg_path: opts.ffmpeg_path.clone(),
        })?;
        Some(v)
    } else {
        None
    };

    Ok(RenderAndEncodeResult {
        aspect: summary.aspect,
        output_path: opts.output_path.clone(),
        format: opts.format,
        encoder_used,
        width: summary.width,
        height: summary.height,
        fps: summary.fps,
        frame_count: summary.frame_count,
        duration_ms: summary.duration_ms,
        verification,
    })
}

fn select_encoder(
    probe: &crate::probe::EncoderProbeResult,
    format: OutputContainer,
    preferred: Option<&str>,
) -> Result<String, EncodeError> {
    if let Some(pref) = preferred {
        if !is_safe_encoder_name(pref) && pref != "gif" && pref != "libwebp_anim" && pref != "libwebp"
        {
            return Err(EncodeError::DisallowedEncoder(pref.to_string()));
        }
        return Ok(pref.to_string());
    }

    match format {
        OutputContainer::Mp4H264 => probe.selected_h264.clone().ok_or_else(|| {
            EncodeError::NoSafeEncoderAvailable {
                probed: format_probed_summary(probe),
            }
        }),
        OutputContainer::Mp4Av1 => probe.selected_av1.clone().ok_or_else(|| {
            EncodeError::NoSafeEncoderAvailable {
                probed: format_probed_summary(probe),
            }
        }),
        OutputContainer::Mp4Auto => probe
            .selected_h264
            .clone()
            .or_else(|| probe.selected_av1.clone())
            .ok_or_else(|| EncodeError::NoSafeEncoderAvailable {
                probed: format_probed_summary(probe),
            }),
        OutputContainer::Gif => {
            if probe.supports_gif {
                Ok("gif".to_string())
            } else {
                Err(EncodeError::NoSafeEncoderAvailable {
                    probed: "gif".to_string(),
                })
            }
        }
        OutputContainer::Webp => {
            if probe.supports_webp {
                let anim = probe
                    .encoders
                    .iter()
                    .any(|e| e.name == "libwebp_anim" && e.functional);
                let _ = anim;
                Ok("libwebp_anim".to_string())
            } else {
                Err(EncodeError::NoSafeEncoderAvailable {
                    probed: "libwebp_anim".to_string(),
                })
            }
        }
    }
}

fn format_probed_summary(probe: &crate::probe::EncoderProbeResult) -> String {
    probe
        .encoders
        .iter()
        .map(|e| {
            format!(
                "{}(listed={},ok={})",
                e.name, e.listed_by_ffmpeg, e.functional
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn resolve_audio_input(bundle: &FSceneBundle, explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    for track in &bundle.manifest.tracks.audio {
        let p = bundle.root_dir.join(&track.path);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

struct FfmpegPipe {
    child: Child,
    stdin: Option<BufWriter<ChildStdin>>,
}

impl FfmpegPipe {
    #[allow(clippy::too_many_arguments)]
    fn spawn(
        ffmpeg_path: &Path,
        output_path: &Path,
        format: OutputContainer,
        encoder: &str,
        width: u32,
        height: u32,
        fps: f64,
        audio_path: Option<&Path>,
        intro_offset_sec: f64,
    ) -> Result<Self, EncodeError> {
        let size_arg = format!("{width}x{height}");
        let fps_arg = format!("{fps:.3}");

        let mut cmd = Command::new(ffmpeg_path);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &size_arg,
            "-r",
            &fps_arg,
            "-i",
            "pipe:0",
        ]);

        let has_audio = audio_path.is_some()
            && matches!(
                format,
                OutputContainer::Mp4H264 | OutputContainer::Mp4Av1 | OutputContainer::Mp4Auto
            );
        if let Some(ap) = audio_path {
            if has_audio {
                if intro_offset_sec > 0.0 {
                    cmd.args(["-itsoffset", &format!("{intro_offset_sec:.3}")]);
                }
                cmd.arg("-i").arg(ap);
            }
        }

        match format {
            OutputContainer::Mp4H264 | OutputContainer::Mp4Av1 | OutputContainer::Mp4Auto => {
                cmd.args(["-c:v", encoder]);
                match encoder {
                    "h264_mf" => {
                        cmd.args(["-rate_control", "quality", "-quality", "80"]);
                    }
                    "h264_qsv" | "av1_qsv" => {
                        cmd.args(["-global_quality", "22"]);
                    }
                    "h264_nvenc" | "av1_nvenc" => {
                        cmd.args(["-preset", "p4", "-cq", "22"]);
                    }
                    "h264_videotoolbox" => {
                        cmd.args(["-q:v", "65"]);
                    }
                    "libopenh264" => {
                        cmd.args(["-b:v", "5M"]);
                    }
                    "libsvtav1" => {
                        cmd.args(["-preset", "8", "-crf", "28"]);
                    }
                    _ => {}
                }
                cmd.args(["-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
                if has_audio {
                    cmd.args(["-c:a", "aac", "-b:a", "192k", "-shortest"]);
                } else {
                    cmd.arg("-an");
                }
            }
            OutputContainer::Gif => {
                cmd.args([
                    "-vf",
                    "split[s0][s1];[s0]palettegen=max_colors=256:stats_mode=diff[p];[s1][p]paletteuse=dither=sierra2_4a",
                    "-loop",
                    "0",
                ]);
            }
            OutputContainer::Webp => {
                cmd.args([
                    "-c:v",
                    encoder,
                    "-loop",
                    "0",
                    "-lossless",
                    "0",
                    "-q:v",
                    "82",
                    "-preset",
                    "default",
                ]);
            }
        }

        cmd.arg(output_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|source| EncodeError::Io {
            path: ffmpeg_path.to_path_buf(),
            source,
        })?;
        let stdin = child.stdin.take().map(BufWriter::new);
        Ok(Self { child, stdin })
    }

    fn write_frame(&mut self, rgba: &[u8]) -> std::io::Result<()> {
        if let Some(writer) = self.stdin.as_mut() {
            writer.write_all(rgba)?;
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(), EncodeError> {
        if let Some(mut writer) = self.stdin.take() {
            let _ = writer.flush();
            drop(writer);
        }
        let output = self
            .child
            .wait_with_output()
            .map_err(|source| EncodeError::Io {
                path: PathBuf::from("ffmpeg"),
                source,
            })?;
        if !output.status.success() {
            return Err(EncodeError::FfmpegFailed {
                code: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            });
        }
        Ok(())
    }
}
