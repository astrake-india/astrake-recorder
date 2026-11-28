import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { RenderPool, createRenderPool } from "../dist/index.js";

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astrake-render-pool-"));
  tempDirs.push(dir);
  return dir;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("RenderPool", () => {
  it("enforces bounded concurrency while emitting multiple artifacts per job", async () => {
    const pool = createRenderPool({ concurrency: 2 });
    let active = 0;
    let maxObserved = 0;

    const jobs = ["wf-1", "wf-2", "wf-3", "wf-4", "wf-5"].map((id, idx) =>
      pool.enqueue({
        id: `job-${id}`,
        workflowId: id,
        run: async () => {
          active++;
          maxObserved = Math.max(maxObserved, active);
          await delay(20 + (idx % 2) * 10);
          active--;
          return {
            artifacts: [
              { kind: "video:mp4", path: `/out/${id}.mp4`, aspectRatio: "16:9", durationSec: 4.5 },
              { kind: "video:gif", path: `/out/${id}.gif`, aspectRatio: "1:1" },
            ],
            metadata: { encoder: "mock" },
          };
        },
      }),
    );

    const jobResults = await Promise.all(jobs);
    const drained = await pool.drain();

    assert.equal(maxObserved, 2);
    assert.equal(jobResults.length, 5);
    assert.equal(drained.length, 5);
    assert.ok(drained.every((r) => r.ok && r.artifacts.length === 2));
    assert.equal(pool.getStats().completed, 5);
    assert.equal(pool.getStats().failed, 0);
    assert.equal(pool.getStats().closed, true);

    await assert.rejects(
      () =>
        pool.enqueue({
          id: "late",
          workflowId: "late",
          run: async () => [],
        }),
      /already closed/i,
    );
  });

  it("supports a shared pool handler and array/undefined return normalization", async () => {
    const pool = new RenderPool({
      concurrency: 2,
      handler: async (job) => {
        if (job.payload === "empty") return undefined;
        return [{ kind: "sop:md", path: `/out/${job.workflowId}.md` }];
      },
    });

    const p1 = pool.enqueue({ id: "j1", workflowId: "wf-a", payload: "doc" });
    const p2 = pool.enqueue({ id: "j2", workflowId: "wf-b", payload: "empty" });
    const [r1, r2] = await Promise.all([p1, p2]);
    await pool.drain();

    assert.equal(r1.artifacts.length, 1);
    assert.equal(r1.artifacts[0]?.kind, "sop:md");
    assert.deepEqual(r2.artifacts, []);
  });

  it("propagates job errors to enqueue callers while allowing drain to settle", async () => {
    const pool = createRenderPool({ concurrency: 2 });
    const errorNotifications = [];

    const p1 = pool.enqueue({
      id: "ok-job",
      workflowId: "wf-ok",
      run: async () => [{ kind: "video:mp4", path: "/out/ok.mp4" }],
    });

    const p2 = pool.enqueue({
      id: "fail-job",
      workflowId: "wf-fail",
      run: async () => {
        await delay(10);
        throw new Error("encoder crashed");
      },
      onError: (err, outcome) => {
        errorNotifications.push({ message: err.message, outcome });
      },
    });

    const settled = await Promise.allSettled([p1, p2]);
    const drained = await pool.drain();

    assert.equal(settled[0]?.status, "fulfilled");
    assert.equal(settled[1]?.status, "rejected");
    assert.match(settled[1]?.reason?.message ?? "", /encoder crashed/);
    assert.equal(errorNotifications.length, 1);
    assert.equal(errorNotifications[0]?.outcome.ok, false);

    const failedRecord = drained.find((r) => r.jobId === "fail-job");
    assert.equal(failedRecord?.ok, false);
    assert.equal(failedRecord?.error, "encoder crashed");
    assert.equal(pool.getStats().completed, 1);
    assert.equal(pool.getStats().failed, 1);
  });

  it("cleanly aborts queued jobs and signals active jobs", async () => {
    const pool = createRenderPool({ concurrency: 1 });
    let activeAborted = false;
    let queuedExecuted = false;

    const p1 = pool.enqueue({
      id: "active-job",
      workflowId: "wf-1",
      run: async (signal) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 250);
          signal.addEventListener(
            "abort",
            () => {
              activeAborted = true;
              clearTimeout(timer);
              reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
            },
            { once: true },
          );
        });
        return [];
      },
    });

    const p2 = pool.enqueue({
      id: "queued-job",
      workflowId: "wf-2",
      run: async () => {
        queuedExecuted = true;
        return [];
      },
    });

    // Attach catch handlers immediately to avoid unhandled rejections during abort.
    const settledPromise = Promise.allSettled([p1, p2]);
    await delay(15);
    const abortResults = await pool.abort("user cancelled");
    const settled = await settledPromise;

    assert.equal(activeAborted, true);
    assert.equal(queuedExecuted, false);
    assert.equal(settled[0]?.status, "rejected");
    assert.equal(settled[1]?.status, "rejected");
    assert.equal(abortResults.length, 2);
    assert.ok(abortResults.every((r) => !r.ok && r.aborted === true));
    assert.equal(pool.getStats().aborted, true);
    assert.equal(pool.getStats().abortedCount, 2);

    await assert.rejects(
      () =>
        pool.enqueue({
          id: "post-abort",
          workflowId: "wf-3",
          run: async () => [],
        }),
      /aborted/i,
    );
  });

  it("cleans up tempPaths on both success and failure unless cleanupOnFinish is false", async () => {
    const dir = await makeTempDir();
    const okTemp = path.join(dir, "ok.raw");
    const failTemp = path.join(dir, "fail.raw");
    const keepTemp = path.join(dir, "keep.raw");

    await writeFile(okTemp, "raw-1");
    await writeFile(failTemp, "raw-2");
    await writeFile(keepTemp, "raw-3");

    const pool = createRenderPool({ concurrency: 2 });

    const p1 = pool.enqueue({
      id: "j1",
      workflowId: "wf-1",
      tempPaths: [okTemp],
      run: async () => [],
    });
    const p2 = pool
      .enqueue({
        id: "j2",
        workflowId: "wf-2",
        tempPaths: [failTemp],
        run: async () => {
          throw new Error("boom");
        },
      })
      .catch(() => {});
    const p3 = pool.enqueue({
      id: "j3",
      workflowId: "wf-3",
      tempPaths: [keepTemp],
      cleanupOnFinish: false,
      run: async () => [],
    });

    await Promise.all([p1, p2, p3]);
    await pool.drain();

    await assert.rejects(() => stat(okTemp));
    await assert.rejects(() => stat(failTemp));
    const keptStat = await stat(keepTemp);
    assert.equal(keptStat.isFile(), true);
  });
});
