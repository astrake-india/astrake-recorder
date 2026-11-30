import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";

import {
  BUILTIN_BRAND_PRESETS,
  brandToRecorderBrandKit,
  evaluateMotionLiveliness,
  ingestMediaImage,
  parseStudioScript,
  readMediaSources,
  resolveStudioBrand,
  scaffoldStudioProject,
  syncSceneTimingsToScript,
} from "../dist/index.js";

function createTestPng(width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const p = y * stride + 1 + x * 4;
      raw[p] = 59;
      raw[p + 1] = 130;
      raw[p + 2] = 246;
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("@astrake/recorder-studio script, brand & media", () => {
  it("parses declarative script.md across demo, showcase, and ad directives", () => {
    const md = `# script.md: launch-film
Mode: ad
Aspect: 9:16
Audience: general
Brand: product-blueprint
Voice: kokoro:af_nova
Captions: on
Music: synth:pulse
Sound effects: on

## Narration
- s01: Still cutting release demos by hand?
- s02: Ship sixty FPS walkthroughs from one script.
- s03: Try it free today.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | 0s | 3.0s | hook: Ship Faster ; Zero manual editing ; AD | opening |
| s02 | auto | auto(4.0s) | compare: Before :: Slow cuts, Manual zoom ; After :: 60fps spring camera, Auto captions ; Studio Pipeline | compare |
| s03 | auto | auto(3.0s) | cta: npm i @astrake/recorder ; MIT Licensed SDK ; TRY NOW | close |

## Sound
- @s01+0.15: impact 0.85
- @s02:walkthroughs+0.05: whoosh 0.7 pan=-0.3
`;

    const spec = parseStudioScript(md);
    assert.equal(spec.slug, "launch-film");
    assert.equal(spec.mode, "ad");
    assert.equal(spec.aspect, "9:16");
    assert.equal(spec.scenes.length, 3);
    assert.equal(spec.scenes[0].visual.kind, "hook");
    assert.equal(spec.scenes[1].visual.kind, "compare");
    assert.deepEqual(spec.scenes[1].visual.leftItems, ["Slow cuts", "Manual zoom"]);
    assert.deepEqual(spec.scenes[1].visual.rightItems, ["60fps spring camera", "Auto captions"]);
    assert.equal(spec.soundCues.length, 2);
    assert.equal(spec.soundCues[1].anchorWord, "walkthroughs");
    assert.equal(spec.soundCues[1].pan, -0.3);
  });

  it("scaffolds project, resolves brand presets into BrandKit, and syncs scene timings", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-scaffold-"));
    try {
      const out = scaffoldStudioProject(tmp, {
        mode: "showcase",
        aspect: "16:9",
        brand: "editorial-paper",
        title: "Hardware Dock",
      });
      assert.equal(fs.existsSync(out.scriptPath), true);
      assert.equal(fs.existsSync(out.brandPath), true);

      const brand = resolveStudioBrand({ projectDir: tmp, presetName: "editorial-paper" });
      assert.equal(brand.name, BUILTIN_BRAND_PRESETS["editorial-paper"].name);
      const kit = brandToRecorderBrandKit(brand, { captionsEnabled: true });
      assert.equal(kit.bezel.theme, "light");
      assert.equal(kit.captions.enabled, true);

      syncSceneTimingsToScript(out.scriptPath, [
        { id: "s01", startSec: 0, endSec: 2.8 },
        { id: "s02", startSec: 2.8, endSec: 6.4 },
      ]);
      const updated = fs.readFileSync(out.scriptPath, "utf8");
      assert.match(updated, /\| s01 \| 0\.00s \| 2\.80s \|/);
      assert.match(updated, /\| s02 \| 2\.80s \| 6\.40s \|/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("normalizes local image assets and logs attribution into work/media-sources.json", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-studio-media-"));
    try {
      const srcPng = path.join(tmp, "raw.png");
      const outPng = path.join(tmp, "media", "hero.png");
      fs.writeFileSync(srcPng, createTestPng(640, 360));

      const entry = await ingestMediaImage({
        source: srcPng,
        outPath: outPng,
        credit: "Astrake Product Lab",
      });
      assert.equal(fs.existsSync(outPng), true);
      assert.equal(entry.width, 640);
      assert.equal(entry.height, 360);
      assert.equal(entry.credit, "Astrake Product Lab");

      const recorded = readMediaSources(tmp);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].out, "media/hero.png");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("evaluates motion liveliness checks accurately for active and frozen streams", () => {
    const lively = evaluateMotionLiveliness(
      [2.4, 3.1, 1.8, 2.0, 1.5, 2.9, 1.1, 2.2, 1.9, 2.5],
      5.5,
    );
    assert.equal(lively.passed, true);

    const frozen = evaluateMotionLiveliness(new Array(20).fill(0.01), 10.5);
    assert.equal(frozen.passed, false);
  });

  it("parses Voices, Allow locale fallback, Pronunciation, audio=true, and @action/@after multi-speaker turns", () => {
    const md = `# script.md: multi-speaker-demo
Mode: demo
Aspect: 16:9
Locale: en-US
Voice: kokoro:af_heart
Voices: narrator=kokoro:af_heart, operator=kokoro:am_michael, app=kokoro:bf_emma
Allow locale fallback: true

## Narration
- s01: Meet Astrake Recorder.
- s02@0.5s [narrator]: Watch the operator trigger live playback.
- s02@action:play-btn+0.2s [operator]: Triggering app response now.
- s02@after [app]: Response audio ready.

## Scenes
| id | start | end | visual | note |
|---|---|---|---|---|
| s01 | auto | auto(2.5s) | hook: Multi-Speaker ; Studio v0.3 ; DEMO | hook |
| s02 | auto | auto(3.0s) | capture: url=http://127.0.0.1:4173 ; actions=actions.json ; audio=true | live capture |

## Pronunciation
- Astrake -> ass-trayk
- GSTIN -> G S T I N
`;

    const spec = parseStudioScript(md);
    assert.equal(spec.allowLocaleFallback, true);
    assert.deepEqual(spec.voices, {
      narrator: "kokoro:af_heart",
      operator: "kokoro:am_michael",
      app: "kokoro:bf_emma",
    });
    assert.deepEqual(spec.pronunciations, {
      Astrake: "ass-trayk",
      GSTIN: "G S T I N",
    });
    assert.equal(spec.scenes[1]?.visual.captureAudio, true);
    assert.equal(spec.scenes[1]?.turns.length, 3);
    assert.equal(spec.scenes[1]?.turns[0]?.anchorKind, "offset");
    assert.equal(spec.scenes[1]?.turns[0]?.offsetSec, 0.5);
    assert.equal(spec.scenes[1]?.turns[1]?.anchorKind, "action");
    assert.equal(spec.scenes[1]?.turns[1]?.actionId, "play-btn");
    assert.equal(spec.scenes[1]?.turns[1]?.offsetSec, 0.2);
    assert.equal(spec.scenes[1]?.turns[1]?.speaker, "operator");
    assert.equal(spec.scenes[1]?.turns[2]?.anchorKind, "after");
    assert.equal(spec.scenes[1]?.turns[2]?.speaker, "app");
  });
});
