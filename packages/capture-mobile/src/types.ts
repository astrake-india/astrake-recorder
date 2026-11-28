import { type ChildProcess, execFile, spawn } from "node:child_process";
import type { DomRect, FSceneBundle, FSceneCaptureStats } from "@astrake/recorder-shared";

export interface ExecCommandResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

export interface SpawnedProcessLike {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export interface MobileCommandRunner {
  exec(
    command: string,
    args: string[],
    options?: { timeoutMs?: number; env?: Record<string, string | undefined> },
  ): Promise<ExecCommandResult>;
  spawn(
    command: string,
    args: string[],
    options?: { env?: Record<string, string | undefined>; stdio?: "pipe" | "ignore" },
  ): SpawnedProcessLike;
}

export function createDefaultCommandRunner(): MobileCommandRunner {
  return {
    exec(command, args, options) {
      return new Promise((resolve) => {
        execFile(
          command,
          args,
          {
            encoding: "buffer",
            timeout: options?.timeoutMs ?? 15000,
            maxBuffer: 32 * 1024 * 1024,
            env: options?.env ? { ...process.env, ...options.env } : process.env,
          },
          (err, stdout, stderr) => {
            const code =
              err && typeof (err as { code?: unknown }).code === "number"
                ? (err as { code: number }).code
                : err
                  ? 1
                  : 0;
            resolve({
              stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
              stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
              exitCode: code,
            });
          },
        );
      });
    },
    spawn(command, args, options): ChildProcess {
      return spawn(command, args, {
        env: options?.env ? { ...process.env, ...options.env } : process.env,
        stdio: options?.stdio === "ignore" ? "ignore" : ["ignore", "pipe", "pipe"],
      });
    },
  };
}

export type MobileTouchStep =
  | {
      type: "tap";
      x: number;
      y: number;
      label?: string;
      selector?: string;
      bounds?: DomRect;
      durationMs?: number;
    }
  | {
      type: "swipe";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs?: number;
      label?: string;
      selector?: string;
    }
  | {
      type: "type";
      text: string;
      x?: number;
      y?: number;
      masked?: boolean;
      label?: string;
      selector?: string;
      bounds?: DomRect;
    }
  | {
      type: "press";
      key: string;
      keyCode?: number;
      label?: string;
    }
  | {
      type: "maestro";
      command: "tapOn" | "swipe" | "inputText" | "pressKey" | "assertVisible";
      point?: [number, number];
      start?: [number, number];
      end?: [number, number];
      text?: string;
      key?: string;
      bounds?: DomRect;
      label?: string;
      durationMs?: number;
    }
  | {
      type: "appium";
      action: "tap" | "swipe" | "sendKeys";
      x?: number;
      y?: number;
      endX?: number;
      endY?: number;
      text?: string;
      elementRect?: DomRect;
      label?: string;
      durationMs?: number;
    }
  | {
      type: "wait";
      ms: number;
    }
  | {
      type: "chapter";
      label: string;
    };

export interface MobileCaptureStopResult {
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  bundle: FSceneBundle;
  stats: FSceneCaptureStats;
  metadata?: Record<string, unknown>;
}
