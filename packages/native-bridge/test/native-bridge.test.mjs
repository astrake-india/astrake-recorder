import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const EXPECTED_VERSION = fs
  .readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "VERSION"),
    "utf8",
  )
  .trim();

import {
  NATIVE_BRIDGE_VERSION,
  alignCaptions,
  createNativeAiBridge,
  getNativeVersion,
  listCapturableWindows,
  mixAudioTrack,
  planIdleHoldStretch,
  probeEncoders,
  renderMultiAspect,
  renderScene,
  resolveNativeBinaryPath,
  synthesizeAmbientBed,
  synthesizeSfxTrack,
  synthesizeSpeech,
  verifyMedia,
} from "../dist/index.js";

const req = createRequire(import.meta.url);

// Minimal valid RGBA PNG generator using Node built-in zlib (zero external deps)
function createSolidPng(width, height, rgba) {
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = (rgba[0] + (x % 48)) & 0xff;
      raw[p + 1] = (rgba[1] + (y % 48)) & 0xff;
      raw[p + 2] = rgba[2];
      raw[p + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function createSyntheticScene(rootDir) {
  const framesDir = path.join(rootDir, "frames");
  fs.mkdirSync(framesDir, { recursive: true });

  const png0 = createSolidPng(1280, 720, [24, 92, 180, 255]);
  const png1 = createSolidPng(1280, 720, [48, 128, 210, 255]);
  fs.writeFileSync(path.join(framesDir, "frame-000000.png"), png0);
  fs.writeFileSync(path.join(framesDir, "frame-000001.png"), png1);

  const manifest = {
    schemaVersion: "1.0.0",
    producerVersion: EXPECTED_VERSION,
    sessionId: "bridge-e2e",
    createdAt: "2026-11-28T00:00:00Z",
    target: {
      kind: "web",
      title: "Astrake Recorder Bridge Demo",
      url: "https://demo.astrake.local/projects",
    },
    viewport: {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
    },
    durationMs: 600,
    nominalFps: 30,
    frames: [
      {
        index: 0,
        timestampMs: 0,
        path: "frames/frame-000000.png",
        format: "png",
        width: 1280,
        height: 720,
      },
      {
        index: 1,
        timestampMs: 300,
        path: "frames/frame-000001.png",
        format: "png",
        width: 1280,
        height: 720,
      },
    ],
    tracks: {
      timeline: "timeline.json",
      audio: [],
      captions: [],
    },
  };

  const timeline = {
    schemaVersion: "1.0.0",
    pointerSamples: [
      { timestampMs: 0, x: 240, y: 180, state: "move" },
      { timestampMs: 200, x: 640, y: 360, state: "down" },
      { timestampMs: 450, x: 960, y: 460, state: "move" },
    ],
    actionEvents: [
      {
        id: "ch1",
        timestampMs: 0,
        type: "chapter",
        label: "Create New Project",
      },
      {
        id: "act1",
        timestampMs: 200,
        type: "click",
        rect: { x: 580, y: 330, width: 120, height: 48 },
      },
    ],
    keystrokes: [{ timestampMs: 250, key: "Control+k", masked: false }],
    domRects: [],
    narrationCues: [
      {
        id: "cue-1",
        timestampMs: 0,
        endTimestampMs: 400,
        text: "Click New Project to begin.",
        locale: "en-US",
        actionEventId: "act1",
        holdStrategy: "stretch-idle",
      },
    ],
    captions: {
      "en-US": [
        {
          id: "c1",
          startMs: 0,
          endMs: 600,
          text: "Press Ctrl K to open commands",
          words: [
            { word: "Press", startMs: 0, endMs: 150 },
            { word: "Ctrl", startMs: 150, endMs: 300 },
            { word: "K", startMs: 300, endMs: 450 },
            { word: "to", startMs: 450, endMs: 520 },
            { word: "open", startMs: 520, endMs: 600 },
          ],
        },
      ],
    },
  };

  fs.writeFileSync(path.join(rootDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(rootDir, "timeline.json"), JSON.stringify(timeline, null, 2));
}

describe("@astrake/recorder-native-bridge", () => {
  it("loads the compiled .node addon in both ESM and CJS and matches SSOT version", () => {
    const resolved = resolveNativeBinaryPath();
    assert.ok(fs.existsSync(resolved), `Native binary must exist at ${resolved}`);
    assert.equal(getNativeVersion(), NATIVE_BRIDGE_VERSION);
    assert.equal(getNativeVersion(), EXPECTED_VERSION);

    const cjs = req("../dist/index.cjs");
    assert.equal(cjs.getNativeVersion(), EXPECTED_VERSION);
  });

  it("probes GPL-free encoders and rejects GPL software encoders", async () => {
    const probe = await probeEncoders();
    assert.ok(
      probe.selectedH264 || probe.selectedAv1,
      "Expected at least one functional GPL-free MP4 encoder (H.264 or AV1)",
    );
    assert.equal(probe.supportsGif, true);
    for (const enc of probe.encoders) {
      assert.ok(
        ["hardware", "lgplSoftware"].includes(enc.tier),
        `Unexpected encoder tier: ${enc.tier}`,
      );
    }
  });

  it("synthesizes speech, aligns captions, mixes -14 LUFS audio, plans idle-hold stretch, and lists windows", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-bridge-audio-"));
    try {
      const sceneDir = path.join(tmpRoot, "scene.fscene");
      createSyntheticScene(sceneDir);

      const ttsWav = path.join(tmpRoot, "cue-1.wav");
      const tts = await synthesizeSpeech({
        text: "Click New Project to begin.",
        locale: "en-US",
        outputPath: ttsWav,
        modelsDir: path.join(tmpRoot, "empty-models"),
        allowFallback: true,
      });
      assert.equal(tts.sampleRateHz, 24000);
      assert.equal(tts.channels, 1);
      assert.ok(tts.durationMs > 300);
      assert.ok(tts.wavBytes.byteLength > 44);
      assert.ok(fs.existsSync(ttsWav));
      assert.equal(tts.wordTimings.length, 5);

      const aligned = await alignCaptions({
        wavBytes: tts.wavBytes,
        referenceText: "Click New Project to begin.",
        locale: "en-US",
        modelsDir: path.join(tmpRoot, "empty-models"),
        allowFallback: true,
      });
      assert.equal(aligned.words.length, 5);
      assert.ok(aligned.durationMs > 300);

      const mixedWav = path.join(tmpRoot, "master.wav");
      const mixed = await mixAudioTrack({
        cues: [{ id: "cue-1", startMs: 0, audioPath: ttsWav }],
        outputPath: mixedWav,
        targetLufs: -14.0,
        minDurationMs: 1200,
      });
      assert.ok(fs.existsSync(mixedWav));
      assert.equal(mixed.sampleRateHz, 48000);
      assert.equal(mixed.channels, 2);
      assert.ok(Math.abs(mixed.integratedLufs - -14.0) < 1.0);
      assert.equal(mixed.speechWindows.length, 1);

      const stretch = await planIdleHoldStretch({
        sceneDir,
        locale: "en-US",
        cueDurationsMs: { "cue-1": tts.durationMs },
      });
      assert.ok(stretch.stretchedDurationMs >= stretch.originalDurationMs);
      assert.ok(stretch.stretchedTimeline.schemaVersion === "1.0.0");

      const aiBridge = createNativeAiBridge();
      const bridgedTts = await aiBridge.synthesizeTts({
        text: "Test bridge",
        locale: "en-US",
        modelsDir: path.join(tmpRoot, "empty-models"),
      });
      assert.ok(bridgedTts.wavBytes.byteLength > 44);

      if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        try {
          const windows = await listCapturableWindows();
          assert.ok(Array.isArray(windows));
        } catch (err) {
          assert.match(String(err?.message ?? err), /WAYLAND_DISPLAY|DISPLAY|PipeWire|X11/i);
        }
      } else {
        const windows = await listCapturableWindows();
        assert.ok(Array.isArray(windows));
      }

      // Verify audio muxing into MP4 in one pass
      const muxedMp4 = path.join(tmpRoot, "narrated.mp4");
      const muxRes = await renderScene({
        sceneDir,
        outputPath: muxedMp4,
        width: 640,
        height: 360,
        fps: 15,
        format: "mp4-auto",
        audioPath: mixedWav,
        verify: true,
      });
      assert.equal(muxRes.verification?.passed, true);
      assert.equal(muxRes.verification?.pixFmt, "yuv420p");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("renders 16:9, 9:16, 1:1 MP4 and GIF from synthetic .fscene and verifies with ffprobe", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-bridge-test-"));
    try {
      const sceneDir = path.join(tmpRoot, "scene.fscene");
      createSyntheticScene(sceneDir);

      const out16x9 = path.join(tmpRoot, "out-16x9.mp4");
      const out9x16 = path.join(tmpRoot, "out-9x16.mp4");
      const out1x1 = path.join(tmpRoot, "out-1x1.mp4");
      const outGif = path.join(tmpRoot, "out.gif");

      const multi = await renderMultiAspect({
        sceneDir,
        fps: 30,
        brandKit: {
          bezel: { kind: "macos-window", theme: "dark", showTrafficLights: true },
          captions: {
            enabled: true,
            style: "karaoke",
            position: "bottom",
            fontFamily: "Inter",
            fontSizePx: 28,
            textColor: "#FFFFFF",
            highlightColor: "#38BDF8",
            backgroundColor: "rgba(15, 23, 42, 0.85)",
            maxLines: 2,
          },
          cursor: {
            style: "macos",
            sizePx: 24,
            smoothing: "spring",
            motionBlur: true,
            clickRippleColor: "rgba(59, 130, 246, 0.45)",
            clickRippleRadiusPx: 28,
          },
        },
        outputs: [
          { aspect: "16:9", outputPath: out16x9, format: "mp4-auto" },
          { aspect: "9:16", outputPath: out9x16, format: "mp4-auto" },
          { aspect: "1:1", outputPath: out1x1, format: "mp4-auto" },
        ],
        verify: true,
      });

      assert.equal(multi.results.length, 3);
      const expectedDims = [
        [1920, 1080],
        [1080, 1920],
        [1080, 1080],
      ];
      for (let i = 0; i < 3; i++) {
        const res = multi.results[i];
        const [ew, eh] = expectedDims[i];
        assert.equal(res.width, ew);
        assert.equal(res.height, eh);
        assert.equal(res.verification?.passed, true);
        assert.equal(res.verification?.pixFmt, "yuv420p");
        assert.ok((res.verification?.durationSec ?? 0) > 0.2);
      }

      const gifRes = await renderScene({
        sceneDir,
        outputPath: outGif,
        width: 480,
        height: 270,
        format: "gif",
        fps: 12,
        verify: true,
      });
      assert.equal(gifRes.verification?.passed, true);
      assert.equal(gifRes.verification?.codecName, "gif");

      const manualCheck = await verifyMedia({
        path: out16x9,
        expectedWidth: 1920,
        expectedHeight: 1080,
        minDurationSec: 0.2,
      });
      assert.equal(manualCheck.passed, true);
      console.log(
        `[native-bridge benchmark] multi-aspect 3xMP4 total=${multi.totalDurationMs.toFixed(1)}ms, encoder=${multi.results[0].encoderUsed}`,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("synthesizes procedural SFX tracks and ambient beds natively in stereo 48kHz", async () => {
    const sfx = await synthesizeSfxTrack({
      totalDurationMs: 1500,
      cues: [
        { kind: "click", startMs: 150, gain: 0.8, pan: -0.2 },
        { kind: "whoosh", startMs: 700, gain: 0.75, pan: 0.2 },
      ],
    });
    assert.equal(sfx.channels, 2);
    assert.equal(sfx.sampleRateHz, 48000);
    assert.ok(sfx.durationMs >= 1490);
    assert.ok(sfx.wavBytes.byteLength > 1000);

    const bed = await synthesizeAmbientBed({
      mood: "clean",
      durationMs: 2000,
    });
    assert.equal(bed.channels, 2);
    assert.equal(bed.sampleRateHz, 48000);
    assert.ok(bed.durationMs >= 1980);
    assert.ok(bed.wavBytes.byteLength > 1000);
  });
});
