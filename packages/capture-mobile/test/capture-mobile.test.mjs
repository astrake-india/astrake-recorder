import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DeviceBezelSchema,
  FSCENE_SCHEMA_VERSION,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import {
  AndroidCaptureAdapter,
  AscrPacketDemuxer,
  IosSimulatorCaptureAdapter,
  MobileFrameReorderBuffer,
  detectMobileCapabilities,
  encodeAscrFramePacket,
  parseAdbDevicesOutput,
  parseSimctlDevicesJson,
  parseWmSizeOutput,
  resolveIphoneBezelMetadata,
} from "../dist/index.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function createFakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  return proc;
}

describe("@astrake/recorder-capture-mobile contract & integration tests", () => {
  it("parses adb devices, wm size, simctl devices, ASCR packets, and iPhone bezel metadata", () => {
    const adbOut = [
      "List of devices attached",
      "emulator-5554          device product:sdk_gphone64_x86_64 model:Pixel_8_Pro device:emu64xa transport_id:1",
      "R5CR123456             offline",
    ].join("\n");
    const devices = parseAdbDevicesOutput(adbOut);
    assert.equal(devices.length, 2);
    assert.equal(devices[0].serial, "emulator-5554");
    assert.equal(devices[0].model, "Pixel_8_Pro");
    assert.equal(devices[1].state, "offline");

    assert.deepEqual(parseWmSizeOutput("Physical size: 1080x2400\nOverride size: 1080x2340"), {
      width: 1080,
      height: 2340,
    });

    const simDevices = parseSimctlDevicesJson(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
            { udid: "1111-AAAA", name: "iPhone 16 Pro", state: "Booted", isAvailable: true },
            {
              udid: "2222-BBBB",
              name: "iPhone SE (3rd generation)",
              state: "Shutdown",
              isAvailable: true,
            },
          ],
        },
      }),
    );
    assert.equal(simDevices.length, 2);
    assert.equal(simDevices[0].udid, "1111-AAAA");

    const bezel16 = resolveIphoneBezelMetadata("iPhone 16 Pro");
    assert.equal(bezel16.notchStyle, "dynamic-island");
    assert.equal(DeviceBezelSchema.parse(bezel16.bezel).kind, "iphone");
    assert.equal(
      resolveIphoneBezelMetadata("iPhone SE (3rd generation)").notchStyle,
      "home-button",
    );

    const pkt1 = encodeAscrFramePacket({
      timestampMs: 40,
      width: 1080,
      height: 2400,
      format: "png",
      payload: SAMPLE_PNG,
    });
    const pkt2 = encodeAscrFramePacket({
      timestampMs: 85,
      width: 1080,
      height: 2400,
      format: "webp",
      payload: Buffer.from("RIFFfakewebp"),
    });
    const demux = new AscrPacketDemuxer();
    const partial = Buffer.concat([pkt1, pkt2]);
    const firstSlice = demux.push(partial.subarray(0, 10));
    assert.equal(firstSlice.length, 0);
    const rest = demux.push(partial.subarray(10));
    assert.equal(rest.length, 2);
    assert.equal(rest[0].timestampMs, 40);
    assert.equal(rest[0].format, "png");
    assert.equal(rest[1].timestampMs, 85);
    assert.equal(rest[1].format, "webp");
  });

  it("AndroidCaptureAdapter drives scrcpy socket + adb input tap/swipe/text + Maestro/Appium steps into .fscene v1", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-android-"));
    const fakeJarPath = path.join(tmpDir, "scrcpy-server.jar");
    fs.writeFileSync(fakeJarPath, "fake-scrcpy-server");

    // Start local TCP server simulating `adb forward tcp:<port> localabstract:scrcpy`
    const scrcpyServer = net.createServer((socket) => {
      // Emit 2 out-of-order ASCR frames (ts=60 before ts=25)
      setTimeout(() => {
        if (socket.destroyed) return;
        socket.write(
          encodeAscrFramePacket({
            timestampMs: 60,
            width: 1080,
            height: 2400,
            format: "png",
            payload: SAMPLE_PNG,
          }),
        );
        socket.write(
          encodeAscrFramePacket({
            timestampMs: 25,
            width: 1080,
            height: 2400,
            format: "png",
            payload: SAMPLE_PNG,
          }),
        );
      }, 15);
    });
    await new Promise((resolve) => scrcpyServer.listen(0, "127.0.0.1", resolve));
    const scrcpyPort = scrcpyServer.address().port;

    const executedAdbCmds = [];
    const runner = {
      async exec(cmd, args) {
        executedAdbCmds.push([cmd, ...args].join(" "));
        const joined = args.join(" ");
        if (joined === "devices -l") {
          return {
            stdout: Buffer.from(
              "List of devices attached\nemulator-5554 device model:Pixel_8_Pro\n",
            ),
            stderr: Buffer.alloc(0),
            exitCode: 0,
          };
        }
        if (joined.includes("shell wm size")) {
          return {
            stdout: Buffer.from("Physical size: 1080x2400\n"),
            stderr: Buffer.alloc(0),
            exitCode: 0,
          };
        }
        if (joined.includes("exec-out screencap -p")) {
          return { stdout: SAMPLE_PNG, stderr: Buffer.alloc(0), exitCode: 0 };
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
      spawn() {
        return createFakeProcess();
      },
    };

    try {
      const adapter = new AndroidCaptureAdapter({
        scrcpyServerJarPath: fakeJarPath,
        scrcpyPort,
        holdoutMs: 30,
        appId: "com.astrake.demo",
        commandRunner: runner,
      });

      await adapter.start({
        sessionId: "sess_android_1",
        outputDir: tmpDir,
        viewport: { width: 1080, height: 2400, deviceScaleFactor: 2 },
        fps: 60,
        onFrame: () => {},
      });

      await new Promise((resolve) => setTimeout(resolve, 70));

      await adapter.runSteps([
        { type: "tap", x: 540, y: 1200, label: "Tap Continue" },
        { type: "swipe", fromX: 540, fromY: 1800, toX: 540, toY: 600, durationMs: 220 },
        { type: "type", text: "hello world", masked: true },
        { type: "maestro", command: "tapOn", point: [220, 440] },
        { type: "appium", action: "tap", x: 820, y: 310 },
      ]);

      const stats = await adapter.stop();
      assert.ok(stats.emittedFrames >= 4);
      assert.equal(stats.reorderedFrames, 1);

      assert.ok(
        executedAdbCmds.some(
          (c) => c.includes("push ") && c.includes("/data/local/tmp/scrcpy-server.jar"),
        ),
      );
      assert.ok(
        executedAdbCmds.some((c) => c.includes(`forward tcp:${scrcpyPort} localabstract:scrcpy`)),
      );
      assert.ok(executedAdbCmds.some((c) => c.includes("shell input tap 540 1200")));
      assert.ok(executedAdbCmds.some((c) => c.includes("shell input swipe 540 1800 540 600 220")));
      assert.ok(executedAdbCmds.some((c) => c.includes("shell input text hello%sworld")));
      assert.ok(executedAdbCmds.some((c) => c.includes("shell input tap 220 440")));
      assert.ok(executedAdbCmds.some((c) => c.includes("shell input tap 820 310")));
      assert.ok(executedAdbCmds.some((c) => c.includes(`forward --remove tcp:${scrcpyPort}`)));

      const manifest = parseFSceneManifest(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8")),
      );
      const timeline = parseFSceneTimeline(
        JSON.parse(fs.readFileSync(path.join(tmpDir, "timeline.json"), "utf8")),
      );
      assert.equal(manifest.schemaVersion, FSCENE_SCHEMA_VERSION);
      assert.equal(manifest.producerVersion, PRODUCT_VERSION);
      assert.equal(manifest.target.kind, "android");
      assert.equal(manifest.target.appId, "com.astrake.demo");
      assert.equal(manifest.frames[0].timestampMs, 0);
      assert.equal(timeline.actionEvents.length, 5);
      assert.ok(
        timeline.pointerSamples.some((p) => p.x === 540 && p.y === 1200 && p.state === "down"),
      );
      assert.ok(timeline.pointerSamples.some((p) => p.x === 220 && p.y === 440));
      assert.equal(timeline.keystrokes.filter((k) => k.masked).length, 11);
    } finally {
      await new Promise((resolve) => scrcpyServer.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("IosSimulatorCaptureAdapter fails cleanly on non-macOS hosts and works with mocked simctl+WDA on darwin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-ios-"));

    try {
      const winAdapter = new IosSimulatorCaptureAdapter({ platform: "win32" });
      await assert.rejects(
        () =>
          winAdapter.start({
            sessionId: "sess_ios_fail",
            outputDir: tmpDir,
            viewport: { width: 393, height: 852, deviceScaleFactor: 3 },
            onFrame: () => {},
          }),
        /requires macOS \(darwin\)/,
      );

      // Start local mock WebDriverAgent HTTP server
      const wdaCalls = [];
      const wdaServer = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = chunks.length
            ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
            : undefined;
          wdaCalls.push({ method: req.method, url: req.url, body });
          res.writeHead(200, { "content-type": "application/json" });
          if (req.url === "/session") {
            res.end(JSON.stringify({ sessionId: "wda-1" }));
            return;
          }
          res.end(JSON.stringify({ value: null }));
        });
      });
      await new Promise((resolve) => wdaServer.listen(0, "127.0.0.1", resolve));
      const wdaUrl = `http://127.0.0.1:${wdaServer.address().port}`;

      const simctlCmds = [];
      const runner = {
        async exec(cmd, args) {
          simctlCmds.push([cmd, ...args]);
          if (args.includes("list")) {
            return {
              stdout: Buffer.from(
                JSON.stringify({
                  devices: {
                    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
                      {
                        udid: "SIM-16-PRO-UDID",
                        name: "iPhone 16 Pro",
                        state: "Booted",
                        isAvailable: true,
                      },
                    ],
                  },
                }),
              ),
              stderr: Buffer.alloc(0),
              exitCode: 0,
            };
          }
          if (args.includes("screenshot")) {
            const outPath = args[args.length - 1];
            fs.writeFileSync(outPath, SAMPLE_PNG);
            return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
          }
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
        },
        spawn(cmd, args) {
          simctlCmds.push([cmd, ...args]);
          return createFakeProcess();
        },
      };

      try {
        const iosAdapter = new IosSimulatorCaptureAdapter({
          platform: "darwin",
          allowMockOnNonMacOs: true,
          appId: "com.astrake.ios",
          wdaUrl,
          holdoutMs: 20,
          commandRunner: runner,
          extractVideoFrames: async () => [SAMPLE_PNG, SAMPLE_PNG],
        });

        await iosAdapter.start({
          sessionId: "sess_ios_1",
          outputDir: tmpDir,
          viewport: { width: 393, height: 852, deviceScaleFactor: 3 },
          onFrame: () => {},
        });

        await iosAdapter.runSteps([
          { type: "tap", x: 196, y: 420, label: "Sign In" },
          { type: "swipe", fromX: 196, fromY: 700, toX: 196, toY: 200, durationMs: 200 },
          { type: "type", text: "9876", masked: true },
        ]);

        const stats = await iosAdapter.stop();
        const res = iosAdapter.getLastResult();
        assert.ok(res);
        assert.ok(stats.emittedFrames >= 4);

        const manifest = parseFSceneManifest(
          JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8")),
        );
        const timeline = parseFSceneTimeline(
          JSON.parse(fs.readFileSync(path.join(tmpDir, "timeline.json"), "utf8")),
        );
        assert.equal(manifest.target.kind, "ios");
        assert.equal(manifest.target.title, "iPhone 16 Pro");
        assert.equal(manifest.producerVersion, PRODUCT_VERSION);
        assert.equal(timeline.actionEvents.length, 3);
        assert.ok(timeline.pointerSamples.some((p) => p.x === 196 && p.y === 420));
        assert.equal(timeline.keystrokes.filter((k) => k.masked).length, 4);

        const bezel = res.metadata?.iphoneBezel;
        assert.equal(bezel.bezel.kind, "iphone");
        assert.equal(bezel.notchStyle, "dynamic-island");
        assert.ok(simctlCmds.some((c) => c.includes("recordVideo")));
        assert.ok(wdaCalls.some((c) => c.url === "/session/wda-1/wda/touch/perform"));
        assert.ok(wdaCalls.some((c) => c.url === "/session/wda-1/wda/dragfromtoforduration"));
      } finally {
        await new Promise((resolve) => wdaServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detectMobileCapabilities reports adb, scrcpy-server, and xcrun simctl diagnostics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-mob-caps-"));
    const fakeJar = path.join(tmpDir, "scrcpy-server");
    fs.writeFileSync(fakeJar, "jar");

    try {
      const caps = await detectMobileCapabilities({
        platform: "linux",
        scrcpyServerJarPath: fakeJar,
        commandRunner: {
          async exec(cmd) {
            if (cmd.includes("adb")) {
              return {
                stdout: Buffer.from("Android Debug Bridge version 1.0.41\n"),
                stderr: Buffer.alloc(0),
                exitCode: 0,
              };
            }
            return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 1 };
          },
          spawn() {
            return createFakeProcess();
          },
        },
      });
      assert.equal(caps.adb.available, true);
      assert.equal(caps.scrcpyServer.available, true);
      assert.equal(caps.scrcpyServer.path, fakeJar);
      assert.equal(caps.xcrunSimctl.available, false);
      assert.ok(caps.xcrunSimctl.detail.includes("requires macOS"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("MobileFrameReorderBuffer maintains strict monotonic sequence", () => {
    const out = [];
    const buf = new MobileFrameReorderBuffer({
      maxFramesInFlight: 2,
      holdoutMs: 100,
      onEmit: (f) => out.push(f),
    });
    buf.seedFrame0(SAMPLE_PNG, 393, 852, "png");
    buf.push({
      sortKey: 50,
      timestampMs: 50,
      data: SAMPLE_PNG,
      width: 393,
      height: 852,
      format: "png",
      arrivedAtMs: 10,
    });
    buf.push({
      sortKey: 25,
      timestampMs: 25,
      data: SAMPLE_PNG,
      width: 393,
      height: 852,
      format: "png",
      arrivedAtMs: 20,
    });
    buf.flush(true, 300);
    assert.equal(out.length, 3);
    assert.deepEqual(
      out.map((f) => f.timestampMs),
      [0, 25, 50],
    );
  });
});
