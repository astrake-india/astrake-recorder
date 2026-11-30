pub mod brand_kit;
pub mod camera;
pub mod compositor;
pub mod cursor;
pub mod error;
pub mod fscene;
pub mod policy;
pub mod text;

pub use brand_kit::BrandKit;
pub use camera::{CameraTimeline, CameraViewport, IdleHoldMotion, SpringConfig};
pub use compositor::{
    render_multi_aspect_streaming, RenderAspect, RenderSceneConfig, RenderSummary, StudioCompositor,
};
pub use error::CoreError;
pub use fscene::{FSceneBundle, FSceneManifest, FSceneTimeline, FrameDecoder};
pub use policy::{evaluate_policy, RenderPolicy};

pub fn crate_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;
    use tempfile::TempDir;

    use crate::brand_kit::{CursorStyle, DeviceBezelKind};
    use crate::fscene::{
        DomRect, FSceneActionEvent, FSceneActionType, FSceneCaptionSegment, FSceneFrameEntry,
        FSceneFrameFormat, FSceneKeystrokeEvent, FScenePointerSample, FScenePointerState,
        FSceneTarget, FSceneTracks, FSceneViewport, FSceneWordTiming, FSCENE_SCHEMA_VERSION,
    };

    fn create_synthetic_bundle(dir: &TempDir) -> FSceneBundle {
        let frames_dir = dir.path().join("frames");
        fs::create_dir_all(&frames_dir).unwrap();

        let mut frame_entries = Vec::new();
        for i in 0..3 {
            let mut img = image::RgbaImage::new(1280, 720);
            for (x, y, px) in img.enumerate_pixels_mut() {
                let r = ((x + i as u32 * 40) % 255) as u8;
                let g = ((y + i as u32 * 25) % 255) as u8;
                *px = image::Rgba([r, g, 140, 255]);
            }
            let rel = format!("frames/frame-{i:06}.png");
            img.save(dir.path().join(&rel)).unwrap();
            frame_entries.push(FSceneFrameEntry {
                index: i as u64,
                timestamp_ms: i as f64 * 250.0,
                path: rel,
                format: FSceneFrameFormat::Png,
                width: 1280,
                height: 720,
                byte_size: None,
                sha256: None,
                monotonic_seq: Some(i as u64),
            });
        }

        let manifest = FSceneManifest {
            schema_version: FSCENE_SCHEMA_VERSION.to_string(),
            producer_version: crate_version().to_string(),
            session_id: "test-session".to_string(),
            created_at: "2026-11-28T00:00:00Z".to_string(),
            target: FSceneTarget {
                kind: "web".to_string(),
                title: Some("Astrake Demo".to_string()),
                url: Some("https://app.astrake.local".to_string()),
                app_id: None,
                platform: None,
                user_agent: None,
            },
            viewport: FSceneViewport {
                width: 1280,
                height: 720,
                device_scale_factor: 1.0,
            },
            duration_ms: 800.0,
            nominal_fps: 60.0,
            frames: frame_entries,
            tracks: FSceneTracks::default(),
            capture_stats: None,
        };

        let mut captions = HashMap::new();
        captions.insert(
            "en-US".to_string(),
            vec![FSceneCaptionSegment {
                id: "cap-1".to_string(),
                start_ms: 0.0,
                end_ms: 800.0,
                text: "Click New Project".to_string(),
                words: Some(vec![
                    FSceneWordTiming {
                        word: "Click".to_string(),
                        start_ms: 0.0,
                        end_ms: 250.0,
                        confidence: Some(0.99),
                    },
                    FSceneWordTiming {
                        word: "New".to_string(),
                        start_ms: 250.0,
                        end_ms: 500.0,
                        confidence: Some(0.99),
                    },
                    FSceneWordTiming {
                        word: "Project".to_string(),
                        start_ms: 500.0,
                        end_ms: 800.0,
                        confidence: Some(0.99),
                    },
                ]),
                speaker: None,
                speaker_color: None,
            }],
        );

        let timeline = FSceneTimeline {
            schema_version: FSCENE_SCHEMA_VERSION.to_string(),
            pointer_samples: vec![
                FScenePointerSample {
                    timestamp_ms: 0.0,
                    x: 200.0,
                    y: 200.0,
                    state: FScenePointerState::Move,
                    button: None,
                    target_rect: None,
                },
                FScenePointerSample {
                    timestamp_ms: 300.0,
                    x: 640.0,
                    y: 360.0,
                    state: FScenePointerState::Down,
                    button: None,
                    target_rect: None,
                },
                FScenePointerSample {
                    timestamp_ms: 600.0,
                    x: 900.0,
                    y: 420.0,
                    state: FScenePointerState::Move,
                    button: None,
                    target_rect: None,
                },
            ],
            action_events: vec![
                FSceneActionEvent {
                    id: "act-1".to_string(),
                    timestamp_ms: 250.0,
                    end_timestamp_ms: None,
                    action_type: FSceneActionType::Click,
                    selector: Some("#new-project".to_string()),
                    label: Some("New Project".to_string()),
                    value: None,
                    key: None,
                    url: None,
                    rect: Some(DomRect {
                        x: 600.0,
                        y: 340.0,
                        width: 80.0,
                        height: 40.0,
                    }),
                    a11y: None,
                    pace_hint: None,
                    metadata: None,
                },
                FSceneActionEvent {
                    id: "chap-1".to_string(),
                    timestamp_ms: 100.0,
                    end_timestamp_ms: None,
                    action_type: FSceneActionType::Chapter,
                    selector: None,
                    label: Some("Step 1: Create Project".to_string()),
                    value: None,
                    key: None,
                    url: None,
                    rect: None,
                    a11y: None,
                    pace_hint: None,
                    metadata: None,
                },
            ],
            keystrokes: vec![FSceneKeystrokeEvent {
                timestamp_ms: 350.0,
                key: "Control+k".to_string(),
                code: None,
                text: None,
                masked: false,
                target_rect: None,
            }],
            dom_rects: vec![],
            narration_cues: vec![],
            captions,
        };

        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("timeline.json"),
            serde_json::to_vec_pretty(&timeline).unwrap(),
        )
        .unwrap();

        FSceneBundle::load(dir.path()).unwrap()
    }

    #[test]
    fn internal_policy_is_unrestricted_by_default() {
        let p = evaluate_policy();
        assert_eq!(p.tier, "internal");
        assert!(!p.watermark);
        assert!(p.all_features_enabled);
        assert_eq!(p.max_workers, None);
    }

    #[test]
    fn spring_camera_clamps_bounds_and_zooms_out_on_navigate() {
        let actions = vec![
            FSceneActionEvent {
                id: "a1".to_string(),
                timestamp_ms: 200.0,
                end_timestamp_ms: None,
                action_type: FSceneActionType::Click,
                selector: None,
                label: None,
                value: None,
                key: None,
                url: None,
                rect: Some(DomRect {
                    x: 10.0,
                    y: 10.0,
                    width: 20.0,
                    height: 20.0,
                }),
                a11y: None,
                pace_hint: None,
                metadata: None,
            },
            FSceneActionEvent {
                id: "nav".to_string(),
                timestamp_ms: 600.0,
                end_timestamp_ms: None,
                action_type: FSceneActionType::Navigate,
                selector: None,
                label: None,
                value: None,
                key: None,
                url: Some("/next".to_string()),
                rect: None,
                a11y: None,
                pace_hint: None,
                metadata: None,
            },
        ];
        let cam = CameraTimeline::solve(
            1280,
            720,
            2500.0,
            60.0,
            &actions,
            &[],
            SpringConfig::default(),
            true,
            IdleHoldMotion::Subtle,
        );
        let vp_zoomed = cam.viewport_at(400.0, 1920, 1080);
        assert!(vp_zoomed.zoom > 1.05);
        assert!(vp_zoomed.crop_x >= 0.0);
        assert!(vp_zoomed.crop_y >= 0.0);
        assert!(vp_zoomed.crop_x + vp_zoomed.crop_w <= 1280.01);
        assert!(vp_zoomed.crop_y + vp_zoomed.crop_h <= 720.01);

        let vp_after_nav = cam.viewport_at(2300.0, 1920, 1080);
        assert!(vp_after_nav.zoom < 1.08);
    }

    #[test]
    fn renders_multi_aspect_with_slates_bezel_cursor_and_captions() {
        let tmp = TempDir::new().unwrap();
        let bundle = create_synthetic_bundle(&tmp);
        let mut brand = BrandKit::default();
        brand.intro_slate.enabled = true;
        brand.intro_slate.duration_ms = 200;
        brand.outro_slate.enabled = true;
        brand.outro_slate.duration_ms = 200;
        brand.bezel.kind = DeviceBezelKind::MacosWindow;
        brand.cursor.style = CursorStyle::Macos;
        brand.captions.style = crate::brand_kit::CaptionRenderStyle::Karaoke;
        brand.watermark.enabled = true;
        brand.watermark.text = Some("Astrake".to_string());

        let cfg = RenderSceneConfig {
            aspect: RenderAspect::Landscape16x9,
            fps: 4.0,
            brand_kit: brand,
            spring: SpringConfig::default(),
            enable_camera_zoom: true,
            idle_hold_motion: None,
            caption_locale: Some("en-US".to_string()),
        };

        let aspects = [
            RenderAspect::Landscape16x9,
            RenderAspect::Portrait9x16,
            RenderAspect::Square1x1,
        ];
        let mut frame_counts = [0usize; 3];
        let mut landscape_centers: Vec<[u8; 4]> = Vec::new();
        let summaries =
            render_multi_aspect_streaming(bundle, &aspects, &cfg, |_a, idx, _f, w, h, rgba| {
                assert_eq!(rgba.len(), (w as usize) * (h as usize) * 4);
                frame_counts[idx] += 1;
                if idx == 0 {
                    let cx = (w as usize) / 2;
                    let cy = (h as usize) / 2;
                    let offset = (cy * (w as usize) + cx) * 4;
                    landscape_centers.push([
                        rgba[offset],
                        rgba[offset + 1],
                        rgba[offset + 2],
                        rgba[offset + 3],
                    ]);
                }
                Ok(())
            })
            .unwrap();

        assert_eq!(summaries.len(), 3);
        assert_eq!((summaries[0].width, summaries[0].height), (1920, 1080));
        assert_eq!((summaries[1].width, summaries[1].height), (1080, 1920));
        assert_eq!((summaries[2].width, summaries[2].height), (1080, 1080));
        assert!(frame_counts.iter().all(|&c| c >= 4));
        // Content pixels inside macOS bezel + padded backdrop must actually change across frames.
        assert!(
            landscape_centers.windows(2).any(|w| w[0] != w[1]),
            "content region stayed frozen across all rendered frames: {:?}",
            landscape_centers
        );
    }

    #[test]
    fn idle_hold_drift_applies_breathing_zoom_only_above_threshold() {
        let long_hold = vec![FSceneActionEvent {
            id: "hold-long".to_string(),
            timestamp_ms: 0.0,
            end_timestamp_ms: Some(3000.0),
            action_type: FSceneActionType::Wait,
            selector: None,
            label: None,
            value: None,
            key: None,
            url: None,
            rect: None,
            a11y: None,
            pace_hint: None,
            metadata: Some(serde_json::json!({ "idleHold": true })),
        }];
        let cam_long = CameraTimeline::solve(
            1280,
            720,
            3000.0,
            60.0,
            &long_hold,
            &[],
            SpringConfig::default(),
            true,
            IdleHoldMotion::Subtle,
        );
        let vp_mid = cam_long.viewport_at(1500.0, 1920, 1080);
        assert!(
            vp_mid.zoom > 1.005 && vp_mid.zoom <= 1.031,
            "expected idleHold > 1500ms Subtle mode in (1.005, 1.031], got {}",
            vp_mid.zoom
        );

        let cam_no_zoom = CameraTimeline::solve(
            1280,
            720,
            5000.0,
            60.0,
            &long_hold,
            &[],
            SpringConfig::default(),
            false,
            IdleHoldMotion::default_for_zoom(false),
        );
        let vp_flat = cam_no_zoom.viewport_at(2500.0, 1920, 1080);
        assert!(
            (vp_flat.zoom - 1.0).abs() < 1e-4 && (vp_flat.center_x - 640.0).abs() < 1e-2,
            "expected enable_zoom=false to disable idle_holds wobble, got zoom={}, cx={}",
            vp_flat.zoom,
            vp_flat.center_x
        );

        let short_or_unflagged = vec![
            FSceneActionEvent {
                id: "hold-short".to_string(),
                timestamp_ms: 0.0,
                end_timestamp_ms: Some(1200.0),
                action_type: FSceneActionType::Wait,
                selector: None,
                label: None,
                value: None,
                key: None,
                url: None,
                rect: None,
                a11y: None,
                pace_hint: None,
                metadata: Some(serde_json::json!({ "idleHold": true })),
            },
            FSceneActionEvent {
                id: "wait-unflagged".to_string(),
                timestamp_ms: 1200.0,
                end_timestamp_ms: Some(3500.0),
                action_type: FSceneActionType::Wait,
                selector: None,
                label: None,
                value: None,
                key: None,
                url: None,
                rect: None,
                a11y: None,
                pace_hint: None,
                metadata: None,
            },
        ];
        let cam_plain = CameraTimeline::solve(
            1280,
            720,
            3500.0,
            60.0,
            &short_or_unflagged,
            &[],
            SpringConfig::default(),
            true,
            IdleHoldMotion::Subtle,
        );
        let vp_short = cam_plain.viewport_at(600.0, 1920, 1080);
        let vp_unflagged = cam_plain.viewport_at(2400.0, 1920, 1080);
        assert!(
            (vp_short.zoom - 1.0).abs() < 1e-3 && (vp_unflagged.zoom - 1.0).abs() < 1e-3,
            "expected no breathing zoom when hold <= 1500ms or idleHold is false, got short={}, unflagged={}",
            vp_short.zoom,
            vp_unflagged.zoom
        );
    }

    #[test]
    fn renders_role_colored_caption_without_panic_and_modifies_caption_band() {
        let tmp = TempDir::new().unwrap();
        let mut bundle = create_synthetic_bundle(&tmp);
        if let Some(segs) = bundle.timeline.captions.get_mut("en-US") {
            segs[0].speaker = Some("operator".to_string());
            segs[0].speaker_color = Some("#10B981".to_string());
        }

        let mut brand = BrandKit::default();
        brand.intro_slate.enabled = false;
        brand.outro_slate.enabled = false;
        brand.captions.enabled = true;

        let mut cfg_with_cap = RenderSceneConfig {
            aspect: RenderAspect::Landscape16x9,
            fps: 4.0,
            brand_kit: brand,
            spring: SpringConfig::default(),
            enable_camera_zoom: false,
            idle_hold_motion: None,
            caption_locale: Some("en-US".to_string()),
        };

        let compositor = crate::compositor::StudioCompositor::new(bundle.clone(), &cfg_with_cap);
        let mut with_cap_bytes: Vec<u8> = Vec::new();
        compositor
            .render_streaming(&cfg_with_cap, |idx, rgba| {
                if idx == 1 {
                    with_cap_bytes = rgba.to_vec();
                }
                Ok(())
            })
            .unwrap();

        cfg_with_cap.brand_kit.captions.enabled = false;
        let compositor_no_cap = crate::compositor::StudioCompositor::new(bundle, &cfg_with_cap);
        let mut no_cap_bytes: Vec<u8> = Vec::new();
        compositor_no_cap
            .render_streaming(&cfg_with_cap, |idx, rgba| {
                if idx == 1 {
                    no_cap_bytes = rgba.to_vec();
                }
                Ok(())
            })
            .unwrap();

        assert!(!with_cap_bytes.is_empty());
        assert_ne!(
            with_cap_bytes, no_cap_bytes,
            "speaker-tagged caption did not visibly alter the rendered frame"
        );
    }

    #[test]
    fn honors_metadata_zoom_false_and_numeric_override() {
        let small_modal_trigger = vec![FSceneActionEvent {
            id: "modal-open".to_string(),
            timestamp_ms: 400.0,
            end_timestamp_ms: Some(600.0),
            action_type: FSceneActionType::Click,
            selector: Some("#gate-pass".to_string()),
            label: None,
            value: None,
            key: None,
            url: None,
            rect: Some(DomRect {
                x: 900.0,
                y: 500.0,
                width: 87.0,
                height: 25.0,
            }),
            a11y: None,
            pace_hint: None,
            metadata: Some(serde_json::json!({ "zoom": false })),
        }];
        let cam_no_zoom = CameraTimeline::solve(
            1920,
            1080,
            2000.0,
            60.0,
            &small_modal_trigger,
            &[],
            SpringConfig::default(),
            true,
            IdleHoldMotion::Subtle,
        );
        let vp_modal = cam_no_zoom.viewport_at(500.0, 1920, 1080);
        assert!(
            (vp_modal.zoom - 1.0).abs() < 1e-4,
            "expected click with zoom=false on 87x25 button to stay at 1.0x, got {}",
            vp_modal.zoom
        );

        let custom_zoom_actions = vec![
            FSceneActionEvent {
                id: "custom-zoom".to_string(),
                timestamp_ms: 400.0,
                end_timestamp_ms: Some(1200.0),
                action_type: FSceneActionType::Click,
                selector: Some("#small-btn".to_string()),
                label: None,
                value: None,
                key: None,
                url: None,
                rect: Some(DomRect {
                    x: 900.0,
                    y: 500.0,
                    width: 87.0,
                    height: 25.0,
                }),
                a11y: None,
                pace_hint: None,
                metadata: Some(serde_json::json!({ "zoom": 1.32 })),
            },
            FSceneActionEvent {
                id: "reset-no-zoom".to_string(),
                timestamp_ms: 2000.0,
                end_timestamp_ms: Some(2100.0),
                action_type: FSceneActionType::Click,
                selector: Some("#modal-btn".to_string()),
                label: None,
                value: None,
                key: None,
                url: None,
                rect: Some(DomRect {
                    x: 900.0,
                    y: 500.0,
                    width: 87.0,
                    height: 25.0,
                }),
                a11y: None,
                pace_hint: None,
                metadata: Some(serde_json::json!({ "zoom": false })),
            },
        ];
        let cam_custom = CameraTimeline::solve(
            1920,
            1080,
            3200.0,
            60.0,
            &custom_zoom_actions,
            &[],
            SpringConfig::default(),
            true,
            IdleHoldMotion::Subtle,
        );
        let vp_custom = cam_custom.viewport_at(1000.0, 1920, 1080);
        assert!(
            (vp_custom.zoom - 1.32).abs() < 0.05,
            "expected numeric zoom=1.32 instead of 1.75 heuristic, got {}",
            vp_custom.zoom
        );
        let vp_closed = cam_custom.viewport_at(2900.0, 1920, 1080);
        assert!(
            vp_closed.zoom < 1.05,
            "expected subsequent zoom=false click to close active zoom chain, got {}",
            vp_closed.zoom
        );
    }
}
