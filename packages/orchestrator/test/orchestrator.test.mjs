import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PRODUCT_VERSION } from "@astrake/recorder-shared";
import {
  AUDIT_MANIFEST_SCHEMA_VERSION,
  WorkflowOrchestrator,
  collectHostMetrics,
  resolveHostConcurrency,
  runWorkflowSuite,
  selectWorkflows,
} from "../dist/index.js";

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astrake-orch-"));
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

describe("host-metrics & workflow-filter", () => {
  it("auto-tunes concurrency from cpuCount and freeRamGB with explicit & policy overrides", () => {
    const live = collectHostMetrics();
    assert.ok(live.cpuCount >= 1);
    assert.ok(live.totalRamGB > 0);

    const lowRamHost = {
      platform: "linux",
      arch: "x64",
      cpuCount: 16,
      totalMemBytes: 8 * 1024 ** 3,
      freeMemBytes: 2.5 * 1024 ** 3,
      totalRamGB: 8,
      freeRamGB: 2.5,
    };

    const lowRamResolved = resolveHostConcurrency({ workflowCount: 10 }, lowRamHost);
    assert.equal(lowRamResolved.captureWorkers, 1);
    assert.equal(lowRamResolved.renderWorkers, 2);
    assert.equal(lowRamResolved.autoTunedCapture, true);
    assert.equal(lowRamResolved.autoTunedRender, true);

    const highSpecHost = {
      ...lowRamHost,
      cpuCount: 12,
      freeMemBytes: 16 * 1024 ** 3,
      freeRamGB: 16,
    };
    const cappedByPolicy = resolveHostConcurrency(
      {
        captureWorkers: 6,
        renderWorkers: 4,
        workflowCount: 8,
        policyMaxWorkers: 2,
      },
      highSpecHost,
    );
    assert.equal(cappedByPolicy.captureWorkers, 2);
    assert.equal(cappedByPolicy.renderWorkers, 2);
    assert.equal(cappedByPolicy.autoTunedCapture, false);
    assert.equal(cappedByPolicy.autoTunedRender, false);
  });

  it("filters workflows by id, group, tag, targetKind, and groupAliases", () => {
    const workflows = [
      { id: "01-login", group: "auth", tags: ["smoke"], targetKind: "web" },
      { id: "02-checkout", group: "billing", tags: ["critical"], targetKind: "web" },
      { id: "03-mobile-pay", group: "mobile", tags: ["android"], targetKind: "android" },
    ];

    assert.deepEqual(
      selectWorkflows(workflows, {
        filters: ["entry"],
        groupAliases: { entry: ["01-"] },
      }).map((w) => w.id),
      ["01-login"],
    );

    assert.deepEqual(
      selectWorkflows(workflows, { filters: ["android", "billing"] }).map((w) => w.id),
      ["02-checkout", "03-mobile-pay"],
    );

    assert.throws(
      () => selectWorkflows(workflows, { filters: ["nonexistent"] }),
      /No workflows matched/,
    );
  });
});

