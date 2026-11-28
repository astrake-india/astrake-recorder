import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { resolveNodeExecutable } from "@astrake/recorder-capture-web";
import { PRODUCT_VERSION } from "@astrake/recorder-shared";
import { fromPlaywrightTrace } from "@astrake/recorder-trace-importer";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  EMITTERS_VERSION,
  decodePngToRgba,
  emitInteractiveEmbed,
  emitScormPackage,
  emitSopGuide,
  emitVideoSuite,
} from "../dist/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

async function createImportedTraceScene(tmpRoot) {
  const traceZip = path.join(tmpRoot, "trace.zip");
  const sceneDir = path.join(tmpRoot, "trace.fscene");

  const png0 = createGradientPng(1280, 720, [24, 60, 120]);
  const png1 = createGradientPng(1280, 720, [32, 90, 150]);

  const ndjson = [
    {
      type: "context-options",
      platform: "win32",
      monotonicTime: 100,
      options: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 },
    },
    { type: "screencast-frame", sha1: "shot0", width: 1280, height: 720, timestamp: 100 },
    {
      type: "before",
      callId: "act1",
      startTime: 200,
      method: "click",
      params: { selector: "#create-btn" },
      title: "Click Create Button",
      rect: { x: 480, y: 240, width: 160, height: 48 },
      a11y: { role: "button", name: "Create Workspace" },
    },
    { type: "after", callId: "act1", endTime: 260 },
    { type: "screencast-frame", sha1: "shot1", width: 1280, height: 720, timestamp: 1900 },
    {
      type: "before",
      callId: "act2",
      startTime: 2050,
      method: "fill",
      params: { selector: "#workspace-name", value: "Production Studio" },
      title: "Name Workspace",
      rect: { x: 480, y: 340, width: 260, height: 44 },
      a11y: { role: "textbox", name: "Workspace Name" },
    },
    { type: "after", callId: "act2", endTime: 2220 },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  fs.writeFileSync(
    traceZip,
    zipSync({
      "trace.trace": strToU8(ndjson),
      "resources/shot0.png": new Uint8Array(png0),
      "resources/shot1.png": new Uint8Array(png1),
    }),
  );

  await fromPlaywrightTrace(traceZip, sceneDir, {
    title: "Create Workspace Flow",
    deadGapSpeedup: 6,
    idleThresholdMs: 500,
  });

  // Add chapter + captions to timeline.json to exercise all emitter features
  const timelinePath = path.join(sceneDir, "timeline.json");
  const timeline = JSON.parse(fs.readFileSync(timelinePath, "utf8"));
  timeline.actionEvents.unshift({
    id: "ch_intro",
    timestampMs: 0,
    type: "chapter",
    label: "Workspace Setup",
  });
  timeline.captions = {
    "en-US": [
      {
        id: "cap_1",
        startMs: 0,
        endMs: 900,
        text: "Click Create Workspace to start a new project",
      },
    ],
  };
  fs.writeFileSync(timelinePath, JSON.stringify(timeline, null, 2));

  return sceneDir;
}

