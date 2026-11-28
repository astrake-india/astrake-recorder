import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  type CaptureAdapter,
  type FSceneActionEvent,
  type FSceneCaptureStats,
  type FSceneTargetKind,
  type PolicyEntitlements,
  type PolicyFeature,
  type PolicyGate,
  createDefaultPolicyGate,
} from "@astrake/recorder-shared";
import { resolveHostConcurrency } from "./host-metrics.js";
import { buildAuditManifest, writeAuditManifest } from "./manifest.js";
import { RenderPool } from "./render-pool.js";
import type {
  CaptureDiagnostics,
  CaptureWorkflowRequest,
  CaptureWorkflowResult,
  EmittedArtifact,
  OrchestratorLifecyclePlugin,
  RenderJobOutcome,
  StrictGateCounts,
  SuiteAfterContext,
  SuiteHookContext,
  WorkflowAfterContext,
  WorkflowAuditRecord,
  WorkflowCaptureDriver,
  WorkflowCaptureWorker,
  WorkflowExecutionContext,
  WorkflowHookContext,
  WorkflowOrchestratorOptions,
  WorkflowPreparedRun,
  WorkflowRunResult,
  WorkflowSpec,
  WorkflowStepAction,
} from "./types.js";
import { selectWorkflows } from "./workflow-filter.js";

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

async function runSafeHook(fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await fn();
  } catch {
    // Teardown/error hooks must not mask primary failures or prevent remaining hooks.
  }
}

function buildGateCounts(diagnostics?: Partial<CaptureDiagnostics>): StrictGateCounts {
  const pageErrors = diagnostics?.pageErrors?.length ?? 0;
  const consoleErrors = diagnostics?.consoleErrors?.length ?? 0;
  const httpErrors = diagnostics?.httpErrors?.length ?? 0;
  return {
    pageErrors,
    consoleErrors,
    httpErrors,
    totalViolations: pageErrors + consoleErrors + httpErrors,
  };
}

function extractErrorDiagnostics(error: unknown): Partial<CaptureDiagnostics> | undefined {
  if (error && typeof error === "object" && "diagnostics" in error) {
    const candidate = (error as { diagnostics?: Partial<CaptureDiagnostics> }).diagnostics;
    if (candidate && typeof candidate === "object") {
      return candidate;
    }
  }
  return undefined;
}

function normalizeRenderOutput(
  output: RenderJobOutcome | EmittedArtifact[] | undefined,
): RenderJobOutcome {
  if (!output) return { artifacts: [] };
  if (Array.isArray(output)) return { artifacts: output };
  return {
    artifacts: Array.isArray(output.artifacts) ? output.artifacts : [],
    metadata: output.metadata,
  };
}

function toFSceneAction(
  action: WorkflowStepAction,
  index: number,
  elapsedMs: number,
): FSceneActionEvent {
  return {
    id: `act_${index + 1}`,
    timestampMs: Math.max(0, elapsedMs),
    type: action.type,
    selector: action.selector,
    label: action.label,
    value: action.value,
    key: action.key,
    url: action.url,
    paceHint: action.paceHint,
    metadata: action.metadata,
  };
}

