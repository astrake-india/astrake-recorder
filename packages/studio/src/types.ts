import { z } from "zod";

export const StudioModeSchema = z.enum(["demo", "walkthrough", "presentation", "showcase", "ad"]);
export type StudioMode = z.infer<typeof StudioModeSchema>;

export const StudioAspectSchema = z.enum(["16:9", "9:16", "1:1"]);
export type StudioAspect = z.infer<typeof StudioAspectSchema>;

export const StudioAudienceSchema = z.enum(["general", "eli5", "technical"]);
export type StudioAudience = z.infer<typeof StudioAudienceSchema>;

export const StudioBeatKindSchema = z.enum([
  "capture",
  "stage",
  "media",
  "hook",
  "stat",
  "compare",
  "callout",
  "device",
  "quote",
  "code",
  "cta",
]);
export type StudioBeatKind = z.infer<typeof StudioBeatKindSchema>;

export const StudioSceneVisualSchema = z.object({
  kind: StudioBeatKindSchema,
  raw: z.string(),
  source: z.string().optional(),
  headline: z.string().optional(),
  subtext: z.string().optional(),
  label: z.string().optional(),
  value: z.string().optional(),
  caption: z.string().optional(),
  credit: z.string().optional(),
  badge: z.string().optional(),
  leftHeading: z.string().optional(),
  leftItems: z.array(z.string()).optional(),
  rightHeading: z.string().optional(),
  rightItems: z.array(z.string()).optional(),
  codeTitle: z.string().optional(),
  codeLines: z.array(z.string()).optional(),
  deviceKind: z.enum(["browser", "laptop", "phone", "product-box", "macos-window"]).optional(),
  author: z.string().optional(),
  role: z.string().optional(),
  url: z.string().optional(),
  traceZip: z.string().optional(),
  actionsJson: z.string().optional(),
  actionsModule: z.string().optional(),
  cameraZoom: z.boolean().optional(),
  captureAudio: z.boolean().optional(),
  interceptSpeechSynthesis: z.boolean().optional(),
  pacing: z.enum(["calm", "snappy", "exact"]).optional(),
});
export type StudioSceneVisual = z.infer<typeof StudioSceneVisualSchema>;

export const StudioNarrationTurnSchema = z.object({
  id: z.string().min(1),
  sceneId: z.string().min(1),
  speaker: z.string().default("narrator"),
  anchorKind: z.enum(["scene", "offset", "action", "after"]).default("scene"),
  offsetSec: z.number().default(0),
  actionId: z.string().optional(),
  text: z.string().min(1),
  spokenText: z.string().optional(),
});
export type StudioNarrationTurn = z.infer<typeof StudioNarrationTurnSchema>;

export const StudioSceneSpecSchema = z.object({
  id: z.string().min(1),
  startSec: z.number().nonnegative().nullable(),
  endSec: z.number().nonnegative().nullable(),
  autoDurationSec: z.number().positive().optional(),
  visual: StudioSceneVisualSchema,
  note: z.string().default(""),
  narrationText: z.string().default(""),
  turns: z.array(StudioNarrationTurnSchema).default([]),
});
export type StudioSceneSpec = z.infer<typeof StudioSceneSpecSchema>;

export const StudioSoundCueSchema = z.object({
  raw: z.string(),
  sceneId: z.string().min(1),
  anchorWord: z.string().optional(),
  offsetSec: z.number().default(0),
  kind: z.string().min(1),
  gain: z.number().min(0).max(2).default(0.85),
  pan: z.number().min(-1).max(1).default(0),
});
export type StudioSoundCue = z.infer<typeof StudioSoundCueSchema>;

