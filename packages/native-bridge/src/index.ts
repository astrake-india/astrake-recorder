import { type FSceneTimeline, PRODUCT_VERSION, parseBrandKit } from "@astrake/recorder-shared";
import { loadNativeAddon } from "./loader.js";
import type {
  AlignCaptionsOptions,
  AlignCaptionsResult,
  CaptureWindowFrameOptions,
  CaptureWindowFrameResult,
  EncoderProbeResult,
  MediaVerification,
  MixAudioTrackOptions,
  MixAudioTrackResult,
  MultiAspectRenderResult,
  PlanIdleHoldStretchOptions,
  ProbeEncodersOptions,
  RenderMultiAspectOptions,
  RenderResult,
  RenderSceneOptions,
  SynthesizeAmbientBedOptions,
  SynthesizeAudioTrackResult,
  SynthesizeIndicSpeechOptions,
  SynthesizeSfxTrackOptions,
  SynthesizeSpeechOptions,
  SynthesizeSpeechResult,
  TimeStretchPlan,
  VerifyMediaOptions,
  WindowInfo,
} from "./types.js";

export const NATIVE_BRIDGE_VERSION = PRODUCT_VERSION;

export { getPlatformTriple, loadNativeAddon, resolveNativeBinaryPath } from "./loader.js";
export type { PlatformTriple } from "./loader.js";
export type * from "./types.js";

export function getNativeVersion(): string {
  return loadNativeAddon().getNativeVersion();
}

export async function probeEncoders(options?: ProbeEncodersOptions): Promise<EncoderProbeResult> {
  return loadNativeAddon().probeEncoders(options);
}

export async function verifyMedia(options: VerifyMediaOptions): Promise<MediaVerification> {
  return loadNativeAddon().verifyMedia(options);
}

function serializeBrandKit(options: {
  brandKit?: RenderSceneOptions["brandKit"];
  brandKitJson?: string;
}): string | undefined {
  if (options.brandKitJson) {
    return options.brandKitJson;
  }
  if (options.brandKit) {
    return JSON.stringify(parseBrandKit(options.brandKit));
  }
  return undefined;
}

