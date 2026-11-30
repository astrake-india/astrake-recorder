# `@astrake/recorder`

Headless studio-grade software demo, SOP, interactive walkthrough, SCORM/xAPI, and multi-aspect product video SDK powered by `.fscene` v1 and a Rust/FFmpeg native compositor.

## Subpath Exports

- `@astrake/recorder` — Primary facade (`recordWebSession`, `renderScene`, `renderMultiAspect`, `WorkflowOrchestrator`, `fromPlaywrightTrace`, emitters, and `.fscene` schemas)
- `@astrake/recorder/playwright` — Playwright trace importer (`fromPlaywrightTrace`) and `withStudioCapture`
- `@astrake/recorder/adapters` — Web, Desktop (Electron/Tauri/OS window), Mobile (Android/iOS), and native bridge bindings
- `@astrake/recorder/emitters` — `emitVideoSuite`, `emitSopGuide`, `emitInteractiveEmbed`, `emitScormPackage`
- `@astrake/recorder/ai` — Local CPU ONNX `ModelManager` (55-voice `pullKokoroVoice` + 13-language `indic-rasa-13` pack), `LocalKokoroTtsProvider`, `LocalIndicRasaTtsProvider`, `EdgeTtsProvider`, `registerTtsProvider`, `LocalMoonshineAsrProvider`, `validateTtsLocale`, captions, and script localization
- `@astrake/recorder/orchestrator` — `WorkflowOrchestrator`, `RenderPool`, host concurrency auto-tuning, and `PolicyGate`
- `@astrake/recorder/mcp` — `createMcpServer`, `startMcpStdioServer`, `collectDoctorReport`, `narrateSceneBundle`
- `@astrake/recorder/presets` — `rekaUiPreset`, `ionicVuePreset`, `genericWebPreset`, `DEFAULT_CALM_TRAINING_PACING`, `SNAPPY_PACING_PROFILE`, `EXACT_PACING_PROFILE`, `DEFAULT_BRAND_KIT`
- `@astrake/recorder/studio` — `/product-video` multi-dimensional studio engine (`scaffoldStudioProject`, `previewStudioProject`, `renderStudioProject`, `runStudioQa` 13-check gate with `cinematic`/`dashboard` profiles, `generatePublishPack`, `startReviewServer`, `ingestMediaImage`, `ingestMediaClip`)

## CLI & MCP Binaries

- `astrake-recorder` (`record`, `render`, `trace`, `emit`, `studio <init|preview|render|publish-pack>`, `media <image|clip>`, `qa`, `review`, `models <pull|verify|list|clean>`, `mcp`, `doctor`, `--version`)
- `astrake-recorder-mcp` (stdio MCP server)
