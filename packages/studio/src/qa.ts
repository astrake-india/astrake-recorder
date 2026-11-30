import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { probeEncoders } from "@astrake/recorder-native-bridge";
import { loadStudioProject } from "./script.js";
import { aspectToDimensions } from "./stage-kit.js";
import type { StudioQaCheck, StudioQaReport } from "./types.js";

const execFileAsync = promisify(execFile);

const MOTION_FPS = 2.0;
const MOTION_W = 80;
const MOTION_H = 45;
const MOTION_UPPER_ROWS = 36; // Upper 80% visual area above caption zone
const MOTION_DIFF_THRESHOLD = 0.25;
const MOTION_MAX_FROZEN_INTERVALS = 8; // 8 * 0.5s = 4.0s
const MOTION_DASHBOARD_SPEECH_FROZEN_INTERVALS = 12; // 12 * 0.5s = 6.0s during active speech
const MOTION_MIN_ACTIVE_RATIO = 0.65;
const MOTION_DASHBOARD_MIN_ACTIVE_RATIO = 0.35;
const MOTION_MIN_RATIO_DURATION_SEC = 8.0;

export interface RunStudioQaOptions {
  readonly projectDir: string;
  readonly videoPath?: string;
  readonly expectAudio?: boolean;
  readonly qaProfile?: "cinematic" | "dashboard";
  readonly ffmpegPath?: string;
  readonly stageAuditErrors?: readonly string[];
}

