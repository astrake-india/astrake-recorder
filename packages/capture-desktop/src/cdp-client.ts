import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type {
  A11yNodeInfo,
  CaptureFrameCallback,
  DomRect,
  FSceneActionEvent,
  FSceneCaptureStats,
  FSceneFrameEntry,
  FSceneFrameFormat,
  FSceneMouseButton,
  FSceneTarget,
  FSceneViewport,
} from "@astrake/recorder-shared";
import {
  type DesktopTelemetryCollector,
  computeFrameSha256,
  frameExtensionForFormat,
} from "./fscene-writer.js";
import { MonotonicFrameReorderBuffer } from "./reorder-buffer.js";

export interface WebSocketMessageEventLike {
  data: string | ArrayBuffer | Uint8Array;
}

export interface WebSocketErrorEventLike {
  message?: string;
  error?: unknown;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "error", listener: (ev: WebSocketErrorEventLike) => void): void;
  addEventListener(type: "close", listener: () => void): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export function resolveWebSocketConstructor(override?: WebSocketConstructor): WebSocketConstructor {
  if (override) return override;
  const ctor = (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!ctor) {
    throw new Error(
      "Global WebSocket is unavailable in this runtime; Node >=20 (with global WebSocket) or Bun >=1.3 is required.",
    );
  }
  return ctor;
}

export async function findFreeTcpPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate free TCP port")));
        return;
      }
      const port = addr.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export interface CdpTargetDescriptor {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export function resolveFetch(override?: FetchLike): FetchLike {
  if (override) return override;
  const fn = (globalThis as { fetch?: FetchLike }).fetch;
  if (!fn) {
    throw new Error(
      "Global fetch is unavailable in this runtime; Node >=20 or Bun >=1.3 required.",
    );
  }
  return fn;
}

export async function discoverCdpTargets(
  httpBaseUrl: string,
  fetchOverride?: FetchLike,
): Promise<CdpTargetDescriptor[]> {
  const fetchFn = resolveFetch(fetchOverride);
  const normalized = httpBaseUrl.replace(/\/+$/, "");

  const listRes = await fetchFn(`${normalized}/json/list`);
  if (listRes.ok) {
    const items = (await listRes.json()) as CdpTargetDescriptor[];
    if (Array.isArray(items) && items.length > 0) {
      return items;
    }
  }

  const verRes = await fetchFn(`${normalized}/json/version`);
  if (verRes.ok) {
    const info = (await verRes.json()) as { webSocketDebuggerUrl?: string };
    if (info.webSocketDebuggerUrl) {
      return [
        {
          id: "browser",
          type: "browser",
          webSocketDebuggerUrl: info.webSocketDebuggerUrl,
        },
      ];
    }
  }
  return [];
}

export async function waitForCdpWebSocketUrl(options: {
  port?: number;
  httpBaseUrl?: string;
  wsEndpoint?: string;
  targetFilter?: (target: CdpTargetDescriptor) => boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchFn?: FetchLike;
}): Promise<{ wsUrl: string; target?: CdpTargetDescriptor }> {
  if (options.wsEndpoint) {
    return { wsUrl: options.wsEndpoint };
  }
  const baseUrl =
    options.httpBaseUrl ??
    (options.port ? `http://127.0.0.1:${options.port}` : "http://127.0.0.1:9222");
  const timeoutMs = options.timeoutMs ?? 15000;
  const pollIntervalMs = options.pollIntervalMs ?? 150;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const targets = await discoverCdpTargets(baseUrl, options.fetchFn);
      const filtered = options.targetFilter
        ? targets.filter(options.targetFilter)
        : targets.filter(
            (t) => (t.type === "page" || t.type === "webview") && t.webSocketDebuggerUrl,
          );
      const chosen = filtered[0] ?? targets.find((t) => Boolean(t.webSocketDebuggerUrl));
      if (chosen?.webSocketDebuggerUrl) {
        return { wsUrl: chosen.webSocketDebuggerUrl, target: chosen };
      }
    } catch {
      // Target port not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target at ${baseUrl}`);
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class CdpWebSocketClient {
  private ws: WebSocketLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  constructor(private readonly WebSocketCtor?: WebSocketConstructor) {}

  async connect(wsUrl: string, timeoutMs = 10000): Promise<void> {
    const Ctor = resolveWebSocketConstructor(this.WebSocketCtor);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`CDP WebSocket connection timed out after ${timeoutMs}ms (${wsUrl})`));
        }
      }, timeoutMs);

      const ws = new Ctor(wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      ws.addEventListener("error", (ev) => {
        const msg = ev.message ?? "CDP WebSocket error";
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg));
        }
      });

      ws.addEventListener("close", () => {
        for (const [, p] of this.pending) {
          p.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });

      ws.addEventListener("message", (ev) => {
        this.handleMessage(ev.data);
      });
    });
  }

  private handleMessage(raw: string | ArrayBuffer | Uint8Array): void {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = new TextDecoder().decode(new Uint8Array(raw));
    } else {
      text = new TextDecoder().decode(raw);
    }

    let parsed: {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return;
    }

    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      if (parsed.error) {
        entry.reject(new Error(parsed.error.message ?? `CDP error ${parsed.error.code ?? -1}`));
      } else {
        entry.resolve(parsed.result ?? {});
      }
      return;
    }

    if (parsed.method) {
      const set = this.listeners.get(parsed.method);
      if (set) {
        const params = parsed.params ?? {};
        for (const fn of set) {
          fn(params);
        }
      }
    }
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.ws) {
      throw new Error("CDP WebSocket is not connected");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return await new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.ws?.send(payload);
    });
  }

  async close(): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close(1000, "done");
      } catch {
        // Ignore close errors on already-closed sockets
      }
      this.ws = null;
    }
    for (const [, p] of this.pending) {
      p.reject(new Error("CDP WebSocket closed"));
    }
    this.pending.clear();
    this.listeners.clear();
  }
}

