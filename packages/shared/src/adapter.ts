import type {
  DomRect,
  FSceneActionEvent,
  FSceneCaptureStats,
  FSceneFrameEntry,
  FScenePointerSample,
  FSceneTargetKind,
  FSceneViewport,
} from "./fscene.js";

export interface PacingPauseMap {
  intro: number;
  field: number;
  select: number;
  click: number;
  modal: number;
  submit: number;
  page: number;
  scroll: number;
  inspect: number;
  closing: number;
}

export interface PacingRule {
  id: string;
  actionTypes: FSceneActionEvent["type"][];
  selectorPattern?: RegExp | string;
  pauseMs: number;
  paceOverride?: boolean;
}

export interface PacingProfile {
  name: string;
  typingAvgMs: number;
  typingMinMs: number;
  typingMaxMs: number;
  pinAvgMs: number;
  pinMinMs: number;
  pinMaxMs: number;
  mouseSpeedPxPerSec: number;
  mouseMinMs: number;
  mouseMaxMs: number;
  mouseStepMs: number;
  preClickBeatMs: number;
  pause: PacingPauseMap;
  rules?: PacingRule[];
}

export type PacingPresetName = "calm" | "snappy" | "exact";

export const DEFAULT_CALM_TRAINING_PACING: PacingProfile = {
  name: "calm-training",
  typingAvgMs: 95,
  typingMinMs: 78,
  typingMaxMs: 118,
  pinAvgMs: 135,
  pinMinMs: 115,
  pinMaxMs: 155,
  mouseSpeedPxPerSec: 520,
  mouseMinMs: 240,
  mouseMaxMs: 1200,
  mouseStepMs: 24,
  preClickBeatMs: 150,
  pause: {
    intro: 1200,
    field: 750,
    select: 800,
    click: 900,
    modal: 1650,
    submit: 1850,
    page: 1800,
    scroll: 900,
    inspect: 1600,
    closing: 2000,
  },
};

export const SNAPPY_PACING_PROFILE: PacingProfile = {
  name: "snappy",
  typingAvgMs: 55,
  typingMinMs: 42,
  typingMaxMs: 72,
  pinAvgMs: 85,
  pinMinMs: 65,
  pinMaxMs: 105,
  mouseSpeedPxPerSec: 820,
  mouseMinMs: 140,
  mouseMaxMs: 650,
  mouseStepMs: 20,
  preClickBeatMs: 75,
  pause: {
    intro: 450,
    field: 320,
    select: 380,
    click: 400,
    modal: 650,
    submit: 750,
    page: 700,
    scroll: 320,
    inspect: 650,
    closing: 500,
  },
};

export const EXACT_PACING_PROFILE: PacingProfile = {
  name: "exact",
  typingAvgMs: 48,
  typingMinMs: 36,
  typingMaxMs: 64,
  pinAvgMs: 75,
  pinMinMs: 55,
  pinMaxMs: 95,
  mouseSpeedPxPerSec: 900,
  mouseMinMs: 110,
  mouseMaxMs: 550,
  mouseStepMs: 18,
  preClickBeatMs: 60,
  pause: {
    intro: 0,
    field: 0,
    select: 0,
    click: 0,
    modal: 0,
    submit: 0,
    page: 0,
    scroll: 0,
    inspect: 0,
    closing: 0,
  },
};

export interface UiFrameworkPreset {
  name: string;
  waitForReadySelectors?: string[];
  busyIndicatorSelectors?: string[];
  pointerIgnoreSelectors?: string[];
  dialogSelectors?: string[];
  suppressSseEvents?: string[];
}

export interface LifecycleHookContext {
  sessionId: string;
  targetKind: FSceneTargetKind;
  outputDir: string;
  metadata?: Record<string, unknown>;
}

export interface LifecyclePlugin {
  readonly name: string;
  beforeCapture?(context: LifecycleHookContext): Promise<void> | void;
  afterCapture?(context: LifecycleHookContext): Promise<void> | void;
  beforeRender?(context: LifecycleHookContext): Promise<void> | void;
  afterRender?(context: LifecycleHookContext): Promise<void> | void;
  onError?(error: unknown, context: LifecycleHookContext): Promise<void> | void;
}

export interface CapturedFramePayload {
  frameBuffer: Uint8Array;
  timestampMs: number;
  format: FSceneFrameEntry["format"];
  width: number;
  height: number;
  monotonicSeq?: number;
}

export interface CaptureTelemetrySample {
  pointer?: FScenePointerSample;
  action?: FSceneActionEvent;
  targetRect?: DomRect;
}

export type CaptureFrameCallback = (frame: CapturedFramePayload) => Promise<void> | void;
export type CaptureTelemetryCallback = (sample: CaptureTelemetrySample) => Promise<void> | void;

export interface CaptureSessionConfig {
  sessionId: string;
  outputDir: string;
  viewport: FSceneViewport;
  fps?: number;
  pacing?: PacingProfile;
  uiPreset?: UiFrameworkPreset;
  onFrame: CaptureFrameCallback;
  onTelemetry?: CaptureTelemetryCallback;
}

export interface CaptureAdapter {
  readonly id: string;
  readonly targetKind: FSceneTargetKind;
  start(config: CaptureSessionConfig): Promise<void>;
  stop(): Promise<FSceneCaptureStats>;
  recordAction?(event: FSceneActionEvent): Promise<void> | void;
  getStats?(): FSceneCaptureStats;
}
