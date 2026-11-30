import type {
  BrandKit,
  FSceneHoldStrategy,
  FSceneTimeline,
  FSceneWordTiming,
} from "@astrake/recorder-shared";

export type RenderAspect = "16:9" | "9:16" | "1:1" | `${number}x${number}`;

export type OutputFormat = "mp4-h264" | "mp4-av1" | "mp4-auto" | "gif" | "webp";

export type IdleHoldMotionMode = "none" | "subtle" | "ken-burns";

export interface ProbeEncodersOptions {
  ffmpegPath?: string;
}

export interface ProbedEncoder {
  name: string;
  codec: "h264" | "av1";
  tier: "hardware" | "lgplSoftware";
  listedByFfmpeg: boolean;
  functional: boolean;
  detail?: string;
}

export interface EncoderProbeResult {
  ffmpegPath: string;
  ffprobePath: string;
  encoders: ProbedEncoder[];
  selectedH264?: string;
  selectedAv1?: string;
  supportsGif: boolean;
  supportsWebp: boolean;
}

export interface VerifyMediaOptions {
  path: string;
  expectedWidth?: number;
  expectedHeight?: number;
  minDurationSec?: number;
  expectedCodec?: string;
  requireYuv420p?: boolean;
  ffmpegPath?: string;
}

export interface MediaVerification {
  path: string;
  codecName: string;
  pixFmt: string;
  width: number;
  height: number;
  durationSec: number;
  byteSize: number;
  passed: boolean;
}

export interface SpringCameraOptions {
  stiffness?: number;
  damping?: number;
  mass?: number;
  maxZoom?: number;
}

export interface RenderSceneOptions {
  sceneDir: string;
  outputPath: string;
  aspect?: RenderAspect;
  width?: number;
  height?: number;
  format?: OutputFormat;
  fps?: number;
  brandKit?: Partial<BrandKit> | BrandKit;
  brandKitJson?: string;
  spring?: SpringCameraOptions;
  enableCameraZoom?: boolean;
  idleHoldMotion?: IdleHoldMotionMode;
  captionLocale?: string;
  ffmpegPath?: string;
  preferredEncoder?: string;
  verify?: boolean;
  audioPath?: string;
}

export interface MultiAspectOutputSpec {
  aspect: RenderAspect;
  outputPath: string;
  format?: OutputFormat;
  audioPath?: string;
}

export interface RenderMultiAspectOptions {
  sceneDir: string;
  outputs: MultiAspectOutputSpec[];
  fps?: number;
  brandKit?: Partial<BrandKit> | BrandKit;
  brandKitJson?: string;
  spring?: SpringCameraOptions;
  enableCameraZoom?: boolean;
  idleHoldMotion?: IdleHoldMotionMode;
  captionLocale?: string;
  ffmpegPath?: string;
  preferredEncoder?: string;
  verify?: boolean;
  audioPath?: string;
}

export interface RenderResult {
  aspect: string;
  outputPath: string;
  format: OutputFormat;
  encoderUsed: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  durationMs: number;
  verification?: MediaVerification;
}

export interface MultiAspectRenderResult {
  results: RenderResult[];
  totalDurationMs: number;
}

export interface SynthesizeSpeechOptions {
  text: string;
  locale?: string;
  voice?: string;
  speed?: number;
  outputPath?: string;
  modelsDir?: string;
  modelPath?: string;
  voicesPath?: string;
  tokenizerPath?: string;
  ortDylibPath?: string;
  allowFallback?: boolean;
  pronunciationOverrides?: Record<string, string>;
}

export interface SynthesizeIndicSpeechOptions {
  text: string;
  speakerId?: number;
  emotionId?: number;
  speed?: number;
  outputPath?: string;
  modelsDir?: string;
  modelPath?: string;
  tokensPath?: string;
  ortDylibPath?: string;
  allowFallback?: boolean;
}

export interface SynthesizeSpeechResult {
  wavBytes: Uint8Array;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  outputPath?: string;
  usedOnnx: boolean;
  fallbackReason?: string;
  wordTimings: FSceneWordTiming[];
}

