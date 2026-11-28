import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  FSCENE_SCHEMA_VERSION,
  type FSceneActionEvent,
  type FSceneDomSnapshot,
  type FSceneFrameEntry,
  PRODUCT_VERSION,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import { strFromU8, unzipSync } from "fflate";
import { detectImageInfo } from "./image-info.js";
import { parsePlaywrightTraceEntries } from "./trace-parser.js";
import {
  buildTimelineCompressionPlan,
  synthesizeCursorTrajectory,
  synthesizeKeystrokesFromActions,
} from "./trajectory.js";
import type { PlaywrightTraceImportOptions, PlaywrightTraceImportResult } from "./types.js";

function extensionForFormat(format: FSceneFrameEntry["format"]): string {
  return format === "jpeg" ? "jpg" : format;
}

/**
 * Unzips a Playwright `trace.zip`, collapses dead CI wait gaps (`4x-8x` configurable speedup),
 * synthesizes 60Hz smoothstep cursor trajectories, and writes a Zod-validated `.fscene` v1 bundle.
 */
export async function fromPlaywrightTrace(
  traceZipPath: string,
  outputDir: string,
  opts: PlaywrightTraceImportOptions = {},
): Promise<PlaywrightTraceImportResult> {
  const zipBytes = await fs.readFile(traceZipPath);
  const entries = unzipSync(zipBytes);

  const entryPaths = Object.keys(entries).sort();
  const traceTexts: string[] = [];
  for (const entryPath of entryPaths) {
    if (/(?:^|\/)[^/]*\.trace$/i.test(entryPath)) {
      const data = entries[entryPath];
      if (data) {
        traceTexts.push(strFromU8(data));
      }
    }
  }

  if (traceTexts.length === 0) {
    throw new Error(`No Playwright .trace NDJSON entries found in "${traceZipPath}"`);
  }

  const parsed = parsePlaywrightTraceEntries({
    ndjsonTexts: traceTexts,
    resourcePaths: entryPaths,
    defaultViewport: opts.defaultViewport,
  });

  const rawMaxFrameTs =
    parsed.frames.length > 0 ? Math.max(...parsed.frames.map((f) => f.timestampMs)) : 0;
  const rawMaxActionTs =
    parsed.actions.length > 0 ? Math.max(...parsed.actions.map((a) => a.endMs)) : 0;
  const originalDurationMs = Math.max(
    parsed.maxTimestampMs - parsed.minTimestampMs,
    rawMaxFrameTs,
    rawMaxActionTs,
  );

  const compression = buildTimelineCompressionPlan(
    parsed.actions.map((a) => ({ startMs: a.startMs, endMs: a.endMs })),
    originalDurationMs,
    {
      idleThresholdMs: opts.idleThresholdMs,
      deadGapSpeedup: opts.deadGapSpeedup,
      minCollapsedGapMs: opts.minCollapsedGapMs,
    },
  );

  const nominalFps = opts.nominalFps ?? 60;
  const computeSha256 = opts.computeSha256 !== false;

  const actionEvents: FSceneActionEvent[] = parsed.actions.map((a) => ({
    id: a.id,
    timestampMs: compression.remap(a.startMs),
    endTimestampMs: Math.max(compression.remap(a.startMs), compression.remap(a.endMs)),
    type: a.type,
    ...(a.selector ? { selector: a.selector } : {}),
    ...(a.label ? { label: a.label } : {}),
    ...(a.value !== undefined ? { value: a.value } : {}),
    ...(a.key ? { key: a.key } : {}),
    ...(a.url ? { url: a.url } : {}),
    ...(a.rect ? { rect: a.rect } : {}),
    ...(a.a11y ? { a11y: a.a11y } : {}),
    ...(a.metadata ? { metadata: a.metadata } : {}),
  }));

  const domRects: FSceneDomSnapshot[] = actionEvents
    .filter((a): a is FSceneActionEvent & { rect: NonNullable<FSceneActionEvent["rect"]> } =>
      Boolean(a.rect),
    )
    .map((a) => ({
      timestampMs: a.timestampMs,
      ...(a.selector ? { selector: a.selector } : {}),
      rect: a.rect,
      ...(a.a11y ? { a11y: a.a11y } : {}),
    }));

  const framesDir = path.join(outputDir, "frames");
  await fs.mkdir(framesDir, { recursive: true });

  const frameEntries: FSceneFrameEntry[] = [];
  let lastFrameTsMs = -1;

  for (let i = 0; i < parsed.frames.length; i++) {
    const srcFrame = parsed.frames[i];
    if (!srcFrame) continue;
    const rawBytes = entries[srcFrame.resourcePath];
    if (!rawBytes || rawBytes.byteLength === 0) continue;

    const detected = detectImageInfo(
      rawBytes,
      {
        width: srcFrame.width ?? parsed.viewport.width,
        height: srcFrame.height ?? parsed.viewport.height,
      },
      srcFrame.resourcePath,
    );

    const mappedTs = i === 0 ? 0 : compression.remap(srcFrame.timestampMs);
    const monotonicTs = i === 0 ? 0 : Math.max(lastFrameTsMs + 1, mappedTs);
    lastFrameTsMs = monotonicTs;

    const ext = extensionForFormat(detected.format);
    const fileName = `frame-${String(frameEntries.length).padStart(6, "0")}.${ext}`;
    const relPath = `frames/${fileName}`;
    await fs.writeFile(path.join(framesDir, fileName), rawBytes);

    frameEntries.push({
      index: frameEntries.length,
      timestampMs: monotonicTs,
      path: relPath,
      format: detected.format,
      width: detected.width,
      height: detected.height,
      byteSize: rawBytes.byteLength,
      ...(computeSha256 ? { sha256: createHash("sha256").update(rawBytes).digest("hex") } : {}),
      monotonicSeq: frameEntries.length,
    });
  }

  const finalDurationMs = Math.max(
    compression.compressedDurationMs,
    lastFrameTsMs > 0 ? lastFrameTsMs + 40 : 0,
    actionEvents.length > 0
      ? Math.max(...actionEvents.map((a) => a.endTimestampMs ?? a.timestampMs)) + 120
      : 0,
  );

  const pointerSamples = synthesizeCursorTrajectory({
    actions: actionEvents,
    viewport: parsed.viewport,
    durationMs: finalDurationMs,
    nominalFps,
  });

  const keystrokes = synthesizeKeystrokesFromActions(actionEvents);

  const sessionId =
    opts.sessionId ??
    `trace_${path.basename(traceZipPath, path.extname(traceZipPath)).replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  const manifest = parseFSceneManifest({
    schemaVersion: FSCENE_SCHEMA_VERSION,
    producerVersion: PRODUCT_VERSION,
    sessionId,
    createdAt: new Date().toISOString(),
    target: {
      kind: "trace-zip",
      title:
        opts.title ?? parsed.title ?? `Imported Playwright Trace (${path.basename(traceZipPath)})`,
      ...((opts.url ?? parsed.url) ? { url: opts.url ?? parsed.url } : {}),
      ...(parsed.platform ? { platform: parsed.platform } : {}),
      ...(parsed.userAgent ? { userAgent: parsed.userAgent } : {}),
    },
    viewport: parsed.viewport,
    durationMs: finalDurationMs,
    nominalFps,
    frames: frameEntries,
    tracks: {
      timeline: "timeline.json",
      audio: [],
      captions: [],
    },
    captureStats: {
      receivedFrames: parsed.frames.length,
      emittedFrames: frameEntries.length,
      reorderedFrames: 0,
      droppedOutOfOrderFrames: 0,
    },
  });

  const timeline = parseFSceneTimeline({
    schemaVersion: FSCENE_SCHEMA_VERSION,
    pointerSamples,
    actionEvents,
    keystrokes,
    domRects,
    narrationCues: [],
    captions: {},
  });

  const manifestPath = path.join(outputDir, "manifest.json");
  const timelinePath = path.join(outputDir, "timeline.json");

  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await fs.writeFile(timelinePath, JSON.stringify(timeline, null, 2));

  return {
    bundleDir: outputDir,
    manifestPath,
    timelinePath,
    manifest,
    timeline,
    stats: {
      originalDurationMs: compression.originalDurationMs,
      compressedDurationMs: finalDurationMs,
      collapsedGapCount: compression.collapsedGapCount,
      importedActions: actionEvents.length,
      importedFrames: frameEntries.length,
      synthesizedPointerSamples: pointerSamples.length,
    },
  };
}
