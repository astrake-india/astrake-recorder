import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  LocalMoonshineAsrProvider,
  type SynthesizeResult,
  buildCaptionSegmentsFromWordTimings,
  resolveTtsProvider,
} from "@astrake/recorder-ai";
import {
  type WebRecorderAction,
  readFSceneBundle,
  recordWebSession,
  writeFSceneBundle,
} from "@astrake/recorder-capture-web";
import { emitInteractiveEmbed, emitScormPackage, emitSopGuide } from "@astrake/recorder-emitters";
import {
  type MixNarrationCueInput,
  type SfxCueInput,
  createNativeAiBridge,
  mixAudioTrack,
  probeEncoders,
  renderScene,
  synthesizeAmbientBed,
  synthesizeSfxTrack,
} from "@astrake/recorder-native-bridge";
import type { FSceneCaptionSegment, FSceneWordTiming } from "@astrake/recorder-shared";
import { fromPlaywrightTrace } from "@astrake/recorder-trace-importer";
import { chromium } from "playwright";
import { brandToRecorderBrandKit, resolveStudioBrand } from "./brand.js";
import {
  captureStagePreviewFrames,
  renderStageToFScene,
  resolveStudioChromiumLaunchOptions,
  shouldDelegatePlaywrightToNode,
} from "./frame-step.js";
import { loadStudioProject, syncSceneTimingsToScript } from "./script.js";
import { aspectToDimensions } from "./stage-kit.js";
import { type StitchBeatInput, stitchFSceneBundles } from "./stitcher.js";
import type {
  StudioAspect,
  StudioBrandTheme,
  StudioPreviewResult,
  StudioProjectSpec,
  StudioRenderResult,
  StudioSceneSpec,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface StudioPreviewOptions {
  readonly projectDir: string;
  readonly brand?: string;
  readonly aspect?: StudioAspect;
  readonly frameCount?: number;
  readonly ffmpegPath?: string;
}

export interface StudioRenderOptions {
  readonly projectDir: string;
  readonly brand?: string;
  readonly aspect?: StudioAspect;
  readonly draft?: boolean;
  readonly noVoice?: boolean;
  readonly noCaptions?: boolean;
  readonly syncScript?: boolean;
  readonly ffmpegPath?: string;
  readonly emitFormats?: ReadonlyArray<"sop" | "interactive" | "scorm">;
}

function nextRenderPath(rendersDir: string, slug: string): string {
  fs.mkdirSync(rendersDir, { recursive: true });
  const pattern = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-v(\\d+)\\.mp4$`);
  let maxN = 0;
  for (const name of fs.readdirSync(rendersDir)) {
    const match = name.match(pattern);
    if (match?.[1]) {
      const n = Number(match[1]);
      if (n > maxN) maxN = n;
    }
  }
  return path.join(rendersDir, `${slug}-v${maxN + 1}.mp4`);
}

function pruneRenders(rendersDir: string, slug: string, latestPath: string, final: boolean): void {
  const markerPath = path.join(rendersDir, ".final");
  const latestName = path.basename(latestPath);
  const pattern = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-v(\\d+)\\.mp4$`);
  const entries = fs
    .readdirSync(rendersDir)
    .map((name) => {
      const match = name.match(pattern);
      return match?.[1] ? { name, version: Number(match[1]) } : null;
    })
    .filter((x): x is { name: string; version: number } => x !== null)
    .sort((a, b) => a.version - b.version);

  if (final) {
    fs.writeFileSync(markerPath, `${latestName}\n`, "utf8");
    for (const entry of entries) {
      if (entry.name !== latestName) {
        fs.rmSync(path.join(rendersDir, entry.name), { force: true });
      }
    }
    return;
  }

  const savedFinal = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, "utf8").trim() : "";
  const drafts = entries.filter((e) => e.name !== savedFinal);
  const keep = new Set<string>([
    ...(savedFinal ? [savedFinal] : []),
    ...drafts.slice(-2).map((d) => d.name),
  ]);
  for (const entry of entries) {
    if (!keep.has(entry.name)) {
      fs.rmSync(path.join(rendersDir, entry.name), { force: true });
    }
  }
}