async function runWithCaptureAdapter(
  adapter: CaptureAdapter,
  request: CaptureWorkflowRequest,
): Promise<CaptureWorkflowResult> {
  const startMs = Date.now();
  let actionIndex = 0;

  await adapter.start({
    sessionId: request.sessionId,
    outputDir: request.outputDir,
    viewport: {
      width: request.width,
      height: request.height,
      deviceScaleFactor: 1,
    },
    fps: request.fps,
    pacing: request.workflow.pacing,
    uiPreset: request.workflow.uiPreset,
    onFrame: () => {},
  });

  const recordAction = async (step: WorkflowStepAction): Promise<void> => {
    const idx = actionIndex++;
    if (adapter.recordAction) {
      await adapter.recordAction(toFSceneAction(step, idx, Date.now() - startMs));
    }
  };

  const interact = async (steps: WorkflowStepAction[]): Promise<void> => {
    for (const step of steps) {
      await recordAction(step);
    }
  };

  try {
    if (request.execute) {
      const execCtx: WorkflowExecutionContext = {
        sessionId: request.sessionId,
        workflow: request.workflow,
        targetUrl: request.url,
        theme: request.theme,
        env: request.env,
        metadata: request.metadata,
        recordAction,
        interact,
      };
      await request.execute(execCtx);
    } else if (request.actions.length > 0) {
      await interact(request.actions);
    }

    const captureStats: FSceneCaptureStats = await adapter.stop();
    return {
      sessionId: request.sessionId,
      captureStats,
      diagnostics: { pageErrors: [], consoleErrors: [], httpErrors: [] },
    };
  } catch (err) {
    await adapter.stop().catch(() => {});
    throw err;
  }
}

/**
 * Generic, product-agnostic workflow suite orchestrator.
 *
 * Coordinates workflow selection, host-aware concurrency auto-tuning, `PolicyGate`
 * enforcement, `LifecyclePlugin` suite/workflow/capture/render hooks, bounded async
 * `RenderPool` execution, fail-fast / `continueOnError` semantics, and structured
 * `AuditManifest` emission.
 */
export class WorkflowOrchestrator {
  private readonly options: WorkflowOrchestratorOptions;

  constructor(options: WorkflowOrchestratorOptions) {
    this.options = options;
  }

