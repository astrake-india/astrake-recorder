import { readFile, writeFile } from "node:fs/promises";
import type { FSceneCaptionSegment, FSceneWordTiming } from "@astrake/recorder-shared";
import {
  INDIC_RASA_SUPPORTED_LOCALES,
  KOKORO_VOICE_IDS,
  ModelManager,
  resolveModelsDir,
} from "./models.js";
import type {
  AlignRequest,
  AsrProvider,
  NativeAudioBridge,
  SynthesizeRequest,
  SynthesizeResult,
  TranscribeRequest,
  TranscribeResult,
  TranslatorProvider,
  TtsProvider,
} from "./types.js";

export interface LocalProviderOptions {
  readonly modelManager?: ModelManager;
  readonly modelsDir?: string;
  readonly nativeBridge?: NativeAudioBridge;
  readonly allowOfflineFallback?: boolean;
}

export class LocalKokoroTtsProvider implements TtsProvider {
  public readonly id = "local-kokoro-onnx";
  public readonly name = "Local CPU ONNX Kokoro-82M (Apache-2.0)";
  public readonly isLocal = true;
  public readonly supportedLocales = [
    "en-US",
    "en-GB",
    "es-ES",
    "fr-FR",
    "hi-IN",
    "ja-JP",
    "pt-BR",
    "zh-CN",
    "it-IT",
  ] as const;

  private readonly modelManager: ModelManager;
  private readonly nativeBridge?: NativeAudioBridge;
  private readonly allowOfflineFallback: boolean;

  constructor(options: LocalProviderOptions = {}) {
    this.modelManager =
      options.modelManager ?? new ModelManager({ modelsDir: resolveModelsDir(options.modelsDir) });
    this.nativeBridge = options.nativeBridge;
    this.allowOfflineFallback = options.allowOfflineFallback ?? true;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const trimmed = request.text.trim();
    if (trimmed.length === 0) {
      throw new Error("LocalKokoroTtsProvider.synthesize requires non-empty text.");
    }
    const voice = request.voice ?? "af_heart";

    if (this.nativeBridge?.synthesizeTts) {
      if (KOKORO_VOICE_IDS.includes(voice)) {
        await this.modelManager.pullKokoroVoice(voice).catch(() => {});
      }
      const nativeOut = await this.nativeBridge.synthesizeTts({
        ...request,
        text: trimmed,
        voice,
        modelsDir: this.modelManager.modelsDir,
        pronunciationOverrides: request.pronunciationOverrides,
      });
      if (request.outputPath) {
        await writeFile(request.outputPath, nativeOut.wavBytes);
      }
      return {
        providerId: this.id,
        locale: request.locale,
        voice,
        audio: {
          ...nativeOut,
          audioPath: request.outputPath,
        },
        wordTimings: nativeOut.wordTimings,
        backend: "native-onnx",
      };
    }

    const report = await this.modelManager.verifyModels(["kokoro-82m-q8"]);
    const modelReady = report.valid;
    if (!modelReady && !this.allowOfflineFallback) {
      throw new Error(
        `Kokoro-82M weights not verified in ${this.modelManager.modelsDir}. Call ModelManager.pullModels(["kokoro-82m-q8"]) first.`,
      );
    }

    const speed = clampNumber(request.speed ?? 1.0, 0.5, 2.0);
    const { wavBytes, durationMs, wordTimings, sampleRateHz, channels } =
      synthesizeOfflineFallbackWav(trimmed, speed);

    if (request.outputPath) {
      await writeFile(request.outputPath, wavBytes);
    }

    return {
      providerId: this.id,
      locale: request.locale,
      voice,
      audio: {
        wavBytes,
        sampleRateHz,
        channels,
        durationMs,
        audioPath: request.outputPath,
      },
      wordTimings,
      backend: "offline-fallback",
      fallbackReason: modelReady
        ? "Native ONNX audio bridge not attached; used deterministic offline WAV synthesizer."
        : `Kokoro-82M weights not cached in ${this.modelManager.modelsDir}; used deterministic offline WAV synthesizer.`,
    };
  }
}

export class LocalIndicRasaTtsProvider implements TtsProvider {
  public readonly id = "local-indic-rasa-onnx";
  public readonly name = "Local CPU ONNX AI4Bharat Indic Rasa-13 (CC-BY-4.0)";
  public readonly isLocal = true;
  public readonly supportedLocales = INDIC_RASA_SUPPORTED_LOCALES;