function toNodeBuffer(bytes?: Uint8Array): Buffer | undefined {
  if (!bytes) return undefined;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function renderScene(options: RenderSceneOptions): Promise<RenderResult> {
  return loadNativeAddon().renderScene({
    sceneDir: options.sceneDir,
    outputPath: options.outputPath,
    aspect: options.aspect,
    width: options.width,
    height: options.height,
    format: options.format,
    fps: options.fps,
    brandKitJson: serializeBrandKit(options),
    springStiffness: options.spring?.stiffness,
    springDamping: options.spring?.damping,
    springMass: options.spring?.mass,
    maxZoom: options.spring?.maxZoom,
    enableCameraZoom: options.enableCameraZoom,
    idleHoldMotion: options.idleHoldMotion,
    captionLocale: options.captionLocale,
    ffmpegPath: options.ffmpegPath,
    preferredEncoder: options.preferredEncoder,
    verify: options.verify,
    audioPath: options.audioPath,
  });
}

export async function renderMultiAspect(
  options: RenderMultiAspectOptions,
): Promise<MultiAspectRenderResult> {
  return loadNativeAddon().renderMultiAspect({
    sceneDir: options.sceneDir,
    outputs: options.outputs,
    fps: options.fps,
    brandKitJson: serializeBrandKit(options),
    springStiffness: options.spring?.stiffness,
    springDamping: options.spring?.damping,
    springMass: options.spring?.mass,
    maxZoom: options.spring?.maxZoom,
    enableCameraZoom: options.enableCameraZoom,
    idleHoldMotion: options.idleHoldMotion,
    captionLocale: options.captionLocale,
    ffmpegPath: options.ffmpegPath,
    preferredEncoder: options.preferredEncoder,
    verify: options.verify,
    audioPath: options.audioPath,
  });
}

export async function synthesizeSpeech(
  options: SynthesizeSpeechOptions,
): Promise<SynthesizeSpeechResult> {
  return loadNativeAddon().synthesizeSpeech(options);
}

export async function synthesizeIndicSpeech(
  options: SynthesizeIndicSpeechOptions,
): Promise<SynthesizeSpeechResult> {
  return loadNativeAddon().synthesizeIndicSpeech(options);
}

export async function alignCaptions(options: AlignCaptionsOptions): Promise<AlignCaptionsResult> {
  return loadNativeAddon().alignCaptions({
    audioPath: options.audioPath,
    wavBytes: toNodeBuffer(options.wavBytes),
    referenceText: options.referenceText,
    locale: options.locale,
    modelsDir: options.modelsDir,
    encoderModelPath: options.encoderModelPath,
    decoderModelPath: options.decoderModelPath,
    tokenizerPath: options.tokenizerPath,
    ortDylibPath: options.ortDylibPath,
    allowFallback: options.allowFallback,
  });
}

export async function mixAudioTrack(options: MixAudioTrackOptions): Promise<MixAudioTrackResult> {
  return loadNativeAddon().mixAudioTrack({
    cues: options.cues.map((c) => ({
      id: c.id,
      startMs: c.startMs,
      audioPath: c.audioPath,
      wavBytes: toNodeBuffer(c.wavBytes),
      gainDb: c.gainDb,
      ducksBgm: c.ducksBgm,
      role: c.role,
    })),
    bgmPath: options.bgmPath,
    bgmWavBytes: toNodeBuffer(options.bgmWavBytes),
    outputPath: options.outputPath,
    targetSampleRateHz: options.targetSampleRateHz,
    targetChannels: options.targetChannels,
    targetLufs: options.targetLufs,
    bgmBaseGainDb: options.bgmBaseGainDb,
    bgmDuckDb: options.bgmDuckDb,
    truePeakCeilingDb: options.truePeakCeilingDb,
    minDurationMs: options.minDurationMs,
  });
}

export async function planIdleHoldStretch(
  options: PlanIdleHoldStretchOptions,
): Promise<TimeStretchPlan> {
  const timelineJson =
    options.timelineJson ?? (options.timeline ? JSON.stringify(options.timeline) : undefined);
  const raw = await loadNativeAddon().planIdleHoldStretch({
    sceneDir: options.sceneDir,
    timelineJson,
    originalDurationMs: options.originalDurationMs,
    fps: options.fps,
    locale: options.locale,
    cueDurationsMs: options.cueDurationsMs,
    applyToTimelineOutPath: options.applyToTimelineOutPath,
  });
  return {
    ...raw,
    stretchedTimeline: JSON.parse(raw.stretchedTimelineJson) as FSceneTimeline,
  };
}

export async function listCapturableWindows(): Promise<WindowInfo[]> {
  return loadNativeAddon().listCapturableWindows();
}

export async function captureWindowFrame(
  options?: CaptureWindowFrameOptions,
): Promise<CaptureWindowFrameResult> {
  return loadNativeAddon().captureWindowFrame(options);
}

export async function synthesizeSfxTrack(
  options: SynthesizeSfxTrackOptions,
): Promise<SynthesizeAudioTrackResult> {
  return loadNativeAddon().synthesizeSfxTrack(options);
}

export async function synthesizeAmbientBed(
  options: SynthesizeAmbientBedOptions,
): Promise<SynthesizeAudioTrackResult> {
  return loadNativeAddon().synthesizeAmbientBed(options);
}

/**
 * Returns a `NativeAudioBridge`-compatible adapter for `@astrake/recorder-ai`.
 */
export function createNativeAiBridge() {
  return {
    async synthesizeTts(req: {
      text: string;
      locale: string;
      voice?: string;
      speed?: number;
      outputPath?: string;
      modelsDir: string;
      pronunciationOverrides?: Record<string, string>;
    }) {
      const res = await synthesizeSpeech({
        text: req.text,
        locale: req.locale,
        voice: req.voice,
        speed: req.speed,
        outputPath: req.outputPath,
        modelsDir: req.modelsDir,
        pronunciationOverrides: req.pronunciationOverrides,
        allowFallback: true,
      });
      return {
        wavBytes: res.wavBytes,
        sampleRateHz: res.sampleRateHz,
        channels: res.channels,
        durationMs: res.durationMs,
        wordTimings: res.wordTimings,
      };
    },
    async synthesizeIndicTts(req: {
      text: string;
      speakerId?: number;
      emotionId?: number;
      speed?: number;
      outputPath?: string;
      modelsDir: string;
    }) {
      const res = await synthesizeIndicSpeech({
        text: req.text,
        speakerId: req.speakerId,
        emotionId: req.emotionId,
        speed: req.speed,
        outputPath: req.outputPath,
        modelsDir: req.modelsDir,
        allowFallback: false,
      });
      return {
        wavBytes: res.wavBytes,
        sampleRateHz: res.sampleRateHz,
        channels: res.channels,
        durationMs: res.durationMs,
        wordTimings: res.wordTimings,
      };
    },
    async transcribeAsr(req: {
      audioPath?: string;
      wavBytes?: Uint8Array;
      locale?: string;
      referenceText?: string;
      modelsDir: string;
    }) {
      const res = await alignCaptions({
        audioPath: req.audioPath,
        wavBytes: req.wavBytes,
        referenceText: req.referenceText ?? "",
        locale: req.locale,
        modelsDir: req.modelsDir,
        allowFallback: true,
      });
      return {
        text: res.text,
        durationMs: res.durationMs,
        words: res.words,
      };
    },
  };
}