export interface CdpScreencastFramePayload {
  data: string;
  sessionId: number;
  metadata?: {
    timestamp?: number;
    monotonicTimestamp?: number;
    deviceWidth?: number;
    deviceHeight?: number;
  };
}

export interface CdpScreencastCollectorOptions {
  cdp: CdpWebSocketClient;
  bundleDir: string;
  viewport: FSceneViewport;
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  quality?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  computeSha256?: boolean;
  onFrame?: CaptureFrameCallback;
}

export class CdpScreencastCollector {
  private readonly format: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  private readonly quality: number;
  private readonly maxFramesInFlight: number;
  private readonly pixelWidth: number;
  private readonly pixelHeight: number;
  private readonly reorderBuffer: MonotonicFrameReorderBuffer;
  private readonly frameEntries: FSceneFrameEntry[] = [];

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeFrame: (() => void) | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private startedAtWallMs = 0;
  private baseMonoSec: number | null = null;
  private baseOffsetMs = 0;
  private stopped = false;

  constructor(private readonly options: CdpScreencastCollectorOptions) {
    this.format = options.format ?? "webp";
    this.quality = options.quality ?? 90;
    this.maxFramesInFlight = options.maxFramesInFlight ?? 3;
    this.pixelWidth = Math.max(
      2,
      Math.floor((options.viewport.width * options.viewport.deviceScaleFactor) / 2) * 2,
    );
    this.pixelHeight = Math.max(
      2,
      Math.floor((options.viewport.height * options.viewport.deviceScaleFactor) / 2) * 2,
    );

    const ext = frameExtensionForFormat(this.format);
    const framesDir = path.join(options.bundleDir, "frames");
    const computeSha = options.computeSha256 ?? true;

    this.reorderBuffer = new MonotonicFrameReorderBuffer({
      maxFramesInFlight: this.maxFramesInFlight,
      holdoutMs: options.holdoutMs ?? 180,
      onEmit: (emitted) => {
        const fileName = `frame-${String(emitted.index).padStart(6, "0")}.${ext}`;
        const relPath = `frames/${fileName}`;
        const absPath = path.join(framesDir, fileName);
        const sha256 = computeSha ? computeFrameSha256(emitted.data) : undefined;

        this.frameEntries.push({
          index: emitted.index,
          timestampMs: emitted.timestampMs,
          path: relPath,
          format: this.format,
          width: emitted.width,
          height: emitted.height,
          byteSize: emitted.data.byteLength,
          sha256,
          monotonicSeq: emitted.monotonicSeq,
        });

        this.writeChain = this.writeChain.then(async () => {
          await fs.writeFile(absPath, emitted.data);
          if (this.options.onFrame) {
            await this.options.onFrame({
              frameBuffer: emitted.data,
              timestampMs: emitted.timestampMs,
              format: this.format,
              width: emitted.width,
              height: emitted.height,
              monotonicSeq: emitted.monotonicSeq,
            });
          }
        });
      },
    });
  }

