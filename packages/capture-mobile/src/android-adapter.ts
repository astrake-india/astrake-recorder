import net from "node:net";
import type {
  CaptureAdapter,
  CaptureSessionConfig,
  DeviceBezel,
  DomRect,
  FSceneActionEvent,
  FSceneCaptureStats,
  FSceneFrameEntry,
  FSceneFrameFormat,
  FSceneTarget,
} from "@astrake/recorder-shared";
import { DeviceBezelSchema } from "@astrake/recorder-shared";
import { findScrcpyServerJar } from "./capabilities.js";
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

export interface AndroidDeviceInfo {
  serial: string;
  state: string;
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
}

export function parseAdbDevicesOutput(stdout: string): AndroidDeviceInfo[] {
  const devices: AndroidDeviceInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) {
      continue;
    }
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;

    const info: AndroidDeviceInfo = { serial, state };
    for (const token of parts.slice(2)) {
      const [k, v] = token.split(":");
      if (!k || !v) continue;
      if (k === "model") info.model = v;
      else if (k === "product") info.product = v;
      else if (k === "device") info.device = v;
      else if (k === "transport_id") info.transportId = v;
    }
    devices.push(info);
  }
  return devices;
}

export function parseWmSizeOutput(stdout: string): { width: number; height: number } | null {
  const overrideMatch = stdout.match(/Override size:\s*(\d+)x(\d+)/i);
  if (overrideMatch?.[1] && overrideMatch[2]) {
    return { width: Number(overrideMatch[1]), height: Number(overrideMatch[2]) };
  }
  const physicalMatch = stdout.match(/Physical size:\s*(\d+)x(\d+)/i);
  if (physicalMatch?.[1] && physicalMatch[2]) {
    return { width: Number(physicalMatch[1]), height: Number(physicalMatch[2]) };
  }
  return null;
}

/**
 * Framed binary packet parser for Astrake scrcpy bridge or test stream:
 * `[4B magic "ASCR"][4B uint32BE payloadLen][8B uint64BE tsMs][4B uint32BE width][4B uint32BE height][1B formatCode (0=png,1=webp,2=jpeg)][payload]`
 */
export const ASCR_MAGIC = Buffer.from("ASCR", "ascii");
const ASCR_HEADER_SIZE = 25;

export function encodeAscrFramePacket(params: {
  timestampMs: number;
  width: number;
  height: number;
  format: FSceneFrameFormat;
  payload: Uint8Array;
}): Buffer {
  const formatCode = params.format === "png" ? 0 : params.format === "webp" ? 1 : 2;
  const buf = Buffer.allocUnsafe(ASCR_HEADER_SIZE + params.payload.byteLength);
  ASCR_MAGIC.copy(buf, 0);
  buf.writeUInt32BE(params.payload.byteLength, 4);
  buf.writeBigUInt64BE(BigInt(Math.max(0, Math.round(params.timestampMs))), 8);
  buf.writeUInt32BE(params.width, 16);
  buf.writeUInt32BE(params.height, 20);
  buf.writeUInt8(formatCode, 24);
  Buffer.from(params.payload).copy(buf, ASCR_HEADER_SIZE);
  return buf;
}

export interface DecodedAscrPacket {
  timestampMs: number;
  width: number;
  height: number;
  format: FSceneFrameFormat;
  payload: Buffer;
}

export class AscrPacketDemuxer {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedAscrPacket[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const packets: DecodedAscrPacket[] = [];

    while (this.buffer.length >= ASCR_HEADER_SIZE) {
      if (!this.buffer.subarray(0, 4).equals(ASCR_MAGIC)) {
        break;
      }
      const payloadLen = this.buffer.readUInt32BE(4);
      const totalLen = ASCR_HEADER_SIZE + payloadLen;
      if (this.buffer.length < totalLen) {
        break;
      }
      const tsMs = Number(this.buffer.readBigUInt64BE(8));
      const width = this.buffer.readUInt32BE(16);
      const height = this.buffer.readUInt32BE(20);
      const formatCode = this.buffer.readUInt8(24);
      const format: FSceneFrameFormat =
        formatCode === 1 ? "webp" : formatCode === 2 ? "jpeg" : "png";
      const payload = Buffer.from(this.buffer.subarray(ASCR_HEADER_SIZE, totalLen));
      this.buffer = this.buffer.subarray(totalLen);
      packets.push({ timestampMs: tsMs, width, height, format, payload });
    }
    return packets;
  }
}

