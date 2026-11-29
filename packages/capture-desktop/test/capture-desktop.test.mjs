import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FSCENE_SCHEMA_VERSION,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import {
  ElectronCaptureAdapter,
  MonotonicFrameReorderBuffer,
  TauriCaptureAdapter,
  detectDesktopCapabilities,
} from "../dist/index.js";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([hdr, payload]);
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let payloadLen = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;
    let payload = buffer.subarray(cursor + maskLen, cursor + maskLen + payloadLen);
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }
    offset = cursor + maskLen + payloadLen;
    messages.push({ opcode, payload });
  }
  return { messages, remaining: buffer.subarray(offset) };
}

async function startMockCdpServer() {
  const rpcCalls = [];
  const ackedSessionIds = [];
  const activeSockets = new Set();

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));

    let upgraded = false;
    let buf = Buffer.alloc(0);

    const handleWsBuffer = () => {
      const parsed = decodeWsFrames(buf);
      buf = parsed.remaining;
      for (const frame of parsed.messages) {
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString("utf8"));
        rpcCalls.push({ method: msg.method, params: msg.params });

        let result = {};
        if (msg.method === "Page.captureScreenshot") {
          result = { data: SAMPLE_PNG_B64 };
        } else if (msg.method === "Runtime.evaluate") {
          result = {
            result: {
              value: {
                rect: { x: 100, y: 200, width: 120, height: 40 },
                a11y: { role: "button", name: "Save Project" },
              },
            },
          };
        } else if (msg.method === "Page.screencastFrameAck") {
          ackedSessionIds.push(msg.params?.sessionId);
        }

        socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result })));

        if (msg.method === "Page.startScreencast") {
          // Emit 3 screencast frames intentionally out of monotonic order: t=10.2, t=10.1, t=10.3
          const emitFrame = (sessionId, monotonicTimestamp, delayMs) => {
            setTimeout(() => {
              if (socket.destroyed) return;
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    method: "Page.screencastFrame",
                    params: {
                      data: SAMPLE_PNG_B64,
                      sessionId,
                      metadata: {
                        monotonicTimestamp,
                        timestamp: 1700000000 + monotonicTimestamp,
                        deviceWidth: 1280,
                        deviceHeight: 720,
                      },
                    },
                  }),
                ),
              );
            }, delayMs);
          };
          emitFrame(101, 10.2, 10);
          emitFrame(102, 10.1, 20);
          emitFrame(103, 10.3, 30);
        }
      }
    };

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (upgraded) {
        handleWsBuffer();
        return;
      }

      const hdrEnd = buf.indexOf("\r\n\r\n");
      if (hdrEnd === -1) return;

      const headerText = buf.subarray(0, hdrEnd).toString("utf8");
      buf = buf.subarray(hdrEnd + 4);
      const lines = headerText.split("\r\n");
      const [reqLine = ""] = lines;
      const [, reqPath = "/"] = reqLine.split(" ");
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }

      if (headers.upgrade?.toLowerCase() === "websocket") {
        const key = headers["sec-websocket-key"] ?? "";
        const accept = createHash("sha1")
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        upgraded = true;
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        );
        if (buf.length > 0) {
          handleWsBuffer();
        }
        return;
      }

      if (reqPath === "/json/list") {
        const addr = server.address();
        const body = JSON.stringify([
          {
            id: "page-1",
            type: "page",
            title: "Astrake Electron Mock",
            url: "app://mock/index.html",
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/1`,
          },
        ]);
        socket.end(
          [
            "HTTP/1.1 200 OK",
            "Content-Type: application/json",
            `Content-Length: ${Buffer.byteLength(body)}`,
            "Connection: close",
            "",
            body,
          ].join("\r\n"),
        );
        return;
      }

      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    rpcCalls,
    ackedSessionIds,
    close: () => {
      for (const sock of activeSockets) {
        sock.destroy();
      }
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function startMockWebDriverServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      requests.push({ method: req.method, url: req.url, body });

      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      if (req.method === "POST" && req.url === "/session") {
        res.end(JSON.stringify({ value: { sessionId: "wd-sess-1" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/session/wd-sess-1/element") {
        res.end(
          JSON.stringify({
            value: { "element-6066-11e4-a52e-4f735466cecf": "el-42" },
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/session/wd-sess-1/element/el-42/rect") {
        res.end(JSON.stringify({ value: { x: 80, y: 140, width: 200, height: 44 } }));
        return;
      }
      if (req.method === "GET" && req.url === "/session/wd-sess-1/screenshot") {
        res.end(JSON.stringify({ value: SAMPLE_PNG_B64 }));
        return;
      }
      res.end(JSON.stringify({ value: null }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function createFakeChildProcess() {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  return proc;
}

describe("@astrake/recorder-capture-desktop contract & integration tests", () => {
  it("reorders out-of-order frames monotonically and drops late frames", () => {
    const emitted = [];
    const buf = new MonotonicFrameReorderBuffer({
      maxFramesInFlight: 3,
      holdoutMs: 180,
      onEmit: (f) => emitted.push(f),
    });

    buf.seedFrame0(Buffer.from("f0"), 1280, 720);
    const t0 = 1000;
    buf.push({
      sortKey: 2,
      timestampMs: 120,
      data: Buffer.from("f2"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0,
    });
    buf.push({
      sortKey: 1,
      timestampMs: 80,
      data: Buffer.from("f1"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 10,
    });
    buf.push({
      sortKey: 3,
      timestampMs: 120,
      data: Buffer.from("f3"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 20,
    });

    assert.equal(buf.flush(false, t0 + 50), 0);
    assert.equal(buf.flush(false, t0 + 190), 2);

    // Late frame behind lastEmittedSortKey (2)
    buf.push({
      sortKey: 1.5,
      timestampMs: 90,
      data: Buffer.from("late"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 195,
    });
    buf.flush(true, t0 + 250);
    buf.emitTailHold(400, 1280, 720);

    const stats = buf.getStats();
    assert.equal(stats.reorderedFrames, 2);
    assert.equal(stats.droppedOutOfOrderFrames, 1);
    assert.equal(stats.emittedFrames, 5);
    assert.equal(emitted[0].timestampMs, 0);
    for (let i = 1; i < emitted.length; i++) {
      assert.ok(emitted[i].timestampMs > emitted[i - 1].timestampMs);
      assert.equal(emitted[i].index, i);
    }
  });

  it("ElectronCaptureAdapter launches with CDP port, reorders screencast frames, drives actions, and writes valid .fscene v1", async () => {
    const mockCdp = await startMockCdpServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-electron-"));
    const spawned = [];

    try {
      const adapter = new ElectronCaptureAdapter({
        executablePath: "/mock/electron",
        appPath: "/mock/app",
        debuggingPort: mockCdp.port,
        holdoutMs: 250,
        spawnFn: (cmd, args, opts) => {
          spawned.push({ cmd, args, opts });
          return createFakeChildProcess();
        },
      });

      const receivedCallbacks = [];
      await adapter.start({
        sessionId: "sess_electron_1",
        outputDir: tmpDir,
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        fps: 60,
        onFrame: (frame) => {
          receivedCallbacks.push(frame);
        },
      });

      // Wait briefly for out-of-order screencast frames to arrive
      await new Promise((resolve) => setTimeout(resolve, 150));

      await adapter.runActions([
        { type: "chapter", label: "Sign In", selector: "#save-btn" },
        { type: "click", selector: "#save-btn", durationMs: 80 },
        { type: "type", selector: "#pin", text: "4242", masked: true },
        { type: "press", key: "Enter" },
        { type: "scroll", deltaY: 320 },
      ]);

      const stats = await adapter.stop();
      const result = adapter.getLastResult();
      assert.ok(result);
      assert.ok(stats.emittedFrames >= 4);
      assert.ok(stats.reorderedFrames >= 1);
      assert.equal(mockCdp.ackedSessionIds.length, 3);
      assert.ok(receivedCallbacks.length >= 4);

      const manifest = parseFSceneManifest(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8")),
      );
      const timeline = parseFSceneTimeline(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "timeline.json"), "utf8")),
      );

      assert.equal(manifest.schemaVersion, FSCENE_SCHEMA_VERSION);
      assert.equal(manifest.producerVersion, PRODUCT_VERSION);
      assert.equal(manifest.target.kind, "electron");
      assert.equal(manifest.frames[0].timestampMs, 0);
      for (let i = 1; i < manifest.frames.length; i++) {
        assert.ok(manifest.frames[i].timestampMs > manifest.frames[i - 1].timestampMs);
        assert.ok(fs.existsSync(path.join(tmpDir, manifest.frames[i].path)));
      }

      assert.ok(timeline.pointerSamples.length >= 4);
      assert.equal(timeline.actionEvents.length, 5);
      assert.equal(timeline.keystrokes.filter((k) => k.masked).length, 4);
      assert.ok(timeline.domRects.length >= 2);
      assert.ok(mockCdp.rpcCalls.some((c) => c.method === "Input.dispatchMouseEvent"));
      assert.ok(mockCdp.rpcCalls.some((c) => c.method === "Input.dispatchKeyEvent"));
    } finally {
      await mockCdp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("TauriCaptureAdapter uses WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS CDP on Windows", async () => {
    const mockCdp = await startMockCdpServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-tauri-win-"));
    const spawned = [];

    try {
      // First verify env injection when spawning Tauri binary in win32 mode
      const adapterSpawn = new TauriCaptureAdapter({
        executablePath: "C:\\mock\\tauri-app.exe",
        platform: "win32",
        env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--enable-logging" },
        fetchFn: async (url) => {
          if (url.endsWith("/json/list")) {
            return {
              ok: true,
              status: 200,
              json: async () => [
                {
                  id: "wv2",
                  type: "webview",
                  title: "Tauri WebView2",
                  webSocketDebuggerUrl: `ws://127.0.0.1:${mockCdp.port}/devtools/page/1`,
                },
              ],
              text: async () => "",
            };
          }
          return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
        },
        spawnFn: (cmd, args, opts) => {
          spawned.push({ cmd, args, env: opts.env });
          return createFakeChildProcess();
        },
      });

      await adapterSpawn.start({
        sessionId: "sess_tauri_win",
        outputDir: tmpDir,
        viewport: { width: 1024, height: 768, deviceScaleFactor: 1 },
        onFrame: () => {},
      });

      assert.equal(spawned.length, 1);
      const wv2Env = spawned[0].env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
      assert.ok(wv2Env.includes("--enable-logging"));
      assert.ok(wv2Env.includes("--remote-debugging-port="));

      await adapterSpawn.runActions([{ type: "click", selector: "#cta" }]);
      await adapterSpawn.stop();

      const manifest = parseFSceneManifest(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8")),
      );
      assert.equal(manifest.target.kind, "tauri");
      assert.equal(manifest.target.platform, "win32");
    } finally {
      await mockCdp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("TauriCaptureAdapter pairs W3C WebDriver (tauri-driver) with OS-window capture hook on macOS/Linux", async () => {
    const mockWd = await startMockWebDriverServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-tauri-wd-"));
    let hookCalls = 0;

    try {
      const adapter = new TauriCaptureAdapter({
        platform: "darwin",
        mode: "webdriver",
        webdriverUrl: mockWd.url,
        captureIntervalMs: 35,
        holdoutMs: 25,
        osWindowCaptureHook: async ({ frameIndex }) => {
          hookCalls++;
          return {
            data: Buffer.from(SAMPLE_PNG_B64, "base64"),
            format: "png",
            width: 1200,
            height: 800,
            timestampMs: frameIndex === 0 ? 0 : frameIndex * 35,
          };
        },
      });

      await adapter.start({
        sessionId: "sess_tauri_darwin",
        outputDir: tmpDir,
        viewport: { width: 1200, height: 800, deviceScaleFactor: 2 },
        onFrame: () => {},
      });

      await adapter.runActions([
        { type: "click", selector: "#connect-btn" },
        { type: "type", selector: "#workspace-name", text: "Astrake" },
        { type: "press", key: "Enter" },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 60));

      const stats = await adapter.stop();
      assert.ok(hookCalls >= 2);
      assert.ok(stats.emittedFrames >= 3);

      const manifest = parseFSceneManifest(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8")),
      );
      const timeline = parseFSceneTimeline(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "timeline.json"), "utf8")),
      );
      assert.equal(manifest.target.kind, "tauri");
      assert.equal(manifest.target.platform, "darwin");
      assert.equal(timeline.actionEvents.length, 3);
      assert.ok(timeline.pointerSamples.length >= 4);
      assert.ok(mockWd.requests.some((r) => r.url === "/session/wd-sess-1/element/el-42/click"));
      assert.ok(mockWd.requests.some((r) => r.url === "/session/wd-sess-1/element/el-42/value"));
      assert.ok(
        mockWd.requests.some((r) => r.method === "DELETE" && r.url === "/session/wd-sess-1"),
      );
    } finally {
      await mockWd.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detectDesktopCapabilities reports runtime fetch/WebSocket and host capture backend", async () => {
    const caps = await detectDesktopCapabilities();
    assert.equal(caps.platform, process.platform);
    assert.equal(caps.hasGlobalFetch, true);
    assert.equal(caps.hasGlobalWebSocket, true);
    assert.equal(caps.webview2CdpSupported, process.platform === "win32");
    assert.ok(caps.osWindowCaptureBackend.length > 0);
  });
});
