import fs from "node:fs";
import path from "node:path";
import { ModelManager } from "@astrake/recorder-ai";
import {
  type StopWebRecordingResult,
  type WebRecorderAction,
  createBrowserWorkerClient,
  recordWebSession,
} from "@astrake/recorder-capture-web";
import {
  type ScormStandard,
  type SopMarkdownFlavor,
  type VideoSuiteVariant,
  emitInteractiveEmbed,
  emitScormPackage,
  emitSopGuide,
  emitVideoSuite,
} from "@astrake/recorder-emitters";
import { collectDoctorReport, startMcpStdioServer } from "@astrake/recorder-mcp";
import {
  type MultiAspectOutputSpec,
  type OutputFormat,
  type RenderAspect,
  renderMultiAspect,
  renderScene,
} from "@astrake/recorder-native-bridge";
import { type BrandKit, DEFAULT_BRAND_KIT, PRODUCT_VERSION } from "@astrake/recorder-shared";
import {
  type StudioAspect,
  type StudioMode,
  ackReviewFeedback,
  generatePublishPack,
  ingestMediaClip,
  ingestMediaImage,
  pollReviewFeedback,
  previewStudioProject,
  renderStudioProject,
  runStudioQa,
  scaffoldStudioProject,
  startReviewServer,
} from "@astrake/recorder-studio";
import { fromPlaywrightTrace } from "@astrake/recorder-trace-importer";

export const CLI_VERSION = PRODUCT_VERSION;

export interface CliIo {
  stdout: { write: (chunk: string) => unknown };
  stderr: { write: (chunk: string) => unknown };
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean | string[]>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean | string[]>();

