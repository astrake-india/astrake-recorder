import { writeFile } from "node:fs/promises";
import type { FSceneWordTiming } from "@astrake/recorder-shared";
import { LocalKokoroTtsProvider, type LocalProviderOptions } from "./registry.js";
import type {
  MusicGenerateRequest,
  MusicGenerateResult,
  MusicProvider,
  SynthesizeRequest,
  SynthesizeResult,
  TtsProvider,
} from "./types.js";

export type FetchLike = typeof fetch;

export interface CloudProviderCommonOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
}

function getFetch(custom?: FetchLike): FetchLike {
  if (custom) return custom;
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  throw new Error("Global fetch() is unavailable in this JavaScript runtime.");
}

function encodePcm16MonoWav(pcmBytes: Uint8Array, sampleRateHz: number, channels = 1): Uint8Array {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRateHz * blockAlign;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);

  header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + pcmBytes.byteLength, true);
  header.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  header.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  header.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, pcmBytes.byteLength, true);

  const out = new Uint8Array(44 + pcmBytes.byteLength);
  out.set(header, 0);
  out.set(pcmBytes, 44);
  return out;
}

function inspectWavHeader(wavBytes: Uint8Array): {
  sampleRateHz: number;
  channels: number;
  durationMs: number;
} {
  if (wavBytes.byteLength < 44) {
    return { sampleRateHz: 24_000, channels: 1, durationMs: 0 };
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riff =
    wavBytes[0] === 0x52 && wavBytes[1] === 0x49 && wavBytes[2] === 0x46 && wavBytes[3] === 0x46;
  if (!riff) {
    return { sampleRateHz: 24_000, channels: 1, durationMs: 0 };
  }
  const channels = view.getUint16(22, true) || 1;
  const sampleRateHz = view.getUint32(24, true) || 24_000;
  const bitsPerSample = view.getUint16(34, true) || 16;
  const dataBytes = Math.max(0, wavBytes.byteLength - 44);
  const totalSamples = dataBytes / ((bitsPerSample / 8) * channels);
  const durationMs = sampleRateHz > 0 ? (totalSamples / sampleRateHz) * 1000 : 0;
  return { sampleRateHz, channels, durationMs };
}

function estimateWordTimings(text: string, totalDurationMs: number): FSceneWordTiming[] {
  const tokens = text
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return [];
  const safeDuration = Math.max(totalDurationMs, tokens.length * 140);
  const weights = tokens.map((word) => Math.max(2, word.replace(/[^\p{L}\p{N}]/gu, "").length));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || tokens.length;

  let cursorMs = 0;
  return tokens.map((word, index) => {
    const share = (weights[index] ?? 1) / totalWeight;
    const dur = Math.max(80, safeDuration * share);
    const startMs = Math.round(cursorMs * 100) / 100;
    cursorMs += dur;
    const endMs = Math.round(Math.min(safeDuration, cursorMs) * 100) / 100;
    return { word, startMs, endMs, confidence: 0.7 };
  });
}

export const CLOUD_TTS_SUPPORTED_LOCALES = [
  "en-US",
  "en-GB",
  "en-IN",
  "hi-IN",
  "bn-IN",
  "ta-IN",
  "te-IN",
  "mr-IN",
  "gu-IN",
  "kn-IN",
  "ml-IN",
  "es-ES",
  "fr-FR",
  "de-DE",
  "it-IT",
  "pt-BR",
  "ja-JP",
  "ko-KR",
  "zh-CN",
] as const;

export interface ValidateTtsLocaleOptions {
  readonly allowFallback?: boolean;
}

export interface ValidateTtsLocaleResult {
  readonly supported: boolean;
  readonly warning?: string;
}

export function validateTtsLocale(
  provider: TtsProvider,
  locale: string,
  options: ValidateTtsLocaleOptions = {},
): ValidateTtsLocaleResult {
  const normalized = locale.trim().toLowerCase();
  const baseLang = normalized.split("-")[0] ?? normalized;
  const supportedNorms = provider.supportedLocales.map((l) => l.toLowerCase());
  const exactMatch = supportedNorms.includes(normalized);
  const langPrefixMatch =
    !provider.isLocal && supportedNorms.some((l) => l.split("-")[0] === baseLang);

  if (exactMatch || langPrefixMatch) {
    return { supported: true };
  }

  const message = `TTS provider "${provider.id}" (${provider.name}) does not support locale "${locale}". Supported locales: ${provider.supportedLocales.join(", ")}. Use a multilingual cloud provider (gemini:Kore, elevenlabs:<voiceId>, openai:alloy) or pass allowFallback (--allow-locale-fallback / Allow locale fallback: true).`;

  if (options.allowFallback) {
    return { supported: false, warning: message };
  }
  throw new Error(message);
}

export interface GeminiTtsOptions extends CloudProviderCommonOptions {
  readonly model?: string;
  readonly defaultVoice?: string;
}

export class GeminiTtsProvider implements TtsProvider {
  public readonly id = "gemini-tts";
  public readonly name = "Google Gemini TTS (Cloud)";
  public readonly isLocal = false;
  public readonly supportedLocales = CLOUD_TTS_SUPPORTED_LOCALES;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly defaultVoice: string;
  private readonly fetchImpl?: FetchLike;

  constructor(options: GeminiTtsOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      "",
    );
    this.model = options.model ?? "gemini-2.5-flash-preview-tts";
    this.defaultVoice = options.defaultVoice ?? "Kore";
    this.fetchImpl = options.fetchImpl;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const apiKey = this.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GeminiTtsProvider requires GEMINI_API_KEY in environment or provider options.",
      );
    }
    const voice = request.voice ?? this.defaultVoice;
    const endpoint = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await getFetch(this.fetchImpl)(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: request.text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: voice },
            },
          },
        },
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini TTS failed (${response.status}): ${errText.slice(0, 400)}`);
    }

    const payload = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      }>;
    };
    const inline = payload.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) {
      throw new Error("Gemini TTS response did not include inline audio data.");
    }

    const rawBytes = Uint8Array.from(Buffer.from(inline.data, "base64"));
    const mime = (inline.mimeType ?? "").toLowerCase();
    const isWav =
      mime.includes("wav") ||
      (rawBytes[0] === 0x52 && rawBytes[1] === 0x49 && rawBytes[2] === 0x46);
    const wavBytes = isWav ? rawBytes : encodePcm16MonoWav(rawBytes, 24_000, 1);
    const info = inspectWavHeader(wavBytes);
    const durationMs =
      info.durationMs > 0 ? info.durationMs : (rawBytes.byteLength / (24_000 * 2)) * 1000;

    if (request.outputPath) {
      await writeFile(request.outputPath, wavBytes);
    }

    return {
      providerId: this.id,
      locale: request.locale,
      voice,
      audio: {
        wavBytes,
        sampleRateHz: info.sampleRateHz,
        channels: info.channels,
        durationMs,
        audioPath: request.outputPath,
      },
      wordTimings: estimateWordTimings(request.text, durationMs),
      backend: "cloud",
    };
  }
}

export interface GeminiLyriaOptions extends CloudProviderCommonOptions {
  readonly model?: string;
}

export class GeminiLyriaMusicProvider implements MusicProvider {
  public readonly id = "gemini-lyria";
  public readonly name = "Google Gemini Lyria Music (Cloud)";
  public readonly isLocal = false;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl?: FetchLike;

  constructor(options: GeminiLyriaOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      "",
    );
    this.model = options.model ?? "lyria-realtime-exp";
    this.fetchImpl = options.fetchImpl;
  }

  public async generate(request: MusicGenerateRequest): Promise<MusicGenerateResult> {
    const apiKey = this.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GeminiLyriaMusicProvider requires GEMINI_API_KEY in environment or provider options.",
      );
    }
    const endpoint = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:predict?key=${encodeURIComponent(apiKey)}`;
    const response = await getFetch(this.fetchImpl)(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instances: [{ prompt: request.prompt }],
        parameters: { durationSeconds: request.durationSec },
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini Lyria request failed (${response.status}): ${errText.slice(0, 400)}`);
    }

    const payload = (await response.json()) as {
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    };
    const pred = payload.predictions?.[0];
    if (!pred?.bytesBase64Encoded) {
      throw new Error("Gemini Lyria response did not include audio bytes.");
    }

    const audioBytes = Uint8Array.from(Buffer.from(pred.bytesBase64Encoded, "base64"));
    const mimeType = pred.mimeType ?? "audio/wav";
    if (request.outputPath) {
      await writeFile(request.outputPath, audioBytes);
    }
    return {
      providerId: this.id,
      audioBytes,
      mimeType,
      durationMs: request.durationSec * 1000,
      outputPath: request.outputPath,
    };
  }
}

export interface ElevenLabsTtsOptions extends CloudProviderCommonOptions {
  readonly defaultVoiceId?: string;
  readonly modelId?: string;
}

export class ElevenLabsTtsProvider implements TtsProvider {
  public readonly id = "elevenlabs-tts";
  public readonly name = "ElevenLabs TTS (Cloud)";
  public readonly isLocal = false;
  public readonly supportedLocales = CLOUD_TTS_SUPPORTED_LOCALES;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly defaultVoiceId: string;
  private readonly modelId: string;
  private readonly fetchImpl?: FetchLike;

  constructor(options: ElevenLabsTtsOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.elevenlabs.io/v1").replace(/\/+$/, "");
    this.defaultVoiceId = options.defaultVoiceId ?? "21m00Tcm4TlvDq8ikWAM";
    this.modelId = options.modelId ?? "eleven_multilingual_v2";
    this.fetchImpl = options.fetchImpl;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const apiKey = this.apiKey ?? process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ElevenLabsTtsProvider requires ELEVENLABS_API_KEY in environment or provider options.",
      );
    }
    const voiceId = request.voice ?? this.defaultVoiceId;
    const endpoint = `${this.baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`;
    const response = await getFetch(this.fetchImpl)(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "xi-api-key": apiKey,
      },
      body: JSON.stringify({
        text: request.text,
        model_id: this.modelId,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`ElevenLabs TTS failed (${response.status}): ${errText.slice(0, 400)}`);
    }

    const rawBytes = new Uint8Array(await response.arrayBuffer());
    const wavBytes = encodePcm16MonoWav(rawBytes, 24_000, 1);
    const info = inspectWavHeader(wavBytes);

    if (request.outputPath) {
      await writeFile(request.outputPath, wavBytes);
    }

    return {
      providerId: this.id,
      locale: request.locale,
      voice: voiceId,
      audio: {
        wavBytes,
        sampleRateHz: info.sampleRateHz,
        channels: info.channels,
        durationMs: info.durationMs,
        audioPath: request.outputPath,
      },
      wordTimings: estimateWordTimings(request.text, info.durationMs),
      backend: "cloud",
    };
  }
}

export interface OpenAiTtsOptions extends CloudProviderCommonOptions {
  readonly model?: string;
  readonly defaultVoice?: string;
}

export class OpenAiTtsProvider implements TtsProvider {
  public readonly id = "openai-tts";
  public readonly name = "OpenAI TTS (Cloud)";
  public readonly isLocal = false;
  public readonly supportedLocales = CLOUD_TTS_SUPPORTED_LOCALES;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly defaultVoice: string;
  private readonly fetchImpl?: FetchLike;

  constructor(options: OpenAiTtsOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.model = options.model ?? "gpt-4o-mini-tts";
    this.defaultVoice = options.defaultVoice ?? "alloy";
    this.fetchImpl = options.fetchImpl;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const apiKey = this.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "OpenAiTtsProvider requires OPENAI_API_KEY in environment or provider options.",
      );
    }
    const voice = request.voice ?? this.defaultVoice;
    const endpoint = `${this.baseUrl}/audio/speech`;
    const response = await getFetch(this.fetchImpl)(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        voice,
        input: request.text,
        response_format: "wav",
        speed: request.speed ?? 1.0,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI TTS failed (${response.status}): ${errText.slice(0, 400)}`);
    }

    const wavBytes = new Uint8Array(await response.arrayBuffer());
    const info = inspectWavHeader(wavBytes);
    const durationMs =
      info.durationMs > 0
        ? info.durationMs
        : (estimateWordTimings(request.text, 0).at(-1)?.endMs ?? 500);

    if (request.outputPath) {
      await writeFile(request.outputPath, wavBytes);
    }

    return {
      providerId: this.id,
      locale: request.locale,
      voice,
      audio: {
        wavBytes,
        sampleRateHz: info.sampleRateHz,
        channels: info.channels,
        durationMs,
        audioPath: request.outputPath,
      },
      wordTimings: estimateWordTimings(request.text, durationMs),
      backend: "cloud",
    };
  }
}