async function allocateFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate TCP port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export type AndroidCaptureTransport = "auto" | "scrcpy" | "screenrecord" | "screencap";

export interface AndroidCaptureOptions {
  adbPath?: string;
  serial?: string;
  appId?: string;
  title?: string;
  transport?: AndroidCaptureTransport;
  /** Path to Apache-2.0 `scrcpy-server` jar. */
  scrcpyServerJarPath?: string;
  scrcpyVersion?: string;
  scrcpyPort?: number;
  scrcpyBitRate?: number;
  scrcpyMaxSize?: number;
  /** Optional custom H.264 stream decoder returning frame snapshots. */
  h264Decoder?: (chunk: Buffer, seq: number) => Promise<Uint8Array[]>;
  screencapIntervalMs?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  commandRunner?: MobileCommandRunner;
}

export class AndroidCaptureAdapter implements CaptureAdapter {
  readonly id = "capture-android";
  readonly targetKind = "android" as const;

  private readonly adbBin: string;
  private readonly runner: MobileCommandRunner;

  private config: CaptureSessionConfig | null = null;
  private device: AndroidDeviceInfo | null = null;
  private activeTransport: "scrcpy" | "screenrecord" | "screencap" = "screencap";
  private telemetry: MobileTelemetryCollector | null = null;
  private reorderBuffer: MobileFrameReorderBuffer | null = null;
  private frameEntries: FSceneFrameEntry[] = [];
  private waitForWrites: (() => Promise<void>) | null = null;
  private activeTarget: FSceneTarget = { kind: "android", platform: "android" };
  private bezelMeta: DeviceBezel = DeviceBezelSchema.parse({
    kind: "pixel",
    theme: "dark",
    showTrafficLights: false,
  });

  private scrcpyPort: number | null = null;
  private scrcpySocket: net.Socket | null = null;
  private streamProcess: SpawnedProcessLike | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private startedAtMs = 0;
  private lastResult: MobileCaptureStopResult | null = null;

  constructor(private readonly options: AndroidCaptureOptions = {}) {
    this.adbBin = options.adbPath ?? "adb";
    this.runner = options.commandRunner ?? createDefaultCommandRunner();
  }

  private adbArgs(serial: string, args: string[]): string[] {
    return ["-s", serial, ...args];
  }

  async selectDevice(): Promise<AndroidDeviceInfo> {
    const res = await this.runner.exec(this.adbBin, ["devices", "-l"]);
    if (res.exitCode !== 0) {
      throw new Error(`adb devices failed: ${res.stderr.toString("utf8").trim()}`);
    }
    const devices = parseAdbDevicesOutput(res.stdout.toString("utf8"));
    const online = devices.filter((d) => d.state === "device");
    if (online.length === 0) {
      throw new Error(
        "No online Android devices found via 'adb devices -l'. Connect a device or boot an emulator.",
      );
    }
    if (this.options.serial) {
      const matched = online.find((d) => d.serial === this.options.serial);
      if (!matched) {
        throw new Error(
          `Android device '${this.options.serial}' not online (found: ${online.map((d) => d.serial).join(", ")})`,
        );
      }
      return matched;
    }
    return online[0] as AndroidDeviceInfo;
  }

