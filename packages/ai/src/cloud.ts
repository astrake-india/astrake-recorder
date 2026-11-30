import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { FSceneWordTiming } from "@astrake/recorder-shared";
import WebSocket from "ws";
import {
  LocalIndicRasaTtsProvider,
  LocalKokoroTtsProvider,
  type LocalProviderOptions,
} from "./registry.js";
import type {
  MusicGenerateRequest,
  MusicGenerateResult,
  MusicProvider,
  SynthesizeRequest,
  SynthesizeResult,
  TtsProvider,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
export const EDGE_SEC_MS_GEC_VERSION = "2-155.0.4283.45";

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

export function estimateWordTimings(text: string, totalDurationMs: number): FSceneWordTiming[] {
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

function escapeXmlText(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function resolveAiFfmpegPath(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  return "ffmpeg";
}

async function defaultDecodeAudioToWav(
  audioBytes: Uint8Array,
  ext: string,
  ffmpegPath?: string,
): Promise<Uint8Array> {
  const ffmpeg = resolveAiFfmpegPath(ffmpegPath);
  const stamp = randomUUID();
  const inPath = path.join(os.tmpdir(), `astrake-edge-in-${stamp}.${ext}`);
  const outPath = path.join(os.tmpdir(), `astrake-edge-out-${stamp}.wav`);
  const { readFile, rm, writeFile: writeFs } = await import("node:fs/promises");
  await writeFs(inPath, audioBytes);
  try {
    await execFileAsync(ffmpeg, [
      "-v",
      "error",
      "-y",
      "-i",
      inPath,
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      outPath,
    ]);
    return new Uint8Array(await readFile(outPath));
  } finally {
    await rm(inPath, { force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
  }
}

export function generateEdgeSecMsGecToken(
  nowMs: number = Date.now(),
  trustedClientToken: string = EDGE_TRUSTED_CLIENT_TOKEN,
): string {
  const winEpochSec = 11_644_473_600n;
  const nowSec = BigInt(Math.floor(nowMs / 1000)) + winEpochSec;
  const roundedSec = nowSec - (nowSec % 300n);
  const ticks100ns = roundedSec * 10_000_000n;
  const strToHash = `${ticks100ns.toString()}${trustedClientToken}`;
  return createHash("sha256").update(strToHash, "ascii").digest("hex").toUpperCase();
}

export interface EdgeWebSocketLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  send(data: string | Uint8Array): void;
  close(): void;
}

export interface EdgeTtsOptions {
  readonly defaultVoice?: string;
  readonly defaultRate?: string;
  readonly defaultPitch?: string;
  readonly trustedClientToken?: string;
  readonly secMsGecVersion?: string;
  readonly ffmpegPath?: string;
  readonly timeoutMs?: number;
  readonly wsFactory?: (url: string, headers: Record<string, string>) => EdgeWebSocketLike;
  readonly decodeAudioToWav?: (mp3Bytes: Uint8Array) => Promise<Uint8Array>;
}

function voiceLocaleFromEdgeName(voiceName: string, fallbackLocale: string): string {
  const m = voiceName.match(/^([a-z]{2,3}-[A-Z]{2})-/);
  return m?.[1] ?? (fallbackLocale || "en-IN");
}

function buildEdgeHttpTimestamp(): string {
  return `${new Date().toUTCString().replace("GMT", "GMT+0000 (Coordinated Universal Time)")}`;
}

function parseEdgeBinaryAudio(frame: Buffer): Uint8Array | null {
  if (frame.byteLength < 2) return null;
  const headerLen = frame.readUInt16BE(0);
  const headerStart = 2;
  const bodyStart = headerStart + headerLen;
  if (bodyStart > frame.byteLength) return null;
  const header = frame.subarray(headerStart, bodyStart).toString("utf8");
  if (!header.includes("Path:audio")) return null;
  return new Uint8Array(frame.subarray(bodyStart));
}

function parseEdgeTextMessage(raw: string): {
  isTurnEnd: boolean;
  wordBoundaries: FSceneWordTiming[];
} {
  const sepIdx = raw.indexOf("\r\n\r\n");
  const header = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const body = sepIdx === -1 ? "" : raw.slice(sepIdx + 4);
  if (header.includes("Path:turn.end")) {
    return { isTurnEnd: true, wordBoundaries: [] };
  }
  const wordBoundaries: FSceneWordTiming[] = [];
  if (header.includes("Path:audio.metadata") && body.trim().length > 0) {
    try {
      const parsed = JSON.parse(body) as {
        Metadata?: Array<{
          Type?: string;
          Data?: {
            Offset?: number;
            Duration?: number;
            text?: { Text?: string };
          };
        }>;
      };
      for (const item of parsed.Metadata ?? []) {
        if (item.Type !== "WordBoundary") continue;
        const word = item.Data?.text?.Text?.trim();
        const offsetTicks = Number(item.Data?.Offset ?? 0);
        const durTicks = Number(item.Data?.Duration ?? 0);
        if (!word) continue;
        const startMs = Math.round((offsetTicks / 10_000) * 100) / 100;
        const endMs = Math.round(((offsetTicks + durTicks) / 10_000) * 100) / 100;
        wordBoundaries.push({ word, startMs, endMs, confidence: 0.96 });
      }
    } catch {
      // Ignore malformed metadata frames
    }
  }
  return { isTurnEnd: false, wordBoundaries };
}

/**
 * Free online, best-effort Microsoft Edge Read Aloud Neural TTS provider supporting Indian
 * (`en-IN`, `bn-IN`, `hi-IN`, `ta-IN`, `te-IN`, etc.) and global locales across Win/Linux/macOS.
 * Requires internet access; relies on Microsoft's public Read Aloud WebSocket endpoint.
 */
export class EdgeTtsProvider implements TtsProvider {
  public readonly id = "edge-tts";
  public readonly name = "Microsoft Edge Read Aloud Neural TTS (Free Online, Best-Effort)";
  public readonly isLocal = false;
  public readonly supportedLocales = CLOUD_TTS_SUPPORTED_LOCALES;

  private readonly defaultVoice: string;
  private readonly defaultRate: string;
  private readonly defaultPitch: string;
  private readonly trustedClientToken: string;
  private readonly secMsGecVersion: string;
  private readonly ffmpegPath?: string;
  private readonly timeoutMs: number;
  private readonly wsFactory?: EdgeTtsOptions["wsFactory"];
  private readonly decodeAudioToWav?: EdgeTtsOptions["decodeAudioToWav"];

  constructor(options: EdgeTtsOptions = {}) {
    this.defaultVoice = options.defaultVoice ?? "en-IN-PrabhatNeural";
    this.defaultRate = options.defaultRate ?? "+0%";
    this.defaultPitch = options.defaultPitch ?? "+0Hz";
    this.trustedClientToken = options.trustedClientToken ?? EDGE_TRUSTED_CLIENT_TOKEN;
    this.secMsGecVersion = options.secMsGecVersion ?? EDGE_SEC_MS_GEC_VERSION;
    this.ffmpegPath = options.ffmpegPath;
    this.timeoutMs = options.timeoutMs ?? 25_000;
    this.wsFactory = options.wsFactory;
    this.decodeAudioToWav = options.decodeAudioToWav;
  }

  public async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const trimmed = request.text.trim();
    if (!trimmed) {
      throw new Error("EdgeTtsProvider.synthesize requires non-empty text.");
    }

    const voice = request.voice ?? this.defaultVoice;
    const rate =
      request.params?.rate ??
      (request.speed && request.speed !== 1
        ? `${request.speed >= 1 ? "+" : ""}${Math.round((request.speed - 1) * 100)}%`
        : this.defaultRate);
    const pitch = request.params?.pitch ?? this.defaultPitch;
    const lang = voiceLocaleFromEdgeName(voice, request.locale);

    const connectionId = randomUUID().replaceAll("-", "");
    const gec = generateEdgeSecMsGecToken(Date.now(), this.trustedClientToken);
    const wssUrl = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${encodeURIComponent(this.trustedClientToken)}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${encodeURIComponent(this.secMsGecVersion)}&ConnectionId=${connectionId}`;
    const headers: Record<string, string> = {
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "Accept-Encoding": "gzip, deflate, br",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0",
    };

    const mp3Chunks: Uint8Array[] = [];
    const wordBoundaries: FSceneWordTiming[] = [];

    await new Promise<void>((resolveWs, rejectWs) => {
      const ws: EdgeWebSocketLike = this.wsFactory
        ? this.wsFactory(wssUrl, headers)
        : (new WebSocket(wssUrl, { headers }) as unknown as EdgeWebSocketLike);

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // Ignore close errors
        }
        rejectWs(new Error(`Edge TTS WebSocket timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // Ignore close errors
        }
        if (err) rejectWs(err);
        else resolveWs();
      };

      ws.on("error", (err: unknown) => {
        finish(
          new Error(
            `Edge TTS WebSocket error (online best-effort endpoint): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      });

      ws.on("open", () => {
        const ts = buildEdgeHttpTimestamp();
        const configPayload = JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: {
                  sentenceBoundaryEnabled: "false",
                  wordBoundaryEnabled: "true",
                },
                outputFormat: "audio-24khz-96kbitrate-mono-mp3",
              },
            },
          },
        });
        const configMsg = `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${configPayload}`;
        ws.send(configMsg);

        const reqId = randomUUID().replaceAll("-", "");
        const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${escapeXmlText(lang)}'><voice name='${escapeXmlText(voice)}'><prosody pitch='${escapeXmlText(pitch)}' rate='${escapeXmlText(rate)}'>${escapeXmlText(trimmed)}</prosody></voice></speak>`;
        const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${ssml}`;
        ws.send(ssmlMsg);
      });

      ws.on("message", (data: unknown, isBinary?: unknown) => {
        const binaryFlag = typeof isBinary === "boolean" ? isBinary : Buffer.isBuffer(data);
        if (binaryFlag && Buffer.isBuffer(data)) {
          const audioPart = parseEdgeBinaryAudio(data);
          if (audioPart && audioPart.byteLength > 0) {
            mp3Chunks.push(audioPart);
          }
          return;
        }
        const textMsg = Buffer.isBuffer(data) ? data.toString("utf8") : String(data ?? "");
        const parsed = parseEdgeTextMessage(textMsg);
        if (parsed.wordBoundaries.length > 0) {
          wordBoundaries.push(...parsed.wordBoundaries);
        }
        if (parsed.isTurnEnd) {
          finish();
        }
      });

      ws.on("close", () => {
        if (!settled) {
          if (mp3Chunks.length > 0) finish();
          else finish(new Error("Edge TTS closed before audio stream completed."));
        }
      });
    });

    const totalLen = mp3Chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (totalLen === 0) {
      throw new Error(`Edge TTS returned empty audio for voice "${voice}".`);
    }
    const mp3Bytes = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of mp3Chunks) {
      mp3Bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const wavBytes = this.decodeAudioToWav
      ? await this.decodeAudioToWav(mp3Bytes)
      : await defaultDecodeAudioToWav(mp3Bytes, "mp3", this.ffmpegPath);
    const info = inspectWavHeader(wavBytes);
    const durationMs =
      info.durationMs > 0
        ? info.durationMs
        : (wordBoundaries.at(-1)?.endMs ?? estimateWordTimings(trimmed, 0).at(-1)?.endMs ?? 500);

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
      wordTimings:
        wordBoundaries.length > 0 ? wordBoundaries : estimateWordTimings(trimmed, durationMs),
      backend: "cloud",
    };
  }
}

export type TtsProviderFactory = (ctx: {
  readonly providerKey: string;
  readonly voice?: string;
  readonly params: Record<string, string>;
  readonly options: ResolveTtsProviderOptions;
}) => TtsProvider;

const customTtsProviders = new Map<string, TtsProvider | TtsProviderFactory>();

export function registerTtsProvider(
  key: string,
  providerOrFactory: TtsProvider | TtsProviderFactory,
): void {
  const norm = key.trim().toLowerCase();
  if (!norm) {
    throw new Error("registerTtsProvider requires a non-empty provider key.");
  }
  customTtsProviders.set(norm, providerOrFactory);
}

export function unregisterTtsProvider(key: string): boolean {
  return customTtsProviders.delete(key.trim().toLowerCase());
}

export function listRegisteredTtsProviders(): string[] {
  return [...customTtsProviders.keys()];
}

function safeDecodeParam(raw: string): string {
  const trimmed = raw.trim();
  if (!/%[0-9A-Fa-f]{2}/.test(trimmed)) {
    return trimmed;
  }
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function parseTtsProviderSpec(spec: string): {
  readonly head: string;
  readonly voice?: string;
  readonly params: Record<string, string>;
} {
  const trimmed = spec.trim();
  const qIdx = trimmed.indexOf("?");
  const core = qIdx === -1 ? trimmed : trimmed.slice(0, qIdx).trim();
  const queryStr = qIdx === -1 ? "" : trimmed.slice(qIdx + 1).trim();

  const params: Record<string, string> = {};
  if (queryStr) {
    for (const pair of queryStr.split("&")) {
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) {
        params[safeDecodeParam(pair)] = "true";
      } else {
        const k = safeDecodeParam(pair.slice(0, eqIdx));
        const v = safeDecodeParam(pair.slice(eqIdx + 1));
        if (k) params[k] = v;
      }
    }
  }

  const colonIdx = core.indexOf(":");
  const head = (colonIdx === -1 ? core : core.slice(0, colonIdx)).trim().toLowerCase();
  const voice = colonIdx === -1 ? undefined : core.slice(colonIdx + 1).trim() || undefined;
  return { head, voice, params };
}

export interface ResolveTtsProviderOptions extends LocalProviderOptions {
  readonly fetchImpl?: FetchLike;
  readonly geminiApiKey?: string;
  readonly elevenLabsApiKey?: string;
  readonly openAiApiKey?: string;
  readonly ffmpegPath?: string;
  readonly ttsProviders?: Record<string, TtsProvider | TtsProviderFactory>;
}

export interface ResolvedTtsProvider {
  readonly kind:
    | "none"
    | "kokoro"
    | "indic"
    | "edge"
    | "gemini"
    | "elevenlabs"
    | "openai"
    | "custom";
  readonly voice?: string;
  readonly params: Record<string, string>;
  readonly provider: TtsProvider | null;
}

export function resolveTtsProvider(
  spec = "kokoro:af_heart",
  options: ResolveTtsProviderOptions = {},
): ResolvedTtsProvider {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "off") {
    return { kind: "none", params: {}, provider: null };
  }
  const { head, voice: tail, params } = parseTtsProviderSpec(trimmed);

  // Check scoped options.ttsProviders first, then global registerTtsProvider() map
  let customMatch: TtsProvider | TtsProviderFactory | undefined;
  if (options.ttsProviders) {
    for (const [k, v] of Object.entries(options.ttsProviders)) {
      if (k.trim().toLowerCase() === head) {
        customMatch = v;
        break;
      }
    }
  }
  if (!customMatch) {
    customMatch = customTtsProviders.get(head);
  }
  if (customMatch) {
    const instance =
      typeof customMatch === "function"
        ? customMatch({ providerKey: head, voice: tail, params, options })
        : customMatch;
    return { kind: "custom", voice: tail, params, provider: instance };
  }

  if (head === "kokoro" || head === "local") {
    return {
      kind: "kokoro",
      voice: tail ?? "af_heart",
      params,
      provider: new LocalKokoroTtsProvider(options),
    };
  }
  if (head === "indic" || head === "rasa") {
    const sid = tail !== undefined && /^\d+$/.test(tail) ? Number(tail) : Number(params.sid ?? 0);
    const eid = Number(params.emotion ?? params.emotionId ?? 0);
    return {
      kind: "indic",
      voice: tail ?? String(Number.isFinite(sid) ? sid : 0),
      params,
      provider: new LocalIndicRasaTtsProvider({
        ...options,
        speakerId: Number.isFinite(sid) ? sid : 0,
        emotionId: Number.isFinite(eid) ? eid : 0,
      }),
    };
  }
  if (head === "edge" || head === "edge-tts") {
    return {
      kind: "edge",
      voice: tail ?? "en-IN-PrabhatNeural",
      params,
      provider: new EdgeTtsProvider({
        defaultVoice: tail ?? "en-IN-PrabhatNeural",
        defaultRate: params.rate,
        defaultPitch: params.pitch,
        ffmpegPath: options.ffmpegPath,
      }),
    };
  }
  if (head === "gemini") {
    return {
      kind: "gemini",
      voice: tail ?? "Kore",
      params,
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
      params,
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
      params,
      provider: new OpenAiTtsProvider({
        apiKey: options.openAiApiKey,
        defaultVoice: tail ?? "alloy",
        fetchImpl: options.fetchImpl,
      }),
    };
  }

  throw new Error(
    `Unsupported TTS provider spec "${spec}". Expected kokoro[:voice], indic[:speakerId], edge[:voice], gemini[:voice], elevenlabs[:voiceId], openai[:voice], a registered custom provider, or none.`,
  );
}
