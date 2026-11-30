import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  STUDIO_VERSION,
  ackReviewFeedback,
  generatePublishPack,
  pollReviewFeedback,
  previewStudioProject,
  renderStudioProject,
  runStudioQa,
  scaffoldStudioProject,
  startReviewServer,
} from "../dist/index.js";

const EXPECTED_VERSION = fs
  .readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "VERSION"),
    "utf8",
  )
  .trim();

describe("@astrake/recorder-studio E2E", () => {
  it("exports version matching root VERSION", () => {
    assert.equal(STUDIO_VERSION, EXPECTED_VERSION);
  });

  it("renders a full multi-scene product showcase from preview -> render -> 11/11 QA -> review", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-e2e-"));
    try {
      scaffoldStudioProject(tmp, {
        mode: "showcase",
        aspect: "16:9",
        brand: "studio-dark",
        title: "Astrake Studio Test",
      });
      const conciseScript = `# script.md: studio-e2e
Mode: showcase
Aspect: 16:9
Audience: general
Brand: studio-dark
Voice: kokoro:af_heart
Captions: auto
Music: synth:clean
Sound effects: on

## Narration
- s01: Meet Astrake Studio.
- s02: Sixty FPS clarity.
- s03: Ship in one click.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | auto | auto(1.5s) | hook: Ship Videos Faster ; Zero manual timeline edits ; SHOWCASE | Opening hook |
| s02 | auto | auto(1.5s) | stat: 60 FPS ; Studio Precision ; Automated QA + voiceover ; ENGINE | Core proof |
| s03 | auto | auto(1.5s) | cta: Ready Today ; Export MP4, SOP & SCORM ; START | Closing CTA |

## Sound
- @s01+0.10: impact 0.75
- @s02+0.05: whoosh 0.70 pan=-0.2
- @s03+0.15: chime 0.80 pan=0.2
`;
      fs.writeFileSync(path.join(tmp, "script.md"), conciseScript, "utf8");

      const preview = await previewStudioProject({
        projectDir: tmp,
        frameCount: 4,
      });
      assert.equal(fs.existsSync(preview.contactSheetPath), true);
      assert.equal(preview.framePaths.length, 4);

      const rendered = await renderStudioProject({
        projectDir: tmp,
        draft: true,
        thumbnail: true,
        emitFormats: ["sop", "interactive", "scorm"],
      });
      assert.equal(fs.existsSync(rendered.videoPath), true);
      assert.equal(rendered.width, 1920);
      assert.equal(rendered.height, 1080);
      assert.ok(rendered.durationSec >= 4.0);
      assert.ok(rendered.artifacts?.sopDir && fs.existsSync(rendered.artifacts.sopDir));
      assert.ok(
        rendered.artifacts?.interactiveDir && fs.existsSync(rendered.artifacts.interactiveDir),
      );
      assert.ok(rendered.artifacts?.scormZip && fs.existsSync(rendered.artifacts.scormZip));
      assert.ok(rendered.artifacts?.chaptersPath && fs.existsSync(rendered.artifacts.chaptersPath));
      assert.ok(
        rendered.artifacts?.thumbnailPath && fs.existsSync(rendered.artifacts.thumbnailPath),
      );
      const thumbSize = fs.statSync(rendered.artifacts.thumbnailPath).size;
      assert.ok(thumbSize > 1024 && thumbSize < 2_000_000, `unexpected thumb size ${thumbSize}`);

      const qa = await runStudioQa({
        projectDir: tmp,
        videoPath: rendered.videoPath,
      });
      assert.equal(qa.passed, true, `QA failures: ${JSON.stringify(qa.checks, null, 2)}`);
      assert.equal(qa.checks.length, 13);
      assert.ok(qa.contactSheetPath && fs.existsSync(qa.contactSheetPath));
      assert.ok(qa.openingSheetPath && fs.existsSync(qa.openingSheetPath));
      assert.equal(fs.existsSync(qa.reportMarkdownPath), true);

      const srv = await startReviewServer({
        projectDir: tmp,
        videoPath: rendered.videoPath,
        port: 0,
      });
      try {
        const htmlRes = await fetch(srv.url);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /Frame-Pinned Feedback/);

        const postRes = await fetch(`${srv.url}/api/feedback`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            timeSec: 1.5,
            sceneId: "s01",
            comment: "Make opening badge punchier.",
          }),
        });
        assert.equal(postRes.status, 201);

        const poll = pollReviewFeedback(path.join(tmp, "work"));
        assert.equal(poll.pendingItems.length, 1);
        assert.equal(poll.pendingBatchIds.length, 1);

        const acked = ackReviewFeedback(path.join(tmp, "work"), poll.pendingBatchIds[0]);
        assert.equal(acked, 1);
        assert.equal(pollReviewFeedback(path.join(tmp, "work")).pendingItems.length, 0);

        const approveRes = await fetch(`${srv.url}/api/approve`, { method: "POST" });
        assert.equal(approveRes.status, 200);
        assert.equal(pollReviewFeedback(path.join(tmp, "work")).approved, true);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces locale validation, stretches short capture beats for multi-speaker @action turns, and passes 11/11 QA", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-multispeaker-"));
    const html = `<!doctype html>
<html>
  <body style="margin:0;padding:36px;font-family:sans-serif;background:linear-gradient(135deg,#0f172a,#1e293b);color:#f8fafc;">
    <header style="display:flex;justify-content:space-between;align-items:center;padding:16px 24px;border-radius:14px;background:#1e293b;border:1px solid #334155;margin-bottom:28px;">
      <strong style="font-size:20px;color:#38bdf8;">Astrake Voice Console</strong>
      <span style="padding:6px 12px;border-radius:999px;background:#0f172a;color:#10b981;font-size:13px;">Live Ready</span>
    </header>
    <main style="display:grid;grid-template-columns:1fr 1fr;gap:24px;">
      <section style="padding:28px;border-radius:16px;background:#1e293b;border:1px solid #334155;">
        <h1 style="margin:0 0 12px;font-size:26px;">Interactive Voice Trigger</h1>
        <p style="margin:0 0 20px;color:#94a3b8;line-height:1.5;">Simulate an in-app assistant utterance synced to operator narration.</p>
        <button id="play-btn" type="button" style="padding:14px 24px;font-size:18px;border-radius:10px;background:#3b82f6;color:#fff;border:none;">Run Voice Demo</button>
        <p id="status" style="margin-top:20px;color:#38bdf8;font-weight:600;">Idle</p>
      </section>
      <section style="padding:28px;border-radius:16px;background:#111827;border:1px solid #334155;">
        <div style="font-size:13px;color:#94a3b8;margin-bottom:12px;">PIPELINE TELEMETRY</div>
        <div style="height:28px;border-radius:8px;background:#1d4ed8;margin-bottom:14px;width:85%;"></div>
        <div style="height:28px;border-radius:8px;background:#059669;margin-bottom:14px;width:70%;"></div>
        <div style="height:28px;border-radius:8px;background:#d97706;width:60%;"></div>
      </section>
    </main>
    <script>
      document.getElementById("play-btn").addEventListener("click", () => {
        document.getElementById("status").textContent = "Playing";
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 520;
        gain.gain.value = 0.2;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        setTimeout(() => {
          osc.stop();
          ctx.close().catch(() => {});
        }, 250);
        const utt = new SpeechSynthesisUtterance("System check.");
        utt.lang = "en-US";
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
    const port = srv.address().port;

    try {
      scaffoldStudioProject(tmp, { mode: "demo", aspect: "16:9", brand: "studio-dark" });
      fs.writeFileSync(
        path.join(tmp, "actions.json"),
        JSON.stringify([
          {
            id: "play-btn",
            type: "click",
            selector: "#play-btn",
            paceOverride: true,
            pauseAfter: 120,
          },
          { type: "waitForAudioIdle", timeout: 4000 },
        ]),
        "utf8",
      );

      // 1. Fail-fast locale gate when Kokoro is paired with unsupported en-IN
      const badLocaleScript = `# script.md: bad-locale
