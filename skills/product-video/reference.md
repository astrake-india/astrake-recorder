# `/product-video` Studio Reference

## 1. CLI Commands (`npx astrake-recorder ...`)

```bash
# Scaffold a project (script.md + brand.json + folders)
npx astrake-recorder studio init ./my-video --mode demo|walkthrough|presentation|showcase|ad --aspect 16:9 --brand studio-dark

# Fast ~3s pre-flight contact sheet (work/preview/contact.jpg)
npx astrake-recorder studio preview ./my-video

# Render draft or production MP4 (+ optional thumbnail, SOP, clickable walkthrough, SCORM deliverables)
npx astrake-recorder studio render ./my-video --draft
npx astrake-recorder studio render ./my-video --emit sop,interactive,scorm --thumbnail

# Generate YouTube-sanitized work/youtube-chapters.txt + < 2 MB 1280x720 work/thumbnail.png
npx astrake-recorder studio publish-pack ./my-video

# Run 13-check automated QA gate + export contact.jpg & opening.jpg
npx astrake-recorder qa ./my-video --qa-profile dashboard

# Pull local ONNX models (+ optional extra Kokoro voices or 13-language Indic ONNX pack)
npx astrake-recorder models pull kokoro-82m-q8 moonshine-base-en indic-rasa-13 --voice am_adam,bf_alice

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
- `studio_render` — render unified `.fscene` timeline + audio/SFX + `work/youtube-chapters.txt` + deliverables
- `studio_qa` — run all 13 automated checks + contact sheets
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
- `Voice:` `kokoro[:voice]` | `indic[:speakerId]` | `edge:<voice>[?rate=+8%]` | `gemini[:voice]` | `elevenlabs[:voiceId]` | `openai[:voice]` | `<customProvider>[:voice]` | `none`
- `Voices:` `narrator=kokoro:af_heart, operator=edge:en-IN-PrabhatNeural?rate=+8%, app=indic:12`
- `Locale:` `en-US` | `en-GB` | `hi-IN` | `bn-IN` | `en-IN` | ... (`Allow locale fallback: true` or `--allow-locale-fallback`)
- `TTS module:` `./custom-tts.mjs` (registers a custom `TtsProvider`)
- `Camera zoom:` `on` | `off`
- `Idle motion:` `subtle` | `ken-burns` | `none`
- `Pacing:` `calm` | `snappy` | `exact`
- `QA profile:` `cinematic` | `dashboard`
- `Music:` `synth:clean` | `synth:warm` | `synth:pulse` | `synth:minimal` | `<audio_path>` | `none`
- `Sound effects:` `on` | `off`
- `Captions:` `auto` | `on` | `off`

### Multi-Speaker, Dual-Script & Action-Anchored `## Narration`
```markdown
## Narration
- s01: Opening hook line rendered in the narrator voice.
- s02@0.5s [narrator]: GSTIN matches cleanly || spoken: G S T I N matches cleanly
- s02@action:play-btn+0.2s [operator]: Anchored to action id "play-btn" in actions.json.
- s02@after [app]: Follows the previous turn cleanly with a >=250ms non-overlapping gap.

## Pronunciation
- Astrake -> ass-trayk
- GSTIN -> G S T I N
```

### Visual Directives (`## Scenes`)
- `capture: ./session.fscene` or `capture: trace=./trace.zip` or `capture: url=https://app.example.com ; actions=actions.json ; actionsModule=plan.mjs ; audio=true ; interceptSpeech=true ; pacing=exact ; zoom=false|1.35` (`durationFromTurn`, `pauseUntilTurnEnd`, `scrollTo`, `waitForAudioIdle`, and Web Audio / `speechSynthesis` capture)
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
