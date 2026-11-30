import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  FSCENE_SCHEMA_VERSION,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import { startDemoAppServer } from "../../../fixtures/demo-app/dist/index.js";
import { buildZoomChains, createBrowserWorkerClient, readFSceneBundle } from "../dist/index.js";

describe("@astrake/recorder-capture-web real Playwright E2E", () => {
  let demoApp;
  let worker;
  let tmpRoot;

  before(async () => {
    demoApp = await startDemoAppServer();
    worker = await createBrowserWorkerClient({ headless: true });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-capture-e2e-"));
  });

  after(async () => {
    await worker?.close().catch(() => {});
    await demoApp?.close().catch(() => {});
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("executes all 18 actions via Node worker and emits valid .fscene v1 bundle with 60Hz telemetry", async () => {
    const uploadFile = path.join(tmpRoot, "sample-upload.txt");
    fs.writeFileSync(uploadFile, "astrake upload fixture");

    const fastPacing = {
      name: "e2e-fast",
      typingAvgMs: 8,
      typingMinMs: 5,
      typingMaxMs: 12,
      pinAvgMs: 10,
      pinMinMs: 6,
      pinMaxMs: 14,
      mouseSpeedPxPerSec: 3600,
      mouseMinMs: 30,
      mouseMaxMs: 90,
      mouseStepMs: 16,
      preClickBeatMs: 15,
      pause: {
        intro: 30,
        field: 25,
        select: 25,
        click: 25,
        modal: 30,
        submit: 40,
        page: 40,
        scroll: 25,
        inspect: 25,
        closing: 50,
      },
    };

    const started = await worker.startRecording({
      url: demoApp.url,
      outputDir: tmpRoot,
      filename: "demo-full",
      uiPreset: "reka-ui",
      format: "webp",
      strict: true,
      pacing: fastPacing,
      legacyDomCursor: false,
    });

    const results = await worker.interact(started.sessionId, [
      { type: "wait", ms: 60, paceOverride: true },
      { type: "type", selector: "#full-name-input", text: "Ada Lovelace", zoom: true },
      { type: "type", selector: "#notes-input", text: "Temporary text" },
      { type: "clear", selector: "#notes-input" },
      { type: "type", selector: "#notes-input", text: "Verified session note", clear: true },
      { type: "select", selector: "#native-role-select", value: "editor" },
      { type: "select", selector: "#custom-role-trigger", label: "Engineering" },
      {
        type: "autocomplete",
        selector: "#autocomplete-trigger",
        query: "Gamma",
        optionText: "Gamma Capture",
      },
      { type: "pinInput", selector: "#pin-input", pin: "135", mode: "keypad" },
      { type: "pinInput", selector: "#pin-input", pin: "246", mode: "type" },
      { type: "datePicker", selector: "#date-picker-root", date: "2026-05-14", mode: "type" },
      { type: "datePicker", selector: "#date-picker-root", date: "2026-06-18", mode: "calendar" },
      { type: "upload", selector: "#attachment-input", files: uploadFile },
      { type: "hover", selector: "#hover-target" },
      { type: "assertVisible", selector: "#hover-tooltip" },
      { type: "click", selector: "#open-modal-btn" },
      { type: "waitForSelector", selector: "#demo-modal.open", state: "visible" },
      { type: "click", selector: "#confirm-modal-btn" },
      { type: "click", selector: "#submit-form-btn", zoom: true },
      { type: "assertText", selector: "#form-status", contains: "Submitted: Ada Lovelace" },
      { type: "scroll", y: 500, smooth: false },
      { type: "assertVisible", selector: "#scroll-target" },
      { type: "press", key: "Home" },
      { type: "evaluate", script: "document.documentElement.dataset.e2eEvaluated = 'yes';" },
      { type: "navigate", url: `${demoApp.url}/settings` },
      { type: "assertUrl", includes: "/settings" },
      { type: "assertText", selector: "#settings-copy", contains: "Workspace preferences" },
    ]);

    assert.equal(results.length, 27);

    const stopped = await worker.stopRecording(started.sessionId);
    assert.ok(fs.existsSync(stopped.manifestPath));
    assert.ok(fs.existsSync(stopped.timelinePath));

    const bundle = readFSceneBundle(stopped.bundleDir);
    const manifest = parseFSceneManifest(bundle.manifest);
    const timeline = parseFSceneTimeline(bundle.timeline);

    assert.equal(manifest.schemaVersion, FSCENE_SCHEMA_VERSION);
    assert.equal(manifest.producerVersion, PRODUCT_VERSION);
    assert.equal(manifest.target.kind, "web");
    assert.equal(manifest.nominalFps, 60);
    assert.ok(manifest.frames.length >= 2);
    assert.equal(manifest.frames[0].timestampMs, 0);
    assert.equal(manifest.captureStats?.emittedFrames, manifest.frames.length);

    for (let i = 0; i < manifest.frames.length; i++) {
      const f = manifest.frames[i];
      assert.equal(f.index, i);
      assert.ok(fs.existsSync(path.join(stopped.bundleDir, f.path)));
      assert.ok((f.byteSize ?? 0) > 0);
      if (i > 0) {
        assert.ok(f.timestampMs > manifest.frames[i - 1].timestampMs);
      }
    }

    // 60Hz pointer telemetry verification
    assert.ok(timeline.pointerSamples.length > 20);
    const states = new Set(timeline.pointerSamples.map((s) => s.state));
    assert.ok(states.has("move"));
    assert.ok(states.has("down"));
    assert.ok(states.has("up"));
    for (let i = 1; i < timeline.pointerSamples.length; i++) {
      assert.ok(
        timeline.pointerSamples[i].timestampMs >= timeline.pointerSamples[i - 1].timestampMs,
      );
    }

    // Keystrokes + masked PIN keystrokes
    assert.ok(timeline.keystrokes.some((k) => !k.masked && k.text === "A"));
    assert.ok(timeline.keystrokes.some((k) => k.masked && k.key === "*"));

    // DOM rects + a11y + zoom chains
    assert.ok(timeline.domRects.length > 5);
    assert.ok(timeline.actionEvents.some((a) => a.a11y?.role === "button"));
    const zoomChains = buildZoomChains(
      { viewport: manifest.viewport, actionEvents: timeline.actionEvents },
      { requireZoomFlag: true },
    );
    assert.ok(zoomChains.length >= 1);
  });

  it("rejects pageerror, console.error, and same-origin HTTP >=400 under strict diagnostics gate", async () => {
    // 1. Uncaught pageerror on initial load
    await assert.rejects(
      () =>
        worker.startRecording({
          url: `${demoApp.url}/?triggerPageError=1`,
          outputDir: tmpRoot,
          filename: "err-page",
          strict: true,
        }),
      /Uncaught pageerror/,
    );

    // 2. Console error on initial load
    await assert.rejects(
      () =>
        worker.startRecording({
          url: `${demoApp.url}/?triggerConsoleError=1`,
          outputDir: tmpRoot,
          filename: "err-console",
          strict: true,
        }),
      /Console error/,
    );

    // 3. Same-origin HTTP 500 triggered by interaction
    const session = await worker.startRecording({
      url: `${demoApp.url}/errors`,
      outputDir: tmpRoot,
      filename: "err-http",
      strict: true,
    });

    await assert.rejects(
      () =>
        worker.interact(session.sessionId, [
          {
            type: "click",
            selector: "#btn-trigger-http-error",
            paceOverride: true,
            pauseAfter: 800,
          },
        ]),
      /HTTP >=400 API response/,
    );

    // Clean up failed session so worker remains healthy
    await worker.stopRecording(session.sessionId).catch(() => {});
  });

  it("captures Web Audio, speechSynthesis events, and custom action IDs when captureAudio is enabled", async () => {
    const html = `<!doctype html>
<html>
  <body>
    <button id="play-btn" type="button">Play App Response</button>
    <p id="status">idle</p>
    <script>
      document.getElementById("play-btn").addEventListener("click", () => {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 440;
        gain.gain.value = 0.25;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        setTimeout(() => {
          osc.stop();
          ctx.close().catch(() => {});
        }, 320);

        const utt = new SpeechSynthesisUtterance("Hello from app");
        utt.lang = "en-US";
        utt.onend = () => {
          document.getElementById("status").textContent = "done";
        };
        window.speechSynthesis.speak(utt);
      });
    </script>
  </body>
</html>`;

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const url = `http://127.0.0.1:${addr.port}/`;

    try {
      const started = await worker.startRecording({
        url,
        outputDir: tmpRoot,
        filename: "audio-capture",
        captureAudio: true,
        strict: true,
      });
      await worker.interact(started.sessionId, [
        {
          id: "play-btn",
          type: "click",
          selector: "#play-btn",
          paceOverride: true,
          pauseAfter: 100,
        },
        { type: "waitForAudioIdle", timeout: 5000 },
      ]);
      const stopped = await worker.stopRecording(started.sessionId);

      assert.ok(
        stopped.timeline.actionEvents.some((a) => a.id === "play-btn"),
        "expected custom action id 'play-btn' to be preserved",
      );
      const speechAct = stopped.timeline.actionEvents.find(
        (a) => a.metadata?.originalActionType === "app-speech",
      );
      assert.ok(speechAct, "expected intercepted speechSynthesis app-speech action event");
      assert.equal(speechAct.metadata?.text, "Hello from app");

      assert.ok(
        stopped.manifest.tracks.audio.length >= 1,
        "expected captured system audio track in manifest.tracks.audio",
      );
      const track = stopped.manifest.tracks.audio[0];
      assert.equal(track.kind, "system");
      const wavAbs = path.join(stopped.bundleDir, track.path);
      assert.ok(fs.existsSync(wavAbs), `expected captured WAV at ${wavAbs}`);
      assert.ok(
        fs.statSync(wavAbs).size > 44,
        "expected non-empty PCM WAV captured from Web Audio",
      );
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("supports deterministic rAF scrollTo, exact pacing without closing tail, and numeric zoom metadata", async () => {
    const html = `<!doctype html>
<html>
  <body style="margin:0;height:2800px;background:#09090b;color:#f8fafc;font-family:sans-serif;">
    <div style="height:2400px;padding:32px;">Top Spacer</div>
    <button id="bottom-btn" data-clicked="0" onclick="this.dataset.clicked='1'">Bottom Action</button>
    <div style="height:300px;">Footer</div>
  </body>
</html>`;

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const url = `http://127.0.0.1:${addr.port}/`;

    try {
      const started = await worker.startRecording({
        url,
        outputDir: tmpRoot,
        filename: "scroll-exact-check",
        pacing: "exact",
        strict: true,
      });
      const out = await worker.interact(started.sessionId, [
        { type: "wait", ms: 80 },
        { type: "scrollTo", fraction: 1, durationMs: 220, easing: "linear", pauseAfter: 40 },
        { type: "scrollTo", y: 0, durationMs: 180, easing: "easeInOut" },
        { type: "click", selector: "#bottom-btn", zoom: 1.35, pauseAfter: 40 },
        { type: "wait", id: "tail-exact", ms: 90 },
      ]);
      const stopped = await worker.stopRecording(started.sessionId);

      assert.ok(out[1]?.includes("scrolledTo (y="));
      assert.ok(out[2]?.includes("scrolledTo (y=0"));
      const scrollActs = stopped.timeline.actionEvents.filter((a) => a.type === "scroll");
      assert.equal(scrollActs.length, 2);
      const clickAct = stopped.timeline.actionEvents.find((a) => a.type === "click");
      assert.equal(clickAct?.metadata?.zoom, 1.35);
      const tailWait = stopped.timeline.actionEvents.find((a) => a.id === "tail-exact");
      assert.ok(tailWait, "expected tail-exact wait action");
      assert.ok(
        (tailWait.endTimestampMs ?? 0) - tailWait.timestampMs < 500,
        "expected exact wait ms=90 without clamping up to 800ms",
      );
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
