import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  StartWebRecordingOptions,
  StartWebRecordingResult,
  StopWebRecordingResult,
  WebRecorderAction,
} from "../recorder.js";

export interface BrowserWorkerClientOptions {
  headless?: boolean;
  deviceScaleFactor?: number;
  nodeExecutable?: string;
  workerScriptPath?: string;
  initTimeoutMs?: number;
}

export interface BrowserWorkerClient {
  readonly version: string;
  readonly nodeExecutable: string;
  startRecording(
    params: Omit<StartWebRecordingOptions, "browser">,
  ): Promise<StartWebRecordingResult>;
  interact(sessionId: string, actions: WebRecorderAction[]): Promise<string[]>;
  stopRecording(sessionId: string): Promise<StopWebRecordingResult>;
  close(): Promise<void>;
}

interface PendingWaiter {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface RpcResponse {
  id: number | null;
  ok: boolean;
  result?: unknown;
  error?: { message?: string; stack?: string };
}

/**
 * Resolves the `node` executable cleanly across Windows and POSIX without using Bun runtime globals.
 */
export function resolveNodeExecutable(explicitPath?: string): string {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }

  const envNode = process.env.ASTRAKE_NODE_PATH || process.env.NODE_EXECUTABLE;
  if (envNode && fs.existsSync(envNode)) {
    return envNode;
  }

  const runningUnderBun = typeof process !== "undefined" && "bun" in process.versions;
  if (!runningUnderBun && process.execPath) {
    const base = path.basename(process.execPath).toLowerCase();
    if (base === "node" || base === "node.exe") {
      return process.execPath;
    }
  }

  const pathEnv = process.env.PATH || "";
  const candidates = process.platform === "win32" ? ["node.exe", "node.cmd", "node.bat"] : ["node"];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate);
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    }
  }

  if (process.platform === "win32") {
    const commonWinPaths = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
      path.join(
        process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
        "nodejs",
        "node.exe",
      ),
    ];
    for (const p of commonWinPaths) {
      if (fs.existsSync(p)) return p;
    }
  }

  throw new Error(
    "Node.js executable not found in PATH. Playwright browser workers require Node.js (especially on Windows).",
  );
}

function resolveWorkerScriptPath(explicitPath?: string): string {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }

  const currentFile =
    typeof __filename !== "undefined" ? __filename : fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);

  const candidates = [
    path.join(currentDir, "worker", "browser-worker.js"),
    path.join(currentDir, "browser-worker.js"),
    path.resolve(currentDir, "../../dist/worker/browser-worker.js"),
    path.resolve(currentDir, "../dist/worker/browser-worker.js"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Browser worker script not found. Run build first. Checked: ${candidates.join(", ")}`,
  );
}

/**
 * Spawns and manages a persistent Node Playwright browser-worker process over stdio JSON-RPC
 * using `node:child_process.spawn` so Playwright never hangs under Bun on Windows.
 */
export async function createBrowserWorkerClient(
  options: BrowserWorkerClientOptions = {},
): Promise<BrowserWorkerClient> {
  const headless = options.headless ?? process.env.HEADLESS !== "false";
  const nodeExecutable = resolveNodeExecutable(options.nodeExecutable);
  const workerScript = resolveWorkerScriptPath(options.workerScriptPath);

  const proc: ChildProcessWithoutNullStreams = spawn(nodeExecutable, [workerScript], {
    cwd: path.resolve(path.dirname(workerScript), ".."),
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let nextId = 1;
  const pending = new Map<number, PendingWaiter>();
  const stderrLogs: string[] = [];
  let stdoutBuffer = "";
  let exited = false;
  let exitCode: number | null = null;

  const exitPromise = new Promise<void>((resolve) => {
    proc.once("close", (code) => {
      exited = true;
      exitCode = code;
      failAllPending(
        `Browser worker exited (code ${code})${stderrLogs.length ? `: ${stderrLogs.join("")}` : ""}`,
      );
      resolve();
    });
  });

  function failAllPending(reason: string): void {
    const err = new Error(reason);
    for (const { reject } of pending.values()) {
      reject(err);
    }
    pending.clear();
  }

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let nlIdx = stdoutBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = stdoutBuffer.slice(0, nlIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      nlIdx = stdoutBuffer.indexOf("\n");
      if (!line) continue;

      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }

      if (msg.id == null) continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);

      if (msg.ok) {
        waiter.resolve(msg.result);
      } else {
        const err = new Error(msg.error?.message || "Browser worker RPC error");
        if (msg.error?.stack) {
          (err as Error & { remoteStack?: string }).remoteStack = msg.error.stack;
        }
        waiter.reject(err);
      }
    }
  });

  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (text: string) => {
    if (!text) return;
    stderrLogs.push(text);
    if (stderrLogs.length > 40) stderrLogs.shift();
  });

  proc.on("error", (err) => {
    exited = true;
    failAllPending(`Failed to spawn Node browser worker: ${err.message}`);
  });

  proc.stdin.on("error", (err) => {
    failAllPending(`Browser worker stdin error: ${err.message}`);
  });

  function call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 120_000,
  ): Promise<T> {
    if (exited || proc.exitCode !== null) {
      return Promise.reject(
        new Error(
          `Browser worker already exited (code ${exitCode ?? proc.exitCode}): ${stderrLogs.join("")}`,
        ),
      );
    }

    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Browser worker RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      const line = `${JSON.stringify({ id, method, params })}\n`;
      proc.stdin.write(line, (writeErr) => {
        if (writeErr && pending.has(id)) {
          pending.delete(id);
          clearTimeout(timer);
          reject(writeErr);
        }
      });
    });
  }

  const initInfo = await call<{ version: string; deviceScaleFactor: number }>(
    "init",
    {
      headless,
      deviceScaleFactor: options.deviceScaleFactor ?? 1,
    },
    options.initTimeoutMs ?? 60_000,
  );

  return {
    version: initInfo?.version || "unknown",
    nodeExecutable,
    startRecording: (params) =>
      call<StartWebRecordingResult>("startRecording", params as Record<string, unknown>, 120_000),
    interact: (sessionId, actions) => call<string[]>("interact", { sessionId, actions }, 300_000),
    stopRecording: (sessionId) =>
      call<StopWebRecordingResult>("stopRecording", { sessionId }, 120_000),
    async close() {
      try {
        await call("shutdown", {}, 10_000);
      } catch {
        try {
          proc.kill();
        } catch {
          // Ignore kill errors
        }
      }
      await exitPromise;
    },
  };
}
