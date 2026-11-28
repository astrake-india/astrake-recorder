use std::collections::HashMap;

use recorder_core::fscene::{
    FSceneActionEvent, FSceneCaptionSegment, FSceneHoldStrategy, FSceneNarrationCue,
    FSceneTimeline,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineSegment {
    pub kind: TimelineSegmentKind,
    pub source_start_ms: f64,
    pub source_end_ms: f64,
    pub output_start_ms: f64,
    pub output_end_ms: f64,
    pub hold_cue_id: Option<String>,
    pub hold_frames: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineSegmentKind {
    Playback,
    IdleHold,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemappedNarrationCue {
    pub id: String,
    pub original_start_ms: f64,
    pub original_end_ms: f64,
    pub output_start_ms: f64,
    pub output_end_ms: f64,
    pub audio_duration_ms: f64,
    pub added_idle_ms: f64,
    pub added_idle_frames: u64,
    pub overflow_ms: f64,
    pub strategy: FSceneHoldStrategy,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemappedActionTimestamp {
    pub id: String,
    pub original_timestamp_ms: f64,
    pub output_timestamp_ms: f64,
    pub output_end_timestamp_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimeStretchPlan {
    pub locale: String,
    pub fps: f64,
    pub original_duration_ms: f64,
    pub stretched_duration_ms: f64,
    pub total_added_idle_ms: f64,
    pub total_added_idle_frames: u64,
    pub segments: Vec<TimelineSegment>,
    pub remapped_cues: Vec<RemappedNarrationCue>,
    pub remapped_actions: Vec<RemappedActionTimestamp>,
    pub warnings: Vec<String>,
}

impl TimeStretchPlan {
    /// Maps a timestamp in the original `.fscene` capture to its new output video timestamp.
    pub fn map_source_to_output_ms(&self, source_ms: f64) -> f64 {
        let clamped = source_ms.clamp(0.0, self.original_duration_ms);
        let mut added = 0.0_f64;
        for seg in &self.segments {
            if seg.kind == TimelineSegmentKind::IdleHold && seg.source_start_ms <= clamped {
                added += seg.output_end_ms - seg.output_start_ms;
            }
        }
        clamped + added
    }

    /// Maps an output video timestamp back to the exact source frame timestamp in `.fscene`,
    /// returning the held frame timestamp during `IdleHold` segments.
    pub fn map_output_to_source_ms(&self, output_ms: f64) -> f64 {
        let clamped = output_ms.clamp(0.0, self.stretched_duration_ms);
        for seg in &self.segments {
            if clamped >= seg.output_start_ms && clamped <= seg.output_end_ms {
                return match seg.kind {
                    TimelineSegmentKind::IdleHold => seg.source_start_ms,
                    TimelineSegmentKind::Playback => {
                        let offset = clamped - seg.output_start_ms;
                        (seg.source_start_ms + offset).min(seg.source_end_ms)
                    }
                };
            }
        }
        self.original_duration_ms
    }

    /// Produces a stretched `FSceneTimeline` with updated narration cues, action timestamps,
    /// and locale caption timings for downstream rendering/export.
    pub fn apply_to_timeline(&self, timeline: &FSceneTimeline) -> FSceneTimeline {
        let mut out = timeline.clone();
        let cue_map: HashMap<&str, &RemappedNarrationCue> = self
            .remapped_cues
            .iter()
            .map(|c| (c.id.as_str(), c))
            .collect();

        for cue in &mut out.narration_cues {
            if let Some(mapped) = cue_map.get(cue.id.as_str()) {
                cue.timestamp_ms = mapped.output_start_ms;
                cue.end_timestamp_ms = Some(mapped.output_end_ms);
            } else {
                cue.timestamp_ms = self.map_source_to_output_ms(cue.timestamp_ms);
                if let Some(end) = cue.end_timestamp_ms {
                    cue.end_timestamp_ms = Some(self.map_source_to_output_ms(end));
                }
            }
        }

        for action in &mut out.action_events {
            action.timestamp_ms = self.map_source_to_output_ms(action.timestamp_ms);
            if let Some(end) = action.end_timestamp_ms {
                action.end_timestamp_ms = Some(self.map_source_to_output_ms(end));
            }
        }
        for sample in &mut out.pointer_samples {
            sample.timestamp_ms = self.map_source_to_output_ms(sample.timestamp_ms);
        }
        for keystroke in &mut out.keystrokes {
            keystroke.timestamp_ms = self.map_source_to_output_ms(keystroke.timestamp_ms);
        }
        for dom in &mut out.dom_rects {
            dom.timestamp_ms = self.map_source_to_output_ms(dom.timestamp_ms);
        }
        for segments in out.captions.values_mut() {
            remap_caption_segments(self, segments);
        }

        out
    }
}

fn remap_caption_segments(plan: &TimeStretchPlan, segments: &mut [FSceneCaptionSegment]) {
    for seg in segments {
        seg.start_ms = plan.map_source_to_output_ms(seg.start_ms);
        seg.end_ms = plan.map_source_to_output_ms(seg.end_ms);
        if let Some(words) = &mut seg.words {
            for word in words {
                word.start_ms = plan.map_source_to_output_ms(word.start_ms);
                word.end_ms = plan.map_source_to_output_ms(word.end_ms);
            }
        }
    }
}

/// Computes an idle-hold time-stretch plan so a single `.fscene` capture renders N localized
/// videos with different TTS cue durations without re-capturing or distorting action motion.
pub fn plan_idle_hold_stretch(
    timeline: &FSceneTimeline,
    original_duration_ms: f64,
    fps: f64,
    locale: &str,
    cue_durations_ms: &HashMap<String, f64>,
) -> TimeStretchPlan {
    let safe_fps = if fps > 0.0 { fps } else { 60.0 };
    let frame_ms = 1000.0 / safe_fps;
    let base_duration = original_duration_ms.max(0.0);

    let mut cues: Vec<&FSceneNarrationCue> = timeline.narration_cues.iter().collect();
    cues.sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));

    let action_map: HashMap<&str, &FSceneActionEvent> = timeline
        .action_events
        .iter()
        .map(|a| (a.id.as_str(), a))
        .collect();

    // Determine (hold_source_ms, added_ms, added_frames, cue_id) insertions in monotonic source order.
    struct RawCueRecord {
        id: String,
        orig_start: f64,
        orig_end: f64,
        audio_ms: f64,
        overflow_ms: f64,
        added_ms: f64,
        added_frames: u64,
        strategy: FSceneHoldStrategy,
    }

    let mut hold_insertions: Vec<(f64, f64, u64, String)> = Vec::new();
    let mut raw_cue_records: Vec<RawCueRecord> = Vec::with_capacity(cues.len());
    let mut warnings: Vec<String> = Vec::new();

    for (idx, cue) in cues.iter().enumerate() {
        let orig_start = cue.timestamp_ms.clamp(0.0, base_duration);
        let next_cue_start = cues
            .get(idx + 1)
            .map(|c| c.timestamp_ms.clamp(orig_start, base_duration))
            .unwrap_or(base_duration);
        let orig_end = cue
            .end_timestamp_ms
            .unwrap_or(next_cue_start)
            .clamp(orig_start, base_duration);
        let slot_ms = (orig_end - orig_start).max(0.0);
        let audio_ms = cue_durations_ms
            .get(&cue.id)
            .copied()
            .unwrap_or(slot_ms)
            .max(0.0);
        let overflow_ms = (audio_ms - slot_ms).max(0.0);

        let mut added_ms = 0.0;
        let mut added_frames = 0_u64;

        if overflow_ms > 0.5 {
            match cue.hold_strategy {
                FSceneHoldStrategy::StretchIdle => {
                    // Quantize idle hold to exact frame boundaries at `safe_fps`.
                    added_frames = (overflow_ms / frame_ms).ceil().max(1.0) as u64;
                    added_ms = added_frames as f64 * frame_ms;

                    // Hold in the idle gap *after* the linked action completes (never mid-action).
                    let action_end = cue
                        .action_event_id
                        .as_deref()
                        .and_then(|aid| action_map.get(aid))
                        .map(|act| act.end_timestamp_ms.unwrap_or(act.timestamp_ms))
                        .unwrap_or(orig_end);
                    let hold_at_source_ms = action_end.max(orig_end).min(base_duration);
                    hold_insertions.push((hold_at_source_ms, added_ms, added_frames, cue.id.clone()));
                }
                FSceneHoldStrategy::Trim => {
                    warnings.push(format!(
                        "Cue '{}' ({locale}) audio ({audio_ms:.1}ms) exceeds slot ({slot_ms:.1}ms); trimmed by {overflow_ms:.1}ms",
                        cue.id
                    ));
                }
                FSceneHoldStrategy::OverlapWarn => {
                    warnings.push(format!(
                        "Cue '{}' ({locale}) audio ({audio_ms:.1}ms) overflows slot ({slot_ms:.1}ms) by {overflow_ms:.1}ms",
                        cue.id
                    ));
                }
            }
        }

        raw_cue_records.push(RawCueRecord {
            id: cue.id.clone(),
            orig_start,
            orig_end,
            audio_ms,
            overflow_ms,
            added_ms,
            added_frames,
            strategy: cue.hold_strategy,
        });
    }

    hold_insertions.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut segments: Vec<TimelineSegment> = Vec::new();
    let mut src_cursor = 0.0_f64;
    let mut out_cursor = 0.0_f64;
    let mut total_added_idle_ms = 0.0_f64;
    let mut total_added_idle_frames = 0_u64;

    for (hold_src_ms, hold_dur_ms, hold_frames, cue_id) in hold_insertions {
        if hold_src_ms > src_cursor {
            let span = hold_src_ms - src_cursor;
            segments.push(TimelineSegment {
                kind: TimelineSegmentKind::Playback,
                source_start_ms: src_cursor,
                source_end_ms: hold_src_ms,
                output_start_ms: out_cursor,
                output_end_ms: out_cursor + span,
                hold_cue_id: None,
                hold_frames: 0,
            });
            src_cursor = hold_src_ms;
            out_cursor += span;
        }

        segments.push(TimelineSegment {
            kind: TimelineSegmentKind::IdleHold,
            source_start_ms: hold_src_ms,
            source_end_ms: hold_src_ms,
            output_start_ms: out_cursor,
            output_end_ms: out_cursor + hold_dur_ms,
            hold_cue_id: Some(cue_id),
            hold_frames,
        });
        out_cursor += hold_dur_ms;
        total_added_idle_ms += hold_dur_ms;
        total_added_idle_frames += hold_frames;
    }

    if src_cursor < base_duration || segments.is_empty() {
        let span = (base_duration - src_cursor).max(0.0);
        segments.push(TimelineSegment {
            kind: TimelineSegmentKind::Playback,
            source_start_ms: src_cursor,
            source_end_ms: base_duration,
            output_start_ms: out_cursor,
            output_end_ms: out_cursor + span,
            hold_cue_id: None,
            hold_frames: 0,
        });
        out_cursor += span;
    }

    let mut plan = TimeStretchPlan {
        locale: locale.to_string(),
        fps: safe_fps,
        original_duration_ms: base_duration,
        stretched_duration_ms: out_cursor,
        total_added_idle_ms,
        total_added_idle_frames,
        segments,
        remapped_cues: Vec::with_capacity(raw_cue_records.len()),
        remapped_actions: Vec::with_capacity(timeline.action_events.len()),
        warnings,
    };

    for rec in raw_cue_records {
        let out_start = plan.map_source_to_output_ms(rec.orig_start);
        let base_out_end = plan.map_source_to_output_ms(rec.orig_end);
        let out_end = match rec.strategy {
            FSceneHoldStrategy::StretchIdle => base_out_end.max(out_start + rec.audio_ms),
            FSceneHoldStrategy::Trim => base_out_end,
            FSceneHoldStrategy::OverlapWarn => (out_start + rec.audio_ms).max(base_out_end),
        };
        plan.remapped_cues.push(RemappedNarrationCue {
            id: rec.id,
            original_start_ms: rec.orig_start,
            original_end_ms: rec.orig_end,
            output_start_ms: out_start,
            output_end_ms: out_end,
            audio_duration_ms: rec.audio_ms,
            added_idle_ms: rec.added_ms,
            added_idle_frames: rec.added_frames,
            overflow_ms: rec.overflow_ms,
            strategy: rec.strategy,
        });
    }

    for action in &timeline.action_events {
        plan.remapped_actions.push(RemappedActionTimestamp {
            id: action.id.clone(),
            original_timestamp_ms: action.timestamp_ms,
            output_timestamp_ms: plan.map_source_to_output_ms(action.timestamp_ms),
            output_end_timestamp_ms: action
                .end_timestamp_ms
                .map(|t| plan.map_source_to_output_ms(t)),
        });
    }

    plan
}
