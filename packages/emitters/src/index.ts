import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const EMITTERS_VERSION = PRODUCT_VERSION;

export {
  findFrameAtTimestamp,
  formatCaptionsToVtt,
  formatLocalizedActionDescription,
  isInteractiveStepAction,
  loadFSceneBundle,
  resolveActionCoordinates,
} from "./bundle-loader.js";
export { emitInteractiveEmbed } from "./interactive-embed.js";
export {
  annotateRgbaAndEncodePng,
  computeCropWindow,
  cropRgba,
  decodePngToRgba,
  encodeRgbaToPng,
  loadFrameRgba,
  type RgbaImage,
} from "./png-annotator.js";
export { emitScormPackage } from "./scorm-packager.js";
export { emitSopGuide } from "./sop-guide.js";
export { emitVideoSuite } from "./video-suite.js";
export type {
  InteractiveEmbedOptions,
  InteractiveEmbedResult,
  InteractiveEmbedStep,
  LoadedFSceneBundle,
  NativeBridgeRenderer,
  ScormChapterInput,
  ScormPackageOptions,
  ScormPackageResult,
  ScormQuizQuestion,
  ScormStandard,
  SopGuideOptions,
  SopGuideResult,
  SopMarkdownFlavor,
  SopStepItem,
  VideoSuiteOptions,
  VideoSuiteResult,
  VideoSuiteVariant,
} from "./types.js";
