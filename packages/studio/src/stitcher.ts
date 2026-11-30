import fs from "node:fs";
import path from "node:path";
import { readFSceneBundle, writeFSceneBundle } from "@astrake/recorder-capture-web";
import type { TimeStretchPlan } from "@astrake/recorder-native-bridge";
import {
  FSCENE_SCHEMA_VERSION,
  type FSceneActionEvent,
  type FSceneAudioTrack,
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
  readonly minDurationMs?: number;
  readonly stretchPlan?: TimeStretchPlan;
  readonly disableZoom?: boolean;
}

export interface StitchedBeatSpan {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly rawDurationMs: number;
  readonly tailHoldMs: number;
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
  const allAudioTracks: FSceneAudioTrack[] = [];
  const allCaptions: Record<string, FSceneCaptionSegment[]> = {};
  const spans: StitchedBeatSpan[] = [];
  const outAudioDir = path.join(outDir, "audio");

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
    const rawDuration = Math.max(200, bundle.manifest.durationMs);
    const plan = beat.stretchPlan;
    const beatDuration = Math.max(
      rawDuration,
      beat.minDurationMs ?? 0,
      plan?.stretchedDurationMs ?? 0,
    );
    if (b === 0) {
      primaryViewport = { ...bundle.manifest.viewport };
      nominalFps = options.fps ?? bundle.manifest.nominalFps;
      targetTitle = options.title ?? bundle.manifest.target.title ?? targetTitle;
    }
    if (!targetUrl && bundle.manifest.target.url) {
      targetUrl = bundle.manifest.target.url;
    }

    const playbackSegs = plan ? plan.segments.filter((s) => s.kind === "playback") : [];
    const idleHoldSegs = plan ? plan.segments.filter((s) => s.kind === "idle-hold") : [];
    const mapBeatMs = (srcMs: number): number => {
      if (playbackSegs.length === 0) return srcMs;
      for (const seg of playbackSegs) {
        if (srcMs <= seg.sourceEndMs + 0.01) {
          return seg.outputStartMs + Math.max(0, srcMs - seg.sourceStartMs);
        }
      }
      const lastSeg = playbackSegs[playbackSegs.length - 1];
      if (!lastSeg) return srcMs;
      return lastSeg.outputEndMs + Math.max(0, srcMs - lastSeg.sourceEndMs);
    };

    const beatNominalFps = Math.max(1, bundle.manifest.nominalFps || nominalFps);
    const holdStepMs = 1000 / beatNominalFps;
    const sortedFrames = [...bundle.manifest.frames].sort((a, c) => a.timestampMs - c.timestampMs);

    const copyFrameAt = (srcFrame: FSceneFrameEntry, localTsMs: number): void => {
      const srcFile = path.resolve(beat.sceneDir, srcFrame.path);
      if (!fs.existsSync(srcFile)) return;
      const ext = path.extname(srcFile) || `.${srcFrame.format}`;
      const dstName = `frame-${String(frameIndex).padStart(6, "0")}${ext}`;
      const dstFile = path.join(outFramesDir, dstName);
      fs.copyFileSync(srcFile, dstFile);
      allFrames.push({
        index: frameIndex,
        timestampMs: Math.round((cursorMs + localTsMs) * 1000) / 1000,
        path: `frames/${dstName}`,
        format: srcFrame.format,
        width: srcFrame.width,
        height: srcFrame.height,
        byteSize: srcFrame.byteSize ?? fs.statSync(dstFile).size,
        monotonicSeq: frameIndex,
      });
      frameIndex++;
    };

    const findFrameAtOrBefore = (srcMs: number): FSceneFrameEntry | undefined => {
      let chosen = sortedFrames[0];
      for (const f of sortedFrames) {
        if (f.timestampMs <= srcMs + 0.5) {
          chosen = f;
        } else {
          break;
        }
      }
      return chosen;
    };

    const pendingHolds = [...idleHoldSegs];
    for (const frame of sortedFrames) {
      while (pendingHolds[0] && frame.timestampMs > pendingHolds[0].sourceStartMs + 0.5) {
        const hold = pendingHolds.shift();
        if (!hold) break;
        const holdFrame = findFrameAtOrBefore(hold.sourceStartMs) ?? frame;
        for (
          let ts = hold.outputStartMs + holdStepMs;
          ts < hold.outputEndMs - 0.5;
          ts += holdStepMs
        ) {
          copyFrameAt(holdFrame, ts);
        }
      }
      copyFrameAt(frame, mapBeatMs(frame.timestampMs));
    }
    for (const hold of pendingHolds) {
      const holdFrame = findFrameAtOrBefore(hold.sourceStartMs) ?? sortedFrames.at(-1);
      if (!holdFrame) continue;
      for (
        let ts = hold.outputStartMs + holdStepMs;
        ts < hold.outputEndMs - 0.5;
        ts += holdStepMs
      ) {
        copyFrameAt(holdFrame, ts);
      }
    }

