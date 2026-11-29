import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  STUDIO_VERSION,
  ackReviewFeedback,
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

  it("renders a full multi-scene product showcase from preview -> render -> 10/10 QA -> review", async () => {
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

      const qa = await runStudioQa({
        projectDir: tmp,
        videoPath: rendered.videoPath,
      });
      assert.equal(qa.passed, true, `QA failures: ${JSON.stringify(qa.checks, null, 2)}`);
      assert.equal(qa.checks.length, 10);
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
});
