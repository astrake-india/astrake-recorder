import fs from "node:fs";
import path from "node:path";
import { type MobileCommandRunner, createDefaultCommandRunner } from "./types.js";

export interface MobileToolCheck {
  available: boolean;
  path: string | null;
  version?: string;
  detail?: string;
}

export interface MobileCapabilities {
  platform: NodeJS.Platform;
  adb: MobileToolCheck;
  scrcpyServer: MobileToolCheck;
  xcrunSimctl: MobileToolCheck;
  ffmpeg: MobileToolCheck;
  notes: string[];
}

function findBinaryInPath(binName: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function findScrcpyServerJar(explicitPath?: string): string | null {
  const candidates = [
    explicitPath,
    process.env.SCRCPY_SERVER_PATH,
    process.env.SCRCPY_SERVER_JAR,
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
    "/usr/share/scrcpy/scrcpy-server",
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const scrcpyBin = findBinaryInPath("scrcpy");
  if (scrcpyBin) {
    const siblingJar = path.join(path.dirname(scrcpyBin), "scrcpy-server");
    if (fs.existsSync(siblingJar)) {
      return siblingJar;
    }
  }
  return null;
}

export async function detectMobileCapabilities(options?: {
  adbPath?: string;
  scrcpyServerJarPath?: string;
  ffmpegPath?: string;
  commandRunner?: MobileCommandRunner;
  platform?: NodeJS.Platform;
}): Promise<MobileCapabilities> {
  const platform = options?.platform ?? process.platform;
  const runner = options?.commandRunner ?? createDefaultCommandRunner();

  const adbBin = options?.adbPath ?? findBinaryInPath("adb") ?? "adb";
  let adbCheck: MobileToolCheck = {
    available: false,
    path: findBinaryInPath("adb"),
    detail: "adb not found on PATH",
  };
  try {
    const adbRes = await runner.exec(adbBin, ["version"], { timeoutMs: 3000 });
    if (adbRes.exitCode === 0) {
      const firstLine = adbRes.stdout.toString("utf8").split(/\r?\n/)[0]?.trim();
      adbCheck = {
        available: true,
        path: adbBin === "adb" ? (findBinaryInPath("adb") ?? "adb") : adbBin,
        version: firstLine,
      };
    }
  } catch {
    // adb missing
  }

  const jarPath = findScrcpyServerJar(options?.scrcpyServerJarPath);
  const scrcpyServer: MobileToolCheck = {
    available: Boolean(jarPath),
    path: jarPath,
    detail: jarPath
      ? "Apache-2.0 scrcpy-server detected"
      : "Set SCRCPY_SERVER_PATH or scrcpyServerJarPath (falls back to adb screenrecord/screencap)",
  };

  let xcrunSimctl: MobileToolCheck;
  if (platform !== "darwin") {
    xcrunSimctl = {
      available: false,
      path: null,
      detail: `iOS Simulator requires macOS (darwin); current host is ${platform}`,
    };
  } else {
    try {
      const simRes = await runner.exec("xcrun", ["simctl", "help"], { timeoutMs: 3000 });
      xcrunSimctl = {
        available: simRes.exitCode === 0,
        path: findBinaryInPath("xcrun") ?? "xcrun",
        detail:
          simRes.exitCode === 0
            ? "Xcode xcrun simctl available"
            : simRes.stderr.toString("utf8").trim(),
      };
    } catch {
      xcrunSimctl = {
        available: false,
        path: null,
        detail: "Xcode Command Line Tools (xcrun simctl) not detected",
      };
    }
  }

  const ffmpegBin = options?.ffmpegPath ?? findBinaryInPath("ffmpeg") ?? "ffmpeg";
  let ffmpegCheck: MobileToolCheck = {
    available: false,
    path: findBinaryInPath("ffmpeg"),
  };
  try {
    const ffRes = await runner.exec(ffmpegBin, ["-version"], { timeoutMs: 3000 });
    if (ffRes.exitCode === 0) {
      ffmpegCheck = {
        available: true,
        path: ffmpegBin === "ffmpeg" ? (findBinaryInPath("ffmpeg") ?? "ffmpeg") : ffmpegBin,
        version: ffRes.stdout.toString("utf8").split(/\r?\n/)[0]?.trim(),
      };
    }
  } catch {
    // ffmpeg optional
  }

  const notes: string[] = [];
  if (!adbCheck.available) {
    notes.push("Install Android Platform Tools (adb) for Android device/emulator capture.");
  }
  if (platform !== "darwin") {
    notes.push("iOS Simulator capture is disabled on non-macOS hosts.");
  }

  return {
    platform,
    adb: adbCheck,
    scrcpyServer,
    xcrunSimctl,
    ffmpeg: ffmpegCheck,
    notes,
  };
}
