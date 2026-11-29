import fs from "node:fs";
import path from "node:path";
import { readFSceneBundle, writeFSceneBundle } from "@astrake/recorder-capture-web";
import {
  FSCENE_SCHEMA_VERSION,
  type FSceneActionEvent,
  type FSceneCaptionSegment,
  type FSceneDomSnapshot,
  type FSceneFrameEntry,
  type FSceneKeystrokeEvent,
  type FSceneManifest,
  type FSceneNarrationCue,
  type FScenePointerSample,
  type FSceneTimeline,
  PRODUCT_VERSION,
} from "@astrake/recorder-shared";

export interface StitchBeatInput {
  readonly id: string;
  readonly sceneDir: string;
  readonly label?: string;
}

export interface StitchedBeatSpan {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly startSec: number;
  readonly endSec: number;
}

export interface StitchFSceneResult {
  readonly sceneDir: string;
  readonly manifest: FSceneManifest;
  readonly timeline: FSceneTimeline;
  readonly spans: StitchedBeatSpan[];
}

export async function stitchFSceneBundles(options: {
  readonly beats: readonly StitchBeatInput[];
  readonly outSceneDir: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly fps?: number;
}): Promise<StitchFSceneResult> {
  if (options.beats.length === 0) {
    throw new Error("stitchFSceneBundles requires at least one beat.");
  }

  const outDir = path.resolve(options.outSceneDir);
  const outFramesDir = path.join(outDir, "frames");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outFramesDir, { recursive: true });

  const allFrames: FSceneFrameEntry[] = [];
  const allPointers: FScenePointerSample[] = [];
  const allActions: FSceneActionEvent[] = [];
  const allKeystrokes: FSceneKeystrokeEvent[] = [];
  const allDomRects: FSceneDomSnapshot[] = [];
  const allCues: FSceneNarrationCue[] = [];
  const allCaptions: Record<string, FSceneCaptionSegment[]> = {};
  const spans: StitchedBeatSpan[] = [];

  let cursorMs = 0;
  let frameIndex = 0;
  let primaryViewport = { width: 1920, height: 1080, deviceScaleFactor: 1 };
  let nominalFps = options.fps ?? 30;
  let targetTitle = options.title ?? "Studio Master";
  let targetUrl: string | undefined;

  for (let b = 0; b < options.beats.length; b++) {
    const beat = options.beats[b];
    if (!beat) continue;
    const bundle = await readFSceneBundle(beat.sceneDir);
    const beatDuration = Math.max(200, bundle.manifest.durationMs);
    if (b === 0) {
      primaryViewport = { ...bundle.manifest.viewport };
      nominalFps = options.fps ?? bundle.manifest.nominalFps;
      targetTitle = options.title ?? bundle.manifest.target.title ?? targetTitle;
    }
    if (!targetUrl && bundle.manifest.target.url) {
      targetUrl = bundle.manifest.target.url;
    }

    for (const frame of bundle.manifest.frames) {
      const srcFile = path.resolve(beat.sceneDir, frame.path);
      if (!fs.existsSync(srcFile)) continue;
      const ext = path.extname(srcFile) || `.${frame.format}`;
      const dstName = `frame-${String(frameIndex).padStart(6, "0")}${ext}`;
      const dstFile = path.join(outFramesDir, dstName);
      fs.copyFileSync(srcFile, dstFile);
      allFrames.push({
        index: frameIndex,
        timestampMs: Math.round((cursorMs + frame.timestampMs) * 1000) / 1000,
        path: `frames/${dstName}`,
        format: frame.format,
        width: frame.width,
        height: frame.height,
        byteSize: frame.byteSize ?? fs.statSync(dstFile).size,
        monotonicSeq: frameIndex,
      });
      frameIndex++;
    }

    for (const p of bundle.timeline.pointerSamples) {
      allPointers.push({
        ...p,
        timestampMs: Math.round((cursorMs + p.timestampMs) * 1000) / 1000,
      });
    }

    const hasChapter = bundle.timeline.actionEvents.some((e) => e.type === "chapter");
    if (!hasChapter) {
      allActions.push({
        id: `${beat.id}-chapter`,
        timestampMs: cursorMs,
        endTimestampMs: cursorMs + beatDuration,
        type: "chapter",
        label: beat.label ?? bundle.manifest.target.title ?? beat.id,
      });
    }

    for (const act of bundle.timeline.actionEvents) {
      allActions.push({
        ...act,
        id: `${beat.id}-${act.id}`,
        timestampMs: Math.round((cursorMs + act.timestampMs) * 1000) / 1000,
        endTimestampMs:
          act.endTimestampMs !== undefined
            ? Math.round((cursorMs + act.endTimestampMs) * 1000) / 1000
            : undefined,
      });
    }

    for (const key of bundle.timeline.keystrokes) {
      allKeystrokes.push({
        ...key,
        timestampMs: Math.round((cursorMs + key.timestampMs) * 1000) / 1000,
      });
    }

    for (const dom of bundle.timeline.domRects) {
      allDomRects.push({
        ...dom,
        timestampMs: Math.round((cursorMs + dom.timestampMs) * 1000) / 1000,
      });
    }

    for (const cue of bundle.timeline.narrationCues) {
      allCues.push({
        ...cue,
        id: `${beat.id}-${cue.id}`,
        timestampMs: Math.round((cursorMs + cue.timestampMs) * 1000) / 1000,
        endTimestampMs:
          cue.endTimestampMs !== undefined
            ? Math.round((cursorMs + cue.endTimestampMs) * 1000) / 1000
            : undefined,
        actionEventId: cue.actionEventId ? `${beat.id}-${cue.actionEventId}` : undefined,
      });
    }

    for (const [locale, segs] of Object.entries(bundle.timeline.captions)) {
      const bucket = allCaptions[locale] ?? [];
      for (const seg of segs) {
        bucket.push({
          ...seg,
          id: `${beat.id}-${seg.id}`,
          startMs: Math.round((cursorMs + seg.startMs) * 1000) / 1000,
          endMs: Math.round((cursorMs + seg.endMs) * 1000) / 1000,
          words: seg.words?.map((w) => ({
            ...w,
            startMs: Math.round((cursorMs + w.startMs) * 1000) / 1000,
            endMs: Math.round((cursorMs + w.endMs) * 1000) / 1000,
          })),
        });
      }
      allCaptions[locale] = bucket;
    }

    const startMs = cursorMs;
    const endMs = cursorMs + beatDuration;
    spans.push({
      id: beat.id,
      startMs,
      endMs,
      startSec: startMs / 1000,
      endSec: endMs / 1000,
    });
    cursorMs = endMs;
  }

  const manifest: FSceneManifest = {
    schemaVersion: FSCENE_SCHEMA_VERSION,
    producerVersion: PRODUCT_VERSION,
    sessionId: options.sessionId ?? "studio-master",
    createdAt: new Date().toISOString(),
    target: {
      kind: "web",
      title: targetTitle,
      url: targetUrl,
    },
    viewport: primaryViewport,
    durationMs: cursorMs,
    nominalFps,
    frames: allFrames,
    tracks: {
      timeline: "timeline.json",
      audio: [],
      captions: [],
    },
  };

  const timeline: FSceneTimeline = {
    schemaVersion: FSCENE_SCHEMA_VERSION,
    pointerSamples: allPointers,
    actionEvents: allActions,
    keystrokes: allKeystrokes,
    domRects: allDomRects,
    narrationCues: allCues,
    captions: allCaptions,
  };

  writeFSceneBundle(outDir, manifest, timeline);
  return { sceneDir: outDir, manifest, timeline, spans };
}
