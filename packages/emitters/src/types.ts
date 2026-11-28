import type {
  MultiAspectRenderResult,
  RenderResult,
  SpringCameraOptions,
  renderMultiAspect,
  renderScene,
} from "@astrake/recorder-native-bridge";
import type {
  BrandKit,
  DomRect,
  FSceneActionEvent,
  FSceneFrameEntry,
  FSceneManifest,
  FSceneTimeline,
} from "@astrake/recorder-shared";

export interface LoadedFSceneBundle {
  sceneDir: string;
  manifest: FSceneManifest;
  timeline: FSceneTimeline;
}

export type VideoSuiteVariant =
  | "plain"
  | "studio-16x9"
  | "reels-9x16"
  | "social-1x1"
  | "preview-gif"
  | "preview-webp";

export interface NativeBridgeRenderer {
  renderScene: typeof renderScene;
  renderMultiAspect: typeof renderMultiAspect;
}

export interface VideoSuiteOptions {
  /** Which output variants to produce (defaults to all 6). */
  variants?: VideoSuiteVariant[];
  /** Brand Kit applied to studio-16x9, reels-9x16, social-1x1, and previews. */
  brandKit?: Partial<BrandKit> | BrandKit;
  /** Brand Kit applied to `plain.mp4` (defaults to clean unbranded config). */
  plainBrandKit?: Partial<BrandKit> | BrandKit;
  /** Output FPS for MP4 renders (default `30`). */
  fps?: number;
  /** FPS for animated GIF/WebP previews (default `12`). */
  previewFps?: number;
  /** Width for `preview.gif` / `preview.webp` (default `480`). */
  previewWidth?: number;
  /** Height for `preview.gif` / `preview.webp` (default `270`). */
  previewHeight?: number;
  /** Spring camera parameters. */
  spring?: SpringCameraOptions;
  /** Enable spring camera zoom on studio outputs (default `true`). */
  enableCameraZoom?: boolean;
  /** Caption locale passed to native compositor. */
  captionLocale?: string;
  /** Optional ffmpeg binary path override. */
  ffmpegPath?: string;
  /** Preferred hardware/LGPL encoder override. */
  preferredEncoder?: string;
  /** Verify output media with ffprobe (default `true`). */
  verify?: boolean;
  /** Optional narration/audio file path muxed into MP4 outputs. */
  audioPath?: string;
  /** Optional renderer override (primarily for mocked tests). */
  renderer?: NativeBridgeRenderer;
}

export interface VideoSuiteResult {
  outputDir: string;
  results: Partial<Record<VideoSuiteVariant, RenderResult>>;
  multiAspect?: MultiAspectRenderResult;
  totalDurationMs: number;
}

export type SopMarkdownFlavor =
  | "generic"
  | "docusaurus"
  | "mintlify"
  | "gitbook"
  | "confluence"
  | "notion";

export interface SopStepItem {
  stepNumber: number;
  actionId: string;
  timestampMs: number;
  title: string;
  description: string;
  actionType: FSceneActionEvent["type"];
  selector?: string;
  value?: string;
  url?: string;
  calloutPoint: { x: number; y: number };
  cropRect: DomRect;
  targetRect?: DomRect;
  imageRelPath: string;
  imagePath: string;
  chapterTitle?: string;
}

export interface SopGuideOptions {
  /** Guide document title (defaults to `manifest.target.title` or `"Walkthrough Guide"`). */
  title?: string;
  /** Locale for step description templates & narration cues (default `"en-US"`). */
  locale?: string;
  /** Output formats to emit (default `["markdown", "html"]`). */
  formats?: Array<"markdown" | "html">;
  /** Markdown dialect/frontmatter style (default `"generic"`). */
  markdownFlavor?: SopMarkdownFlavor;
  /** Whether to crop annotated keyframe PNGs around target regions (default `true`). */
  cropToTarget?: boolean;
  /** Padding around target rect when cropping (default `180`). */
  cropPaddingPx?: number;
  /** Minimum cropped image width/height (default `640x360`). */
  minCropSize?: { width: number; height: number };
  /** Callout ring primary color (default `"#EF4444"`). */
  calloutColor?: string;
  /** Optional ffmpeg binary path for decoding JPEG/WebP source frames into annotated PNGs. */
  ffmpegPath?: string;
  /** Optional custom formatter for localized step descriptions. */
  formatStepDescription?: (action: FSceneActionEvent, locale: string, stepNumber: number) => string;
}

export interface SopGuideResult {
  outputDir: string;
  markdownPath?: string;
  htmlPath?: string;
  assetsDir: string;
  steps: SopStepItem[];
}

export interface InteractiveEmbedStep {
  stepNumber: number;
  actionId: string;
  timestampMs: number;
  title: string;
  description: string;
  actionType: FSceneActionEvent["type"];
  x: number;
  y: number;
  xPercent: number;
  yPercent: number;
  targetRect?: DomRect;
  frameWidth: number;
  frameHeight: number;
  imageSrc: string;
}

export interface InteractiveEmbedOptions {
  /** Title displayed in the interactive player header. */
  title?: string;
  /** Locale for step instructions (default `"en-US"`). */
  locale?: string;
  /** Output HTML filename inside `outputDir` (default `"index.html"`). */
  filename?: string;
  /** Embed frame images as base64 data URIs for single-file portability (default `true`). */
  inlineImages?: boolean;
  /** Accent color CSS hex value (default `"#38BDF8"`). */
  accentColor?: string;
  /** Theme polarity (`"dark"` | `"light"`, default `"dark"`). */
  theme?: "dark" | "light";
}

export interface InteractiveEmbedResult {
  outputDir: string;
  htmlPath: string;
  stepCount: number;
  steps: InteractiveEmbedStep[];
}

export type ScormStandard = "scorm-1.2" | "scorm-2004" | "xapi";

export interface ScormQuizQuestion {
  id: string;
  prompt: string;
  choices: string[];
  correctIndex: number;
  explanation?: string;
}

export interface ScormChapterInput {
  id?: string;
  title: string;
  description?: string;
  videoPath?: string;
  startMs?: number;
  endMs?: number;
}

export interface ScormPackageOptions {
  /** Course identifier in `imsmanifest.xml` / `tincan.xml`. */
  courseId?: string;
  /** Course title. */
  title?: string;
  /** Course description. */
  description?: string;
  /** Packaging standard (default `"scorm-2004"`). */
  standard?: ScormStandard;
  /** Primary locale (default `"en-US"`). */
  locale?: string;
  /** Minimum quiz mastery score percent (0-100, default `80`). */
  masteryScore?: number;
  /** Optional rendered MP4 video path bundled into the primary chapter. */
  videoPath?: string;
  /** Optional explicit chapter definitions with optional per-chapter MP4 paths. */
  chapters?: ScormChapterInput[];
  /** Optional knowledge-check questions (auto-generated from actions if omitted). */
  quizQuestions?: ScormQuizQuestion[];
  /** Also include `tincan.xml` even when targeting SCORM 1.2/2004 (default `false`, always `true` for `"xapi"`). */
  includeTinCanXml?: boolean;
}

export interface ScormPackageResult {
  zipPath: string;
  standard: ScormStandard;
  courseId: string;
  entryCount: number;
  entries: string[];
  chapterCount: number;
  quizCount: number;
}
