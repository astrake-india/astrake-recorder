import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CaptureAdapter,
  CaptureSessionConfig,
  DomRect,
  FSceneActionEvent,
  FSceneCaptureStats,
  FSceneFrameEntry,
  FSceneFrameFormat,
  FSceneTarget,
} from "@astrake/recorder-shared";
import {
  CdpScreencastCollector,
  type CdpTargetDescriptor,
  CdpWebSocketClient,
  type DesktopScriptAction,
  type FetchLike,
  type WebSocketConstructor,
  dispatchCdpAction,
  findFreeTcpPort,
  resolveFetch,
  waitForCdpWebSocketUrl,
} from "./cdp-client.js";
import type { DesktopCaptureStopResult, SpawnProcessFn } from "./electron-adapter.js";
import {
  DesktopTelemetryCollector,
  computeFrameSha256,
  frameExtensionForFormat,
  writeFSceneBundle,
} from "./fscene-writer.js";
import { MonotonicFrameReorderBuffer } from "./reorder-buffer.js";

export type TauriCaptureMode = "auto" | "cdp-webview2" | "webdriver";

export interface OsWindowFrameSnapshot {
  data: Uint8Array;
  format: FSceneFrameFormat;
  width: number;
  height: number;
  timestampMs?: number;
}

export type OsWindowCaptureHook = (context: {
  sessionId: string;
  windowTitle?: string;
  frameIndex: number;
}) => Promise<OsWindowFrameSnapshot>;

export interface TauriCaptureOptions {
  /** Path to the Tauri application binary. */
  executablePath?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Force `"cdp-webview2"` (Windows WebView2) or `"webdriver"` (macOS/Linux `tauri-driver`). */
  mode?: TauriCaptureMode;
  /** Override host platform detection (primarily for cross-platform testing). */
  platform?: NodeJS.Platform;
  /** Existing CDP debugging port (Windows WebView2). */
  debuggingPort?: number;
  wsEndpoint?: string;
  targetFilter?: (target: CdpTargetDescriptor) => boolean;
  /** W3C WebDriver HTTP base URL (`tauri-driver`, e.g. `http://127.0.0.1:4444`). */
  webdriverUrl?: string;
  /** Path to `tauri-driver` binary if spawning WebDriver automatically. */
  tauriDriverPath?: string;
  /** OS-window frame hook paired with WebDriver action telemetry on macOS/Linux. */
  osWindowCaptureHook?: OsWindowCaptureHook;
  /** Polling interval (ms) when capturing via OS-window hook in WebDriver mode. */
  captureIntervalMs?: number;
  title?: string;
  appId?: string;
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  quality?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  startupTimeoutMs?: number;
  spawnFn?: SpawnProcessFn;
  fetchFn?: FetchLike;
  WebSocketCtor?: WebSocketConstructor;
}

export class TauriCaptureAdapter implements CaptureAdapter {
  readonly id = "capture-tauri";
  readonly targetKind = "tauri" as const;

  private config: CaptureSessionConfig | null = null;
  private resolvedMode: "cdp-webview2" | "webdriver" = "cdp-webview2";
  private cdp: CdpWebSocketClient | null = null;
  private collector: CdpScreencastCollector | null = null;
  private telemetry: DesktopTelemetryCollector | null = null;
  private childProcess: ChildProcess | null = null;
  private driverProcess: ChildProcess | null = null;
  private activeTarget: FSceneTarget = { kind: "tauri", platform: process.platform };
  private lastResult: DesktopCaptureStopResult | null = null;

  // WebDriver + OS-window capture state
  private webdriverBaseUrl = "";
  private webdriverSessionId: string | null = null;
  private wdReorderBuffer: MonotonicFrameReorderBuffer | null = null;
  private wdFrames: FSceneFrameEntry[] = [];
  private wdWriteChain: Promise<void> = Promise.resolve();
  private wdCaptureTimer: ReturnType<typeof setInterval> | null = null;
  private wdCaptureInFlight = false;
  private wdFrameSeq = 0;
  private wdStartedAtMs = 0;