export interface AlignCaptionsOptions {
  audioPath?: string;
  wavBytes?: Uint8Array;
  referenceText: string;
  locale?: string;
  modelsDir?: string;
  encoderModelPath?: string;
  decoderModelPath?: string;
  tokenizerPath?: string;
  ortDylibPath?: string;
  allowFallback?: boolean;
}

export interface AlignCaptionsResult {
  text: string;
  durationMs: number;
  words: FSceneWordTiming[];
  usedOnnx: boolean;
  fallbackReason?: string;
}

export interface MixNarrationCueInput {
  id: string;
  startMs: number;
  audioPath?: string;
  wavBytes?: Uint8Array;
  gainDb?: number;
  ducksBgm?: boolean;
  role?: "speech" | "sfx" | "app" | string;
}

export interface MixAudioTrackOptions {
  cues: MixNarrationCueInput[];
  bgmPath?: string;
  bgmWavBytes?: Uint8Array;
  outputPath: string;
  targetSampleRateHz?: number;
  targetChannels?: number;
  targetLufs?: number;
  bgmBaseGainDb?: number;
  bgmDuckDb?: number;
  truePeakCeilingDb?: number;
  minDurationMs?: number;
}

export interface SpeechWindow {
  id: string;
  startMs: number;
  endMs: number;
}

export interface MixAudioTrackResult {
  outputPath: string;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  integratedLufs: number;
  peakDbfs: number;
  truePeakDbfs: number;
  speechWindows: SpeechWindow[];
}

export interface PlanIdleHoldStretchOptions {
  sceneDir?: string;
  timeline?: FSceneTimeline;
  timelineJson?: string;
  originalDurationMs?: number;
  fps?: number;
  locale: string;
  cueDurationsMs: Record<string, number>;
  applyToTimelineOutPath?: string;
}

export interface TimelineSegment {
  kind: "playback" | "idle-hold";
  sourceStartMs: number;
  sourceEndMs: number;
  outputStartMs: number;
  outputEndMs: number;
  holdCueId?: string;
  holdFrames: number;
}

export interface RemappedNarrationCue {
  id: string;
  originalStartMs: number;
  originalEndMs: number;
  outputStartMs: number;
  outputEndMs: number;
  audioDurationMs: number;
  addedIdleMs: number;
  addedIdleFrames: number;
  overflowMs: number;
  strategy: FSceneHoldStrategy;
}

export interface RemappedActionTimestamp {
  id: string;
  originalTimestampMs: number;
  outputTimestampMs: number;
  outputEndTimestampMs?: number;
}

