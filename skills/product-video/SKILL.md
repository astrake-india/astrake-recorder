---
name: product-video
description: "Turn any product, app, codebase, URL, or brief into a studio-grade software demo, guided walkthrough, presentation, showcase, or launch ad powered by @astrake/recorder. Supports live Playwright/desktop/mobile captures (with browser Web Audio & speechSynthesis interception, scrollTo glides, and audio-first choreography), deterministic motion-graphics stages, multi-speaker choreography with dual-script || spoken: overrides, procedural Rust SFX, offline Kokoro/indic-rasa-13 ONNX + free online edge: + pluggable TTS providers, automated 13-check QA (cinematic & dashboard profiles), frame-pinned browser review, YouTube publish packs, and optional SOP/interactive/SCORM exports."
---

# `/product-video` Studio Skill

Create high-craft commercial product videos across **5 first-class dimensions** using one deterministic stack (`@astrake/recorder` + Playwright + native Rust compositor + FFmpeg — zero Python required):

1. **Software Product Demo (`Mode: demo`)** — Live browser, Playwright `trace.zip`, Electron/Tauri desktop, or Android/iOS capture wrapped in 60fps spring-camera zooms, vector cursors, Brand Kit bezels, and word-synced narration.
2. **Guided Product Walkthrough (`Mode: walkthrough`)** — Calm-paced onboarding/training film paired with optional Markdown/HTML SOPs, zero-dependency clickable HTML embeds, and SCORM/xAPI LMS packages from the same `.fscene` timeline (`--emit sop,interactive,scorm`).
3. **Product Presentation (`Mode: presentation`)** — Kinetic typography, metric rollups, comparison splits, code blocks, and architectural storytelling for pitch decks, release updates, and technical briefs.
4. **Product Showcase (`Mode: showcase`)** — Hardware, consumer, or SaaS feature reveals combining crisp normalized photography/clips (`astrake-recorder media`) or live app captures inside calibrated device shells with floating callouts.
5. **Product Advertisement (`Mode: ad`)** — High-hook `15s–45s` social or launch commercials (`16:9`, `9:16`, or `1:1`) with kinetic openings, rhythmic cuts, procedural SFX punches, and bold CTAs.

Full CLI/MCP reference, `script.md` syntax, built-in beats, `AstrakeStage` JS API, and `brand.json` tokens live in [`reference.md`](reference.md). Pre-delivery verification rubric lives in [`eval.md`](eval.md).

---

## 1. Check Toolchain & Choose Mode

Before starting, verify `@astrake/recorder` (`astrake-recorder doctor` CLI or `doctor` MCP tool) is available. If offline voiceover (`kokoro` or `indic`) is requested, run `astrake-recorder models verify` (or `models pull kokoro-82m-q8 moonshine-base-en`, `models pull --voice <id>`, or `models pull indic-rasa-13` for the 13-language Indic ONNX pack).

