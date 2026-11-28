import type { WebRecorderDiagnostics } from "@astrake/recorder-capture-web";
import type {
  DomRect,
  FSceneActionEvent,
  FSceneActionType,
  FSceneCaptureStats,
  FSceneFrameFormat,
  FSceneManifest,
  FSceneTimeline,
} from "@astrake/recorder-shared";
import type { Page } from "playwright";

export interface PlaywrightTraceImportOptions {
  /** Session identifier for the generated `.fscene` bundle. */
  sessionId?: string;
  /** Title recorded in `manifest.target.title`. */
  title?: string;
  /** Target URL override if not discovered from the trace. */
  url?: string;
  /** Nominal output/telemetry sampling cadence in Hz (default `60`). */
  nominalFps?: number;
  /** Minimum idle gap in milliseconds before dead-gap compression activates (default `600`). */
  idleThresholdMs?: number;
  /** Speedup factor applied to idle CI wait gaps, typically `4` to `8` (default `6`). */
  deadGapSpeedup?: number;
  /** Minimum duration in milliseconds preserved after compressing an idle gap (default `120`). */
  minCollapsedGapMs?: number;
  /** Default viewport fallback if the trace does not specify one (default `1280x720`). */
  defaultViewport?: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
  };
  /** Whether to compute SHA-256 checksums for emitted frame files (default `true`). */
  computeSha256?: boolean;
}

export interface PlaywrightTraceImportResult {
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  manifest: FSceneManifest;
  timeline: FSceneTimeline;
  stats: {
    originalDurationMs: number;
    compressedDurationMs: number;
    collapsedGapCount: number;
    importedActions: number;
    importedFrames: number;
    synthesizedPointerSamples: number;
  };
}

export interface WithStudioCaptureOptions {
  /** Directory where `.fscene` bundle folders are created (or direct bundle path if `bundleDir` is set). */
  outputDir: string;
  /** Folder name under `outputDir` (defaults to generated session id). */
  filename?: string;
  /** Explicit `.fscene` bundle directory path (overrides `outputDir`/`filename`). */
  bundleDir?: string;
  /** Session id override. */
  sessionId?: string;
  /** Target title override. */
  title?: string;
  /** Frame capture format (`"webp"` or `"jpeg"`, default `"webp"`). */
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  /** Frame encoding quality 1-100 (default `90`). */
  quality?: number;
  /** Nominal FPS metadata (default `60`). */
  fps?: number;
  /** CDP reorder buffer max frames in flight (default `3`). */
  maxFramesInFlight?: number;
  /** CDP reorder buffer holdout window in ms (default `180`). */
  holdoutMs?: number;
  /** Throw on uncaught pageerror, console.error, or same-origin HTTP >=400 (default `false`). */
  strict?: boolean;
  /** Console error substrings permitted under `strict: true`. */
  allowedConsoleErrors?: string[];
  /** HTTP error substrings permitted under `strict: true`. */
  allowedHttpErrors?: string[];
  /** Fallback viewport if `page.viewportSize()` returns `null`. */
  fallbackViewport?: { width: number; height: number; deviceScaleFactor?: number };
}

export interface StudioCaptureResult {
  sessionId: string;
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  manifest: FSceneManifest;
  timeline: FSceneTimeline;
  diagnostics: WebRecorderDiagnostics;
  captureStats: FSceneCaptureStats;
}

export interface StudioCaptureSession {
  readonly sessionId: string;
  readonly bundleDir: string;
  readonly page: Page;
  /** Record a semantic chapter marker at the current capture timestamp. */
  markChapter(label: string): FSceneActionEvent;
  /** Record a custom semantic action at the current capture timestamp. */
  recordAction(event: {
    type: FSceneActionType;
    selector?: string;
    label?: string;
    value?: string;
    rect?: DomRect;
    metadata?: Record<string, unknown>;
  }): FSceneActionEvent;
  /** Flush telemetry, stop CDP capture, and write the `.fscene` v1 bundle. */
  stop(): Promise<StudioCaptureResult>;
  /** Abort capture without finalizing the bundle. */
  abort(): Promise<void>;
}
