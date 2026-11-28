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

export interface BufferedMobileFrameInput {
  sortKey: number;
  timestampMs: number;
  data: Uint8Array;
  width: number;
  height: number;
  format: FSceneFrameFormat;
  arrivedAtMs?: number;
}

export interface EmittedMobileFrame {
  index: number;
  monotonicSeq: number;
  timestampMs: number;
  sortKey: number;
  data: Uint8Array;
  width: number;
  height: number;
  format: FSceneFrameFormat;
}

interface InternalBufferedMobileFrame extends BufferedMobileFrameInput {
  arrivedAtMs: number;
}

export class MobileFrameReorderBuffer {
  private readonly maxFramesInFlight: number;
  private readonly holdoutMs: number;
  private readonly onEmit: (frame: EmittedMobileFrame) => void;
  private readonly buffer: InternalBufferedMobileFrame[] = [];

  private lastEmittedSortKey = Number.NEGATIVE_INFINITY;
  private lastEmittedTsMs = -1;
  private lastEmittedData: Uint8Array | null = null;
  private lastEmittedFormat: FSceneFrameFormat = "png";
  private nextIndex = 0;
  private nextMonotonicSeq = 0;

  private receivedFrames = 0;
  private emittedFrames = 0;
  private reorderedFrames = 0;
  private droppedOutOfOrderFrames = 0;

  constructor(options: {
    maxFramesInFlight?: number;
    holdoutMs?: number;
    onEmit: (frame: EmittedMobileFrame) => void;
  }) {
    this.maxFramesInFlight = options.maxFramesInFlight ?? 3;
    this.holdoutMs = options.holdoutMs ?? 150;
    this.onEmit = options.onEmit;
  }

  seedFrame0(
    data: Uint8Array,
    width: number,
    height: number,
    format: FSceneFrameFormat = "png",
  ): EmittedMobileFrame {
    const frame: EmittedMobileFrame = {
      index: this.nextIndex++,
      monotonicSeq: this.nextMonotonicSeq++,
      timestampMs: 0,
      sortKey: Number.NEGATIVE_INFINITY,
      data,
      width,
      height,
      format,
    };
    this.lastEmittedTsMs = 0;
    this.lastEmittedData = data;
    this.lastEmittedFormat = format;
    this.emittedFrames++;
    this.onEmit(frame);
    return frame;
  }

  push(input: BufferedMobileFrameInput): void {
    this.receivedFrames++;
    const entry: InternalBufferedMobileFrame = {
      ...input,
      arrivedAtMs: input.arrivedAtMs ?? Date.now(),
    };
    let insertIdx = this.buffer.length;
    while (
      insertIdx > 0 &&
      (this.buffer[insertIdx - 1] as InternalBufferedMobileFrame).sortKey > entry.sortKey
    ) {
      insertIdx--;
    }
    if (insertIdx < this.buffer.length) {
      this.reorderedFrames++;
    }
    this.buffer.splice(insertIdx, 0, entry);
  }

  flush(forceAll = false, nowMs = Date.now()): number {
    let flushed = 0;
    while (
      forceAll
        ? this.buffer.length > 0
        : this.buffer.length > this.maxFramesInFlight ||
          (this.buffer.length > 0 &&
            nowMs - (this.buffer[0] as InternalBufferedMobileFrame).arrivedAtMs >= this.holdoutMs)
    ) {
      const item = this.buffer.shift();
      if (!item) break;
      if (item.sortKey <= this.lastEmittedSortKey) {
        this.droppedOutOfOrderFrames++;
        continue;
      }
      const emitTsMs = Math.max(this.lastEmittedTsMs + 1, Math.round(item.timestampMs));
      const emitted: EmittedMobileFrame = {
        index: this.nextIndex++,
        monotonicSeq: this.nextMonotonicSeq++,
        timestampMs: emitTsMs,
        sortKey: item.sortKey,
        data: item.data,
        width: item.width,
        height: item.height,
        format: item.format,
      };
      this.lastEmittedSortKey = item.sortKey;
      this.lastEmittedTsMs = emitTsMs;
      this.lastEmittedData = item.data;
      this.lastEmittedFormat = item.format;
      this.emittedFrames++;
      flushed++;
      this.onEmit(emitted);
    }
    return flushed;
  }