  constructor(private readonly options: TauriCaptureOptions = {}) {}

  private resolveActiveMode(): "cdp-webview2" | "webdriver" {
    const mode = this.options.mode ?? "auto";
    if (mode === "cdp-webview2" || mode === "webdriver") {
      return mode;
    }
    const platform = this.options.platform ?? process.platform;
    return platform === "win32" ? "cdp-webview2" : "webdriver";
  }

  async start(config: CaptureSessionConfig): Promise<void> {
    this.config = config;
    this.lastResult = null;
    this.resolvedMode = this.resolveActiveMode();
    const platform = this.options.platform ?? process.platform;
    this.activeTarget = {
      kind: "tauri",
      title: this.options.title ?? "Tauri App",
      appId: this.options.appId,
      platform,
    };

    if (this.resolvedMode === "cdp-webview2") {
      await this.startWebView2Cdp(config);
    } else {
      await this.startWebDriverAndOsHook(config);
    }
  }

  private async startWebView2Cdp(config: CaptureSessionConfig): Promise<void> {
    this.telemetry = new DesktopTelemetryCollector(Date.now());
    let port = this.options.debuggingPort;
    if (!this.options.wsEndpoint && !port) {
      if (!this.options.executablePath) {
        throw new Error(
          "TauriCaptureAdapter (cdp-webview2) requires executablePath, debuggingPort, or wsEndpoint",
        );
      }
      port = await findFreeTcpPort();
      const existingArgs =
        this.options.env?.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS ??
        process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS ??
        "";
      const webview2Args = `${existingArgs} --remote-debugging-port=${port}`.trim();

      const spawnFn = this.options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
      this.childProcess = spawnFn(this.options.executablePath, this.options.args ?? [], {
        cwd: this.options.cwd,
        env: {
          ...process.env,
          ...this.options.env,
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: webview2Args,
        },
        stdio: "ignore",
      });
    }

    const { wsUrl, target } = await waitForCdpWebSocketUrl({
      port,
      wsEndpoint: this.options.wsEndpoint,
      targetFilter: this.options.targetFilter,
      timeoutMs: this.options.startupTimeoutMs ?? 15000,
      fetchFn: this.options.fetchFn,
    });

    this.activeTarget = {
      ...this.activeTarget,
      title: this.options.title ?? target?.title ?? this.activeTarget.title,
      url: target?.url,
    };

    const cdp = new CdpWebSocketClient(this.options.WebSocketCtor);
    await cdp.connect(wsUrl, this.options.startupTimeoutMs ?? 10000);
    this.cdp = cdp;

    const collector = new CdpScreencastCollector({
      cdp,
      bundleDir: config.outputDir,
      viewport: config.viewport,
      format: this.options.format ?? "webp",
      quality: this.options.quality ?? 90,
      maxFramesInFlight: this.options.maxFramesInFlight ?? 3,
      holdoutMs: this.options.holdoutMs ?? 180,
      onFrame: config.onFrame,
    });
    this.collector = collector;
    await collector.start();
  }

