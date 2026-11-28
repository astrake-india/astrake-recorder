import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  type DomRect,
  FSCENE_SCHEMA_VERSION,
  type FSceneActionEvent,
  type FSceneBundle,
  type FSceneCaptureStats,
  type FSceneDomSnapshot,
  type FSceneFrameEntry,
  type FSceneFrameFormat,
  type FSceneKeystrokeEvent,
  type FSceneManifest,
  type FSceneMouseButton,
  type FSceneNarrationCue,
  type FScenePointerSample,
  type FScenePointerState,
  type FSceneTarget,
  type FSceneTimeline,
  type FSceneViewport,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";

const FRAME_STEP_60HZ_MS = 1000 / 60;

export class DesktopTelemetryCollector {
  private readonly pointerSamples: FScenePointerSample[] = [];
  private readonly actionEvents: FSceneActionEvent[] = [];
  private readonly keystrokes: FSceneKeystrokeEvent[] = [];
  private readonly domRects: FSceneDomSnapshot[] = [];
  private readonly narrationCues: FSceneNarrationCue[] = [];
  private lastX = 0;
  private lastY = 0;
  private actionSeq = 0;

  constructor(private readonly startedAtMs: number) {}

  elapsedMs(wallNowMs = Date.now()): number {
    return Math.max(0, Math.round(wallNowMs - this.startedAtMs));
  }

  nextActionId(prefix = "act"): string {
    this.actionSeq += 1;
    return `${prefix}_${this.actionSeq}`;
  }

  getLastPointer(): { x: number; y: number } {
    return { x: this.lastX, y: this.lastY };
  }

  /**
   * Emits 60Hz (~16.67ms) interpolated pointer samples between the previous cursor position and `(toX, toY)`.
   */
  recordPointerMoveTo(
    toX: number,
    toY: number,
    durationMs = 180,
    endTimestampMs = this.elapsedMs(),
    targetRect?: DomRect,
  ): void {
    const startX = this.lastX;
    const startY = this.lastY;
    const steps = Math.max(1, Math.round(durationMs / FRAME_STEP_60HZ_MS));
    const startTs = Math.max(0, endTimestampMs - steps * FRAME_STEP_60HZ_MS);

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      // Smoothstep easing for natural cursor motion
      const ease = t * t * (3 - 2 * t);
      const x = Math.round((startX + (toX - startX) * ease) * 100) / 100;
      const y = Math.round((startY + (toY - startY) * ease) * 100) / 100;
      const timestampMs = Math.round((startTs + i * FRAME_STEP_60HZ_MS) * 100) / 100;
      this.pointerSamples.push({
        timestampMs,
        x,
        y,
        state: i === steps && targetRect ? "hover" : "move",
        button: "none",
        targetRect: i === steps ? targetRect : undefined,
      });
    }

    this.lastX = toX;
    this.lastY = toY;
  }

  recordPointerState(params: {
    timestampMs?: number;
    x: number;
    y: number;
    state: FScenePointerState;
    button?: FSceneMouseButton;
    targetRect?: DomRect;
  }): void {
    this.lastX = params.x;
    this.lastY = params.y;
    this.pointerSamples.push({
      timestampMs: params.timestampMs ?? this.elapsedMs(),
      x: params.x,
      y: params.y,
      state: params.state,
      button: params.button ?? "none",
      targetRect: params.targetRect,
    });
  }

  recordAction(event: FSceneActionEvent): void {
    this.actionEvents.push(event);
    if (event.rect) {
      this.domRects.push({
        timestampMs: event.timestampMs,
        selector: event.selector,
        rect: event.rect,
        a11y: event.a11y,
      });
    }
  }

  recordKeystroke(event: FSceneKeystrokeEvent): void {
    this.keystrokes.push(event);
  }

  recordDomSnapshot(snapshot: FSceneDomSnapshot): void {
    this.domRects.push(snapshot);
  }

  recordNarrationCue(cue: FSceneNarrationCue): void {
    this.narrationCues.push(cue);
  }

  toTimeline(): FSceneTimeline {
    const sortedPointer = [...this.pointerSamples].sort((a, b) => a.timestampMs - b.timestampMs);
    const sortedActions = [...this.actionEvents].sort((a, b) => a.timestampMs - b.timestampMs);
    const sortedKeys = [...this.keystrokes].sort((a, b) => a.timestampMs - b.timestampMs);
    const sortedRects = [...this.domRects].sort((a, b) => a.timestampMs - b.timestampMs);

    return parseFSceneTimeline({
      schemaVersion: FSCENE_SCHEMA_VERSION,
      pointerSamples: sortedPointer,
      actionEvents: sortedActions,
      keystrokes: sortedKeys,
      domRects: sortedRects,
      narrationCues: this.narrationCues,
      captions: {},
    });
  }
}

export function frameExtensionForFormat(format: FSceneFrameFormat): string {
  if (format === "jpeg") return "jpg";
  return format;
}

export function computeFrameSha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function writeFSceneBundle(params: {
  bundleDir: string;
  sessionId: string;
  target: FSceneTarget;
  viewport: FSceneViewport;
  durationMs: number;
  nominalFps: number;
  frames: FSceneFrameEntry[];
  timeline: FSceneTimeline;
  captureStats: FSceneCaptureStats;
}): Promise<{
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  bundle: FSceneBundle;
}> {
  await fs.mkdir(path.join(params.bundleDir, "frames"), { recursive: true });

  const validatedTimeline = parseFSceneTimeline(params.timeline);
  const validatedManifest: FSceneManifest = parseFSceneManifest({
    schemaVersion: FSCENE_SCHEMA_VERSION,
    producerVersion: PRODUCT_VERSION,
    sessionId: params.sessionId,
    createdAt: new Date().toISOString(),
    target: params.target,
    viewport: params.viewport,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    nominalFps: params.nominalFps,
    frames: params.frames,
    tracks: {
      timeline: "timeline.json",
      audio: [],
      captions: [],
    },
    captureStats: params.captureStats,
  });

  const timelinePath = path.join(params.bundleDir, "timeline.json");
  const manifestPath = path.join(params.bundleDir, "manifest.json");

  await fs.writeFile(timelinePath, JSON.stringify(validatedTimeline, null, 2), "utf8");
  await fs.writeFile(manifestPath, JSON.stringify(validatedManifest, null, 2), "utf8");

  return {
    bundleDir: params.bundleDir,
    manifestPath,
    timelinePath,
    bundle: {
      manifest: validatedManifest,
      timeline: validatedTimeline,
    },
  };
}
