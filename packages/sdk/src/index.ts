import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const SDK_VERSION = PRODUCT_VERSION;

export * from "@astrake/recorder-shared";

export {
  getActiveSession,
  interactWithPage,
  launchRecorderBrowser,
  readFSceneBundle,
  recordWebSession,
  resolveChromiumLaunchOptions,
  startRecording,
  stopRecording,
  WebCaptureAdapter,
  writeFSceneBundle,
  type ChromiumLaunchOptions,
  type StartWebRecordingOptions,
  type StartWebRecordingResult,
  type StopWebRecordingResult,
  type WebActionBase,
  type WebRecorderAction,
  type WebRecorderDiagnostics,
} from "@astrake/recorder-capture-web";

export {
  alignCaptions,
  captureWindowFrame,
  createNativeAiBridge,
  getNativeVersion,
  listCapturableWindows,
  loadNativeAddon,
  mixAudioTrack,
  NATIVE_BRIDGE_VERSION,
  planIdleHoldStretch,
  probeEncoders,
  renderMultiAspect,
  renderScene,
  resolveNativeBinaryPath,
  synthesizeSpeech,
  verifyMedia,
  type AlignCaptionsOptions,
  type AlignCaptionsResult,
  type CaptureWindowFrameOptions,
  type CaptureWindowFrameResult,
  type EncoderProbeResult,
  type MediaVerification,
  type MixAudioTrackOptions,
  type MixAudioTrackResult,
  type MultiAspectOutputSpec,
  type MultiAspectRenderResult,
  type OutputFormat,
  type PlatformTriple,
  type ProbedEncoder,
  type ProbeEncodersOptions,
  type RenderAspect,
  type RenderMultiAspectOptions,
  type RenderResult,
  type RenderSceneOptions,
  type SpringCameraOptions,
  type SynthesizeSpeechOptions,
  type SynthesizeSpeechResult,
  type TimeStretchPlan,
  type VerifyMediaOptions,
  type WindowInfo,
} from "@astrake/recorder-native-bridge";

export {
  fromPlaywrightTrace,
  withStudioCapture,
  type PlaywrightTraceImportOptions,
  type PlaywrightTraceImportResult,
  type StudioCaptureResult,
  type StudioCaptureSession,
  type WithStudioCaptureOptions,
} from "@astrake/recorder-trace-importer";

export {
  emitInteractiveEmbed,
  emitScormPackage,
  emitSopGuide,
  emitVideoSuite,
  type InteractiveEmbedOptions,
  type InteractiveEmbedResult,
  type ScormPackageOptions,
  type ScormPackageResult,
  type SopGuideOptions,
  type SopGuideResult,
  type VideoSuiteOptions,
  type VideoSuiteResult,
} from "@astrake/recorder-emitters";

export {
  createWorkflowOrchestrator,
  runWorkflowSuite,
  WorkflowOrchestrator,
  type AuditManifest,
  type OrchestratorLifecyclePlugin,
  type WorkflowOrchestratorOptions,
  type WorkflowRunResult,
  type WorkflowSpec,
  type WorkflowStepAction,
} from "@astrake/recorder-orchestrator";

export {
  createDefaultAiRegistry,
  LocalKokoroTtsProvider,
  LocalMoonshineAsrProvider,
  ModelManager,
  resolveLocalizedCues,
  resolveModelsDir,
} from "@astrake/recorder-ai";
