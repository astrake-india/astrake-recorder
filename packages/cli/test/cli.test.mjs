import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { CLI_VERSION, runCli } from "../dist/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "..", "dist", "bin.js");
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
      params: { selector: "#save-btn" },
      title: "Click Save",
      rect: { x: 240, y: 140, width: 120, height: 40 },
      a11y: { role: "button", name: "Save" },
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

describe("@astrake/recorder-cli", () => {
  it("prints SSOT product version matching VERSION via runCli and subprocess", async () => {
    assert.equal(CLI_VERSION, EXPECTED_VERSION);

    let out = "";
    const code = await runCli(["--version"], {
      stdout: {
        write: (s) => {
          out += s;
        },
      },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.equal(out.trim(), EXPECTED_VERSION);

    const sub = await execFileAsync(process.execPath, [CLI_BIN, "--version"]);
    assert.equal(sub.stdout.trim(), EXPECTED_VERSION);

    const subShort = await execFileAsync(process.execPath, [CLI_BIN, "-V"]);
    assert.equal(subShort.stdout.trim(), EXPECTED_VERSION);
  });

  it("runs doctor subprocess and reports native .node, encoders, and capabilities", async () => {
    const res = await execFileAsync(process.execPath, [CLI_BIN, "doctor", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.productVersion, EXPECTED_VERSION);
    assert.equal(report.nativeAddon.available, true);
    assert.equal(report.nativeAddon.version, EXPECTED_VERSION);
    assert.ok(report.encoders?.selectedH264 || report.encoders?.selectedAv1);
    assert.ok(Array.isArray(report.models?.packs));
  });

  it("executes trace -> emit -> models list smoke flow via CLI subprocess", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-cli-test-"));
    try {
      const traceZip = path.join(tmpRoot, "trace.zip");
      const sceneDir = path.join(tmpRoot, "imported.fscene");
      const emitDir = path.join(tmpRoot, "artifacts");
      createSampleTraceZip(traceZip);

      const traceRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "trace",
        traceZip,
        "--out",
        sceneDir,
        "--json",
      ]);
      const imported = JSON.parse(traceRes.stdout);
      assert.equal(imported.bundleDir, sceneDir);
      assert.ok(fs.existsSync(path.join(sceneDir, "manifest.json")));

      const emitRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "emit",
        sceneDir,
        "--out",
        emitDir,
        "--targets",
        "sop,interactive,scorm",
        "--json",
      ]);
      const emitted = JSON.parse(emitRes.stdout);
      assert.ok(fs.existsSync(emitted.outputs.sop.markdownPath));
      assert.ok(fs.existsSync(emitted.outputs.interactive.htmlPath));
      assert.ok(fs.existsSync(emitted.outputs.scorm.zipPath));

      const modelsRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "models",
        "list",
        "--dir",
        path.join(tmpRoot, "models"),
        "--json",
      ]);
      const listed = JSON.parse(modelsRes.stdout);
      assert.equal(listed.packs.length, 4);

      const studioDir = path.join(tmpRoot, "studio-proj");
      const initRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "studio",
        "init",
        studioDir,
        "--mode",
        "showcase",
        "--aspect",
        "16:9",
        "--json",
      ]);
      const initParsed = JSON.parse(initRes.stdout);
      assert.ok(fs.existsSync(initParsed.scriptPath));
      assert.ok(fs.existsSync(initParsed.brandPath));

      const rawImg = path.join(tmpRoot, "sample-src.png");
      const outMedia = path.join(studioDir, "media", "hero.png");
      fs.writeFileSync(rawImg, createGradientPng(320, 180, [40, 100, 220]));
      const mediaRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "media",
        "image",
        rawImg,
        outMedia,
        "--credit",
        "CLI Test",
        "--json",
      ]);
      const mediaParsed = JSON.parse(mediaRes.stdout);
      assert.equal(mediaParsed.width, 320);
      assert.equal(mediaParsed.height, 180);
      assert.ok(fs.existsSync(outMedia));

      const pubRes = await execFileAsync(process.execPath, [
        CLI_BIN,
        "studio",
        "publish-pack",
        studioDir,
        "--no-thumbnail",
        "--json",
      ]);
      const pubParsed = JSON.parse(pubRes.stdout);
      assert.ok(fs.existsSync(pubParsed.chaptersPath));
      assert.match(pubParsed.chaptersText, /^0:00 /);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
