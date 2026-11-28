import fs from "node:fs";
import { type ListedModelPack, ModelManager } from "@astrake/recorder-ai";
import {
  type DesktopCapabilities,
  detectDesktopCapabilities,
} from "@astrake/recorder-capture-desktop";
import {
  type MobileCapabilities,
  detectMobileCapabilities,
} from "@astrake/recorder-capture-mobile";
import { resolveChromiumLaunchOptions } from "@astrake/recorder-capture-web";
import {
  type EncoderProbeResult,
  getNativeVersion,
  probeEncoders,
  resolveNativeBinaryPath,
} from "@astrake/recorder-native-bridge";
import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export interface DoctorReport {
  productVersion: string;
  runtime: {
    engine: "bun" | "node";
    version: string;
    platform: NodeJS.Platform;
    arch: string;
  };
  nativeAddon: {
    available: boolean;
    version: string | null;
    binaryPath: string | null;
    error?: string;
  };
  encoders: EncoderProbeResult | null;
  encoderError?: string;
  playwright: {
    available: boolean;
    executablePath: string | null;
    channel: string | null;
    error?: string;
  };
  desktop: DesktopCapabilities;
  mobile: MobileCapabilities;
  models: {
    modelsDir: string;
    packs: ListedModelPack[];
  };
}

function detectRuntime(): DoctorReport["runtime"] {
  const versions = process.versions as Record<string, string | undefined>;
  const isBun = typeof versions.bun === "string";
  return {
    engine: isBun ? "bun" : "node",
    version: isBun ? (versions.bun ?? process.version) : process.version,
    platform: process.platform,
    arch: process.arch,
  };
}

function checkPlaywrightChromium(): DoctorReport["playwright"] {
  try {
    const opts = resolveChromiumLaunchOptions({ headless: true });
    const executablePath = opts?.executablePath ?? null;
    const channel = opts?.channel ?? null;
    const available = Boolean(
      (executablePath && fs.existsSync(executablePath)) || (!executablePath && !channel),
    );
    return {
      available,
      executablePath,
      channel,
    };
  } catch (err) {
    return {
      available: false,
      executablePath: null,
      channel: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Collects native addon, encoder, Playwright Chromium, desktop/mobile capture,
 * and local AI model cache diagnostics.
 */
export async function collectDoctorReport(options?: {
  modelsDir?: string;
  ffmpegPath?: string;
}): Promise<DoctorReport> {
  let nativeAddon: DoctorReport["nativeAddon"];
  try {
    const binaryPath = resolveNativeBinaryPath();
    const version = getNativeVersion();
    nativeAddon = {
      available: true,
      version,
      binaryPath,
    };
  } catch (err) {
    nativeAddon = {
      available: false,
      version: null,
      binaryPath: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let encoders: EncoderProbeResult | null = null;
  let encoderError: string | undefined;
  if (nativeAddon.available) {
    try {
      encoders = await probeEncoders(
        options?.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : undefined,
      );
    } catch (err) {
      encoderError = err instanceof Error ? err.message : String(err);
    }
  }

  const manager = new ModelManager({ modelsDir: options?.modelsDir });
  const [desktop, mobile, packs] = await Promise.all([
    detectDesktopCapabilities(),
    detectMobileCapabilities(options?.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : undefined),
    manager.listModels(),
  ]);

  return {
    productVersion: PRODUCT_VERSION,
    runtime: detectRuntime(),
    nativeAddon,
    encoders,
    ...(encoderError ? { encoderError } : {}),
    playwright: checkPlaywrightChromium(),
    desktop,
    mobile,
    models: {
      modelsDir: manager.modelsDir,
      packs,
    },
  };
}
