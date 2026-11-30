use serde::{Deserialize, Serialize};

use crate::fscene::{DomRect, FSceneActionEvent, FSceneActionType, FScenePointerSample};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum IdleHoldMotion {
    None,
    Subtle,
    KenBurns,
}

impl IdleHoldMotion {
    pub fn default_for_zoom(enable_zoom: bool) -> Self {
        if enable_zoom {
            Self::Subtle
        } else {
            Self::None
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpringConfig {
    pub stiffness: f64,
    pub damping: f64,
    pub mass: f64,
    pub max_zoom: f64,
}

impl Default for SpringConfig {
    fn default() -> Self {
        let stiffness = 180.0_f64;
        let mass = 1.0_f64;
        // Critically damped: c = 2 * sqrt(k * m)
        let damping = 2.0 * (stiffness * mass).sqrt();
        Self {
            stiffness,
            damping,
            mass,
            max_zoom: 1.75,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CameraViewport {
    /// Source-space center X (clamped within source frame).
    pub center_x: f64,
    /// Source-space center Y (clamped within source frame).
    pub center_y: f64,
    /// Zoom factor (>= 1.0).
    pub zoom: f64,
    /// Clamped source crop rect `(x, y, width, height)` for the target aspect ratio.
    pub crop_x: f64,
    pub crop_y: f64,
    pub crop_w: f64,
    pub crop_h: f64,
}

#[derive(Debug, Clone)]
struct ZoomChainWindow {
    start_ms: f64,
    end_ms: f64,
    points: Vec<(f64, f64, f64, f64)>, // (timestamp_ms, target_x, target_y, target_zoom)
}

#[derive(Debug, Clone)]
struct SpringAxis {
    pos: f64,
    vel: f64,
}

impl SpringAxis {
    fn new(initial: f64) -> Self {
        Self {
            pos: initial,
            vel: 0.0,
        }
    }

    fn step(&mut self, target: f64, dt: f64, cfg: SpringConfig) {
        let substeps = 4;
        let sub_dt = (dt / substeps as f64).min(0.016);
        let inv_mass = 1.0 / cfg.mass.max(0.05);
        for _ in 0..substeps {
            let force = -cfg.stiffness * (self.pos - target) - cfg.damping * self.vel;
            let acc = force * inv_mass;
            self.vel += acc * sub_dt;
            self.pos += self.vel * sub_dt;
        }
    }
}

/// Pre-solved 60Hz+ camera trajectory for a source scene, supporting viewport clamping,
/// navigation zoom-out, and aspect-specific reframing (`16:9`, `9:16`, `1:1`).
#[derive(Debug, Clone)]
pub struct CameraTimeline {
    src_w: f64,
    src_h: f64,
    sample_dt_ms: f64,
    states: Vec<(f64, f64, f64)>, // (center_x, center_y, zoom)
}

impl CameraTimeline {
    #[allow(clippy::too_many_arguments)]
    pub fn solve(
        src_w: u32,
        src_h: u32,
        duration_ms: f64,
        fps: f64,
        actions: &[FSceneActionEvent],
        pointers: &[FScenePointerSample],
        spring: SpringConfig,
        enable_zoom: bool,
        idle_hold_motion: IdleHoldMotion,
    ) -> Self {
        let sw = (src_w.max(1)) as f64;
        let sh = (src_h.max(1)) as f64;
        let sample_fps = fps.max(30.0);
        let sample_dt_ms = 1000.0 / sample_fps;
        let total_steps = ((duration_ms.max(sample_dt_ms) / sample_dt_ms).ceil() as usize).max(2);

        let chains = if enable_zoom {
            build_zoom_chains(actions, pointers, sw, sh, spring.max_zoom)
        } else {
            Vec::new()
        };
        let idle_holds = if idle_hold_motion == IdleHoldMotion::None {
            Vec::new()
        } else {
            build_idle_hold_windows(actions)
        };

        let mut sx = SpringAxis::new(sw * 0.5);
        let mut sy = SpringAxis::new(sh * 0.5);
        let mut sz = SpringAxis::new(1.0);
        let mut states = Vec::with_capacity(total_steps);

        for step in 0..total_steps {
            let t_ms = step as f64 * sample_dt_ms;
            let (tx, ty, tz) = target_at_time(
                t_ms,
                &chains,
                &idle_holds,
                idle_hold_motion,
                pointers,
                sw,
                sh,
            );
            let dt_s = sample_dt_ms / 1000.0;
            sx.step(tx, dt_s, spring);
            sy.step(ty, dt_s, spring);
            sz.step(tz, dt_s, spring);

            let zoom = sz.pos.clamp(1.0, spring.max_zoom.max(1.0));
            let half_w = (sw / zoom) * 0.5;
            let half_h = (sh / zoom) * 0.5;
            let cx = sx.pos.clamp(half_w, (sw - half_w).max(half_w));
            let cy = sy.pos.clamp(half_h, (sh - half_h).max(half_h));
            states.push((cx, cy, zoom));
        }

        Self {
            src_w: sw,
            src_h: sh,
            sample_dt_ms,
            states,
        }
    }

    pub fn viewport_at(&self, t_ms: f64, target_w: u32, target_h: u32) -> CameraViewport {
        let idx_f = (t_ms / self.sample_dt_ms).max(0.0);
        let i0 = (idx_f.floor() as usize).min(self.states.len() - 1);
        let i1 = (i0 + 1).min(self.states.len() - 1);
        let frac = (idx_f - i0 as f64).clamp(0.0, 1.0);

        let (x0, y0, z0) = self.states[i0];
        let (x1, y1, z1) = self.states[i1];
        let cx = x0 + (x1 - x0) * frac;
        let cy = y0 + (y1 - y0) * frac;
        let zoom = (z0 + (z1 - z0) * frac).max(1.0);

        clamp_viewport_for_aspect(self.src_w, self.src_h, cx, cy, zoom, target_w, target_h)
    }
}

/// Computes a clamped source crop box for `(target_w, target_h)` centered around `(cx, cy)` at `zoom`.
///
/// For narrow aspects like `9:16` (`1080x1920`) or `1:1` (`1080x1080`) on a `16:9` source,
/// this automatically pans horizontally around `(cx, cy)` so the active cursor/DOM target remains centered.
pub fn clamp_viewport_for_aspect(
    src_w: f64,
    src_h: f64,
    cx: f64,
    cy: f64,
    zoom: f64,
    target_w: u32,
    target_h: u32,
) -> CameraViewport {
    let target_aspect = (target_w.max(1) as f64) / (target_h.max(1) as f64);
    let src_aspect = src_w / src_h;

    let (base_crop_w, base_crop_h) = if (target_aspect - src_aspect).abs() < 0.02 {
        (src_w, src_h)
    } else if target_aspect < src_aspect {
        // Portrait / square crop from landscape source: fit height, pan horizontally around focus
        ((src_h * target_aspect).min(src_w), src_h)
    } else {
        // Ultra-wide crop: fit width, pan vertically
        (src_w, (src_w / target_aspect).min(src_h))
    };

    let crop_w = (base_crop_w / zoom).clamp(64.0_f64.min(src_w), src_w);
    let crop_h = (base_crop_h / zoom).clamp(64.0_f64.min(src_h), src_h);

    let half_w = crop_w * 0.5;
    let half_h = crop_h * 0.5;

    let clamped_cx = cx.clamp(half_w, (src_w - half_w).max(half_w));
    let clamped_cy = cy.clamp(half_h, (src_h - half_h).max(half_h));

    let crop_x = (clamped_cx - half_w).clamp(0.0, (src_w - crop_w).max(0.0));
    let crop_y = (clamped_cy - half_h).clamp(0.0, (src_h - crop_h).max(0.0));

    CameraViewport {
        center_x: clamped_cx,
        center_y: clamped_cy,
        zoom,
        crop_x,
        crop_y,
        crop_w,
        crop_h,
    }
}

fn build_zoom_chains(
    actions: &[FSceneActionEvent],
    pointers: &[FScenePointerSample],
    src_w: f64,
    src_h: f64,
    max_zoom: f64,
) -> Vec<ZoomChainWindow> {
    let mut chains: Vec<ZoomChainWindow> = Vec::new();
    const LEAD_IN_MS: f64 = 220.0;
    const HOLD_TAIL_MS: f64 = 900.0;
    const CHAIN_GAP_MS: f64 = 1600.0;

    for action in actions {
        if action.action_type == FSceneActionType::Navigate {
            // Navigation forces closing any active zoom chain immediately before navigate
            if let Some(last) = chains.last_mut() {
                last.end_ms = last.end_ms.min(action.timestamp_ms - 80.0).max(last.start_ms);
            }
            continue;
        }
        if !action.action_type.is_zoom_trigger() {
            continue;
        }

        let zoom_meta = action.metadata.as_ref().and_then(|m| m.get("zoom"));
        let explicit_zoom = match zoom_meta {
            Some(serde_json::Value::Bool(false)) => {
                // Close any preceding zoom chain so modal/header clicks with zoom:false return to 1.0x
                if let Some(last) = chains.last_mut() {
                    last.end_ms = last.end_ms.min(action.timestamp_ms - 80.0).max(last.start_ms);
                }
                continue;
            }
            Some(serde_json::Value::Number(n)) => match n.as_f64() {
                Some(z) if z.is_finite() && z <= 1.0 => {
                    if let Some(last) = chains.last_mut() {
                        last.end_ms = last
                            .end_ms
                            .min(action.timestamp_ms - 80.0)
                            .max(last.start_ms);
                    }
                    continue;
                }
                Some(z) if z.is_finite() => Some(z.clamp(1.0, max_zoom.max(1.0))),
                _ => None,
            },
            _ => None,
        };

        let (tx, ty, target_zoom) =
            resolve_action_target(action, pointers, src_w, src_h, max_zoom, explicit_zoom);
        let action_start = (action.timestamp_ms - LEAD_IN_MS).max(0.0);
        let action_end = action.end_timestamp_ms.unwrap_or(action.timestamp_ms) + HOLD_TAIL_MS;

        if let Some(prev) = chains.last_mut() {
            if action.timestamp_ms - prev.end_ms <= CHAIN_GAP_MS {
                prev.end_ms = prev.end_ms.max(action_end);
                prev.points.push((action.timestamp_ms, tx, ty, target_zoom));
                continue;
            }
        }

        chains.push(ZoomChainWindow {
            start_ms: action_start,
            end_ms: action_end,
            points: vec![(action.timestamp_ms, tx, ty, target_zoom)],
        });
    }

    chains
}

fn resolve_action_target(
    action: &FSceneActionEvent,
    pointers: &[FScenePointerSample],
    src_w: f64,
    src_h: f64,
    max_zoom: f64,
    zoom_override: Option<f64>,
) -> (f64, f64, f64) {
    if let Some(rect) = action.rect {
        let (cx, cy) = rect_center(rect);
        let zoom = if let Some(explicit) = zoom_override {
            explicit
        } else {
            let ratio = (rect.width * rect.height) / (src_w * src_h).max(1.0);
            if ratio < 0.02 {
                max_zoom.min(1.75)
            } else if ratio < 0.10 {
                max_zoom.min(1.50)
            } else {
                max_zoom.min(1.28)
            }
        };
        return (cx.clamp(0.0, src_w), cy.clamp(0.0, src_h), zoom.max(1.0));
    }

    if let Some((px, py)) = nearest_pointer(pointers, action.timestamp_ms) {
        return (
            px.clamp(0.0, src_w),
            py.clamp(0.0, src_h),
            zoom_override.unwrap_or_else(|| max_zoom.clamp(1.0, 1.55)),
        );
    }

    (src_w * 0.5, src_h * 0.5, zoom_override.unwrap_or(1.0))
}

fn rect_center(rect: DomRect) -> (f64, f64) {
    (rect.x + rect.width * 0.5, rect.y + rect.height * 0.5)
}

fn nearest_pointer(pointers: &[FScenePointerSample], t_ms: f64) -> Option<(f64, f64)> {
    if pointers.is_empty() {
        return None;
    }
    let idx = pointers.partition_point(|p| p.timestamp_ms <= t_ms);
    if idx == 0 {
        return Some((pointers[0].x, pointers[0].y));
    }
    if idx >= pointers.len() {
        let last = pointers.last()?;
        return Some((last.x, last.y));
    }
    let a = &pointers[idx - 1];
    let b = &pointers[idx];
    let span = (b.timestamp_ms - a.timestamp_ms).max(1e-6);
    let frac = ((t_ms - a.timestamp_ms) / span).clamp(0.0, 1.0);
    Some((a.x + (b.x - a.x) * frac, a.y + (b.y - a.y) * frac))
}

#[derive(Debug, Clone, Copy)]
struct IdleHoldWindow {
    start_ms: f64,
    end_ms: f64,
}

fn build_idle_hold_windows(actions: &[FSceneActionEvent]) -> Vec<IdleHoldWindow> {
    actions
        .iter()
        .filter_map(|act| {
            if act.action_type != FSceneActionType::Wait {
                return None;
            }
            let is_hold = act
                .metadata
                .as_ref()
                .and_then(|m| m.get("idleHold"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !is_hold {
                return None;
            }
            let end_ms = act.end_timestamp_ms.unwrap_or(act.timestamp_ms);
            if end_ms - act.timestamp_ms > 1500.0 {
                Some(IdleHoldWindow {
                    start_ms: act.timestamp_ms,
                    end_ms,
                })
            } else {
                None
            }
        })
        .collect()
}

fn target_at_time(
    t_ms: f64,
    chains: &[ZoomChainWindow],
    idle_holds: &[IdleHoldWindow],
    idle_hold_motion: IdleHoldMotion,
    pointers: &[FScenePointerSample],
    src_w: f64,
    src_h: f64,
) -> (f64, f64, f64) {
    for chain in chains {
        if t_ms >= chain.start_ms && t_ms <= chain.end_ms {
            // Find the active or upcoming point inside the zoom chain
            let mut chosen = chain.points[0];
            for pt in &chain.points {
                if pt.0 <= t_ms + 180.0 {
                    chosen = *pt;
                } else {
                    break;
                }
            }
            return (chosen.1, chosen.2, chosen.3);
        }
    }
    if idle_hold_motion != IdleHoldMotion::None {
        for hold in idle_holds {
            if t_ms >= hold.start_ms && t_ms <= hold.end_ms {
                let elapsed_sec = ((t_ms - hold.start_ms) / 1000.0).max(0.0);
                let base_pos = (src_w * 0.5, src_h * 0.5);
                let (drift_x, drift_y, drift_zoom) = match idle_hold_motion {
                    IdleHoldMotion::None => (0.0, 0.0, 1.0),
                    IdleHoldMotion::Subtle => {
                        // Gentle 6s documentary drift (<= 1.03x) with staggered phases so UI
                        // dashboards stay crisp while avoiding simultaneous zero-velocity stops.
                        let cycle = elapsed_sec * (std::f64::consts::TAU / 6.0);
                        (
                            src_w * 0.016 * (cycle * 0.92 + 0.4).sin(),
                            src_h * 0.009 * (cycle * 0.68 + 1.1).cos(),
                            1.012 + 0.018 * (0.5 - 0.5 * (cycle + 0.8).sin()),
                        )
                    }
                    IdleHoldMotion::KenBurns => {
                        let cycle = elapsed_sec * 1.35;
                        (
                            src_w * 0.022 * (cycle * 0.85 + 0.4).sin(),
                            src_h * 0.012 * (cycle * 0.65).cos(),
                            1.05 + 0.035 * (0.5 - 0.5 * cycle.cos()),
                        )
                    }
                };
                return (
                    (base_pos.0 + drift_x).clamp(0.0, src_w),
                    (base_pos.1 + drift_y).clamp(0.0, src_h),
                    drift_zoom,
                );
            }
        }
    }
    // When zoomed out (1.0), still track pointer gently for portrait/square auto-pan
    if let Some((px, py)) = nearest_pointer(pointers, t_ms) {
        return (px.clamp(0.0, src_w), py.clamp(0.0, src_h), 1.0);
    }
    (src_w * 0.5, src_h * 0.5, 1.0)
}