  async start(config: CaptureSessionConfig): Promise<void> {
    this.config = config;
    this.lastResult = null;
    this.device = await this.selectDevice();

    const wmRes = await this.runner
      .exec(this.adbBin, this.adbArgs(this.device.serial, ["shell", "wm", "size"]))
      .catch(() => null);
    const wmSize = wmRes?.exitCode === 0 ? parseWmSizeOutput(wmRes.stdout.toString("utf8")) : null;
    const width = config.viewport.width || wmSize?.width || 1080;
    const height = config.viewport.height || wmSize?.height || 2400;

    this.activeTarget = {
      kind: "android",
      title: this.options.title ?? this.device.model ?? this.device.serial,
      appId: this.options.appId,
      platform: "android",
    };
    this.bezelMeta = DeviceBezelSchema.parse({
      kind: "pixel",
      theme: "dark",
      showTrafficLights: false,
      titleBarText: this.activeTarget.title,
    });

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

    // Hydrate Frame 0 via `adb exec-out screencap -p`
    const frame0 = await this.captureSingleScreencap(this.device.serial);
    this.reorderBuffer.seedFrame0(frame0, width, height, "png");

    const requestedTransport = this.options.transport ?? "auto";
    const scrcpyJar = findScrcpyServerJar(this.options.scrcpyServerJarPath);
    if (requestedTransport === "scrcpy" && !scrcpyJar) {
      throw new Error(
        "scrcpy transport requested but scrcpy-server jar was not found; pass scrcpyServerJarPath or set SCRCPY_SERVER_PATH",
      );
    }

    if (requestedTransport === "scrcpy" || (requestedTransport === "auto" && scrcpyJar)) {
      this.activeTransport = "scrcpy";
      await this.startScrcpyStream(this.device.serial, scrcpyJar as string, width, height);
    } else if (requestedTransport === "screenrecord") {
      this.activeTransport = "screenrecord";
      this.startScreenrecordStream(this.device.serial, width, height);
    } else {
      this.activeTransport = "screencap";
      this.startScreencapPolling(this.device.serial, width, height);
    }
  }

  private async captureSingleScreencap(serial: string): Promise<Buffer> {
    const res = await this.runner.exec(
      this.adbBin,
      this.adbArgs(serial, ["exec-out", "screencap", "-p"]),
    );
    if (res.exitCode !== 0 || res.stdout.byteLength === 0) {
      throw new Error(
        `adb screencap failed for ${serial}: ${res.stderr.toString("utf8").trim() || "empty stdout"}`,
      );
    }
    return res.stdout;
  }

  private async startScrcpyStream(
    serial: string,
    jarPath: string,
    width: number,
    height: number,
  ): Promise<void> {
    const remotePath = "/data/local/tmp/scrcpy-server.jar";
    const pushRes = await this.runner.exec(
      this.adbBin,
      this.adbArgs(serial, ["push", jarPath, remotePath]),
    );
    if (pushRes.exitCode !== 0) {
      throw new Error(`adb push scrcpy-server failed: ${pushRes.stderr.toString("utf8").trim()}`);
    }

    const port = this.options.scrcpyPort ?? (await allocateFreePort());
    this.scrcpyPort = port;
    const fwdRes = await this.runner.exec(
      this.adbBin,
      this.adbArgs(serial, ["forward", `tcp:${port}`, "localabstract:scrcpy"]),
    );
    if (fwdRes.exitCode !== 0) {
      throw new Error(`adb forward failed: ${fwdRes.stderr.toString("utf8").trim()}`);
    }

    const scrcpyVersion = this.options.scrcpyVersion ?? "2.7";
    const bitRate = this.options.scrcpyBitRate ?? 8_000_000;
    const maxSize = this.options.scrcpyMaxSize ?? Math.max(width, height);
    this.streamProcess = this.runner.spawn(
      this.adbBin,
      this.adbArgs(serial, [
        "shell",
        `CLASSPATH=${remotePath}`,
        "app_process",
        "/",
        "com.genymobile.scrcpy.Server",
        scrcpyVersion,
        `max_size=${maxSize}`,
        `video_bit_rate=${bitRate}`,
        "audio=false",
        "control=false",
        "tunnel_forward=true",
      ]),
    );

    const demuxer = new AscrPacketDemuxer();
    let h264Seq = 0;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 200);

      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      this.scrcpySocket = sock;

