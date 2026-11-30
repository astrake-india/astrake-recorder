# `@astrake/recorder`

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Headless, deterministic software demo, annotated SOP, interactive walkthrough, SCORM/xAPI, and multi-aspect product video SDK powered by **`.fscene` v1** and a native **Rust + FFmpeg** studio compositor.

Runs identically on **Node.js `>=20`** and **Bun `>=1.3`**, with prebuilt native binaries (`napi-rs`) for Windows, Linux (`x64`/`arm64`), and macOS (`arm64`/`x64`).

---

## Key Capabilities

- **Monotonic CDP Capture & `.fscene` v1 Bundles:** Timestamp-ordered Chromium screencast reorder buffer, Mulberry32 human mouse/typing pacing, strict `pageerror`/`console.error`/HTTP `>=400` diagnostics gates, 60Hz decoupled pointer/DOM/a11y telemetry, and pluggable UI framework presets (`genericWebPreset`, `rekaUiPreset`, `ionicVuePreset`).
- **Rust 60fps Studio Compositor (`tiny-skia` + `fast_image_resize` + `cosmic-text`):** Critically-damped spring camera solver with explicit `zoom: false | number` overrides and configurable `idleHoldMotion` (`"subtle"` `<=1.03x` default when zoom is enabled, `"ken-burns"`, or `"none"`), decoupled 60fps vector cursors with velocity motion blur and click ripples, Brand Kit backdrops/device bezels/lower-thirds/keyboard HUD, and parallel multi-aspect reframing (`16:9`, `9:16`, `1:1`).
- **GPL-Clean Tiered Encoder:** Auto-probes hardware H.264 encoders (`h264_videotoolbox`, `h264_mf`, `h264_nvenc`, `h264_qsv`, `h264_vaapi`) with LGPL CPU fallbacks (`libopenh264`, `libsvtav1`), strict `ffprobe` stream validation, plus high-palette GIF and animated WebP output.
- **Cross-Platform AI Audio, 3-Tier Indic TTS & Captions:** Pluggable `TtsProvider` (`registerTtsProvider` / `TTS module:`), `AsrProvider`, and `TranslatorProvider` interfaces with local CPU ONNX (`Kokoro-82M` + upgraded Devanagari G2P for offline `hi-IN`, downloadable 13-language `indic-rasa-13` ONNX via pure-Rust `ort` for `hi-IN`/`bn-IN`/`ta-IN`/`te-IN`/`mr-IN`/`gu-IN`/`kn-IN`/`ml-IN`/`pa-IN`/`as-IN`/`or-IN`/`brx-IN`/`mni-IN`, plus `Moonshine` streaming ASR), best-effort free online `edge:` neural voices (`en-IN`, `hi-IN`, etc. with `WordBoundary` sync), 55 selectable Kokoro voices (`models pull --voice`), custom `## Pronunciation` overrides, dual-script `- s01: Caption || spoken: Spoken` support, `-18 dB` BGM ducking, `-14 LUFS` EBU R128 + 4x oversampled `-1.2 dBTP` limiter, `.srt`/`.vtt`/word-timing emission, and audio-driven idle-hold time-stretching for multi-locale rendering from one capture.
- **Multi-Artifact Emitters & Playwright Integration:** Emit `plain`/`studio-16x9`/`reels-9x16`/`social-1x1`/GIF/WebP, static HTML & Markdown SOPs (Docusaurus, Mintlify, GitBook, Confluence, Notion), zero-dependency clickable HTML hotspot walkthroughs, and SCORM 1.2/2004/xAPI `.zip` packages — from either live sessions or `fromPlaywrightTrace("./trace.zip")`.
- **`/product-video` Studio Engine & Agent Skill:** Declarative `script.md` studio workflow across `demo`, `walkthrough`, `presentation`, `showcase`, and `ad` modes blending live captures (`interceptSpeech`, `pacing=calm|snappy|exact`, `zoom=false|1.35`, `scrollTo`, `durationFromTurn`, `pauseUntilTurnEnd`, `actionsModule`), deterministic HTML stages, multi-speaker turn-taking (`Voices:`, `@action:<id>`, `@after`), procedural Rust SFX/ambient beds (`click`, `pop`, `tick`, `whoosh`, `zoom`, `impact`, `chime`, `riser`), `13/13` automated QA (`astrake-recorder qa --qa-profile cinematic|dashboard`), frame-pinned browser review (`astrake-recorder review`), and YouTube chapters + `< 2 MB` `1280x720` thumbnail publishing packs (`studio publish-pack` / `--thumbnail`).
- **Non-Web Capture Adapters:** Electron (CDP), Tauri (WebView2 CDP / native OS-window + `tauri-driver`), Android (`adb` + `scrcpy-server`), and iOS Simulator (`xcrun simctl`).

---

## Installation

```bash
npm install @astrake/recorder
# or
bun add @astrake/recorder
```

---

## Quick Usage

### CLI & MCP Server

```bash
# Inspect runtime, native binary, encoders, and platform capture capabilities
npx astrake-recorder doctor

# Import a Playwright trace.zip into an .fscene bundle and render studio MP4s
npx astrake-recorder trace ./test-results/checkout/trace.zip --out ./out --render

# Emit SOPs, interactive walkthroughs, and SCORM packages from .fscene
npx astrake-recorder emit ./out/session.fscene --formats sop,interactive,scorm --out ./deliverables

# Start the stdio MCP server
npx astrake-recorder-mcp
```

### Programmatic API

```ts
import {
  fromPlaywrightTrace,
  renderMultiAspect,
  emitSopGuide,
  emitInteractiveEmbed,
  emitScormPackage,
} from "@astrake/recorder";
```

Subpath exports: `@astrake/recorder`, `@astrake/recorder/playwright`, `@astrake/recorder/adapters`, `@astrake/recorder/emitters`, `@astrake/recorder/ai`, `@astrake/recorder/orchestrator`, `@astrake/recorder/mcp`, `@astrake/recorder/presets`, and `@astrake/recorder/studio`.

### Agent Skill (`/product-video`)

```bash
npx skills add astrake-india/astrake-recorder --skill product-video --global --yes
```

---

## Repository Structure

- [`crates/`](./crates): Rust workspace (`recorder-core`, `recorder-audio`, `recorder-encode`, `recorder-os-capture`, `recorder-napi`).
- [`packages/`](./packages): TypeScript workspace packages bundled into the `@astrake/recorder` facade (`packages/sdk`).
- [`npm/`](./npm): Platform-specific `@astrake/recorder-core-*` optional native packages.
- [`docs/architecture/`](./docs/architecture): [`.fscene` v1 specification](./docs/architecture/fscene-spec.md) and [SSOT versioning & release workflow](./docs/architecture/versioning-and-release.md).

---

## Development

```bash
bun install
bun run verify:all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

---

## License

[MIT](./LICENSE) © 2026 Astrake India
