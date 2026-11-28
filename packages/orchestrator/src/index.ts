import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const ORCHESTRATOR_VERSION = PRODUCT_VERSION;

export { collectHostMetrics, resolveHostConcurrency } from "./host-metrics.js";
export {
  AUDIT_MANIFEST_SCHEMA_VERSION,
  buildAuditManifest,
  writeAuditManifest,
} from "./manifest.js";
export {
  WorkflowOrchestrator,
  createWorkflowOrchestrator,
  runWorkflowSuite,
} from "./orchestrator.js";
export { RenderPool, createRenderPool } from "./render-pool.js";
export { selectWorkflows } from "./workflow-filter.js";

export type {
  AuditManifest,
  AuditManifestInput,
  CaptureDiagnostics,
  CaptureWorkflowRequest,
  CaptureWorkflowResult,
  EmittedArtifact,
  HostConcurrencyOptions,
  HostMetricsSnapshot,
  OrchestratorLifecyclePlugin,
  RenderJobInput,
  RenderJobOutcome,
  RenderJobResult,
  RenderPoolOptions,
  RenderPoolStats,
  ResolvedHostConcurrency,
  StrictGateCounts,
  SuiteAfterContext,
  SuiteHookContext,
  WorkflowAfterContext,
  WorkflowAuditRecord,
  WorkflowCaptureDriver,
  WorkflowCaptureWorker,
  WorkflowExecutionContext,
  WorkflowFilterOptions,
  WorkflowHookContext,
  WorkflowOrchestratorOptions,
  WorkflowPrepOverrides,
  WorkflowPrepareContext,
  WorkflowPreparedRun,
  WorkflowRenderHandler,
  WorkflowRenderRequest,
  WorkflowRunResult,
  WorkflowSpec,
  WorkflowStepAction,
  WorkflowTimings,
} from "./types.js";
