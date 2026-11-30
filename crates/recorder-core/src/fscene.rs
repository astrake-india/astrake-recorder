use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use image::ImageReader;
use serde::{Deserialize, Serialize};

use crate::error::CoreError;

pub const FSCENE_SCHEMA_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DomRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct A11yNodeInfo {
    pub role: Option<String>,
    pub name: Option<String>,
    pub label: Option<String>,
    pub description: Option<String>,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FSceneFrameFormat {
    Jpeg,
    Webp,
    Png,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneFrameEntry {
    pub index: u64,
    pub timestamp_ms: f64,
    pub path: String,
    pub format: FSceneFrameFormat,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub byte_size: Option<u64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub monotonic_seq: Option<u64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum FScenePointerState {
    Idle,
    #[default]
    Move,
    Hover,
    Down,
    Up,
    Drag,
    Text,
    Pointer,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FSceneMouseButton {
    None,
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FScenePointerSample {
    pub timestamp_ms: f64,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub state: FScenePointerState,
    #[serde(default)]
    pub button: Option<FSceneMouseButton>,
    #[serde(default)]
    pub target_rect: Option<DomRect>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FSceneActionType {
    Click,
    Dblclick,
    RightClick,
    Hover,
    Type,
    Clear,
    PinInput,
    Select,
    Autocomplete,
    Press,
    Scroll,
    Drag,
    Upload,
    Navigate,
    Tap,
    Swipe,
    Wait,
    Assert,
    Chapter,
    Custom,
}

impl FSceneActionType {
    pub fn is_zoom_trigger(self) -> bool {
        matches!(
            self,
            Self::Click
                | Self::Dblclick
                | Self::RightClick
                | Self::Type
                | Self::PinInput
                | Self::Select
                | Self::Autocomplete
                | Self::Drag
                | Self::Tap
        )
    }

    pub fn is_click_ripple(self) -> bool {
        matches!(self, Self::Click | Self::Dblclick | Self::RightClick | Self::Tap)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneActionEvent {
    pub id: String,
    pub timestamp_ms: f64,
    #[serde(default)]
    pub end_timestamp_ms: Option<f64>,
    #[serde(rename = "type")]
    pub action_type: FSceneActionType,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub rect: Option<DomRect>,
    #[serde(default)]
    pub a11y: Option<A11yNodeInfo>,
    #[serde(default)]
    pub pace_hint: Option<String>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneKeystrokeEvent {
    pub timestamp_ms: f64,
    pub key: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub masked: bool,
    #[serde(default)]
    pub target_rect: Option<DomRect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneDomSnapshot {
    pub timestamp_ms: f64,
    #[serde(default)]
    pub selector: Option<String>,
    pub rect: DomRect,
    #[serde(default)]
    pub a11y: Option<A11yNodeInfo>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum FSceneHoldStrategy {
    #[default]
    StretchIdle,
    Trim,
    OverlapWarn,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneNarrationCue {
    pub id: String,
    pub timestamp_ms: f64,
    #[serde(default)]
    pub end_timestamp_ms: Option<f64>,
    pub text: String,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub voice: Option<String>,
    #[serde(default)]
    pub action_event_id: Option<String>,
    #[serde(default)]
    pub hold_strategy: FSceneHoldStrategy,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneWordTiming {
    pub word: String,
    pub start_ms: f64,
    pub end_ms: f64,
    #[serde(default)]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneCaptionSegment {
    pub id: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub text: String,
    #[serde(default)]
    pub words: Option<Vec<FSceneWordTiming>>,
    #[serde(default)]
    pub speaker: Option<String>,
    #[serde(default)]
    pub speaker_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneAudioTrack {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub locale: Option<String>,
    pub path: String,
    pub format: String,
    #[serde(default)]
    pub sample_rate_hz: Option<u32>,
    #[serde(default)]
    pub channels: Option<u32>,
    #[serde(default)]
    pub duration_ms: Option<f64>,
    #[serde(default)]
    pub start_ms: Option<f64>,
    #[serde(default)]
    pub lufs: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneCaptionTrack {
    pub locale: String,
    #[serde(default)]
    pub json_path: Option<String>,
    #[serde(default)]
    pub vtt_path: Option<String>,
    #[serde(default)]
    pub srt_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneCaptureStats {
    pub received_frames: u64,
    pub emitted_frames: u64,
    pub reordered_frames: u64,
    pub dropped_out_of_order_frames: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneTarget {
    pub kind: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneViewport {
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_dpr")]
    pub device_scale_factor: f64,
}

fn default_dpr() -> f64 {
    1.0
}

fn default_nominal_fps() -> f64 {
    60.0
}

fn default_timeline_path() -> String {
    "timeline.json".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneTracks {
    #[serde(default = "default_timeline_path")]
    pub timeline: String,
    #[serde(default)]
    pub audio: Vec<FSceneAudioTrack>,
    #[serde(default)]
    pub captions: Vec<FSceneCaptionTrack>,
}

impl Default for FSceneTracks {
    fn default() -> Self {
        Self {
            timeline: default_timeline_path(),
            audio: Vec::new(),
            captions: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneManifest {
    pub schema_version: String,
    pub producer_version: String,
    pub session_id: String,
    pub created_at: String,
    pub target: FSceneTarget,
    pub viewport: FSceneViewport,
    pub duration_ms: f64,
    #[serde(default = "default_nominal_fps")]
    pub nominal_fps: f64,
    pub frames: Vec<FSceneFrameEntry>,
    #[serde(default)]
    pub tracks: FSceneTracks,
    #[serde(default)]
    pub capture_stats: Option<FSceneCaptureStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FSceneTimeline {
    pub schema_version: String,
    #[serde(default)]
    pub pointer_samples: Vec<FScenePointerSample>,
    #[serde(default)]
    pub action_events: Vec<FSceneActionEvent>,
    #[serde(default)]
    pub keystrokes: Vec<FSceneKeystrokeEvent>,
    #[serde(default)]
    pub dom_rects: Vec<FSceneDomSnapshot>,
    #[serde(default)]
    pub narration_cues: Vec<FSceneNarrationCue>,
    #[serde(default)]
    pub captions: HashMap<String, Vec<FSceneCaptionSegment>>,
}

#[derive(Debug, Clone)]
pub struct FSceneBundle {
    pub root_dir: PathBuf,
    pub manifest: FSceneManifest,
    pub timeline: FSceneTimeline,
}

impl FSceneBundle {
    pub fn load(bundle_dir: impl AsRef<Path>) -> Result<Self, CoreError> {
        let root_dir = bundle_dir.as_ref().to_path_buf();
        let manifest_path = root_dir.join("manifest.json");
        let manifest_bytes = fs::read(&manifest_path).map_err(|source| CoreError::Io {
            path: manifest_path.clone(),
            source,
        })?;
        let mut manifest: FSceneManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|source| CoreError::Json {
                path: manifest_path.clone(),
                source,
            })?;

        if manifest.schema_version != FSCENE_SCHEMA_VERSION {
            return Err(CoreError::UnsupportedSchemaVersion(
                manifest.schema_version,
            ));
        }
        if manifest.frames.is_empty() {
            return Err(CoreError::InvalidScene(
                "manifest.frames must contain at least one frame".to_string(),
            ));
        }

        manifest.frames.sort_by(|a, b| {
            a.timestamp_ms
                .total_cmp(&b.timestamp_ms)
                .then_with(|| a.index.cmp(&b.index))
        });

        let timeline_path = root_dir.join(&manifest.tracks.timeline);
        let mut timeline = if timeline_path.exists() {
            let timeline_bytes = fs::read(&timeline_path).map_err(|source| CoreError::Io {
                path: timeline_path.clone(),
                source,
            })?;
            let tl: FSceneTimeline =
                serde_json::from_slice(&timeline_bytes).map_err(|source| CoreError::Json {
                    path: timeline_path.clone(),
                    source,
                })?;
            if tl.schema_version != FSCENE_SCHEMA_VERSION {
                return Err(CoreError::UnsupportedSchemaVersion(tl.schema_version));
            }
            tl
        } else {
            FSceneTimeline {
                schema_version: FSCENE_SCHEMA_VERSION.to_string(),
                pointer_samples: Vec::new(),
                action_events: Vec::new(),
                keystrokes: Vec::new(),
                dom_rects: Vec::new(),
                narration_cues: Vec::new(),
                captions: HashMap::new(),
            }
        };

        timeline
            .pointer_samples
            .sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));
        timeline
            .action_events
            .sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));
        timeline
            .keystrokes
            .sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));
        timeline
            .dom_rects
            .sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));

        Ok(Self {
            root_dir,
            manifest,
            timeline,
        })
    }

    /// Returns the index in `manifest.frames` active at `timestamp_ms` (binary search, hold-last).
    pub fn frame_index_at(&self, timestamp_ms: f64) -> usize {
        let frames = &self.manifest.frames;
        if frames.len() <= 1 || timestamp_ms <= frames[0].timestamp_ms {
            return 0;
        }
        let pos = frames.partition_point(|f| f.timestamp_ms <= timestamp_ms);
        pos.saturating_sub(1).min(frames.len() - 1)
    }

    /// Resolves effective scene duration taking into account `stretch-idle` narration cues.
    pub fn effective_duration_ms(&self) -> f64 {
        let mut max_end = self.manifest.duration_ms;
        if let Some(last) = self.manifest.frames.last() {
            if last.timestamp_ms > max_end {
                max_end = last.timestamp_ms;
            }
        }
        for cue in &self.timeline.narration_cues {
            if matches!(cue.hold_strategy, FSceneHoldStrategy::StretchIdle) {
                if let Some(end_ms) = cue.end_timestamp_ms {
                    if end_ms > max_end {
                        max_end = end_ms;
                    }
                }
            }
        }
        max_end.max(1.0)
    }

    /// Returns the caption list for `preferred_locale`, or the first available locale.
    pub fn captions_for_locale(&self, preferred_locale: Option<&str>) -> &[FSceneCaptionSegment] {
        if let Some(locale) = preferred_locale {
            if let Some(list) = self.timeline.captions.get(locale) {
                return list.as_slice();
            }
        }
        if let Some(list) = self.timeline.captions.get("en-US") {
            return list.as_slice();
        }
        let mut keys: Vec<&String> = self.timeline.captions.keys().collect();
        keys.sort();
        if let Some(first) = keys.first() {
            return self.timeline.captions[*first].as_slice();
        }
        &[]
    }
}

#[derive(Debug, Clone)]
pub struct DecodedFrame {
    pub width: u32,
    pub height: u32,
    /// Unpremultiplied RGBA8 pixels (`width * height * 4`).
    pub rgba: Arc<Vec<u8>>,
}

/// Thread-safe decoded frame cache supporting JPEG, PNG, and WebP source frames.
pub struct FrameDecoder {
    bundle_root: PathBuf,
    entries: Vec<FSceneFrameEntry>,
    cache: Mutex<HashMap<usize, Arc<DecodedFrame>>>,
}

impl FrameDecoder {
    pub fn new(bundle: &FSceneBundle) -> Self {
        Self {
            bundle_root: bundle.root_dir.clone(),
            entries: bundle.manifest.frames.clone(),
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn decode_frame(&self, frame_idx: usize) -> Result<Arc<DecodedFrame>, CoreError> {
        {
            let guard = self.cache.lock().expect("frame cache mutex poisoned");
            if let Some(cached) = guard.get(&frame_idx) {
                return Ok(Arc::clone(cached));
            }
        }

        let entry = self.entries.get(frame_idx).ok_or_else(|| {
            CoreError::InvalidScene(format!("Frame index {frame_idx} out of bounds"))
        })?;
        let full_path = self.bundle_root.join(&entry.path);
        let reader = ImageReader::open(&full_path).map_err(|source| CoreError::Io {
            path: full_path.clone(),
            source,
        })?;
        let reader = reader
            .with_guessed_format()
            .map_err(|source| CoreError::Io {
                path: full_path.clone(),
                source,
            })?;
        let dyn_img = reader.decode().map_err(|e| CoreError::ImageDecode {
            path: full_path.clone(),
            message: e.to_string(),
        })?;
        let rgba_img = dyn_img.to_rgba8();
        let (width, height) = rgba_img.dimensions();
        let decoded = Arc::new(DecodedFrame {
            width,
            height,
            rgba: Arc::new(rgba_img.into_raw()),
        });

        let mut guard = self.cache.lock().expect("frame cache mutex poisoned");
        let entry_ref = guard
            .entry(frame_idx)
            .or_insert_with(|| Arc::clone(&decoded));
        Ok(Arc::clone(entry_ref))
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }
}