async function renderCaptureBeat(options: {
  readonly projectDir: string;
  readonly scene: StudioSceneSpec;
  readonly outSceneDir: string;
  readonly durationSec: number;
  readonly aspect: StudioAspect;
}): Promise<string> {
  const v = options.scene.visual;
  if (v.source) {
    const existing = path.resolve(options.projectDir, v.source);
    if (!fs.existsSync(path.join(existing, "manifest.json"))) {
      throw new Error(`Capture beat ${options.scene.id} missing .fscene manifest at ${existing}`);
    }
    return existing;
  }

  if (v.traceZip) {
    const traceAbs = path.resolve(options.projectDir, v.traceZip);
    await fromPlaywrightTrace(traceAbs, options.outSceneDir, {
      defaultViewport: aspectToDimensions(options.aspect),
    });
    return options.outSceneDir;
  }

  if (v.url) {
    let actions: WebRecorderAction[] = [];
    if (v.actionsJson) {
      const actionsAbs = path.resolve(options.projectDir, v.actionsJson);
      if (fs.existsSync(actionsAbs)) {
        actions = JSON.parse(fs.readFileSync(actionsAbs, "utf8")) as WebRecorderAction[];
      }
    }
    if (actions.length === 0) {
      const waitMs = Math.max(800, Math.round(options.durationSec * 1000) - 500);
      actions = [
        { type: "wait", ms: Math.round(waitMs * 0.45) },
        { type: "scroll", y: 280, pauseAfter: Math.round(waitMs * 0.55) },
      ];
    }
    const { width, height } = aspectToDimensions(options.aspect);
    await recordWebSession(
      {
        url: v.url,
        outputDir: options.outSceneDir,
        width,
        height,
        strict: false,
      },
      actions,
    );
    return options.outSceneDir;
  }

  throw new Error(
    `Capture beat "${options.scene.id}" must specify a local .fscene path, url=..., or trace=...`,
  );
}

function applyCaptionFixes(text: string, fixes: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  for (const [from, to] of fixes) {
    if (!from) continue;
    out = out.split(from).join(to);
  }
  return out;
}

export async function previewStudioProject(
  options: StudioPreviewOptions,
): Promise<StudioPreviewResult> {
  const projectDir = path.resolve(options.projectDir);
  const spec = loadStudioProject(projectDir);
  const brand: StudioBrandTheme = resolveStudioBrand({
    brandFlagOrPath: options.brand ?? spec.brandPresetOrPath,
    projectDir,
    presetName: spec.brandPresetOrPath,
  });
  const aspect = options.aspect ?? spec.aspect;
  const dims = aspectToDimensions(aspect);
  const previewDir = path.join(projectDir, "work", "preview");
  fs.rmSync(previewDir, { recursive: true, force: true });
  fs.mkdirSync(previewDir, { recursive: true });

  const scenesWithDur = spec.scenes.map((scene) => {
    const explicit =
      scene.startSec !== null && scene.endSec !== null
        ? Math.max(0.5, scene.endSec - scene.startSec)
        : undefined;
    return {
      scene,
      durationSec: explicit ?? scene.autoDurationSec ?? 3.5,
    };
  });

  const { framePaths } = await captureStagePreviewFrames({
    projectDir,
    scenes: scenesWithDur,
    brand,
    aspect,
    frameCount: options.frameCount ?? 8,
    outDir: previewDir,
  });

  const contactSheetPath = path.join(previewDir, "contact.jpg");
  if (framePaths.length > 0) {
    const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });
    const cols = Math.min(4, framePaths.length);
    const rows = Math.max(1, Math.ceil(framePaths.length / cols));
    const tileW = dims.width >= dims.height ? 480 : 270;
    const tileH = dims.width >= dims.height ? 270 : 480;
    const inputs: string[] = [];
    for (const f of framePaths) {
      inputs.push("-i", f);
    }
    const filterParts = framePaths
      .map((_, i) => `[${i}:v]scale=${tileW}:${tileH}[s${i}];`)
      .join("");
    const concatIn = framePaths.map((_, i) => `[s${i}]`).join("");
    const filterComplex = `${filterParts}${concatIn}concat=n=${framePaths.length}:v=1:a=0,tile=${cols}x${rows}`;

    await execFileAsync(probe.ffmpegPath, [
      "-v",
      "error",
      "-y",
      ...inputs,
      "-filter_complex",
      filterComplex,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      contactSheetPath,
    ]);
  }

  const durationSec = scenesWithDur.reduce((acc, s) => acc + s.durationSec, 0);
  return {
    projectDir,
    previewDir,
    contactSheetPath,
    framePaths,
    durationSec,
  };
}