    const preTailEndMs = Math.max(rawDuration, plan?.stretchedDurationMs ?? 0);
    const tailHoldMs =
      beatDuration > preTailEndMs + 40 ? Math.round((beatDuration - preTailEndMs) * 100) / 100 : 0;
    const lastFrame = sortedFrames.at(-1);
    if (lastFrame && beatDuration > preTailEndMs + 40) {
      for (let ts = preTailEndMs + holdStepMs; ts <= beatDuration + 0.5; ts += holdStepMs) {
        copyFrameAt(lastFrame, Math.min(beatDuration, ts));
      }
      if (beatDuration - preTailEndMs > 1500) {
        allActions.push({
          id: `${beat.id}-tail-hold`,
          timestampMs: Math.round((cursorMs + preTailEndMs) * 1000) / 1000,
          endTimestampMs: Math.round((cursorMs + beatDuration) * 1000) / 1000,
          type: "wait",
          label: "Idle hold",
          metadata: { idleHold: true },
        });
      }
    }

    for (let hIdx = 0; hIdx < idleHoldSegs.length; hIdx++) {
      const hold = idleHoldSegs[hIdx];
      if (hold && hold.outputEndMs - hold.outputStartMs > 1500) {
        allActions.push({
          id: `${beat.id}-hold-${hIdx + 1}`,
          timestampMs: Math.round((cursorMs + hold.outputStartMs) * 1000) / 1000,
          endTimestampMs: Math.round((cursorMs + hold.outputEndMs) * 1000) / 1000,
          type: "wait",
          label: "Idle hold",
          metadata: { idleHold: true, holdCueId: hold.holdCueId },
        });
      }
    }

    for (const p of bundle.timeline.pointerSamples) {
      allPointers.push({
        ...p,
        timestampMs: Math.round((cursorMs + mapBeatMs(p.timestampMs)) * 1000) / 1000,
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
        timestampMs: Math.round((cursorMs + mapBeatMs(act.timestampMs)) * 1000) / 1000,
        endTimestampMs:
          act.endTimestampMs !== undefined
            ? Math.round((cursorMs + mapBeatMs(act.endTimestampMs)) * 1000) / 1000
            : undefined,
        metadata: {
          ...(act.metadata ?? {}),
          actionId: typeof act.metadata?.actionId === "string" ? act.metadata.actionId : act.id,
          ...(beat.disableZoom ? { zoom: false } : {}),
        },
      });
    }

    for (const key of bundle.timeline.keystrokes) {
      allKeystrokes.push({
        ...key,
        timestampMs: Math.round((cursorMs + mapBeatMs(key.timestampMs)) * 1000) / 1000,
      });
    }

    for (const dom of bundle.timeline.domRects) {
      allDomRects.push({
        ...dom,
        timestampMs: Math.round((cursorMs + mapBeatMs(dom.timestampMs)) * 1000) / 1000,
      });
    }

    for (const cue of bundle.timeline.narrationCues) {
      allCues.push({
        ...cue,
        id: `${beat.id}-${cue.id}`,
        timestampMs: Math.round((cursorMs + mapBeatMs(cue.timestampMs)) * 1000) / 1000,
        endTimestampMs:
          cue.endTimestampMs !== undefined
            ? Math.round((cursorMs + mapBeatMs(cue.endTimestampMs)) * 1000) / 1000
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
          startMs: Math.round((cursorMs + mapBeatMs(seg.startMs)) * 1000) / 1000,
          endMs: Math.round((cursorMs + mapBeatMs(seg.endMs)) * 1000) / 1000,
          words: seg.words?.map((w) => ({
            ...w,
            startMs: Math.round((cursorMs + mapBeatMs(w.startMs)) * 1000) / 1000,
            endMs: Math.round((cursorMs + mapBeatMs(w.endMs)) * 1000) / 1000,
          })),
        });
      }
      allCaptions[locale] = bucket;
    }

    for (const track of bundle.manifest.tracks.audio) {
      const srcAudio = path.resolve(beat.sceneDir, track.path);
      if (!fs.existsSync(srcAudio)) continue;
      fs.mkdirSync(outAudioDir, { recursive: true });
      const dstName = `${beat.id}-${path.basename(srcAudio)}`;
      const dstAudio = path.join(outAudioDir, dstName);
      fs.copyFileSync(srcAudio, dstAudio);
      allAudioTracks.push({
        ...track,
        id: `${beat.id}-${track.id}`,
        path: `audio/${dstName}`,
        startMs: Math.round((cursorMs + mapBeatMs(track.startMs ?? 0)) * 1000) / 1000,
      });
    }

    const startMs = cursorMs;
    const endMs = cursorMs + beatDuration;
    spans.push({
      id: beat.id,
      startMs,
      endMs,
      startSec: startMs / 1000,
      endSec: endMs / 1000,
      rawDurationMs: preTailEndMs,
      tailHoldMs,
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
      audio: allAudioTracks,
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
