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
import {
  FSCENE_SCHEMA_VERSION,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import { strToU8, zipSync } from "fflate";
import {
  TRACE_IMPORTER_VERSION,
  buildTimelineCompressionPlan,
  fromPlaywrightTrace,
} from "../dist/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createValidPng(width, height, rgb) {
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
      raw[p] = rgb[0];
      raw[p + 1] = rgb[1];
      raw[p + 2] = rgb[2];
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

function createSyntheticPlaywrightTraceZip(zipPath) {
  const frame0 = createValidPng(1280, 720, [20, 40, 80]);
  const frame1 = createValidPng(1280, 720, [30, 85, 135]);
  const frame2 = createValidPng(1280, 720, [45, 120, 175]);

  const events = [
    {
      type: "context-options",
      platform: "win32",
      monotonicTime: 1000,
      options: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 },
    },
    {
      type: "screencast-frame",
      sha1: "frame_sha_0",
      width: 1280,
      height: 720,
      timestamp: 1000,
    },
    {
      type: "before",
      callId: "c1",
      startTime: 1100,
      method: "goto",
      params: { url: "https://app.astrake.local/projects" },
      title: "Open Projects Page",
    },
    { type: "after", callId: "c1", endTime: 1250 },
    {
      type: "screencast-frame",
      sha1: "frame_sha_1",
      width: 1280,
      height: 720,
      timestamp: 1300,
    },
    // Long 4200ms dead CI wait gap before next click (1250 -> 5450)
    {
      type: "before",
      callId: "c2",
      startTime: 5450,
      method: "click",
      params: { selector: "#new-project-btn" },
      title: "Click New Project",
      rect: { x: 900, y: 120, width: 160, height: 42 },
      a11y: { role: "button", name: "New Project" },
    },
    { type: "input", callId: "c2", point: { x: 980, y: 141 } },
    { type: "after", callId: "c2", endTime: 5520 },
    {
      type: "screencast-frame",
      sha1: "frame_sha_2",
      width: 1280,
      height: 720,
      timestamp: 5600,
    },
    {
      type: "before",
      callId: "c3",
      startTime: 5750,
      method: "fill",
      params: { selector: "#project-name", value: "Demo Alpha" },
      title: "Enter Project Name",
      rect: { x: 420, y: 260, width: 320, height: 40 },
    },
    { type: "after", callId: "c3", endTime: 5950 },
  ];

  const ndjson = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const zipped = zipSync({
    "trace.trace": strToU8(ndjson),
    "resources/frame_sha_0.png": new Uint8Array(frame0),
    "resources/frame_sha_1.png": new Uint8Array(frame1),
    "resources/frame_sha_2.png": new Uint8Array(frame2),
  });
  fs.writeFileSync(zipPath, zipped);
}

describe("@astrake/recorder-trace-importer", () => {
  it("exports SSOT PRODUCT_VERSION", () => {
    assert.equal(TRACE_IMPORTER_VERSION, PRODUCT_VERSION);
  });

  it("collapses dead CI wait gaps by configurable 4x-8x speedup while preserving monotonicity", () => {
    const plan = buildTimelineCompressionPlan(
      [
        { startMs: 100, endMs: 250 },
        { startMs: 4450, endMs: 4600 },
      ],
      4800,
      { idleThresholdMs: 600, deadGapSpeedup: 6 },
    );

    assert.equal(plan.collapsedGapCount, 1);
    assert.ok(plan.compressedDurationMs < 2000);
    assert.ok(plan.remap(4450) > plan.remap(250));
    assert.ok(plan.remap(4800) >= plan.remap(4600));
  });

  it("imports Playwright trace.zip into a Zod-validated .fscene v1 bundle with 60Hz smoothstep cursor", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-trace-import-"));
    try {
      const traceZip = path.join(tmpRoot, "trace.zip");
      const outDir = path.join(tmpRoot, "imported.fscene");
      createSyntheticPlaywrightTraceZip(traceZip);

      const imported = await fromPlaywrightTrace(traceZip, outDir, {
        deadGapSpeedup: 6,
        idleThresholdMs: 600,
        nominalFps: 60,
      });

      assert.equal(imported.manifest.schemaVersion, FSCENE_SCHEMA_VERSION);
      assert.equal(imported.manifest.producerVersion, PRODUCT_VERSION);
      assert.equal(imported.manifest.target.kind, "trace-zip");
      assert.equal(imported.manifest.target.url, "https://app.astrake.local/projects");
      assert.equal(imported.manifest.nominalFps, 60);
      assert.equal(imported.manifest.frames.length, 3);
      assert.equal(imported.manifest.frames[0].timestampMs, 0);

      for (let i = 0; i < imported.manifest.frames.length; i++) {
        const f = imported.manifest.frames[i];
        assert.equal(f.index, i);
        assert.ok(fs.existsSync(path.join(outDir, f.path)));
        assert.ok(f.sha256 && f.sha256.length === 64);
        if (i > 0) {
          assert.ok(f.timestampMs > imported.manifest.frames[i - 1].timestampMs);
        }
      }

      // Dead CI gap (4200ms) was collapsed at 6x
      assert.ok(imported.stats.collapsedGapCount >= 1);
      assert.ok(imported.stats.compressedDurationMs < imported.stats.originalDurationMs);

      // 60Hz smoothstep cursor + actions + keystrokes
      assert.ok(imported.timeline.pointerSamples.length > 30);
      const states = new Set(imported.timeline.pointerSamples.map((s) => s.state));
      assert.ok(states.has("move"));
      assert.ok(states.has("down"));
      assert.ok(states.has("up"));
      assert.ok(states.has("text"));

      for (let i = 1; i < imported.timeline.pointerSamples.length; i++) {
        assert.ok(
          imported.timeline.pointerSamples[i].timestampMs >=
            imported.timeline.pointerSamples[i - 1].timestampMs,
        );
      }

      assert.equal(imported.timeline.actionEvents.length, 3);
      assert.ok(imported.timeline.keystrokes.some((k) => k.text === "D" && !k.masked));
      assert.ok(imported.timeline.domRects.length >= 2);

      // Re-parse written files from disk
      const diskManifest = parseFSceneManifest(
        JSON.parse(fs.readFileSync(imported.manifestPath, "utf8")),
      );
      const diskTimeline = parseFSceneTimeline(
        JSON.parse(fs.readFileSync(imported.timelinePath, "utf8")),
      );
      assert.equal(diskManifest.sessionId, imported.manifest.sessionId);
      assert.equal(diskTimeline.actionEvents.length, 3);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("attaches withStudioCapture(page) to demo-app and writes a valid .fscene v1 bundle", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-cap-"));
    try {
      const nodeBin = resolveNodeExecutable();
      const runnerPath = path.join(__dirname, "studio-capture-runner.mjs");
      const { stdout } = await execFileAsync(nodeBin, [runnerPath, tmpRoot], {
        timeout: 45000,
      });

      const summary = JSON.parse(stdout);
      assert.equal(summary.ok, true);
      assert.ok(summary.frameCount >= 2);
      assert.ok(summary.pointerSampleCount >= 10);
      assert.ok(summary.actionCount >= 2);
      assert.equal(summary.hasChapter, true);
      assert.equal(summary.hasClickAction, true);
      assert.equal(summary.hasMaskedPinKeystroke, true);
      assert.ok(fs.existsSync(summary.outputManifestPath));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
