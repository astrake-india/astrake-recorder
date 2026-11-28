import fs from "node:fs/promises";
import path from "node:path";
import {
  type CaptureAdapter,
  type CaptureSessionConfig,
  type DeviceBezel,
  DeviceBezelSchema,
  type DomRect,
  type FSceneActionEvent,
  type FSceneCaptureStats,
  type FSceneFrameEntry,
  type FSceneTarget,
} from "@astrake/recorder-shared";
import {
  MobileFrameReorderBuffer,
  MobileTelemetryCollector,
  createFrameFileWriter,
  writeMobileFSceneBundle,
} from "./fscene-bundle.js";
import {
  type MobileCaptureStopResult,
  type MobileCommandRunner,
  type MobileTouchStep,
  type SpawnedProcessLike,
  createDefaultCommandRunner,
} from "./types.js";

export interface IosSimulatorDevice {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  isAvailable: boolean;
}

export function parseSimctlDevicesJson(jsonText: string): IosSimulatorDevice[] {
  const parsed = JSON.parse(jsonText) as {
    devices?: Record<
      string,
      Array<{
        udid?: string;
        name?: string;
        state?: string;
        isAvailable?: boolean;
      }>
    >;
  };
  const out: IosSimulatorDevice[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
    for (const dev of list) {
      if (!dev.udid || !dev.name) continue;
      out.push({
        udid: dev.udid,
        name: dev.name,
        state: dev.state ?? "Unknown",
        runtime,
        isAvailable: dev.isAvailable ?? true,
      });
    }
  }
  return out;
}

export interface IphoneBezelMetadata {
  bezel: DeviceBezel;
  deviceModel: string;
  notchStyle: "dynamic-island" | "notch" | "home-button";
  cornerRadiusPx: number;
  safeAreaInsets: { top: number; bottom: number; left: number; right: number };
}

export function resolveIphoneBezelMetadata(deviceName = "iPhone 16 Pro"): IphoneBezelMetadata {
  const lower = deviceName.toLowerCase();
  const isSe = lower.includes("se");
  const isDynamicIsland =
    !isSe &&
    (lower.includes("14 pro") ||
      lower.includes("15") ||
      lower.includes("16") ||
      lower.includes("17"));

  return {
    bezel: DeviceBezelSchema.parse({
      kind: "iphone",
      theme: "dark",
      showTrafficLights: false,
      titleBarText: deviceName,
    }),
    deviceModel: deviceName,
    notchStyle: isSe ? "home-button" : isDynamicIsland ? "dynamic-island" : "notch",
    cornerRadiusPx: isSe ? 0 : 48,
    safeAreaInsets: isSe
      ? { top: 20, bottom: 0, left: 0, right: 0 }
      : isDynamicIsland
        ? { top: 59, bottom: 34, left: 0, right: 0 }
        : { top: 47, bottom: 34, left: 0, right: 0 },
  };
}

export type WdaFetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface IosSimulatorCaptureOptions {
  /** Override simulator UDID (defaults to first Booted iPhone in `xcrun simctl list devices --json`). */
  udid?: string;
  appId?: string;
  title?: string;
  /** Optional WebDriverAgent base URL (e.g. `http://127.0.0.1:8100`) for live tap/swipe dispatch. */
  wdaUrl?: string;
  wdaFetchFn?: WdaFetchLike;
  /** Optional host platform override for testing non-macOS diagnostics. */
  platform?: NodeJS.Platform;
  /** Explicitly allow running with a mocked `commandRunner` on non-macOS hosts during unit/integration tests. */
  allowMockOnNonMacOs?: boolean;
  /** Optional video frame extraction hook when `recordVideo` finishes. */
  extractVideoFrames?: (videoPath: string) => Promise<Uint8Array[]>;
  screenshotIntervalMs?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  commandRunner?: MobileCommandRunner;
}

export class IosSimulatorCaptureAdapter implements CaptureAdapter {
  readonly id = "capture-ios";
  readonly targetKind = "ios" as const;

