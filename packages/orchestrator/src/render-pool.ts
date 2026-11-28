import { rm } from "node:fs/promises";
import type {
  EmittedArtifact,
  RenderJobInput,
  RenderJobOutcome,
  RenderJobResult,
  RenderPoolOptions,
  RenderPoolStats,
} from "./types.js";

interface QueuedRenderJob<TPayload> {
  input: RenderJobInput<TPayload>;
  resolve: (result: RenderJobResult) => void;
  reject: (error: Error) => void;
}

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === "string" ? err : String(err));
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const message =
    reason === undefined ? "Render job aborted" : `Render job aborted: ${String(reason)}`;
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function normalizeOutcome(raw: RenderJobOutcome | EmittedArtifact[] | undefined): RenderJobOutcome {
  if (!raw) {
    return { artifacts: [] };
  }
  if (Array.isArray(raw)) {
    return { artifacts: raw };
  }
  return {
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
    metadata: raw.metadata,
  };
}

async function defaultCleanupTemp(tempPath: string): Promise<void> {
  await rm(tempPath, { recursive: true, force: true });
}

/**
 * Bounded asynchronous render queue for post-capture studio rendering and multi-artifact emission.
 * Decouples CPU/GPU-heavy composition from capture workers while enforcing concurrency bounds,
 * clean drain/abort semantics, temp artifact cleanup, and error propagation.
 */
export class RenderPool<TPayload = unknown> {
  private readonly maxConcurrency: number;
  private readonly defaultHandler?: RenderPoolOptions<TPayload>["handler"];
  private readonly cleanupTempFn: (tempPath: string) => Promise<void> | void;
  private readonly controller = new AbortController();
  private readonly queue: QueuedRenderJob<TPayload>[] = [];
  private readonly results = new Map<string, RenderJobResult>();
  private readonly activeTasks = new Set<Promise<void>>();
  private drainWaiters: Array<() => void> = [];
  private active = 0;
  private closed = false;
  private aborted = false;
  private completed = 0;
  private failed = 0;
  private abortedCount = 0;

  constructor(options: RenderPoolOptions<TPayload> = {}) {
    const rawConcurrency = options.concurrency ?? 2;
    this.maxConcurrency =
      Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 1;
    this.defaultHandler = options.handler;
    this.cleanupTempFn = options.cleanupTemp ?? defaultCleanupTemp;
  }

  public getStats(): RenderPoolStats {
    return {
      maxConcurrency: this.maxConcurrency,
      active: this.active,
      queued: this.queue.length,
      completed: this.completed,
      failed: this.failed,
      abortedCount: this.abortedCount,
      closed: this.closed,
      aborted: this.aborted,
    };
  }

  public enqueue(job: RenderJobInput<TPayload>): Promise<RenderJobResult> {
    if (this.aborted) {
      return Promise.reject(new Error("RenderPool has been aborted"));
    }
    if (this.closed) {
      return Promise.reject(new Error("RenderPool is already closed"));
    }

    return new Promise<RenderJobResult>((resolve, reject) => {
      this.queue.push({ input: job, resolve, reject });
      this.pump();
    });
  }

  public async drain(): Promise<RenderJobResult[]> {
    this.closed = true;
    if (this.active > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
    return Array.from(this.results.values());
  }

  public async abort(reason?: unknown): Promise<RenderJobResult[]> {
    if (!this.aborted) {
      this.aborted = true;
      this.closed = true;
      const abortErr = createAbortError(reason);
      this.controller.abort(abortErr);

      const pending = this.queue.splice(0, this.queue.length);
      for (const item of pending) {
        const result: RenderJobResult = {
          jobId: item.input.id,
          workflowId: item.input.workflowId,
          ok: false,
          renderMs: 0,
          artifacts: [],
          error: abortErr.message,
          aborted: true,
        };
        this.results.set(item.input.id, result);
        this.abortedCount++;
        await this.cleanupJobTemps(item.input);
        await this.safeNotifyError(item.input, abortErr, result);
        item.reject(abortErr);
      }
    }

    if (this.activeTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTasks));
    }
    this.notifyDrained();
    return Array.from(this.results.values());
  }

  private pump(): void {
    while (!this.aborted && this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      this.active++;
      const task = this.executeJob(next).finally(() => {
        this.active--;
        this.activeTasks.delete(task);
        this.pump();
        this.notifyDrained();
      });
      this.activeTasks.add(task);
    }
  }

  private notifyDrained(): void {
    if (this.active === 0 && this.queue.length === 0 && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private async cleanupJobTemps(job: RenderJobInput<TPayload>): Promise<void> {
    if (job.cleanupOnFinish === false || !job.tempPaths || job.tempPaths.length === 0) {
      return;
    }
    for (const tempPath of job.tempPaths) {
      try {
        await this.cleanupTempFn(tempPath);
      } catch {
        // Temp cleanup must never mask job outcomes.
      }
    }
  }

  private async safeNotifyError(
    job: RenderJobInput<TPayload>,
    err: Error,
    result: RenderJobResult,
  ): Promise<void> {
    if (!job.onError) return;
    try {
      await job.onError(err, result);
    } catch {
      // Ignore callback failures to keep pool drain deterministic.
    }
  }

  private async executeJob(entry: QueuedRenderJob<TPayload>): Promise<void> {
    const { input, resolve, reject } = entry;
    const t0 = Date.now();

    try {
      if (this.controller.signal.aborted) {
        throw createAbortError(this.controller.signal.reason);
      }

      let rawOutcome: RenderJobOutcome | EmittedArtifact[] | undefined;
      if (input.run) {
        rawOutcome = await input.run(this.controller.signal);
      } else if (this.defaultHandler) {
        rawOutcome = await this.defaultHandler(input, this.controller.signal);
      } else {
        throw new Error(`Render job "${input.id}" has neither a run() function nor a pool handler`);
      }

      if (this.controller.signal.aborted) {
        throw createAbortError(this.controller.signal.reason);
      }

      const normalized = normalizeOutcome(rawOutcome);
      const result: RenderJobResult = {
        jobId: input.id,
        workflowId: input.workflowId,
        ok: true,
        renderMs: Date.now() - t0,
        artifacts: normalized.artifacts,
        metadata: normalized.metadata,
      };

      this.results.set(input.id, result);
      this.completed++;
      await this.cleanupJobTemps(input);

      if (input.onComplete) {
        await input.onComplete(result);
      }
      resolve(result);
    } catch (rawErr) {
      const err = toError(rawErr);
      const isAbort = this.aborted || err.name === "AbortError";
      const result: RenderJobResult = {
        jobId: input.id,
        workflowId: input.workflowId,
        ok: false,
        renderMs: Date.now() - t0,
        artifacts: [],
        error: err.message,
        aborted: isAbort || undefined,
      };

      this.results.set(input.id, result);
      if (isAbort) {
        this.abortedCount++;
      } else {
        this.failed++;
      }

      await this.cleanupJobTemps(input);
      await this.safeNotifyError(input, err, result);
      reject(err);
    }
  }
}

export function createRenderPool<TPayload = unknown>(
  options: RenderPoolOptions<TPayload> = {},
): RenderPool<TPayload> {
  return new RenderPool(options);
}