export interface TimeStretchPlan {
  locale: string;
  fps: number;
  originalDurationMs: number;
  stretchedDurationMs: number;
  totalAddedIdleMs: number;
  totalAddedIdleFrames: number;
  segments: TimelineSegment[];
  remappedCues: RemappedNarrationCue[];
  remappedActions: RemappedActionTimestamp[];
  warnings: string[];
  stretchedTimelineJson: string;
  stretchedTimeline: FSceneTimeline;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowInfo {
  id: number;
  title: string;
  className?: string;
  processId: number;
  bounds: WindowRect;
  visible: boolean;
  minimized: boolean;
  backend: string;
}

export interface CaptureWindowFrameOptions {
  windowId?: number;
  windowTitle?: string;
  format?: "rgba" | "png" | "webp" | "jpeg";
  jpegQuality?: number;
  includeCursor?: boolean;
  outputPath?: string;
}

export interface CaptureWindowFrameResult {
  window: WindowInfo;
  width: number;
  height: number;
  format: string;
  timestampMs: number;
  data: Uint8Array;
  outputPath?: string;
}

export type SfxKind = "click" | "pop" | "tick" | "whoosh" | "zoom" | "impact" | "chime" | "riser";

export type AmbientMood = "clean" | "warm" | "pulse" | "minimal";

export interface SfxCueInput {
  kind: SfxKind | string;
  startMs: number;
  gain?: number;
  pan?: number;
  durationMs?: number;
}

export interface SynthesizeSfxTrackOptions {
  cues: SfxCueInput[];
  totalDurationMs: number;
  sampleRateHz?: number;
  outputPath?: string;
}

export interface SynthesizeAmbientBedOptions {
  mood?: AmbientMood | string;
  durationMs: number;
  sampleRateHz?: number;
  seed?: number;
  outputPath?: string;
}

export interface SynthesizeAudioTrackResult {
  wavBytes: Uint8Array;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  outputPath?: string;
}

export interface RawNativeAddon {
  getNativeVersion(): string;
  probeEncoders(options?: ProbeEncodersOptions): Promise<EncoderProbeResult>;
  verifyMedia(options: VerifyMediaOptions): Promise<MediaVerification>;
  renderScene(options: {
    sceneDir: string;
    outputPath: string;
    aspect?: string;
    width?: number;
    height?: number;
    format?: string;
    fps?: number;
    brandKitJson?: string;
    springStiffness?: number;
    springDamping?: number;
    springMass?: number;
    maxZoom?: number;
    enableCameraZoom?: boolean;
    idleHoldMotion?: IdleHoldMotionMode;
    captionLocale?: string;
    ffmpegPath?: string;
    preferredEncoder?: string;
    verify?: boolean;
    audioPath?: string;
  }): Promise<RenderResult>;
  renderMultiAspect(options: {
    sceneDir: string;
    outputs: Array<{ aspect: string; outputPath: string; format?: string; audioPath?: string }>;
    fps?: number;
    brandKitJson?: string;
    springStiffness?: number;
    springDamping?: number;
    springMass?: number;
    maxZoom?: number;
    enableCameraZoom?: boolean;
    idleHoldMotion?: IdleHoldMotionMode;
    captionLocale?: string;
    ffmpegPath?: string;
    preferredEncoder?: string;
    verify?: boolean;
    audioPath?: string;
  }): Promise<MultiAspectRenderResult>;
  synthesizeSpeech(options: SynthesizeSpeechOptions): Promise<SynthesizeSpeechResult>;
  synthesizeIndicSpeech(options: SynthesizeIndicSpeechOptions): Promise<SynthesizeSpeechResult>;
  alignCaptions(options: {
    audioPath?: string;
    wavBytes?: Buffer;
    referenceText: string;
    locale?: string;
    modelsDir?: string;
    encoderModelPath?: string;
    decoderModelPath?: string;
    tokenizerPath?: string;
    ortDylibPath?: string;
    allowFallback?: boolean;
  }): Promise<AlignCaptionsResult>;
  mixAudioTrack(options: {
    cues: Array<{
      id: string;
      startMs: number;
      audioPath?: string;
      wavBytes?: Buffer;
      gainDb?: number;
      ducksBgm?: boolean;
      role?: string;
    }>;
    bgmPath?: string;
    bgmWavBytes?: Buffer;
    outputPath: string;
    targetSampleRateHz?: number;
    targetChannels?: number;
    targetLufs?: number;
    bgmBaseGainDb?: number;
    bgmDuckDb?: number;
    truePeakCeilingDb?: number;
    minDurationMs?: number;
  }): Promise<MixAudioTrackResult>;
  planIdleHoldStretch(options: {
    sceneDir?: string;
    timelineJson?: string;
    originalDurationMs?: number;
    fps?: number;
    locale: string;
    cueDurationsMs: Record<string, number>;
    applyToTimelineOutPath?: string;
  }): Promise<Omit<TimeStretchPlan, "stretchedTimeline">>;
  listCapturableWindows(): Promise<WindowInfo[]>;
  captureWindowFrame(options?: CaptureWindowFrameOptions): Promise<CaptureWindowFrameResult>;
  synthesizeSfxTrack(options: SynthesizeSfxTrackOptions): Promise<SynthesizeAudioTrackResult>;
  synthesizeAmbientBed(options: SynthesizeAmbientBedOptions): Promise<SynthesizeAudioTrackResult>;
}