export const StudioProjectSpecSchema = z.object({
  title: z.string().default("Product Video"),
  slug: z.string().min(1),
  mode: StudioModeSchema.default("demo"),
  aspect: StudioAspectSchema.default("16:9"),
  audience: StudioAudienceSchema.default("general"),
  brandPresetOrPath: z.string().default("studio-dark"),
  maxDurationSec: z.number().positive().default(120),
  fps: z.number().positive().default(30),
  voice: z.string().default("kokoro:af_heart"),
  voices: z.record(z.string(), z.string()).default({}),
  voiceSpeed: z.number().min(0.5).max(2).default(1),
  locale: z.string().default("en-US"),
  allowLocaleFallback: z.boolean().default(false),
  pronunciations: z.record(z.string(), z.string()).default({}),
  ttsModule: z.string().optional(),
  cameraZoom: z.boolean().optional(),
  idleHoldMotion: z.enum(["none", "subtle", "ken-burns"]).optional(),
  pacing: z.enum(["calm", "snappy", "exact"]).optional(),
  qaProfile: z.enum(["cinematic", "dashboard"]).default("cinematic"),
  captions: z.enum(["auto", "on", "off"]).default("auto"),
  music: z.string().default("synth:clean"),
  musicLevelDb: z.number().default(-19),
  soundEffects: z.boolean().default(true),
  scenes: z.array(StudioSceneSpecSchema).min(1),
  soundCues: z.array(StudioSoundCueSchema).default([]),
  captionFixes: z.array(z.tuple([z.string(), z.string()])).default([]),
  emphasis: z.array(z.string()).default([]),
});
export type StudioProjectSpec = z.infer<typeof StudioProjectSpecSchema>;

export const StudioBrandThemeSchema = z.object({
  name: z.string().default("studio-dark"),
  background: z.string().default("#09090B"),
  surface: z.string().default("#15161B"),
  surfaceAlt: z.string().default("#1E2028"),
  border: z.string().default("rgba(255, 255, 255, 0.14)"),
  text: z.string().default("#F8FAFC"),
  muted: z.string().default("#94A3B8"),
  accent: z.string().default("#3B82F6"),
  accentSecondary: z.string().default("#38BDF8"),
  good: z.string().default("#10B981"),
  warn: z.string().default("#F59E0B"),
  danger: z.string().default("#EF4444"),
  fontFamily: z.string().default("Inter, ui-sans-serif, system-ui, sans-serif"),
  monoFontFamily: z.string().default("ui-monospace, SFMono-Regular, Menlo, monospace"),
  logoText: z.string().optional(),
  logoPath: z.string().optional(),
  bezelKind: z
    .enum(["none", "macos-window", "windows-window", "browser-chrome", "iphone", "pixel"])
    .default("macos-window"),
  captionPosition: z.enum(["bottom", "top", "center"]).default("bottom"),
  captionStyle: z.enum(["pill", "karaoke", "subtitle"]).default("pill"),
  paddingPx: z.number().int().nonnegative().default(40),
  borderRadiusPx: z.number().int().nonnegative().default(16),
  idleHoldMotion: z.enum(["none", "subtle", "ken-burns"]).optional(),
});
export type StudioBrandTheme = z.infer<typeof StudioBrandThemeSchema>;

export interface StudioQaCheck {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface StudioQaReport {
  readonly videoPath: string;
  readonly passed: boolean;
  readonly score: string;
  readonly checks: StudioQaCheck[];
  readonly contactSheetPath?: string;
  readonly openingSheetPath?: string;
  readonly cutPaths: string[];
  readonly reportMarkdownPath: string;
  readonly reportJsonPath: string;
}

export interface ReviewFeedbackItem {
  readonly id: string;
  readonly batchId: string;
  readonly timeSec: number;
  readonly sceneId?: string;
  readonly comment: string;
  readonly author?: string;
  readonly createdAt: string;
  readonly acknowledged: boolean;
}

export interface StudioPreviewResult {
  readonly projectDir: string;
  readonly previewDir: string;
  readonly contactSheetPath: string;
  readonly framePaths: string[];
  readonly durationSec: number;
}

export interface StudioRenderResult {
  readonly projectDir: string;
  readonly masterSceneDir: string;
  readonly videoPath: string;
  readonly aspect: StudioAspect;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationSec: number;
  readonly encoderUsed: string;
  readonly draft: boolean;
  readonly artifacts?: {
    readonly sopDir?: string;
    readonly interactiveDir?: string;
    readonly scormZip?: string;
    readonly chaptersPath?: string;
    readonly thumbnailPath?: string;
  };
}