describe("WorkflowOrchestrator integration", () => {
  it("invokes LifecyclePlugin hooks in deterministic order and writes AuditManifest", async () => {
    const outDir = await makeTempDir();
    const events = [];

    const pluginA = {
      name: "plugin-a",
      beforeSuite: async (ctx) => {
        events.push(`a:beforeSuite:${ctx.workflows.length}`);
      },
      beforeWorkflow: async (ctx) => {
        events.push(`a:beforeWorkflow:${ctx.workflow.id}`);
        return {
          targetUrl: `http://127.0.0.1:4100/${ctx.workflow.id}`,
          env: { PLUGIN_ENV: "injected" },
          metadata: { dbName: `db_${ctx.workflow.id}` },
        };
      },
      beforeCapture: async (ctx) => {
        events.push(`a:beforeCapture:${ctx.workflow.id}`);
      },
      afterCapture: async (ctx) => {
        events.push(`a:afterCapture:${ctx.workflow.id}`);
      },
      beforeRender: async (ctx) => {
        events.push(`a:beforeRender:${ctx.workflow.id}`);
      },
      afterRender: async (ctx) => {
        events.push(`a:afterRender:${ctx.workflow.id}`);
      },
      afterWorkflow: async (ctx) => {
        events.push(`a:afterWorkflow:${ctx.workflow.id}:${ctx.result.status}`);
      },
      afterSuite: async (ctx) => {
        events.push(`a:afterSuite:${ctx.manifest.summary.passed}`);
      },
    };

    const pluginB = {
      name: "plugin-b",
      beforeSuite: async () => {
        events.push("b:beforeSuite");
      },
      beforeWorkflow: async () => {
        events.push("b:beforeWorkflow");
      },
      afterWorkflow: async () => {
        events.push("b:afterWorkflow");
      },
      afterSuite: async () => {
        events.push("b:afterSuite");
      },
    };

    const captureCalls = [];
    const result = await runWorkflowSuite({
      suiteId: "suite-lifecycle",
      outputDir: outDir,
      mode: "studio",
      theme: "dark",
      captureWorkers: 1,
      renderWorkers: 1,
      plugins: [pluginA, pluginB],
      workflows: [
        {
          id: "wf-alpha",
          name: "Alpha Flow",
          group: "core",
          preset: "desktop",
          prepare: async (ctx) => ({
            url: `${ctx.targetUrl}?theme=${ctx.theme}`,
            actions: [{ type: "click", selector: "#start" }],
          }),
        },
      ],
      captureDriver: {
        capture: async (req) => {
          captureCalls.push(req);
          return {
            sessionId: req.sessionId,
            fsceneDir: path.join(outDir, `${req.workflow.id}.fscene`),
            captureStats: {
              receivedFrames: 30,
              emittedFrames: 30,
              reorderedFrames: 2,
              droppedOutOfOrderFrames: 0,
            },
            diagnostics: { pageErrors: [], consoleErrors: [], httpErrors: [] },
          };
        },
      },
      renderWorkflow: async (req) => ({
        artifacts: [
          {
            kind: "video:mp4",
            path: path.join(outDir, `${req.workflow.id}.mp4`),
            aspectRatio: "16:9",
            width: req.width,
            height: req.height,
            durationSec: 3.5,
          },
          {
            kind: "sop:markdown",
            path: path.join(outDir, `${req.workflow.id}.md`),
          },
        ],
      }),
    });

    assert.equal(result.ok, true);
    assert.deepEqual(events, [
      "a:beforeSuite:1",
      "b:beforeSuite",
      "a:beforeWorkflow:wf-alpha",
      "b:beforeWorkflow",
      "a:beforeCapture:wf-alpha",
      "a:afterCapture:wf-alpha",
      "a:beforeRender:wf-alpha",
      "a:afterRender:wf-alpha",
      "b:afterWorkflow",
      "a:afterWorkflow:wf-alpha:passed",
      "b:afterSuite",
      "a:afterSuite:1",
    ]);

    assert.equal(captureCalls[0]?.url, "http://127.0.0.1:4100/wf-alpha?theme=dark");
    assert.equal(captureCalls[0]?.env.PLUGIN_ENV, "injected");
    assert.equal(captureCalls[0]?.metadata.dbName, "db_wf-alpha");

    assert.ok(result.manifestPath);
    const written = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(written.schemaVersion, AUDIT_MANIFEST_SCHEMA_VERSION);
    assert.equal(written.productVersion, PRODUCT_VERSION);
    assert.equal(written.summary.total, 1);
    assert.equal(written.summary.passed, 1);
    assert.equal(written.summary.totalArtifactsEmitted, 2);
    assert.equal(written.summary.totalArtifactDurationSec, 3.5);
    assert.equal(written.workflows[0]?.captureStats?.reorderedFrames, 2);
    assert.equal(written.workflows[0]?.gates.totalViolations, 0);
    assert.ok(written.workflows[0]?.timings.totalMs >= 0);
  });

  it("enforces bounded capture worker pool & persistent worker reuse", async () => {
    const outDir = await makeTempDir();
    let activeWorkers = 0;
    let maxConcurrentCaptures = 0;
    let closedWorkers = 0;
    const createdWorkers = [];

    const orchestrator = new WorkflowOrchestrator({
      outputDir: outDir,
      captureWorkers: 2,
      renderWorkers: 2,
      workflows: [{ id: "wf-1" }, { id: "wf-2" }, { id: "wf-3" }, { id: "wf-4" }],
      captureDriver: {
        createWorker: async (workerId) => {
          createdWorkers.push(workerId);
          return {
            workerId,
            capture: async (req) => {
              activeWorkers++;
              maxConcurrentCaptures = Math.max(maxConcurrentCaptures, activeWorkers);
              await delay(25);
              activeWorkers--;
              return {
                sessionId: req.sessionId,
                captureStats: {
                  receivedFrames: 10,
                  emittedFrames: 10,
                  reorderedFrames: 0,
                  droppedOutOfOrderFrames: 0,
                },
              };
            },
            close: async () => {
              closedWorkers++;
            },
          };
        },
      },
    });

    const res = await orchestrator.run();
    assert.equal(res.ok, true);
    assert.equal(createdWorkers.length, 2);
    assert.equal(closedWorkers, 2);
    assert.equal(maxConcurrentCaptures, 2);
    assert.equal(res.manifest.summary.passed, 4);
  });

  it("integrates directly with @astrake/recorder-shared CaptureAdapter", async () => {
    const outDir = await makeTempDir();
    const recordedActions = [];

    const res = await runWorkflowSuite({
      outputDir: outDir,
      captureWorkers: 1,
      renderWorkers: 1,
      workflows: [
        {
          id: "adapter-wf",
          actions: [
            { type: "navigate", url: "http://127.0.0.1:3000" },
            { type: "click", selector: "#btn" },
          ],
        },
      ],
      captureAdapterFactory: () => ({
        id: "mock-adapter",
        targetKind: "web",
        start: async () => {},
        recordAction: async (evt) => {
          recordedActions.push(evt);
        },
        stop: async () => ({
          receivedFrames: 15,
          emittedFrames: 15,
          reorderedFrames: 1,
          droppedOutOfOrderFrames: 0,
        }),
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(recordedActions.length, 2);
    assert.equal(recordedActions[0]?.type, "navigate");
    assert.equal(recordedActions[1]?.type, "click");
    assert.equal(res.manifest.workflows[0]?.captureStats?.emittedFrames, 15);
  });

  it("supports fail-fast vs continueOnError on workflow failures", async () => {
    const outDirFailFast = await makeTempDir();
    const errorHooks = [];

    const failFastResult = await runWorkflowSuite({
      outputDir: outDirFailFast,
      captureWorkers: 1,
      renderWorkers: 1,
      continueOnError: false,
      plugins: [
        {
          name: "err-watcher",
          onError: async (err, ctx) => {
            errorHooks.push({
              wf: ctx.workflow.id,
              message: err instanceof Error ? err.message : String(err),
            });
          },
        },
      ],
      workflows: [{ id: "wf-1" }, { id: "wf-2" }, { id: "wf-3" }],
      captureDriver: {
        capture: async (req) => {
          if (req.workflow.id === "wf-1") {
            throw new Error("capture exploded");
          }
          return { sessionId: req.sessionId };
        },
      },
    });

    assert.equal(failFastResult.ok, false);
    assert.equal(failFastResult.manifest.summary.failed, 1);
    assert.equal(failFastResult.manifest.summary.skipped, 2);
    assert.equal(failFastResult.manifest.workflows[0]?.status, "failed");
    assert.equal(failFastResult.manifest.workflows[1]?.status, "skipped");
    assert.equal(failFastResult.manifest.workflows[2]?.status, "skipped");
    assert.equal(errorHooks.length, 1);

    const outDirContinue = await makeTempDir();
    const continueResult = await runWorkflowSuite({
      outputDir: outDirContinue,
      captureWorkers: 1,
      renderWorkers: 1,
      continueOnError: true,
      workflows: [{ id: "wf-1" }, { id: "wf-2" }, { id: "wf-3" }],
      captureDriver: {
        capture: async (req) => {
          if (req.workflow.id === "wf-1") {
            throw new Error("capture exploded");
          }
          return { sessionId: req.sessionId };
        },
      },
      renderWorkflow: async (req) => {
        if (req.workflow.id === "wf-2") {
          throw new Error("render exploded");
        }
        return [{ kind: "video:mp4", path: `/out/${req.workflow.id}.mp4` }];
      },
    });

    assert.equal(continueResult.ok, false);
    assert.equal(continueResult.manifest.summary.passed, 1);
    assert.equal(continueResult.manifest.summary.failed, 2);
    assert.equal(continueResult.manifest.summary.skipped, 0);
    assert.equal(continueResult.manifest.workflows[0]?.status, "failed");
    assert.equal(continueResult.manifest.workflows[1]?.status, "failed");
    assert.equal(continueResult.manifest.workflows[2]?.status, "passed");
  });

  it("enforces strict gate counts unless strict is false", async () => {
    const outDir = await makeTempDir();

    const res = await runWorkflowSuite({
      outputDir: outDir,
      captureWorkers: 1,
      renderWorkers: 1,
      continueOnError: true,
      workflows: [
        { id: "strict-wf", strict: true },
        { id: "lenient-wf", strict: false },
      ],
      captureDriver: {
        capture: async (req) => ({
          sessionId: req.sessionId,
          diagnostics: {
            pageErrors: ["ReferenceError: foo"],
            consoleErrors: ["Unhandled error"],
            httpErrors: [],
          },
        }),
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.manifest.workflows[0]?.status, "failed");
    assert.match(res.manifest.workflows[0]?.error ?? "", /Strict quality gate failed/);
    assert.equal(res.manifest.workflows[0]?.gates.totalViolations, 2);

    assert.equal(res.manifest.workflows[1]?.status, "passed");
    assert.equal(res.manifest.workflows[1]?.gates.pageErrors, 1);
    assert.equal(res.manifest.workflows[1]?.gates.consoleErrors, 1);
    assert.equal(res.manifest.summary.totalGateViolations, 4);
  });

  it("enforces PolicyGate feature assertions, worker caps, resolution limits, and watermark flags", async () => {
    const outDir = await makeTempDir();
    const renderCalls = [];

    const evaluationGate = {
      name: "evaluation-720p",
      evaluate: () => ({
        tier: "evaluation",
        maxWorkers: 1,
        maxWidth: 1280,
        maxHeight: 720,
        forceEvaluationWatermark: true,
        whiteLabelAllowed: false,
        allowedFeatures: ["compositor.studio"],
      }),
      assertFeature: (feature) => {
        if (feature === "emit.scorm") {
          throw new Error("Feature emit.scorm requires Pro tier");
        }
      },
      resolveRenderConstraints: (req) => ({
        width: Math.min(req.width, 1280),
        height: Math.min(req.height, 720),
        workers: Math.min(req.workers, 1),
        forceEvaluationWatermark: true,
        entitlements: {
          tier: "evaluation",
          maxWorkers: 1,
          maxWidth: 1280,
          maxHeight: 720,
          forceEvaluationWatermark: true,
          whiteLabelAllowed: false,
          allowedFeatures: ["compositor.studio"],
        },
      }),
    };

    const res = await runWorkflowSuite({
      outputDir: outDir,
      mode: "studio",
      captureWorkers: 4,
      renderWorkers: 4,
      policyGate: evaluationGate,
      workflows: [{ id: "demo-4k", width: 3840, height: 2160 }],
      captureDriver: {
        capture: async (req) => ({ sessionId: req.sessionId }),
      },
      renderWorkflow: async (req) => {
        renderCalls.push(req);
        return [
          {
            kind: "video:mp4",
            path: path.join(outDir, "demo.mp4"),
            width: req.width,
            height: req.height,
          },
        ];
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.manifest.concurrency.captureWorkers, 1);
    assert.equal(res.manifest.concurrency.renderWorkers, 1);
    assert.equal(res.manifest.policy.tier, "evaluation");
    assert.equal(res.manifest.policy.forceEvaluationWatermark, true);
    assert.equal(renderCalls[0]?.width, 1280);
    assert.equal(renderCalls[0]?.height, 720);
    assert.equal(renderCalls[0]?.forceEvaluationWatermark, true);

    await assert.rejects(
      () =>
        runWorkflowSuite({
          outputDir: outDir,
          policyGate: evaluationGate,
          workflows: [{ id: "scorm-blocked", features: ["emit.scorm"] }],
          captureDriver: {
            capture: async (req) => ({ sessionId: req.sessionId }),
          },
        }),
      /requires Pro tier/,
    );
  });
});