  private readonly runner: MobileCommandRunner;
  private config: CaptureSessionConfig | null = null;
  private device: IosSimulatorDevice | null = null;
  private bezelMeta: IphoneBezelMetadata = resolveIphoneBezelMetadata();
  private activeTarget: FSceneTarget = { kind: "ios", platform: "ios" };
  private telemetry: MobileTelemetryCollector | null = null;
  private reorderBuffer: MobileFrameReorderBuffer | null = null;
  private frameEntries: FSceneFrameEntry[] = [];
  private waitForWrites: (() => Promise<void>) | null = null;
  private recordVideoProc: SpawnedProcessLike | null = null;
  private videoFilePath: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private wdaSessionId: string | null = null;
  private startedAtMs = 0;
  private lastResult: MobileCaptureStopResult | null = null;

  constructor(private readonly options: IosSimulatorCaptureOptions = {}) {
    this.runner = options.commandRunner ?? createDefaultCommandRunner();
  }

  private assertMacOsHost(): void {
    const platform = this.options.platform ?? process.platform;
    if (platform !== "darwin" && !this.options.allowMockOnNonMacOs) {
      throw new Error(
        `IosSimulatorCaptureAdapter requires macOS (darwin) with Xcode Command Line Tools ('xcrun simctl'), but current host platform is '${platform}'.`,
      );
    }
  }

  private async resolveBootedSimulator(): Promise<IosSimulatorDevice> {
    const res = await this.runner.exec("xcrun", ["simctl", "list", "devices", "--json"]);
    if (res.exitCode !== 0) {
      throw new Error(`xcrun simctl list devices failed: ${res.stderr.toString("utf8").trim()}`);
    }
    const devices = parseSimctlDevicesJson(res.stdout.toString("utf8")).filter(
      (d) => d.isAvailable,
    );
    if (this.options.udid) {
      const matched = devices.find((d) => d.udid === this.options.udid);
      if (!matched) {
        throw new Error(`iOS Simulator UDID '${this.options.udid}' not found via xcrun simctl`);
      }
      return matched;
    }
    const booted =
      devices.find((d) => d.state === "Booted" && d.name.toLowerCase().includes("iphone")) ??
      devices.find((d) => d.state === "Booted");
    if (!booted) {
      throw new Error(
        "No Booted iOS Simulator found. Start one with 'xcrun simctl boot <udid>' first.",
      );
    }
    return booted;
  }

  private async captureSimulatorScreenshot(udid: string, outPath: string): Promise<Buffer> {
    const res = await this.runner.exec("xcrun", [
      "simctl",
      "io",
      udid,
      "screenshot",
      "--type=png",
      outPath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`xcrun simctl io screenshot failed: ${res.stderr.toString("utf8").trim()}`);
    }
    return await fs.readFile(outPath);
  }

