import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  FSCENE_SCHEMA_VERSION,
  type FSceneAudioTrack,
  type FSceneCaptureStats,
  type FSceneFrameEntry,
  type FSceneFrameFormat,
  type FSceneManifest,
  type FSceneTarget,
  type FSceneViewport,
  PRODUCT_VERSION,
  parseFSceneManifest,
} from "@astrake/recorder-shared";
import type { BrowserContext, CDPSession, Page } from "playwright";

export interface BufferedFrameInput {
  sortKey: number;
  timestampMs: number;
  data: Buffer;
  width: number;
  height: number;
  arrivedAtMs?: number;
}

export interface EmittedOrderedFrame {
  index: number;
  monotonicSeq: number;
  timestampMs: number;
  sortKey: number;
  data: Buffer;
  width: number;
  height: number;
}

export interface ReorderBufferOptions {
  maxFramesInFlight?: number;
  holdoutMs?: number;
  onEmit: (frame: EmittedOrderedFrame) => void;
}

interface InternalBufferedFrame extends BufferedFrameInput {
  arrivedAtMs: number;
}

/**
 * Timestamp-sorted reorder buffer with holdout window and strict monotonic timestamp guard.
 * Hydrated Frame 0 should be seeded at `timestampMs = 0` via `seedFrame0`.
 */
export class MonotonicFrameReorderBuffer {
  private readonly maxFramesInFlight: number;
  private readonly holdoutMs: number;
  private readonly onEmit: (frame: EmittedOrderedFrame) => void;
  private readonly buffer: InternalBufferedFrame[] = [];

  private lastEmittedSortKey = Number.NEGATIVE_INFINITY;
  private lastEmittedTsMs = -1;
  private lastEmittedBuf: Buffer | null = null;
  private nextIndex = 0;
  private nextMonotonicSeq = 0;

  private receivedFrames = 0;
  private emittedFrames = 0;
  private reorderedFrames = 0;
  private droppedOutOfOrderFrames = 0;

  constructor(options: ReorderBufferOptions) {
    this.maxFramesInFlight = options.maxFramesInFlight ?? 3;
    this.holdoutMs = options.holdoutMs ?? 180;
    this.onEmit = options.onEmit;
  }

  seedFrame0(data: Buffer, width: number, height: number): EmittedOrderedFrame {
    const frame: EmittedOrderedFrame = {
      index: this.nextIndex++,
      monotonicSeq: this.nextMonotonicSeq++,
      timestampMs: 0,
      sortKey: Number.NEGATIVE_INFINITY,
      data,
      width,
      height,
    };
    this.lastEmittedTsMs = 0;
    this.lastEmittedBuf = data;
    this.emittedFrames++;
    this.onEmit(frame);
    return frame;
  }

  push(input: BufferedFrameInput): void {
    this.receivedFrames++;
    const entry: InternalBufferedFrame = {
      ...input,
      arrivedAtMs: input.arrivedAtMs ?? Date.now(),
    };

    let insertIdx = this.buffer.length;
    while (
      insertIdx > 0 &&
      (this.buffer[insertIdx - 1] as InternalBufferedFrame).sortKey > entry.sortKey
    ) {
      insertIdx--;
    }
    if (insertIdx < this.buffer.length) {
      this.reorderedFrames++;
    }
    this.buffer.splice(insertIdx, 0, entry);
  }

  flush(forceAll = false, nowMs = Date.now()): number {
    let flushedCount = 0;
    while (
      forceAll
        ? this.buffer.length > 0
        : this.buffer.length > this.maxFramesInFlight ||
          (this.buffer.length > 0 &&
            nowMs - (this.buffer[0] as InternalBufferedFrame).arrivedAtMs >= this.holdoutMs)
    ) {
      const item = this.buffer.shift();
      if (!item) break;
      if (item.sortKey <= this.lastEmittedSortKey) {
        this.droppedOutOfOrderFrames++;
        continue;
      }
      const emitTsMs = Math.max(this.lastEmittedTsMs + 1, Math.round(item.timestampMs));
      const emitted: EmittedOrderedFrame = {
        index: this.nextIndex++,
        monotonicSeq: this.nextMonotonicSeq++,
        timestampMs: emitTsMs,
        sortKey: item.sortKey,
        data: item.data,
        width: item.width,
        height: item.height,
      };
      this.lastEmittedSortKey = item.sortKey;
      this.lastEmittedTsMs = emitTsMs;
      this.lastEmittedBuf = item.data;
      this.emittedFrames++;
      flushedCount++;
      this.onEmit(emitted);
    }
    return flushedCount;
  }

