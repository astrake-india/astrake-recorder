# `/product-video` Studio Reference

## 1. CLI Commands (`npx astrake-recorder ...`)

```bash
# Scaffold a project (script.md + brand.json + folders)
npx astrake-recorder studio init ./my-video --mode demo|walkthrough|presentation|showcase|ad --aspect 16:9 --brand studio-dark

# Fast ~3s pre-flight contact sheet (work/preview/contact.jpg)
npx astrake-recorder studio preview ./my-video

# Render draft or production MP4 (+ optional SOP, clickable walkthrough, SCORM deliverables)
npx astrake-recorder studio render ./my-video --draft
npx astrake-recorder studio render ./my-video --emit sop,interactive,scorm

# Run 11-check automated QA gate + export contact.jpg & opening.jpg
npx astrake-recorder qa ./my-video

# Pull local ONNX models (+ optional extra Kokoro HF voices out of 55)
npx astrake-recorder models pull kokoro-82m-q8 moonshine-base-en --voice am_adam,bf_alice

# Interactive frame-pinned browser review UI (work/feedback.md)
npx astrake-recorder review ./my-video --port 8791
npx astrake-recorder review ./my-video --poll
npx astrake-recorder review ./my-video --ack <batchId>

# Normalize images or video clips with attribution logging (work/media-sources.json)
npx astrake-recorder media image <local|url|wikimedia:query> ./my-video/media/hero.png --credit "Source"
npx astrake-recorder media clip <local|url> ./my-video/media/demo.mp4 --start 2 --duration 6
```

---

## 2. MCP Tools (`astrake-recorder-mcp`)

- `studio_init` — scaffold `script.md` and `brand.json`
- `studio_preview` — capture 8-frame tiled `work/preview/contact.jpg`
- `studio_render` — render unified `.fscene` timeline + audio/SFX + deliverables
- `studio_qa` — run all 11 automated checks + contact sheets
- `studio_media` — normalize images/clips and record provenance in `work/media-sources.json`
- `synthesize_sfx` — generate procedural stereo WAV cues (`click`, `pop`, `tick`, `whoosh`, `zoom`, `impact`, `chime`, `riser`) or ambient synth beds (`clean`, `warm`, `pulse`, `minimal`)
- Live software tools: `record_page`, `interact_page`, `stop_recording`, `import_playwright_trace`, `render_studio`, `narrate_scene`, `emit_artifacts`, `doctor`

---

## 3. `script.md` Directives & Beat Formats

### Headers
- `Mode:` `demo` | `walkthrough` | `presentation` | `showcase` | `ad`
- `Aspect:` `16:9` (`1920x1080`) | `9:16` (`1080x1920`) | `1:1` (`1080x1080`)
- `Audience:` `general` | `eli5` | `technical`
- `Brand:` `studio-dark` | `studio-light` | `editorial-paper` | `product-blueprint` | `<path/to/brand.json>`
- `Voice:` `kokoro[:voice]` | `gemini[:voice]` | `elevenlabs[:voiceId]` | `openai[:voice]` | `none`
- `Voices:` `narrator=kokoro:af_heart, operator=kokoro:am_michael, app=kokoro:bf_emma`
- `Locale:` `en-US` | `en-GB` | `en-IN` | ... (`Allow locale fallback: true` or `--allow-locale-fallback`)
- `Music:` `synth:clean` | `synth:warm` | `synth:pulse` | `synth:minimal` | `<audio_path>` | `none`
- `Sound effects:` `on` | `off`
- `Captions:` `auto` | `on` | `off`

### Multi-Speaker & Action-Anchored `## Narration`
```markdown
## Narration
- s01: Opening hook line rendered in the narrator voice.
- s02@0.5s [narrator]: Timed offset inside scene s02.
- s02@action:play-btn+0.2s [operator]: Anchored to action id "play-btn" in actions.json.
- s02@after [app]: Follows the previous turn cleanly with a >=250ms non-overlapping gap.

## Pronunciation
- Astrake -> ass-trayk
- GSTIN -> G S T I N
```

### Visual Directives (`## Scenes`)
- `capture: ./session.fscene` or `capture: trace=./trace.zip` or `capture: url=https://app.example.com ; actions=actions.json ; audio=true` (`waitForAudioIdle` + Web Audio / `speechSynthesis` capture)
- `stage: graphics/custom.html ; Custom Label`
- `media: media/product.png ; Caption ; Credit`
- `hook: Headline ; Subtext ; BADGE`
- `stat: 60 FPS ; Label ; Subtext ; BADGE`
- `compare: Before :: item 1, item 2 ; After :: item 1, item 2 ; Heading`
- `callout: Headline ; Subtext ; BADGE`
- `device: laptop|phone|browser|product-box ; media/shot.png ; Headline ; Subtext`
- `quote: Quote text ; Author ; Role`
- `code: file.ts ; line 1 ; line 2`
- `cta: Action Headline ; Subtext ; BADGE`

### Word-Anchored Sound Cues (`## Sound`)
```markdown
## Sound
- @s01+0.10: impact 0.75
- @s02:keyword+0.05: whoosh 0.70 pan=-0.25
- @s04+0.20: chime 0.80
```
Supported SFX: `click`, `pop`, `tick`, `whoosh`, `zoom`, `impact`, `chime`, `riser`.

---

## 4. Custom HTML Stage API (`AstrakeStage`)

Custom `stage: graphics/world.html` files receive `brand.json` CSS tokens (`--st-bg`, `--st-surface`, `--st-accent`, `--st-accent-2`, `--st-text`, `--st-muted`), `STAGE_CSS`, and `window.AstrakeStage`:

```html
<div class="st-stage">
  <div id="cam" class="st-safe-frame">...</div>
</div>
<script>
  const stage = window.AstrakeStage.create({ durationSec: 4.0, seed: 42 });
  stage.onTick((t, progress) => {
    // Deterministic seek-safe DOM/Canvas/SVG updates
  }).finalize();
</script>
```

---

## 5. Optional Cloud Environment Variables

- `GEMINI_API_KEY` — enables `Voice: gemini:Kore` and Gemini Lyria music generation
- `ELEVENLABS_API_KEY` — enables `Voice: elevenlabs:<voiceId>`
- `OPENAI_API_KEY` — enables `Voice: openai:alloy`

By default, zero cloud keys are required: local `Kokoro-82M` / `Moonshine` ONNX and pure-Rust procedural SFX/ambient synthesis run offline.
