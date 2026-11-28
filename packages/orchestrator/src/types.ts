import type {
  CaptureAdapter,
  FSceneActionEvent,
  FSceneCaptureStats,
  FSceneManifest,
  FSceneTargetKind,
  LifecycleHookContext,
  LifecyclePlugin,
  PacingProfile,
  PolicyEntitlements,
  PolicyFeature,
  PolicyGate,
  PolicyTier,
  UiFrameworkPreset,
} from "@astrake/recorder-shared";

export interface EmittedArtifact {
  kind: string;
  path: string;
  format?: string;
  aspectRatio?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  byteSize?: number;
  metadata?: Record<string, unknown>;
}

export interface RenderJobOutcome {
  artifacts: EmittedArtifact[];
  metadata?: Record<string, unknown>;
}

export interface RenderJobResult {
  jobId: string;
  workflowId: string;
  ok: boolean;
  renderMs: number;
  artifacts: EmittedArtifact[];
  error?: string;
  aborted?: boolean;
  metadata?: Record<string, unknown>;
}

export interface RenderJobInput<TPayload = unknown> {
  id: string;
  workflowId: string;
  payload?: TPayload;
  run?: (signal: AbortSignal) => Promise<RenderJobOutcome | EmittedArtifact[] | undefined>;
  tempPaths?: string[];
  cleanupOnFinish?: boolean;
  onComplete?: (result: RenderJobResult) => Promise<void> | void;
  onError?: (error: Error, result: RenderJobResult) => Promise<void> | void;
}

export interface RenderPoolOptions<TPayload = unknown> {
  concurrency?: number;
  handler?: (
    job: RenderJobInput<TPayload>,
    signal: AbortSignal,
  ) => Promise<RenderJobOutcome | EmittedArtifact[] | undefined>;
  cleanupTemp?: (tempPath: string) => Promise<void> | void;
}

export interface RenderPoolStats {
  maxConcurrency: number;
  active: number;
  queued: number;
  completed: number;
  failed: number;
  abortedCount: number;
  closed: boolean;
  aborted: boolean;
}

export interface HostMetricsSnapshot {
  platform: NodeJS.Platform;
  arch: string;
  cpuCount: number;
  totalMemBytes: number;
  freeMemBytes: number;
  totalRamGB: number;
  freeRamGB: number;
}

export interface HostConcurrencyOptions {
  captureWorkers?: number | null;
  renderWorkers?: number | null;
  workflowCount?: number;
  maxAutoCaptureWorkers?: number;
  maxAutoRenderWorkers?: number;
  policyMaxWorkers?: number | null;
}

export interface ResolvedHostConcurrency {
  host: HostMetricsSnapshot;
  captureWorkers: number;
  renderWorkers: number;
  autoTunedCapture: boolean;
  autoTunedRender: boolean;
}

