import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { strToU8, zipSync } from "fflate";
import { MCP_VERSION } from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN_PATH = path.resolve(__dirname, "..", "dist", "bin.js");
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
      params: { selector: "#create-btn" },
      title: "Click Create",
      rect: { x: 240, y: 140, width: 140, height: 42 },
      a11y: { role: "button", name: "Create" },
    },
    { type: "after", callId: "act1", endTime: 310 },
    { type: "screencast-frame", sha1: "shot1", width: 640, height: 360, timestamp: 900 },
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

function parseToolJson(callResult) {
  assert.ok(!callResult.isError, `Unexpected MCP tool error: ${JSON.stringify(callResult)}`);
  const firstText = callResult.content.find((c) => c.type === "text")?.text;
  assert.ok(firstText, "Expected JSON text content from MCP tool");
  return JSON.parse(firstText);
}

describe("@astrake/recorder-mcp", () => {
  it("spawns stdio MCP server, exposes all 10 tools, and executes end-to-end workflows", async () => {
    assert.equal(MCP_VERSION, EXPECTED_VERSION);
    assert.ok(fs.existsSync(MCP_BIN_PATH), `Expected MCP bin at ${MCP_BIN_PATH}`);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-mcp-test-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_BIN_PATH],
      stderr: "pipe",
    });
    const client = new Client({ name: "astrake-mcp-test-client", version: EXPECTED_VERSION });

    try {
      await client.connect(transport);
      const serverVersion = client.getServerVersion();
      assert.equal(serverVersion?.name, "astrake-recorder");
      assert.equal(serverVersion?.version, EXPECTED_VERSION);

      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      for (const expectedTool of [
        "cinematic_export",
        "convert_to_mp4",
        "doctor",
        "emit_artifacts",
        "import_playwright_trace",
        "interact_page",
        "narrate_scene",
        "record_page",
        "render_studio",
        "stop_recording",
        "studio_init",
        "studio_media",
        "studio_preview",
        "studio_qa",
        "studio_render",
        "synthesize_sfx",
      ]) {
        assert.ok(toolNames.includes(expectedTool), `Missing MCP tool: ${expectedTool}`);
      }

      const studioDir = path.join(tmpRoot, "mcp-studio");
      const studioInitRes = parseToolJson(
        await client.callTool({
          name: "studio_init",
          arguments: {
            projectDir: studioDir,
            mode: "showcase",
            aspect: "16:9",
          },
        }),
      );
      assert.equal(studioInitRes.status, "initialized");
      assert.ok(fs.existsSync(studioInitRes.scriptPath));

      const sfxOut = path.join(tmpRoot, "sfx.wav");
      const sfxRes = parseToolJson(
        await client.callTool({
          name: "synthesize_sfx",
          arguments: {
            outputPath: sfxOut,
            mode: "sfx",
            totalDurationMs: 1200,
            cues: [{ kind: "click", startMs: 100 }],
          },
        }),
      );
      assert.equal(sfxRes.status, "synthesized");
      assert.ok(fs.existsSync(sfxOut));

      const doctorRes = parseToolJson(await client.callTool({ name: "doctor", arguments: {} }));
      assert.equal(doctorRes.productVersion, EXPECTED_VERSION);
      assert.equal(doctorRes.nativeAddon.available, true);
      assert.equal(doctorRes.nativeAddon.version, EXPECTED_VERSION);
      assert.ok(doctorRes.encoders?.selectedH264 || doctorRes.encoders?.selectedAv1);

      const traceZipPath = path.join(tmpRoot, "sample.trace.zip");
      const sceneDir = path.join(tmpRoot, "sample.fscene");
      createSampleTraceZip(traceZipPath);

      const importRes = parseToolJson(
        await client.callTool({
          name: "import_playwright_trace",
          arguments: {
            traceZipPath,
            outputDir: sceneDir,
            title: "MCP Trace Demo",
          },
        }),
      );
      assert.equal(importRes.status, "imported");
      assert.ok(fs.existsSync(path.join(sceneDir, "manifest.json")));

      const narrateRes = parseToolJson(
        await client.callTool({
          name: "narrate_scene",
          arguments: {
            sceneDir,
            locale: "en-US",
            cues: [
              {
                id: "cue-1",
                timestampMs: 0,
                narrate: "Click Create to start a new workspace.",
                actionEventId: "act1",
              },
            ],
          },
        }),
      );
      assert.equal(narrateRes.status, "narrated");
      assert.ok(fs.existsSync(narrateRes.audioPath));
      assert.ok(Math.abs(narrateRes.integratedLufs - -14.0) < 1.5);

      const emitDir = path.join(tmpRoot, "artifacts");
      const emitRes = parseToolJson(
        await client.callTool({
          name: "emit_artifacts",
          arguments: {
            sceneDir,
            outputDir: emitDir,
            targets: ["sop", "interactive", "scorm"],
            title: "MCP Emitted Course",
          },
        }),
      );
      assert.equal(emitRes.status, "emitted");
      assert.ok(fs.existsSync(emitRes.outputs.sop.markdownPath));
      assert.ok(fs.existsSync(emitRes.outputs.interactive.htmlPath));
      assert.ok(fs.existsSync(emitRes.outputs.scorm.zipPath));

      const studioOut = path.join(tmpRoot, "studio-16x9.mp4");
      const renderRes = parseToolJson(
        await client.callTool({
          name: "render_studio",
          arguments: {
            sceneDir,
            outputPath: studioOut,
            aspect: "16:9",
            width: 640,
            height: 360,
            fps: 15,
            audioPath: narrateRes.audioPath,
            verify: true,
          },
        }),
      );
      assert.equal(renderRes.status, "rendered");
      assert.equal(renderRes.result.verification?.passed, true);
      assert.ok(fs.existsSync(studioOut));

      const legacyOut = path.join(tmpRoot, "legacy-converted.mp4");
      const convertRes = parseToolJson(
        await client.callTool({
          name: "convert_to_mp4",
          arguments: {
            inputPath: sceneDir,
            outputPath: legacyOut,
            fps: 15,
            verify: true,
          },
        }),
      );
      assert.equal(convertRes.status, "converted");
      assert.equal(convertRes.verification?.passed, true);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
