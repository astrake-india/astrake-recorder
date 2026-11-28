import { type ChildProcess, spawn } from "node:child_process";
import type {
  CaptureAdapter,
  CaptureSessionConfig,
  FSceneActionEvent,
  FSceneBundle,
  FSceneCaptureStats,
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
  waitForCdpWebSocketUrl,
} from "./cdp-client.js";
import { DesktopTelemetryCollector, writeFSceneBundle } from "./fscene-writer.js";

export type SpawnProcessFn = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdio?: "ignore" | "pipe" },
) => ChildProcess;

export interface ElectronCaptureOptions {
  /** Path to the Electron executable (e.g. `node_modules/.bin/electron` or packaged app binary). */
  executablePath?: string;
  /** Optional app directory/entry passed as first argument when launching `electron <appPath>`. */
  appPath?: string;
  /** Additional CLI arguments passed to the Electron binary. */
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Attach directly to an already-running Electron `--remote-debugging-port`. */
  debuggingPort?: number;
  /** Attach directly to a known `ws://...` CDP debugger endpoint. */
  wsEndpoint?: string;
  targetFilter?: (target: CdpTargetDescriptor) => boolean;
  title?: string;
  appId?: string;
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  quality?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  startupTimeoutMs?: number;
  /** Injectable test hooks */
  spawnFn?: SpawnProcessFn;
  fetchFn?: FetchLike;
  WebSocketCtor?: WebSocketConstructor;
}

export interface DesktopCaptureStopResult {
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  bundle: FSceneBundle;
  stats: FSceneCaptureStats;
}

export class ElectronCaptureAdapter implements CaptureAdapter {
  readonly id = "capture-electron";
  readonly targetKind = "electron" as const;

  private config: CaptureSessionConfig | null = null;
  private cdp: CdpWebSocketClient | null = null;
  private collector: CdpScreencastCollector | null = null;
  private telemetry: DesktopTelemetryCollector | null = null;
  private childProcess: ChildProcess | null = null;
  private ownsProcess = false;
  private activeTarget: FSceneTarget = { kind: "electron", platform: process.platform };
  private lastResult: DesktopCaptureStopResult | null = null;

  constructor(private readonly options: ElectronCaptureOptions = {}) {}

  async start(config: CaptureSessionConfig): Promise<void> {
    this.config = config;
    this.lastResult = null;
    const startedAtWallMs = Date.now();
    this.telemetry = new DesktopTelemetryCollector(startedAtWallMs);

    let port = this.options.debuggingPort;
    if (!this.options.wsEndpoint && !port) {
      if (!this.options.executablePath) {
        throw new Error(
          "ElectronCaptureAdapter requires either executablePath, debuggingPort, or wsEndpoint",
        );
      }
      port = await findFreeTcpPort();
      const spawnFn = this.options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
      const launchArgs = [
        ...(this.options.appPath ? [this.options.appPath] : []),
        `--remote-debugging-port=${port}`,
        ...(this.options.args ?? []),
      ];
      this.childProcess = spawnFn(this.options.executablePath, launchArgs, {
        cwd: this.options.cwd,
        env: { ...process.env, ...this.options.env },
        stdio: "ignore",
      });
      this.ownsProcess = true;
    }

    const { wsUrl, target } = await waitForCdpWebSocketUrl({
      port,
      wsEndpoint: this.options.wsEndpoint,
      targetFilter: this.options.targetFilter,
      timeoutMs: this.options.startupTimeoutMs ?? 15000,
      fetchFn: this.options.fetchFn,
    });

    this.activeTarget = {
      kind: "electron",
      title: this.options.title ?? target?.title ?? "Electron App",
      url: target?.url,
      appId: this.options.appId,
      platform: process.platform,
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

  async runActions(actions: DesktopScriptAction[]): Promise<FSceneActionEvent[]> {
    if (!this.cdp || !this.telemetry) {
      throw new Error("ElectronCaptureAdapter has not been started");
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

  async recordAction(event: FSceneActionEvent): Promise<void> {
    if (!this.telemetry) {
      throw new Error("ElectronCaptureAdapter has not been started");
    }
    this.telemetry.recordAction(event);
    if (this.config?.onTelemetry) {
      await this.config.onTelemetry({ action: event, targetRect: event.rect });
    }
  }

  getStats(): FSceneCaptureStats {
    if (!this.collector) {
      return {
        receivedFrames: 0,
        emittedFrames: 0,
        reorderedFrames: 0,
        droppedOutOfOrderFrames: 0,
      };
    }
    return this.collector.getStats();
  }

  getLastResult(): DesktopCaptureStopResult | null {
    return this.lastResult;
  }

  async stop(): Promise<FSceneCaptureStats> {
    if (!this.config || !this.collector || !this.telemetry) {
      throw new Error("ElectronCaptureAdapter has not been started");
    }

    const res = await this.collector.stop();
    await this.cdp?.close();
    this.cdp = null;

    if (this.ownsProcess && this.childProcess && !this.childProcess.killed) {
      this.childProcess.kill("SIGTERM");
    }
    this.childProcess = null;
    this.ownsProcess = false;

    const timeline = this.telemetry.toTimeline();
    const written = await writeFSceneBundle({
      bundleDir: this.config.outputDir,
      sessionId: this.config.sessionId,
      target: this.activeTarget,
      viewport: this.config.viewport,
      durationMs: res.durationMs,
      nominalFps: this.config.fps ?? 60,
      frames: res.frames,
      timeline,
      captureStats: res.stats,
    });

    this.lastResult = {
      ...written,
      stats: res.stats,
    };
    return res.stats;
  }
}
