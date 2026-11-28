import type { FSceneCaptureStats } from "@astrake/recorder-shared";

export interface BufferedFrameInput {
  sortKey: number;
  timestampMs: number;
  data: Uint8Array;
  width: number;
  height: number;
  arrivedAtMs?: number;
}

export interface EmittedOrderedFrame {
  index: number;
  monotonicSeq: number;
  timestampMs: number;
  sortKey: number;
  data: Uint8Array;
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
 * Hydrated Frame 0 is seeded at `timestampMs = 0` via `seedFrame0`.
 */
export class MonotonicFrameReorderBuffer {
  private readonly maxFramesInFlight: number;
  private readonly holdoutMs: number;
  private readonly onEmit: (frame: EmittedOrderedFrame) => void;
  private readonly buffer: InternalBufferedFrame[] = [];

  private lastEmittedSortKey = Number.NEGATIVE_INFINITY;
  private lastEmittedTsMs = -1;
  private lastEmittedData: Uint8Array | null = null;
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

  seedFrame0(data: Uint8Array, width: number, height: number): EmittedOrderedFrame {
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
    this.lastEmittedData = data;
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
      this.lastEmittedData = item.data;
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
    if (!this.lastEmittedData) return null;
    const emitTsMs = Math.max(this.lastEmittedTsMs + 1, Math.round(finalTimestampMs));
    const tail: EmittedOrderedFrame = {
      index: this.nextIndex++,
      monotonicSeq: this.nextMonotonicSeq++,
      timestampMs: emitTsMs,
      sortKey: this.lastEmittedSortKey,
      data: this.lastEmittedData,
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
