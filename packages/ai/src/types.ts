import {
  type FSceneCaptionSegment,
  type FSceneHoldStrategy,
  type FSceneWordTiming,
  PRODUCT_VERSION,
} from "@astrake/recorder-shared";

export const AI_VERSION = PRODUCT_VERSION;

export type LocaleCode = string;

export type ModelKind = "tts" | "asr";

export interface ModelFileSpec {
  readonly relativePath: string;
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ModelPackManifest {
  readonly id: string;
  readonly name: string;
  readonly kind: ModelKind;
  readonly version: string;
  readonly license: string;
  readonly runtime: "onnx-cpu";
  readonly quantization: string;
  readonly locales: readonly string[];
  readonly description: string;
  readonly files: readonly ModelFileSpec[];
}

export interface AudioOutputPayload {
  readonly wavBytes: Uint8Array;
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly durationMs: number;
  readonly audioPath?: string;
}

export interface SynthesizeRequest {
  readonly text: string;
  readonly locale: LocaleCode;
  readonly voice?: string;
  readonly speed?: number;
  readonly outputPath?: string;
  readonly pronunciationOverrides?: Record<string, string>;
  readonly params?: Record<string, string>;
}

export interface SynthesizeResult {
  readonly providerId: string;
  readonly locale: LocaleCode;
  readonly voice: string;
  readonly audio: AudioOutputPayload;
  readonly wordTimings: FSceneWordTiming[];
  readonly backend: "native-onnx" | "offline-fallback" | "cloud";
  readonly fallbackReason?: string;
}

export interface TtsProvider {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly supportedLocales: readonly string[];
  synthesize(request: SynthesizeRequest): Promise<SynthesizeResult>;
}

export interface TranscribeRequest {
  readonly audioPath?: string;
  readonly wavBytes?: Uint8Array;
  readonly locale?: LocaleCode;
  readonly referenceText?: string;
}

export interface TranscribeResult {
  readonly providerId: string;
  readonly locale: LocaleCode;
  readonly text: string;
  readonly durationMs: number;
  readonly words: FSceneWordTiming[];
  readonly segments: FSceneCaptionSegment[];
  readonly backend: "native-onnx" | "offline-fallback";
  readonly fallbackReason?: string;
}

export interface AlignRequest {
  readonly audioPath?: string;
  readonly wavBytes?: Uint8Array;
  readonly referenceText: string;
  readonly locale: LocaleCode;
}

export interface AsrProvider {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly supportedLocales: readonly string[];
  transcribe(request: TranscribeRequest): Promise<TranscribeResult>;
  alignWords(request: AlignRequest): Promise<FSceneWordTiming[]>;
}

export interface TranslateRequest {
  readonly text: string;
  readonly sourceLocale: LocaleCode;
  readonly targetLocale: LocaleCode;
}

export interface TranslateResult {
  readonly providerId: string;
  readonly text: string;
  readonly sourceLocale: LocaleCode;
  readonly targetLocale: LocaleCode;
}

export interface TranslatorProvider {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  translate(request: TranslateRequest): Promise<TranslateResult>;
}

export interface MusicGenerateRequest {
  readonly prompt: string;
  readonly durationSec: number;
  readonly outputPath?: string;
}

export interface MusicGenerateResult {
  readonly providerId: string;
  readonly audioBytes: Uint8Array;
  readonly mimeType: string;
  readonly durationMs: number;
  readonly outputPath?: string;
}

export interface MusicProvider {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  generate(request: MusicGenerateRequest): Promise<MusicGenerateResult>;
}

export interface NativeAudioBridge {
  synthesizeTts?(request: SynthesizeRequest & { modelsDir: string }): Promise<{
    wavBytes: Uint8Array;
    sampleRateHz: number;
    channels: number;
    durationMs: number;
    wordTimings: FSceneWordTiming[];
  }>;
  synthesizeIndicTts?(request: {
    text: string;
    speakerId?: number;
    emotionId?: number;
    speed?: number;
    outputPath?: string;
    modelsDir: string;
  }): Promise<{
    wavBytes: Uint8Array;
    sampleRateHz: number;
    channels: number;
    durationMs: number;
    wordTimings: FSceneWordTiming[];
  }>;
  transcribeAsr?(request: TranscribeRequest & { modelsDir: string }): Promise<{
    text: string;
    durationMs: number;
    words: FSceneWordTiming[];
  }>;
}

export interface HoldStrategyContext {
  readonly id: string;
  readonly timestampMs: number;
  readonly endTimestampMs?: number;
  readonly holdStrategy?: FSceneHoldStrategy;
}