  public async run(): Promise<WorkflowRunResult> {
    const suiteStartMs = Date.now();
    const suiteId = this.options.suiteId ?? `suite_${suiteStartMs}`;
    const outputDir = path.resolve(this.options.outputDir);
    const mode = this.options.mode ?? "plain";
    const theme = this.options.theme;
    const defaultWidth = this.options.defaultWidth ?? 1280;
    const defaultHeight = this.options.defaultHeight ?? 720;
    const defaultFps = this.options.defaultFps ?? 30;
    const continueOnError = this.options.continueOnError ?? false;
    const asyncRender = this.options.asyncRender ?? true;
    const abortRenderOnFailure = this.options.abortRenderOnFailure ?? !continueOnError;
    const plugins: OrchestratorLifecyclePlugin[] = this.options.plugins ?? [];
    const policyGate: PolicyGate = this.options.policyGate ?? createDefaultPolicyGate();

    const selectedWorkflows = selectWorkflows(this.options.workflows, {
      filters: this.options.filters,
      groupAliases: this.options.groupAliases,
      predicate: this.options.filterPredicate,
      allowEmptySelection: this.options.allowEmptySelection,
    });

    const requestedFeatures = this.collectRequestedFeatures(selectedWorkflows, mode);
    const initialEntitlements = await policyGate.evaluate({
      requestedWorkers: this.options.captureWorkers ?? undefined,
      requestedFeatures,
    });

    for (const feature of requestedFeatures) {
      await policyGate.assertFeature(feature, {
        requestedWorkers: this.options.captureWorkers ?? undefined,
        requestedFeatures,
      });
    }

    const hostResolution = resolveHostConcurrency(
      {
        captureWorkers: this.options.captureWorkers,
        renderWorkers: this.options.renderWorkers,
        workflowCount: selectedWorkflows.length,
        maxAutoCaptureWorkers: this.options.maxAutoCaptureWorkers,
        maxAutoRenderWorkers: this.options.maxAutoRenderWorkers,
        policyMaxWorkers: initialEntitlements.maxWorkers,
      },
      this.options.hostMetrics,
    );

    const suitePolicy = await policyGate.resolveRenderConstraints({
      width: defaultWidth,
      height: defaultHeight,
      workers: Math.max(1, hostResolution.captureWorkers),
      features: requestedFeatures,
    });

    const resolvedCaptureWorkers =
      selectedWorkflows.length === 0
        ? 0
        : Math.min(selectedWorkflows.length, Math.max(1, suitePolicy.workers));
    const resolvedRenderWorkers = isFinitePositive(suitePolicy.entitlements.maxWorkers)
      ? Math.max(1, Math.min(hostResolution.renderWorkers, suitePolicy.entitlements.maxWorkers))
      : hostResolution.renderWorkers;

    await mkdir(outputDir, { recursive: true });

    const suiteMetadata: Record<string, unknown> = { ...(this.options.metadata ?? {}) };
    const suiteContext: SuiteHookContext = {
      suiteId,
      outputDir,
      mode,
      theme,
      workflows: selectedWorkflows,
      captureWorkers: resolvedCaptureWorkers,
      renderWorkers: resolvedRenderWorkers,
      entitlements: suitePolicy.entitlements,
      metadata: suiteMetadata,
    };

    const suiteStartedPlugins: OrchestratorLifecyclePlugin[] = [];
    const recordsMap = new Map<string, WorkflowAuditRecord>();
    const renderPool = new RenderPool({
      concurrency: resolvedRenderWorkers,
      cleanupTemp: this.options.cleanupTemp,
    });
    const pendingRenderTrackers: Array<Promise<void>> = [];
    const queue = [...selectedWorkflows];
    let abortRequested = false;

    const triggerFailFast = (): void => {
      if (continueOnError) return;
      abortRequested = true;
      if (abortRenderOnFailure) {
        void renderPool.abort("Suite aborted due to fail-fast failure");
      }
    };

    try {
      for (const plugin of plugins) {
        if (plugin.beforeSuite) {
          await plugin.beforeSuite(suiteContext);
        }
        suiteStartedPlugins.push(plugin);
      }

      const workerPromises: Array<Promise<void>> = [];
      for (let i = 0; i < resolvedCaptureWorkers; i++) {
        const workerIndex = i;
        const workerId = `w${i + 1}`;
        workerPromises.push(
          this.runWorkerLoop({
            suiteId,
            workerId,
            workerIndex,
            queue,
            outputDir,
            mode,
            theme,
            defaultWidth,
            defaultHeight,
            defaultFps,
            asyncRender,
            plugins,
            policyGate,
            renderPool,
            recordsMap,
            pendingRenderTrackers,
            shouldAbort: () => abortRequested,
            onFailure: triggerFailFast,
          }),
        );
      }

      await Promise.all(workerPromises);
      await renderPool.drain();
      await Promise.allSettled(pendingRenderTrackers);
    } finally {
      const orderedRecords = this.buildOrderedRecords(selectedWorkflows, recordsMap);
      const manifest = buildAuditManifest({
        suiteId,
        mode,
        theme,
        host: hostResolution.host,
        concurrency: {
          captureWorkers: resolvedCaptureWorkers,
          renderWorkers: resolvedRenderWorkers,
          autoTunedCapture: hostResolution.autoTunedCapture,
          autoTunedRender: hostResolution.autoTunedRender,
        },
        policy: {
          gateName: policyGate.name,
          tier: suitePolicy.entitlements.tier,
          forceEvaluationWatermark: suitePolicy.forceEvaluationWatermark,
          maxWorkers: suitePolicy.entitlements.maxWorkers,
          maxWidth: suitePolicy.entitlements.maxWidth,
          maxHeight: suitePolicy.entitlements.maxHeight,
          whiteLabelAllowed: suitePolicy.entitlements.whiteLabelAllowed,
          allowedFeatures: suitePolicy.entitlements.allowedFeatures,
        },
        totalWallClockMs: Date.now() - suiteStartMs,
        workflows: orderedRecords,
      });

      const afterSuiteContext: SuiteAfterContext = {
        ...suiteContext,
        manifest,
      };

      for (let i = suiteStartedPlugins.length - 1; i >= 0; i--) {
        const plugin = suiteStartedPlugins[i];
        if (plugin?.afterSuite) {
          await runSafeHook(() => plugin.afterSuite?.(afterSuiteContext));
        }
      }
    }

    const orderedRecords = this.buildOrderedRecords(selectedWorkflows, recordsMap);
    const finalManifest = buildAuditManifest({
      suiteId,
      mode,
      theme,
      host: hostResolution.host,
      concurrency: {
        captureWorkers: resolvedCaptureWorkers,
        renderWorkers: resolvedRenderWorkers,
        autoTunedCapture: hostResolution.autoTunedCapture,
        autoTunedRender: hostResolution.autoTunedRender,
      },
      policy: {
        gateName: policyGate.name,
        tier: suitePolicy.entitlements.tier,
        forceEvaluationWatermark: suitePolicy.forceEvaluationWatermark,
        maxWorkers: suitePolicy.entitlements.maxWorkers,
        maxWidth: suitePolicy.entitlements.maxWidth,
        maxHeight: suitePolicy.entitlements.maxHeight,
        whiteLabelAllowed: suitePolicy.entitlements.whiteLabelAllowed,
        allowedFeatures: suitePolicy.entitlements.allowedFeatures,
      },
      totalWallClockMs: Date.now() - suiteStartMs,
      workflows: orderedRecords,
    });

    let writtenManifestPath: string | null = null;
    if (this.options.writeManifest !== false) {
      const targetManifestPath = this.options.manifestPath ?? path.join(outputDir, "manifest.json");
      writtenManifestPath = await writeAuditManifest(targetManifestPath, finalManifest);
    }

    return {
      manifest: finalManifest,
      manifestPath: writtenManifestPath,
      ok: finalManifest.summary.failed === 0 && finalManifest.summary.skipped === 0,
    };
  }