  async start(): Promise<{ startedAtWallMs: number }> {
    await fs.mkdir(path.join(this.options.bundleDir, "frames"), { recursive: true });
    await this.options.cdp.send("Page.enable").catch(() => {});
    await this.options.cdp.send("Runtime.enable").catch(() => {});

    const shot = await this.options.cdp.send<{ data: string }>("Page.captureScreenshot", {
      format: this.format,
      quality: this.quality,
    });
    const frame0 = Buffer.from(shot.data, "base64");
    this.startedAtWallMs = Date.now();
    this.reorderBuffer.seedFrame0(frame0, this.pixelWidth, this.pixelHeight);

    this.unsubscribeFrame = this.options.cdp.on("Page.screencastFrame", (raw) => {
      this.handleScreencastFrame(raw as unknown as CdpScreencastFramePayload);
    });

    await this.options.cdp.send("Page.startScreencast", {
      format: this.format,
      quality: this.quality,
      maxWidth: this.pixelWidth,
      maxHeight: this.pixelHeight,
      everyNthFrame: 1,
      maxFramesInFlight: this.maxFramesInFlight,
    });

    this.flushTimer = setInterval(() => {
      if (!this.stopped) {
        this.reorderBuffer.flush(false, Date.now());
      }
    }, 60);
    this.flushTimer.unref?.();

    return { startedAtWallMs: this.startedAtWallMs };
  }

  private handleScreencastFrame(ev: CdpScreencastFramePayload): void {
    if (this.stopped) return;
    const buf = Buffer.from(ev.data, "base64");
    this.options.cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});

    const nowMs = Date.now();
    const monoSec = ev.metadata?.monotonicTimestamp;
    const wallMs = ev.metadata?.timestamp ? ev.metadata.timestamp * 1000 : nowMs;
    const sortKey = monoSec ?? ev.metadata?.timestamp ?? nowMs / 1000;

    let tsMs: number;
    if (monoSec != null) {
      if (this.baseMonoSec === null) {
        this.baseMonoSec = monoSec;
        this.baseOffsetMs = Math.max(1, Math.round(wallMs - this.startedAtWallMs));
      }
      tsMs = Math.max(1, Math.round((monoSec - this.baseMonoSec) * 1000 + this.baseOffsetMs));
    } else {
      tsMs = Math.max(1, Math.round(wallMs - this.startedAtWallMs));
    }

    const width = Math.max(1, Math.round(ev.metadata?.deviceWidth ?? this.pixelWidth));
    const height = Math.max(1, Math.round(ev.metadata?.deviceHeight ?? this.pixelHeight));

    this.reorderBuffer.push({
      sortKey,
      timestampMs: tsMs,
      data: buf,
      width,
      height,
      arrivedAtMs: nowMs,
    });
    this.reorderBuffer.flush(false, nowMs);
  }

  async stop(): Promise<{
    frames: FSceneFrameEntry[];
    durationMs: number;
    stats: FSceneCaptureStats;
  }> {
    if (!this.stopped) {
      if (this.flushTimer) {
        clearInterval(this.flushTimer);
        this.flushTimer = null;
      }
      await this.options.cdp.send("Page.stopScreencast").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 60));
      this.stopped = true;
      this.unsubscribeFrame?.();
      this.unsubscribeFrame = null;

      this.reorderBuffer.flush(true, Date.now());
      const elapsedMs = this.startedAtWallMs > 0 ? Date.now() - this.startedAtWallMs : 0;
      const finalDurationMs = Math.max(
        this.reorderBuffer.getLastEmittedTimestampMs() + 40,
        elapsedMs,
      );
      this.reorderBuffer.emitTailHold(finalDurationMs, this.pixelWidth, this.pixelHeight);
    }

    await this.writeChain;
    const durationMs = Math.max(0, this.reorderBuffer.getLastEmittedTimestampMs());
    return {
      frames: [...this.frameEntries],
      durationMs,
      stats: this.reorderBuffer.getStats(),
    };
  }

  getStats(): FSceneCaptureStats {
    return this.reorderBuffer.getStats();
  }
}

export type DesktopScriptAction =
  | {
      type: "click" | "dblclick" | "rightClick" | "hover";
      selector?: string;
      x?: number;
      y?: number;
      label?: string;
      durationMs?: number;
    }
  | {
      type: "type" | "clear" | "pinInput";
      selector?: string;
      x?: number;
      y?: number;
      text?: string;
      clear?: boolean;
      masked?: boolean;
      label?: string;
    }
  | {
      type: "press";
      key: string;
      code?: string;
      selector?: string;
      label?: string;
    }
  | {
      type: "scroll";
      selector?: string;
      x?: number;
      y?: number;
      deltaX?: number;
      deltaY?: number;
    }
  | {
      type: "navigate";
      url: string;
    }
  | {
      type: "evaluate";
      script: string;
      label?: string;
    }
  | {
      type: "wait";
      ms: number;
    }
  | {
      type: "chapter";
      label: string;
      selector?: string;
    };

