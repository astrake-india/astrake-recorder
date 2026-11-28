import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface DesktopToolStatus {
  available: boolean;
  path: string | null;
  detail?: string;
}

export interface DesktopCapabilities {
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  hasGlobalFetch: boolean;
  hasGlobalWebSocket: boolean;
  electron: DesktopToolStatus;
  tauriDriver: DesktopToolStatus;
  webview2CdpSupported: boolean;
  osWindowCaptureBackend: string;
  notes: string[];
}

function commandExistsInPath(binName: string): Promise<string | null> {
  const pathEnv = process.env.PATH ?? "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      if (fs.existsSync(candidate)) {
        return Promise.resolve(candidate);
      }
    }
  }
  const probeCmd = process.platform === "win32" ? "where" : "which";
  return new Promise((resolve) => {
    execFile(probeCmd, [binName], { timeout: 2000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
      resolve(firstLine ? firstLine.trim() : null);
    });
  });
}

export async function detectDesktopCapabilities(options?: {
  electronPath?: string;
  tauriDriverPath?: string;
}): Promise<DesktopCapabilities> {
  const platform = process.platform;
  const electronOverride = options?.electronPath ?? process.env.ELECTRON_PATH;
  const tauriDriverOverride = options?.tauriDriverPath ?? process.env.TAURI_DRIVER_PATH;

  const electronPath =
    electronOverride && fs.existsSync(electronOverride)
      ? electronOverride
      : await commandExistsInPath("electron");

  const tauriDriverPath =
    tauriDriverOverride && fs.existsSync(tauriDriverOverride)
      ? tauriDriverOverride
      : await commandExistsInPath("tauri-driver");

  const hasGlobalFetch = typeof globalThis.fetch === "function";
  const hasGlobalWebSocket =
    typeof (globalThis as { WebSocket?: unknown }).WebSocket === "function";
  const webview2CdpSupported = platform === "win32";

  const osWindowCaptureBackend =
    platform === "win32"
      ? "WindowsGraphicsCapture / Win32 GDI"
      : platform === "darwin"
        ? "ScreenCaptureKit / CoreGraphics"
        : platform === "linux"
          ? process.env.WAYLAND_DISPLAY
            ? "PipeWire"
            : "X11"
          : "unsupported";

  const notes: string[] = [];
  if (!hasGlobalWebSocket) {
    notes.push("Global WebSocket unavailable; upgrade to Node >=22 or Bun >=1.3.");
  }
  if (platform === "win32") {
    notes.push("Tauri defaults to WebView2 CDP attach via WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.");
  } else {
    notes.push(
      `Tauri on ${platform} pairs tauri-driver (W3C WebDriver) with ${osWindowCaptureBackend}.`,
    );
  }

  return {
    platform,
    arch: process.arch,
    nodeVersion: process.version,
    hasGlobalFetch,
    hasGlobalWebSocket,
    electron: {
      available: Boolean(electronPath),
      path: electronPath,
      detail: electronPath
        ? "Electron binary detected"
        : "Pass executablePath or set ELECTRON_PATH",
    },
    tauriDriver: {
      available: Boolean(tauriDriverPath),
      path: tauriDriverPath,
      detail: tauriDriverPath
        ? "tauri-driver detected"
        : "Optional on Windows (WebView2 CDP); required for WebDriver mode on macOS/Linux",
    },
    webview2CdpSupported,
    osWindowCaptureBackend,
    notes,
  };
}