  private collectRequestedFeatures(workflows: WorkflowSpec[], mode: string): PolicyFeature[] {
    const set = new Set<PolicyFeature>(this.options.features ?? []);
    if (mode === "studio" || mode === "cinematic" || mode === "both") {
      set.add("compositor.studio");
    }
    for (const wf of workflows) {
      if (wf.features) {
        for (const f of wf.features) {
          set.add(f);
        }
      }
    }
    return Array.from(set);
  }

  private buildOrderedRecords(
    workflows: WorkflowSpec[],
    recordsMap: Map<string, WorkflowAuditRecord>,
  ): WorkflowAuditRecord[] {
    return workflows.map((wf) => {
      const existing = recordsMap.get(wf.id);
      if (existing) return existing;
      return {
        id: wf.id,
        name: wf.name,
        group: wf.group,
        targetKind: wf.targetKind ?? "web",
        preset: wf.preset,
        status: "skipped",
        error: "Skipped due to earlier abort",
        timings: {
          prepareMs: 0,
          setupMs: 0,
          captureMs: 0,
          renderMs: 0,
          teardownMs: 0,
          totalMs: 0,
        },
        gates: {
          pageErrors: 0,
          consoleErrors: 0,
          httpErrors: 0,
          totalViolations: 0,
        },
        captureStats: null,
        artifacts: [],
      };
    });
  }

  private async runWorkerLoop(params: {
    suiteId: string;
    workerId: string;
    workerIndex: number;
    queue: WorkflowSpec[];
    outputDir: string;
    mode: string;
    theme?: string;
    defaultWidth: number;
    defaultHeight: number;
    defaultFps: number;
    asyncRender: boolean;
    plugins: OrchestratorLifecyclePlugin[];
    policyGate: PolicyGate;
    renderPool: RenderPool;
    recordsMap: Map<string, WorkflowAuditRecord>;
    pendingRenderTrackers: Array<Promise<void>>;
    shouldAbort: () => boolean;
    onFailure: () => void;
  }): Promise<void> {
    if (params.queue.length === 0) return;

    const worker = await this.acquireCaptureWorker(params.workerId, params.workerIndex);

    try {
      while (!params.shouldAbort() && params.queue.length > 0) {
        const wf = params.queue.shift();
        if (!wf) break;

        await this.executeWorkflow({
          ...params,
          wf,
          worker,
        });
      }
    } finally {
      if (worker?.close) {
        const closeWorker = worker.close.bind(worker);
        await runSafeHook(() => closeWorker());
      }
    }
  }

