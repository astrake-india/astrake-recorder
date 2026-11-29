import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { startDemoAppServer } from "@astrake/recorder-fixture-demo-app";
import { strToU8, zipSync } from "fflate";

const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(SDK_ROOT, "dist");
const CLI_BIN = path.join(DIST_DIR, "bin", "cli.js");
const EXPECTED_VERSION = fs
  .readFileSync(path.resolve(__dirname, "..", "..", "..", "VERSION"), "utf8")
  .trim();

function createGradientPng(width, height, baseRgb) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      raw[p] = (baseRgb[0] + (x % 32)) & 0xff;
      raw[p + 1] = (baseRgb[1] + (y % 32)) & 0xff;
      raw[p + 2] = baseRgb[2];
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function createSampleTraceZip(zipPath) {
  const png0 = createGradientPng(640, 360, [24, 60, 120]);
  const png1 = createGradientPng(640, 360, [48, 110, 180]);
  const ndjson = [
    {
      type: "context-options",
      platform: "win32",
      monotonicTime: 100,
      options: { viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 },
    },
    { type: "screencast-frame", sha1: "shot0", width: 640, height: 360, timestamp: 100 },
    {
      type: "before",
      callId: "act1",
      startTime: 250,
      method: "click",
      params: { selector: "#submit-btn" },
      title: "Click Submit",
      rect: { x: 240, y: 140, width: 120, height: 40 },
      a11y: { role: "button", name: "Submit" },
    },
    { type: "after", callId: "act1", endTime: 300 },
    { type: "screencast-frame", sha1: "shot1", width: 640, height: 360, timestamp: 850 },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  const zipped = zipSync({
    "trace.trace": strToU8(ndjson),
    "resources/shot0.png": new Uint8Array(png0),
    "resources/shot1.png": new Uint8Array(png1),
  });
  fs.writeFileSync(zipPath, zipped);
}

function listDistFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listDistFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

describe("@astrake/recorder SDK facade", () => {
  it("loads all 8 subpath exports in both ESM and CJS with bundled internal dependencies", async () => {
    const subpaths = [
      "index",
      "playwright",
      "adapters",
      "emitters",
      "ai",
      "orchestrator",
      "mcp",
      "presets",
      "studio",
    ];

    for (const sub of subpaths) {
      const esmMod = await import(pathToFileURL(path.join(DIST_DIR, `${sub}.js`)).href);
      const cjsMod = req(path.join(DIST_DIR, `${sub}.cjs`));
      assert.ok(Object.keys(esmMod).length > 0, `ESM ${sub} must export symbols`);
      assert.ok(Object.keys(cjsMod).length > 0, `CJS ${sub} must export symbols`);
    }

    const rootSdk = await import(pathToFileURL(path.join(DIST_DIR, "index.js")).href);
    assert.equal(rootSdk.PRODUCT_VERSION, EXPECTED_VERSION);
    assert.equal(rootSdk.SDK_VERSION, EXPECTED_VERSION);
    assert.equal(rootSdk.getNativeVersion(), EXPECTED_VERSION);

    const studioSdk = await import(pathToFileURL(path.join(DIST_DIR, "studio.js")).href);
    assert.equal(studioSdk.STUDIO_VERSION, EXPECTED_VERSION);
    assert.equal(typeof studioSdk.scaffoldStudioProject, "function");
    assert.equal(typeof studioSdk.runStudioQa, "function");

    const presets = await import(pathToFileURL(path.join(DIST_DIR, "presets.js")).href);
    assert.equal(presets.rekaUiPreset.name, "reka-ui");
    assert.equal(presets.ionicVuePreset.name, "ionic-vue");
    assert.equal(presets.genericWebPreset.name, "generic-web");

    // Verify dist/ has zero Bun.* globals and zero leaked internal @astrake/recorder-* imports
    const distFiles = listDistFiles(DIST_DIR).filter((f) => /\.(js|cjs|d\.ts|d\.cts)$/.test(f));
    const forbiddenWorkspaceImport = /["']@astrake\/recorder-(?!core-)[a-z-]+["']/;
    for (const file of distFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.equal(
        /\bBun\./.test(content),
        false,
        `dist file must not reference Bun global: ${file}`,
      );
      assert.equal(
        forbiddenWorkspaceImport.test(content),
        false,
        `dist file leaked unbundled workspace import: ${file}`,
      );
    }
  });

  it("runs dist/bin/cli.js --version and doctor under both Node and Bun", async () => {
    const ver = await execFileAsync(process.execPath, [CLI_BIN, "--version"]);
    assert.equal(ver.stdout.trim(), EXPECTED_VERSION);

    const doc = await execFileAsync(process.execPath, [CLI_BIN, "doctor", "--json"]);
    const report = JSON.parse(doc.stdout);
    assert.equal(report.productVersion, EXPECTED_VERSION);
    assert.equal(report.nativeAddon.available, true);
    assert.equal(report.nativeAddon.version, EXPECTED_VERSION);
    assert.ok(report.encoders?.selectedH264 || report.encoders?.selectedAv1);
  });

  it("executes end-to-end Orchestrator + Multi-Aspect Render + Emitters flow from dist/", async () => {
    const rootSdk = await import(pathToFileURL(path.join(DIST_DIR, "index.js")).href);
    const orchSdk = await import(pathToFileURL(path.join(DIST_DIR, "orchestrator.js")).href);
    const emittersSdk = await import(pathToFileURL(path.join(DIST_DIR, "emitters.js")).href);
    const presetsSdk = await import(pathToFileURL(path.join(DIST_DIR, "presets.js")).href);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-sdk-e2e-"));
    try {
      const traceZip = path.join(tmpRoot, "trace.zip");
      const sceneDir = path.join(tmpRoot, "demo.fscene");
      createSampleTraceZip(traceZip);

      const imported = await rootSdk.fromPlaywrightTrace(traceZip, sceneDir, {
        title: "SDK E2E Demo",
      });
      assert.ok(fs.existsSync(imported.manifestPath));

      const orchOut = path.join(tmpRoot, "orch-out");
      const orchestrator = new orchSdk.WorkflowOrchestrator({
        suiteId: "sdk-e2e-suite",
        outputDir: orchOut,
        captureWorkers: 1,
        renderWorkers: 1,
        workflows: [
          {
            id: "01-demo-flow",
            name: "Demo Flow",
            uiPreset: presetsSdk.rekaUiPreset,
            actions: [{ type: "click", selector: "#submit-btn" }],
          },
        ],
        captureDriver: {
          async capture(request) {
            return {
              sessionId: request.sessionId,
              fsceneDir: sceneDir,
              diagnostics: { pageErrors: [], consoleErrors: [], httpErrors: [] },
            };
          },
        },
        renderWorkflow: async ({ capture, outputDir }) => {
          const multi = await rootSdk.renderMultiAspect({
            sceneDir: capture.fsceneDir,
            fps: 15,
            outputs: [
              {
                aspect: "16:9",
                outputPath: path.join(outputDir, "demo-16x9.mp4"),
                format: "mp4-auto",
              },
              {
                aspect: "1:1",
                outputPath: path.join(outputDir, "demo-1x1.mp4"),
                format: "mp4-auto",
              },
            ],
            verify: true,
          });
          return multi.results.map((r) => ({
            kind: "video",
            path: r.outputPath,
            aspectRatio: r.aspect,
            width: r.width,
            height: r.height,
            format: r.format,
          }));
        },
      });

      const runRes = await orchestrator.run();
      assert.equal(runRes.ok, true);
      assert.equal(runRes.manifest.summary.passed, 1);
      assert.equal(runRes.manifest.workflows[0]?.artifacts.length, 2);
      assert.ok(fs.existsSync(path.join(orchOut, "demo-16x9.mp4")));
      assert.ok(fs.existsSync(path.join(orchOut, "demo-1x1.mp4")));

      const sop = await emittersSdk.emitSopGuide(sceneDir, path.join(tmpRoot, "sop"));
      assert.ok(fs.existsSync(sop.markdownPath));
      const interactive = await emittersSdk.emitInteractiveEmbed(
        sceneDir,
        path.join(tmpRoot, "interactive"),
      );
      assert.ok(fs.existsSync(interactive.htmlPath));
      const scorm = await emittersSdk.emitScormPackage(sceneDir, path.join(tmpRoot, "course.zip"), {
        videoPath: path.join(orchOut, "demo-16x9.mp4"),
      });
      assert.ok(fs.existsSync(scorm.zipPath));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("captures live demo-app via SDK dist/bin/cli.js and dist/ when Chromium is available", async () => {
    const pwSdk = await import(pathToFileURL(path.join(DIST_DIR, "playwright.js")).href);
    const rootSdk = await import(pathToFileURL(path.join(DIST_DIR, "index.js")).href);
    const launchOpts = pwSdk.resolveChromiumLaunchOptions({ headless: true });
    const hasChromium = Boolean(
      (launchOpts?.executablePath && fs.existsSync(launchOpts.executablePath)) ||
        (!launchOpts?.executablePath && !launchOpts?.channel),
    );
    if (!hasChromium) {
      return;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-sdk-live-"));
    const demoServer = await startDemoAppServer();
    const isBunOnWin = typeof process.versions.bun === "string" && process.platform === "win32";
    let worker = null;

    try {
      const actionsFile = path.join(tmpRoot, "actions.json");
      fs.writeFileSync(
        actionsFile,
        JSON.stringify([
          { type: "type", selector: "#full-name-input", text: "SDK Live Test", pace: "field" },
          { type: "click", selector: "#submit-form-btn", pace: "submit" },
        ]),
      );

      if (isBunOnWin) {
        worker = await pwSdk.createBrowserWorkerClient({ headless: true });
        const started = await worker.startRecording({
          url: demoServer.url,
          outputDir: tmpRoot,
          filename: "live-demo",
          fps: 15,
          headless: true,
        });
        await worker.interact(started.sessionId, JSON.parse(fs.readFileSync(actionsFile, "utf8")));
        const stopped = await worker.stopRecording(started.sessionId);
        assert.ok(stopped.captureStats.emittedFrames > 0);
        const mp4Out = path.join(tmpRoot, "live.mp4");
        const rendered = await rootSdk.renderScene({
          sceneDir: stopped.bundleDir,
          outputPath: mp4Out,
          width: 640,
          height: 360,
          fps: 15,
          verify: true,
        });
        assert.equal(rendered.verification?.passed, true);
      } else {
        const cliRes = await execFileAsync(process.execPath, [
          CLI_BIN,
          "record",
          demoServer.url,
          "--out",
          tmpRoot,
          "--filename",
          "live-demo",
          "--fps",
          "15",
          "--actions",
          actionsFile,
          "--json",
        ]);
        const stopped = JSON.parse(cliRes.stdout);
        assert.ok(stopped.captureStats.emittedFrames > 0);
      }
    } finally {
      if (worker) {
        await worker.close().catch(() => {});
      }
      await demoServer.close().catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
