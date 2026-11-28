use tiny_skia::{Color, FillRule, Paint, PathBuilder, PixmapMut, Stroke, Transform};

use crate::brand_kit::{parse_css_color, rgba_to_skia_color, CursorSmoothing, CursorStyle, CursorTheme};
use crate::camera::CameraViewport;
use crate::fscene::{FSceneActionEvent, FScenePointerSample, FScenePointerState};

#[derive(Debug, Clone, Copy)]
pub struct CursorSample {
    pub x: f64,
    pub y: f64,
    pub vx: f64,
    pub vy: f64,
    pub is_down: bool,
}

#[derive(Debug, Clone)]
pub struct CursorTimeline {
    sample_dt_ms: f64,
    samples: Vec<CursorSample>,
    click_events_ms: Vec<(f64, f64, f64)>, // (timestamp_ms, x, y)
}

impl CursorTimeline {
    pub fn build(
        duration_ms: f64,
        fps: f64,
        pointer_samples: &[FScenePointerSample],
        action_events: &[FSceneActionEvent],
        smoothing: CursorSmoothing,
        src_w: u32,
        src_h: u32,
    ) -> Self {
        let sample_fps = fps.max(60.0);
        let sample_dt_ms = 1000.0 / sample_fps;
        let total_steps = ((duration_ms.max(sample_dt_ms) / sample_dt_ms).ceil() as usize).max(2);

        let default_x = (src_w as f64) * 0.5;
        let default_y = (src_h as f64) * 0.5;

        let mut samples = Vec::with_capacity(total_steps);

        // Critically-damped spring state for cursor smoothing
        let stiffness = 420.0;
        let damping = 2.0 * (stiffness_sqrt(stiffness));
        let mut sx = pointer_samples.first().map_or(default_x, |p| p.x);
        let mut sy = pointer_samples.first().map_or(default_y, |p| p.y);
        let mut vx = 0.0_f64;
        let mut vy = 0.0_f64;

        let dt_s = sample_dt_ms / 1000.0;
        let mut prev_x = sx;
        let mut prev_y = sy;

        for step in 0..total_steps {
            let t_ms = step as f64 * sample_dt_ms;
            let (raw_x, raw_y, is_down) = eval_raw_pointer(pointer_samples, t_ms, default_x, default_y);

            let (cx, cy, cur_vx, cur_vy) = match smoothing {
                CursorSmoothing::None | CursorSmoothing::Linear => {
                    let cur_vx = (raw_x - prev_x) / dt_s;
                    let cur_vy = (raw_y - prev_y) / dt_s;
                    prev_x = raw_x;
                    prev_y = raw_y;
                    (raw_x, raw_y, cur_vx, cur_vy)
                }
                CursorSmoothing::Spring => {
                    let substeps = 3;
                    let sub_dt = dt_s / substeps as f64;
                    for _ in 0..substeps {
                        let ax = -stiffness * (sx - raw_x) - damping * vx;
                        let ay = -stiffness * (sy - raw_y) - damping * vy;
                        vx += ax * sub_dt;
                        vy += ay * sub_dt;
                        sx += vx * sub_dt;
                        sy += vy * sub_dt;
                    }
                    (sx, sy, vx, vy)
                }
            };

            samples.push(CursorSample {
                x: cx,
                y: cy,
                vx: cur_vx,
                vy: cur_vy,
                is_down,
            });
        }

        // Collect click shockwave timestamps from both actionEvents and pointerSamples(Down)
        let mut click_events_ms: Vec<(f64, f64, f64)> = Vec::new();
        for ev in action_events {
            if ev.action_type.is_click_ripple() {
                let (px, py) = if let Some(r) = ev.rect {
                    (r.x + r.width * 0.5, r.y + r.height * 0.5)
                } else {
                    let (rx, ry, _) = eval_raw_pointer(pointer_samples, ev.timestamp_ms, default_x, default_y);
                    (rx, ry)
                };
                click_events_ms.push((ev.timestamp_ms, px, py));
            }
        }
        let mut prev_down = false;
        for p in pointer_samples {
            let down_now = matches!(p.state, FScenePointerState::Down);
            if down_now && !prev_down {
                let too_close = click_events_ms
                    .iter()
                    .any(|(t, _, _)| (t - p.timestamp_ms).abs() < 120.0);
                if !too_close {
                    click_events_ms.push((p.timestamp_ms, p.x, p.y));
                }
            }
            prev_down = down_now;
        }
        click_events_ms.sort_by(|a, b| a.0.total_cmp(&b.0));

        Self {
            sample_dt_ms,
            samples,
            click_events_ms,
        }
    }