  private async acquireCaptureWorker(
    workerId: string,
    workerIndex: number,
  ): Promise<WorkflowCaptureWorker | null> {
    const driver: WorkflowCaptureDriver | undefined = this.options.captureDriver;
    if (driver?.createWorker) {
      return driver.createWorker(workerId, workerIndex);
    }
    return null;
  }

  private async executeWorkflow(params: {
    suiteId: string;
    workerId: string;
    workerIndex: number;
    wf: WorkflowSpec;
    worker: WorkflowCaptureWorker | null;
    outputDir: string;
    mode: string;
    theme?: string;
    defaultWidth: number;
    defaultHeight: number;
    defaultFps: number;
    asyncRender: boolean;
    plugins: OrchestratorLifecyclePlugin[];
    policyGate: PolicyGate;
    renderPool: RenderPool;
    recordsMap: Map<string, WorkflowAuditRecord>;
    pendingRenderTrackers: Array<Promise<void>>;
    onFailure: () => void;
  }): Promise<void> {
    const { wf } = params;
    const wfStartMs = Date.now();
    const targetKind: FSceneTargetKind = wf.targetKind ?? "web";
    const sessionId = `${wf.id}-${params.workerId}-${wfStartMs}`;
    const workflowMode = wf.mode ?? params.mode;
    const workflowTheme = wf.theme ?? params.theme;

    const record: WorkflowAuditRecord = {
      id: wf.id,
      name: wf.name,
      group: wf.group,
      targetKind,
      preset: wf.preset,
      status: "failed",
      error: null,
      timings: {
        prepareMs: 0,
        setupMs: 0,
        captureMs: 0,
        renderMs: 0,
        teardownMs: 0,
        totalMs: 0,
      },
      gates: {
        pageErrors: 0,
        consoleErrors: 0,
        httpErrors: 0,
        totalViolations: 0,
      },
      captureStats: null,
      artifacts: [],
      metadata: wf.metadata ? { ...wf.metadata } : undefined,
    };
    params.recordsMap.set(wf.id, record);

    const workflowEnv: Record<string, string> = {};
    const workflowMeta: Record<string, unknown> = { ...(wf.metadata ?? {}) };
    const hookContext: WorkflowHookContext = {
      suiteId: params.suiteId,
      sessionId,
      targetKind,
      outputDir: params.outputDir,
      workflow: wf,
      workerId: params.workerId,
      workerIndex: params.workerIndex,
      targetUrl: wf.url,
      env: workflowEnv,
      metadata: workflowMeta,
    };

    const startedWorkflowPlugins: OrchestratorLifecyclePlugin[] = [];
    const startedCapturePlugins: OrchestratorLifecyclePlugin[] = [];
    let deferredToRender = false;

    const finishWorkflowHooks = async (err?: unknown): Promise<void> => {
      const teardownT0 = Date.now();
      const afterCtx: WorkflowAfterContext = {
        ...hookContext,
        result: record,
        error: err,
      };
      for (let i = startedWorkflowPlugins.length - 1; i >= 0; i--) {
        const plugin = startedWorkflowPlugins[i];
        if (plugin?.afterWorkflow) {
          await runSafeHook(() => plugin.afterWorkflow?.(afterCtx));
        }
      }
      record.timings.teardownMs += Date.now() - teardownT0;
      record.timings.totalMs = Date.now() - wfStartMs;
    };

    const notifyPluginsError = async (err: unknown): Promise<void> => {
      for (const plugin of params.plugins) {
        if (plugin.onError) {
          await runSafeHook(() => plugin.onError?.(err, hookContext));
        }
      }
    };

    try {
      const setupT0 = Date.now();
      for (const plugin of params.plugins) {
        if (plugin.beforeWorkflow) {
          const overrides = await plugin.beforeWorkflow(hookContext);
          if (overrides?.targetUrl !== undefined) {
            hookContext.targetUrl = overrides.targetUrl;
          }
          if (overrides?.env) {
            Object.assign(hookContext.env, overrides.env);
          }
          if (overrides?.metadata) {
            Object.assign(hookContext.metadata, overrides.metadata);
          }
        }
        startedWorkflowPlugins.push(plugin);
      }

      const prepT0 = Date.now();
      let prepared: WorkflowPreparedRun = {};
      if (wf.prepare) {
        prepared = await wf.prepare({
          workflow: wf,
          workerId: params.workerId,
          workerIndex: params.workerIndex,
          outputDir: params.outputDir,
          theme: workflowTheme,
          targetUrl: hookContext.targetUrl,
          env: hookContext.env,
          metadata: hookContext.metadata,
        });
      }
      if (prepared.metadata) {
        Object.assign(hookContext.metadata, prepared.metadata);
      }
      record.timings.prepareMs = Date.now() - prepT0;

      const requestedWidth = prepared.width ?? wf.width ?? params.defaultWidth;
      const requestedHeight = prepared.height ?? wf.height ?? params.defaultHeight;
      const resolvedPolicy = await params.policyGate.resolveRenderConstraints({
        width: requestedWidth,
        height: requestedHeight,
        workers: 1,
        features: wf.features,
      });

      for (const plugin of params.plugins) {
        if (plugin.beforeCapture) {
          await plugin.beforeCapture(hookContext);
        }
        startedCapturePlugins.push(plugin);
      }
      record.timings.setupMs = Date.now() - setupT0 - record.timings.prepareMs;

      const captureRequest: CaptureWorkflowRequest = {
        sessionId,
        workerId: params.workerId,
        workerIndex: params.workerIndex,
        workflow: wf,
        targetKind,
        outputDir: params.outputDir,
        url: prepared.url ?? hookContext.targetUrl,
        actions: prepared.actions ?? wf.actions ?? [],
        execute: prepared.execute ?? wf.execute,
        width: resolvedPolicy.width,
        height: resolvedPolicy.height,
        fps: wf.fps ?? params.defaultFps,
        theme: workflowTheme,
        mode: workflowMode,
        strict: wf.strict !== false,
        allowSse: Boolean(wf.allowSse),
        initStorage: prepared.initStorage,
        allowedHttpErrors: prepared.allowedHttpErrors ?? wf.allowedHttpErrors ?? [],
        allowedConsoleErrors: prepared.allowedConsoleErrors ?? wf.allowedConsoleErrors ?? [],
        env: hookContext.env,
        metadata: hookContext.metadata,
      };

      const capT0 = Date.now();
      let captureResult: CaptureWorkflowResult;
      try {
        captureResult = await this.invokeCapture(captureRequest, params.worker);
      } finally {
        record.timings.captureMs = Date.now() - capT0;
        const capTeardownT0 = Date.now();
        for (let i = startedCapturePlugins.length - 1; i >= 0; i--) {
          const plugin = startedCapturePlugins[i];
          if (plugin?.afterCapture) {
            await runSafeHook(() => plugin.afterCapture?.(hookContext));
          }
        }
        record.timings.teardownMs += Date.now() - capTeardownT0;
      }

      if (captureResult.captureStats) {
        record.captureStats = captureResult.captureStats;
      }
      record.gates = buildGateCounts(captureResult.diagnostics);

      if (captureRequest.strict && record.gates.totalViolations > 0) {
        throw new Error(
          `Strict quality gate failed for "${wf.id}": ` +
            `${record.gates.pageErrors} pageErrors, ` +
            `${record.gates.consoleErrors} consoleErrors, ` +
            `${record.gates.httpErrors} httpErrors`,
        );
      }

      const renderJobPromise = params.renderPool.enqueue({
        id: `${sessionId}:render`,
        workflowId: wf.id,
        tempPaths: captureResult.tempPaths,
        run: async (signal) => {
          const startedRenderPlugins: OrchestratorLifecyclePlugin[] = [];
          try {
            for (const plugin of params.plugins) {
              if (plugin.beforeRender) {
                await plugin.beforeRender(hookContext);
              }
              startedRenderPlugins.push(plugin);
            }

            if (this.options.renderWorkflow) {
              const raw = await this.options.renderWorkflow({
                workflow: wf,
                capture: captureResult,
                outputDir: params.outputDir,
                mode: workflowMode,
                width: resolvedPolicy.width,
                height: resolvedPolicy.height,
                forceEvaluationWatermark: resolvedPolicy.forceEvaluationWatermark,
                entitlements: resolvedPolicy.entitlements,
                metadata: hookContext.metadata,
                signal,
              });
              return normalizeRenderOutput(raw);
            }

            const defaultArtifacts: EmittedArtifact[] = [];
            if (captureResult.fsceneDir) {
              defaultArtifacts.push({
                kind: "fscene",
                path: captureResult.fsceneDir,
                width: resolvedPolicy.width,
                height: resolvedPolicy.height,
              });
            }
            return { artifacts: defaultArtifacts };
          } finally {
            const renderTeardownT0 = Date.now();
            for (let i = startedRenderPlugins.length - 1; i >= 0; i--) {
              const plugin = startedRenderPlugins[i];
              if (plugin?.afterRender) {
                await runSafeHook(() => plugin.afterRender?.(hookContext));
              }
            }
            record.timings.teardownMs += Date.now() - renderTeardownT0;
          }
        },
      });

      const trackRender = renderJobPromise
        .then(async (renderRes) => {
          record.timings.renderMs = renderRes.renderMs;
          record.artifacts = renderRes.artifacts;
          record.status = "passed";
          await finishWorkflowHooks();
        })
        .catch(async (renderErr) => {
          record.status = "failed";
          record.error = toErrorMessage(renderErr);
          await notifyPluginsError(renderErr);
          await finishWorkflowHooks(renderErr);
          params.onFailure();
        });

      deferredToRender = true;
      if (params.asyncRender) {
        params.pendingRenderTrackers.push(trackRender);
      } else {
        await trackRender;
      }
    } catch (err) {
      const diag = extractErrorDiagnostics(err);
      if (diag) {
        record.gates = buildGateCounts(diag);
      }
      record.status = "failed";
      record.error = toErrorMessage(err);
      await notifyPluginsError(err);
      params.onFailure();
      if (!deferredToRender) {
        await finishWorkflowHooks(err);
      }
    }
  }

  private async invokeCapture(
    request: CaptureWorkflowRequest,
    worker: WorkflowCaptureWorker | null,
  ): Promise<CaptureWorkflowResult> {
    if (worker) {
      return worker.capture(request);
    }
    if (this.options.captureDriver?.capture) {
      return this.options.captureDriver.capture(request);
    }
    if (this.options.captureAdapterFactory) {
      const adapter = await this.options.captureAdapterFactory(request);
      return runWithCaptureAdapter(adapter, request);
    }
    throw new Error(
      `Workflow "${request.workflow.id}" cannot capture: provide captureDriver or captureAdapterFactory`,
    );
  }
}

function isFinitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

export function createWorkflowOrchestrator(
  options: WorkflowOrchestratorOptions,
): WorkflowOrchestrator {
  return new WorkflowOrchestrator(options);
}

export async function runWorkflowSuite(
  options: WorkflowOrchestratorOptions,
): Promise<WorkflowRunResult> {
  const orchestrator = new WorkflowOrchestrator(options);
  return orchestrator.run();
}