  private async startWebDriverAndOsHook(config: CaptureSessionConfig): Promise<void> {
    const fetchFn = resolveFetch(this.options.fetchFn);
    let baseUrl = this.options.webdriverUrl?.replace(/\/+$/, "");

    if (!baseUrl) {
      const driverPort = await findFreeTcpPort();
      const driverBin = this.options.tauriDriverPath ?? "tauri-driver";
      const spawnFn = this.options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
      this.driverProcess = spawnFn(driverBin, ["--port", String(driverPort)], {
        cwd: this.options.cwd,
        env: { ...process.env, ...this.options.env },
        stdio: "ignore",
      });
      baseUrl = `http://127.0.0.1:${driverPort}`;
    }
    this.webdriverBaseUrl = baseUrl;

    const capabilities: Record<string, unknown> = {
      alwaysMatch: {
        ...(this.options.executablePath
          ? { "tauri:options": { application: this.options.executablePath } }
          : {}),
      },
    };

    const sessionRes = await this.wdRequest<{ sessionId?: string; value?: { sessionId?: string } }>(
      fetchFn,
      "POST",
      "/session",
      { capabilities },
    );
    const sessionId = sessionRes.sessionId ?? sessionRes.value?.sessionId;
    if (!sessionId) {
      throw new Error("tauri-driver POST /session did not return a sessionId");
    }
    this.webdriverSessionId = sessionId;

    this.wdStartedAtMs = Date.now();
    this.telemetry = new DesktopTelemetryCollector(this.wdStartedAtMs);
    this.wdFrames = [];
    this.wdFrameSeq = 0;

    const framesDir = path.join(config.outputDir, "frames");
    await fs.mkdir(framesDir, { recursive: true });

    let activeFormat: FSceneFrameFormat = this.options.format ?? "png";
    this.wdReorderBuffer = new MonotonicFrameReorderBuffer({
      maxFramesInFlight: this.options.maxFramesInFlight ?? 3,
      holdoutMs: this.options.holdoutMs ?? 120,
      onEmit: (emitted) => {
        const ext = frameExtensionForFormat(activeFormat);
        const fileName = `frame-${String(emitted.index).padStart(6, "0")}.${ext}`;
        const relPath = `frames/${fileName}`;
        const absPath = path.join(framesDir, fileName);
        this.wdFrames.push({
          index: emitted.index,
          timestampMs: emitted.timestampMs,
          path: relPath,
          format: activeFormat,
          width: emitted.width,
          height: emitted.height,
          byteSize: emitted.data.byteLength,
          sha256: computeFrameSha256(emitted.data),
          monotonicSeq: emitted.monotonicSeq,
        });
        this.wdWriteChain = this.wdWriteChain.then(async () => {
          await fs.writeFile(absPath, emitted.data);
          await config.onFrame({
            frameBuffer: emitted.data,
            timestampMs: emitted.timestampMs,
            format: activeFormat,
            width: emitted.width,
            height: emitted.height,
            monotonicSeq: emitted.monotonicSeq,
          });
        });
      },
    });

    const captureFrameNow = async (isFrame0: boolean): Promise<void> => {
      const snap = await this.captureWebDriverOrOsFrame(fetchFn, config);
      activeFormat = snap.format;
      if (isFrame0) {
        this.wdReorderBuffer?.seedFrame0(snap.data, snap.width, snap.height);
      } else {
        const nowMs = Date.now();
        const tsMs = snap.timestampMs ?? Math.max(1, nowMs - this.wdStartedAtMs);
        this.wdReorderBuffer?.push({
          sortKey: tsMs,
          timestampMs: tsMs,
          data: snap.data,
          width: snap.width,
          height: snap.height,
          arrivedAtMs: nowMs,
        });
        this.wdReorderBuffer?.flush(false, nowMs);
      }
    };

    await captureFrameNow(true);
    const intervalMs = this.options.captureIntervalMs ?? 100;
    this.wdCaptureTimer = setInterval(() => {
      if (this.wdCaptureInFlight) return;
      this.wdCaptureInFlight = true;
      captureFrameNow(false)
        .catch(() => {})
        .finally(() => {
          this.wdCaptureInFlight = false;
        });
    }, intervalMs);
    this.wdCaptureTimer.unref?.();
  }

  private async captureWebDriverOrOsFrame(
    fetchFn: FetchLike,
    config: CaptureSessionConfig,
  ): Promise<OsWindowFrameSnapshot> {
    const idx = this.wdFrameSeq++;
    if (this.options.osWindowCaptureHook) {
      return await this.options.osWindowCaptureHook({
        sessionId: config.sessionId,
        windowTitle: this.options.title,
        frameIndex: idx,
      });
    }
    if (!this.webdriverSessionId) {
      throw new Error("WebDriver session is not active");
    }
    const shot = await this.wdRequest<{ value?: string }>(
      fetchFn,
      "GET",
      `/session/${this.webdriverSessionId}/screenshot`,
    );
    const b64 = shot.value ?? "";
    return {
      data: Buffer.from(b64, "base64"),
      format: "png",
      width: config.viewport.width,
      height: config.viewport.height,
    };
  }