    pub fn sample_at(&self, t_ms: f64) -> CursorSample {
        let idx = ((t_ms / self.sample_dt_ms).round() as isize)
            .clamp(0, self.samples.len() as isize - 1) as usize;
        self.samples[idx]
    }

    pub fn active_ripples(&self, t_ms: f64) -> Vec<(f64, f64, f64)> {
        const RIPPLE_DURATION_MS: f64 = 450.0;
        let mut out = Vec::new();
        for &(ct, cx, cy) in &self.click_events_ms {
            let age = t_ms - ct;
            if (0.0..=RIPPLE_DURATION_MS).contains(&age) {
                out.push((cx, cy, (age / RIPPLE_DURATION_MS).clamp(0.0, 1.0)));
            }
        }
        out
    }
}

fn stiffness_sqrt(stiffness: f64) -> f64 {
    stiffness.sqrt()
}

fn eval_raw_pointer(
    samples: &[FScenePointerSample],
    t_ms: f64,
    fallback_x: f64,
    fallback_y: f64,
) -> (f64, f64, bool) {
    if samples.is_empty() {
        return (fallback_x, fallback_y, false);
    }
    let idx = samples.partition_point(|s| s.timestamp_ms <= t_ms);
    if idx == 0 {
        let s = &samples[0];
        return (s.x, s.y, matches!(s.state, FScenePointerState::Down));
    }
    if idx >= samples.len() {
        let s = &samples[samples.len() - 1];
        return (s.x, s.y, matches!(s.state, FScenePointerState::Down));
    }
    let a = &samples[idx - 1];
    let b = &samples[idx];
    let span = (b.timestamp_ms - a.timestamp_ms).max(1e-6);
    let frac = ((t_ms - a.timestamp_ms) / span).clamp(0.0, 1.0);
    let x = a.x + (b.x - a.x) * frac;
    let y = a.y + (b.y - a.y) * frac;
    let is_down = matches!(a.state, FScenePointerState::Down | FScenePointerState::Drag);
    (x, y, is_down)
}

#[derive(Debug, Clone, Copy)]
pub struct ContentRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

fn map_source_to_canvas(
    src_x: f64,
    src_y: f64,
    viewport: CameraViewport,
    content_rect: ContentRect,
) -> (f32, f32) {
    let nx = (src_x - viewport.crop_x) / viewport.crop_w.max(1.0);
    let ny = (src_y - viewport.crop_y) / viewport.crop_h.max(1.0);
    let dx = content_rect.x + (nx as f32) * content_rect.width;
    let dy = content_rect.y + (ny as f32) * content_rect.height;
    (dx, dy)
}