export async function renderStudioProject(
  options: StudioRenderOptions,
): Promise<StudioRenderResult> {
  const projectDir = path.resolve(options.projectDir);
  const spec: StudioProjectSpec = loadStudioProject(projectDir);
  const brand: StudioBrandTheme = resolveStudioBrand({
    brandFlagOrPath: options.brand ?? spec.brandPresetOrPath,
    projectDir,
    presetName: spec.brandPresetOrPath,
  });
  const aspect = options.aspect ?? spec.aspect;
  const draft = Boolean(options.draft);
  const fps = draft ? Math.min(24, Math.max(15, Math.round(spec.fps * 0.8))) : spec.fps;

  const workDir = path.join(projectDir, "work");
  const audioDir = path.join(workDir, "audio");
  const beatsDir = path.join(workDir, "beats");
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(beatsDir, { recursive: true });

  // 1. Voiceover synthesis & alignment per scene
  const ttsResolved = options.noVoice
    ? { kind: "none" as const, provider: null }
    : resolveTtsProvider(spec.voice, {
        nativeBridge: createNativeAiBridge(),
        allowOfflineFallback: true,
      });

  const asrProvider = new LocalMoonshineAsrProvider({
    nativeBridge: createNativeAiBridge(),
    allowOfflineFallback: true,
  });

  const sceneSynthesis = new Map<
    string,
    { result: SynthesizeResult; words: FSceneWordTiming[]; durationMs: number; wavPath: string }
  >();

  for (const scene of spec.scenes) {
    const cleanText = applyCaptionFixes(scene.narrationText, spec.captionFixes).trim();
    if (!ttsResolved.provider || !cleanText) continue;

    const wavPath = path.join(audioDir, `voice-${scene.id}.wav`);
    const synth = await ttsResolved.provider.synthesize({
      text: cleanText,
      locale: spec.locale,
      voice: ttsResolved.voice,
      speed: spec.voiceSpeed,
      outputPath: wavPath,
    });

    let words = synth.wordTimings;
    if (words.length === 0) {
      words = await asrProvider.alignWords({
        wavBytes: synth.audio.wavBytes,
        referenceText: cleanText,
        locale: spec.locale,
      });
    }
    sceneSynthesis.set(scene.id, {
      result: synth,
      words,
      durationMs: synth.audio.durationMs,
      wavPath,
    });
  }

  // 2. Determine timeline spans per scene & materialize each beat as .fscene
  const beatDurationsSec = new Map<string, number>();
  const computedSpans: Array<{ id: string; startSec: number; endSec: number }> = [];
  let spanCursorSec = 0;

  for (const scene of spec.scenes) {
    const synth = sceneSynthesis.get(scene.id);
    const explicitDur =
      scene.startSec !== null && scene.endSec !== null
        ? Math.max(0.5, scene.endSec - scene.startSec)
        : undefined;
    const minSpeechDur = synth ? synth.durationMs / 1000 + 0.55 : 0;
    const durSec = Math.max(explicitDur ?? scene.autoDurationSec ?? 3.2, minSpeechDur, 1.0);
    beatDurationsSec.set(scene.id, durSec);
    computedSpans.push({
      id: scene.id,
      startSec: spanCursorSec,
      endSec: spanCursorSec + durSec,
    });
    spanCursorSec += durSec;
  }

  if (options.syncScript !== false) {
    syncSceneTimingsToScript(path.join(projectDir, "script.md"), computedSpans);
  }

  const stitchInputs: StitchBeatInput[] = [];
  const allAuditErrors: string[] = [];
  let hasCaptureBeat = false;
  const hasStageBeat = spec.scenes.some((s) => s.visual.kind !== "capture");
  const sharedBrowser =
    hasStageBeat && !shouldDelegatePlaywrightToNode()
      ? await chromium.launch(resolveStudioChromiumLaunchOptions())
      : undefined;

  try {
    for (const scene of spec.scenes) {
      const durSec = beatDurationsSec.get(scene.id) ?? 3.0;
      const beatDir = path.join(beatsDir, `${scene.id}.fscene`);

      let resolvedBeatDir: string;
      if (scene.visual.kind === "capture") {
        hasCaptureBeat = true;
        resolvedBeatDir = await renderCaptureBeat({
          projectDir,
          scene,
          outSceneDir: beatDir,
          durationSec: durSec,
          aspect,
        });
      } else {
        const stageRes = await renderStageToFScene({
          projectDir,
          scene,
          brand,
          aspect,
          durationSec: durSec,
          fps,
          outSceneDir: beatDir,
          browser: sharedBrowser,
        });
        allAuditErrors.push(...stageRes.audit.errors);
        resolvedBeatDir = stageRes.sceneDir;
      }

      stitchInputs.push({
        id: scene.id,
        sceneDir: resolvedBeatDir,
        label: scene.visual.headline ?? scene.note ?? scene.id,
      });
    }
  } finally {
    await sharedBrowser?.close().catch(() => {});
  }

  fs.writeFileSync(
    path.join(workDir, "stage-audit.json"),
    `${JSON.stringify({ errors: allAuditErrors }, null, 2)}\n`,
    "utf8",
  );

  // 3. Stitch into work/master.fscene and inject aligned captions/narration cues
  const masterSceneDir = path.join(workDir, "master.fscene");
  const stitched = await stitchFSceneBundles({
    beats: stitchInputs,
    outSceneDir: masterSceneDir,
    sessionId: spec.slug,
    title: spec.title,
    fps,
  });

  const masterBundle = await readFSceneBundle(masterSceneDir);
  const masterCaptions: FSceneCaptionSegment[] = [];
  const narrationMixCues: MixNarrationCueInput[] = [];
  const sceneWordLookup = new Map<string, FSceneWordTiming[]>();

  for (const span of stitched.spans) {
    const synth = sceneSynthesis.get(span.id);
    if (!synth) continue;
    const cueStartMs = span.startMs + 150;
    const offsetWords = synth.words.map((w) => ({
      ...w,
      startMs: Math.round((cueStartMs + w.startMs) * 100) / 100,
      endMs: Math.round((cueStartMs + w.endMs) * 100) / 100,
    }));
    sceneWordLookup.set(span.id, offsetWords);

    const segs = buildCaptionSegmentsFromWordTimings(offsetWords, { maxWordsPerSegment: 6 });
    masterCaptions.push(...segs);
    narrationMixCues.push({
      id: span.id,
      startMs: cueStartMs,
      audioPath: synth.wavPath,
      gainDb: 0,
    });
  }

  const captionsEnabled =
    !options.noCaptions &&
    (spec.captions === "on" || (spec.captions === "auto" && narrationMixCues.length > 0));

  masterBundle.timeline.captions = captionsEnabled ? { [spec.locale]: masterCaptions } : {};
  writeFSceneBundle(masterSceneDir, masterBundle.manifest, masterBundle.timeline);

  // 4. Procedural Rust SFX + Ambient Bed + Mixed Master Audio
  const totalDurationMs = masterBundle.manifest.durationMs;
  const sfxCues: SfxCueInput[] = [];
  const spanById = new Map(stitched.spans.map((s) => [s.id, s]));

  if (spec.soundEffects) {
    for (const cue of spec.soundCues) {
      const span = spanById.get(cue.sceneId);
      if (!span) continue;
      let anchorMs = span.startMs;
      if (cue.anchorWord) {
        const words = sceneWordLookup.get(cue.sceneId) ?? [];
        const wordMatch = words.find((w) =>
          w.word.toLowerCase().includes(cue.anchorWord?.toLowerCase() ?? ""),
        );
        if (wordMatch) {
          anchorMs = wordMatch.startMs;
        }
      }
      sfxCues.push({
        kind: cue.kind,
        startMs: Math.max(0, anchorMs + cue.offsetSec * 1000),
        gain: cue.gain,
        pan: cue.pan,
      });
    }

    // Add subtle UI click pops for real capture actions if no explicit cues cover them
    for (const act of masterBundle.timeline.actionEvents) {
      if (act.type === "click" || act.type === "tap") {
        sfxCues.push({ kind: "click", startMs: act.timestampMs, gain: 0.45, pan: 0 });
      }
    }
  }

  let sfxWavBytes: Uint8Array | undefined;
  if (sfxCues.length > 0) {
    const sfxPath = path.join(audioDir, "sfx-track.wav");
    const sfxRes = await synthesizeSfxTrack({
      cues: sfxCues,
      totalDurationMs,
      outputPath: sfxPath,
    });
    sfxWavBytes = sfxRes.wavBytes;
    narrationMixCues.push({
      id: "sfx-master",
      startMs: 0,
      wavBytes: sfxWavBytes,
      gainDb: -3,
    });
  }

  let bgmWavBytes: Uint8Array | undefined;
  let bgmPath: string | undefined;
  const musicSpec = spec.music.trim();
  if (musicSpec && musicSpec.toLowerCase() !== "none" && musicSpec.toLowerCase() !== "off") {
    if (musicSpec.toLowerCase().startsWith("synth")) {
      const mood = musicSpec.includes(":") ? (musicSpec.split(":")[1] ?? "clean") : "clean";
      const bgmRes = await synthesizeAmbientBed({
        mood,
        durationMs: totalDurationMs,
        outputPath: path.join(audioDir, "ambient-bed.wav"),
      });
      bgmWavBytes = bgmRes.wavBytes;
    } else {
      const candidate = path.resolve(projectDir, musicSpec);
      if (fs.existsSync(candidate)) {
        bgmPath = candidate;
      }
    }
  }

  let masterMixPath: string | undefined;
  if (narrationMixCues.length > 0 || bgmWavBytes || bgmPath) {
    const candidateMixPath = path.join(audioDir, "master-mix.wav");
    if (narrationMixCues.length === 0 && (bgmWavBytes || bgmPath)) {
      narrationMixCues.push({
        id: "bgm-lead",
        startMs: 0,
        wavBytes: bgmWavBytes,
        audioPath: bgmPath,
        gainDb: 0,
      });
      bgmWavBytes = undefined;
      bgmPath = undefined;
    }

    await mixAudioTrack({
      cues: narrationMixCues,
      bgmWavBytes,
      bgmPath,
      outputPath: candidateMixPath,
      targetLufs: -14,
      bgmBaseGainDb: narrationMixCues.some((c) => c.id !== "sfx-master") ? spec.musicLevelDb : -10,
      bgmDuckDb: -18,
      minDurationMs: totalDurationMs,
    });
    masterMixPath = candidateMixPath;
  }

  // 5. Render video through native Rust compositor & encoder
  const rendersDir = path.join(projectDir, "renders");
  const outputPath = nextRenderPath(rendersDir, spec.slug);
  const brandKit = brandToRecorderBrandKit(brand, {
    captionsEnabled,
    fullBleed: !hasCaptureBeat,
  });

  const rendered = await renderScene({
    sceneDir: masterSceneDir,
    outputPath,
    aspect,
    format: "mp4-auto",
    fps,
    brandKit,
    enableCameraZoom: hasCaptureBeat,
    captionLocale: captionsEnabled ? spec.locale : undefined,
    ffmpegPath: options.ffmpegPath,
    verify: true,
    audioPath: masterMixPath,
  });

  pruneRenders(rendersDir, spec.slug, outputPath, !draft);

  let artifacts: StudioRenderResult["artifacts"];
  if (options.emitFormats && options.emitFormats.length > 0) {
    const delivDir = path.join(projectDir, "deliverables");
    fs.mkdirSync(delivDir, { recursive: true });
    let sopDir: string | undefined;
    let interactiveDir: string | undefined;
    let scormZip: string | undefined;

    if (options.emitFormats.includes("sop")) {
      const sopRes = await emitSopGuide(masterSceneDir, path.join(delivDir, "sop"), {
        title: spec.title,
      });
      sopDir = sopRes.outputDir;
    }
    if (options.emitFormats.includes("interactive")) {
      const intRes = await emitInteractiveEmbed(
        masterSceneDir,
        path.join(delivDir, "interactive"),
        {
          title: spec.title,
        },
      );
      interactiveDir = intRes.outputDir;
    }
    if (options.emitFormats.includes("scorm")) {
      const scRes = await emitScormPackage(
        masterSceneDir,
        path.join(delivDir, `${spec.slug}-scorm.zip`),
        {
          title: spec.title,
          videoPath: rendered.outputPath,
        },
      );
      scormZip = scRes.zipPath;
    }
    artifacts = { sopDir, interactiveDir, scormZip };
  }

  return {
    projectDir,
    masterSceneDir,
    videoPath: rendered.outputPath,
    aspect,
    width: rendered.width,
    height: rendered.height,
    fps: rendered.fps,
    durationSec: rendered.durationMs / 1000,
    encoderUsed: rendered.encoderUsed,
    draft,
    artifacts,
  };
}
