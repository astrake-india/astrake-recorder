import { z } from "zod";

export const BRAND_KIT_SCHEMA_VERSION = "1.0.0" as const;

export const SlateConfigSchema = z.object({
  enabled: z.boolean().default(false),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  logoPath: z.string().optional(),
  durationMs: z.number().int().nonnegative().default(2000),
  background: z.string().default("#09090B"),
  textColor: z.string().default("#FAFAFA"),
  accentColor: z.string().default("#3B82F6"),
  transition: z.enum(["none", "fade", "slide-up"]).default("fade"),
});
export type SlateConfig = z.infer<typeof SlateConfigSchema>;

export const BackdropConfigSchema = z.object({
  kind: z.enum(["solid", "gradient", "wallpaper"]).default("gradient"),
  colors: z.array(z.string()).min(1).default(["#0F172A", "#1E293B"]),
  angleDeg: z.number().min(0).max(360).default(135),
  imagePath: z.string().optional(),
  paddingPx: z.number().int().nonnegative().default(48),
  borderRadiusPx: z.number().int().nonnegative().default(16),
});
export type BackdropConfig = z.infer<typeof BackdropConfigSchema>;

export const DeviceBezelSchema = z.object({
  kind: z
    .enum(["none", "macos-window", "windows-window", "browser-chrome", "iphone", "pixel"])
    .default("macos-window"),
  theme: z.enum(["dark", "light"]).default("dark"),
  showTrafficLights: z.boolean().default(true),
  titleBarText: z.string().optional(),
});
export type DeviceBezel = z.infer<typeof DeviceBezelSchema>;

export const ShadowConfigSchema = z.object({
  enabled: z.boolean().default(true),
  blurPx: z.number().nonnegative().default(36),
  spreadPx: z.number().default(0),
  offsetX: z.number().default(0),
  offsetY: z.number().default(18),
  color: z.string().default("rgba(0, 0, 0, 0.45)"),
});
export type ShadowConfig = z.infer<typeof ShadowConfigSchema>;

export const CursorThemeSchema = z.object({
  style: z.enum(["macos", "windows", "pointer", "highlight-ring"]).default("macos"),
  sizePx: z.number().positive().default(24),
  smoothing: z.enum(["spring", "linear", "none"]).default("spring"),
  motionBlur: z.boolean().default(true),
  clickRippleColor: z.string().default("rgba(59, 130, 246, 0.45)"),
  clickRippleRadiusPx: z.number().positive().default(28),
});
export type CursorTheme = z.infer<typeof CursorThemeSchema>;

export const CaptionStyleSchema = z.object({
  enabled: z.boolean().default(true),
  position: z.enum(["bottom", "top", "center"]).default("bottom"),
  style: z.enum(["pill", "karaoke", "subtitle"]).default("pill"),
  fontFamily: z.string().default("Inter"),
  fontSizePx: z.number().positive().default(28),
  textColor: z.string().default("#FFFFFF"),
  highlightColor: z.string().default("#38BDF8"),
  backgroundColor: z.string().default("rgba(15, 23, 42, 0.82)"),
  maxLines: z.number().int().min(1).max(4).default(2),
});
export type CaptionStyle = z.infer<typeof CaptionStyleSchema>;

export const LowerThirdSchema = z.object({
  enabled: z.boolean().default(true),
  position: z.enum(["bottom-left", "bottom-right", "top-left"]).default("bottom-left"),
  fontFamily: z.string().default("Inter"),
  backgroundColor: z.string().default("rgba(15, 23, 42, 0.88)"),
  textColor: z.string().default("#F8FAFC"),
  accentColor: z.string().default("#3B82F6"),
  durationMs: z.number().int().positive().default(3000),
});
export type LowerThird = z.infer<typeof LowerThirdSchema>;

export const KeyboardHudSchema = z.object({
  enabled: z.boolean().default(true),
  position: z.enum(["bottom-center", "bottom-right", "top-right"]).default("bottom-center"),
  theme: z.enum(["dark", "light"]).default("dark"),
  maskSensitive: z.boolean().default(true),
});
export type KeyboardHud = z.infer<typeof KeyboardHudSchema>;

export const UserCornerWatermarkSchema = z.object({
  enabled: z.boolean().default(false),
  imagePath: z.string().optional(),
  text: z.string().optional(),
  position: z
    .enum(["top-left", "top-right", "bottom-left", "bottom-right"])
    .default("bottom-right"),
  opacity: z.number().min(0).max(1).default(0.75),
  scale: z.number().positive().default(1),
  marginPx: z.number().int().nonnegative().default(24),
});
export type UserCornerWatermark = z.infer<typeof UserCornerWatermarkSchema>;

export const BrandKitSchema = z.object({
  schemaVersion: z.literal(BRAND_KIT_SCHEMA_VERSION).default(BRAND_KIT_SCHEMA_VERSION),
  name: z.string().min(1).default("default-studio"),
  introSlate: SlateConfigSchema.default({}),
  outroSlate: SlateConfigSchema.default({}),
  backdrop: BackdropConfigSchema.default({}),
  bezel: DeviceBezelSchema.default({}),
  shadow: ShadowConfigSchema.default({}),
  cursor: CursorThemeSchema.default({}),
  captions: CaptionStyleSchema.default({}),
  lowerThirds: LowerThirdSchema.default({}),
  keyboardHud: KeyboardHudSchema.default({}),
  watermark: UserCornerWatermarkSchema.default({}),
});
export type BrandKit = z.infer<typeof BrandKitSchema>;

export const DEFAULT_BRAND_KIT: BrandKit = BrandKitSchema.parse({});

export function parseBrandKit(input: unknown): BrandKit {
  return BrandKitSchema.parse(input);
}