pub fn render_cursor_and_ripples(
    pixmap: &mut PixmapMut<'_>,
    timeline: &CursorTimeline,
    theme: &CursorTheme,
    t_ms: f64,
    viewport: CameraViewport,
    content_rect: ContentRect,
) {
    let scale_x = content_rect.width / viewport.crop_w.max(1.0) as f32;
    let scale_y = content_rect.height / viewport.crop_h.max(1.0) as f32;

    // 1. Click shockwave ripples
    let ripple_rgba = parse_css_color(&theme.click_ripple_color, [59, 130, 246, 128]);
    for (rx_src, ry_src, progress) in timeline.active_ripples(t_ms) {
        let (cx, cy) = map_source_to_canvas(rx_src, ry_src, viewport, content_rect);
        if cx < content_rect.x - 40.0
            || cx > content_rect.x + content_rect.width + 40.0
            || cy < content_rect.y - 40.0
            || cy > content_rect.y + content_rect.height + 40.0
        {
            continue;
        }
        let eased = 1.0 - (1.0 - progress).powi(3);
        let radius = (theme.click_ripple_radius_px as f32 * (0.25 + 0.95 * eased as f32)).max(2.0);
        let alpha_factor = (1.0 - progress).powf(1.4) as f32;

        // Outer shockwave ring
        let mut ring_pb = PathBuilder::new();
        ring_pb.push_circle(cx, cy, radius);
        if let Some(ring_path) = ring_pb.finish() {
            let mut paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            let a = ((ripple_rgba[3] as f32) * alpha_factor).clamp(0.0, 255.0) as u8;
            paint.set_color(Color::from_rgba8(
                ripple_rgba[0],
                ripple_rgba[1],
                ripple_rgba[2],
                a,
            ));
            let stroke = Stroke {
                width: (3.2 * (1.0 - 0.5 * eased as f32)).max(1.2),
                ..Stroke::default()
            };
            pixmap.stroke_path(&ring_path, &paint, &stroke, Transform::identity(), None);
        }

        // Inner soft flash
        let mut fill_pb = PathBuilder::new();
        fill_pb.push_circle(cx, cy, radius * 0.55);
        if let Some(fill_path) = fill_pb.finish() {
            let mut paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            let a = ((ripple_rgba[3] as f32) * 0.35 * alpha_factor).clamp(0.0, 255.0) as u8;
            paint.set_color(Color::from_rgba8(
                ripple_rgba[0],
                ripple_rgba[1],
                ripple_rgba[2],
                a,
            ));
            pixmap.fill_path(&fill_path, &paint, FillRule::Winding, Transform::identity(), None);
        }
    }

    // 2. Cursor position + velocity motion blur trail
    let sample = timeline.sample_at(t_ms);
    let (cx, cy) = map_source_to_canvas(sample.x, sample.y, viewport, content_rect);
    if cx < content_rect.x - 16.0
        || cx > content_rect.x + content_rect.width + 16.0
        || cy < content_rect.y - 16.0
        || cy > content_rect.y + content_rect.height + 16.0
    {
        return;
    }

    let vx_canvas = (sample.vx as f32) * scale_x;
    let vy_canvas = (sample.vy as f32) * scale_y;
    let speed = (vx_canvas * vx_canvas + vy_canvas * vy_canvas).sqrt();
    let click_scale = if sample.is_down { 0.88_f32 } else { 1.0_f32 };
    let size = (theme.size_px as f32).max(12.0) * click_scale;

    if theme.motion_blur && speed > 180.0 {
        // Multi-tap directional motion blur trail opposite velocity vector
        let blur_len = (speed * 0.014).min(28.0);
        let dir_x = -vx_canvas / speed;
        let dir_y = -vy_canvas / speed;
        for tap in (1..=4).rev() {
            let frac = tap as f32 / 4.0;
            let gx = cx + dir_x * blur_len * frac;
            let gy = cy + dir_y * blur_len * frac;
            let ghost_alpha = 0.16 * (1.0 - frac * 0.72);
            draw_cursor_glyph(pixmap, theme.style, gx, gy, size, ghost_alpha, theme);
        }
    }

    draw_cursor_glyph(pixmap, theme.style, cx, cy, size, 1.0, theme);
}