describe("@astrake/recorder-emitters", () => {
  it("exports SSOT PRODUCT_VERSION", () => {
    assert.equal(EMITTERS_VERSION, PRODUCT_VERSION);
  });

  it("orchestrates Video Suite (plain, 16:9, 9:16, 1:1, gif, webp) with mocked and real native bridge", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-emit-video-"));
    try {
      const sceneDir = await createImportedTraceScene(tmpRoot);

      // 1. Fast mocked orchestrator verification across all 6 variants
      const mockedDir = path.join(tmpRoot, "mocked-video-suite");
      const calls = [];
      const mockSuite = await emitVideoSuite(sceneDir, mockedDir, {
        renderer: {
          async renderScene(opts) {
            calls.push({ kind: "scene", outputPath: opts.outputPath, format: opts.format });
            fs.writeFileSync(opts.outputPath, "mock");
            return {
              aspect: opts.aspect ?? "custom",
              outputPath: opts.outputPath,
              format: opts.format ?? "mp4-h264",
              encoderUsed: "mock-encoder",
              width: opts.width ?? 1920,
              height: opts.height ?? 1080,
              fps: opts.fps ?? 30,
              frameCount: 15,
              durationMs: 500,
            };
          },
          async renderMultiAspect(opts) {
            calls.push({ kind: "multi", count: opts.outputs.length });
            const results = opts.outputs.map((o) => {
              fs.writeFileSync(o.outputPath, "mock");
              return {
                aspect: o.aspect,
                outputPath: o.outputPath,
                format: o.format ?? "mp4-h264",
                encoderUsed: "mock-encoder",
                width: o.aspect === "9:16" ? 1080 : o.aspect === "1:1" ? 1080 : 1920,
                height: o.aspect === "9:16" ? 1920 : 1080,
                fps: opts.fps ?? 30,
                frameCount: 15,
                durationMs: 500,
              };
            });
            return { results, totalDurationMs: 25 };
          },
        },
      });

      assert.equal(Object.keys(mockSuite.results).length, 6);
      assert.ok(fs.existsSync(path.join(mockedDir, "plain.mp4")));
      assert.ok(fs.existsSync(path.join(mockedDir, "studio-16x9.mp4")));
      assert.ok(fs.existsSync(path.join(mockedDir, "reels-9x16.mp4")));
      assert.ok(fs.existsSync(path.join(mockedDir, "social-1x1.mp4")));
      assert.ok(fs.existsSync(path.join(mockedDir, "preview.gif")));
      assert.ok(fs.existsSync(path.join(mockedDir, "preview.webp")));

      // 2. Real native-bridge render across studio-16x9, reels-9x16, social-1x1, preview.gif, preview.webp
      const realDir = path.join(tmpRoot, "real-video-suite");
      const realSuite = await emitVideoSuite(sceneDir, realDir, {
        variants: [
          "plain",
          "studio-16x9",
          "reels-9x16",
          "social-1x1",
          "preview-gif",
          "preview-webp",
        ],
        fps: 24,
        previewFps: 10,
        verify: true,
      });

      assert.equal(realSuite.results.plain?.verification?.passed, true);
      assert.equal(realSuite.results["studio-16x9"]?.verification?.passed, true);
      assert.equal(realSuite.results["reels-9x16"]?.verification?.passed, true);
      assert.equal(realSuite.results["social-1x1"]?.verification?.passed, true);
      assert.equal(realSuite.results["preview-gif"]?.verification?.passed, true);
      const webpBytes = fs.readFileSync(path.join(realDir, "preview.webp"));
      assert.ok(webpBytes.byteLength > 100);
      assert.equal(webpBytes.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(webpBytes.subarray(8, 12).toString("ascii"), "WEBP");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits Docusaurus Markdown + static HTML SOPs with cropped/annotated callout PNGs and localized text", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-emit-sop-"));
    try {
      const sceneDir = await createImportedTraceScene(tmpRoot);
      const sopDir = path.join(tmpRoot, "sop-es");

      const sop = await emitSopGuide(sceneDir, sopDir, {
        locale: "es-ES",
        markdownFlavor: "docusaurus",
        cropToTarget: true,
      });

      assert.equal(sop.steps.length, 2);
      assert.ok(sop.markdownPath && fs.existsSync(sop.markdownPath));
      assert.ok(sop.htmlPath && fs.existsSync(sop.htmlPath));

      const md = fs.readFileSync(sop.markdownPath, "utf8");
      assert.match(md, /^---\ntitle: "Create Workspace Flow"/);
      assert.match(md, /:::info Walkthrough Summary/);
      assert.match(md, /## Workspace Setup/);
      assert.match(md, /Haz clic en "Create Workspace"/);
      assert.match(md, /Escribe "Production Studio"/);
      assert.match(md, /\.\/assets\/step-01\.png/);

      const html = fs.readFileSync(sop.htmlPath, "utf8");
      assert.match(html, /<html lang="es-ES">/);
      assert.match(html, /assets\/step-01\.png/);

      for (const step of sop.steps) {
        assert.ok(fs.existsSync(step.imagePath));
        const decoded = decodePngToRgba(fs.readFileSync(step.imagePath));
        assert.ok(decoded.width >= 640);
        assert.ok(decoded.height >= 360);
        // Verify callout ring drew non-background pixels near local coordinate
        const lx = Math.round(step.calloutPoint.x - step.cropRect.x);
        const ly = Math.round(step.calloutPoint.y - step.cropRect.y);
        const ringIdx = (ly * decoded.width + Math.min(decoded.width - 1, lx + 24)) * 4;
        assert.ok((decoded.data[ringIdx] ?? 0) > 150, "Expected bright red/white callout ring");
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits zero-CDN Interactive HTML Embed and verifies click-through + keyboard nav in headless Chromium", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-emit-embed-"));
    try {
      const sceneDir = await createImportedTraceScene(tmpRoot);
      const embedDir = path.join(tmpRoot, "interactive-embed");

      const embed = await emitInteractiveEmbed(sceneDir, embedDir, {
        title: "Workspace Interactive Tour",
      });

      assert.equal(embed.stepCount, 2);
      assert.ok(fs.existsSync(embed.htmlPath));

      const html = fs.readFileSync(embed.htmlPath, "utf8");
      assert.doesNotMatch(html, /https?:\/\/[^"']+\.(js|css)/i);
      assert.match(html, /data:image\/png;base64,/);

      const nodeBin = resolveNodeExecutable();
      const runnerPath = path.join(__dirname, "playwright-embed-runner.mjs");
      const { stdout } = await execFileAsync(nodeBin, [runnerPath, "interactive", embed.htmlPath], {
        timeout: 45000,
      });

      const res = JSON.parse(stdout);
      assert.equal(res.ok, true);
      assert.deepEqual(res.consoleErrors, []);
      assert.deepEqual(res.pageErrors, []);
      assert.equal(res.initialCounter, "Step 1 of 2");
      assert.equal(res.hotspot1Pos.text, "1");
      assert.equal(res.afterClickCounter, "Step 2 of 2");
      assert.equal(res.afterLeftCounter, "Step 1 of 2");
      assert.equal(res.afterRightCounter, "Step 2 of 2");
      assert.equal(res.completionVisible, true);
      assert.equal(res.afterRestartCounter, "Step 1 of 2");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits valid SCORM 1.2, SCORM 2004, and xAPI .zip packages and verifies LMS API completion in Chromium", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-emit-scorm-"));
    try {
      const sceneDir = await createImportedTraceScene(tmpRoot);
      const dummyVideoPath = path.join(tmpRoot, "chapter1.mp4");
      fs.writeFileSync(dummyVideoPath, "synthetic-mp4-bytes");

      // SCORM 1.2
      const scorm12Zip = path.join(tmpRoot, "course-12.zip");
      const res12 = await emitScormPackage(sceneDir, scorm12Zip, {
        standard: "scorm-1.2",
        title: "SCORM 1.2 Course",
        videoPath: dummyVideoPath,
      });
      const files12 = unzipSync(fs.readFileSync(res12.zipPath));
      const manifest12 = strFromU8(files12["imsmanifest.xml"]);
      assert.match(manifest12, /imscp_rootv1p1p2/);
      assert.match(manifest12, /<schemaversion>1\.2<\/schemaversion>/);
      assert.match(manifest12, /adlcp:scormtype="sco"/);
      assert.ok(files12["chapters/chapter-01.mp4"]);
      assert.ok(files12["captions/captions-en-US.vtt"]);

      // SCORM 2004
      const scorm2004Zip = path.join(tmpRoot, "course-2004.zip");
      const res2004 = await emitScormPackage(sceneDir, scorm2004Zip, {
        standard: "scorm-2004",
        title: "SCORM 2004 Course",
      });
      const files2004 = unzipSync(fs.readFileSync(res2004.zipPath));
      const manifest2004 = strFromU8(files2004["imsmanifest.xml"]);
      assert.match(manifest2004, /imscp_v1p1/);
      assert.match(manifest2004, /2004 4th Edition/);
      assert.match(manifest2004, /adlcp:scormType="sco"/);
      assert.ok(files2004["assets/scorm-runtime.js"]);
      assert.ok(files2004["captions/captions-en-US.vtt"]);

      // xAPI
      const xapiZip = path.join(tmpRoot, "course-xapi.zip");
      await emitScormPackage(sceneDir, xapiZip, {
        standard: "xapi",
        title: "xAPI Course",
      });
      const filesXapi = unzipSync(fs.readFileSync(xapiZip));
      assert.ok(filesXapi["tincan.xml"]);
      assert.match(strFromU8(filesXapi["tincan.xml"]), /http:\/\/projecttincan\.com\/tincan\.xsd/);

      // Extract SCORM 2004 zip and run inside Playwright Chromium with mocked API_1484_11
      const unpackedDir = path.join(tmpRoot, "unpacked-2004");
      for (const [entryName, bytes] of Object.entries(files2004)) {
        const dest = path.join(unpackedDir, entryName);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes);
      }

      const nodeBin = resolveNodeExecutable();
      const runnerPath = path.join(__dirname, "playwright-embed-runner.mjs");
      const { stdout } = await execFileAsync(
        nodeBin,
        [runnerPath, "scorm", path.join(unpackedDir, "index.html")],
        { timeout: 45000 },
      );

      const scormRun = JSON.parse(stdout);
      assert.equal(scormRun.ok, true);
      assert.deepEqual(scormRun.consoleErrors, []);
      assert.deepEqual(scormRun.pageErrors, []);
      assert.equal(scormRun.badge, "SCORM 2004 Connected");
      assert.match(scormRun.quizResult, /Passed/);
      assert.ok(scormRun.scormCalls.some((c) => c[0] === "Initialize"));
      assert.ok(
        scormRun.scormCalls.some(
          (c) => c[0] === "SetValue" && c[1] === "cmi.completion_status" && c[2] === "completed",
        ),
      );
      assert.ok(
        scormRun.scormCalls.some(
          (c) => c[0] === "SetValue" && c[1] === "cmi.success_status" && c[2] === "passed",
        ),
      );
      assert.ok(scormRun.scormCalls.some((c) => c[0] === "Terminate"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
