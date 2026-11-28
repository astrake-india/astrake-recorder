import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const TRACE_IMPORTER_VERSION = PRODUCT_VERSION;

export { fromPlaywrightTrace } from "./from-playwright-trace.js";
export { detectImageInfo, type DetectedImageInfo } from "./image-info.js";
export {
  parsePlaywrightTraceEntries,
  type ParsedPlaywrightTrace,
  type ParsedTraceAction,
  type ParsedTraceFrame,
} from "./trace-parser.js";
export {
  buildTimelineCompressionPlan,
  synthesizeCursorTrajectory,
  synthesizeKeystrokesFromActions,
  type TimelineCompressionPlan,
  type TimeSegment,
} from "./trajectory.js";
export { withStudioCapture } from "./with-studio-capture.js";
export type {
  PlaywrightTraceImportOptions,
  PlaywrightTraceImportResult,
  StudioCaptureResult,
  StudioCaptureSession,
  WithStudioCaptureOptions,
} from "./types.js";