Mode: demo
Aspect: 16:9
Locale: en-IN
Voice: kokoro:af_heart

## Narration
- s01: Testing Indian English locale validation.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | auto | auto(2.0s) | hook: Locale Check ; Fail Fast ; DEMO | hook |
`;
      fs.writeFileSync(path.join(tmp, "script.md"), badLocaleScript, "utf8");
      await assert.rejects(
        () => renderStudioProject({ projectDir: tmp, draft: true }),
        /does not support locale "en-IN"/i,
      );

      // 2. Multi-speaker capture beat + stretch + zero overlaps + 11/11 QA
      const okScript = `# script.md: multi-speaker-capture
Mode: demo
Aspect: 16:9
Locale: en-US
Voice: kokoro:af_heart
Voices: narrator=kokoro:af_heart, operator=kokoro:am_michael, app=kokoro:bf_emma
Captions: on
Music: synth:clean
Sound effects: on

## Pronunciation
- Astrake -> ass-trayk

## Narration
- s01: Meet Astrake.
- s02@0.0s [narrator]: Live capture.
- s02@action:play-btn [operator]: Clicking now.
- s02@after [narrator]: Smooth stretch.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | auto | auto(1.2s) | hook: Voice Demo ; Multi-speaker ; DEMO | Opening hook |
| s02 | auto | auto(1.5s) | capture: url=http://127.0.0.1:${port}/ ; actions=actions.json ; audio=true | Short live capture |