      sock.on("data", (chunk: Buffer) => {
        const packets = demuxer.push(chunk);
        if (packets.length > 0) {
          for (const pkt of packets) {
            const nowMs = Date.now();
            this.reorderBuffer?.push({
              sortKey: pkt.timestampMs,
              timestampMs: pkt.timestampMs,
              data: pkt.payload,
              width: pkt.width || width,
              height: pkt.height || height,
              format: pkt.format,
              arrivedAtMs: nowMs,
            });
            this.reorderBuffer?.flush(false, nowMs);
          }
          return;
        }
        if (this.options.h264Decoder) {
          const seq = h264Seq++;
          this.options
            .h264Decoder(chunk, seq)
            .then((decodedFrames) => {
              for (const buf of decodedFrames) {
                const nowMs = Date.now();
                const ts = Math.max(1, nowMs - this.startedAtMs);
                this.reorderBuffer?.push({
                  sortKey: ts,
                  timestampMs: ts,
                  data: buf,
                  width,
                  height,
                  format: "png",
                  arrivedAtMs: nowMs,
                });
                this.reorderBuffer?.flush(false, nowMs);
              }
            })
            .catch(() => {});
        }
      });

      sock.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  private startScreenrecordStream(serial: string, width: number, height: number): void {
    this.streamProcess = this.runner.spawn(
      this.adbBin,
      this.adbArgs(serial, ["exec-out", "screenrecord", "--output-format=h264", "-"]),
    );
    let seq = 0;
    this.streamProcess.stdout?.on("data", (chunk: Buffer) => {
      if (!this.options.h264Decoder) return;
      const mySeq = seq++;
      this.options
        .h264Decoder(chunk, mySeq)
        .then((frames) => {
          for (const buf of frames) {
            const nowMs = Date.now();
            const ts = Math.max(1, nowMs - this.startedAtMs);
            this.reorderBuffer?.push({
              sortKey: ts,
              timestampMs: ts,
              data: buf,
              width,
              height,
              format: "png",
              arrivedAtMs: nowMs,
            });
            this.reorderBuffer?.flush(false, nowMs);
          }
        })
        .catch(() => {});
    });
  }