  async start(config: CaptureSessionConfig): Promise<void> {
    this.assertMacOsHost();
    this.config = config;
    this.lastResult = null;
    this.device = await this.resolveBootedSimulator();
    this.bezelMeta = resolveIphoneBezelMetadata(this.device.name);
    this.activeTarget = {
      kind: "ios",
      title: this.options.title ?? this.device.name,
      appId: this.options.appId,
      platform: "ios",
    };

    this.startedAtMs = Date.now();
    this.telemetry = new MobileTelemetryCollector(this.startedAtMs);
    this.frameEntries = [];

    const writer = createFrameFileWriter({
      bundleDir: config.outputDir,
      frameEntries: this.frameEntries,
      onFrame: config.onFrame,
    });
    this.waitForWrites = writer.waitForWrites;

    this.reorderBuffer = new MobileFrameReorderBuffer({
      maxFramesInFlight: this.options.maxFramesInFlight ?? 3,
      holdoutMs: this.options.holdoutMs ?? 150,
      onEmit: writer.onEmit,
    });

    await fs.mkdir(path.join(config.outputDir, "frames"), { recursive: true });
    const frame0Tmp = path.join(config.outputDir, ".simctl-frame0.png");
    const frame0Buf = await this.captureSimulatorScreenshot(this.device.udid, frame0Tmp);
    await fs.rm(frame0Tmp, { force: true }).catch(() => {});
    this.reorderBuffer.seedFrame0(frame0Buf, config.viewport.width, config.viewport.height, "png");

    const videoPath = path.join(config.outputDir, "simctl-recording.mp4");
    this.videoFilePath = videoPath;
    this.recordVideoProc = this.runner.spawn("xcrun", [
      "simctl",
      "io",
      this.device.udid,
      "recordVideo",
      "--codec=h264",
      "--force",
      videoPath,
    ]);

    if (this.options.wdaUrl) {
      const fetchFn = this.options.wdaFetchFn ?? (globalThis as { fetch?: WdaFetchLike }).fetch;
      if (fetchFn) {
        const res = await fetchFn(`${this.options.wdaUrl.replace(/\/+$/, "")}/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            capabilities: {
              alwaysMatch: {
                platformName: "iOS",
                ...(this.options.appId ? { bundleId: this.options.appId } : {}),
              },
            },
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            sessionId?: string;
            value?: { sessionId?: string };
          };
          this.wdaSessionId = data.sessionId ?? data.value?.sessionId ?? null;
        }
      }
    }

    if (this.options.screenshotIntervalMs && this.options.screenshotIntervalMs > 0) {
      let pollSeq = 0;
      const udid = this.device.udid;
      this.pollTimer = setInterval(() => {
        if (this.pollInFlight) return;
        this.pollInFlight = true;
        const shotPath = path.join(config.outputDir, `.simctl-shot-${pollSeq++}.png`);
        this.captureSimulatorScreenshot(udid, shotPath)
          .then(async (buf) => {
            await fs.rm(shotPath, { force: true }).catch(() => {});
            const nowMs = Date.now();
            const ts = Math.max(1, nowMs - this.startedAtMs);
            this.reorderBuffer?.push({
              sortKey: ts,
              timestampMs: ts,
              data: buf,
              width: config.viewport.width,
              height: config.viewport.height,
              format: "png",
              arrivedAtMs: nowMs,
            });
            this.reorderBuffer?.flush(false, nowMs);
          })
          .catch(() => {})
          .finally(() => {
            this.pollInFlight = false;
          });
      }, this.options.screenshotIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  private async postWda(route: string, body: unknown): Promise<void> {
    if (!this.options.wdaUrl) return;
    const fetchFn = this.options.wdaFetchFn ?? (globalThis as { fetch?: WdaFetchLike }).fetch;
    if (!fetchFn) return;
    const base = this.options.wdaUrl.replace(/\/+$/, "");
    const prefix = this.wdaSessionId ? `/session/${this.wdaSessionId}` : "";
    const res = await fetchFn(`${base}${prefix}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`WebDriverAgent POST ${route} failed (${res.status}): ${msg}`);
    }
  }

  async runSteps(steps: MobileTouchStep[]): Promise<FSceneActionEvent[]> {
    if (!this.telemetry) {
      throw new Error("IosSimulatorCaptureAdapter has not been started");
    }
    const executed: FSceneActionEvent[] = [];
    for (const step of steps) {
      const ev = await this.executeStep(step);
      executed.push(ev);
      if (this.config?.onTelemetry) {
        await this.config.onTelemetry({ action: ev, targetRect: ev.rect });
      }
    }
    return executed;
  }

  private async executeStep(step: MobileTouchStep): Promise<FSceneActionEvent> {
    if (!this.telemetry) {
      throw new Error("IosSimulatorCaptureAdapter telemetry not initialized");
    }
    const telemetry = this.telemetry;
    const startTs = telemetry.elapsedMs();
    const id = telemetry.nextActionId("ios");

    if (step.type === "wait") {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, step.ms)));
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "wait",
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (step.type === "chapter") {
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        type: "chapter",
        label: step.label,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (step.type === "maestro") {
      if (step.command === "tapOn") {
        const x = step.point?.[0] ?? (step.bounds ? step.bounds.x + step.bounds.width / 2 : 0);
        const y = step.point?.[1] ?? (step.bounds ? step.bounds.y + step.bounds.height / 2 : 0);
        return await this.executeStep({
          type: "tap",
          x,
          y,
          bounds: step.bounds,
          label: step.label ?? "maestro:tapOn",
          durationMs: step.durationMs,
        });
      }
      if (step.command === "swipe") {
        const [fromX, fromY] = step.start ?? [0, 0];
        const [toX, toY] = step.end ?? [0, 0];
        return await this.executeStep({
          type: "swipe",
          fromX,
          fromY,
          toX,
          toY,
          durationMs: step.durationMs,
          label: step.label ?? "maestro:swipe",
        });
      }
      if (step.command === "inputText") {
        return await this.executeStep({
          type: "type",
          text: step.text ?? "",
          bounds: step.bounds,
          label: step.label ?? "maestro:inputText",
        });
      }
      if (step.command === "pressKey") {
        return await this.executeStep({
          type: "press",
          key: step.key ?? "Return",
          label: step.label ?? "maestro:pressKey",
        });
      }
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        type: "assert",
        label: step.label ?? step.text ?? "maestro:assertVisible",
        rect: step.bounds,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (step.type === "appium") {
      if (step.action === "tap") {
        const x =
          step.x ?? (step.elementRect ? step.elementRect.x + step.elementRect.width / 2 : 0);
        const y =
          step.y ?? (step.elementRect ? step.elementRect.y + step.elementRect.height / 2 : 0);
        return await this.executeStep({
          type: "tap",
          x,
          y,
          bounds: step.elementRect,
          label: step.label ?? "appium:tap",
          durationMs: step.durationMs,
        });
      }
      if (step.action === "swipe") {
        return await this.executeStep({
          type: "swipe",
          fromX: step.x ?? 0,
          fromY: step.y ?? 0,
          toX: step.endX ?? 0,
          toY: step.endY ?? 0,
          durationMs: step.durationMs,
          label: step.label ?? "appium:swipe",
        });
      }
      return await this.executeStep({
        type: "type",
        text: step.text ?? "",
        bounds: step.elementRect,
        label: step.label ?? "appium:sendKeys",
      });
    }

    if (step.type === "tap") {
      const ix = Math.round(step.x);
      const iy = Math.round(step.y);
      await this.postWda("/wda/touch/perform", {
        actions: [{ action: "tap", options: { x: ix, y: iy } }],
      });
      const rect: DomRect = step.bounds ?? {
        x: Math.max(0, ix - 24),
        y: Math.max(0, iy - 24),
        width: 48,
        height: 48,
      };
      telemetry.recordTouchTap({ x: ix, y: iy, timestampMs: startTs, rect });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "tap",
        selector: step.selector,
        label: step.label,
        rect,
        metadata: { x: ix, y: iy, device: this.device?.name, bezel: this.bezelMeta.bezel },
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (step.type === "swipe") {
      const durationMs = Math.max(50, Math.round(step.durationMs ?? 250));
      const x1 = Math.round(step.fromX);
      const y1 = Math.round(step.fromY);
      const x2 = Math.round(step.toX);
      const y2 = Math.round(step.toY);
      await this.postWda("/wda/dragfromtoforduration", {
        fromX: x1,
        fromY: y1,
        toX: x2,
        toY: y2,
        duration: durationMs / 1000,
      });
      telemetry.recordTouchSwipe({
        fromX: x1,
        fromY: y1,
        toX: x2,
        toY: y2,
        durationMs,
        startTimestampMs: startTs,
      });
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "swipe",
        selector: step.selector,
        label: step.label,
        metadata: { fromX: x1, fromY: y1, toX: x2, toY: y2, durationMs },
      };
      telemetry.recordAction(ev);
      return ev;
    }

    if (step.type === "type") {
      if (typeof step.x === "number" && typeof step.y === "number") {
        await this.postWda("/wda/touch/perform", {
          actions: [{ action: "tap", options: { x: Math.round(step.x), y: Math.round(step.y) } }],
        });
        telemetry.recordTouchTap({ x: step.x, y: step.y, timestampMs: startTs, rect: step.bounds });
      }
      await this.postWda("/wda/keys", { value: step.text.split("") });
      for (const ch of step.text) {
        telemetry.recordKeystroke({
          timestampMs: telemetry.elapsedMs(),
          key: step.masked ? "*" : ch,
          text: step.masked ? "*" : ch,
          masked: Boolean(step.masked),
          targetRect: step.bounds,
        });
      }
      const ev: FSceneActionEvent = {
        id,
        timestampMs: startTs,
        endTimestampMs: telemetry.elapsedMs(),
        type: "type",
        selector: step.selector,
        label: step.label,
        value: step.masked ? "***" : step.text,
        rect: step.bounds,
      };
      telemetry.recordAction(ev);
      return ev;
    }

    // press
    await this.postWda("/wda/keys", { value: [step.key] });
    telemetry.recordKeystroke({
      timestampMs: startTs,
      key: step.key,
      masked: false,
    });
    const ev: FSceneActionEvent = {
      id,
      timestampMs: startTs,
      endTimestampMs: telemetry.elapsedMs(),
      type: "press",
      key: step.key,
      label: step.label,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  async recordAction(event: FSceneActionEvent): Promise<void> {
    if (!this.telemetry) {
      throw new Error("IosSimulatorCaptureAdapter has not been started");
    }
    this.telemetry.recordAction(event);
    if (this.config?.onTelemetry) {
      await this.config.onTelemetry({ action: event, targetRect: event.rect });
    }
  }

  getStats(): FSceneCaptureStats {
    return (
      this.reorderBuffer?.getStats() ?? {
        receivedFrames: 0,
        emittedFrames: 0,
        reorderedFrames: 0,
        droppedOutOfOrderFrames: 0,
      }
    );
  }

  getLastResult(): MobileCaptureStopResult | null {
    return this.lastResult;
  }

  getBezelMetadata(): IphoneBezelMetadata {
    return this.bezelMeta;
  }

  async stop(): Promise<FSceneCaptureStats> {
    if (!this.config || !this.telemetry || !this.reorderBuffer || !this.waitForWrites) {
      throw new Error("IosSimulatorCaptureAdapter has not been started");
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    while (this.pollInFlight) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    if (this.recordVideoProc && !this.recordVideoProc.killed) {
      this.recordVideoProc.kill("SIGINT");
    }
    this.recordVideoProc = null;

    if (this.options.extractVideoFrames && this.videoFilePath) {
      const extracted = await this.options.extractVideoFrames(this.videoFilePath);
      const totalElapsed = Math.max(extracted.length * 33, Date.now() - this.startedAtMs);
      for (let i = 0; i < extracted.length; i++) {
        const data = extracted[i];
        if (!data) continue;
        const tsMs = Math.max(
          1,
          Math.round(((i + 1) / Math.max(1, extracted.length)) * totalElapsed),
        );
        this.reorderBuffer.push({
          sortKey: tsMs,
          timestampMs: tsMs,
          data,
          width: this.config.viewport.width,
          height: this.config.viewport.height,
          format: "png",
        });
      }
    }

    this.reorderBuffer.flush(true, Date.now());
    const finalDurationMs = Math.max(
      this.reorderBuffer.getLastEmittedTimestampMs() + 40,
      Date.now() - this.startedAtMs,
    );
    this.reorderBuffer.emitTailHold(
      finalDurationMs,
      this.config.viewport.width,
      this.config.viewport.height,
    );
    await this.waitForWrites();

    const stats = this.reorderBuffer.getStats();
    const written = await writeMobileFSceneBundle({
      bundleDir: this.config.outputDir,
      sessionId: this.config.sessionId,
      target: this.activeTarget,
      viewport: this.config.viewport,
      durationMs: Math.max(0, this.reorderBuffer.getLastEmittedTimestampMs()),
      nominalFps: this.config.fps ?? 60,
      frames: [...this.frameEntries],
      timeline: this.telemetry.toTimeline(),
      captureStats: stats,
    });

    this.lastResult = {
      ...written,
      stats,
      metadata: {
        device: this.device,
        videoFilePath: this.videoFilePath,
        iphoneBezel: this.bezelMeta,
      },
    };
    return stats;
  }
}