export interface EvaluatedElementMeta {
  rect?: DomRect;
  a11y?: A11yNodeInfo;
}

export async function queryCdpElementMeta(
  cdp: CdpWebSocketClient,
  selector: string,
): Promise<EvaluatedElementMeta> {
  const escaped = JSON.stringify(selector);
  const expression = `(() => {
    const el = document.querySelector(${escaped});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      a11y: {
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        name: el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 80) || undefined,
        label: el.getAttribute("aria-label") || undefined
      }
    };
  })()`;

  try {
    const res = await cdp.send<{ result?: { value?: EvaluatedElementMeta | null } }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
      },
    );
    return res.result?.value ?? {};
  } catch {
    return {};
  }
}

export async function dispatchCdpAction(params: {
  cdp: CdpWebSocketClient;
  telemetry: DesktopTelemetryCollector;
  action: DesktopScriptAction;
  target?: FSceneTarget;
}): Promise<FSceneActionEvent> {
  const { cdp, telemetry, action } = params;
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
    const meta = action.selector ? await queryCdpElementMeta(cdp, action.selector) : {};
    const ev: FSceneActionEvent = {
      id,
      timestampMs: startTs,
      type: "chapter",
      label: action.label,
      selector: action.selector,
      rect: meta.rect,
      a11y: meta.a11y,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  if (action.type === "navigate") {
    await cdp.send("Page.navigate", { url: action.url });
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
    await cdp.send("Runtime.evaluate", {
      expression: action.script,
      returnByValue: true,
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

  const meta = action.selector ? await queryCdpElementMeta(cdp, action.selector) : {};
  const rect = meta.rect;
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
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: centerX,
      y: centerY,
    });

    if (action.type !== "hover") {
      const button: FSceneMouseButton = action.type === "rightClick" ? "right" : "left";
      const clickCount = action.type === "dblclick" ? 2 : 1;
      telemetry.recordPointerState({
        x: centerX,
        y: centerY,
        state: "down",
        button,
        targetRect: rect,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: centerX,
        y: centerY,
        button,
        clickCount,
      });
      telemetry.recordPointerState({
        x: centerX,
        y: centerY,
        state: "up",
        button,
        targetRect: rect,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: centerX,
        y: centerY,
        button,
        clickCount,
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
      a11y: meta.a11y,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  if (action.type === "type" || action.type === "clear" || action.type === "pinInput") {
    if (action.selector || (typeof action.x === "number" && typeof action.y === "number")) {
      telemetry.recordPointerMoveTo(centerX, centerY, 120, telemetry.elapsedMs(), rect);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: centerX,
        y: centerY,
        button: "left",
        clickCount: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: centerX,
        y: centerY,
        button: "left",
        clickCount: 1,
      });
    }

    if ((action.type === "clear" || action.clear) && action.selector) {
      await cdp.send("Runtime.evaluate", {
        expression: `(() => { const el = document.querySelector(${JSON.stringify(action.selector)}); if (el && "value" in el) { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); } })()`,
      });
    }

    const text = action.text ?? "";
    if (action.type !== "clear" && text.length > 0) {
      for (const ch of text) {
        const ts = telemetry.elapsedMs();
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: ch,
          text: ch,
        });
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: ch,
        });
        telemetry.recordKeystroke({
          timestampMs: ts,
          key: action.masked ? "*" : ch,
          text: action.masked ? "*" : ch,
          masked: Boolean(action.masked),
          targetRect: rect,
        });
      }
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
      a11y: meta.a11y,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  if (action.type === "press") {
    const ts = telemetry.elapsedMs();
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: action.key,
      code: action.code ?? action.key,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: action.key,
      code: action.code ?? action.key,
    });
    telemetry.recordKeystroke({
      timestampMs: ts,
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
      a11y: meta.a11y,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  if (action.type === "scroll") {
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: centerX,
      y: centerY,
      deltaX: action.deltaX ?? 0,
      deltaY: action.deltaY ?? 240,
    });
    const ev: FSceneActionEvent = {
      id,
      timestampMs: startTs,
      endTimestampMs: telemetry.elapsedMs(),
      type: "scroll",
      selector: action.selector,
      rect,
      a11y: meta.a11y,
    };
    telemetry.recordAction(ev);
    return ev;
  }

  throw new Error(`Unsupported desktop action type: ${(action as { type: string }).type}`);
}
