import fs from "node:fs/promises";
import path from "node:path";
import {
  type GlossaryRule,
  LocalKokoroTtsProvider,
  LocalMoonshineAsrProvider,
  type ScriptCueInput,
  buildCaptionSegmentsFromWordTimings,
  resolveLocalizedCues,
  writeCaptionArtifacts,
} from "@astrake/recorder-ai";
import { readFSceneBundle, writeFSceneBundle } from "@astrake/recorder-capture-web";
import {
  type MixNarrationCueInput,
  type TimeStretchPlan,
  createNativeAiBridge,
  mixAudioTrack,
  planIdleHoldStretch,
} from "@astrake/recorder-native-bridge";
import type {
  FSceneAudioTrack,
  FSceneCaptionSegment,
  FSceneCaptionTrack,
  FSceneNarrationCue,
} from "@astrake/recorder-shared";

export interface NarrateSceneOptions {
  sceneDir: string;
  cues?: ScriptCueInput[];
  locale?: string;
  fallbackLocale?: string;
  voice?: string;
  speed?: number;
  modelsDir?: string;
  allowOfflineFallback?: boolean;
  glossary?: GlossaryRule[];
  localeOverrides?: Record<string, string>;
  bgmPath?: string;
  targetLufs?: number;
  applyTimeStretch?: boolean;
  fps?: number;
  writeArtifacts?: boolean;
}

export interface NarrateSceneResult {
  sceneDir: string;
  locale: string;
  audioPath: string;
  durationMs: number;
  integratedLufs: number;
  peakDbfs: number;
  cueCount: number;
  captionSegmentCount: number;
  captionTrack: FSceneCaptionTrack;
  timeStretchPlan: TimeStretchPlan | null;
  backend: "native-onnx" | "offline-fallback" | "cloud";
}

function stripNullValues<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripNullValues(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== null && v !== undefined) {
        out[k] = stripNullValues(v);
      }
    }
    return out as T;
  }
  return value;
}

function toScriptCueInputs(cues: readonly FSceneNarrationCue[]): ScriptCueInput[] {
  return cues.map((cue) => ({
    id: cue.id,
    timestampMs: cue.timestampMs,
    endTimestampMs: cue.endTimestampMs,
    narrate: cue.text,
    voice: cue.voice,
    actionEventId: cue.actionEventId,
    holdStrategy: cue.holdStrategy,
  }));
}

/**
 * Generates localized TTS narration, aligns word-level captions, optionally applies
 * idle-hold timeline stretch, mixes a loudness-normalized WAV track, and writes
 * `.fscene` audio + VTT/SRT/JSON caption tracks.
 */