  emitTailHold(finalTimestampMs: number, width: number, height: number): EmittedMobileFrame | null {
    if (!this.lastEmittedData) return null;
    const emitTsMs = Math.max(this.lastEmittedTsMs + 1, Math.round(finalTimestampMs));
    const tail: EmittedMobileFrame = {
      index: this.nextIndex++,
      monotonicSeq: this.nextMonotonicSeq++,
      timestampMs: emitTsMs,
      sortKey: this.lastEmittedSortKey,
      data: this.lastEmittedData,
      width,
      height,
      format: this.lastEmittedFormat,
    };
    this.lastEmittedTsMs = emitTsMs;
    this.emittedFrames++;
    this.onEmit(tail);
    return tail;
  }

  getLastEmittedTimestampMs(): number {
    return this.lastEmittedTsMs;
  }

  getStats(): FSceneCaptureStats {
    return {
      receivedFrames: this.receivedFrames,
      emittedFrames: this.emittedFrames,
      reorderedFrames: this.reorderedFrames,
      droppedOutOfOrderFrames: this.droppedOutOfOrderFrames,
    };
  }
}

export class MobileTelemetryCollector {
  private readonly pointerSamples: FScenePointerSample[] = [];
  private readonly actionEvents: FSceneActionEvent[] = [];
  private readonly keystrokes: FSceneKeystrokeEvent[] = [];
  private readonly domRects: FSceneDomSnapshot[] = [];
  private lastX = 0;
  private lastY = 0;
  private actionSeq = 0;

  constructor(private readonly startedAtMs: number) {}

  elapsedMs(wallNowMs = Date.now()): number {
    return Math.max(0, Math.round(wallNowMs - this.startedAtMs));
  }

  nextActionId(prefix = "mob"): string {
    this.actionSeq += 1;
    return `${prefix}_${this.actionSeq}`;
  }