  private readonly modelManager: ModelManager;
  private readonly nativeBridge?: NativeAudioBridge;
  private readonly allowOfflineFallback: boolean;
  private readonly defaultSpeakerId: number;
  private readonly defaultEmotionId: number;

  constructor(
    options: LocalProviderOptions & {
      readonly speakerId?: number;
      readonly emotionId?: number;
    } = {},
  ) {
    this.modelManager =
      options.modelManager ?? new ModelManager({ modelsDir: resolveModelsDir(options.modelsDir) });
    this.nativeBridge = options.nativeBridge;
    this.allowOfflineFallback = options.allowOfflineFallback ?? true;
    this.defaultSpeakerId = options.speakerId ?? 0;
    this.defaultEmotionId = options.emotionId ?? 0;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const trimmed = request.text.trim();
    if (trimmed.length === 0) {
      throw new Error("LocalIndicRasaTtsProvider.synthesize requires non-empty text.");
    }

    const parsedVoiceNum = request.voice !== undefined ? Number(request.voice) : Number.NaN;
    const paramSid = Number(request.params?.sid ?? request.params?.speaker);
    const speakerId = Number.isFinite(paramSid)
      ? Math.max(0, Math.round(paramSid))
      : Number.isFinite(parsedVoiceNum)
        ? Math.max(0, Math.round(parsedVoiceNum))
        : this.defaultSpeakerId;
    const paramEmotion = Number(request.params?.emotion ?? request.params?.emotionId);
    const emotionId = Number.isFinite(paramEmotion)
      ? Math.max(0, Math.round(paramEmotion))
      : this.defaultEmotionId;
    const speed = clampNumber(
      Number(request.params?.speed ?? request.speed ?? 1.0) || 1.0,
      0.5,
      2.0,
    );

    if (this.nativeBridge?.synthesizeIndicTts) {
      const nativeOut = await this.nativeBridge.synthesizeIndicTts({
        text: trimmed,
        speakerId,
        emotionId,
        speed,
        outputPath: request.outputPath,
        modelsDir: this.modelManager.modelsDir,
      });
      if (request.outputPath) {
        await writeFile(request.outputPath, nativeOut.wavBytes);
      }
      return {
        providerId: this.id,
        locale: request.locale,
        voice: String(speakerId),
        audio: {
          ...nativeOut,
          audioPath: request.outputPath,
        },
        wordTimings: nativeOut.wordTimings,
        backend: "native-onnx",
      };
    }

    const report = await this.modelManager.verifyModels(["indic-rasa-13"]);
    if (!report.valid && !this.allowOfflineFallback) {
      throw new Error(
        `Indic Rasa-13 weights not verified in ${this.modelManager.modelsDir}. Run "astrake-recorder models pull indic-rasa-13" first.`,
      );
    }

    const { wavBytes, durationMs, wordTimings, sampleRateHz, channels } =
      synthesizeOfflineFallbackWav(trimmed, speed);

    if (request.outputPath) {
      await writeFile(request.outputPath, wavBytes);
    }

    return {
      providerId: this.id,
      locale: request.locale,
      voice: String(speakerId),
      audio: {
        wavBytes,
        sampleRateHz,
        channels,
        durationMs,
        audioPath: request.outputPath,
      },
      wordTimings,
      backend: "offline-fallback",
      fallbackReason: report.valid
        ? "Native ONNX Indic bridge not attached; used deterministic offline WAV synthesizer."
        : `Indic Rasa-13 weights not cached in ${this.modelManager.modelsDir}; used deterministic offline WAV synthesizer.`,
    };
  }
}

export class LocalMoonshineAsrProvider implements AsrProvider {
  public readonly id = "local-moonshine-onnx";
  public readonly name = "Local CPU ONNX Moonshine Streaming (MIT)";
  public readonly isLocal = true;
  public readonly supportedLocales = ["en-US", "en-GB"] as const;

  private readonly modelManager: ModelManager;
  private readonly nativeBridge?: NativeAudioBridge;
  private readonly allowOfflineFallback: boolean;

  constructor(options: LocalProviderOptions = {}) {
    this.modelManager =
      options.modelManager ?? new ModelManager({ modelsDir: resolveModelsDir(options.modelsDir) });
    this.nativeBridge = options.nativeBridge;
    this.allowOfflineFallback = options.allowOfflineFallback ?? true;
  }

