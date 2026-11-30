import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  LocalMoonshineAsrProvider,
  type ResolvedTtsProvider,
  type SynthesizeResult,
  type TtsProvider,
  type TtsProviderFactory,
  buildCaptionSegmentsFromWordTimings,
  estimateWordTimings,
  resolveTtsProvider,
  validateTtsLocale,
} from "@astrake/recorder-ai";
import {
  type WebRecorderAction,
  createBrowserWorkerClient,
  readFSceneBundle,
  recordWebSession,
  writeFSceneBundle,
} from "@astrake/recorder-capture-web";
import { emitInteractiveEmbed, emitScormPackage, emitSopGuide } from "@astrake/recorder-emitters";
import {
  type IdleHoldMotionMode,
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
import { generatePublishPack } from "./publish-pack.js";
import { loadStudioProject, syncSceneTimingsToScript } from "./script.js";
import { aspectToDimensions } from "./stage-kit.js";
import { type StitchBeatInput, stitchFSceneBundles } from "./stitcher.js";
import type {
  StudioAspect,
  StudioBrandTheme,
  StudioNarrationTurn,
  StudioPreviewResult,
  StudioProjectSpec,
  StudioRenderResult,
  StudioSceneSpec,
} from "./types.js";

const MIN_SPEECH_GAP_MS = 250;

const SPEAKER_COLOR_MAP: Record<string, string> = {
  narrator: "#38BDF8",
  operator: "#10B981",
  app: "#F59E0B",
};

function resolveSpeakerColor(speaker: string): string {
  return SPEAKER_COLOR_MAP[speaker.toLowerCase()] ?? "#A78BFA";
}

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
  readonly allowLocaleFallback?: boolean;
  readonly syncScript?: boolean;
  readonly thumbnail?: boolean;
  readonly ffmpegPath?: string;
  readonly emitFormats?: ReadonlyArray<"sop" | "interactive" | "scorm">;
  readonly ttsProviders?: Record<string, TtsProvider | TtsProviderFactory>;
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

interface SynthesizedTurnSummary {
  readonly id: string;
  readonly sceneId: string;
  readonly speaker: string;
  readonly anchorKind: StudioNarrationTurn["anchorKind"];
  readonly offsetSec: number;
  readonly actionId?: string;
  readonly text: string;
  readonly spokenText?: string;
  readonly durationMs: number;
}

interface PlannedCaptureTurn extends SynthesizedTurnSummary {
  readonly plannedStartMs: number;
  readonly plannedEndMs: number;
}

interface ChoreographyActionInput extends Record<string, unknown> {
  type: string;
  ms?: number;
  pauseAfter?: number;
  durationFromTurn?: string;
  pauseUntilTurnEnd?: string;
  turnOffsetMs?: number;
}

function buildPlannedCaptureTurns(
  turns: ReadonlyArray<SynthesizedTurnSummary>,
): PlannedCaptureTurn[] {
  let cursorMs = 0;
  return turns.map((t, idx) => {
    const gap = idx === 0 ? Math.max(0, t.offsetSec * 1000) : MIN_SPEECH_GAP_MS;
    const plannedStartMs =
      t.anchorKind === "offset"
        ? Math.max(cursorMs + (idx === 0 ? 0 : MIN_SPEECH_GAP_MS), t.offsetSec * 1000)
        : cursorMs + gap;
    const plannedEndMs = plannedStartMs + t.durationMs;
    cursorMs = plannedEndMs;
    return { ...t, plannedStartMs, plannedEndMs };
  });
}

function estimateActionExecutionBaseMs(act: ChoreographyActionInput): number {
  switch (act.type) {
    case "wait":
    case "waitForAudioIdle":
      return 0;
    case "scrollTo":
      return Math.max(0, Number(act.durationMs ?? 600));
    case "type":
      return Math.max(120, String(act.text ?? "").length * 65 + 160);
    case "click":
    case "hover":
    case "select":
      return 260;
    default:
      return 200;
  }
}

function resolveChoreographyActions(
  rawActions: ReadonlyArray<ChoreographyActionInput>,
  plannedTurns: ReadonlyArray<PlannedCaptureTurn>,
): WebRecorderAction[] {
  const byId = new Map<string, PlannedCaptureTurn>(plannedTurns.map((t) => [t.id, t]));
  const out: WebRecorderAction[] = [];
  let elapsedMs = 0;

  for (const item of rawActions) {
    const {
      durationFromTurn: _durationFromTurn,
      pauseUntilTurnEnd: _pauseUntilTurnEnd,
      turnOffsetMs: _turnOffsetMs,
      ...rest
    } = item;
    const copy: Record<string, unknown> = { ...rest };
    const durationFromTurn =
      typeof item.durationFromTurn === "string" ? item.durationFromTurn.trim() : undefined;
    const pauseUntilTurnEnd =
      typeof item.pauseUntilTurnEnd === "string" ? item.pauseUntilTurnEnd.trim() : undefined;
    const extraOffsetMs = Number(item.turnOffsetMs ?? 0) || 0;

    const baseMs = estimateActionExecutionBaseMs(item);
    let computedHoldMs: number | undefined;

    if (durationFromTurn) {
      const targetTurn = byId.get(durationFromTurn);
      if (!targetTurn) {
        throw new Error(`Capture choreography references unknown turn "${durationFromTurn}"`);
      }
      computedHoldMs = Math.max(0, Math.round(targetTurn.durationMs + extraOffsetMs));
    } else if (pauseUntilTurnEnd) {
      const targetTurn = byId.get(pauseUntilTurnEnd);
      if (!targetTurn) {
        throw new Error(`Capture choreography references unknown turn "${pauseUntilTurnEnd}"`);
      }
      const targetEnd = targetTurn.plannedEndMs + extraOffsetMs;
      computedHoldMs = Math.max(0, Math.round(targetEnd - (elapsedMs + baseMs)));
    }

    if (computedHoldMs !== undefined) {
      if (item.type === "wait") {
        copy.ms = computedHoldMs;
      } else {
        copy.pauseAfter = computedHoldMs;
      }
    }

    const stepHoldMs =
      item.type === "wait"
        ? Math.max(0, Number(copy.ms ?? 800))
        : Math.max(0, Number(copy.pauseAfter ?? 450));
    elapsedMs += baseMs + stepHoldMs;
    out.push(copy as unknown as WebRecorderAction);
  }
  return out;
}

async function renderCaptureBeat(options: {
  readonly projectDir: string;
  readonly scene: StudioSceneSpec;
  readonly outSceneDir: string;
  readonly durationSec: number;
  readonly aspect: StudioAspect;
  readonly defaultPacing?: "calm" | "snappy" | "exact";
  readonly turns?: ReadonlyArray<SynthesizedTurnSummary>;
  readonly ffmpegPath?: string;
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
    const plannedTurns = buildPlannedCaptureTurns(options.turns ?? []);
    const turnsById = Object.fromEntries(plannedTurns.map((t) => [t.id, t]));
    const totalSpeechMs = plannedTurns.reduce((max, t) => Math.max(max, t.plannedEndMs), 0);

    let actions: WebRecorderAction[] = [];
    if (v.actionsModule) {
      const modAbs = path.resolve(options.projectDir, v.actionsModule);
      const imported = (await import(pathToFileURL(modAbs).href)) as {
        buildActions?: (ctx: {
          scene: StudioSceneSpec;
          turns: PlannedCaptureTurn[];
          turnsById: Record<string, PlannedCaptureTurn>;
          totalSpeechMs: number;
        }) => Promise<WebRecorderAction[]> | WebRecorderAction[];
        default?: (ctx: {
          scene: StudioSceneSpec;
          turns: PlannedCaptureTurn[];
          turnsById: Record<string, PlannedCaptureTurn>;
          totalSpeechMs: number;
        }) => Promise<WebRecorderAction[]> | WebRecorderAction[];
      };
      const fn = imported.buildActions ?? imported.default;
      if (typeof fn !== "function") {
        throw new Error(
          `actionsModule "${v.actionsModule}" must export buildActions(ctx) or default function`,
        );
      }
      const built = await fn({
        scene: options.scene,
        turns: plannedTurns,
        turnsById,
        totalSpeechMs,
      });
      actions = resolveChoreographyActions(
        built as unknown as ChoreographyActionInput[],
        plannedTurns,
      );
    } else if (v.actionsJson) {
      const actionsAbs = path.resolve(options.projectDir, v.actionsJson);
      if (fs.existsSync(actionsAbs)) {
        const parsed = JSON.parse(fs.readFileSync(actionsAbs, "utf8")) as ChoreographyActionInput[];
        actions = resolveChoreographyActions(parsed, plannedTurns);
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
    const startOptions = {
      url: v.url,
      outputDir: options.outSceneDir,
      width,
      height,
      strict: false,
      captureAudio: Boolean(v.captureAudio),
      interceptSpeechSynthesis: v.interceptSpeechSynthesis,
      pacing: v.pacing ?? options.defaultPacing,
      ffmpegPath: options.ffmpegPath,
    };
    if (shouldDelegatePlaywrightToNode()) {
      const worker = await createBrowserWorkerClient({
        headless: true,
        deviceScaleFactor: 1,
      });
      try {
        const started = await worker.startRecording(startOptions);
        if (actions.length > 0) {
          await worker.interact(started.sessionId, actions);
        }
        await worker.stopRecording(started.sessionId);
      } finally {
        await worker.close().catch(() => {});
      }
    } else {
      await recordWebSession(startOptions, actions);
    }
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

  const nativeAiBridge = createNativeAiBridge();
  const allowLocaleFallback = options.allowLocaleFallback ?? spec.allowLocaleFallback;

  let mergedTtsProviders: Record<string, TtsProvider | TtsProviderFactory> | undefined =
    options.ttsProviders ? { ...options.ttsProviders } : undefined;
  if (spec.ttsModule) {
    const modAbs = path.resolve(projectDir, spec.ttsModule);
    const mod = (await import(pathToFileURL(modAbs).href)) as {
      ttsProviders?: Record<string, TtsProvider | TtsProviderFactory>;
      default?: Record<string, TtsProvider | TtsProviderFactory>;
    };
    const loaded = mod.ttsProviders ?? mod.default;
    if (loaded && typeof loaded === "object") {
      mergedTtsProviders = { ...loaded, ...(mergedTtsProviders ?? {}) };
    }
  }

  // 1. Resolve per-role TTS providers, validate locale support up front, & synthesize explicit turns
  const roleVoiceSpecs: Record<string, string> = {
    narrator: spec.voice,
    ...spec.voices,
  };
  const resolvedVoiceCache = new Map<string, ResolvedTtsProvider>();
  const getVoiceForRole = (speaker: string): ResolvedTtsProvider => {
    const role = speaker.toLowerCase();
    const cached = resolvedVoiceCache.get(role);
    if (cached) return cached;
    const rawSpec = roleVoiceSpecs[role] ?? roleVoiceSpecs.narrator ?? "none";
    const resolved = options.noVoice
      ? { kind: "none" as const, params: {}, provider: null }
      : resolveTtsProvider(rawSpec, {
          nativeBridge: nativeAiBridge,
          allowOfflineFallback: true,
          ffmpegPath: options.ffmpegPath,
          ttsProviders: mergedTtsProviders,
        });
    if (resolved.provider) {
      validateTtsLocale(resolved.provider, spec.locale, { allowFallback: allowLocaleFallback });
    }
    resolvedVoiceCache.set(role, resolved);
    return resolved;
  };

  if (!options.noVoice) {
    // Always validate narrator + any declared Voices: roles before spending render time
    for (const role of Object.keys(roleVoiceSpecs)) {
      getVoiceForRole(role);
    }
    for (const scene of spec.scenes) {
      for (const turn of scene.turns) {
        getVoiceForRole(turn.speaker);
      }
    }
  }

  const asrProvider = new LocalMoonshineAsrProvider({
    nativeBridge: nativeAiBridge,
    allowOfflineFallback: true,
  });

  interface SynthesizedTurn {
    readonly id: string;
    readonly sceneId: string;
    readonly speaker: string;
    readonly anchorKind: StudioNarrationTurn["anchorKind"];
    readonly offsetSec: number;
    readonly actionId?: string;
    readonly text: string;
    readonly spokenText?: string;
    readonly voice: string;
    readonly result: SynthesizeResult;
    readonly words: FSceneWordTiming[];
    readonly durationMs: number;
    readonly wavPath: string;
  }

  const sceneTurns = new Map<string, SynthesizedTurn[]>();

  const synthesizeTurn = async (
    turn: StudioNarrationTurn,
    localeOverride?: string,
  ): Promise<SynthesizedTurn | null> => {
    const ttsResolved = getVoiceForRole(turn.speaker);
    const cleanText = applyCaptionFixes(turn.text, spec.captionFixes).trim();
    const synthText = applyCaptionFixes(turn.spokenText ?? cleanText, spec.captionFixes).trim();
    if (!ttsResolved.provider || !cleanText || !synthText) return null;

    const targetLocale = localeOverride || spec.locale;
    const wavPath = path.join(audioDir, `voice-${turn.id}.wav`);
    const synth = await ttsResolved.provider.synthesize({
      text: synthText,
      locale: targetLocale,
      voice: ttsResolved.voice,
      speed: spec.voiceSpeed,
      outputPath: wavPath,
      pronunciationOverrides: spec.pronunciations,
      params: ttsResolved.params,
    });

    const isDualScript = Boolean(turn.spokenText && synthText !== cleanText);
    let words = isDualScript
      ? estimateWordTimings(cleanText, synth.audio.durationMs)
      : synth.wordTimings;
    if (words.length === 0) {
      words = isDualScript
        ? estimateWordTimings(cleanText, synth.audio.durationMs)
        : await asrProvider.alignWords({
            wavBytes: synth.audio.wavBytes,
            referenceText: cleanText,
            locale: targetLocale,
          });
    }
    return {
      id: turn.id,
      sceneId: turn.sceneId,
      speaker: turn.speaker,
      anchorKind: turn.anchorKind,
      offsetSec: turn.offsetSec,
      actionId: turn.actionId,
      text: cleanText,
      spokenText: turn.spokenText,
      voice: ttsResolved.voice ?? "default",
      result: synth,
      words,
      durationMs: synth.audio.durationMs,
      wavPath,
    };
  };

  for (const scene of spec.scenes) {
    const turnsToSynth: StudioNarrationTurn[] =
      scene.turns.length > 0
        ? scene.turns
        : scene.narrationText.trim()
          ? [
              {
                id: `${scene.id}-t1`,
                sceneId: scene.id,
                speaker: "narrator",
                anchorKind: "scene",
                offsetSec: 0,
                text: scene.narrationText,
              },
            ]
          : [];
    const list: SynthesizedTurn[] = [];
    for (const turn of turnsToSynth) {
      const synth = await synthesizeTurn(turn);
      if (synth) list.push(synth);
    }
    if (list.length > 0) {
      sceneTurns.set(scene.id, list);
    }
  }

  // 2. Materialize all beats first (capture beats at natural cadence, stage beats sized for turns)
  const stitchInputs: StitchBeatInput[] = [];
  const allAuditErrors: string[] = [];
  let hasCaptureBeat = false;
  const hasStageBeat = spec.scenes.some((s) => s.visual.kind !== "capture");
  const sharedBrowser =
    hasStageBeat && !shouldDelegatePlaywrightToNode()
      ? await chromium.launch(resolveStudioChromiumLaunchOptions())
      : undefined;

  const probe = spec.scenes.some((s) => s.visual.kind === "capture" && s.visual.captureAudio)
    ? await probeEncoders({ ffmpegPath: options.ffmpegPath })
    : undefined;

  try {
    for (const scene of spec.scenes) {
      const explicitDur =
        scene.startSec !== null && scene.endSec !== null
          ? Math.max(0.5, scene.endSec - scene.startSec)
          : undefined;
      const turns = sceneTurns.get(scene.id) ?? [];
      const speechBudgetSec =
        turns.length > 0
          ? (turns.reduce((acc, t) => acc + t.durationMs, 0) +
              (turns.length - 1) * MIN_SPEECH_GAP_MS +
              550) /
            1000
          : 0;
      const stageDurSec = Math.max(
        explicitDur ?? scene.autoDurationSec ?? 3.2,
        speechBudgetSec,
        1.0,
      );
      const beatDir = path.join(beatsDir, `${scene.id}.fscene`);

      let resolvedBeatDir: string;
      let beatMinDurationMs: number | undefined;
      if (scene.visual.kind === "capture") {
        hasCaptureBeat = true;
        resolvedBeatDir = await renderCaptureBeat({
          projectDir,
          scene,
          outSceneDir: beatDir,
          durationSec: stageDurSec,
          aspect,
          defaultPacing: spec.pacing,
          turns,
          ffmpegPath: probe?.ffmpegPath ?? options.ffmpegPath,
        });

        const rawBundle = await readFSceneBundle(resolvedBeatDir);
        const currentTurns = sceneTurns.get(scene.id) ?? [];
        const hasExplicitAppTurn = currentTurns.some((t) => t.speaker === "app");
        if (!hasExplicitAppTurn && !options.noVoice) {
          const appSpeechActs = rawBundle.timeline.actionEvents.filter(
            (a) => a.metadata?.originalActionType === "app-speech",
          );
          if (appSpeechActs.length > 0) {
            const addedTurns: SynthesizedTurn[] = [...currentTurns];
            for (let i = 0; i < appSpeechActs.length; i++) {
              const ev = appSpeechActs[i];
              const spokenText =
                (typeof ev?.metadata?.text === "string" ? ev.metadata.text : ev?.label) ?? "";
              if (!ev || !spokenText.trim()) continue;
              const lang =
                typeof ev.metadata?.lang === "string" && ev.metadata.lang
                  ? ev.metadata.lang
                  : spec.locale;
              const synthApp = await synthesizeTurn(
                {
                  id: `${scene.id}-app-${i + 1}`,
                  sceneId: scene.id,
                  speaker: "app",
                  anchorKind: "offset",
                  offsetSec: ev.timestampMs / 1000,
                  text: spokenText,
                },
                lang,
              );
              if (synthApp) addedTurns.push(synthApp);
            }
            sceneTurns.set(scene.id, addedTurns);
          }
        }

        // Compute required duration across all turns anchored on this capture beat
        const finalSceneTurns = sceneTurns.get(scene.id) ?? [];
        if (finalSceneTurns.length > 0) {
          let cursorMs = -MIN_SPEECH_GAP_MS;
          for (const turn of finalSceneTurns) {
            let desiredMs = 150;
            if (turn.anchorKind === "offset") {
              desiredMs = Math.max(0, turn.offsetSec * 1000);
            } else if (turn.anchorKind === "action" && turn.actionId) {
              const act = rawBundle.timeline.actionEvents.find(
                (a) => a.id === turn.actionId || a.metadata?.actionId === turn.actionId,
              );
              desiredMs = act ? Math.max(0, act.timestampMs + turn.offsetSec * 1000) : 150;
            } else if (turn.anchorKind === "after") {
              desiredMs = Math.max(
                150,
                cursorMs + MIN_SPEECH_GAP_MS + Math.max(0, turn.offsetSec * 1000),
              );
            }
            const actualStart = Math.max(desiredMs, cursorMs + MIN_SPEECH_GAP_MS);
            cursorMs = actualStart + turn.durationMs;
          }
          const requiredMs = Math.max(rawBundle.manifest.durationMs, cursorMs + 350);
          if (requiredMs > rawBundle.manifest.durationMs) {
            beatMinDurationMs = Math.max(requiredMs, (explicitDur ?? 0) * 1000);
          }
        } else if (explicitDur) {
          beatMinDurationMs = Math.max(rawBundle.manifest.durationMs, explicitDur * 1000);
        }
      } else {
        const stageRes = await renderStageToFScene({
          projectDir,
          scene,
          brand,
          aspect,
          durationSec: stageDurSec,
          fps,
          outSceneDir: beatDir,
          browser: sharedBrowser,
        });
        allAuditErrors.push(...stageRes.audit.errors);
        resolvedBeatDir = stageRes.sceneDir;
      }

      const beatDisableZoom =
        scene.visual.kind === "capture" &&
        (scene.visual.cameraZoom === false ||
          (spec.cameraZoom === false && scene.visual.cameraZoom !== true));
      stitchInputs.push({
        id: scene.id,
        sceneDir: resolvedBeatDir,
        label: scene.visual.headline ?? scene.note ?? scene.id,
        minDurationMs: beatMinDurationMs,
        disableZoom: beatDisableZoom,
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

  // 3. Stitch into work/master.fscene & schedule collision-free multi-speaker audio
  const masterSceneDir = path.join(workDir, "master.fscene");
  let stitched = await stitchFSceneBundles({
    beats: stitchInputs,
    outSceneDir: masterSceneDir,
    sessionId: spec.slug,
    title: spec.title,
    fps,
  });

  let masterBundle = await readFSceneBundle(masterSceneDir);

  interface ScheduledTurn {
    readonly turn: SynthesizedTurn;
    readonly desiredStartMs: number;
    readonly driftMs: number;
    readonly actualStartMs: number;
    readonly actualEndMs: number;
  }

  const scheduleAllTurns = (
    spans: typeof stitched.spans,
    actionEvents: typeof masterBundle.timeline.actionEvents,
  ): ScheduledTurn[] => {
    const rawItems: Array<{ turn: SynthesizedTurn; sceneIdx: number; desiredStartMs: number }> = [];
    for (let sIdx = 0; sIdx < spans.length; sIdx++) {
      const span = spans[sIdx];
      if (!span) continue;
      const turns = sceneTurns.get(span.id) ?? [];
      let prevEndInSceneMs = span.startMs;
      for (const turn of turns) {
        let desiredStartMs = span.startMs + 150;
        if (turn.anchorKind === "offset") {
          desiredStartMs = span.startMs + Math.max(0, turn.offsetSec * 1000);
        } else if (turn.anchorKind === "action" && turn.actionId) {
          const matchAct = actionEvents.find(
            (a) =>
              a.id === `${span.id}-${turn.actionId}` ||
              (a.metadata?.actionId === turn.actionId &&
                a.timestampMs >= span.startMs - 1 &&
                a.timestampMs <= span.endMs + 1),
          );
          desiredStartMs = matchAct
            ? Math.max(span.startMs, matchAct.timestampMs + turn.offsetSec * 1000)
            : span.startMs + 150;
        } else if (turn.anchorKind === "after") {
          desiredStartMs =
            prevEndInSceneMs + MIN_SPEECH_GAP_MS + Math.max(0, turn.offsetSec * 1000);
        }
        prevEndInSceneMs = desiredStartMs + turn.durationMs;
        rawItems.push({ turn, sceneIdx: sIdx, desiredStartMs });
      }
    }

    rawItems.sort((a, b) => a.desiredStartMs - b.desiredStartMs || a.sceneIdx - b.sceneIdx);

    const out: ScheduledTurn[] = [];
    let lastEndMs = -MIN_SPEECH_GAP_MS;
    for (const item of rawItems) {
      const actualStartMs = Math.max(
        0,
        Math.round(Math.max(item.desiredStartMs, lastEndMs + MIN_SPEECH_GAP_MS)),
      );
      const actualEndMs = Math.round((actualStartMs + item.turn.durationMs) * 100) / 100;
      const driftMs = Math.round(Math.abs(actualStartMs - item.desiredStartMs) * 100) / 100;
      lastEndMs = actualEndMs;
      out.push({
        turn: item.turn,
        desiredStartMs: Math.round(item.desiredStartMs * 100) / 100,
        driftMs,
        actualStartMs,
        actualEndMs,
      });
    }
    return out;
  };

  let scheduledTurns = scheduleAllTurns(stitched.spans, masterBundle.timeline.actionEvents);
  const lastScheduledEndMs = scheduledTurns.at(-1)?.actualEndMs ?? 0;
  if (lastScheduledEndMs + 250 > masterBundle.manifest.durationMs && stitchInputs.length > 0) {
    const lastIdx = stitchInputs.length - 1;
    const lastSpan = stitched.spans[lastIdx];
    const lastBeat = stitchInputs[lastIdx];
    if (lastSpan && lastBeat) {
      const neededLastDurationMs = lastScheduledEndMs + 300 - lastSpan.startMs;
      stitchInputs[lastIdx] = {
        ...lastBeat,
        minDurationMs: Math.max(lastBeat.minDurationMs ?? 0, neededLastDurationMs),
      };
      stitched = await stitchFSceneBundles({
        beats: stitchInputs,
        outSceneDir: masterSceneDir,
        sessionId: spec.slug,
        title: spec.title,
        fps,
      });
      masterBundle = await readFSceneBundle(masterSceneDir);
      scheduledTurns = scheduleAllTurns(stitched.spans, masterBundle.timeline.actionEvents);
    }
  }

  // Sync script.md timings AFTER final stitching so scene durations reflect real captures & stretches
  if (options.syncScript !== false) {
    syncSceneTimingsToScript(
      path.join(projectDir, "script.md"),
      stitched.spans.map((s) => ({ id: s.id, startSec: s.startSec, endSec: s.endSec })),
    );
  }

  const sceneKindById = new Map(spec.scenes.map((sc) => [sc.id, sc.visual.kind]));
  fs.writeFileSync(
    path.join(workDir, "audio-schedule.json"),
    `${JSON.stringify(
      {
        minGapMs: MIN_SPEECH_GAP_MS,
        spans: stitched.spans.map((sp) => ({
          id: sp.id,
          isCapture: sceneKindById.get(sp.id) === "capture",
          startMs: sp.startMs,
          endMs: sp.endMs,
          rawDurationMs: sp.rawDurationMs,
          tailHoldMs: sp.tailHoldMs,
        })),
        intervals: scheduledTurns.map((s) => ({
          id: s.turn.id,
          sceneId: s.turn.sceneId,
          speaker: s.turn.speaker,
          anchorKind: s.turn.anchorKind,
          actionId: s.turn.actionId,
          desiredStartMs: s.desiredStartMs,
          driftMs: s.driftMs,
          startMs: s.actualStartMs,
          endMs: s.actualEndMs,
          text: s.turn.text,
        })),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const masterCaptions: FSceneCaptionSegment[] = [];
  const narrationMixCues: MixNarrationCueInput[] = [];
  const sceneWordLookup = new Map<string, FSceneWordTiming[]>();

  for (const item of scheduledTurns) {
    const { turn, actualStartMs, actualEndMs } = item;
    const offsetWords = turn.words.map((w) => ({
      ...w,
      startMs: Math.round((actualStartMs + w.startMs) * 100) / 100,
      endMs: Math.round((actualStartMs + w.endMs) * 100) / 100,
    }));
    const existingWords = sceneWordLookup.get(turn.sceneId) ?? [];
    sceneWordLookup.set(turn.sceneId, [...existingWords, ...offsetWords]);

    const segs = buildCaptionSegmentsFromWordTimings(offsetWords, { maxWordsPerSegment: 6 }).map(
      (seg, idx) => ({
        ...seg,
        id: `${turn.id}-${idx + 1}`,
        speaker: turn.speaker,
        speakerColor: resolveSpeakerColor(turn.speaker),
      }),
    );
    masterCaptions.push(...segs);
    masterBundle.timeline.narrationCues.push({
      id: turn.id,
      timestampMs: actualStartMs,
      endTimestampMs: actualEndMs,
      text: turn.text,
      locale: spec.locale,
      voice: turn.voice,
      holdStrategy: "stretch-idle",
    });
    narrationMixCues.push({
      id: turn.id,
      startMs: actualStartMs,
      audioPath: turn.wavPath,
      gainDb: 0,
      ducksBgm: true,
      role: "speech",
    });
  }

  for (const sysTrack of masterBundle.manifest.tracks.audio) {
    if (sysTrack.kind !== "system") continue;
    const sysAudioAbs = path.join(masterSceneDir, sysTrack.path);
    if (!fs.existsSync(sysAudioAbs)) continue;
    narrationMixCues.push({
      id: sysTrack.id,
      startMs: sysTrack.startMs ?? 0,
      audioPath: sysAudioAbs,
      gainDb: -2,
      ducksBgm: true,
      role: "app",
    });
  }

  const captionsEnabled =
    !options.noCaptions &&
    (spec.captions === "on" || (spec.captions === "auto" && masterCaptions.length > 0));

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
      ducksBgm: false,
      role: "sfx",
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
        ducksBgm: false,
        role: "bgm",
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
      truePeakCeilingDb: -1.2,
      bgmBaseGainDb: narrationMixCues.some((c) => c.ducksBgm) ? spec.musicLevelDb : -10,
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

  const anyCaptureZoomEnabled = spec.scenes.some(
    (s) => s.visual.kind === "capture" && s.visual.cameraZoom !== false,
  );
  const enableCameraZoom = spec.cameraZoom !== undefined ? spec.cameraZoom : anyCaptureZoomEnabled;
  const idleHoldMotion: IdleHoldMotionMode =
    spec.idleHoldMotion ?? brand.idleHoldMotion ?? (enableCameraZoom ? "subtle" : "none");

  const rendered = await renderScene({
    sceneDir: masterSceneDir,
    outputPath,
    aspect,
    format: "mp4-auto",
    fps,
    brandKit,
    enableCameraZoom,
    idleHoldMotion,
    captionLocale: captionsEnabled ? spec.locale : undefined,
    ffmpegPath: options.ffmpegPath,
    verify: true,
    audioPath: masterMixPath,
  });

  pruneRenders(rendersDir, spec.slug, outputPath, !draft);

  const publishPack = await generatePublishPack({
    projectDir,
    videoPath: rendered.outputPath,
    brand: options.brand ?? spec.brandPresetOrPath,
    thumbnail: Boolean(options.thumbnail),
    ffmpegPath: options.ffmpegPath,
  });

  let artifacts: StudioRenderResult["artifacts"] = {
    chaptersPath: publishPack.chaptersPath,
    ...(publishPack.thumbnailPath ? { thumbnailPath: publishPack.thumbnailPath } : {}),
  };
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
    artifacts = {
      ...artifacts,
      sopDir,
      interactiveDir,
      scormZip,
    };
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
