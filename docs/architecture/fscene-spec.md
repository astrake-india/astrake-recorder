# `.fscene` v1 Decoupled Scene Bundle Specification

> **Schema Version:** `1.0.0` | **Canonical TypeScript / Zod Source:** [`packages/shared/src/fscene.ts`](../../packages/shared/src/fscene.ts)

---

## 1. Purpose & Design Rationale

Empirical production telemetry from concurrent Chromium CDP captures showed that:
1. Nearly `12.79%` of Chromium CDP screencast frames arrive out-of-order under concurrent load, requiring a monotonic timestamp reorder buffer at capture time.
2. Average effective UI capture frame rate is `~9.85 fps` (variable), whereas studio cursors, spring camera zooms, and animated captions demand `60 fps` output.
3. Multilingual voiceover changes step durations (e.g., German or Hindi narration may take `+1.6s` longer than English), which requires stretching idle hold frames *post-capture* without re-running browser automation.

The **`.fscene` v1** bundle decouples **capture** (web, Playwright `trace.zip`, Electron/Tauri, Android `adb`/`scrcpy`, iOS `simctl`) from **post-production composition, AI narration, and multi-artifact emission**.

---

## 2. On-Disk Directory Layout

An `.fscene` bundle is a self-contained directory (or `.fscene.zip` archive) with the following canonical layout:

```text
session.fscene/
├── manifest.json                 # Bundle metadata, target info, producerVersion, frame index
├── timeline.json                 # 60Hz pointer samples, actions, DOM rects, a11y, narration cues
├── frames/
│   ├── frame-000000.webp         # Hydrated Frame 0 (timestampMs = 0)
│   ├── frame-000001.webp         # Monotonically ordered variable-rate source frames
│   └── ...
├── audio/                        # Optional captured or synthesized audio tracks
│   ├── narration-en-US.wav
│   └── bgm.opus
└── captions/                     # Optional word-level timing & subtitle artifacts
    ├── captions-en-US.json
    ├── captions-en-US.vtt
    └── captions-en-US.srt
```

---

## 3. `manifest.json` Schema (`FSceneManifest`)

| Field | Type | Description |
| :--- | :--- | :--- |
| `schemaVersion` | `"1.0.0"` | Exact `.fscene` spec version. |
| `producerVersion` | `string` | SemVer of the SDK that produced the bundle (sourced from root `VERSION`, e.g., `"0.0.0"`). |
| `sessionId` | `string` | Unique identifier for the capture session. |
| `createdAt` | `string` (ISO-8601) | UTC timestamp when capture finalized. |
| `target` | `object` | `{ kind: "web" \| "trace-zip" \| "electron" \| "tauri" \| "android" \| "ios" \| "os-window", title?, url?, appId?, platform?, userAgent? }`. |
| `viewport` | `object` | `{ width: number, height: number, deviceScaleFactor: number }`. |
| `durationMs` | `number` | Total captured session duration in milliseconds (`>= 0`). |
| `nominalFps` | `number` | Target output/sampling cadence (default `60` or `25`/`30`). |
| `frames` | `FSceneFrameEntry[]` | Monotonically ordered index of raw source frames. |
| `tracks` | `object` | Relative paths: `{ timeline: "timeline.json", audio?: FSceneAudioTrack[], captions?: FSceneCaptionTrack[] }`. |
| `captureStats` | `object` (optional) | `{ receivedFrames, emittedFrames, reorderedFrames, droppedOutOfOrderFrames }`. |

### `FSceneFrameEntry`
Each entry in `manifest.json -> frames[]` represents one captured keyframe/delta frame:
- `index`: zero-based sequential integer (`0, 1, 2, ...`).
- `timestampMs`: monotonic non-negative timestamp relative to Frame 0 (`>= 0`).
- `path`: relative path inside the bundle (e.g., `"frames/frame-000000.webp"`).
- `format`: `"jpeg"` | `"webp"` | `"png"`.
- `width`, `height`: pixel dimensions (`> 0`).
- `byteSize`: optional byte length for integrity validation.
- `sha256`: optional hex digest for deterministic caching.
- `monotonicSeq`: optional capture sequence number from the reorder buffer.

---

## 4. `timeline.json` Schema (`FSceneTimeline`)

`timeline.json` stores all decoupled telemetry streams at sub-frame precision:

1. **`pointerSamples` (`60Hz` stream):**
   - Array of `{ timestampMs, x, y, state: "idle" | "move" | "hover" | "down" | "up" | "drag" | "text" | "pointer", button?: "none" | "left" | "right" | "middle", targetRect?: DomRect }`.
   - Sampled at `~16.67ms` (`60Hz`) during pointer motion and interaction so the Rust compositor renders spring-smoothed cursors and velocity motion blur independently of the `~10fps` CDP frame rate.
2. **`actionEvents` (Semantic Interaction Log):**
   - Array of `{ id, timestampMs, endTimestampMs?, type, selector?, label?, value?, key?, url?, rect?: DomRect, a11y?: A11yNodeInfo, paceHint?, metadata? }`.
   - Supported `type` values cover web, trace, desktop, and mobile drivers: `"click" | "dblclick" | "rightClick" | "hover" | "type" | "clear" | "pinInput" | "select" | "autocomplete" | "press" | "scroll" | "drag" | "upload" | "navigate" | "tap" | "swipe" | "wait" | "assert" | "chapter" | "custom"`.
3. **`keystrokes`:**
   - Array of `{ timestampMs, key, code?, text?, masked?: boolean, targetRect?: DomRect }` driving the optional Keyboard Shortcut HUD (`Ctrl+K`) and masked password/PIN visualization.
4. **`domSnapshots` / `domRects`:**
   - Timestamped bounding boxes and accessibility metadata (`role`, `name`, `label`, `description`, `bounds: { x, y, width, height }`) enabling SOP screenshot callout rings, interactive HTML hotspot overlays, and spring camera lock-on.
5. **`narrationCues`:**
   - Array of `{ id, timestampMs, endTimestampMs?, text, locale?, voice?, actionEventId?, holdStrategy?: "stretch-idle" | "trim" | "overlap-warn" }`.
   - During multilingual export, if synthesized audio exceeds `(endTimestampMs - timestampMs)`, the compositor inserts idle-hold frames in the gap between actions using `stretch-idle` without distorting typing or cursor motion.
6. **`captions`:**
   - Locale-keyed arrays of caption segments `{ id, startMs, endMs, text, words?: Array<{ word, startMs, endMs, confidence? }> }` used to emit `.srt`, `.vtt`, word-timings JSON, and burned-in karaoke/pill captions.

---

## 5. Audio & Caption Track References

`manifest.json -> tracks.audio[]`:
- `{ id, kind: "narration" | "bgm" | "sfx" | "system", locale?: string, path: string, format: "wav" | "opus" | "mp3" | "aac", sampleRateHz?: number, channels?: number, durationMs?: number, lufs?: number }`

`manifest.json -> tracks.captions[]`:
- `{ locale: string, jsonPath?: string, vttPath?: string, srtPath?: string }`