export interface WorkflowStepAction {
  type: FSceneActionEvent["type"];
  selector?: string;
  label?: string;
  value?: string;
  key?: string;
  url?: string;
  paceHint?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowExecutionContext {
  sessionId: string;
  workflow: WorkflowSpec;
  targetUrl?: string;
  theme?: string;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
  recordAction: (action: WorkflowStepAction) => Promise<void>;
  interact: (actions: WorkflowStepAction[]) => Promise<void>;
}

export interface WorkflowPrepareContext {
  workflow: WorkflowSpec;
  workerId: string;
  workerIndex: number;
  outputDir: string;
  theme?: string;
  targetUrl?: string;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface WorkflowPreparedRun {
  url?: string;
  actions?: WorkflowStepAction[];
  execute?: (context: WorkflowExecutionContext) => Promise<void> | void;
  width?: number;
  height?: number;
  initStorage?: Record<string, unknown>;
  allowedHttpErrors?: Array<string | RegExp>;
  allowedConsoleErrors?: Array<string | RegExp>;
  metadata?: Record<string, unknown>;
}

export interface WorkflowSpec {
  id: string;
  name?: string;
  group?: string;
  tags?: string[];
  targetKind?: FSceneTargetKind;
  preset?: string;
  width?: number;
  height?: number;
  fps?: number;
  theme?: string;
  mode?: string;
  pacing?: PacingProfile;
  uiPreset?: UiFrameworkPreset;
  features?: PolicyFeature[];
  strict?: boolean;
  allowSse?: boolean;
  allowedHttpErrors?: Array<string | RegExp>;
  allowedConsoleErrors?: Array<string | RegExp>;
  metadata?: Record<string, unknown>;
  url?: string;
  actions?: WorkflowStepAction[];
  execute?: (context: WorkflowExecutionContext) => Promise<void> | void;
  prepare?: (context: WorkflowPrepareContext) => Promise<WorkflowPreparedRun> | WorkflowPreparedRun;
}

export interface SuiteHookContext {
  suiteId: string;
  outputDir: string;
  mode: string;
  theme?: string;
  workflows: WorkflowSpec[];
  captureWorkers: number;
  renderWorkers: number;
  entitlements: PolicyEntitlements;
  metadata: Record<string, unknown>;
}

export interface SuiteAfterContext extends SuiteHookContext {
  manifest: AuditManifest;
}

export interface WorkflowHookContext extends LifecycleHookContext {
  suiteId: string;
  workflow: WorkflowSpec;
  workerId: string;
  workerIndex: number;
  targetUrl?: string;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface WorkflowPrepOverrides {
  targetUrl?: string;
  env?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface WorkflowAfterContext extends WorkflowHookContext {
  result: WorkflowAuditRecord;
  error?: unknown;
}

export interface OrchestratorLifecyclePlugin extends LifecyclePlugin {
  beforeSuite?(context: SuiteHookContext): Promise<void> | void;
  beforeWorkflow?(
    context: WorkflowHookContext,
  ): Promise<WorkflowPrepOverrides | undefined> | WorkflowPrepOverrides | undefined;
  afterWorkflow?(context: WorkflowAfterContext): Promise<void> | void;
  afterSuite?(context: SuiteAfterContext): Promise<void> | void;
}

export interface CaptureDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: string[];
}

export interface CaptureWorkflowRequest {
  sessionId: string;
  workerId: string;
  workerIndex: number;
  workflow: WorkflowSpec;
  targetKind: FSceneTargetKind;
  outputDir: string;
  url?: string;
  actions: WorkflowStepAction[];
  execute?: (context: WorkflowExecutionContext) => Promise<void> | void;
  width: number;
  height: number;
  fps: number;
  theme?: string;
  mode: string;
  strict: boolean;
  allowSse: boolean;
  initStorage?: Record<string, unknown>;
  allowedHttpErrors: Array<string | RegExp>;
  allowedConsoleErrors: Array<string | RegExp>;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface CaptureWorkflowResult {
  sessionId: string;
  fsceneDir?: string;
  manifest?: FSceneManifest;
  captureStats?: FSceneCaptureStats;
  diagnostics?: Partial<CaptureDiagnostics>;
  tempPaths?: string[];
  metadata?: Record<string, unknown>;
}

export interface WorkflowCaptureWorker {
  readonly workerId: string;
  capture(request: CaptureWorkflowRequest): Promise<CaptureWorkflowResult>;
  close?(): Promise<void> | void;
}

export interface WorkflowCaptureDriver {
  readonly id?: string;
  createWorker?(
    workerId: string,
    workerIndex: number,
  ): Promise<WorkflowCaptureWorker> | WorkflowCaptureWorker;
  capture?(request: CaptureWorkflowRequest): Promise<CaptureWorkflowResult>;
}

export interface WorkflowRenderRequest {
  workflow: WorkflowSpec;
  capture: CaptureWorkflowResult;
  outputDir: string;
  mode: string;
  width: number;
  height: number;
  forceEvaluationWatermark: boolean;
  entitlements: PolicyEntitlements;
  metadata: Record<string, unknown>;
  signal: AbortSignal;
}

export type WorkflowRenderHandler = (
  request: WorkflowRenderRequest,
) => Promise<RenderJobOutcome | EmittedArtifact[] | undefined>;

export interface WorkflowFilterOptions {
  filters?: string[];
  groupAliases?: Record<string, string[]>;
  predicate?: (workflow: WorkflowSpec) => boolean;
  allowEmptySelection?: boolean;
}

export interface WorkflowOrchestratorOptions {
  suiteId?: string;
  workflows: WorkflowSpec[];
  outputDir: string;
  manifestPath?: string;
  writeManifest?: boolean;
  mode?: string;
  theme?: string;
  defaultWidth?: number;
  defaultHeight?: number;
  defaultFps?: number;
  filters?: string[];
  groupAliases?: Record<string, string[]>;
  filterPredicate?: (workflow: WorkflowSpec) => boolean;
  allowEmptySelection?: boolean;
  captureWorkers?: number | null;
  renderWorkers?: number | null;
  maxAutoCaptureWorkers?: number;
  maxAutoRenderWorkers?: number;
  continueOnError?: boolean;
  asyncRender?: boolean;
  abortRenderOnFailure?: boolean;
  features?: PolicyFeature[];
  policyGate?: PolicyGate;
  plugins?: OrchestratorLifecyclePlugin[];
  captureDriver?: WorkflowCaptureDriver;
  captureAdapterFactory?: (
    request: CaptureWorkflowRequest,
  ) => Promise<CaptureAdapter> | CaptureAdapter;
  renderWorkflow?: WorkflowRenderHandler;
  cleanupTemp?: (tempPath: string) => Promise<void> | void;
  hostMetrics?: HostMetricsSnapshot;
  metadata?: Record<string, unknown>;
}

export interface WorkflowTimings {
  prepareMs: number;
  setupMs: number;
  captureMs: number;
  renderMs: number;
  teardownMs: number;
  totalMs: number;
}

export interface StrictGateCounts {
  pageErrors: number;
  consoleErrors: number;
  httpErrors: number;
  totalViolations: number;
}

export interface WorkflowAuditRecord {
  id: string;
  name?: string;
  group?: string;
  targetKind: FSceneTargetKind;
  preset?: string;
  status: "passed" | "failed" | "skipped";
  error: string | null;
  timings: WorkflowTimings;
  gates: StrictGateCounts;
  captureStats: FSceneCaptureStats | null;
  artifacts: EmittedArtifact[];
  metadata?: Record<string, unknown>;
}

export interface AuditManifest {
  schemaVersion: "1.0.0";
  productVersion: string;
  suiteId: string;
  generatedAt: string;
  mode: string;
  theme?: string;
  host: HostMetricsSnapshot;
  concurrency: {
    captureWorkers: number;
    renderWorkers: number;
    autoTunedCapture: boolean;
    autoTunedRender: boolean;
  };
  policy: {
    gateName: string;
    tier: PolicyTier;
    forceEvaluationWatermark: boolean;
    maxWorkers: number | null;
    maxWidth: number | null;
    maxHeight: number | null;
    whiteLabelAllowed: boolean;
    allowedFeatures: PolicyFeature[] | "all";
  };
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    totalWallClockMs: number;
    totalWallClockSec: number;
    totalArtifactDurationSec: number;
    totalArtifactsEmitted: number;
    totalGateViolations: number;
  };
  workflows: WorkflowAuditRecord[];
}

export interface AuditManifestInput {
  suiteId: string;
  mode: string;
  theme?: string;
  host: HostMetricsSnapshot;
  concurrency: AuditManifest["concurrency"];
  policy: AuditManifest["policy"];
  totalWallClockMs: number;
  workflows: WorkflowAuditRecord[];
  generatedAt?: string;
}

export interface WorkflowRunResult {
  manifest: AuditManifest;
  manifestPath: string | null;
  ok: boolean;
}