  emitTailHold(
    finalTimestampMs: number,
    width: number,
    height: number,
  ): EmittedOrderedFrame | null {
    if (!this.lastEmittedBuf) return null;
    const emitTsMs = Math.max(this.lastEmittedTsMs + 1, Math.round(finalTimestampMs));
    const tail: EmittedOrderedFrame = {
      index: this.nextIndex++,
      monotonicSeq: this.nextMonotonicSeq++,
      timestampMs: emitTsMs,
      sortKey: this.lastEmittedSortKey,
      data: this.lastEmittedBuf,
      width,
      height,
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

export interface CdpScreencastFrameEvent {
  data: string;
  sessionId: number;
  metadata?: {
    timestamp?: number;
    monotonicTimestamp?: number;
    deviceWidth?: number;
    deviceHeight?: number;
  };
}

export interface CdpFrameRecorderOptions {
  page: Page;
  context: BrowserContext;
  bundleDir: string;
  sessionId?: string;
  target?: FSceneTarget;
  viewport: FSceneViewport;
  nominalFps?: number;
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  quality?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  computeSha256?: boolean;
  writeManifestOnStop?: boolean;
}

export interface CdpFrameRecorderResult {
  bundleDir: string;
  manifestPath?: string;
  frames: FSceneFrameEntry[];
  durationMs: number;
  stats: FSceneCaptureStats;
  startedAtWallMs: number;
}

export interface CdpFrameRecorder {
  start(): Promise<{ startedAtWallMs: number }>;
  stop(): Promise<CdpFrameRecorderResult>;
  abort(): Promise<void>;
  getStats(): FSceneCaptureStats;
}

export function writeCdpManifest(params: {
  bundleDir: string;
  sessionId: string;
  target: FSceneTarget;
  viewport: FSceneViewport;
  durationMs: number;
  nominalFps: number;
  frames: FSceneFrameEntry[];
  captureStats: FSceneCaptureStats;
  audioTracks?: FSceneAudioTrack[];
}): { manifest: FSceneManifest; manifestPath: string } {
  const manifest = parseFSceneManifest({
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
      audio: params.audioTracks ?? [],
      captions: [],
    },
    captureStats: params.captureStats,
  });

  const manifestPath = path.join(params.bundleDir, "manifest.json");
  fs.mkdirSync(params.bundleDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifest, manifestPath };
}

/**
 * Direct CDP `Page.startScreencast` recorder with timestamp-sorted reorder buffer,
 * 180ms holdout, strict monotonic timestamp guard, hydrated Frame 0 capture,
 * and `.fscene` v1 raw JPEG/WebP frame + index emission.
 */
export function createCdpFrameRecorder(options: CdpFrameRecorderOptions): CdpFrameRecorder {
  const {
    page,
    context,
    bundleDir,
    sessionId = `cdp_${Date.now()}`,
    target = { kind: "web" },
    viewport,
    nominalFps = 60,
    format = "webp",
    quality = 90,
    maxFramesInFlight = 3,
    holdoutMs = 180,
    computeSha256 = true,
    writeManifestOnStop = false,
  } = options;

  const framesDir = path.join(bundleDir, "frames");
  const pixelWidth = Math.max(2, Math.floor((viewport.width * viewport.deviceScaleFactor) / 2) * 2);
  const pixelHeight = Math.max(
    2,
    Math.floor((viewport.height * viewport.deviceScaleFactor) / 2) * 2,
  );
  const ext = format === "jpeg" ? "jpg" : "webp";

  let cdp: CDPSession | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let startedAtWallMs = 0;
  let baseMonoSec: number | null = null;
  let baseOffsetMs = 0;

  const frameEntries: FSceneFrameEntry[] = [];
  let writeChain: Promise<void> = Promise.resolve();

  const reorderBuffer = new MonotonicFrameReorderBuffer({
    maxFramesInFlight,
    holdoutMs,
    onEmit: (emitted) => {
      const fileName = `frame-${String(emitted.index).padStart(6, "0")}.${ext}`;
      const relPath = `frames/${fileName}`;
      const absPath = path.join(framesDir, fileName);
      const sha256 = computeSha256
        ? createHash("sha256").update(emitted.data).digest("hex")
        : undefined;

      frameEntries.push({
        index: emitted.index,
        timestampMs: emitted.timestampMs,
        path: relPath,
        format,
        width: emitted.width,
        height: emitted.height,
        byteSize: emitted.data.byteLength,
        sha256,
        monotonicSeq: emitted.monotonicSeq,
      });

      writeChain = writeChain.then(() => fs.promises.writeFile(absPath, emitted.data));
    },
  });

  const onScreencastFrame = (ev: CdpScreencastFrameEvent): void => {
    if (stopped) return;

    const buf = Buffer.from(ev.data, "base64");
    cdp?.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});

    const nowMs = Date.now();
    const monoSec = ev.metadata?.monotonicTimestamp;
    const wallMs = ev.metadata?.timestamp ? ev.metadata.timestamp * 1000 : nowMs;
    const sortKey = monoSec ?? ev.metadata?.timestamp ?? nowMs / 1000;

    let tsMs: number;
    if (monoSec != null) {
      if (baseMonoSec === null) {
        baseMonoSec = monoSec;
        baseOffsetMs = Math.max(1, Math.round(wallMs - startedAtWallMs));
      }
      tsMs = Math.max(1, Math.round((monoSec - baseMonoSec) * 1000 + baseOffsetMs));
    } else {
      tsMs = Math.max(1, Math.round(wallMs - startedAtWallMs));
    }

    const frameW = Math.max(1, Math.round(ev.metadata?.deviceWidth ?? pixelWidth));
    const frameH = Math.max(1, Math.round(ev.metadata?.deviceHeight ?? pixelHeight));

    reorderBuffer.push({
      sortKey,
      timestampMs: tsMs,
      data: buf,
      width: frameW,
      height: frameH,
      arrivedAtMs: nowMs,
    });
    reorderBuffer.flush(false, nowMs);
  };

