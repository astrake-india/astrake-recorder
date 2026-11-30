use std::path::Path;
use std::sync::Arc;

use cosmic_text::Align;
use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::ImageReader;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use tiny_skia::{
    Color, FillRule, GradientStop, LinearGradient, Mask, Paint, PathBuilder, Pixmap, PixmapMut,
    PixmapPaint, Point, Rect, SpreadMode, Stroke, Transform,
};

use crate::brand_kit::{
    parse_css_color, rgba_to_premultiplied_u8, rgba_to_skia_color, BackdropKind, BezelTheme,
    BrandKit, CaptionPosition, CaptionRenderStyle, CornerPosition, DeviceBezelKind,
    KeyboardHudPosition, LowerThirdPosition, SlateConfig, SlateTransition,
};
use crate::camera::{CameraTimeline, IdleHoldMotion, SpringConfig};
use crate::cursor::{render_cursor_and_ripples, ContentRect, CursorTimeline};
use crate::error::CoreError;
use crate::fscene::{
    DecodedFrame, FSceneActionType, FSceneBundle, FSceneCaptionSegment, FrameDecoder,
};
use crate::policy::evaluate_policy;
use crate::text::{TextEngine, TextSpan};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RenderAspect {
    #[serde(rename = "16:9", alias = "landscape")]
    Landscape16x9,
    #[serde(rename = "9:16", alias = "portrait")]
    Portrait9x16,
    #[serde(rename = "1:1", alias = "square")]
    Square1x1,
    Custom {
        width: u32,
        height: u32,
    },
}

impl RenderAspect {
    pub fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Landscape16x9 => (1920, 1080),
            Self::Portrait9x16 => (1080, 1920),
            Self::Square1x1 => (1080, 1080),
            Self::Custom { width, height } => (
                make_even(width.max(64)),
                make_even(height.max(64)),
            ),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Landscape16x9 => "16:9",
            Self::Portrait9x16 => "9:16",
            Self::Square1x1 => "1:1",
            Self::Custom { .. } => "custom",
        }
    }
}