  const setFlag = (key: string, val: string | boolean) => {
    const prev = flags.get(key);
    if (prev === undefined) {
      flags.set(key, val);
    } else if (typeof val === "string") {
      if (Array.isArray(prev)) {
        prev.push(val);
      } else if (typeof prev === "string") {
        flags.set(key, [prev, val]);
      } else {
        flags.set(key, val);
      }
    } else {
      flags.set(key, val);
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        setFlag(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          setFlag(key, next);
          i++;
        } else {
          setFlag(key, true);
        }
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (const ch of arg.slice(1)) {
        if (ch === "V") setFlag("version", true);
        else if (ch === "h") setFlag("help", true);
        else setFlag(ch, true);
      }
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags.get(key);
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[v.length - 1];
  return undefined;
}

function getStringListFlag(flags: ParsedArgs["flags"], key: string): string[] {
  const v = flags.get(key);
  if (typeof v === "string") {
    return v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(v)) {
    return v
      .flatMap((item) => item.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function getBoolFlag(flags: ParsedArgs["flags"], key: string): boolean {
  return flags.get(key) === true || flags.get(key) === "true";
}

function getNumberFlag(flags: ParsedArgs["flags"], key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric value for --${key}: "${raw}"`);
  }
  return n;
}

export function formatCliUsage(): string {
  return [
    `astrake-recorder v${PRODUCT_VERSION}`,
    "",
    "Usage:",
    "  astrake-recorder <command> [options]",
    "",
    "Commands:",
    "  record <url>                     Capture a web page into an .fscene v1 bundle",
    "  render <sceneDir>                Render .fscene v1 into MP4/GIF/WebP via native compositor",
    "  trace <traceZip>                 Import Playwright trace.zip into an .fscene v1 bundle",
    "  emit <sceneDir>                  Emit SOP guides, interactive HTML, SCORM zip, or Video Suite",
    "  studio <init|preview|render|publish-pack> ... Multi-dimensional studio & publishing pack",
    "  media <image|clip> <src> <out>   Normalize images/clips with attribution tracking",
    "  qa <projectDir> [videoPath]      Run 13-check automated QA gate & export contact sheets",
    "  review <projectDir> [videoPath]  Start frame-pinned browser review UI (--poll / --ack)",
    "  models <action> [ids]            Manage local ONNX models (pull | verify | list | clean)",
    "  mcp                              Start the stdio MCP server (astrake-recorder)",
    "  doctor                           Inspect native .node addon, encoders, and capabilities",
    "",
    "Global Options:",
    "  -V, --version           Print product version",
    "  -h, --help              Print help",
    "  --json                  Emit structured JSON output",
    "",
  ].join("\n");
}

function writeOut(io: CliIo, text: string): void {
  io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function writeErr(io: CliIo, text: string): void {
  io.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
}

function shouldUseNodeBrowserWorker(): boolean {
  const versions = process.versions as Record<string, string | undefined>;
  return typeof versions.bun === "string" && process.platform === "win32";
}

async function handleDoctor(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const report = await collectDoctorReport({
    modelsDir: getStringFlag(parsed.flags, "models-dir"),
    ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
  });

  if (getBoolFlag(parsed.flags, "json")) {
    writeOut(io, JSON.stringify(report, null, 2));
    return report.nativeAddon.available ? 0 : 1;
  }

  const lines = [
    `astrake-recorder v${report.productVersion} (${report.runtime.engine} ${report.runtime.version}, ${report.runtime.platform}/${report.runtime.arch})`,
    `Native addon: ${report.nativeAddon.available ? `OK v${report.nativeAddon.version} (${report.nativeAddon.binaryPath})` : `MISSING (${report.nativeAddon.error})`}`,
    `Encoders:     H.264=${report.encoders?.selectedH264 ?? "none"}, AV1=${report.encoders?.selectedAv1 ?? "none"}, GIF=${Boolean(report.encoders?.supportsGif)}, WebP=${Boolean(report.encoders?.supportsWebp)}`,
    `Playwright:   ${report.playwright.available ? `OK (${report.playwright.executablePath ?? "default"})` : `NOT FOUND (${report.playwright.error ?? "missing"})`}`,
    `Desktop:      OS capture=${report.desktop.osWindowCaptureBackend}, Electron=${report.desktop.electron.available}, TauriDriver=${report.desktop.tauriDriver.available}`,
    `Mobile:       ADB=${report.mobile.adb.available}, scrcpy=${report.mobile.scrcpyServer.available}, simctl=${report.mobile.xcrunSimctl.available}`,
    `Models (${report.models.modelsDir}): ${report.models.packs.map((p) => `${p.id}:${p.verified ? "verified" : p.installed ? "unverified" : "not-installed"}`).join(", ")}`,
  ];
  writeOut(io, lines.join("\n"));
  return report.nativeAddon.available ? 0 : 1;
}

async function handleRecord(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const url = parsed.positionals[1];
  if (!url) {
    throw new Error(
      "record requires <url>. Example: astrake-recorder record http://127.0.0.1:3000",
    );
  }

  const outDir = path.resolve(getStringFlag(parsed.flags, "out") ?? "./recordings");
  const preset = (getStringFlag(parsed.flags, "preset") ?? "desktop") as "desktop" | "mobile";
  const uiPreset = (getStringFlag(parsed.flags, "ui-preset") ?? "generic-web") as
    | "generic-web"
    | "reka-ui"
    | "ionic-vue";
  const theme = (getStringFlag(parsed.flags, "theme") ?? "dark") as "dark" | "light";
  const width = getNumberFlag(parsed.flags, "width");
  const height = getNumberFlag(parsed.flags, "height");
  const fps = getNumberFlag(parsed.flags, "fps") ?? 60;
  const filename = getStringFlag(parsed.flags, "filename");
  const strict = !getBoolFlag(parsed.flags, "no-strict");
  const allowSse = getBoolFlag(parsed.flags, "allow-sse");
  const headless = !getBoolFlag(parsed.flags, "headed");

  let actions: WebRecorderAction[] = [];
  const actionsFile = getStringFlag(parsed.flags, "actions");
  if (actionsFile) {
    const rawActions = JSON.parse(fs.readFileSync(path.resolve(actionsFile), "utf8")) as unknown;
    if (!Array.isArray(rawActions)) {
      throw new Error(`Expected JSON array in --actions file "${actionsFile}".`);
    }
    actions = rawActions as WebRecorderAction[];
  }

  const startOptions = {
    url,
    outputDir: outDir,
    preset,
    uiPreset,
    theme,
    width,
    height,
    fps,
    filename,
    strict,
    allowSse,
    headless,
  };

  let stopped: StopWebRecordingResult;
  if (shouldUseNodeBrowserWorker()) {
    const worker = await createBrowserWorkerClient({
      headless,
      deviceScaleFactor: preset === "mobile" ? 2 : 1,
    });
    try {
      const started = await worker.startRecording(startOptions);
      if (actions.length > 0) {
        await worker.interact(started.sessionId, actions);
      }
      stopped = await worker.stopRecording(started.sessionId);
    } finally {
      await worker.close().catch(() => {});
    }
  } else {
    stopped = await recordWebSession(startOptions, actions);
  }

  if (getBoolFlag(parsed.flags, "json")) {
    writeOut(io, JSON.stringify(stopped, null, 2));
  } else {
    writeOut(
      io,
      `Recorded ${stopped.captureStats.emittedFrames} frames -> ${stopped.bundleDir} (${stopped.manifest.durationMs}ms)`,
    );
  }
  return 0;
}

async function handleRender(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const sceneDirArg = parsed.positionals[1];
  if (!sceneDirArg) {
    throw new Error("render requires <sceneDir>.");
  }
  const sceneDir = path.resolve(sceneDirArg);
  const aspects = getStringListFlag(parsed.flags, "aspect");
  const format = (getStringFlag(parsed.flags, "format") ?? "mp4-auto") as OutputFormat;
  const fps = getNumberFlag(parsed.flags, "fps") ?? 30;
  const width = getNumberFlag(parsed.flags, "width");
  const height = getNumberFlag(parsed.flags, "height");
  const audioPath = getStringFlag(parsed.flags, "audio");
  const captionLocale = getStringFlag(parsed.flags, "locale");
  const preferredEncoder = getStringFlag(parsed.flags, "encoder");
  const ffmpegPath = getStringFlag(parsed.flags, "ffmpeg");
  const enableCameraZoom = !getBoolFlag(parsed.flags, "no-zoom");
  const verify = !getBoolFlag(parsed.flags, "no-verify");

  let brandKit: Partial<BrandKit> = DEFAULT_BRAND_KIT;
  const brandKitPath = getStringFlag(parsed.flags, "brand-kit");
  if (brandKitPath) {
    brandKit = JSON.parse(fs.readFileSync(path.resolve(brandKitPath), "utf8")) as Partial<BrandKit>;
  }

  if (aspects.length > 1) {
    const outDir = path.resolve(getStringFlag(parsed.flags, "out") ?? path.dirname(sceneDir));
    fs.mkdirSync(outDir, { recursive: true });
    const ext = format === "gif" ? "gif" : format === "webp" ? "webp" : "mp4";
    const outputs: MultiAspectOutputSpec[] = aspects.map((aspect) => ({
      aspect: aspect as RenderAspect,
      outputPath: path.join(outDir, `studio-${aspect.replace(/[^a-zA-Z0-9]+/g, "x")}.${ext}`),
      format,
      ...(audioPath ? { audioPath: path.resolve(audioPath) } : {}),
    }));
    const multi = await renderMultiAspect({
      sceneDir,
      outputs,
      fps,
      brandKit,
      enableCameraZoom,
      captionLocale,
      ffmpegPath,
      preferredEncoder,
      verify,
      audioPath: audioPath ? path.resolve(audioPath) : undefined,
    });
    if (getBoolFlag(parsed.flags, "json")) {
      writeOut(io, JSON.stringify(multi, null, 2));
    } else {
      for (const r of multi.results) {
        writeOut(io, `Rendered ${r.aspect} -> ${r.outputPath} (${r.encoderUsed})`);
      }
    }
    return 0;
  }

  const aspect = (aspects[0] ?? "16:9") as RenderAspect;
  const ext = format === "gif" ? "gif" : format === "webp" ? "webp" : "mp4";
  const outputPath = path.resolve(
    getStringFlag(parsed.flags, "out") ?? `${sceneDir.replace(/\.fscene$/i, "")}.${ext}`,
  );
  const res = await renderScene({
    sceneDir,
    outputPath,
    aspect,
    width,
    height,
    format,
    fps,
    brandKit,
    enableCameraZoom,
    captionLocale,
    ffmpegPath,
    preferredEncoder,
    verify,
    audioPath: audioPath ? path.resolve(audioPath) : undefined,
  });

  if (getBoolFlag(parsed.flags, "json")) {
    writeOut(io, JSON.stringify(res, null, 2));
  } else {
    writeOut(io, `Rendered ${res.width}x${res.height} -> ${res.outputPath} (${res.encoderUsed})`);
  }
  return 0;
}

async function handleTrace(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const traceZip = parsed.positionals[1];
  if (!traceZip) {
    throw new Error("trace requires <traceZip>.");
  }
  const resolvedZip = path.resolve(traceZip);
  const outDir = path.resolve(
    getStringFlag(parsed.flags, "out") ?? `${resolvedZip.replace(/\.zip$/i, "")}.fscene`,
  );

  const imported = await fromPlaywrightTrace(resolvedZip, outDir, {
    sessionId: getStringFlag(parsed.flags, "session-id"),
    title: getStringFlag(parsed.flags, "title"),
    url: getStringFlag(parsed.flags, "url"),
    nominalFps: getNumberFlag(parsed.flags, "fps"),
    idleThresholdMs: getNumberFlag(parsed.flags, "idle-ms"),
    deadGapSpeedup: getNumberFlag(parsed.flags, "speedup"),
    computeSha256: !getBoolFlag(parsed.flags, "no-sha256"),
  });

  if (getBoolFlag(parsed.flags, "json")) {
    writeOut(io, JSON.stringify(imported, null, 2));
  } else {
    writeOut(
      io,
      `Imported ${imported.stats.importedFrames} frames & ${imported.stats.importedActions} actions -> ${imported.bundleDir}`,
    );
  }
  return 0;
}

async function handleEmit(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const sceneDirArg = parsed.positionals[1];
  if (!sceneDirArg) {
    throw new Error("emit requires <sceneDir>.");
  }
  const sceneDir = path.resolve(sceneDirArg);
  const outDir = path.resolve(
    getStringFlag(parsed.flags, "out") ?? path.join(path.dirname(sceneDir), "artifacts"),
  );
  const targetList = getStringListFlag(parsed.flags, "targets");
  const targets = new Set(targetList.length > 0 ? targetList : ["sop", "interactive", "scorm"]);
  const locale = getStringFlag(parsed.flags, "locale") ?? "en-US";
  const title = getStringFlag(parsed.flags, "title");
  const flavor = (getStringFlag(parsed.flags, "flavor") ?? "generic") as SopMarkdownFlavor;
  const scormStandard = (getStringFlag(parsed.flags, "scorm-standard") ??
    "scorm-2004") as ScormStandard;
  const videoPath = getStringFlag(parsed.flags, "video");
  const audioPath = getStringFlag(parsed.flags, "audio");
  const variants = getStringListFlag(parsed.flags, "variants") as VideoSuiteVariant[];

  fs.mkdirSync(outDir, { recursive: true });
  const outputs: Record<string, unknown> = {};

  if (targets.has("video-suite")) {
    outputs.videoSuite = await emitVideoSuite(sceneDir, path.join(outDir, "videos"), {
      variants: variants.length > 0 ? variants : undefined,
      captionLocale: locale,
      audioPath: audioPath ? path.resolve(audioPath) : undefined,
    });
  }
  if (targets.has("sop")) {
    outputs.sop = await emitSopGuide(sceneDir, path.join(outDir, "sop"), {
      title,
      locale,
      markdownFlavor: flavor,
    });
  }
  if (targets.has("interactive")) {
    outputs.interactive = await emitInteractiveEmbed(sceneDir, path.join(outDir, "interactive"), {
      title,
      locale,
    });
  }
  if (targets.has("scorm")) {
    outputs.scorm = await emitScormPackage(sceneDir, path.join(outDir, "scorm-package.zip"), {
      title,
      locale,
      standard: scormStandard,
      videoPath: videoPath ? path.resolve(videoPath) : undefined,
    });
  }

  if (getBoolFlag(parsed.flags, "json")) {
    writeOut(io, JSON.stringify({ sceneDir, outputDir: outDir, outputs }, null, 2));
  } else {
    writeOut(io, `Emitted [${[...targets].join(", ")}] -> ${outDir}`);
  }
  return 0;
}

async function handleModels(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[1];
  const ids = parsed.positionals.slice(2);
  const manager = new ModelManager({ modelsDir: getStringFlag(parsed.flags, "dir") });
  const asJson = getBoolFlag(parsed.flags, "json");

  if (!action || !["pull", "verify", "list", "clean"].includes(action)) {
    throw new Error("models requires an action: pull | verify | list | clean");
  }

  if (action === "list") {
    const packs = await manager.listModels();
    if (asJson) {
      writeOut(io, JSON.stringify({ modelsDir: manager.modelsDir, packs }, null, 2));
    } else {
      for (const p of packs) {
        writeOut(
          io,
          `${p.id} (${p.kind}, ${p.license}): ${p.verified ? "verified" : p.installed ? "installed" : "missing"} [${p.localDir}]`,
        );
      }
    }
    return 0;
  }

  if (action === "verify") {
    const report = await manager.verifyModels(ids.length > 0 ? ids : undefined);
    if (asJson) {
      writeOut(io, JSON.stringify(report, null, 2));
    } else {
      for (const p of report.packs) {
        writeOut(io, `${p.id}: ${p.valid ? "VALID" : "INVALID"}`);
      }
    }
    return report.valid ? 0 : 1;
  }

  if (action === "pull") {
    const requestedVoices = getStringListFlag(parsed.flags, "voice");
    const force = getBoolFlag(parsed.flags, "force");
    const verifyChecksum = !getBoolFlag(parsed.flags, "no-verify");

    const res =
      ids.length > 0 || requestedVoices.length === 0
        ? await manager.pullModels(ids.length > 0 ? ids : undefined, {
            force,
            verifyChecksum,
          })
        : {
            modelsDir: manager.modelsDir,
            pulledPacks: [] as string[],
            skippedPacks: [] as string[],
            downloadedBytes: 0,
          };

    const voiceResults = [];
    for (const v of requestedVoices) {
      voiceResults.push(await manager.pullKokoroVoice(v, { force, verifyChecksum }));
    }

    if (asJson) {
      writeOut(io, JSON.stringify({ ...res, voices: voiceResults }, null, 2));
    } else {
      const voiceBytes = voiceResults.reduce((sum, vr) => sum + vr.downloadedBytes, 0);
      const voiceNote =
        voiceResults.length > 0
          ? `; voices=[${voiceResults.map((v) => `${v.voiceId}:${v.cached ? "cached" : "downloaded"}`).join(", ")}]`
          : "";
      writeOut(
        io,
        `Pulled [${res.pulledPacks.join(", ")}] (skipped: ${res.skippedPacks.length}, bytes: ${res.downloadedBytes + voiceBytes}${voiceNote})`,
      );
    }
    return 0;
  }

  const cleaned = await manager.cleanModels(ids.length > 0 ? ids : undefined);
  if (asJson) {
    writeOut(io, JSON.stringify(cleaned, null, 2));
  } else {
    writeOut(
      io,
      `Cleaned [${cleaned.removedPacks.join(", ")}] (reclaimed ${cleaned.reclaimedBytes} bytes)`,
    );
  }
  return 0;
}

async function handleStudio(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = (parsed.positionals[1] ?? "").toLowerCase();
  const projectDir = parsed.positionals[2];
  const asJson = getBoolFlag(parsed.flags, "json");

  if (!["init", "preview", "render", "publish-pack"].includes(action) || !projectDir) {
    writeErr(
      io,
      "Usage: astrake-recorder studio <init|preview|render|publish-pack> <projectDir> [--mode ...] [--aspect 16:9|9:16|1:1] [--brand ...] [--draft] [--thumbnail] [--emit sop,interactive,scorm]",
    );
    return 1;
  }

  if (action === "publish-pack") {
    const out = await generatePublishPack({
      projectDir,
      videoPath: getStringFlag(parsed.flags, "video"),
      brand: getStringFlag(parsed.flags, "brand"),
      thumbnail: !getBoolFlag(parsed.flags, "no-thumbnail"),
      heroScene: getStringFlag(parsed.flags, "hero-scene"),
      heroSec: getNumberFlag(parsed.flags, "hero-sec"),
      thumbnailOutPath: getStringFlag(parsed.flags, "out"),
      ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
    });
    if (asJson) {
      writeOut(io, JSON.stringify(out, null, 2));
    } else {
      const thumbNote = out.thumbnailPath
        ? `, thumbnail=${out.thumbnailPath} (${Math.round((out.thumbnailBytes ?? 0) / 1024)} KB)`
        : "";
      writeOut(io, `Publish pack ready: chapters=${out.chaptersPath}${thumbNote}`);
    }
    return 0;
  }

  if (action === "init") {
    const modeRaw = (getStringFlag(parsed.flags, "mode") ?? "demo") as StudioMode;
    const aspectRaw = (getStringFlag(parsed.flags, "aspect") ?? "16:9") as StudioAspect;
    const out = scaffoldStudioProject(projectDir, {
      mode: modeRaw,
      aspect: aspectRaw,
      brand: getStringFlag(parsed.flags, "brand"),
      title: getStringFlag(parsed.flags, "title"),
      voice: getStringFlag(parsed.flags, "voice"),
    });
    if (asJson) {
      writeOut(io, JSON.stringify(out, null, 2));
    } else {
      writeOut(io, `Initialized studio project at ${out.projectDir} (script: ${out.scriptPath})`);
    }
    return 0;
  }

  if (action === "preview") {
    const out = await previewStudioProject({
      projectDir,
      brand: getStringFlag(parsed.flags, "brand"),
      aspect: getStringFlag(parsed.flags, "aspect") as StudioAspect | undefined,
      frameCount: getNumberFlag(parsed.flags, "frames"),
      ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
    });
    if (asJson) {
      writeOut(io, JSON.stringify(out, null, 2));
    } else {
      writeOut(
        io,
        `Preview ready (${out.framePaths.length} frames, ${out.durationSec.toFixed(1)}s) -> ${out.contactSheetPath}`,
      );
    }
    return 0;
  }

  const emitList = getStringListFlag(parsed.flags, "emit") as Array<
    "sop" | "interactive" | "scorm"
  >;
  const out = await renderStudioProject({
    projectDir,
    brand: getStringFlag(parsed.flags, "brand"),
    aspect: getStringFlag(parsed.flags, "aspect") as StudioAspect | undefined,
    draft: getBoolFlag(parsed.flags, "draft"),
    thumbnail: getBoolFlag(parsed.flags, "thumbnail"),
    noVoice: getBoolFlag(parsed.flags, "no-voice"),
    noCaptions: getBoolFlag(parsed.flags, "no-captions"),
    allowLocaleFallback: getBoolFlag(parsed.flags, "allow-locale-fallback"),
    ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
    emitFormats: emitList.length > 0 ? emitList : undefined,
  });
  if (asJson) {
    writeOut(io, JSON.stringify(out, null, 2));
  } else {
    writeOut(
      io,
      `Rendered ${out.videoPath} (${out.width}x${out.height} @ ${out.fps}fps, ${out.durationSec.toFixed(2)}s, ${out.encoderUsed})`,
    );
  }
  return 0;
}

async function handleMedia(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = (parsed.positionals[1] ?? "").toLowerCase();
  const source = parsed.positionals[2];
  const outPath = parsed.positionals[3];
  const asJson = getBoolFlag(parsed.flags, "json");

  if (!["image", "clip"].includes(action) || !source || !outPath) {
    writeErr(
      io,
      'Usage: astrake-recorder media <image|clip> <source> <outPath> [--credit "..."] [--start 0] [--duration 6]',
    );
    return 1;
  }

  const entry =
    action === "image"
      ? await ingestMediaImage({
          source,
          outPath,
          credit: getStringFlag(parsed.flags, "credit"),
          maxDimensionPx: getNumberFlag(parsed.flags, "max-dim"),
          ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
        })
      : await ingestMediaClip({
          source,
          outPath,
          credit: getStringFlag(parsed.flags, "credit"),
          startSec: getNumberFlag(parsed.flags, "start"),
          durationSec: getNumberFlag(parsed.flags, "duration"),
          fps: getNumberFlag(parsed.flags, "fps"),
          keepAudio: getBoolFlag(parsed.flags, "keep-audio"),
          ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
        });

  if (asJson) {
    writeOut(io, JSON.stringify(entry, null, 2));
  } else {
    writeOut(
      io,
      `Normalized ${entry.kind}: ${entry.out} (${entry.width ?? 0}x${entry.height ?? 0})`,
    );
  }
  return 0;
}

async function handleQa(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const projectDir = parsed.positionals[1];
  const videoPath = parsed.positionals[2];
  const asJson = getBoolFlag(parsed.flags, "json");

  if (!projectDir) {
    writeErr(io, "Usage: astrake-recorder qa <projectDir> [videoPath] [--json]");
    return 1;
  }

  const qaProfileRaw = getStringFlag(parsed.flags, "qa-profile")?.toLowerCase();
  const qaProfile =
    qaProfileRaw === "dashboard" || qaProfileRaw === "cinematic" ? qaProfileRaw : undefined;

  const report = await runStudioQa({
    projectDir,
    videoPath,
    qaProfile,
    ffmpegPath: getStringFlag(parsed.flags, "ffmpeg"),
  });
  if (asJson) {
    writeOut(io, JSON.stringify(report, null, 2));
  } else {
    writeOut(
      io,
      `QA ${report.passed ? "PASS" : "FAIL"} (${report.score}) -> ${report.reportMarkdownPath}`,
    );
    for (const c of report.checks) {
      writeOut(io, `  [${c.passed ? "PASS" : "FAIL"}] ${c.label}: ${c.detail}`);
    }
  }
  return report.passed ? 0 : 1;
}

async function handleReview(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const projectDir = parsed.positionals[1];
  const videoPath = parsed.positionals[2];
  const asJson = getBoolFlag(parsed.flags, "json");

  if (!projectDir) {
    writeErr(
      io,
      "Usage: astrake-recorder review <projectDir> [videoPath] [--port 8791] [--poll] [--ack <batchId>]",
    );
    return 1;
  }

  const workDir = path.join(path.resolve(projectDir), "work");
  if (getBoolFlag(parsed.flags, "poll")) {
    const res = pollReviewFeedback(workDir);
    if (asJson) {
      writeOut(io, JSON.stringify(res, null, 2));
    } else {
      writeOut(
        io,
        `Approved=${res.approved}, pending=${res.pendingItems.length}, batches=[${res.pendingBatchIds.join(", ")}]`,
      );
    }
    return 0;
  }

  const ackId = getStringFlag(parsed.flags, "ack");
  if (ackId) {
    const count = ackReviewFeedback(workDir, ackId);
    if (asJson) {
      writeOut(io, JSON.stringify({ batchId: ackId, acknowledgedCount: count }, null, 2));
    } else {
      writeOut(io, `Acknowledged ${count} feedback item(s) for batch ${ackId}`);
    }
    return 0;
  }

  const handle = await startReviewServer({
    projectDir,
    videoPath,
    port: getNumberFlag(parsed.flags, "port") ?? 8791,
  });
  writeOut(io, `Review UI listening at ${handle.url}`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      void handle.close().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

/**
 * Executes the `astrake-recorder` CLI dispatcher.
 */
export async function runCli(
  argv: string[] = process.argv.slice(2),
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const parsed = parseArgv(argv);
  const cmd = parsed.positionals[0];

  if (getBoolFlag(parsed.flags, "version") && !cmd) {
    writeOut(io, PRODUCT_VERSION);
    return 0;
  }

  if (!cmd || cmd === "help" || getBoolFlag(parsed.flags, "help")) {
    writeOut(io, formatCliUsage());
    return 0;
  }

  try {
    switch (cmd) {
      case "doctor":
        return await handleDoctor(parsed, io);
      case "record":
        return await handleRecord(parsed, io);
      case "render":
        return await handleRender(parsed, io);
      case "trace":
        return await handleTrace(parsed, io);
      case "emit":
        return await handleEmit(parsed, io);
      case "models":
        return await handleModels(parsed, io);
      case "studio":
        return await handleStudio(parsed, io);
      case "media":
        return await handleMedia(parsed, io);
      case "qa":
        return await handleQa(parsed, io);
      case "review":
        return await handleReview(parsed, io);
      case "mcp": {
        const running = await startMcpStdioServer();
        await new Promise<void>((resolve) => {
          const onStop = () => {
            void running.close().finally(resolve);
          };
          process.once("SIGINT", onStop);
          process.once("SIGTERM", onStop);
          process.stdin.once("end", onStop);
        });
        return 0;
      }
      default:
        writeErr(io, `Unknown command "${cmd}". Run "astrake-recorder --help" for usage.`);
        return 1;
    }
  } catch (err) {
    writeErr(io, err instanceof Error ? err.message : String(err));
    return 1;
  }
}