  private async wdRequest<T>(
    fetchFn: FetchLike,
    method: "GET" | "POST" | "DELETE",
    route: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetchFn(`${this.webdriverBaseUrl}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`W3C WebDriver ${method} ${route} failed (${res.status}): ${txt}`);
    }
    return (await res.json()) as T;
  }

  async runActions(actions: DesktopScriptAction[]): Promise<FSceneActionEvent[]> {
    if (!this.telemetry) {
      throw new Error("TauriCaptureAdapter has not been started");
    }
    if (this.resolvedMode === "cdp-webview2") {
      if (!this.cdp) {
        throw new Error("TauriCaptureAdapter CDP connection not initialized");
      }
      const executed: FSceneActionEvent[] = [];
      for (const action of actions) {
        const ev = await dispatchCdpAction({
          cdp: this.cdp,
          telemetry: this.telemetry,
          action,
          target: this.activeTarget,
        });
        executed.push(ev);
        if (this.config?.onTelemetry) {
          await this.config.onTelemetry({ action: ev, targetRect: ev.rect });
        }
      }
      return executed;
    }

    const fetchFn = resolveFetch(this.options.fetchFn);
    const executed: FSceneActionEvent[] = [];
    for (const action of actions) {
      const ev = await this.dispatchWebDriverAction(fetchFn, action);
      executed.push(ev);
      if (this.config?.onTelemetry) {
        await this.config.onTelemetry({ action: ev, targetRect: ev.rect });
      }
    }
    return executed;
  }

  private async findWdElement(
    fetchFn: FetchLike,
    selector: string,
  ): Promise<{ elementId: string; rect?: DomRect }> {
    const sid = this.webdriverSessionId;
    if (!sid) throw new Error("WebDriver session not initialized");
    const found = await this.wdRequest<{ value?: Record<string, string> }>(
      fetchFn,
      "POST",
      `/session/${sid}/element`,
      { using: "css selector", value: selector },
    );
    const valueObj = found.value ?? {};
    const elementId = valueObj["element-6066-11e4-a52e-4f735466cecf"] ?? valueObj.ELEMENT ?? "";
    if (!elementId) {
      throw new Error(`WebDriver could not locate selector: ${selector}`);
    }
    let rect: DomRect | undefined;
    try {
      const rectRes = await this.wdRequest<{ value?: DomRect }>(
        fetchFn,
        "GET",
        `/session/${sid}/element/${elementId}/rect`,
      );
      if (rectRes.value) {
        rect = rectRes.value;
      }
    } catch {
      // Optional rect query
    }
    return { elementId, rect };
  }

  private async dispatchWebDriverAction(
    fetchFn: FetchLike,
    action: DesktopScriptAction,
  ): Promise<FSceneActionEvent> {
    if (!this.telemetry || !this.webdriverSessionId) {
      throw new Error("TauriCaptureAdapter WebDriver session not initialized");
    }
    const sid = this.webdriverSessionId;
    const telemetry = this.telemetry;
    const startTs = telemetry.elapsedMs();
    const id = telemetry.nextActionId(action.type);

    if (action.type === "wait") {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, action.ms)));
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "wait",
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "chapter") {
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        type: "chapter",
        label: action.label,
        selector: action.selector,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "navigate") {
      await this.wdRequest(fetchFn, "POST", `/session/${sid}/url`, { url: action.url });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "navigate",
        url: action.url,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "evaluate") {
      await this.wdRequest(fetchFn, "POST", `/session/${sid}/execute/sync`, {
        script: action.script,
        args: [],
      });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "custom",
        label: action.label ?? "evaluate",
      };
      telemetry.recordAction(ev);
      return ev;
    }

    const located = action.selector
      ? await this.findWdElement(fetchFn, action.selector)
      : { elementId: "", rect: undefined };
    const rect = located.rect;
    const centerX =
      "x" in action && typeof action.x === "number"
        ? action.x
        : rect
          ? rect.x + rect.width / 2
          : telemetry.getLastPointer().x;
    const centerY =
      "y" in action && typeof action.y === "number"
        ? action.y
        : rect
          ? rect.y + rect.height / 2
          : telemetry.getLastPointer().y;

    if (
      action.type === "click" ||
      action.type === "dblclick" ||
      action.type === "rightClick" ||
      action.type === "hover"
    ) {
      telemetry.recordPointerMoveTo(
        centerX,
        centerY,
        action.durationMs ?? 180,
        telemetry.elapsedMs(),
        rect,
      );
      if (located.elementId && action.type === "click") {
        await this.wdRequest(
          fetchFn,
          "POST",
          `/session/${sid}/element/${located.elementId}/click`,
          {},
        );
      } else {
        await this.wdRequest(fetchFn, "POST", `/session/${sid}/actions`, {
          actions: [
            {
              type: "pointer",
              id: "mouse",
              parameters: { pointerType: "mouse" },
              actions: [
                {
                  type: "pointerMove",
                  duration: 0,
                  x: Math.round(centerX),
                  y: Math.round(centerY),
                },
                ...(action.type === "hover"
                  ? []
                  : [
                      { type: "pointerDown", button: action.type === "rightClick" ? 2 : 0 },
                      { type: "pointerUp", button: action.type === "rightClick" ? 2 : 0 },
                    ]),
              ],
            },
          ],
        });
      }
      if (action.type !== "hover") {
        const btn = action.type === "rightClick" ? "right" : "left";
        telemetry.recordPointerState({
          x: centerX,
          y: centerY,
          state: "down",
          button: btn,
          targetRect: rect,
        });
        telemetry.recordPointerState({
          x: centerX,
          y: centerY,
          state: "up",
          button: btn,
          targetRect: rect,
        });
      }
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: action.type,
        selector: action.selector,
        label: action.label,
        rect,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "type" || action.type === "clear" || action.type === "pinInput") {
      if (rect) {
        telemetry.recordPointerMoveTo(centerX, centerY, 120, telemetry.elapsedMs(), rect);
      }
      if (located.elementId && (action.type === "clear" || action.clear)) {
        await this.wdRequest(
          fetchFn,
          "POST",
          `/session/${sid}/element/${located.elementId}/clear`,
          {},
        ).catch(() => {});
      }
      const text = action.text ?? "";
      if (located.elementId && action.type !== "clear" && text.length > 0) {
        await this.wdRequest(
          fetchFn,
          "POST",
          `/session/${sid}/element/${located.elementId}/value`,
          { text, value: text.split("") },
        );
      }
      for (const ch of text) {
        telemetry.recordKeystroke({
          timestampMs: telemetry.elapsedMs(),
          key: action.masked ? "*" : ch,
          text: action.masked ? "*" : ch,
          masked: Boolean(action.masked),
          targetRect: rect,
        });
      }
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: action.type,
        selector: action.selector,
        label: action.label,
        value: action.masked ? "***" : action.text,
        rect,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "press") {
      await this.wdRequest(fetchFn, "POST", `/session/${sid}/actions`, {
        actions: [
          {
            type: "key",
            id: "keyboard",
            actions: [
              { type: "keyDown", value: action.key },
              { type: "keyUp", value: action.key },
            ],
          },
        ],
      });
      telemetry.recordKeystroke({
        timestampMs: telemetry.elapsedMs(),
        key: action.key,
        code: action.code,
        masked: false,
        targetRect: rect,
      });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "press",
        key: action.key,
        selector: action.selector,
        label: action.label,
        rect,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (action.type === "scroll") {
      await this.wdRequest(fetchFn, "POST", `/session/${sid}/actions`, {
        actions: [
          {
            type: "wheel",
            id: "wheel",
            actions: [
              {
                type: "scroll",
                x: Math.round(centerX),
                y: Math.round(centerY),
                deltaX: action.deltaX ?? 0,
                deltaY: action.deltaY ?? 240,
              },
            ],
          },
        ],
      });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "scroll",
        selector: action.selector,
        rect,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    throw new Error(
      `Unsupported Tauri WebDriver action type: ${(action as { type: string }).type}`,
    );
  }

  async recordAction(event: FSceneActionEvent): Promise<void> {
    if (!this.telemetry) {
      throw new Error("TauriCaptureAdapter has not been started");
    }
    this.telemetry.recordAction(event);
    if (this.config?.onTelemetry) {
      await this.config.onTelemetry({ action: event, targetRect: event.rect });
    }
  }

  getStats(): FSceneCaptureStats {
    if (this.resolvedMode === "cdp-webview2") {
      return (
        this.collector?.getStats() ?? {
          receivedFrames: 0,
          emittedFrames: 0,
          reorderedFrames: 0,
          droppedOutOfOrderFrames: 0,
        }
      );
    }
    return (
      this.wdReorderBuffer?.getStats() ?? {
        receivedFrames: 0,
        emittedFrames: 0,
        reorderedFrames: 0,
        droppedOutOfOrderFrames: 0,
      }
    );
  }

  getLastResult(): DesktopCaptureStopResult | null {
    return this.lastResult;
  }

  async stop(): Promise<FSceneCaptureStats> {
    if (!this.config || !this.telemetry) {
      throw new Error("TauriCaptureAdapter has not been started");
    }

    if (this.resolvedMode === "cdp-webview2") {
      if (!this.collector) {
        throw new Error("TauriCaptureAdapter CDP collector not started");
      }
      const res = await this.collector.stop();
      await this.cdp?.close();
      this.cdp = null;
      if (this.childProcess && !this.childProcess.killed) {
        this.childProcess.kill("SIGTERM");
      }
      this.childProcess = null;

      const written = await writeFSceneBundle({
        bundleDir: this.config.outputDir,
        sessionId: this.config.sessionId,
        target: this.activeTarget,
        viewport: this.config.viewport,
        durationMs: res.durationMs,
        nominalFps: this.config.fps ?? 60,
        frames: res.frames,
        timeline: this.telemetry.toTimeline(),
        captureStats: res.stats,
      });
      this.lastResult = { ...written, stats: res.stats };
      return res.stats;
    }

    // WebDriver + OS-window hook teardown
    if (this.wdCaptureTimer) {
      clearInterval(this.wdCaptureTimer);
      this.wdCaptureTimer = null;
    }
    while (this.wdCaptureInFlight) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const fetchFn = resolveFetch(this.options.fetchFn);
    if (this.webdriverSessionId) {
      await this.wdRequest(fetchFn, "DELETE", `/session/${this.webdriverSessionId}`).catch(
        () => {},
      );
      this.webdriverSessionId = null;
    }
    if (this.driverProcess && !this.driverProcess.killed) {
      this.driverProcess.kill("SIGTERM");
    }
    this.driverProcess = null;

    if (!this.wdReorderBuffer) {
      throw new Error("TauriCaptureAdapter reorder buffer missing");
    }
    this.wdReorderBuffer.flush(true, Date.now());
    const finalDurationMs = Math.max(
      this.wdReorderBuffer.getLastEmittedTimestampMs() + 40,
      Date.now() - this.wdStartedAtMs,
    );
    this.wdReorderBuffer.emitTailHold(
      finalDurationMs,
      this.config.viewport.width,
      this.config.viewport.height,
    );
    await this.wdWriteChain;

    const stats = this.wdReorderBuffer.getStats();
    const written = await writeFSceneBundle({
      bundleDir: this.config.outputDir,
      sessionId: this.config.sessionId,
      target: this.activeTarget,
      viewport: this.config.viewport,
      durationMs: Math.max(0, this.wdReorderBuffer.getLastEmittedTimestampMs()),
      nominalFps: this.config.fps ?? 60,
      frames: [...this.wdFrames],
      timeline: this.telemetry.toTimeline(),
      captureStats: stats,
    });
    this.lastResult = { ...written, stats };
    return stats;
  }
}