fn make_even(v: u32) -> u32 {
    if v.is_multiple_of(2) {
        v
    } else {
        v + 1
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderSceneConfig {
    pub aspect: RenderAspect,
    #[serde(default = "default_fps")]
    pub fps: f64,
    #[serde(default)]
    pub brand_kit: BrandKit,
    #[serde(default)]
    pub spring: SpringConfig,
    #[serde(default = "default_true")]
    pub enable_camera_zoom: bool,
    #[serde(default)]
    pub idle_hold_motion: Option<IdleHoldMotion>,
    #[serde(default)]
    pub caption_locale: Option<String>,
}

impl RenderSceneConfig {
    pub fn effective_idle_hold_motion(&self) -> IdleHoldMotion {
        self.idle_hold_motion
            .unwrap_or_else(|| IdleHoldMotion::default_for_zoom(self.enable_camera_zoom))
    }
}

fn default_fps() -> f64 {
    60.0
}

fn default_true() -> bool {
    true
}

impl Default for RenderSceneConfig {
    fn default() -> Self {
        Self {
            aspect: RenderAspect::Landscape16x9,
            fps: 60.0,
            brand_kit: BrandKit::default(),
            spring: SpringConfig::default(),
            enable_camera_zoom: true,
            idle_hold_motion: None,
            caption_locale: None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct StudioLayout {
    out_w: u32,
    out_h: u32,
    card_x: f32,
    card_y: f32,
    card_w: f32,
    card_h: f32,
    bezel_top: f32,
    bezel_side: f32,
    content_rect: ContentRect,
    border_radius: f32,
    caption_zone_top: Option<f32>,
}

#[derive(Debug, Clone)]
pub struct PrecomputedAssets {
    layout: StudioLayout,
    backdrop: Pixmap,
    shadow: Option<Pixmap>,
    intro_logo: Option<Arc<DecodedFrame>>,
    outro_logo: Option<Arc<DecodedFrame>>,
    watermark_img: Option<Arc<DecodedFrame>>,
    content_mask_bytes: Vec<u8>,
    mask_w: u32,
    mask_h: u32,
    intro_ms: f64,
    main_ms: f64,
    outro_ms: f64,
    total_ms: f64,
}

struct WorkerScratch {
    resizer: Resizer,
    resize_buf: Vec<u8>,
    content_pixmap: Pixmap,
    content_mask: Mask,
    canvas: Pixmap,
    text: TextEngine,
}

impl WorkerScratch {
    fn new(assets: &PrecomputedAssets) -> Result<Self, CoreError> {
        let cw = (assets.layout.content_rect.width.round() as u32).max(2);
        let ch = (assets.layout.content_rect.height.round() as u32).max(2);
        let content_pixmap = Pixmap::new(cw, ch)
            .ok_or_else(|| CoreError::InvalidConfig("Failed to allocate content pixmap".into()))?;
        let mut content_mask = Mask::new(assets.mask_w, assets.mask_h)
            .ok_or_else(|| CoreError::InvalidConfig("Failed to allocate rounded mask".into()))?;
        content_mask
            .data_mut()
            .copy_from_slice(&assets.content_mask_bytes);
        let canvas = Pixmap::new(assets.layout.out_w, assets.layout.out_h)
            .ok_or_else(|| CoreError::InvalidConfig("Failed to allocate output canvas".into()))?;

        Ok(Self {
            resizer: Resizer::new(),
            resize_buf: vec![0u8; (cw as usize) * (ch as usize) * 4],
            content_pixmap,
            content_mask,
            canvas,
            text: TextEngine::new(),
        })
    }
}

pub struct StudioCompositor {
    bundle: Arc<FSceneBundle>,
    decoder: Arc<FrameDecoder>,
    camera: CameraTimeline,
    cursor: CursorTimeline,
}

impl StudioCompositor {
    pub fn new(bundle: FSceneBundle, config: &RenderSceneConfig) -> Self {
        let src_w = bundle.manifest.viewport.width;
        let src_h = bundle.manifest.viewport.height;
        let duration_ms = bundle.effective_duration_ms();

        let camera = CameraTimeline::solve(
            src_w,
            src_h,
            duration_ms,
            config.fps,
            &bundle.timeline.action_events,
            &bundle.timeline.pointer_samples,
            config.spring,
            config.enable_camera_zoom,
            config.effective_idle_hold_motion(),
        );
        let cursor = CursorTimeline::build(
            duration_ms,
            config.fps,
            &bundle.timeline.pointer_samples,
            &bundle.timeline.action_events,
            config.brand_kit.cursor.smoothing,
            src_w,
            src_h,
        );
        let decoder = Arc::new(FrameDecoder::new(&bundle));
        Self {
            bundle: Arc::new(bundle),
            decoder,
            camera,
            cursor,
        }
    }

    pub fn bundle(&self) -> &FSceneBundle {
        &self.bundle
    }

    pub fn prepare_assets(&self, config: &RenderSceneConfig) -> Result<PrecomputedAssets, CoreError> {
        let policy = evaluate_policy();
        let (mut out_w, mut out_h) = config.aspect.dimensions();
        if let (Some(mw), Some(mh)) = (policy.max_width, policy.max_height) {
            if out_w > mw || out_h > mh {
                let scale = (mw as f64 / out_w as f64).min(mh as f64 / out_h as f64);
                out_w = make_even(((out_w as f64 * scale).round() as u32).max(64));
                out_h = make_even(((out_h as f64 * scale).round() as u32).max(64));
            }
        }

        let layout = compute_layout(out_w, out_h, config.aspect, &config.brand_kit);
        let backdrop = build_backdrop_pixmap(out_w, out_h, &config.brand_kit, &self.bundle.root_dir)?;
        let shadow = if config.brand_kit.shadow.enabled {
            Some(build_shadow_pixmap(layout, &config.brand_kit))
        } else {
            None
        };

        let cw = (layout.content_rect.width.round() as u32).max(2);
        let ch = (layout.content_rect.height.round() as u32).max(2);
        let content_mask = build_rounded_mask(
            out_w,
            out_h,
            layout.content_rect.x,
            layout.content_rect.y,
            cw as f32,
            ch as f32,
            if matches!(
                config.brand_kit.bezel.kind,
                DeviceBezelKind::Iphone | DeviceBezelKind::Pixel
            ) {
                (layout.border_radius - layout.bezel_side).max(6.0)
            } else if matches!(config.brand_kit.bezel.kind, DeviceBezelKind::None) {
                layout.border_radius
            } else {
                0.0
            },
            matches!(
                config.brand_kit.bezel.kind,
                DeviceBezelKind::MacosWindow
                    | DeviceBezelKind::WindowsWindow
                    | DeviceBezelKind::BrowserChrome
            )
            .then_some(layout.border_radius),
        );

        let intro_logo = config
            .brand_kit
            .intro_slate
            .logo_path
            .as_deref()
            .and_then(|p| load_optional_image(&self.bundle.root_dir, p).ok());
        let outro_logo = config
            .brand_kit
            .outro_slate
            .logo_path
            .as_deref()
            .and_then(|p| load_optional_image(&self.bundle.root_dir, p).ok());
        let watermark_img = config
            .brand_kit
            .watermark
            .image_path
            .as_deref()
            .and_then(|p| load_optional_image(&self.bundle.root_dir, p).ok());

        let intro_ms = if config.brand_kit.intro_slate.enabled {
            config.brand_kit.intro_slate.duration_ms as f64
        } else {
            0.0
        };
        let outro_ms = if config.brand_kit.outro_slate.enabled {
            config.brand_kit.outro_slate.duration_ms as f64
        } else {
            0.0
        };
        let main_ms = self.bundle.effective_duration_ms();
        let total_ms = intro_ms + main_ms + outro_ms;

        Ok(PrecomputedAssets {
            layout,
            backdrop,
            shadow,
            intro_logo,
            outro_logo,
            watermark_img,
            content_mask_bytes: content_mask.data().to_vec(),
            mask_w: out_w,
            mask_h: out_h,
            intro_ms,
            main_ms,
            outro_ms,
            total_ms,
        })
    }

    pub fn total_frame_count(&self, config: &RenderSceneConfig, assets: &PrecomputedAssets) -> usize {
        let fps = config.fps.max(1.0);
        ((assets.total_ms / 1000.0) * fps).ceil().max(1.0) as usize
    }

    /// Renders all frames in parallel ordered chunks via `rayon`, invoking `on_frame(frame_idx, rgba_bytes)`.
    pub fn render_streaming<F>(
        &self,
        config: &RenderSceneConfig,
        mut on_frame: F,
    ) -> Result<RenderSummary, CoreError>
    where
        F: FnMut(usize, &[u8]) -> Result<(), CoreError>,
    {
        let assets = self.prepare_assets(config)?;
        let total_frames = self.total_frame_count(config, &assets);
        let fps = config.fps.max(1.0);
        let chunk_size = (rayon::current_num_threads().max(1) * 4).min(64);
        let frame_byte_len = (assets.layout.out_w as usize) * (assets.layout.out_h as usize) * 4;

        // Pre-decode all referenced source frames if bundle is modest, or let FrameDecoder cache on demand
        let batch_indices: Vec<usize> = (0..total_frames).collect();
        for chunk in batch_indices.chunks(chunk_size) {
            let rendered_batch: Result<Vec<Vec<u8>>, CoreError> = chunk
                .par_iter()
                .map_init(
                    || WorkerScratch::new(&assets),
                    |scratch_res, &frame_idx| {
                        let scratch = scratch_res.as_mut().map_err(|e| {
                            CoreError::InvalidConfig(format!("Worker init error: {e}"))
                        })?;
                        let t_out_ms = (frame_idx as f64 / fps) * 1000.0;
                        self.render_single_frame(t_out_ms, config, &assets, scratch)?;
                        let mut out = vec![0u8; frame_byte_len];
                        out.copy_from_slice(scratch.canvas.data());
                        Ok(out)
                    },
                )
                .collect();

            let frames = rendered_batch?;
            for (offset, rgba) in frames.iter().enumerate() {
                on_frame(chunk[offset], rgba)?;
            }
        }

        Ok(RenderSummary {
            aspect: config.aspect.label().to_string(),
            width: assets.layout.out_w,
            height: assets.layout.out_h,
            fps,
            frame_count: total_frames,
            duration_ms: assets.total_ms,
        })
    }

    /// Renders a single frame at `t_out_ms` into `scratch.canvas`.
    fn render_single_frame(
        &self,
        t_out_ms: f64,
        config: &RenderSceneConfig,
        assets: &PrecomputedAssets,
        scratch: &mut WorkerScratch,
    ) -> Result<(), CoreError> {
        let out_w = assets.layout.out_w;
        let out_h = assets.layout.out_h;

        // 1. Determine slate vs main timeline
        if assets.intro_ms > 0.0 && t_out_ms < assets.intro_ms {
            let progress = (t_out_ms / assets.intro_ms).clamp(0.0, 1.0);
            render_slate(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                &config.brand_kit.intro_slate,
                assets.intro_logo.as_deref(),
                progress,
                true,
                out_w,
                out_h,
            );
            return Ok(());
        }

        let main_end = assets.intro_ms + assets.main_ms;
        if assets.outro_ms > 0.0 && t_out_ms >= main_end {
            let progress = ((t_out_ms - main_end) / assets.outro_ms).clamp(0.0, 1.0);
            render_slate(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                &config.brand_kit.outro_slate,
                assets.outro_logo.as_deref(),
                progress,
                false,
                out_w,
                out_h,
            );
            return Ok(());
        }

        let t_scene_ms = (t_out_ms - assets.intro_ms).clamp(0.0, assets.main_ms);

        // 2. Copy pre-rendered backdrop into canvas
        scratch
            .canvas
            .data_mut()
            .copy_from_slice(assets.backdrop.data());

        // 3. Draw pre-rendered drop shadow
        if let Some(shadow_pm) = &assets.shadow {
            let paint = PixmapPaint::default();
            scratch.canvas.draw_pixmap(
                0,
                0,
                shadow_pm.as_ref(),
                &paint,
                Transform::identity(),
                None,
            );
        }

        // 4. Draw device bezel chrome
        draw_device_bezel(
            &mut scratch.canvas.as_mut(),
            &mut scratch.text,
            assets.layout,
            &config.brand_kit,
            self.bundle.manifest.target.title.as_deref(),
            self.bundle.manifest.target.url.as_deref(),
        );

        // 5. Decode source frame + solve spring camera viewport + SIMD crop/resize
        let src_frame_idx = self.bundle.frame_index_at(t_scene_ms);
        let decoded = self.decoder.decode_frame(src_frame_idx)?;
        let viewport = self.camera.viewport_at(
            t_scene_ms,
            assets.layout.content_rect.width.round() as u32,
            assets.layout.content_rect.height.round() as u32,
        );

        let cw = scratch.content_pixmap.width();
        let ch = scratch.content_pixmap.height();
        let src_img = ImageRef::new(decoded.width, decoded.height, &decoded.rgba, PixelType::U8x4)
            .map_err(|e| CoreError::Resize(e.to_string()))?;
        let mut dst_img = Image::from_slice_u8(cw, ch, &mut scratch.resize_buf, PixelType::U8x4)
            .map_err(|e| CoreError::Resize(e.to_string()))?;

        let resize_opts = ResizeOptions::new()
            .crop(
                viewport.crop_x,
                viewport.crop_y,
                viewport.crop_w.max(1.0),
                viewport.crop_h.max(1.0),
            )
            .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear));
        scratch
            .resizer
            .resize(&src_img, &mut dst_img, Some(&resize_opts))
            .map_err(|e| CoreError::Resize(e.to_string()))?;

        scratch
            .content_pixmap
            .data_mut()
            .copy_from_slice(&scratch.resize_buf);

        // 6. Render decoupled 60fps cursor & click shockwaves in content space
        let local_content_rect = ContentRect {
            x: 0.0,
            y: 0.0,
            width: cw as f32,
            height: ch as f32,
        };
        render_cursor_and_ripples(
            &mut scratch.content_pixmap.as_mut(),
            &self.cursor,
            &config.brand_kit.cursor,
            t_scene_ms,
            viewport,
            local_content_rect,
        );

        // 7. Blit rounded/masked content frame onto canvas
        let paint = PixmapPaint::default();
        scratch.canvas.draw_pixmap(
            assets.layout.content_rect.x.round() as i32,
            assets.layout.content_rect.y.round() as i32,
            scratch.content_pixmap.as_ref(),
            &paint,
            Transform::identity(),
            Some(&scratch.content_mask),
        );

        // 8. Keyboard Shortcut HUD
        if config.brand_kit.keyboard_hud.enabled {
            render_keyboard_hud(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                &self.bundle,
                &config.brand_kit,
                t_scene_ms,
                assets.layout,
            );
        }

        // 9. Lower-Third Chapter Banner
        if config.brand_kit.lower_thirds.enabled {
            render_lower_third(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                &self.bundle,
                &config.brand_kit,
                t_scene_ms,
                assets.layout,
            );
        }

        // 10. Burned-in Captions (Pill / Karaoke / Subtitle)
        if config.brand_kit.captions.enabled {
            let captions = self
                .bundle
                .captions_for_locale(config.caption_locale.as_deref());
            render_captions(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                captions,
                &config.brand_kit,
                t_scene_ms,
                assets.layout,
            );
        }

        // 11. Optional Corner Watermark (or commercial evaluation watermark if enabled)
        let policy = evaluate_policy();
        if config.brand_kit.watermark.enabled || policy.watermark {
            render_watermark(
                &mut scratch.canvas.as_mut(),
                &mut scratch.text,
                &config.brand_kit,
                assets.watermark_img.as_deref(),
                out_w,
                out_h,
                policy.watermark && !config.brand_kit.watermark.enabled,
            );
        }

        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderSummary {
    pub aspect: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frame_count: usize,
    pub duration_ms: f64,
}

/// Multi-aspect reframer running across `aspects` (e.g. `16:9`, `9:16`, `1:1`).
pub fn render_multi_aspect_streaming<F>(
    bundle: FSceneBundle,
    aspects: &[RenderAspect],
    base_config: &RenderSceneConfig,
    mut on_aspect_frame: F,
) -> Result<Vec<RenderSummary>, CoreError>
where
    F: FnMut(RenderAspect, usize, usize, u32, u32, &[u8]) -> Result<(), CoreError>,
{
    let mut summaries = Vec::with_capacity(aspects.len());
    let shared_bundle = Arc::new(bundle);
    let shared_decoder = Arc::new(FrameDecoder::new(&shared_bundle));

    for (aspect_idx, &aspect) in aspects.iter().enumerate() {
        let mut cfg = base_config.clone();
        cfg.aspect = aspect;

        let src_w = shared_bundle.manifest.viewport.width;
        let src_h = shared_bundle.manifest.viewport.height;
        let duration_ms = shared_bundle.effective_duration_ms();

        let compositor = StudioCompositor {
            bundle: Arc::clone(&shared_bundle),
            decoder: Arc::clone(&shared_decoder),
            camera: CameraTimeline::solve(
                src_w,
                src_h,
                duration_ms,
                cfg.fps,
                &shared_bundle.timeline.action_events,
                &shared_bundle.timeline.pointer_samples,
                cfg.spring,
                cfg.enable_camera_zoom,
                cfg.effective_idle_hold_motion(),
            ),
            cursor: CursorTimeline::build(
                duration_ms,
                cfg.fps,
                &shared_bundle.timeline.pointer_samples,
                &shared_bundle.timeline.action_events,
                cfg.brand_kit.cursor.smoothing,
                src_w,
                src_h,
            ),
        };

        let summary = compositor.render_streaming(&cfg, |frame_idx, rgba| {
            let (w, h) = aspect.dimensions();
            on_aspect_frame(aspect, aspect_idx, frame_idx, w, h, rgba)
        })?;
        summaries.push(summary);
    }

    Ok(summaries)
}

fn compute_layout(
    out_w: u32,
    out_h: u32,
    aspect: RenderAspect,
    brand: &BrandKit,
) -> StudioLayout {
    let fw = out_w as f32;
    let fh = out_h as f32;
    let pad = brand.backdrop.padding_px as f32;

    // Reserve dedicated bottom caption zone in 9:16 portrait when captions are enabled
    let caption_reserve = if matches!(aspect, RenderAspect::Portrait9x16) && brand.captions.enabled {
        260.0_f32
    } else {
        0.0_f32
    };

    let (bezel_top, bezel_side, bezel_bottom) = match brand.bezel.kind {
        DeviceBezelKind::None => (0.0, 0.0, 0.0),
        DeviceBezelKind::MacosWindow => (40.0, 2.0, 2.0),
        DeviceBezelKind::WindowsWindow => (36.0, 2.0, 2.0),
        DeviceBezelKind::BrowserChrome => (52.0, 2.0, 2.0),
        DeviceBezelKind::Iphone => (24.0, 14.0, 24.0),
        DeviceBezelKind::Pixel => (18.0, 10.0, 18.0),
    };

    let avail_w = (fw - pad * 2.0).max(160.0);
    let avail_h = (fh - pad * 2.0 - caption_reserve).max(160.0);

    let card_x = ((fw - avail_w) * 0.5).round();
    let card_y = pad.round();
    let card_w = make_even(avail_w.round() as u32) as f32;
    let card_h = make_even(avail_h.round() as u32) as f32;

    let cw = make_even((card_w - bezel_side * 2.0).max(64.0).round() as u32) as f32;
    let ch = make_even(
        (card_h - bezel_top - bezel_bottom)
            .max(64.0)
            .round() as u32,
    ) as f32;

    let content_rect = ContentRect {
        x: card_x + bezel_side,
        y: card_y + bezel_top,
        width: cw,
        height: ch,
    };

    let caption_zone_top = if caption_reserve > 0.0 {
        Some(card_y + card_h + 24.0)
    } else {
        None
    };

    StudioLayout {
        out_w,
        out_h,
        card_x,
        card_y,
        card_w,
        card_h,
        bezel_top,
        bezel_side,
        content_rect,
        border_radius: brand.backdrop.border_radius_px as f32,
        caption_zone_top,
    }
}

fn load_optional_image(bundle_root: &Path, path_str: &str) -> Result<Arc<DecodedFrame>, CoreError> {
    let p = Path::new(path_str);
    let resolved = if p.is_absolute() {
        p.to_path_buf()
    } else {
        bundle_root.join(p)
    };
    let reader = ImageReader::open(&resolved).map_err(|source| CoreError::Io {
        path: resolved.clone(),
        source,
    })?;
    let reader = reader.with_guessed_format().map_err(|source| CoreError::Io {
        path: resolved.clone(),
        source,
    })?;
    let dyn_img = reader.decode().map_err(|e| CoreError::ImageDecode {
        path: resolved,
        message: e.to_string(),
    })?;
    let rgba = dyn_img.to_rgba8();
    let (w, h) = rgba.dimensions();
    Ok(Arc::new(DecodedFrame {
        width: w,
        height: h,
        rgba: Arc::new(rgba.into_raw()),
    }))
}

fn build_backdrop_pixmap(
    out_w: u32,
    out_h: u32,
    brand: &BrandKit,
    bundle_root: &Path,
) -> Result<Pixmap, CoreError> {
    let mut pm = Pixmap::new(out_w, out_h)
        .ok_or_else(|| CoreError::InvalidConfig("Failed to allocate backdrop pixmap".into()))?;

    if matches!(brand.backdrop.kind, BackdropKind::Wallpaper) {
        if let Some(img_path) = brand.backdrop.image_path.as_deref() {
            if let Ok(decoded) = load_optional_image(bundle_root, img_path) {
                let mut resizer = Resizer::new();
                let src = ImageRef::new(decoded.width, decoded.height, &decoded.rgba, PixelType::U8x4)
                    .map_err(|e| CoreError::Resize(e.to_string()))?;
                let mut dst_buf = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
                let mut dst = Image::from_slice_u8(out_w, out_h, &mut dst_buf, PixelType::U8x4)
                    .map_err(|e| CoreError::Resize(e.to_string()))?;
                resizer
                    .resize(&src, &mut dst, None)
                    .map_err(|e| CoreError::Resize(e.to_string()))?;
                pm.data_mut().copy_from_slice(&dst_buf);
                return Ok(pm);
            }
        }
    }

    let c0 = brand
        .backdrop
        .colors
        .first()
        .map(|s| parse_css_color(s, [15, 23, 42, 255]))
        .unwrap_or([15, 23, 42, 255]);

    if matches!(brand.backdrop.kind, BackdropKind::Solid) || brand.backdrop.colors.len() < 2 {
        pm.fill(rgba_to_skia_color([c0[0], c0[1], c0[2], 255]));
        return Ok(pm);
    }

    let rad = (brand.backdrop.angle_deg as f32).to_radians();
    let dx = rad.cos();
    let dy = rad.sin();
    let fw = out_w as f32;
    let fh = out_h as f32;
    let cx = fw * 0.5;
    let cy = fh * 0.5;
    let half_diag = (fw * fw + fh * fh).sqrt() * 0.5;
    let start = Point::from_xy(cx - dx * half_diag, cy - dy * half_diag);
    let end = Point::from_xy(cx + dx * half_diag, cy + dy * half_diag);

    let count = brand.backdrop.colors.len();
    let stops: Vec<GradientStop> = brand
        .backdrop
        .colors
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let pos = if count <= 1 {
                0.0
            } else {
                i as f32 / (count - 1) as f32
            };
            let c = parse_css_color(s, [30, 41, 59, 255]);
            GradientStop::new(pos, Color::from_rgba8(c[0], c[1], c[2], 255))
        })
        .collect();

    if let Some(shader) = LinearGradient::new(start, end, stops, SpreadMode::Pad, Transform::identity())
    {
        let paint = Paint {
            shader,
            ..Paint::default()
        };
        if let Some(rect) = Rect::from_xywh(0.0, 0.0, fw, fh) {
            pm.fill_rect(rect, &paint, Transform::identity(), None);
        }
    } else {
        pm.fill(rgba_to_skia_color([c0[0], c0[1], c0[2], 255]));
    }
    Ok(pm)
}

fn build_shadow_pixmap(layout: StudioLayout, brand: &BrandKit) -> Pixmap {
    let mut pm = Pixmap::new(layout.out_w, layout.out_h).expect("shadow pixmap allocation");
    let sh = &brand.shadow;
    let base_rgba = parse_css_color(&sh.color, [0, 0, 0, 115]);
    let blur = (sh.blur_px as f32).max(1.0);
    let layers = 10_i32;

    for i in 0..layers {
        let t = i as f32 / (layers - 1) as f32;
        let expand = sh.spread_px as f32 + blur * (1.0 - t) * 0.85;
        let alpha_scale = (0.18 * (t * t + 0.25)) / (layers as f32 * 0.35);
        let a = ((base_rgba[3] as f32) * alpha_scale).clamp(1.0, 255.0) as u8;

        let rx = layout.card_x + sh.offset_x as f32 - expand;
        let ry = layout.card_y + sh.offset_y as f32 - expand;
        let rw = layout.card_w + expand * 2.0;
        let rh = layout.card_h + expand * 2.0;
        let rad = (layout.border_radius + expand * 0.4).max(2.0);

        if let Some(path) = build_rounded_rect_path(rx, ry, rw, rh, rad) {
            let mut paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            paint.set_color(Color::from_rgba8(base_rgba[0], base_rgba[1], base_rgba[2], a));
            pm.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
        }
    }
    pm
}

#[allow(clippy::too_many_arguments)]
fn build_rounded_mask(
    out_w: u32,
    out_h: u32,
    rect_x: f32,
    rect_y: f32,
    rect_w: f32,
    rect_h: f32,
    uniform_radius: f32,
    bottom_only_radius: Option<f32>,
) -> Mask {
    let mut mask = Mask::new(out_w, out_h).expect("mask allocation");
    let path = if let Some(br) = bottom_only_radius {
        build_bottom_rounded_rect_path(rect_x, rect_y, rect_w, rect_h, br)
    } else if uniform_radius > 0.5 {
        build_rounded_rect_path(rect_x, rect_y, rect_w, rect_h, uniform_radius)
    } else {
        let mut pb = PathBuilder::new();
        if let Some(r) = Rect::from_xywh(rect_x, rect_y, rect_w, rect_h) {
            pb.push_rect(r);
        }
        pb.finish()
    };
    if let Some(p) = path {
        mask.fill_path(&p, FillRule::Winding, true, Transform::identity());
    }
    mask
}

fn build_rounded_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<tiny_skia::Path> {
    let r = r.min(w * 0.5).min(h * 0.5).max(0.0);
    if r <= 0.5 {
        let mut pb = PathBuilder::new();
        pb.push_rect(Rect::from_xywh(x, y, w, h)?);
        return pb.finish();
    }
    let k = r * 0.552_284_8;
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + k, y, x + w, y + r - k, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    pb.close();
    pb.finish()
}

fn build_bottom_rounded_rect_path(
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    r: f32,
) -> Option<tiny_skia::Path> {
    let r = r.min(w * 0.5).min(h * 0.5).max(0.0);
    if r <= 0.5 {
        let mut pb = PathBuilder::new();
        pb.push_rect(Rect::from_xywh(x, y, w, h)?);
        return pb.finish();
    }
    let k = r * 0.552_284_8;
    let mut pb = PathBuilder::new();
    pb.move_to(x, y);
    pb.line_to(x + w, y);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.close();
    pb.finish()
}

fn draw_device_bezel(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    layout: StudioLayout,
    brand: &BrandKit,
    target_title: Option<&str>,
    target_url: Option<&str>,
) {
    if matches!(brand.bezel.kind, DeviceBezelKind::None) {
        return;
    }

    let is_dark = matches!(brand.bezel.theme, BezelTheme::Dark);
    let (shell_rgba, border_rgba, title_color) = if is_dark {
        ([24, 24, 27, 255], [63, 63, 70, 255], [228, 228, 231, 255])
    } else {
        ([244, 244, 245, 255], [212, 212, 216, 255], [39, 39, 42, 255])
    };

    let bezel_radius = match brand.bezel.kind {
        DeviceBezelKind::Iphone => (layout.border_radius + 16.0).max(28.0),
        DeviceBezelKind::Pixel => (layout.border_radius + 10.0).max(20.0),
        _ => layout.border_radius.max(8.0),
    };

    if let Some(shell_path) = build_rounded_rect_path(
        layout.card_x,
        layout.card_y,
        layout.card_w,
        layout.card_h,
        bezel_radius,
    ) {
        let mut paint = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        paint.set_color(rgba_to_skia_color(shell_rgba));
        pixmap.fill_path(&shell_path, &paint, FillRule::Winding, Transform::identity(), None);

        let mut stroke_paint = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        stroke_paint.set_color(rgba_to_skia_color(border_rgba));
        let stroke = Stroke {
            width: 1.5,
            ..Stroke::default()
        };
        pixmap.stroke_path(
            &shell_path,
            &stroke_paint,
            &stroke,
            Transform::identity(),
            None,
        );
    }

    let title_text = brand
        .bezel
        .title_bar_text
        .as_deref()
        .or(target_title)
        .or(target_url)
        .unwrap_or("Astrake Studio");

    match brand.bezel.kind {
        DeviceBezelKind::MacosWindow => {
            if brand.bezel.show_traffic_lights {
                let cy = layout.card_y + layout.bezel_top * 0.5;
                let lights = [
                    (layout.card_x + 20.0, [255, 95, 86, 255]),
                    (layout.card_x + 40.0, [255, 189, 46, 255]),
                    (layout.card_x + 60.0, [39, 201, 63, 255]),
                ];
                for (lx, col) in lights {
                    let mut pb = PathBuilder::new();
                    pb.push_circle(lx, cy, 6.0);
                    if let Some(p) = pb.finish() {
                        let mut paint = Paint {
                            anti_alias: true,
                            ..Paint::default()
                        };
                        paint.set_color(rgba_to_skia_color(col));
                        pixmap.fill_path(&p, &paint, FillRule::Winding, Transform::identity(), None);
                    }
                }
            }
            text.draw_simple_text(
                pixmap,
                title_text,
                "Inter",
                14.0,
                title_color,
                layout.card_x + 90.0,
                layout.card_y + 11.0,
                (layout.card_w - 180.0).max(80.0),
                Align::Center,
                false,
                0.85,
            );
        }
        DeviceBezelKind::WindowsWindow => {
            text.draw_simple_text(
                pixmap,
                title_text,
                "Inter",
                13.0,
                title_color,
                layout.card_x + 16.0,
                layout.card_y + 10.0,
                (layout.card_w - 140.0).max(80.0),
                Align::Left,
                false,
                0.85,
            );
            // Minimize, Maximize, Close glyphs on right
            let cy = layout.card_y + layout.bezel_top * 0.5;
            let mut stroke_paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            stroke_paint.set_color(rgba_to_skia_color(title_color));
            let stroke = Stroke {
                width: 1.4,
                ..Stroke::default()
            };
            let rx = layout.card_x + layout.card_w;
            // Minimize
            let mut pb1 = PathBuilder::new();
            pb1.move_to(rx - 96.0, cy);
            pb1.line_to(rx - 84.0, cy);
            if let Some(p) = pb1.finish() {
                pixmap.stroke_path(&p, &stroke_paint, &stroke, Transform::identity(), None);
            }
            // Maximize
            let mut pb2 = PathBuilder::new();
            if let Some(r) = Rect::from_xywh(rx - 62.0, cy - 5.0, 10.0, 10.0) {
                pb2.push_rect(r);
            }
            if let Some(p) = pb2.finish() {
                pixmap.stroke_path(&p, &stroke_paint, &stroke, Transform::identity(), None);
            }
            // Close X
            let mut pb3 = PathBuilder::new();
            pb3.move_to(rx - 30.0, cy - 5.0);
            pb3.line_to(rx - 20.0, cy + 5.0);
            pb3.move_to(rx - 20.0, cy - 5.0);
            pb3.line_to(rx - 30.0, cy + 5.0);
            if let Some(p) = pb3.finish() {
                pixmap.stroke_path(&p, &stroke_paint, &stroke, Transform::identity(), None);
            }
        }
        DeviceBezelKind::BrowserChrome => {
            if brand.bezel.show_traffic_lights {
                let cy = layout.card_y + layout.bezel_top * 0.5;
                for (i, col) in [[255, 95, 86, 255], [255, 189, 46, 255], [39, 201, 63, 255]]
                    .iter()
                    .enumerate()
                {
                    let mut pb = PathBuilder::new();
                    pb.push_circle(layout.card_x + 20.0 + i as f32 * 18.0, cy, 5.5);
                    if let Some(p) = pb.finish() {
                        let mut paint = Paint {
                            anti_alias: true,
                            ..Paint::default()
                        };
                        paint.set_color(rgba_to_skia_color(*col));
                        pixmap.fill_path(&p, &paint, FillRule::Winding, Transform::identity(), None);
                    }
                }
            }
            // URL pill
            let pill_w = (layout.card_w * 0.55).clamp(180.0, 620.0);
            let pill_x = layout.card_x + (layout.card_w - pill_w) * 0.5;
            let pill_y = layout.card_y + 10.0;
            let pill_h = 32.0;
            if let Some(pill) = build_rounded_rect_path(pill_x, pill_y, pill_w, pill_h, 8.0) {
                let mut paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                paint.set_color(rgba_to_skia_color(if is_dark {
                    [39, 39, 42, 255]
                } else {
                    [228, 228, 231, 255]
                }));
                pixmap.fill_path(&pill, &paint, FillRule::Winding, Transform::identity(), None);
            }
            let url_label = target_url.unwrap_or(title_text);
            text.draw_simple_text(
                pixmap,
                url_label,
                "Inter",
                13.0,
                title_color,
                pill_x + 12.0,
                pill_y + 8.0,
                (pill_w - 24.0).max(40.0),
                Align::Center,
                false,
                0.85,
            );
        }
        DeviceBezelKind::Iphone => {
            // Dynamic Island pill
            let island_w = 110.0_f32;
            let island_h = 26.0_f32;
            let ix = layout.card_x + (layout.card_w - island_w) * 0.5;
            let iy = layout.card_y + 30.0;
            if let Some(island) = build_rounded_rect_path(ix, iy, island_w, island_h, 13.0) {
                let mut paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                paint.set_color(Color::from_rgba8(10, 10, 12, 255));
                pixmap.fill_path(&island, &paint, FillRule::Winding, Transform::identity(), None);
            }
        }
        DeviceBezelKind::Pixel => {
            let mut pb = PathBuilder::new();
            pb.push_circle(
                layout.card_x + layout.card_w * 0.5,
                layout.card_y + 28.0,
                6.0,
            );
            if let Some(p) = pb.finish() {
                let mut paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                paint.set_color(Color::from_rgba8(10, 10, 12, 255));
                pixmap.fill_path(&p, &paint, FillRule::Winding, Transform::identity(), None);
            }
        }
        DeviceBezelKind::None => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn render_slate(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    slate: &SlateConfig,
    logo: Option<&DecodedFrame>,
    progress: f64,
    is_intro: bool,
    out_w: u32,
    out_h: u32,
) {
    let bg = parse_css_color(&slate.background, [9, 9, 11, 255]);
    let fg = parse_css_color(&slate.text_color, [250, 250, 250, 255]);
    let accent = parse_css_color(&slate.accent_color, [59, 130, 246, 255]);

    let fw = out_w as f32;
    let fh = out_h as f32;
    let mut bg_paint = Paint::default();
    bg_paint.set_color(rgba_to_skia_color([bg[0], bg[1], bg[2], 255]));
    if let Some(r) = Rect::from_xywh(0.0, 0.0, fw, fh) {
        pixmap.fill_rect(r, &bg_paint, Transform::identity(), None);
    }

    let anim_t = if is_intro {
        (progress / 0.35).clamp(0.0, 1.0)
    } else {
        ((1.0 - progress) / 0.35).clamp(0.0, 1.0)
    };
    let eased = 1.0 - (1.0 - anim_t).powi(3);

    let opacity = match slate.transition {
        SlateTransition::None => 1.0_f32,
        SlateTransition::Fade | SlateTransition::SlideUp => eased as f32,
    };
    let y_shift = match slate.transition {
        SlateTransition::SlideUp => ((1.0 - eased) * 32.0) as f32,
        _ => 0.0,
    };

    let center_y = fh * 0.44 + y_shift;
    if let Some(logo_frame) = logo {
        let lw = logo_frame.width.min(160);
        let lh = logo_frame.height.min(160);
        let lx = ((out_w.saturating_sub(lw)) / 2) as i32;
        let ly = (center_y - lh as f32 - 36.0).max(24.0) as i32;
        blit_unpremultiplied_rgba(pixmap, logo_frame, lx, ly, opacity);
    }

    let title = slate.title.as_deref().unwrap_or("Product Walkthrough");
    let max_text_w = (fw * 0.78).max(240.0);
    let tx = (fw - max_text_w) * 0.5;
    let title_size = (fw * 0.036).clamp(32.0, 64.0);
    let (_, th) = text.draw_simple_text(
        pixmap,
        title,
        "Inter",
        title_size,
        fg,
        tx,
        center_y,
        max_text_w,
        Align::Center,
        true,
        opacity,
    );

    // Accent rule
    let bar_w = (120.0 * eased as f32).max(12.0);
    if let Some(bar) = build_rounded_rect_path(
        (fw - bar_w) * 0.5,
        center_y + th + 14.0,
        bar_w,
        4.0,
        2.0,
    ) {
        let mut ap = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        ap.set_color(rgba_to_skia_color([
            accent[0],
            accent[1],
            accent[2],
            ((accent[3] as f32) * opacity) as u8,
        ]));
        pixmap.fill_path(&bar, &ap, FillRule::Winding, Transform::identity(), None);
    }

    if let Some(sub) = slate.subtitle.as_deref() {
        let sub_size = (title_size * 0.48).clamp(18.0, 32.0);
        text.draw_simple_text(
            pixmap,
            sub,
            "Inter",
            sub_size,
            fg,
            tx,
            center_y + th + 34.0,
            max_text_w,
            Align::Center,
            false,
            opacity * 0.78,
        );
    }
}

fn render_keyboard_hud(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    bundle: &FSceneBundle,
    brand: &BrandKit,
    t_scene_ms: f64,
    layout: StudioLayout,
) {
    const WINDOW_MS: f64 = 1200.0;
    let mut active: Vec<_> = bundle
        .timeline
        .keystrokes
        .iter()
        .filter(|k| t_scene_ms >= k.timestamp_ms && t_scene_ms <= k.timestamp_ms + WINDOW_MS)
        .collect();
    if active.is_empty() {
        return;
    }
    let last = active.pop().expect("non-empty");
    let age = (t_scene_ms - last.timestamp_ms).max(0.0);
    let fade = if age > WINDOW_MS - 250.0 {
        ((WINDOW_MS - age) / 250.0).clamp(0.0, 1.0) as f32
    } else {
        1.0
    };

    let display = if last.masked && brand.keyboard_hud.mask_sensitive {
        "••••".to_string()
    } else {
        format_key_combo(&last.key)
    };

    let is_dark = matches!(brand.keyboard_hud.theme, BezelTheme::Dark);
    let bg = if is_dark {
        [15, 23, 42, 224]
    } else {
        [248, 250, 252, 236]
    };
    let fg = if is_dark {
        [248, 250, 252, 255]
    } else {
        [15, 23, 42, 255]
    };
    let border = if is_dark {
        [71, 85, 105, 220]
    } else {
        [203, 213, 225, 220]
    };

    let est_w = (display.chars().count() as f32 * 13.5 + 38.0).clamp(86.0, 420.0);
    let pill_h = 44.0_f32;
    let margin = 24.0_f32;

    let (px, py) = match brand.keyboard_hud.position {
        KeyboardHudPosition::BottomCenter => (
            layout.content_rect.x + (layout.content_rect.width - est_w) * 0.5,
            layout.content_rect.y + layout.content_rect.height - pill_h - margin,
        ),
        KeyboardHudPosition::BottomRight => (
            layout.content_rect.x + layout.content_rect.width - est_w - margin,
            layout.content_rect.y + layout.content_rect.height - pill_h - margin,
        ),
        KeyboardHudPosition::TopRight => (
            layout.content_rect.x + layout.content_rect.width - est_w - margin,
            layout.content_rect.y + margin,
        ),
    };

    if let Some(path) = build_rounded_rect_path(px, py, est_w, pill_h, 10.0) {
        let mut p = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        p.set_color(rgba_to_skia_color([
            bg[0],
            bg[1],
            bg[2],
            ((bg[3] as f32) * fade) as u8,
        ]));
        pixmap.fill_path(&path, &p, FillRule::Winding, Transform::identity(), None);

        let mut sp = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        sp.set_color(rgba_to_skia_color([
            border[0],
            border[1],
            border[2],
            ((border[3] as f32) * fade) as u8,
        ]));
        pixmap.stroke_path(
            &path,
            &sp,
            &Stroke {
                width: 1.5,
                ..Stroke::default()
            },
            Transform::identity(),
            None,
        );
    }

    text.draw_simple_text(
        pixmap,
        &display,
        "Inter",
        20.0,
        fg,
        px + 10.0,
        py + 9.0,
        est_w - 20.0,
        Align::Center,
        true,
        fade,
    );
}

fn format_key_combo(raw: &str) -> String {
    raw.split('+')
        .map(|part| match part.trim().to_ascii_lowercase().as_str() {
            "control" | "ctrl" => "Ctrl",
            "meta" | "command" | "cmd" => "Cmd",
            "alt" | "option" => "Alt",
            "shift" => "Shift",
            "enter" | "return" => "Enter",
            "escape" | "esc" => "Esc",
            _ => part.trim(),
        })
        .map(|s| {
            if s.len() == 1 {
                s.to_ascii_uppercase()
            } else {
                s.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" + ")
}

fn render_lower_third(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    bundle: &FSceneBundle,
    brand: &BrandKit,
    t_scene_ms: f64,
    layout: StudioLayout,
) {
    let dur = brand.lower_thirds.duration_ms as f64;
    let active = bundle.timeline.action_events.iter().rev().find(|ev| {
        ev.action_type == FSceneActionType::Chapter
            && t_scene_ms >= ev.timestamp_ms
            && t_scene_ms <= ev.timestamp_ms + dur
    });
    let Some(chapter) = active else {
        return;
    };

    let title = chapter
        .label
        .as_deref()
        .or(chapter.value.as_deref())
        .unwrap_or("Chapter");
    let age = t_scene_ms - chapter.timestamp_ms;
    let alpha = if age < 220.0 {
        (age / 220.0) as f32
    } else if age > dur - 280.0 {
        ((dur - age) / 280.0).max(0.0) as f32
    } else {
        1.0
    };

    let bg = parse_css_color(&brand.lower_thirds.background_color, [15, 23, 42, 224]);
    let fg = parse_css_color(&brand.lower_thirds.text_color, [248, 250, 252, 255]);
    let accent = parse_css_color(&brand.lower_thirds.accent_color, [59, 130, 246, 255]);

    let box_w = (title.chars().count() as f32 * 13.0 + 64.0).clamp(220.0, 560.0);
    let box_h = 54.0_f32;
    let margin = 28.0_f32;

    let (bx, by) = match brand.lower_thirds.position {
        LowerThirdPosition::BottomLeft => (
            layout.content_rect.x + margin,
            layout.content_rect.y + layout.content_rect.height - box_h - margin,
        ),
        LowerThirdPosition::BottomRight => (
            layout.content_rect.x + layout.content_rect.width - box_w - margin,
            layout.content_rect.y + layout.content_rect.height - box_h - margin,
        ),
        LowerThirdPosition::TopLeft => (
            layout.content_rect.x + margin,
            layout.content_rect.y + margin,
        ),
    };

    if let Some(card) = build_rounded_rect_path(bx, by, box_w, box_h, 10.0) {
        let mut p = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        p.set_color(rgba_to_skia_color([
            bg[0],
            bg[1],
            bg[2],
            ((bg[3] as f32) * alpha) as u8,
        ]));
        pixmap.fill_path(&card, &p, FillRule::Winding, Transform::identity(), None);
    }

    if let Some(stripe) = build_rounded_rect_path(bx + 10.0, by + 10.0, 5.0, box_h - 20.0, 2.5) {
        let mut ap = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        ap.set_color(rgba_to_skia_color([
            accent[0],
            accent[1],
            accent[2],
            ((accent[3] as f32) * alpha) as u8,
        ]));
        pixmap.fill_path(&stripe, &ap, FillRule::Winding, Transform::identity(), None);
    }

    text.draw_simple_text(
        pixmap,
        title,
        &brand.lower_thirds.font_family,
        20.0,
        fg,
        bx + 26.0,
        by + 15.0,
        box_w - 40.0,
        Align::Left,
        true,
        alpha,
    );
}

fn render_captions(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    captions: &[FSceneCaptionSegment],
    brand: &BrandKit,
    t_scene_ms: f64,
    layout: StudioLayout,
) {
    let seg = captions
        .iter()
        .find(|c| t_scene_ms >= c.start_ms && t_scene_ms <= c.end_ms);
    let Some(seg) = seg else {
        return;
    };

    let style = &brand.captions;
    let fg = parse_css_color(&style.text_color, [255, 255, 255, 255]);
    let hi = parse_css_color(&style.highlight_color, [56, 189, 248, 255]);
    let bg = parse_css_color(&style.background_color, [15, 23, 42, 210]);

    let fw = layout.out_w as f32;
    let max_w = (fw * 0.82).max(260.0);
    let font_size = style.font_size_px as f32;
    let line_h = (font_size * 1.3).ceil();

    let speaker_label = seg
        .speaker
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let speaker_badge_color = speaker_label.map(|label| {
        if let Some(custom) = seg.speaker_color.as_deref() {
            return parse_css_color(custom, hi);
        }
        match label.to_ascii_lowercase().as_str() {
            "operator" | "user" => [16, 185, 129, 255],
            "app" | "system" | "assistant" => [245, 158, 11, 255],
            _ => [56, 189, 248, 255],
        }
    });

    // Build spans (optional [Speaker] prefix + karaoke word-by-word highlight)
    let mut owned_words: Vec<(String, [u8; 4], bool)> = Vec::new();
    if let (Some(label), Some(col)) = (speaker_label, speaker_badge_color) {
        let mut chars = label.chars();
        let formatted = match chars.next() {
            Some(first) => format!("[{}{}] ", first.to_uppercase(), chars.as_str()),
            None => "[Speaker] ".to_string(),
        };
        owned_words.push((formatted, col, true));
    }

    let has_karaoke_words = matches!(style.style, CaptionRenderStyle::Karaoke)
        && seg.words.as_ref().is_some_and(|w| !w.is_empty());
    if has_karaoke_words {
        if let Some(words) = &seg.words {
            for (i, w) in words.iter().enumerate() {
                let prefix = if i == 0 { "" } else { " " };
                let active = t_scene_ms >= w.start_ms;
                let col = if active { hi } else { fg };
                owned_words.push((format!("{prefix}{}", w.word), col, active));
            }
        }
    } else {
        owned_words.push((seg.text.clone(), fg, speaker_label.is_none()));
    }

    let spans: Vec<TextSpan<'_>> = owned_words
        .iter()
        .map(|(txt, col, bold)| TextSpan {
            text: txt.as_str(),
            color: *col,
            bold: *bold,
        })
        .collect();

    let (buf, measured_w, measured_h) = text.measure_and_layout(
        &spans,
        &style.font_family,
        font_size,
        line_h,
        max_w,
        Align::Center,
    );

    let pad_x = if speaker_label.is_some() { 28.0_f32 } else { 24.0_f32 };
    let pad_y = 12.0_f32;
    let pill_w = (measured_w + pad_x * 2.0).min(fw - 48.0).max(140.0);
    let pill_h = measured_h + pad_y * 2.0;
    let pill_x = (fw - pill_w) * 0.5;

    let pill_y = if let Some(zone_top) = layout.caption_zone_top {
        // Dedicated 9:16 bottom caption safe zone
        let zone_h = (layout.out_h as f32 - zone_top - 24.0).max(pill_h);
        zone_top + (zone_h - pill_h) * 0.5
    } else {
        match style.position {
            CaptionPosition::Top => 36.0,
            CaptionPosition::Center => (layout.out_h as f32 - pill_h) * 0.5,
            CaptionPosition::Bottom => layout.out_h as f32 - pill_h - 36.0,
        }
    };

    let corner = match style.style {
        CaptionRenderStyle::Pill | CaptionRenderStyle::Karaoke => (pill_h * 0.42).min(24.0),
        CaptionRenderStyle::Subtitle => 8.0,
    };

    if let Some(bg_path) = build_rounded_rect_path(pill_x, pill_y, pill_w, pill_h, corner) {
        let mut p = Paint {
            anti_alias: true,
            ..Paint::default()
        };
        p.set_color(rgba_to_skia_color(bg));
        pixmap.fill_path(&bg_path, &p, FillRule::Winding, Transform::identity(), None);
    }

    if let Some(accent_col) = speaker_badge_color {
        let bar_h = (pill_h - 18.0).max(10.0);
        if let Some(bar_path) = build_rounded_rect_path(pill_x + 9.0, pill_y + 9.0, 4.0, bar_h, 2.0)
        {
            let mut ap = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            ap.set_color(rgba_to_skia_color(accent_col));
            pixmap.fill_path(&bar_path, &ap, FillRule::Winding, Transform::identity(), None);
        }
    }

    let text_x = (fw - max_w) * 0.5;
    text.draw_buffer(pixmap, &buf, text_x, pill_y + pad_y, fg, 1.0);
}

fn render_watermark(
    pixmap: &mut PixmapMut<'_>,
    text: &mut TextEngine,
    brand: &BrandKit,
    wm_img: Option<&DecodedFrame>,
    out_w: u32,
    out_h: u32,
    forced_eval: bool,
) {
    let wm = &brand.watermark;
    let opacity = if forced_eval {
        0.55
    } else {
        wm.opacity.clamp(0.05, 1.0) as f32
    };
    let margin = wm.margin_px as f32;
    let fw = out_w as f32;
    let fh = out_h as f32;

    if !forced_eval {
        if let Some(img) = wm_img {
            let iw = img.width as i32;
            let ih = img.height as i32;
            let (x, y) = match wm.position {
                CornerPosition::TopLeft => (margin as i32, margin as i32),
                CornerPosition::TopRight => (out_w as i32 - iw - margin as i32, margin as i32),
                CornerPosition::BottomLeft => (margin as i32, out_h as i32 - ih - margin as i32),
                CornerPosition::BottomRight => {
                    (out_w as i32 - iw - margin as i32, out_h as i32 - ih - margin as i32)
                }
            };
            blit_unpremultiplied_rgba(pixmap, img, x, y, opacity);
            return;
        }
    }

    let label = if forced_eval {
        "ASTRAKE EVALUATION"
    } else {
        wm.text.as_deref().unwrap_or("Astrake")
    };
    let font_sz = (18.0 * wm.scale as f32).clamp(12.0, 40.0);
    let box_w = (label.chars().count() as f32 * font_sz * 0.65 + 24.0).clamp(120.0, 420.0);
    let box_h = font_sz * 1.5;

    let (x, y, align) = match wm.position {
        CornerPosition::TopLeft => (margin, margin, Align::Left),
        CornerPosition::TopRight => (fw - box_w - margin, margin, Align::Right),
        CornerPosition::BottomLeft => (margin, fh - box_h - margin, Align::Left),
        CornerPosition::BottomRight => (fw - box_w - margin, fh - box_h - margin, Align::Right),
    };

    text.draw_simple_text(
        pixmap,
        label,
        "Inter",
        font_sz,
        [248, 250, 252, 255],
        x,
        y,
        box_w,
        align,
        true,
        opacity,
    );
}

fn blit_unpremultiplied_rgba(
    dst: &mut PixmapMut<'_>,
    src: &DecodedFrame,
    dst_x: i32,
    dst_y: i32,
    opacity: f32,
) {
    let dw = dst.width() as i32;
    let dh = dst.height() as i32;
    let dst_data = dst.data_mut();
    let op = opacity.clamp(0.0, 1.0);

    for sy in 0..src.height as i32 {
        let py = dst_y + sy;
        if py < 0 || py >= dh {
            continue;
        }
        for sx in 0..src.width as i32 {
            let px = dst_x + sx;
            if px < 0 || px >= dw {
                continue;
            }
            let sidx = ((sy as usize * src.width as usize) + sx as usize) * 4;
            let r = src.rgba[sidx];
            let g = src.rgba[sidx + 1];
            let b = src.rgba[sidx + 2];
            let a = ((src.rgba[sidx + 3] as f32) * op).round().clamp(0.0, 255.0) as u8;
            if a == 0 {
                continue;
            }
            let premul = rgba_to_premultiplied_u8([r, g, b, a]);
            let sa = premul.alpha() as u32;
            let inv = 255 - sa;
            let didx = ((py as usize * dw as usize) + px as usize) * 4;
            dst_data[didx] = (premul.red() as u32 + (dst_data[didx] as u32 * inv + 127) / 255)
                .min(255) as u8;
            dst_data[didx + 1] =
                (premul.green() as u32 + (dst_data[didx + 1] as u32 * inv + 127) / 255)
                    .min(255) as u8;
            dst_data[didx + 2] =
                (premul.blue() as u32 + (dst_data[didx + 2] as u32 * inv + 127) / 255)
                    .min(255) as u8;
            dst_data[didx + 3] =
                (sa + (dst_data[didx + 3] as u32 * inv + 127) / 255).min(255) as u8;
        }
    }
}
