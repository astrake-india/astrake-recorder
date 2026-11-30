import { z } from "zod";

export const FSCENE_SCHEMA_VERSION = "1.0.0" as const;

export const DomRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type DomRect = z.infer<typeof DomRectSchema>;

export const A11yNodeInfoSchema = z.object({
  role: z.string().optional(),
  name: z.string().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  value: z.string().optional(),
});
export type A11yNodeInfo = z.infer<typeof A11yNodeInfoSchema>;

export const FSceneFrameFormatSchema = z.enum(["jpeg", "webp", "png"]);
export type FSceneFrameFormat = z.infer<typeof FSceneFrameFormatSchema>;

export const FSceneFrameEntrySchema = z.object({
  index: z.number().int().nonnegative(),
  timestampMs: z.number().nonnegative(),
  path: z.string().min(1),
  format: FSceneFrameFormatSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byteSize: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  monotonicSeq: z.number().int().nonnegative().optional(),
});
export type FSceneFrameEntry = z.infer<typeof FSceneFrameEntrySchema>;

export const FScenePointerStateSchema = z.enum([
  "idle",
  "move",
  "hover",
  "down",
  "up",
  "drag",
  "text",
  "pointer",
]);
export type FScenePointerState = z.infer<typeof FScenePointerStateSchema>;

export const FSceneMouseButtonSchema = z.enum(["none", "left", "right", "middle"]);
export type FSceneMouseButton = z.infer<typeof FSceneMouseButtonSchema>;

export const FScenePointerSampleSchema = z.object({
  timestampMs: z.number().nonnegative(),
  x: z.number(),
  y: z.number(),
  state: FScenePointerStateSchema.default("move"),
  button: FSceneMouseButtonSchema.optional(),
  targetRect: DomRectSchema.optional(),
});
export type FScenePointerSample = z.infer<typeof FScenePointerSampleSchema>;

export const FSceneActionTypeSchema = z.enum([
  "click",
  "dblclick",
  "rightClick",
  "hover",
  "type",
  "clear",
  "pinInput",
  "select",
  "autocomplete",
  "press",
  "scroll",
  "drag",
  "upload",
  "navigate",
  "tap",
  "swipe",
  "wait",
  "assert",
  "chapter",
  "custom",
]);
export type FSceneActionType = z.infer<typeof FSceneActionTypeSchema>;

export const FSceneActionEventSchema = z.object({
  id: z.string().min(1),
  timestampMs: z.number().nonnegative(),
  endTimestampMs: z.number().nonnegative().optional(),
  type: FSceneActionTypeSchema,
  selector: z.string().optional(),
  label: z.string().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  url: z.string().optional(),
  rect: DomRectSchema.optional(),
  a11y: A11yNodeInfoSchema.optional(),
  paceHint: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type FSceneActionEvent = z.infer<typeof FSceneActionEventSchema>;

export const FSceneKeystrokeEventSchema = z.object({
  timestampMs: z.number().nonnegative(),
  key: z.string().min(1),
  code: z.string().optional(),
  text: z.string().optional(),
  masked: z.boolean().default(false),
  targetRect: DomRectSchema.optional(),
});
export type FSceneKeystrokeEvent = z.infer<typeof FSceneKeystrokeEventSchema>;

export const FSceneDomSnapshotSchema = z.object({
  timestampMs: z.number().nonnegative(),
  selector: z.string().optional(),
  rect: DomRectSchema,
  a11y: A11yNodeInfoSchema.optional(),
});
export type FSceneDomSnapshot = z.infer<typeof FSceneDomSnapshotSchema>;

export const FSceneHoldStrategySchema = z.enum(["stretch-idle", "trim", "overlap-warn"]);
export type FSceneHoldStrategy = z.infer<typeof FSceneHoldStrategySchema>;

export const FSceneNarrationCueSchema = z.object({
  id: z.string().min(1),
  timestampMs: z.number().nonnegative(),
  endTimestampMs: z.number().nonnegative().optional(),
  text: z.string().min(1),
  locale: z.string().optional(),
  voice: z.string().optional(),
  actionEventId: z.string().optional(),
  holdStrategy: FSceneHoldStrategySchema.default("stretch-idle"),
});
export type FSceneNarrationCue = z.infer<typeof FSceneNarrationCueSchema>;

export const FSceneWordTimingSchema = z.object({
  word: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  confidence: z.number().min(0).max(1).optional(),
});
export type FSceneWordTiming = z.infer<typeof FSceneWordTimingSchema>;

export const FSceneCaptionSegmentSchema = z.object({
  id: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  words: z.array(FSceneWordTimingSchema).optional(),
  speaker: z.string().optional(),
  speakerColor: z.string().optional(),
});
export type FSceneCaptionSegment = z.infer<typeof FSceneCaptionSegmentSchema>;

export const FSceneAudioTrackSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["narration", "bgm", "sfx", "system"]),
  locale: z.string().optional(),
  path: z.string().min(1),
  format: z.enum(["wav", "opus", "mp3", "aac"]),
  sampleRateHz: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  durationMs: z.number().nonnegative().optional(),
  startMs: z.number().nonnegative().optional(),
  lufs: z.number().optional(),
});
export type FSceneAudioTrack = z.infer<typeof FSceneAudioTrackSchema>;