function findLatestRender(projectDir: string): string {
  const rendersDir = path.join(path.resolve(projectDir), "renders");
  if (!fs.existsSync(rendersDir)) {
    throw new Error(`No renders/ directory found in ${projectDir}`);
  }
  const files = fs
    .readdirSync(rendersDir)
    .filter((f) => f.endsWith(".mp4"))
    .map((f) => {
      const full = path.join(rendersDir, f);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  const newest = files[0];
  if (!newest) {
    throw new Error(`No rendered .mp4 found in ${rendersDir}`);
  }
  return newest.full;
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 0;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export interface EvaluateMotionLivelinessOptions {
  readonly profile?: "cinematic" | "dashboard";
  readonly speechIntervals?: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>;
}

function isTimeDuringSpeech(
  tMs: number,
  intervals: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>,
): boolean {
  return intervals.some((iv) => tMs >= iv.startMs && tMs <= iv.endMs);
}

export function evaluateMotionLiveliness(
  diffs: readonly number[],
  durationSec: number,
  options: EvaluateMotionLivelinessOptions = {},
): StudioQaCheck {
  const label = "Motion liveliness";
  const profile = options.profile ?? "cinematic";
  const speechIntervals = options.speechIntervals ?? [];
  if (diffs.length === 0) {
    return {
      id: "motion_liveliness",
      label,
      passed: true,
      detail: `short clip (${durationSec.toFixed(2)}s, <2 sampled frames)`,
    };
  }

  let active = 0;
  let maxSpeechFrozenRun = 0;
  let maxSilentFrozenRun = 0;
  let curSpeechRun = 0;
  let curSilentRun = 0;
  let sumDiff = 0;
  for (let i = 0; i < diffs.length; i++) {
    const d = diffs[i] ?? 0;
    sumDiff += d;
    if (d >= MOTION_DIFF_THRESHOLD) {
      active++;
      curSpeechRun = 0;
      curSilentRun = 0;
    } else {
      const sampleMs = (i + 0.5) * (1000 / MOTION_FPS);
      const speaking = profile === "dashboard" && isTimeDuringSpeech(sampleMs, speechIntervals);
      if (speaking) {
        curSpeechRun++;
        curSilentRun = 0;
        if (curSpeechRun > maxSpeechFrozenRun) maxSpeechFrozenRun = curSpeechRun;
      } else {
        curSilentRun++;
        curSpeechRun = 0;
        if (curSilentRun > maxSilentFrozenRun) maxSilentFrozenRun = curSilentRun;
      }
    }
  }
  const activeRatio = active / diffs.length;
  const meanDiff = sumDiff / diffs.length;
  const maxFrozenRun = Math.max(maxSpeechFrozenRun, maxSilentFrozenRun);
  const maxFrozenSec = maxFrozenRun / MOTION_FPS;
  const noSilentFreeze = maxSilentFrozenRun < MOTION_MAX_FROZEN_INTERVALS;
  const noSpeechFreeze =
    profile === "dashboard"
      ? maxSpeechFrozenRun <= MOTION_DASHBOARD_SPEECH_FROZEN_INTERVALS
      : maxSpeechFrozenRun < MOTION_MAX_FROZEN_INTERVALS;
  const noFrozenStretch = noSilentFreeze && noSpeechFreeze;
  const minActive =
    profile === "dashboard" ? MOTION_DASHBOARD_MIN_ACTIVE_RATIO : MOTION_MIN_ACTIVE_RATIO;
  const enforceRatio = durationSec >= MOTION_MIN_RATIO_DURATION_SEC;
  const ratioOk = enforceRatio ? activeRatio >= minActive : true;
  const passed = noFrozenStretch && ratioOk;

  const limitNote =
    profile === "dashboard" ? "dashboard: <=6.0s speech / <4.0s silent" : "cinematic: <4.0s";
  const detail = enforceRatio
    ? `active=${Math.round(activeRatio * 100)}% (${active}/${diffs.length}, min ${Math.round(minActive * 100)}%), max_frozen=${maxFrozenSec.toFixed(1)}s (${limitNote}), mean_diff=${meanDiff.toFixed(2)}`
    : `active=${Math.round(activeRatio * 100)}% (${active}/${diffs.length}, short <8.0s), max_frozen=${maxFrozenSec.toFixed(1)}s (${limitNote}), mean_diff=${meanDiff.toFixed(2)}`;

  return { id: "motion_liveliness", label, passed, detail };
}

async function execRawGrayFrames(ffmpegPath: string, videoPath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const child = spawn(
      ffmpegPath,
      [
        "-v",
        "error",
        "-i",
        videoPath,
        "-vf",
        `fps=${MOTION_FPS},scale=${MOTION_W}:${MOTION_H}`,
        "-an",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `ffmpeg gray extraction exited with ${code}: ${Buffer.concat(errChunks).toString("utf8")}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

async function exportContactSheet(
  ffmpegPath: string,
  videoPath: string,
  outPath: string,
  durationSec: number,
  tileCols: number,
  tileRows: number,
  tileWidth: number,
  tileHeight: number,
): Promise<boolean> {
  const count = tileCols * tileRows;
  const sampleFps = Math.max(0.25, count / Math.max(0.5, durationSec));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  try {
    await execFileAsync(ffmpegPath, [
      "-v",
      "error",
      "-y",
      "-i",
      videoPath,
      "-vf",
      `fps=${sampleFps.toFixed(4)},scale=${tileWidth}:${tileHeight},tile=${tileCols}x${tileRows}`,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      outPath,
    ]);
    return fs.existsSync(outPath);
  } catch {
    return false;
  }
}

export async function runStudioQa(options: RunStudioQaOptions): Promise<StudioQaReport> {
  const projectDir = path.resolve(options.projectDir);
  const spec = loadStudioProject(projectDir);
  const videoPath = path.resolve(options.videoPath ?? findLatestRender(projectDir));
  const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });

  const ffprobeRes = await execFileAsync(probe.ffprobePath, [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,width,height,r_frame_rate,duration:format=duration",
    "-of",
    "json",
    videoPath,
  ]);
  const info = JSON.parse(ffprobeRes.stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      duration?: string;
    }>;
    format?: { duration?: string };
  };

  const vStream = info.streams?.find((s) => s.codec_type === "video");
  const aStream = info.streams?.find((s) => s.codec_type === "audio");
  const vDur = Number(vStream?.duration ?? info.format?.duration ?? "0");
  const aDur = aStream?.duration ? Number(aStream.duration) : 0;
  const expectedDims = aspectToDimensions(spec.aspect);

  const checks: StudioQaCheck[] = [];

  // 1. Dimensions
  const dimOk = vStream?.width === expectedDims.width && vStream?.height === expectedDims.height;
  checks.push({
    id: "dimensions",
    label: "Dimensions match aspect",
    passed: dimOk,
    detail: `${vStream?.width ?? 0}x${vStream?.height ?? 0} (expected ${expectedDims.width}x${expectedDims.height})`,
  });

  // 2. FPS
  const actualFps = parseFrameRate(vStream?.r_frame_rate);
  const fpsOk = actualFps >= Math.min(24, spec.fps);
  checks.push({
    id: "fps",
    label: "Frame rate",
    passed: fpsOk,
    detail: `${actualFps.toFixed(2)} fps (target ${spec.fps})`,
  });

  // 3. Audio stream presence
  const hasVoiceOrMusic =
    spec.voice.toLowerCase() !== "none" || spec.music.toLowerCase() !== "none" || spec.soundEffects;
  const expectAudio = options.expectAudio ?? hasVoiceOrMusic;
  const audioOk = expectAudio ? Boolean(aStream) : true;
  checks.push({
    id: "audio_stream",
    label: "Audio stream present",
    passed: audioOk,
    detail: aStream ? `AAC/audio present (${aDur.toFixed(2)}s)` : "no audio stream",
  });

  // 4. A/V sync
  const avDiff = aStream ? Math.abs(vDur - aDur) : 0;
  const avSyncOk = !aStream || avDiff <= 0.35;
  checks.push({
    id: "av_sync",
    label: "A/V duration alignment",
    passed: avSyncOk,
    detail: aStream
      ? `video=${vDur.toFixed(2)}s, audio=${aDur.toFixed(2)}s, diff=${avDiff.toFixed(3)}s`
      : "video-only",
  });

  // 5. Duration cap
  const graceSec = 2.0;
  const capOk = vDur > 0 && vDur <= spec.maxDurationSec + graceSec;
  checks.push({
    id: "duration_cap",
    label: "Duration cap",
    passed: capOk,
    detail: `${vDur.toFixed(2)}s <= ${spec.maxDurationSec}s (+${graceSec}s grace)`,
  });

  // 6 & 7. EBU R128 Loudness & True Peak
  let lufs: number | null = null;
  let peak: number | null = null;
  if (aStream) {
    try {
      const ebuRes = await execFileAsync(probe.ffmpegPath, [
        "-i",
        videoPath,
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
      ]);
      const errText = `${ebuRes.stdout ?? ""}\n${ebuRes.stderr ?? ""}`;
      const iMatches = [...errText.matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)];
      const tpMatches = [...errText.matchAll(/Peak:\s+(-?inf|-?[\d.]+)\s+dBFS/gi)];
      const lastI = iMatches.at(-1)?.[1];
      const lastTp = tpMatches.at(-1)?.[1];
      if (lastI) lufs = Number(lastI);
      if (lastTp) peak = lastTp.toLowerCase() === "-inf" ? -100 : Number(lastTp);
    } catch (err) {
      const e = err as { stderr?: string };
      const errText = e.stderr ?? "";
      const iMatches = [...errText.matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)];
      const tpMatches = [...errText.matchAll(/Peak:\s+(-?inf|-?[\d.]+)\s+dBFS/gi)];
      if (iMatches.at(-1)?.[1]) lufs = Number(iMatches.at(-1)?.[1]);
      if (tpMatches.at(-1)?.[1]) {
        const raw = tpMatches.at(-1)?.[1] ?? "0";
        peak = raw.toLowerCase() === "-inf" ? -100 : Number(raw);
      }
    }
  }

  const lufsOk = !aStream || (lufs !== null && lufs >= -17.5 && lufs <= -11.5);
  checks.push({
    id: "loudness_lufs",
    label: "Integrated loudness (LUFS)",
    passed: lufsOk,
    detail: aStream
      ? `${lufs !== null ? lufs.toFixed(2) : "unknown"} LUFS (target -14 LUFS)`
      : "no audio",
  });

  const peakOk = !aStream || (peak !== null && peak <= -0.5);
  checks.push({
    id: "true_peak",
    label: "True peak headroom",
    passed: peakOk,
    detail: aStream
      ? `${peak !== null ? peak.toFixed(2) : "unknown"} dBFS (<= -0.5 dBFS)`
      : "no audio",
  });

  // 8. Black frames check
  let blackSpans: string[] = [];
  try {
    const blackRes = await execFileAsync(probe.ffmpegPath, [
      "-i",
      videoPath,
      "-vf",
      "blackdetect=d=0.15:pix_th=0.05",
      "-an",
      "-f",
      "null",
      "-",
    ]);
    const txt = `${blackRes.stdout ?? ""}\n${blackRes.stderr ?? ""}`;
    blackSpans = [...txt.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map(
      (m) => `${m[1]}s-${m[2]}s`,
    );
  } catch (err) {
    const e = err as { stderr?: string };
    blackSpans = [...(e.stderr ?? "").matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map(
      (m) => `${m[1]}s-${m[2]}s`,
    );
  }
  checks.push({
    id: "black_frames",
    label: "Zero unexpected black frames",
    passed: blackSpans.length === 0,
    detail:
      blackSpans.length === 0 ? "0 black spans detected" : `detected: ${blackSpans.join(", ")}`,
  });

  // Load audio-schedule.json early so motion_liveliness, narration_overlap, tail_hold_ratio,
  // and action_sync_drift share verified timing telemetry.
  const schedulePath = path.join(projectDir, "work", "audio-schedule.json");
  let speechIntervals: Array<{
    id: string;
    speaker?: string;
    anchorKind?: string;
    actionId?: string;
    desiredStartMs?: number;
    driftMs?: number;
    startMs: number;
    endMs: number;
  }> = [];
  let scheduleSpans: Array<{
    id: string;
    isCapture?: boolean;
    startMs: number;
    endMs: number;
    rawDurationMs?: number;
    tailHoldMs?: number;
  }> = [];

  if (fs.existsSync(schedulePath)) {
    try {
      const sched = JSON.parse(fs.readFileSync(schedulePath, "utf8")) as {
        intervals?: typeof speechIntervals;
        spans?: typeof scheduleSpans;
      };
      if (Array.isArray(sched.intervals)) {
        speechIntervals = sched.intervals;
      }
      if (Array.isArray(sched.spans)) {
        scheduleSpans = sched.spans;
      }
    } catch {
      // Fall back to master timeline check below
    }
  } else {
    const timelinePath = path.join(projectDir, "work", "master.fscene", "timeline.json");
    if (fs.existsSync(timelinePath)) {
      try {
        const tl = JSON.parse(fs.readFileSync(timelinePath, "utf8")) as {
          narrationCues?: Array<{
            id: string;
            timestampMs: number;
            endTimestampMs?: number;
          }>;
        };
        if (Array.isArray(tl.narrationCues)) {
          speechIntervals = tl.narrationCues
            .filter((c) => typeof c.endTimestampMs === "number")
            .map((c) => ({
              id: c.id,
              startMs: c.timestampMs,
              endMs: c.endTimestampMs as number,
            }));
        }
      } catch {
        // Ignore corrupt timeline
      }
    }
  }

  // 9. Upper-canvas motion liveliness
  const qaProfile = options.qaProfile ?? spec.qaProfile ?? "cinematic";
  const rawGray = await execRawGrayFrames(probe.ffmpegPath, videoPath);
  const frameBytes = MOTION_W * MOTION_H;
  const nFrames = Math.floor(rawGray.length / frameBytes);
  const upperPixels = MOTION_W * MOTION_UPPER_ROWS;
  const diffs: number[] = [];
  for (let f = 1; f < nFrames; f++) {
    const prevBase = (f - 1) * frameBytes;
    const curBase = f * frameBytes;
    let absSum = 0;
    for (let p = 0; p < upperPixels; p++) {
      const a = rawGray[prevBase + p] ?? 0;
      const b = rawGray[curBase + p] ?? 0;
      absSum += Math.abs(b - a);
    }
    diffs.push(absSum / upperPixels);
  }
  checks.push(evaluateMotionLiveliness(diffs, vDur, { profile: qaProfile, speechIntervals }));

  // 10. Stage DOM / caption-zone / contrast audit
  const auditErrors = [...(options.stageAuditErrors ?? [])];
  const auditPath = path.join(projectDir, "work", "stage-audit.json");
  if (auditErrors.length === 0 && fs.existsSync(auditPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(auditPath, "utf8")) as { errors?: string[] };
      if (Array.isArray(saved.errors)) {
        auditErrors.push(...saved.errors);
      }
    } catch {
      // Ignore corrupt cached audit
    }
  }
  checks.push({
    id: "stage_layout_contrast",
    label: "Stage DOM layout & caption-zone hygiene",
    passed: auditErrors.length === 0,
    detail:
      auditErrors.length === 0
        ? "0 layout/console/caption-zone violations"
        : `${auditErrors.length} violations: ${auditErrors.slice(0, 3).join("; ")}`,
  });

  // 11. Zero overlapping speech turns across all speakers
  const sortedIntervals = [...speechIntervals].sort((a, b) => a.startMs - b.startMs);
  const overlaps: string[] = [];
  for (let i = 1; i < sortedIntervals.length; i++) {
    const prev = sortedIntervals[i - 1];
    const cur = sortedIntervals[i];
    if (prev && cur && cur.startMs < prev.endMs - 1) {
      overlaps.push(
        `${prev.id}(${Math.round(prev.endMs)}ms) > ${cur.id}(${Math.round(cur.startMs)}ms)`,
      );
    }
  }
  checks.push({
    id: "narration_overlap",
    label: "Zero overlapping speech turns",
    passed: overlaps.length === 0,
    detail:
      overlaps.length === 0
        ? `0 overlaps across ${sortedIntervals.length} speech turns`
        : `${overlaps.length} overlaps: ${overlaps.slice(0, 3).join("; ")}`,
  });

  // 12. Tail-hold ratio on capture beats (fail if any beat > 5.0s or large total tail-hold > 15%)
  const captureSpans = scheduleSpans.filter((s) => s.isCapture);
  if (captureSpans.length === 0) {
    checks.push({
      id: "tail_hold_ratio",
      label: "Capture tail-hold ratio",
      passed: true,
      detail: "N/A (no capture beats)",
    });
  } else {
    const totalMs = Math.max(
      1,
      scheduleSpans.reduce((acc, s) => Math.max(acc, s.endMs), vDur * 1000),
    );
    let maxHoldMs = 0;
    let totalHoldMs = 0;
    for (const cs of captureSpans) {
      const h = cs.tailHoldMs ?? 0;
      totalHoldMs += h;
      if (h > maxHoldMs) maxHoldMs = h;
    }
    const ratio = totalHoldMs / totalMs;
    const ok = maxHoldMs <= 5000 && !(totalHoldMs > 5000 && ratio > 0.15);
    checks.push({
      id: "tail_hold_ratio",
      label: "Capture tail-hold ratio",
      passed: ok,
      detail: `max_tail=${(maxHoldMs / 1000).toFixed(2)}s (<=5.00s), total_tail=${(totalHoldMs / 1000).toFixed(2)}s (${(ratio * 100).toFixed(1)}%)`,
    });
  }

  // 13. Action sync drift on @action turns (<= 1.5s)
  const actionTurns = speechIntervals.filter((iv) => iv.anchorKind === "action");
  if (actionTurns.length === 0) {
    checks.push({
      id: "action_sync_drift",
      label: "Action narration sync drift",
      passed: true,
      detail: "N/A (no @action turns)",
    });
  } else {
    let maxDriftMs = 0;
    for (const at of actionTurns) {
      const d =
        typeof at.driftMs === "number"
          ? at.driftMs
          : typeof at.desiredStartMs === "number"
            ? Math.abs(at.startMs - at.desiredStartMs)
            : 0;
      if (d > maxDriftMs) maxDriftMs = d;
    }
    checks.push({
      id: "action_sync_drift",
      label: "Action narration sync drift",
      passed: maxDriftMs <= 1500,
      detail: `max_drift=${(maxDriftMs / 1000).toFixed(2)}s across ${actionTurns.length} @action turn(s) (<=1.50s)`,
    });
  }

  // Export visual inspection sheets
  const qaDir = path.join(projectDir, "work", "qa");
  const cutsDir = path.join(qaDir, "cuts");
  fs.mkdirSync(cutsDir, { recursive: true });
  const tileW = expectedDims.width >= expectedDims.height ? 480 : 270;
  const tileH = expectedDims.width >= expectedDims.height ? 270 : 480;
  const contactPath = path.join(qaDir, "contact.jpg");
  const openingPath = path.join(qaDir, "opening.jpg");

  const hasContact = await exportContactSheet(
    probe.ffmpegPath,
    videoPath,
    contactPath,
    vDur,
    4,
    2,
    tileW,
    tileH,
  );
  const hasOpening = await exportContactSheet(
    probe.ffmpegPath,
    videoPath,
    openingPath,
    Math.min(3, Math.max(0.5, vDur)),
    3,
    1,
    tileW,
    tileH,
  );

  const cutPaths: string[] = [];
  for (let i = 1; i < spec.scenes.length; i++) {
    const sc = spec.scenes[i];
    if (!sc || sc.startSec === null || sc.startSec <= 0.1) continue;
    const cutFile = path.join(cutsDir, `cut-${sc.id}.jpg`);
    try {
      await execFileAsync(probe.ffmpegPath, [
        "-v",
        "error",
        "-y",
        "-ss",
        Math.max(0, sc.startSec - 0.1).toFixed(2),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        `scale=${tileW}:${tileH}`,
        "-q:v",
        "3",
        cutFile,
      ]);
      if (fs.existsSync(cutFile)) cutPaths.push(cutFile);
    } catch {
      // Skip individual cut snapshot failure
    }
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const report: StudioQaReport = {
    videoPath,
    passed: passedCount === checks.length,
    score: `${passedCount}/${checks.length}`,
    checks,
    contactSheetPath: hasContact ? contactPath : undefined,
    openingSheetPath: hasOpening ? openingPath : undefined,
    cutPaths,
    reportMarkdownPath: path.join(qaDir, "report.md"),
    reportJsonPath: path.join(qaDir, "report.json"),
  };

  const mdLines = [
    `# Studio QA Report (${report.score})`,
    "",
    `- Video: \`${videoPath}\``,
    `- Result: **${report.passed ? "PASS" : "FAIL"}**`,
    "",
    "| Check | Status | Detail |",
    "|---|---|---|",
    ...checks.map((c) => `| ${c.label} | ${c.passed ? "PASS" : "FAIL"} | ${c.detail} |`),
    "",
  ];
  fs.writeFileSync(report.reportMarkdownPath, mdLines.join("\n"), "utf8");
  fs.writeFileSync(report.reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  return report;
}