  async function start(): Promise<{ startedAtWallMs: number }> {
    fs.mkdirSync(framesDir, { recursive: true });
    cdp = await context.newCDPSession(page);

    const shot = (await cdp.send("Page.captureScreenshot", {
      format: format as "jpeg",
      quality,
    })) as { data: string };
    const frame0Buf = Buffer.from(shot.data, "base64");
    startedAtWallMs = Date.now();
    reorderBuffer.seedFrame0(frame0Buf, pixelWidth, pixelHeight);

    cdp.on("Page.screencastFrame", onScreencastFrame as (...args: unknown[]) => void);
    await cdp.send("Page.startScreencast", {
      format: format as "jpeg",
      quality,
      maxWidth: pixelWidth,
      maxHeight: pixelHeight,
      everyNthFrame: 1,
      maxFramesInFlight,
    });

    flushTimer = setInterval(() => {
      if (!stopped) reorderBuffer.flush(false, Date.now());
    }, 60);
    flushTimer.unref?.();

    return { startedAtWallMs };
  }

  async function stop(): Promise<CdpFrameRecorderResult> {
    if (stopped) {
      await writeChain;
      const lastTs = Math.max(0, reorderBuffer.getLastEmittedTimestampMs());
      return {
        bundleDir,
        frames: [...frameEntries],
        durationMs: lastTs,
        stats: reorderBuffer.getStats(),
        startedAtWallMs,
      };
    }

    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }

    if (cdp) {
      await cdp.send("Page.stopScreencast").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 140));
    }

    stopped = true;
    if (cdp) {
      try {
        cdp.off("Page.screencastFrame", onScreencastFrame as (...args: unknown[]) => void);
      } catch {
        // Ignore listener removal errors on closed targets
      }
      await cdp.detach().catch(() => {});
    }

    reorderBuffer.flush(true, Date.now());

    const elapsedMs = startedAtWallMs > 0 ? Date.now() - startedAtWallMs : 0;
    const finalDurationMs = Math.max(reorderBuffer.getLastEmittedTimestampMs() + 40, elapsedMs);
    reorderBuffer.emitTailHold(finalDurationMs, pixelWidth, pixelHeight);

    await writeChain;

    const stats = reorderBuffer.getStats();
    let manifestPath: string | undefined;
    if (writeManifestOnStop) {
      const written = writeCdpManifest({
        bundleDir,
        sessionId,
        target,
        viewport,
        durationMs: finalDurationMs,
        nominalFps,
        frames: frameEntries,
        captureStats: stats,
      });
      manifestPath = written.manifestPath;
    }

    return {
      bundleDir,
      manifestPath,
      frames: [...frameEntries],
      durationMs: finalDurationMs,
      stats,
      startedAtWallMs,
    };
  }

  async function abort(): Promise<void> {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    stopped = true;
    if (cdp) {
      try {
        cdp.off("Page.screencastFrame", onScreencastFrame as (...args: unknown[]) => void);
      } catch {
        // Ignore
      }
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
    }
    await writeChain.catch(() => {});
  }

  return {
    start,
    stop,
    abort,
    getStats: () => reorderBuffer.getStats(),
  };
}