If the user has already specified all options, initialize immediately. Otherwise confirm upfront:
- **Mode:** `demo`, `walkthrough`, `presentation`, `showcase`, or `ad`
- **Aspect:** `16:9` (default), `9:16` (vertical reels/ads), or `1:1` (social)
- **Captions:** `auto` (on when voiced, off when unvoiced) or `off`
- **Voiceover Language / Accent & Provider:**
  - **Offline / Downloadable:** `kokoro:<voice>` (`en-US`, `en-GB`, `hi-IN` via Devanagari G2P, `es-ES`, `fr-FR`, `ja-JP`, `pt-BR`, `zh-CN`, `it-IT`) and `indic:<speakerId>` (`indic-rasa-13` ONNX for `hi-IN`, `bn-IN`, `ta-IN`, `te-IN`, `mr-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `pa-IN`, `as-IN`, `or-IN`, `brx-IN`, `mni-IN`).
  - **Free Online / Cloud / Pluggable:** `edge:<voice>` (best-effort free online neural TTS including `en-IN` and Indian languages with `WordBoundary` sync), `gemini:Kore`, `elevenlabs:<voiceId>`, `openai:alloy`, or a custom `TTS module:` / `registerTtsProvider()` hook.
  - Add custom lexicon overrides under `## Pronunciation` (`- BrandName -> spoken-spelling`) or per-turn dual-script text (`- s01: Display caption || spoken: Spoken pronunciation`).
- **App Audio & Audio-First Choreography:** For software that speaks or plays UI sound, enable `capture: ... ; audio=true ; interceptSpeech=true` in `## Scenes`, control pacing/zoom (`pacing=exact|snappy|calm ; zoom=false|1.35`), compute capture action timing from narration (`durationFromTurn`, `pauseUntilTurnEnd`, or `actionsModule`), assign `Voices: narrator=..., operator=..., app=...`, and anchor speaker turns with `@action:<id>` / `@after` in `## Narration`.

Initialize the project folder with:
```bash
npx astrake-recorder studio init ./my-product-video --mode showcase --aspect 16:9 --brand studio-dark
```
*(Or call MCP tool `studio_init`.)*

---

## 2. Source Real Proof First

Never invent UI flows, stats, quotes, or product screenshots:
- **Software UI:** Capture live web flows (`capture: url=... ; actions=...`), Playwright traces (`capture: trace=./trace.zip`), or pre-recorded `.fscene` bundles (`capture: ./session.fscene`). Use `@astrake/recorder` capture gates so `pageerror`, `console.error`, and HTTP `>=400` defects never enter the final cut.
- **Physical / Non-Software Assets:** Normalize logos, product photos, or B-roll clips via:
  ```bash
  npx astrake-recorder media image <local-path-or-url-or-wikimedia:query> ./my-product-video/media/hero.png --credit "Source"
  npx astrake-recorder media clip <source-video> ./my-product-video/media/clip.mp4 --start 2 --duration 5
  ```
  Every asset and credit is tracked automatically in `work/media-sources.json`.

---

## 3. Author `script.md`

Target **60–75 seconds** for explainers/demos/walkthroughs (**15–45s** for `ad`, `120s` hard cap). Write `~2.5` spoken words/sec (`135–185` words across `5–8` scenes).

Strict editorial craft rules:
- **Land the hook in 3 seconds:** Open with a sharp visual tension, concrete metric, or live product problem readable with sound off. Trace one real user flow or concrete example end-to-end, and resolve the hook in the close.
- **Never build static slide decks:** Keep hero visuals filling `60–85%` of the safe frame above the caption band (`y < 80%` height) and visibly moving/transforming every 2–3 seconds. Use built-in product beats (`hook:`, `stat:`, `compare:`, `callout:`, `device:`, `quote:`, `code:`, `cta:`, `media:`, `capture:`) or custom deterministic HTML stages (`stage: graphics/custom.html` driven by `window.AstrakeStage` + `window.__astrakeSeek(t)`).
- **Zero `Math.random()` in custom stages:** Use `AstrakeStage` deterministic easing and `mulberry32` PRNG so every seek/frame renders identically.
- **Anchor sound effects cleanly:** Add `- @s02:keyword+0.05: whoosh 0.75 pan=-0.2` in `## Sound` using built-in procedural Rust SFX (`click`, `pop`, `tick`, `whoosh`, `zoom`, `impact`, `chime`, `riser`).

---

## 4. Mandatory 3-Layer QA & Review Loop

1. **Pre-Flight Preview (~3s):**
   ```bash
   npx astrake-recorder studio preview ./my-product-video
   ```
   Inspect `work/preview/contact.jpg` to verify typography framing, caption clearance, dark/light contrast, and brand styling *before* spending full render time.

2. **Draft Render + 13-Check Automated QA:**
   ```bash
   npx astrake-recorder studio render ./my-product-video --draft
   npx astrake-recorder qa ./my-product-video --qa-profile cinematic # or dashboard
   ```
   Verify **`13/13` PASS** in `work/qa/report.md` (`dimensions`, `fps`, `audio_stream`, `av_sync`, `duration_cap`, `loudness_lufs`, `true_peak`, `black_frames`, `motion_liveliness`, `stage_layout_contrast`, `narration_overlap`, `tail_hold_ratio`, `action_sync_drift`). Open `work/qa/contact.jpg` and `work/qa/opening.jpg` to catch slide-like static frames, contrast drops, or clipped UI before sharing with the user.

3. **Frame-Pinned Browser Review Loop:**
   Start the local review UI in the background and share its URL with the user:
   ```bash
   npx astrake-recorder review ./my-product-video --port 8791
   ```
   Poll pending comments (`review --poll`), apply requested edits, acknowledge (`review --ack <batchId>`), and repeat `--draft` + `qa` until approved.

4. **Final Production Delivery & Publishing Pack:**
   ```bash
   npx astrake-recorder studio render ./my-product-video --emit sop,interactive,scorm --thumbnail
   npx astrake-recorder studio publish-pack ./my-product-video
   npx astrake-recorder qa ./my-product-video
   ```
   Verify all criteria in [`eval.md`](eval.md), confirm final MP4 path, duration, integrated loudness, auto-generated `work/youtube-chapters.txt`, `< 2 MB` `1280x720` `work/thumbnail.png`, and any emitted SOP/interactive/SCORM deliverables.