  public async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    const locale = request.locale ?? "en-US";
    const wavBytes = await resolveWavBytes(request);

    if (this.nativeBridge?.transcribeAsr) {
      const nativeOut = await this.nativeBridge.transcribeAsr({
        ...request,
        wavBytes,
        locale,
        modelsDir: this.modelManager.modelsDir,
      });
      return {
        providerId: this.id,
        locale,
        text: nativeOut.text,
        durationMs: nativeOut.durationMs,
        words: nativeOut.words,
        segments: groupWordsIntoSegments(nativeOut.words, nativeOut.text),
        backend: "native-onnx",
      };
    }

    const report = await this.modelManager.verifyModels(["moonshine-base-en"]);
    if (!report.valid && !this.allowOfflineFallback) {
      throw new Error(
        `Moonshine ONNX weights not verified in ${this.modelManager.modelsDir}. Call ModelManager.pullModels(["moonshine-base-en"]) first.`,
      );
    }

    const durationMs = parseWavDurationMs(wavBytes);
    const text = (request.referenceText ?? "").trim();
    const words = text.length > 0 ? alignTextAcrossDuration(text, durationMs) : [];

    return {
      providerId: this.id,
      locale,
      text,
      durationMs,
      words,
      segments: groupWordsIntoSegments(words, text),
      backend: "offline-fallback",
      fallbackReason: report.valid
        ? "Native ONNX ASR bridge not attached; used deterministic forced word aligner."
        : `Moonshine weights not cached in ${this.modelManager.modelsDir}; used deterministic forced word aligner.`,
    };
  }

  public async alignWords(request: AlignRequest): Promise<FSceneWordTiming[]> {
    const result = await this.transcribe({
      audioPath: request.audioPath,
      wavBytes: request.wavBytes,
      locale: request.locale,
      referenceText: request.referenceText,
    });
    return result.words;
  }
}

export class AiProviderRegistry {
  private readonly ttsProviders = new Map<string, TtsProvider>();
  private readonly asrProviders = new Map<string, AsrProvider>();
  private readonly translatorProviders = new Map<string, TranslatorProvider>();

  private defaultTtsId?: string;
  private defaultAsrId?: string;
  private defaultTranslatorId?: string;

  public registerTts(provider: TtsProvider, setDefault = false): void {
    this.ttsProviders.set(provider.id, provider);
    if (setDefault || !this.defaultTtsId) {
      this.defaultTtsId = provider.id;
    }
  }

  public registerAsr(provider: AsrProvider, setDefault = false): void {
    this.asrProviders.set(provider.id, provider);
    if (setDefault || !this.defaultAsrId) {
      this.defaultAsrId = provider.id;
    }
  }

  public registerTranslator(provider: TranslatorProvider, setDefault = false): void {
    this.translatorProviders.set(provider.id, provider);
    if (setDefault || !this.defaultTranslatorId) {
      this.defaultTranslatorId = provider.id;
    }
  }

  public getTts(id?: string): TtsProvider {
    const targetId = id ?? this.defaultTtsId;
    if (!targetId) {
      throw new Error("No TtsProvider registered in AiProviderRegistry.");
    }
    const provider = this.ttsProviders.get(targetId);
    if (!provider) {
      throw new Error(`TtsProvider "${targetId}" is not registered.`);
    }
    return provider;
  }

  public getAsr(id?: string): AsrProvider {
    const targetId = id ?? this.defaultAsrId;
    if (!targetId) {
      throw new Error("No AsrProvider registered in AiProviderRegistry.");
    }
    const provider = this.asrProviders.get(targetId);
    if (!provider) {
      throw new Error(`AsrProvider "${targetId}" is not registered.`);
    }
    return provider;
  }

  public getTranslator(id?: string): TranslatorProvider | undefined {
    const targetId = id ?? this.defaultTranslatorId;
    if (!targetId) {
      return undefined;
    }
    return this.translatorProviders.get(targetId);
  }

  public listProviders(): {
    tts: string[];
    asr: string[];
    translators: string[];
  } {
    return {
      tts: [...this.ttsProviders.keys()],
      asr: [...this.asrProviders.keys()],
      translators: [...this.translatorProviders.keys()],
    };
  }
}