export const FSceneCaptionTrackSchema = z.object({
  locale: z.string().min(1),
  jsonPath: z.string().optional(),
  vttPath: z.string().optional(),
  srtPath: z.string().optional(),
});
export type FSceneCaptionTrack = z.infer<typeof FSceneCaptionTrackSchema>;

export const FSceneCaptureStatsSchema = z.object({
  receivedFrames: z.number().int().nonnegative(),
  emittedFrames: z.number().int().nonnegative(),
  reorderedFrames: z.number().int().nonnegative(),
  droppedOutOfOrderFrames: z.number().int().nonnegative(),
});
export type FSceneCaptureStats = z.infer<typeof FSceneCaptureStatsSchema>;

export const FSceneTargetKindSchema = z.enum([
  "web",
  "trace-zip",
  "electron",
  "tauri",
  "android",
  "ios",
  "os-window",
]);
export type FSceneTargetKind = z.infer<typeof FSceneTargetKindSchema>;

export const FSceneTargetSchema = z.object({
  kind: FSceneTargetKindSchema,
  title: z.string().optional(),
  url: z.string().optional(),
  appId: z.string().optional(),
  platform: z.string().optional(),
  userAgent: z.string().optional(),
});
export type FSceneTarget = z.infer<typeof FSceneTargetSchema>;

export const FSceneViewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  deviceScaleFactor: z.number().positive().default(1),
});
export type FSceneViewport = z.infer<typeof FSceneViewportSchema>;

export const FSceneManifestSchema = z.object({
  schemaVersion: z.literal(FSCENE_SCHEMA_VERSION),
  producerVersion: z.string().min(1),
  sessionId: z.string().min(1),
  createdAt: z.string().datetime({ offset: true }),
  target: FSceneTargetSchema,
  viewport: FSceneViewportSchema,
  durationMs: z.number().nonnegative(),
  nominalFps: z.number().positive().default(60),
  frames: z.array(FSceneFrameEntrySchema),
  tracks: z.object({
    timeline: z.string().min(1).default("timeline.json"),
    audio: z.array(FSceneAudioTrackSchema).default([]),
    captions: z.array(FSceneCaptionTrackSchema).default([]),
  }),
  captureStats: FSceneCaptureStatsSchema.optional(),
});
export type FSceneManifest = z.infer<typeof FSceneManifestSchema>;

export const FSceneTimelineSchema = z.object({
  schemaVersion: z.literal(FSCENE_SCHEMA_VERSION),
  pointerSamples: z.array(FScenePointerSampleSchema).default([]),
  actionEvents: z.array(FSceneActionEventSchema).default([]),
  keystrokes: z.array(FSceneKeystrokeEventSchema).default([]),
  domRects: z.array(FSceneDomSnapshotSchema).default([]),
  narrationCues: z.array(FSceneNarrationCueSchema).default([]),
  captions: z.record(z.string(), z.array(FSceneCaptionSegmentSchema)).default({}),
});
export type FSceneTimeline = z.infer<typeof FSceneTimelineSchema>;

export const FSceneBundleSchema = z.object({
  manifest: FSceneManifestSchema,
  timeline: FSceneTimelineSchema,
});
export type FSceneBundle = z.infer<typeof FSceneBundleSchema>;

export function parseFSceneManifest(input: unknown): FSceneManifest {
  return FSceneManifestSchema.parse(input);
}

export function parseFSceneTimeline(input: unknown): FSceneTimeline {
  return FSceneTimelineSchema.parse(input);
}