  recordPointerMove60Hz(params: {
    fromX?: number;
    fromY?: number;
    toX: number;
    toY: number;
    durationMs?: number;
    endTimestampMs?: number;
    state?: FScenePointerState;
    button?: FSceneMouseButton;
    targetRect?: DomRect;
  }): void {
    const startX = params.fromX ?? this.lastX;
    const startY = params.fromY ?? this.lastY;
    const durationMs = Math.max(17, params.durationMs ?? 150);
    const endTs = params.endTimestampMs ?? this.elapsedMs();
    const steps = Math.max(1, Math.round(durationMs / FRAME_STEP_60HZ_MS));
    const startTs = Math.max(0, endTs - steps * FRAME_STEP_60HZ_MS);

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const ease = t * t * (3 - 2 * t);
      const x = Math.round((startX + (params.toX - startX) * ease) * 100) / 100;
      const y = Math.round((startY + (params.toY - startY) * ease) * 100) / 100;
      const timestampMs = Math.round((startTs + i * FRAME_STEP_60HZ_MS) * 100) / 100;
      this.pointerSamples.push({
        timestampMs,
        x,
        y,
        state: params.state ?? "move",
        button: params.button ?? "none",
        targetRect: i === steps ? params.targetRect : undefined,
      });
    }
    this.lastX = params.toX;
    this.lastY = params.toY;
  }

  recordTouchTap(params: {
    x: number;
    y: number;
    timestampMs?: number;
    rect?: DomRect;
  }): void {
    const ts = params.timestampMs ?? this.elapsedMs();
    const rect = params.rect ?? {
      x: Math.max(0, params.x - 24),
      y: Math.max(0, params.y - 24),
      width: 48,
      height: 48,
    };
    this.recordPointerMove60Hz({
      toX: params.x,
      toY: params.y,
      durationMs: 100,
      endTimestampMs: ts,
      state: "move",
      button: "none",
      targetRect: rect,
    });
    this.pointerSamples.push({
      timestampMs: ts,
      x: params.x,
      y: params.y,
      state: "down",
      button: "left",
      targetRect: rect,
    });
    this.pointerSamples.push({
      timestampMs: ts + 32,
      x: params.x,
      y: params.y,
      state: "up",
      button: "left",
      targetRect: rect,
    });
    this.lastX = params.x;
    this.lastY = params.y;
  }

  recordTouchSwipe(params: {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    durationMs?: number;
    startTimestampMs?: number;
  }): void {
    const startTs = params.startTimestampMs ?? this.elapsedMs();
    const durationMs = Math.max(50, params.durationMs ?? 240);
    this.pointerSamples.push({
      timestampMs: startTs,
      x: params.fromX,
      y: params.fromY,
      state: "down",
      button: "left",
    });
    this.recordPointerMove60Hz({
      fromX: params.fromX,
      fromY: params.fromY,
      toX: params.toX,
      toY: params.toY,
      durationMs,
      endTimestampMs: startTs + durationMs,
      state: "drag",
      button: "left",
    });
    this.pointerSamples.push({
      timestampMs: startTs + durationMs + 16,
      x: params.toX,
      y: params.toY,
      state: "up",
      button: "left",
    });
    this.lastX = params.toX;
    this.lastY = params.toY;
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

  toTimeline(): FSceneTimeline {
    return parseFSceneTimeline({
      schemaVersion: FSCENE_SCHEMA_VERSION,
      pointerSamples: [...this.pointerSamples].sort((a, b) => a.timestampMs - b.timestampMs),
      actionEvents: [...this.actionEvents].sort((a, b) => a.timestampMs - b.timestampMs),
      keystrokes: [...this.keystrokes].sort((a, b) => a.timestampMs - b.timestampMs),
      domRects: [...this.domRects].sort((a, b) => a.timestampMs - b.timestampMs),
      narrationCues: [],
      captions: {},
    });
  }
}

export async function writeMobileFSceneBundle(params: {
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

export function createFrameFileWriter(params: {
  bundleDir: string;
  frameEntries: FSceneFrameEntry[];
  onFrame: (frame: {
    frameBuffer: Uint8Array;
    timestampMs: number;
    format: FSceneFrameFormat;
    width: number;
    height: number;
    monotonicSeq: number;
  }) => Promise<void> | void;
}): {
  onEmit: (emitted: EmittedMobileFrame) => void;
  waitForWrites: () => Promise<void>;
} {
  let writeChain: Promise<void> = Promise.resolve();
  const framesDir = path.join(params.bundleDir, "frames");

  return {
    onEmit(emitted) {
      const ext = emitted.format === "jpeg" ? "jpg" : emitted.format;
      const fileName = `frame-${String(emitted.index).padStart(6, "0")}.${ext}`;
      const relPath = `frames/${fileName}`;
      const absPath = path.join(framesDir, fileName);
      const sha256 = createHash("sha256").update(emitted.data).digest("hex");

      params.frameEntries.push({
        index: emitted.index,
        timestampMs: emitted.timestampMs,
        path: relPath,
        format: emitted.format,
        width: emitted.width,
        height: emitted.height,
        byteSize: emitted.data.byteLength,
        sha256,
        monotonicSeq: emitted.monotonicSeq,
      });

      writeChain = writeChain.then(async () => {
        await fs.mkdir(framesDir, { recursive: true });
        await fs.writeFile(absPath, emitted.data);
        await params.onFrame({
          frameBuffer: emitted.data,
          timestampMs: emitted.timestampMs,
          format: emitted.format,
          width: emitted.width,
          height: emitted.height,
          monotonicSeq: emitted.monotonicSeq,
        });
      });
    },
    waitForWrites() {
      return writeChain;
    },
  };
}
