import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type BrandKit, DEFAULT_BRAND_KIT, parseBrandKit } from "@astrake/recorder-shared";
import { type StudioBrandTheme, StudioBrandThemeSchema } from "./types.js";

export const BUILTIN_BRAND_PRESETS: Record<string, StudioBrandTheme> = {
  "studio-dark": StudioBrandThemeSchema.parse({
    name: "studio-dark",
    background: "#09090B",
    surface: "#15161B",
    surfaceAlt: "#1E2028",
    border: "rgba(255, 255, 255, 0.14)",
    text: "#F8FAFC",
    muted: "#94A3B8",
    accent: "#3B82F6",
    accentSecondary: "#38BDF8",
    bezelKind: "macos-window",
  }),
  "studio-light": StudioBrandThemeSchema.parse({
    name: "studio-light",
    background: "#F8FAFC",
    surface: "#FFFFFF",
    surfaceAlt: "#F1F5F9",
    border: "rgba(15, 23, 42, 0.12)",
    text: "#0F172A",
    muted: "#475569",
    accent: "#2563EB",
    accentSecondary: "#0284C7",
    bezelKind: "browser-chrome",
  }),
  "editorial-paper": StudioBrandThemeSchema.parse({
    name: "editorial-paper",
    background: "#FAF7F2",
    surface: "#FFFDF9",
    surfaceAlt: "#F2ECE1",
    border: "rgba(28, 25, 23, 0.14)",
    text: "#1C1917",
    muted: "#57534E",
    accent: "#BE123C",
    accentSecondary: "#D97706",
    bezelKind: "macos-window",
  }),
  "product-blueprint": StudioBrandThemeSchema.parse({
    name: "product-blueprint",
    background: "#0B1628",
    surface: "#11223D",
    surfaceAlt: "#172D50",
    border: "rgba(96, 165, 250, 0.28)",
    text: "#F1F5F9",
    muted: "#93C5FD",
    accent: "#38BDF8",
    accentSecondary: "#818CF8",
    bezelKind: "browser-chrome",
  }),
};

export interface ResolveStudioBrandOptions {
  readonly brandFlagOrPath?: string;
  readonly projectDir?: string;
  readonly presetName?: string;
}

function tryReadJsonFile(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

export function resolveStudioBrand(options: ResolveStudioBrandOptions = {}): StudioBrandTheme {
  const candidates = [options.brandFlagOrPath, options.presetName];
  for (const cand of candidates) {
    if (!cand) continue;
    const preset = BUILTIN_BRAND_PRESETS[cand.trim().toLowerCase()];
    if (preset) {
      return preset;
    }
    const resolved = path.resolve(cand);
    const data = tryReadJsonFile(resolved);
    if (data) {
      return StudioBrandThemeSchema.parse(data);
    }
  }

  if (options.projectDir) {
    const localBrand = tryReadJsonFile(path.join(options.projectDir, "brand.json"));
    if (localBrand) {
      return StudioBrandThemeSchema.parse(localBrand);
    }
  }

  const userBrand = tryReadJsonFile(
    path.join(os.homedir(), ".config", "astrake-recorder", "brand.json"),
  );
  if (userBrand) {
    return StudioBrandThemeSchema.parse(userBrand);
  }

  return BUILTIN_BRAND_PRESETS["studio-dark"] ?? StudioBrandThemeSchema.parse({});
}

export function brandToCssVars(brand: StudioBrandTheme): Record<string, string> {
  return {
    "--st-bg": brand.background,
    "--st-surface": brand.surface,
    "--st-surface-alt": brand.surfaceAlt,
    "--st-border": brand.border,
    "--st-text": brand.text,
    "--st-muted": brand.muted,
    "--st-accent": brand.accent,
    "--st-accent-2": brand.accentSecondary,
    "--st-good": brand.good,
    "--st-warn": brand.warn,
    "--st-danger": brand.danger,
    "--st-font": brand.fontFamily,
    "--st-mono": brand.monoFontFamily,
    "--st-radius": `${brand.borderRadiusPx}px`,
  };
}

export function brandToRecorderBrandKit(
  brand: StudioBrandTheme,
  options: { captionsEnabled?: boolean; fullBleed?: boolean } = {},
): BrandKit {
  const isLight = brand.name.includes("light") || brand.name.includes("paper");
  const fullBleed = options.fullBleed ?? false;
  return parseBrandKit({
    ...DEFAULT_BRAND_KIT,
    backdrop: {
      kind: fullBleed ? "solid" : "gradient",
      colors: fullBleed ? [brand.background] : [brand.background, brand.surfaceAlt],
      angleDeg: 135,
      paddingPx: fullBleed ? 0 : brand.paddingPx,
      borderRadiusPx: fullBleed ? 0 : brand.borderRadiusPx,
    },
    bezel: {
      kind: fullBleed ? "none" : brand.bezelKind,
      theme: isLight ? "light" : "dark",
      showTrafficLights: !fullBleed,
    },
    shadow: {
      ...DEFAULT_BRAND_KIT.shadow,
      enabled: !fullBleed,
    },
    captions: {
      enabled: options.captionsEnabled ?? true,
      position: brand.captionPosition,
      style: brand.captionStyle,
      fontFamily: "Inter",
      fontSizePx: 28,
      textColor: "#FFFFFF",
      highlightColor: brand.accentSecondary,
      backgroundColor: "rgba(9, 9, 11, 0.84)",
      maxLines: 2,
    },
    lowerThird: {
      enabled: !fullBleed,
      position: "bottom-left",
      fontFamily: "Inter",
      backgroundColor: brand.surface,
      textColor: brand.text,
      accentColor: brand.accent,
      durationMs: 2800,
    },
    watermark: brand.logoText
      ? {
          enabled: true,
          text: brand.logoText,
          position: "top-right",
          opacity: 0.72,
          scale: 1,
          marginPx: 24,
        }
      : DEFAULT_BRAND_KIT.watermark,
  });
}
