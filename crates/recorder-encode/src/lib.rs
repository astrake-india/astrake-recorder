pub mod error;
pub mod pipeline;
pub mod probe;
pub mod verify;

pub use error::EncodeError;
pub use pipeline::{
    render_and_encode, render_multi_aspect_and_encode, MultiAspectOutputSpec, OutputContainer,
    RenderAndEncodeOptions, RenderAndEncodeResult,
};
pub use probe::{
    available_safe_backends, find_ffmpeg, find_ffprobe, is_safe_encoder_name, probe_encoders,
    EncoderBackend, EncoderProbeResult, EncoderTier, ProbedEncoder, VideoCodecKind,
};
pub use verify::{verify_media, MediaVerification, VerifyMediaOptions};

pub fn crate_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;
    use tempfile::TempDir;

    use recorder_core::brand_kit::BrandKit;
    use recorder_core::fscene::{
        FSceneFrameEntry, FSceneFrameFormat, FSceneManifest, FScenePointerSample,
        FScenePointerState, FSceneTarget, FSceneTimeline, FSceneTracks, FSceneViewport,
        FSCENE_SCHEMA_VERSION,
    };
    use recorder_core::{RenderAspect, RenderSceneConfig, SpringConfig};

    #[test]
    fn has_gpl_free_backends() {
        assert!(!available_safe_backends().is_empty());
        assert!(is_safe_encoder_name("h264_mf"));
        assert!(is_safe_encoder_name("libopenh264"));
        assert!(is_safe_encoder_name("libsvtav1"));
    }

    #[test]
    fn probe_discovers_local_encoders_without_gpl() {
        let probe = probe_encoders(None).expect("ffmpeg should be present on dev host");
        assert!(probe.selected_h264.is_some() || probe.selected_av1.is_some());
        for enc in &probe.encoders {
            assert!(is_safe_encoder_name(&enc.name));
        }
    }

    #[test]
    fn end_to_end_encode_and_ffprobe_verify_mp4_and_gif() {
        let tmp = TempDir::new().unwrap();
        let frames_dir = tmp.path().join("frames");
        fs::create_dir_all(&frames_dir).unwrap();

        let mut img = vec![0u8; 640 * 360 * 4];
        for (i, chunk) in img.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            chunk[0] = (i % 255) as u8;
            chunk[1] = 110;
            chunk[2] = 200;
            chunk[3] = 255;
        }
        let rgba_img = image::RgbaImage::from_raw(640, 360, img).unwrap();
        rgba_img.save(frames_dir.join("frame-000000.png")).unwrap();

        let manifest = FSceneManifest {
            schema_version: FSCENE_SCHEMA_VERSION.to_string(),
            producer_version: crate_version().to_string(),
            session_id: "encode-test".to_string(),
            created_at: "2026-11-28T00:00:00Z".to_string(),
            target: FSceneTarget {
                kind: "web".to_string(),
                title: Some("Encode Test".to_string()),
                url: None,
                app_id: None,
                platform: None,
                user_agent: None,
            },
            viewport: FSceneViewport {
                width: 640,
                height: 360,
                device_scale_factor: 1.0,
            },
            duration_ms: 400.0,
            nominal_fps: 15.0,
            frames: vec![FSceneFrameEntry {
                index: 0,
                timestamp_ms: 0.0,
                path: "frames/frame-000000.png".to_string(),
                format: FSceneFrameFormat::Png,
                width: 640,
                height: 360,
                byte_size: None,
                sha256: None,
                monotonic_seq: Some(0),
            }],
            tracks: FSceneTracks::default(),
            capture_stats: None,
        };
        let timeline = FSceneTimeline {
            schema_version: FSCENE_SCHEMA_VERSION.to_string(),
            pointer_samples: vec![FScenePointerSample {
                timestamp_ms: 0.0,
                x: 320.0,
                y: 180.0,
                state: FScenePointerState::Move,
                button: None,
                target_rect: None,
            }],
            action_events: vec![],
            keystrokes: vec![],
            dom_rects: vec![],
            narration_cues: vec![],
            captions: HashMap::new(),
        };
        fs::write(
            tmp.path().join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        fs::write(
            tmp.path().join("timeline.json"),
            serde_json::to_vec(&timeline).unwrap(),
        )
        .unwrap();

        let mp4_out = tmp.path().join("out.mp4");
        let res_mp4 = render_and_encode(&RenderAndEncodeOptions {
            scene_dir: tmp.path().to_string_lossy().into_owned(),
            output_path: mp4_out.to_string_lossy().into_owned(),
            format: OutputContainer::Mp4Auto,
            render_config: RenderSceneConfig {
                aspect: RenderAspect::Custom {
                    width: 640,
                    height: 360,
                },
                fps: 15.0,
                brand_kit: BrandKit::default(),
                spring: SpringConfig::default(),
                enable_camera_zoom: false,
                idle_hold_motion: None,
                caption_locale: None,
            },
            ffmpeg_path: None,
            preferred_encoder: None,
            verify: true,
            audio_path: None,
        })
        .unwrap();
        assert!(res_mp4.verification.as_ref().unwrap().passed);
        assert_eq!(res_mp4.verification.as_ref().unwrap().pix_fmt, "yuv420p");

        let gif_out = tmp.path().join("out.gif");
        let res_gif = render_and_encode(&RenderAndEncodeOptions {
            scene_dir: tmp.path().to_string_lossy().into_owned(),
            output_path: gif_out.to_string_lossy().into_owned(),
            format: OutputContainer::Gif,
            render_config: RenderSceneConfig {
                aspect: RenderAspect::Custom {
                    width: 320,
                    height: 180,
                },
                fps: 10.0,
                brand_kit: BrandKit::default(),
                spring: SpringConfig::default(),
                enable_camera_zoom: false,
                idle_hold_motion: None,
                caption_locale: None,
            },
            ffmpeg_path: None,
            preferred_encoder: None,
            verify: true,
            audio_path: None,
        })
        .unwrap();
        assert!(res_gif.verification.as_ref().unwrap().passed);
    }
}