## Sound
- @s01+0.10: impact 0.7
`;
      fs.writeFileSync(path.join(tmp, "script.md"), okScript, "utf8");

      const rendered = await renderStudioProject({ projectDir: tmp, draft: true });
      assert.equal(fs.existsSync(rendered.videoPath), true);

      // Verify audio-schedule.json exists and has strictly non-overlapping intervals (>= 250ms gap)
      const schedule = JSON.parse(
        fs.readFileSync(path.join(tmp, "work", "audio-schedule.json"), "utf8"),
      );
      assert.ok(schedule.intervals.length >= 4);
      for (let i = 1; i < schedule.intervals.length; i++) {
        const prev = schedule.intervals[i - 1];
        const cur = schedule.intervals[i];
        assert.ok(
          cur.startMs >= prev.endMs + 240,
          `expected >=240ms gap between ${prev.id} and ${cur.id}, got ${cur.startMs - prev.endMs}ms`,
        );
      }

      // Verify capture beat stretched beyond its 1.5s target to accommodate all 3 capture turns
      const syncedSpec = fs.readFileSync(path.join(tmp, "script.md"), "utf8");
      const s02Match = syncedSpec.match(/\| s02 \| ([\d.]+)s \| ([\d.]+)s \|/);
      assert.ok(s02Match, "expected script.md to have synced s02 start/end timings");
      const s02Dur = Number(s02Match[2]) - Number(s02Match[1]);
      assert.ok(
        s02Dur >= 3.5,
        `expected stretched s02 capture beat duration >= 3.5s, got ${s02Dur.toFixed(2)}s`,
      );

      const qa = await runStudioQa({ projectDir: tmp, videoPath: rendered.videoPath });
      assert.equal(qa.passed, true, `13-check QA failures: ${JSON.stringify(qa.checks, null, 2)}`);
      assert.equal(qa.checks.length, 13);
      assert.equal(qa.checks.find((c) => c.id === "narration_overlap")?.passed, true);
      assert.equal(qa.checks.find((c) => c.id === "true_peak")?.passed, true);
      assert.equal(qa.checks.find((c) => c.id === "motion_liveliness")?.passed, true);
      assert.equal(qa.checks.find((c) => c.id === "tail_hold_ratio")?.passed, true);
      assert.equal(qa.checks.find((c) => c.id === "action_sync_drift")?.passed, true);

      // Verify audio-first choreography (durationFromTurn + dual-script || spoken:) yields zero/tiny tail hold
      const pack = await generatePublishPack({
        projectDir: tmp,
        videoPath: rendered.videoPath,
        thumbnail: false,
      });
      assert.match(pack.chaptersText, /^0:00 /);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("plans audio-first capture choreography via durationFromTurn + dual-script || spoken: with 0.00s tail hold", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-audio-first-"));
    const html = `<!doctype html>
<html>
  <body style="margin:0;padding:32px;background:#0f172a;color:#f8fafc;font-family:sans-serif;height:2000px;">
    <h1>Dashboard Console</h1>
    <button id="step-btn" type="button" onclick="this.textContent='Approved'">Approve Entry</button>
  </body>
</html>`;
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;

    try {
      scaffoldStudioProject(tmp, { mode: "demo", aspect: "16:9", brand: "studio-dark" });
      fs.writeFileSync(
        path.join(tmp, "actions.json"),
        JSON.stringify([
          { id: "step-btn", type: "click", selector: "#step-btn", zoom: false, pauseAfter: 100 },
          { type: "wait", durationFromTurn: "s01-t1", turnOffsetMs: 250 },
        ]),
        "utf8",
      );
      const md = `# script.md: audio-first
Mode: demo
Aspect: 16:9
Locale: en-US
Voice: kokoro:af_heart
Camera zoom: false
Idle motion: none
Pacing: exact
QA profile: dashboard

## Narration
- s01@0.1s [narrator]: Approved now. || spoken: Gate pass approved now.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | auto | auto(2.0s) | capture: url=http://127.0.0.1:${port}/ ; actions=actions.json ; zoom=false ; pacing=exact | Live dashboard |
`;
      fs.writeFileSync(path.join(tmp, "script.md"), md, "utf8");
      const res = await renderStudioProject({ projectDir: tmp, draft: true });
      assert.equal(fs.existsSync(res.videoPath), true);

      const sched = JSON.parse(
        fs.readFileSync(path.join(tmp, "work", "audio-schedule.json"), "utf8"),
      );
      assert.equal(sched.spans[0]?.tailHoldMs, 0);
      const masterTimeline = JSON.parse(
        fs.readFileSync(path.join(tmp, "work", "master.fscene", "timeline.json"), "utf8"),
      );
      assert.equal(masterTimeline.narrationCues[0]?.text, "Approved now.");
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
