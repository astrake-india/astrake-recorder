import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BRAND_KIT_SCHEMA_VERSION,
  DEFAULT_BRAND_KIT,
  DEFAULT_CALM_TRAINING_PACING,
  FSCENE_SCHEMA_VERSION,
  PRODUCT_VERSION,
  UnrestrictedInternalPolicy,
  createDefaultPolicyGate,
  parseBrandKit,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "../dist/index.js";

const EXPECTED_VERSION = fs
  .readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "VERSION"),
    "utf8",
  )
  .trim();

describe("@astrake/recorder-shared contracts", () => {
  it("exposes PRODUCT_VERSION matching root VERSION SSOT", () => {
    assert.equal(PRODUCT_VERSION, EXPECTED_VERSION);
  });

  it("validates .fscene v1 manifest and 60Hz timeline payloads", () => {
    const manifest = parseFSceneManifest({
      schemaVersion: FSCENE_SCHEMA_VERSION,
      producerVersion: PRODUCT_VERSION,
      sessionId: "sess_01",
      createdAt: "2026-11-28T19:00:00Z",
      target: {
        kind: "web",
        title: "Demo Login",
        url: "http://127.0.0.1:3000/login",
      },
      viewport: {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
      },
      durationMs: 1500,
      nominalFps: 60,
      frames: [
        {
          index: 0,
          timestampMs: 0,
          path: "frames/frame-000000.webp",
          format: "webp",
          width: 1280,
          height: 720,
        },
      ],
      tracks: {
        timeline: "timeline.json",
        audio: [],
        captions: [],
      },
      captureStats: {
        receivedFrames: 12,
        emittedFrames: 12,
        reorderedFrames: 2,
        droppedOutOfOrderFrames: 0,
      },
    });

    assert.equal(manifest.schemaVersion, "1.0.0");
    assert.equal(manifest.frames.length, 1);

    const timeline = parseFSceneTimeline({
      schemaVersion: FSCENE_SCHEMA_VERSION,
      pointerSamples: [
        {
          timestampMs: 16.67,
          x: 640,
          y: 360,
          state: "move",
          button: "none",
          targetRect: { x: 600, y: 340, width: 120, height: 40 },
        },
      ],
      actionEvents: [
        {
          id: "act_1",
          timestampMs: 120,
          type: "click",
          selector: "button[type='submit']",
          rect: { x: 600, y: 340, width: 120, height: 40 },
          a11y: { role: "button", name: "Sign In" },
        },
      ],
      keystrokes: [
        {
          timestampMs: 50,
          key: "Enter",
          masked: false,
        },
      ],
      narrationCues: [
        {
          id: "cue_1",
          timestampMs: 0,
          endTimestampMs: 1500,
          text: "Click Sign In to open the dashboard.",
          locale: "en-US",
        },
      ],
    });

    assert.equal(timeline.pointerSamples.length, 1);
    assert.equal(timeline.actionEvents[0]?.type, "click");
    assert.equal(timeline.narrationCues[0]?.holdStrategy, "stretch-idle");
  });

  it("parses BrandKit with studio defaults and optional corner watermark", () => {
    assert.equal(DEFAULT_BRAND_KIT.schemaVersion, BRAND_KIT_SCHEMA_VERSION);
    assert.equal(DEFAULT_BRAND_KIT.watermark.enabled, false);

    const custom = parseBrandKit({
      name: "acme-studio",
      watermark: {
        enabled: true,
        text: "Acme Corp",
        position: "top-right",
      },
    });

    assert.equal(custom.name, "acme-studio");
    assert.equal(custom.watermark.enabled, true);
    assert.equal(custom.watermark.position, "top-right");
  });

  it("provides UnrestrictedInternalPolicy as the default PolicyGate", () => {
    const gate = createDefaultPolicyGate();
    assert.ok(gate instanceof UnrestrictedInternalPolicy);

    const entitlements = gate.evaluate();
    assert.equal(entitlements.tier, "internal");
    assert.equal(entitlements.forceEvaluationWatermark, false);
    assert.equal(entitlements.allowedFeatures, "all");

    gate.assertFeature("emit.scorm");
    const resolved = gate.resolveRenderConstraints({
      width: 3840,
      height: 2160,
      workers: 16,
      features: ["ai.multilingual"],
    });
    assert.equal(resolved.width, 3840);
    assert.equal(resolved.workers, 16);
    assert.equal(resolved.forceEvaluationWatermark, false);
  });

  it("exports calm-training pacing profile defaults", () => {
    assert.equal(DEFAULT_CALM_TRAINING_PACING.name, "calm-training");
    assert.equal(DEFAULT_CALM_TRAINING_PACING.typingAvgMs, 95);
    assert.equal(DEFAULT_CALM_TRAINING_PACING.mouseSpeedPxPerSec, 520);
  });
});
