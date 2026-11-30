import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const CAPTURE_WEB_VERSION = PRODUCT_VERSION;

export {
  createCdpFrameRecorder,
  MonotonicFrameReorderBuffer,
  writeCdpManifest,
  type BufferedFrameInput,
  type CdpFrameRecorder,
  type CdpFrameRecorderOptions,
  type CdpFrameRecorderResult,
  type CdpScreencastFrameEvent,
  type EmittedOrderedFrame,
  type ReorderBufferOptions,
} from "./cdp/cdp-recorder.js";

export {
  computeKeystrokeDelay,
  createRng,
  DEFAULT_PACING_RULES,
  EXACT_PACING_PROFILE,
  moveMouseHuman,
  PACING_PROFILE,
  resolvePacingProfile,
  resolvePauseMs,
  resolveWaitMs,
  SNAPPY_PACING_PROFILE,
  typeHuman,
  type KeystrokeTrace,
  type PacingActionInput,
  type PacingMouseSession,
  type PacingPresetName,
} from "./pacing/pacing.js";

export {
  GENERIC_WEB_PRESET,
  IONIC_VUE_PRESET,
  REKA_UI_PRESET,
  resolveUiPreset,
  type BuiltinUiPresetName,
  type WebCalendarSelectors,
  type WebUiPreset,
} from "./presets/index.js";

export {
  buildDiagnosticError,
  getActiveSession,
  interactWithPage,
  launchRecorderBrowser,
  readFSceneBundle,
  recordWebSession,
  resolveChromiumLaunchOptions,
  startRecording,
  stopRecording,
  TelemetryCollector,
  WebCaptureAdapter,
  writeFSceneBundle,
  type ChromiumLaunchOptions,
  type StartWebRecordingOptions,
  type StartWebRecordingResult,
  type StopWebRecordingResult,
  type WebActionBase,
  type WebRecorderAction,
  type WebRecorderDiagnostics,
} from "./recorder.js";

export {
  createBrowserWorkerClient,
  resolveNodeExecutable,
  type BrowserWorkerClient,
  type BrowserWorkerClientOptions,
} from "./worker/browser-client.js";

export {
  buildZoomChains,
  buildZoomSegments,
  computeCropForBbox,
  planZoomCrops,
  type ZoomChain,
  type ZoomChainOptions,
  type ZoomChainTarget,
  type ZoomCrop,
  type ZoomCropPlan,
  type ZoomSegment,
  type ZoomTimelineInput,
} from "./zoom/chains.js";
