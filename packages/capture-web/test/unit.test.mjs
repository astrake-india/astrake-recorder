import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PRODUCT_VERSION, parseFSceneManifest } from "@astrake/recorder-shared";
import {
  EXACT_PACING_PROFILE,
  GENERIC_WEB_PRESET,
  IONIC_VUE_PRESET,
  MonotonicFrameReorderBuffer,
  PACING_PROFILE,
  REKA_UI_PRESET,
  SNAPPY_PACING_PROFILE,
  buildZoomChains,
  buildZoomSegments,
  computeCropForBbox,
  computeKeystrokeDelay,
  createRng,
  planZoomCrops,
  resolveNodeExecutable,
  resolvePacingProfile,
  resolvePauseMs,
  resolveUiPreset,
  resolveWaitMs,
  writeCdpManifest,
} from "../dist/index.js";

describe("@astrake/recorder-capture-web unit tests", () => {
  it("reorders out-of-order frames, enforces monotonic timestamps, and drops late frames", () => {
    const emitted = [];
    const buf = new MonotonicFrameReorderBuffer({
      maxFramesInFlight: 3,
      holdoutMs: 180,
      onEmit: (f) => emitted.push(f),
    });

    buf.seedFrame0(Buffer.from("frame0"), 1280, 720);

    const t0 = 1000;
    // Frame with sortKey 2 arrives before sortKey 1
    buf.push({
      sortKey: 2.0,
      timestampMs: 120,
      data: Buffer.from("f2"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0,
    });
    buf.push({
      sortKey: 1.0,
      timestampMs: 80,
      data: Buffer.from("f1"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 10,
    });
    buf.push({
      sortKey: 3.0,
      timestampMs: 120,
      data: Buffer.from("f3"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 20,
    });

    // 3 frames in flight, none aged >= 180ms yet
    assert.equal(buf.flush(false, t0 + 50), 0);

    // Aging past 180ms holdout (buffer[0] arrived at t0 + 10) flushes f1 and f2
    const flushedOnHoldout = buf.flush(false, t0 + 190);
    assert.equal(flushedOnHoldout, 2);

    // Late frame arriving with sortKey <= lastEmittedSortKey (2.0) is dropped
    buf.push({
      sortKey: 1.5,
      timestampMs: 95,
      data: Buffer.from("late"),
      width: 1280,
      height: 720,
      arrivedAtMs: t0 + 190,
    });
    buf.flush(true, t0 + 200);
    buf.emitTailHold(300, 1280, 720);

    const stats = buf.getStats();
    assert.equal(stats.receivedFrames, 4);
    assert.equal(stats.reorderedFrames, 2);
    assert.equal(stats.droppedOutOfOrderFrames, 1);
    assert.equal(stats.emittedFrames, 5); // Frame 0 + f1 + f2 + f3 + tail

    // Strictly monotonic timestamps and sequential indices
    for (let i = 1; i < emitted.length; i++) {
      assert.ok(emitted[i].timestampMs > emitted[i - 1].timestampMs);
      assert.equal(emitted[i].index, i);
      assert.equal(emitted[i].monotonicSeq, i);
    }
    assert.equal(emitted[0].timestampMs, 0);
    assert.deepEqual(
      emitted.map((e) => e.data.toString()),
      ["frame0", "f1", "f2", "f3", "f3"],
    );
  });

  it("writes Zod-validated CDP manifest.json with PRODUCT_VERSION", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-cdp-unit-"));
    try {
      const { manifest, manifestPath } = writeCdpManifest({
        bundleDir: tmpDir,
        sessionId: "sess_unit_1",
        target: { kind: "web", url: "http://127.0.0.1:3000" },
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        durationMs: 500,
        nominalFps: 60,
        frames: [
          {
            index: 0,
            timestampMs: 0,
            path: "frames/frame-000000.webp",
            format: "webp",
            width: 1280,
            height: 720,
            byteSize: 1024,
            monotonicSeq: 0,
          },
        ],
        captureStats: {
          receivedFrames: 1,
          emittedFrames: 1,
          reorderedFrames: 0,
          droppedOutOfOrderFrames: 0,
        },
      });
      assert.ok(fs.existsSync(manifestPath));
      const parsed = parseFSceneManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
      assert.equal(parsed.producerVersion, PRODUCT_VERSION);
      assert.equal(parsed.sessionId, manifest.sessionId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("provides deterministic Mulberry32 PRNG and extensible PacingRule heuristics", () => {
    const rngA = createRng("session-seed-42");
    const rngB = createRng("session-seed-42");
    const seqA = Array.from({ length: 6 }, () => rngA());
    const seqB = Array.from({ length: 6 }, () => rngB());
    assert.deepEqual(seqA, seqB);

    const textDelay = computeKeystrokeDelay("A", " ", createRng(7), "text");
    assert.ok(textDelay >= PACING_PROFILE.typingMinMs + 60);

    const pinDelay = computeKeystrokeDelay("5", "4", createRng(7), "pin");
    assert.ok(pinDelay >= PACING_PROFILE.pinMinMs && pinDelay <= PACING_PROFILE.pinMaxMs);

    const customRules = [
      {
        id: "custom-cta",
        actionTypes: ["click"],
        selectorPattern: /#primary-cta/,
        pauseMs: 1444,
      },
    ];
    assert.equal(
      resolvePauseMs({ type: "click", selector: "#primary-cta" }, PACING_PROFILE, customRules),
      1444,
    );
    // Explicit pauseAfter and wait.ms are honored verbatim without requiring paceOverride
    assert.equal(
      resolvePauseMs(
        { type: "click", selector: "#primary-cta", pauseAfter: 50 },
        PACING_PROFILE,
        customRules,
      ),
      50,
    );
    assert.equal(resolveWaitMs({ type: "wait", ms: 100 }), 100);
    assert.equal(resolveWaitMs({ type: "wait", ms: 4500 }), 4500);
    assert.equal(resolveWaitMs({ type: "wait" }), PACING_PROFILE.pause.intro);

    assert.equal(resolvePacingProfile("calm"), PACING_PROFILE);
    assert.equal(resolvePacingProfile("snappy"), SNAPPY_PACING_PROFILE);
    assert.equal(resolvePacingProfile("exact"), EXACT_PACING_PROFILE);
    assert.equal(resolvePauseMs({ type: "click" }, EXACT_PACING_PROFILE), 0);
    assert.equal(EXACT_PACING_PROFILE.pause.closing, 0);
  });

  it("resolves generic-web, reka-ui, and ionic-vue UI framework presets", () => {
    assert.equal(GENERIC_WEB_PRESET.name, "generic-web");
    assert.ok(REKA_UI_PRESET.skeletonSelectors.includes('[data-slot="skeleton"]'));
    assert.ok(REKA_UI_PRESET.skeletonSelectors.includes(".au-skeleton"));
    assert.ok(REKA_UI_PRESET.injectedCss?.includes("[data-sonner-toaster]"));
    assert.ok(REKA_UI_PRESET.calendarSelectors?.root.includes("calendar"));

    assert.ok(IONIC_VUE_PRESET.skeletonSelectors.includes("ion-skeleton-text"));
    assert.ok(IONIC_VUE_PRESET.themeClasses?.includes("ion-palette-dark"));
    assert.equal(IONIC_VUE_PRESET.preferVisibleLocator, true);
    assert.equal(resolveUiPreset("reka-ui").name, "reka-ui");
    assert.equal(resolveUiPreset("ionic-vue").name, "ionic-vue");
  });

  it("coalesces zoom chains and computes clamped target crops", () => {
    const crop = computeCropForBbox({ x: 10, y: 10, width: 40, height: 20 }, 1.4, 1280, 720);
    assert.ok(crop.x >= 0 && crop.y >= 0);
    assert.equal(crop.width, Math.round(1280 / 1.4));

    const timeline = {
      viewport: { width: 1280, height: 720 },
      durationMs: 10000,
      actionEvents: [
        // Two nearby actions < 28px crop delta and < 2.5s -> coalesced into 1 target
        {
          id: "a1",
          timestampMs: 500,
          endTimestampMs: 700,
          type: "click",
          selector: "#first",
          rect: { x: 200, y: 200, width: 100, height: 40 },
        },
        {
          id: "a2",
          timestampMs: 1200,
          endTimestampMs: 1400,
          type: "type",
          selector: "#first-near",
          rect: { x: 205, y: 205, width: 100, height: 40 },
        },
        // Farther target within chainGap (2.5s) -> panned within same chain
        {
          id: "a3",
          timestampMs: 3200,
          endTimestampMs: 3500,
          type: "click",
          selector: "#second",
          rect: { x: 900, y: 500, width: 120, height: 40 },
        },
        // Distant in time (> chainGap) -> second chain
        {
          id: "a4",
          timestampMs: 9000,
          endTimestampMs: 9200,
          type: "click",
          selector: "#third",
          rect: { x: 600, y: 300, width: 100, height: 40 },
        },
      ],
    };

    const chains = buildZoomChains(timeline);
    assert.equal(chains.length, 2);
    assert.equal(chains[0].targets.length, 2);
    assert.ok(chains[0].targets[0].panStartSec != null);
    assert.equal(chains[1].targets.length, 1);

    const segments = buildZoomSegments(timeline);
    assert.equal(segments.length, 2);

    const plan = planZoomCrops(
      { actionEvents: timeline.actionEvents },
      timeline.viewport,
      timeline.durationMs,
    );
    assert.equal(plan.chains.length, 2);
    assert.equal(plan.durationSec, 10);
  });

  it("resolves Node.js executable cleanly across runtimes", () => {
    const nodePath = resolveNodeExecutable();
    assert.ok(nodePath.length > 0);
    assert.ok(fs.existsSync(nodePath));
  });
});
