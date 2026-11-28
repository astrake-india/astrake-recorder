import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type BrandKit,
  type CaptionStyle,
  type FSceneCaptionSegment,
  FSceneCaptionSegmentSchema,
  type FSceneCaptionTrack,
  FSceneCaptionTrackSchema,
  type FSceneWordTiming,
  parseBrandKit,
} from "@astrake/recorder-shared";

export interface BrandKitKaraokeWord {
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly confidence?: number;
  readonly lineIndex: number;
}

export interface BrandKitCaptionCue {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly lines: string[];
  readonly words: BrandKitKaraokeWord[];
  readonly style: CaptionStyle;
}

export interface WordTimingsPayload {
  readonly schemaVersion: "1.0.0";
  readonly locale: string;
  readonly segments: FSceneCaptionSegment[];
}

export function formatSrtTimestamp(ms: number): string {
  return formatTimestamp(ms, ",");
}

export function formatVttTimestamp(ms: number): string {
  return formatTimestamp(ms, ".");
}

function formatTimestamp(ms: number, msSeparator: "," | "."): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}${msSeparator}${pad3(millis)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

export function emitSrt(segments: readonly FSceneCaptionSegment[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = FSceneCaptionSegmentSchema.parse(segments[i]);
    const start = formatSrtTimestamp(seg.startMs);
    const end = formatSrtTimestamp(Math.max(seg.startMs + 1, seg.endMs));
    blocks.push(`${i + 1}\n${start} --> ${end}\n${seg.text.trim()}`);
  }
  return `${blocks.join("\n\n")}\n`;
}

export function emitVtt(segments: readonly FSceneCaptionSegment[]): string {
  const blocks: string[] = ["WEBVTT"];
  for (const rawSeg of segments) {
    const seg = FSceneCaptionSegmentSchema.parse(rawSeg);
    const start = formatVttTimestamp(seg.startMs);
    const end = formatVttTimestamp(Math.max(seg.startMs + 1, seg.endMs));
    blocks.push(`${start} --> ${end}\n${seg.text.trim()}`);
  }
  return `${blocks.join("\n\n")}\n`;
}

export function emitWordTimingsJson(
  segments: readonly FSceneCaptionSegment[],
  locale: string,
): string {
  const validated = segments.map((s) => FSceneCaptionSegmentSchema.parse(s));
  const payload: WordTimingsPayload = {
    schemaVersion: "1.0.0",
    locale,
    segments: validated,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function buildCaptionSegmentsFromWordTimings(
  words: readonly FSceneWordTiming[],
  options: { maxWordsPerSegment?: number; maxDurationMs?: number; idPrefix?: string } = {},
): FSceneCaptionSegment[] {
  if (words.length === 0) {
    return [];
  }
  const maxWords = Math.max(1, options.maxWordsPerSegment ?? 8);
  const maxDurationMs = Math.max(500, options.maxDurationMs ?? 4000);
  const prefix = options.idPrefix ?? "cap";

  const segments: FSceneCaptionSegment[] = [];
  let bucket: FSceneWordTiming[] = [];

  const flush = () => {
    if (bucket.length === 0) {
      return;
    }
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    segments.push(
      FSceneCaptionSegmentSchema.parse({
        id: `${prefix}-${segments.length + 1}`,
        startMs: first?.startMs ?? 0,
        endMs: last?.endMs ?? 0,
        text: bucket.map((w) => w.word).join(" "),
        words: [...bucket],
      }),
    );
    bucket = [];
  };

  for (const word of words) {
    bucket.push(word);
    const span = word.endMs - (bucket[0]?.startMs ?? word.startMs);
    const endsSentence = /[.!?]$/.test(word.word);
    if (bucket.length >= maxWords || span >= maxDurationMs || endsSentence) {
      flush();
    }
  }
  flush();

  return segments;
}

/**
 * Builds Brand Kit karaoke/pill caption cue tracks respecting `BrandKit.captions`
 * (`style: "pill" | "karaoke" | "subtitle"`, `maxLines`, colors, font settings).
 */
export function buildBrandKitCaptionTrack(
  segments: readonly FSceneCaptionSegment[],
  brandKitInput?: Partial<BrandKit>,
  options: { maxCharsPerLine?: number } = {},
): BrandKitCaptionCue[] {
  const kit = parseBrandKit(brandKitInput ?? {});
  const style = kit.captions;
  if (!style.enabled) {
    return [];
  }

  const maxCharsPerLine = Math.max(12, options.maxCharsPerLine ?? 42);
  const maxLines = style.maxLines;

  return segments.map((rawSeg) => {
    const seg = FSceneCaptionSegmentSchema.parse(rawSeg);
    const sourceWords: FSceneWordTiming[] =
      seg.words && seg.words.length > 0 ? seg.words : synthesizeEvenWords(seg);

    const { lines, positionedWords } = wrapWordsIntoLines(sourceWords, maxCharsPerLine, maxLines);

    return {
      id: seg.id,
      startMs: seg.startMs,
      endMs: seg.endMs,
      lines,
      words: positionedWords,
      style,
    };
  });
}

function synthesizeEvenWords(seg: FSceneCaptionSegment): FSceneWordTiming[] {
  const tokens = seg.text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }
  const span = Math.max(1, seg.endMs - seg.startMs);
  const step = span / tokens.length;
  return tokens.map((word, idx) => ({
    word,
    startMs: Math.round((seg.startMs + idx * step) * 100) / 100,
    endMs: Math.round((seg.startMs + (idx + 1) * step) * 100) / 100,
  }));
}

function wrapWordsIntoLines(
  words: readonly FSceneWordTiming[],
  maxCharsPerLine: number,
  maxLines: number,
): { lines: string[]; positionedWords: BrandKitKaraokeWord[] } {
  const lines: string[] = [""];
  const positionedWords: BrandKitKaraokeWord[] = [];

  for (const w of words) {
    let lineIdx = lines.length - 1;
    const current = lines[lineIdx] ?? "";
    const candidate = current.length === 0 ? w.word : `${current} ${w.word}`;

    if (current.length > 0 && candidate.length > maxCharsPerLine && lines.length < maxLines) {
      lines.push(w.word);
      lineIdx = lines.length - 1;
    } else {
      lines[lineIdx] = candidate;
    }

    positionedWords.push({
      word: w.word,
      startMs: w.startMs,
      endMs: w.endMs,
      confidence: w.confidence,
      lineIndex: lineIdx,
    });
  }

  return { lines, positionedWords };
}

export async function writeCaptionArtifacts(
  captionsDir: string,
  locale: string,
  segments: readonly FSceneCaptionSegment[],
  relativePrefix = "captions",
): Promise<FSceneCaptionTrack> {
  await mkdir(captionsDir, { recursive: true });
  const jsonName = `captions-${locale}.json`;
  const vttName = `captions-${locale}.vtt`;
  const srtName = `captions-${locale}.srt`;

  await Promise.all([
    writeFile(join(captionsDir, jsonName), emitWordTimingsJson(segments, locale), "utf8"),
    writeFile(join(captionsDir, vttName), emitVtt(segments), "utf8"),
    writeFile(join(captionsDir, srtName), emitSrt(segments), "utf8"),
  ]);

  return FSceneCaptionTrackSchema.parse({
    locale,
    jsonPath: `${relativePrefix}/${jsonName}`,
    vttPath: `${relativePrefix}/${vttName}`,
    srtPath: `${relativePrefix}/${srtName}`,
  });
}