  private startScreencapPolling(serial: string, width: number, height: number): void {
    const intervalMs = this.options.screencapIntervalMs ?? 120;
    this.pollTimer = setInterval(() => {
      if (this.pollInFlight) return;
      this.pollInFlight = true;
      this.captureSingleScreencap(serial)
        .then((buf) => {
          const nowMs = Date.now();
          const ts = Math.max(1, nowMs - this.startedAtMs);
          this.reorderBuffer?.push({
            sortKey: ts,
            timestampMs: ts,
            data: buf,
            width,
            height,
            format: "png",
            arrivedAtMs: nowMs,
          });
          this.reorderBuffer?.flush(false, nowMs);
        })
        .catch(() => {})
        .finally(() => {
          this.pollInFlight = false;
        });
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  async runSteps(steps: MobileTouchStep[]): Promise<FSceneActionEvent[]> {
    if (!this.device || !this.telemetry) {
      throw new Error("AndroidCaptureAdapter has not been started");
    }
    const executed: FSceneActionEvent[] = [];
    for (const step of steps) {
      const ev = await this.executeStep(this.device.serial, step);
      executed.push(ev);
      if (this.config?.onTelemetry) {
        await this.config.onTelemetry({ action: ev, targetRect: ev.rect });
      }
    }
    return executed;
  }

  private async executeStep(serial: string, step: MobileTouchStep): Promise<FSceneActionEvent> {
    if (!this.telemetry) {
      throw new Error("AndroidCaptureAdapter telemetry not initialized");
    }
    const telemetry = this.telemetry;
    const startTs = telemetry.elapsedMs();
    const id = telemetry.nextActionId("and");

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

    // Normalize Maestro & Appium coordinates into concrete adb input actions
    if (step.type === "maestro") {
      if (step.command === "tapOn") {
        const x = step.point?.[0] ?? (step.bounds ? step.bounds.x + step.bounds.width / 2 : 0);
        const y = step.point?.[1] ?? (step.bounds ? step.bounds.y + step.bounds.height / 2 : 0);
        return await this.executeStep(serial, {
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
        return await this.executeStep(serial, {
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
        return await this.executeStep(serial, {
          type: "type",
          text: step.text ?? "",
          bounds: step.bounds,
          label: step.label ?? "maestro:inputText",
        });
      }
      if (step.command === "pressKey") {
        return await this.executeStep(serial, {
          type: "press",
          key: step.key ?? "ENTER",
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
        return await this.executeStep(serial, {
          type: "tap",
          x,
          y,
          bounds: step.elementRect,
          label: step.label ?? "appium:tap",
          durationMs: step.durationMs,
        });
      }
      if (step.action === "swipe") {
        return await this.executeStep(serial, {
          type: "swipe",
          fromX: step.x ?? 0,
          fromY: step.y ?? 0,
          toX: step.endX ?? 0,
          toY: step.endY ?? 0,
          durationMs: step.durationMs,
          label: step.label ?? "appium:swipe",
        });
      }
      return await this.executeStep(serial, {
        type: "type",
        text: step.text ?? "",
        bounds: step.elementRect,
        label: step.label ?? "appium:sendKeys",
      });
    }

    if (step.type === "tap") {
      const ix = Math.round(step.x);
      const iy = Math.round(step.y);
      const res = await this.runner.exec(
        this.adbBin,
        this.adbArgs(serial, ["shell", "input", "tap", String(ix), String(iy)]),
      );
      if (res.exitCode !== 0) {
        throw new Error(`adb input tap failed: ${res.stderr.toString("utf8").trim()}`);
      }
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
        metadata: { x: ix, y: iy, transport: this.activeTransport },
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
      const res = await this.runner.exec(
        this.adbBin,
        this.adbArgs(serial, [
          "shell",
          "input",
          "swipe",
          String(x1),
          String(y1),
          String(x2),
          String(y2),
          String(durationMs),
        ]),
      );
      if (res.exitCode !== 0) {
        throw new Error(`adb input swipe failed: ${res.stderr.toString("utf8").trim()}`);
      }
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
        await this.runner.exec(
          this.adbBin,
          this.adbArgs(serial, [
            "shell",
            "input",
            "tap",
            String(Math.round(step.x)),
            String(Math.round(step.y)),
          ]),
        );
        telemetry.recordTouchTap({ x: step.x, y: step.y, timestampMs: startTs, rect: step.bounds });
      }
      const escaped = step.text.replace(/ /g, "%s");
      const res = await this.runner.exec(
        this.adbBin,
        this.adbArgs(serial, ["shell", "input", "text", escaped]),
      );
      if (res.exitCode !== 0) {
        throw new Error(`adb input text failed: ${res.stderr.toString("utf8").trim()}`);
      }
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
    const keyArg = step.keyCode !== undefined ? String(step.keyCode) : step.key;
    const res = await this.runner.exec(
      this.adbBin,
      this.adbArgs(serial, ["shell", "input", "keyevent", keyArg]),
    );
    if (res.exitCode !== 0) {
      throw new Error(`adb input keyevent failed: ${res.stderr.toString("utf8").trim()}`);
    }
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
      throw new Error("AndroidCaptureAdapter has not been started");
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

  async stop(): Promise<FSceneCaptureStats> {
    if (!this.config || !this.telemetry || !this.reorderBuffer || !this.waitForWrites) {
      throw new Error("AndroidCaptureAdapter has not been started");
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    while (this.pollInFlight) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    if (this.scrcpySocket) {
      this.scrcpySocket.destroy();
      this.scrcpySocket = null;
    }
    if (this.streamProcess && !this.streamProcess.killed) {
      this.streamProcess.kill("SIGTERM");
    }
    this.streamProcess = null;

    if (this.device && this.scrcpyPort !== null) {
      await this.runner
        .exec(
          this.adbBin,
          this.adbArgs(this.device.serial, ["forward", "--remove", `tcp:${this.scrcpyPort}`]),
        )
        .catch(() => {});
      this.scrcpyPort = null;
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
        transport: this.activeTransport,
        bezel: this.bezelMeta,
      },
    };
    return stats;
  }
}