fn draw_cursor_glyph(
    pixmap: &mut PixmapMut<'_>,
    style: CursorStyle,
    x: f32,
    y: f32,
    size: f32,
    opacity: f32,
    theme: &CursorTheme,
) {
    let alpha_u8 = |base: u8| -> u8 { ((base as f32) * opacity).clamp(0.0, 255.0) as u8 };

    match style {
        CursorStyle::HighlightRing => {
            let accent = parse_css_color(&theme.click_ripple_color, [59, 130, 246, 200]);
            let r = size * 0.65;
            let mut outer = PathBuilder::new();
            outer.push_circle(x, y, r);
            if let Some(path) = outer.finish() {
                let mut fill_paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                fill_paint.set_color(Color::from_rgba8(
                    accent[0],
                    accent[1],
                    accent[2],
                    alpha_u8(64),
                ));
                pixmap.fill_path(&path, &fill_paint, FillRule::Winding, Transform::identity(), None);

                let mut stroke_paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                stroke_paint.set_color(Color::from_rgba8(
                    accent[0],
                    accent[1],
                    accent[2],
                    alpha_u8(230),
                ));
                let stroke = Stroke {
                    width: 2.5,
                    ..Stroke::default()
                };
                pixmap.stroke_path(&path, &stroke_paint, &stroke, Transform::identity(), None);
            }

            let mut dot = PathBuilder::new();
            dot.push_circle(x, y, (size * 0.16).max(2.5));
            if let Some(dot_path) = dot.finish() {
                let mut p = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                p.set_color(Color::from_rgba8(255, 255, 255, alpha_u8(245)));
                pixmap.fill_path(&dot_path, &p, FillRule::Winding, Transform::identity(), None);
            }
        }
        CursorStyle::Macos | CursorStyle::Windows | CursorStyle::Pointer => {
            let path_opt = match style {
                CursorStyle::Pointer => build_pointer_path(x, y, size),
                CursorStyle::Macos | CursorStyle::Windows => build_arrow_path(x, y, size),
                CursorStyle::HighlightRing => unreachable!(),
            };
            let Some(path) = path_opt else {
                return;
            };

            // Subtle drop shadow
            if opacity > 0.6 {
                let mut shadow_paint = Paint {
                    anti_alias: true,
                    ..Paint::default()
                };
                shadow_paint.set_color(Color::from_rgba8(0, 0, 0, alpha_u8(85)));
                pixmap.fill_path(
                    &path,
                    &shadow_paint,
                    FillRule::Winding,
                    Transform::from_translate(1.5, 2.5),
                    None,
                );
            }

            let (fill_c, stroke_c) = match style {
                CursorStyle::Macos => ([16, 16, 20, 255], [255, 255, 255, 255]),
                CursorStyle::Windows => ([255, 255, 255, 255], [15, 23, 42, 255]),
                CursorStyle::Pointer => ([255, 255, 255, 255], [15, 23, 42, 255]),
                CursorStyle::HighlightRing => unreachable!(),
            };

            let mut fill_paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            fill_paint.set_color(rgba_to_skia_color([
                fill_c[0],
                fill_c[1],
                fill_c[2],
                alpha_u8(fill_c[3]),
            ]));
            pixmap.fill_path(&path, &fill_paint, FillRule::Winding, Transform::identity(), None);

            let mut stroke_paint = Paint {
                anti_alias: true,
                ..Paint::default()
            };
            stroke_paint.set_color(rgba_to_skia_color([
                stroke_c[0],
                stroke_c[1],
                stroke_c[2],
                alpha_u8(stroke_c[3]),
            ]));
            let stroke = Stroke {
                width: (size * 0.08).clamp(1.4, 2.4),
                ..Stroke::default()
            };
            pixmap.stroke_path(&path, &stroke_paint, &stroke, Transform::identity(), None);
        }
    }
}

fn build_arrow_path(x: f32, y: f32, size: f32) -> Option<tiny_skia::Path> {
    let s = size / 24.0;
    let mut pb = PathBuilder::new();
    pb.move_to(x, y);
    pb.line_to(x, y + 20.5 * s);
    pb.line_to(x + 4.8 * s, y + 15.8 * s);
    pb.line_to(x + 8.6 * s, y + 23.2 * s);
    pb.line_to(x + 11.8 * s, y + 21.7 * s);
    pb.line_to(x + 8.0 * s, y + 14.3 * s);
    pb.line_to(x + 14.8 * s, y + 14.3 * s);
    pb.close();
    pb.finish()
}

fn build_pointer_path(x: f32, y: f32, size: f32) -> Option<tiny_skia::Path> {
    let s = size / 24.0;
    let mut pb = PathBuilder::new();
    // Sleek geometric pointer/caret dart with notch
    pb.move_to(x, y);
    pb.line_to(x + 16.5 * s, y + 10.2 * s);
    pb.line_to(x + 9.2 * s, y + 11.8 * s);
    pb.line_to(x + 6.4 * s, y + 19.2 * s);
    pb.close();
    pb.finish()
}