/**
 * Creates the v0.1.0 default AI provider registry with ONLY local CPU ONNX providers
 * registered (`LocalKokoroTtsProvider` + `LocalMoonshineAsrProvider`) and zero cloud SDKs.
 */
export function createDefaultAiRegistry(options: LocalProviderOptions = {}): AiProviderRegistry {
  const registry = new AiProviderRegistry();
  registry.registerTts(new LocalKokoroTtsProvider(options), true);
  registry.registerAsr(new LocalMoonshineAsrProvider(options), true);
  return registry;
}

async function resolveWavBytes(request: TranscribeRequest): Promise<Uint8Array> {
  if (request.wavBytes) {
    return request.wavBytes;
  }
  if (request.audioPath) {
    return new Uint8Array(await readFile(request.audioPath));
  }
  throw new Error("AsrProvider requires either wavBytes or audioPath.");
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function synthesizeOfflineFallbackWav(
  text: string,
  speed: number,
): {
  wavBytes: Uint8Array;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  wordTimings: FSceneWordTiming[];
} {
  const sampleRateHz = 24_000;
  const channels = 1;
  const words = text.split(/\s+/).filter(Boolean);
  const wordCount = Math.max(1, words.length);
  const charCount = Math.max(4, text.replace(/\s+/g, "").length);
  const durationMs = Math.max(
    320,
    Math.round(((charCount * 58 + wordCount * 65) / speed) * 10) / 10,
  );
  const totalFrames = Math.max(1, Math.round((durationMs / 1000) * sampleRateHz));

  const wavBytes = encodePcm16MonoToneWav(totalFrames, sampleRateHz, 220, 0.25);
  const wordTimings = alignTextAcrossDuration(text, durationMs);
  return { wavBytes, sampleRateHz, channels, durationMs, wordTimings };
}

function encodePcm16MonoToneWav(
  frames: number,
  sampleRateHz: number,
  freqHz: number,
  amplitude: number,
): Uint8Array {
  const dataBytes = frames * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataBytes, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < frames; i++) {
    const env = Math.sin((Math.PI * i) / frames) ** 0.4;
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRateHz) * amplitude * env;
    view.setInt16(44 + i * 2, Math.round(clampNumber(sample, -1, 1) * 32767), true);
  }
  return bytes;
}

function parseWavDurationMs(bytes: Uint8Array): number {
  if (bytes.byteLength < 44) {
    return 0;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteRate = view.getUint32(28, true);
  const dataBytes = view.getUint32(40, true);
  if (byteRate === 0) {
    return 0;
  }
  return Math.round((dataBytes / byteRate) * 1000 * 100) / 100;
}

function alignTextAcrossDuration(text: string, durationMs: number): FSceneWordTiming[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0 || durationMs <= 0) {
    return [];
  }
  const weights = words.map((w) => Math.max(1, w.replace(/[^\p{L}\p{N}]/gu, "").length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const gapBudget = Math.min(durationMs * 0.15, Math.max(0, words.length - 1) * 20);
  const speechBudget = Math.max(durationMs * 0.5, durationMs - gapBudget);
  const perGap = words.length > 1 ? gapBudget / (words.length - 1) : 0;

  const out: FSceneWordTiming[] = [];
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    const w = weights[i] ?? 1;
    const dur = (w / totalWeight) * speechBudget;
    const startMs = Math.round(cursor * 100) / 100;
    const endMs =
      i === words.length - 1
        ? Math.round(durationMs * 100) / 100
        : Math.round(Math.min(durationMs, startMs + dur) * 100) / 100;
    out.push({ word, startMs, endMs, confidence: 0.92 });
    cursor = endMs + perGap;
  }
  return out;
}

function groupWordsIntoSegments(
  words: FSceneWordTiming[],
  fullText: string,
): FSceneCaptionSegment[] {
  if (words.length === 0) {
    if (fullText.trim().length === 0) {
      return [];
    }
    return [{ id: "seg-1", startMs: 0, endMs: 1000, text: fullText.trim() }];
  }
  const first = words[0];
  const last = words[words.length - 1];
  return [
    {
      id: "seg-1",
      startMs: first?.startMs ?? 0,
      endMs: last?.endMs ?? 0,
      text: words.map((w) => w.word).join(" "),
      words,
    },
  ];
}
