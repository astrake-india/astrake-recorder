import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { RawNativeAddon } from "./types.js";

const req = createRequire(import.meta.url);

export type PlatformTriple =
  | "win32-x64-msvc"
  | "linux-x64-gnu"
  | "linux-arm64-gnu"
  | "darwin-arm64"
  | "darwin-x64";

export function getPlatformTriple(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTriple {
  if (platform === "win32" && arch === "x64") {
    return "win32-x64-msvc";
  }
  if (platform === "linux" && arch === "x64") {
    return "linux-x64-gnu";
  }
  if (platform === "linux" && arch === "arm64") {
    return "linux-arm64-gnu";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "darwin-arm64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "darwin-x64";
  }
  throw new Error(
    `Unsupported platform/arch for @astrake/recorder-native-bridge: ${platform}-${arch}`,
  );
}

function getModuleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function findWorkspaceRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    const cargoToml = path.join(current, "Cargo.toml");
    const npmDir = path.join(current, "npm");
    if (fs.existsSync(cargoToml) && fs.existsSync(npmDir)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function getCargoCdylibFilenames(platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return ["recorder_napi.dll"];
  }
  if (platform === "darwin") {
    return ["librecorder_napi.dylib", "recorder_napi.node"];
  }
  return ["librecorder_napi.so", "recorder_napi.node"];
}

/**
 * Resolves the native `.node` binary path across:
 * 1. `ASTRAKE_NATIVE_PATH` environment override
 * 2. Installed `@astrake/recorder-core-<triple>` optionalDependency package
 * 3. Monorepo `npm/core-<triple>/astrake-recorder-core.<triple>.node`
 * 4. Local Cargo target (`target/release` or `target/debug`)
 */
export function resolveNativeBinaryPath(): string {
  const envOverride = process.env.ASTRAKE_NATIVE_PATH;
  if (envOverride && fs.existsSync(envOverride)) {
    return path.resolve(envOverride);
  }

  const triple = getPlatformTriple();
  const pkgName = `@astrake/recorder-core-${triple}`;

  try {
    const resolved = req.resolve(pkgName);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  } catch {
    // Optional dependency package may not be installed during local monorepo dev
  }

  const workspaceRoot = findWorkspaceRoot(getModuleDir()) ?? findWorkspaceRoot(process.cwd());
  if (workspaceRoot) {
    const npmPkgDir = path.join(workspaceRoot, "npm", `core-${triple}`);
    for (const filename of [
      `astrake-recorder-core.${triple}.node`,
      `recorder-core.${triple}.node`,
    ]) {
      const candidate = path.join(npmPkgDir, filename);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    for (const profile of ["release", "debug"]) {
      for (const libName of getCargoCdylibFilenames(process.platform)) {
        const candidate = path.join(workspaceRoot, "target", profile, libName);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  throw new Error(
    `Could not locate native addon for ${triple}. Expected package "${pkgName}" or built binary in npm/core-${triple}/astrake-recorder-core.${triple}.node`,
  );
}

let cachedAddon: RawNativeAddon | null = null;

export function loadNativeAddon(): RawNativeAddon {
  if (cachedAddon) {
    return cachedAddon;
  }
  const binaryPath = resolveNativeBinaryPath();
  const loaded = req(binaryPath) as RawNativeAddon;
  cachedAddon = loaded;
  return loaded;
}