export async function narrateSceneBundle(
  options: NarrateSceneOptions,
): Promise<NarrateSceneResult> {
  const sceneDir = path.resolve(options.sceneDir);
  const locale = options.locale ?? "en-US";
  const allowOfflineFallback = options.allowOfflineFallback ?? true;
  const applyTimeStretch = options.applyTimeStretch ?? true;
  const writeArtifacts = options.writeArtifacts ?? true;
  const targetLufs = options.targetLufs ?? -14.0;

  const { manifest, timeline } = readFSceneBundle(sceneDir);

  const sourceCues: ScriptCueInput[] =
    options.cues && options.cues.length > 0
      ? options.cues
      : toScriptCueInputs(timeline.narrationCues);

  if (sourceCues.length === 0) {
    throw new Error(
      `No narration cues supplied and timeline.narrationCues is empty in "${sceneDir}".`,
    );
  }

  const localizedCues = await resolveLocalizedCues({
    cues: sourceCues,
    targetLocale: locale,
    fallbackLocale: options.fallbackLocale ?? "en-US",
    localeOverrides: options.localeOverrides,
    glossary: options.glossary,
  });

  let nativeBridge: ReturnType<typeof createNativeAiBridge> | undefined;
  try {
    nativeBridge = createNativeAiBridge();
  } catch {
    nativeBridge = undefined;
  }

  const tts = new LocalKokoroTtsProvider({
    modelsDir: options.modelsDir,
    nativeBridge,
    allowOfflineFallback,
  });
  const asr = new LocalMoonshineAsrProvider({
    modelsDir: options.modelsDir,
    nativeBridge,
    allowOfflineFallback,
  });

  const audioCuesDir = path.join(sceneDir, "audio", "cues");
  await fs.mkdir(audioCuesDir, { recursive: true });

  const cueDurationsMs: Record<string, number> = {};
  const cueAudioOutputs: Array<{
    cue: FSceneNarrationCue;
    wavPath: string;
    wavBytes: Uint8Array;
    durationMs: number;
    words: Array<{ word: string; startMs: number; endMs: number; confidence?: number }>;
    backend: "native-onnx" | "offline-fallback" | "cloud";
  }> = [];

  for (const cue of localizedCues) {
    const cueWavPath = path.join(audioCuesDir, `${cue.id}.${locale}.wav`);
    const synth = await tts.synthesize({
      text: cue.text,
      locale,
      voice: options.voice ?? cue.voice,
      speed: options.speed,
      outputPath: cueWavPath,
    });
    const alignedWords = await asr.alignWords({
      wavBytes: synth.audio.wavBytes,
      referenceText: cue.text,
      locale,
    });
    const words = alignedWords.length > 0 ? alignedWords : synth.wordTimings;
    cueDurationsMs[cue.id] = synth.audio.durationMs;
    cueAudioOutputs.push({
      cue,
      wavPath: cueWavPath,
      wavBytes: synth.audio.wavBytes,
      durationMs: synth.audio.durationMs,
      words,
      backend: synth.backend,
    });
  }

  // Merge localized cues onto timeline before planning stretch
  const existingOtherCues = timeline.narrationCues.filter((c) => c.locale && c.locale !== locale);
  const timelineWithCues = {
    ...timeline,
    narrationCues: [...existingOtherCues, ...localizedCues],
  };

  let timeStretchPlan: TimeStretchPlan | null = null;
  let updatedTimeline = timelineWithCues;
  let updatedDurationMs = manifest.durationMs;

  if (applyTimeStretch) {
    try {
      timeStretchPlan = await planIdleHoldStretch({
        timeline: timelineWithCues,
        originalDurationMs: manifest.durationMs,
        fps: options.fps ?? manifest.nominalFps,
        locale,
        cueDurationsMs,
      });
      updatedTimeline = stripNullValues(timeStretchPlan.stretchedTimeline);
      updatedDurationMs = Math.max(manifest.durationMs, timeStretchPlan.stretchedDurationMs);
    } catch {
      timeStretchPlan = null;
    }
  }

  const remappedStartMap = new Map<string, number>();
  if (timeStretchPlan) {
    for (const rc of timeStretchPlan.remappedCues) {
      remappedStartMap.set(rc.id, rc.outputStartMs);
    }
  }

  const mixInputs: MixNarrationCueInput[] = [];
  const allCaptionSegments: FSceneCaptionSegment[] = [];

  for (const item of cueAudioOutputs) {
    const startMs = remappedStartMap.get(item.cue.id) ?? item.cue.timestampMs;
    mixInputs.push({
      id: item.cue.id,
      startMs,
      audioPath: item.wavPath,
    });

    const shiftedWords = item.words.map((w) => ({
      word: w.word,
      startMs: Math.round((startMs + w.startMs) * 100) / 100,
      endMs: Math.round((startMs + w.endMs) * 100) / 100,
      ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
    }));
    const segments = buildCaptionSegmentsFromWordTimings(shiftedWords, {
      idPrefix: item.cue.id,
    });
    allCaptionSegments.push(...segments);
  }

  const masterRelPath = `audio/narration-${locale}.wav`;
  const masterAbsPath = path.join(sceneDir, masterRelPath);
  const mixed = await mixAudioTrack({
    cues: mixInputs,
    bgmPath: options.bgmPath ? path.resolve(options.bgmPath) : undefined,
    outputPath: masterAbsPath,
    targetLufs,
    minDurationMs: updatedDurationMs,
  });

  const captionsDir = path.join(sceneDir, "captions");
  const captionTrack = await writeCaptionArtifacts(
    captionsDir,
    locale,
    allCaptionSegments,
    "captions",
  );

  if (writeArtifacts) {
    const audioTrackEntry: FSceneAudioTrack = {
      id: `narration-${locale}`,
      kind: "narration",
      locale,
      path: masterRelPath,
      format: "wav",
      sampleRateHz: mixed.sampleRateHz,
      channels: mixed.channels,
      durationMs: mixed.durationMs,
      lufs: mixed.integratedLufs,
    };

    const nextAudioTracks = [
      ...manifest.tracks.audio.filter((a) => a.id !== audioTrackEntry.id),
      audioTrackEntry,
    ];
    const nextCaptionTracks = [
      ...manifest.tracks.captions.filter((c) => c.locale !== locale),
      captionTrack,
    ];

    const nextManifest = {
      ...manifest,
      durationMs: Math.max(updatedDurationMs, Math.round(mixed.durationMs)),
      tracks: {
        ...manifest.tracks,
        audio: nextAudioTracks,
        captions: nextCaptionTracks,
      },
    };
    const nextTimeline = {
      ...updatedTimeline,
      captions: {
        ...updatedTimeline.captions,
        [locale]: allCaptionSegments,
      },
    };

    writeFSceneBundle(sceneDir, nextManifest, nextTimeline);
  }

  const usedNativeOnnx = cueAudioOutputs.some((c) => c.backend === "native-onnx");
  return {
    sceneDir,
    locale,
    audioPath: masterAbsPath,
    durationMs: mixed.durationMs,
    integratedLufs: mixed.integratedLufs,
    peakDbfs: mixed.peakDbfs,
    cueCount: cueAudioOutputs.length,
    captionSegmentCount: allCaptionSegments.length,
    captionTrack,
    timeStretchPlan,
    backend: usedNativeOnnx ? "native-onnx" : "offline-fallback",
  };
}