export interface ResolveTtsProviderOptions extends LocalProviderOptions {
  readonly fetchImpl?: FetchLike;
  readonly geminiApiKey?: string;
  readonly elevenLabsApiKey?: string;
  readonly openAiApiKey?: string;
}

export interface ResolvedTtsProvider {
  readonly kind: "none" | "kokoro" | "gemini" | "elevenlabs" | "openai";
  readonly voice?: string;
  readonly provider: TtsProvider | null;
}

export function resolveTtsProvider(
  spec = "kokoro:af_heart",
  options: ResolveTtsProviderOptions = {},
): ResolvedTtsProvider {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "off") {
    return { kind: "none", provider: null };
  }
  const colonIdx = trimmed.indexOf(":");
  const head = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim().toLowerCase();
  const tail = colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1).trim() || undefined;

  if (head === "kokoro" || head === "local") {
    return {
      kind: "kokoro",
      voice: tail ?? "af_heart",
      provider: new LocalKokoroTtsProvider(options),
    };
  }
  if (head === "gemini") {
    return {
      kind: "gemini",
      voice: tail ?? "Kore",
      provider: new GeminiTtsProvider({
        apiKey: options.geminiApiKey,
        defaultVoice: tail ?? "Kore",
        fetchImpl: options.fetchImpl,
      }),
    };
  }
  if (head === "elevenlabs" || head === "11labs") {
    return {
      kind: "elevenlabs",
      voice: tail,
      provider: new ElevenLabsTtsProvider({
        apiKey: options.elevenLabsApiKey,
        defaultVoiceId: tail,
        fetchImpl: options.fetchImpl,
      }),
    };
  }
  if (head === "openai") {
    return {
      kind: "openai",
      voice: tail ?? "alloy",
      provider: new OpenAiTtsProvider({
        apiKey: options.openAiApiKey,
        defaultVoice: tail ?? "alloy",
        fetchImpl: options.fetchImpl,
      }),
    };
  }

  throw new Error(
    `Unsupported TTS provider spec "${spec}". Expected kokoro[:voice], gemini[:voice], elevenlabs[:voiceId], openai[:voice], or none.`,
  );
}
