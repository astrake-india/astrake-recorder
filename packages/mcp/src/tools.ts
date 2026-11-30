import fs from "node:fs";
import path from "node:path";
import type { WebRecorderAction } from "@astrake/recorder-capture-web";
import {
  emitInteractiveEmbed,
  emitScormPackage,
  emitSopGuide,
  emitVideoSuite,
} from "@astrake/recorder-emitters";
import {
  type MultiAspectOutputSpec,
  type OutputFormat,
  type RenderAspect,
  renderMultiAspect,
  renderScene,
  synthesizeAmbientBed,
  synthesizeSfxTrack,
} from "@astrake/recorder-native-bridge";
import { BrandKitSchema, DEFAULT_BRAND_KIT } from "@astrake/recorder-shared";
import {
  type StudioAspect,
  type StudioMode,
  ingestMediaClip,
  ingestMediaImage,
  previewStudioProject,
  renderStudioProject,
  runStudioQa,
  scaffoldStudioProject,
} from "@astrake/recorder-studio";
import { fromPlaywrightTrace } from "@astrake/recorder-trace-importer";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { collectDoctorReport } from "./doctor.js";
import { narrateSceneBundle } from "./narrate.js";
import type { McpRecordingSessionManager } from "./session-manager.js";

function jsonContent(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorContent(prefix: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: "text" as const,
        text: `${prefix}: ${message}`,
      },
    ],
    isError: true as const,
  };
}

function resolveSceneDirFromPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    return resolved;
  }
  if (path.basename(resolved).toLowerCase() === "manifest.json") {
    return path.dirname(resolved);
  }
  const stem = resolved.replace(/\.(webm|mkv|mp4|fscene)$/i, "");
  const siblingScene = `${stem}.fscene`;
  if (fs.existsSync(siblingScene) && fs.statSync(siblingScene).isDirectory()) {
    return siblingScene;
  }
  throw new Error(
    `Expected an .fscene directory or manifest.json path, got "${inputPath}". Use record_page or import_playwright_trace to produce an .fscene v1 bundle.`,
  );
}

const WebActionSchema = z.object({
  type: z
    .enum([
      "wait",
      "scroll",
      "click",
      "hover",
      "type",
      "pinInput",
      "datePicker",
      "clear",
      "upload",
      "press",
      "select",
      "autocomplete",
      "navigate",
      "waitForSelector",
      "assertVisible",
      "assertUrl",
      "assertText",
      "evaluate",
    ])
    .describe("Type of action to perform"),
  selector: z.string().optional().describe("CSS selector for target element"),
  text: z.string().optional().describe("Text to type (for type action)"),
  date: z
    .string()
    .optional()
    .describe('Target date ("today", "+Nd", "-Nd", or "YYYY-MM-DD") for datePicker'),
  pin: z.string().optional().describe("6-digit PIN string (for pinInput action)"),
  mode: z
    .enum(["inputs", "keypad", "type", "calendar"])
    .optional()
    .describe("Mode for pinInput or datePicker"),
  pace: z
    .enum([
      "intro",
      "field",
      "select",
      "click",
      "modal",
      "submit",
      "page",
      "scroll",
      "inspect",
      "closing",
    ])
    .optional()
    .describe("Semantic pacing tier overriding default Calm Training beat"),
  paceOverride: z.boolean().optional().describe("Honors explicit ms/pauseAfter when true"),
  clear: z.boolean().optional().describe("Clear input before typing"),
  masked: z.boolean().optional().describe("Mask typed keystrokes in telemetry and HUD"),
  files: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("File path(s) to upload"),
  key: z.string().optional().describe("Key to press (for press action)"),
  value: z.string().optional().describe("Option value to select"),
  label: z.string().optional().describe("Option visible label to select"),
  query: z.string().optional().describe("Search query to type into an autocomplete combobox"),
  optionText: z.string().optional().describe("Option text to select from autocomplete results"),
  inputSelector: z
    .string()
    .optional()
    .describe("Custom input selector inside autocomplete popover"),
  searchWait: z.number().optional().describe("Milliseconds to wait for autocomplete results"),
  url: z.string().optional().describe("URL to navigate to"),
  includes: z.string().optional().describe("Expected URL substring for assertUrl"),
  regex: z.string().optional().describe("Expected URL regex for assertUrl"),
  contains: z.string().optional().describe("Expected text substring for assertText"),
  ms: z.number().optional().describe("Milliseconds to wait"),
  x: z.number().optional().describe("Horizontal scroll pixels"),
  y: z.number().optional().describe("Vertical scroll pixels"),
  smooth: z.boolean().optional().describe("Use smooth scrolling"),
  delay: z.number().optional().describe("Delay between keystrokes in ms"),
  pauseAfter: z.number().optional().describe("Pause after action in ms"),
  state: z.enum(["attached", "detached", "visible", "hidden"]).optional(),
  timeout: z.number().optional().describe("Timeout in ms"),
  script: z.string().optional().describe("JS code to evaluate in page"),
  zoom: z
    .boolean()
    .optional()
    .describe("Opt-in: set true to smoothly zoom/pan into this action during studio render"),
  keypadSelectorTemplate: z
    .string()
    .optional()
    .describe("Selector template containing {digit} for keypad pinInput mode"),
});

function normalizeLegacyAction(raw: z.infer<typeof WebActionSchema>): WebRecorderAction {
  if (raw.type === "pinInput" && raw.mode === "inputs") {
    return { ...raw, mode: "type" } as WebRecorderAction;
  }
  return raw as WebRecorderAction;
}

const SpringSchema = z.object({
  stiffness: z.number().positive().optional(),
  damping: z.number().positive().optional(),
  mass: z.number().positive().optional(),
  maxZoom: z.number().min(1).optional(),
});

const AspectEnum = z.string().describe('Target aspect ("16:9", "9:16", "1:1", or "WxH")');
const FormatEnum = z.enum(["mp4-h264", "mp4-av1", "mp4-auto", "gif", "webp"]);

export function registerRecorderMcpTools(
  server: McpServer,
  sessionManager: McpRecordingSessionManager,
): void {
  // 1. Legacy Tool: record_page
  server.registerTool(
    "record_page",
    {
      description:
        "Launch a browser, navigate to a URL, and start Direct CDP .fscene v1 capture. Returns a sessionId to interact with or stop the recording.",
      inputSchema: {
        url: z.string().url().describe("The URL to navigate to and record"),
        outputDir: z
          .string()
          .optional()
          .describe("Directory to save the .fscene bundle (default: ./recordings)"),
        width: z.number().int().positive().optional().describe("Viewport width in CSS pixels"),
        height: z.number().int().positive().optional().describe("Viewport height in CSS pixels"),
        preset: z
          .enum(["desktop", "mobile"])
          .optional()
          .default("desktop")
          .describe("Viewport preset: desktop (1280x720) or mobile (390x844 @ 2x DPR)"),
        uiPreset: z
          .enum(["generic-web", "reka-ui", "ionic-vue"])
          .optional()
          .default("generic-web")
          .describe("UI framework preset for hydration, skeleton, dialog, and calendar selectors"),
        theme: z
          .enum(["dark", "light"])
          .optional()
          .default("dark")
          .describe("Color scheme theme to inject before Frame 0"),
        allowSse: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow unsolicited SSE notification popups during capture"),
        strict: z
          .boolean()
          .optional()
          .default(true)
          .describe("Fail fast on uncaught pageerror, console.error, or HTTP >=400 API responses"),
        fps: z.number().positive().optional().default(60).describe("Nominal capture frame rate"),
        filename: z.string().optional().describe("Custom base name for the .fscene bundle"),
        initStorage: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional localStorage key-value pairs to pre-inject before Frame 0"),
        headless: z.boolean().optional().describe("Run Chromium in headless mode (default true)"),
      },
    },
    async (args) => {
      try {
        const result = await sessionManager.start({
          url: args.url,
          outputDir: args.outputDir ?? "./recordings",
          width: args.width,
          height: args.height,
          preset: args.preset,
          uiPreset: args.uiPreset,
          theme: args.theme,
          allowSse: args.allowSse,
          strict: args.strict,
          fps: args.fps,
          filename: args.filename,
          initStorage: args.initStorage ?? null,
          headless: args.headless,
        });
        return jsonContent({
          status: "recording",
          ...result,
        });
      } catch (err) {
        return errorContent("Error starting recording", err);
      }
    },
  );

  // 2. Legacy Tool: interact_page
  server.registerTool(
    "interact_page",
    {
      description:
        "Perform paced actions (click, scroll, type, clear, select, autocomplete, pinInput, datePicker, upload, wait, hover, press, navigate, assertVisible, assertUrl, assertText, evaluate) on the page currently being recorded.",
      inputSchema: {
        sessionId: z.string().min(1).describe("The sessionId returned by record_page"),
        actions: z
          .array(WebActionSchema)
          .describe("Ordered list of actions to perform on the page"),
      },
    },
    async ({ sessionId, actions }) => {
      try {
        const normalized = actions.map(normalizeLegacyAction);
        const completed = await sessionManager.interact(sessionId, normalized);
        return jsonContent({ sessionId, actionsCompleted: completed });
      } catch (err) {
        return errorContent("Error interacting with page", err);
      }
    },
  );

  // 3. Legacy Tool: stop_recording
  server.registerTool(
    "stop_recording",
    {
      description:
        "Stop an active recording session, finalize its .fscene v1 bundle, and optionally render an MP4 via the native Rust/FFmpeg studio compositor.",
      inputSchema: {
        sessionId: z.string().min(1).describe("The sessionId returned by record_page"),
        convertToMp4: z
          .boolean()
          .optional()
          .default(true)
          .describe("Render the .fscene bundle to MP4 automatically"),
        keepScene: z
          .boolean()
          .optional()
          .default(true)
          .describe("Retain the intermediate .fscene v1 bundle on disk"),
        keepWebm: z
          .boolean()
          .optional()
          .default(false)
          .describe("Legacy flag preserved for compatibility"),
        fps: z.number().positive().optional().default(30).describe("Output frame rate"),
        aspect: AspectEnum.optional().default("16:9"),
        effect: z
          .enum(["tooltip", "bubble", "magnify", "zoom", "none"])
          .optional()
          .default("zoom")
          .describe("Visual effect mode mapped to spring camera zoom"),
        zoom: z.boolean().optional().default(true).describe("Enable spring camera zoom"),
        zoomLevel: z
          .number()
          .min(1)
          .optional()
          .default(1.4)
          .describe("Maximum spring zoom scale factor"),
        brandKit: BrandKitSchema.partial().optional().describe("Optional Brand Kit overrides"),
        preferredEncoder: z.string().optional().describe("Preferred hardware/LGPL encoder name"),
      },
    },
    async (args) => {
      try {
        const stopped = await sessionManager.stop(args.sessionId);
        const effect = args.zoom === false ? "none" : (args.effect ?? "zoom");

        if (!args.convertToMp4) {
          return jsonContent({
            status: "completed",
            sessionId: stopped.sessionId,
            bundleDir: stopped.bundleDir,
            manifestPath: stopped.manifestPath,
            timelinePath: stopped.timelinePath,
            format: "fscene",
            diagnostics: stopped.diagnostics,
            captureStats: stopped.captureStats,
          });
        }

        const outBase = stopped.bundleDir.replace(/\.fscene$/i, "");
        const mp4Path = `${outBase}.mp4`;
        const renderResult = await renderScene({
          sceneDir: stopped.bundleDir,
          outputPath: mp4Path,
          aspect: args.aspect as RenderAspect,
          format: "mp4-auto",
          fps: args.fps,
          brandKit: args.brandKit ?? DEFAULT_BRAND_KIT,
          enableCameraZoom: effect !== "none",
          spring: { maxZoom: args.zoomLevel },
          preferredEncoder: args.preferredEncoder,
          verify: true,
        });

        const stat = fs.statSync(renderResult.outputPath);
        const sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
        const zoomApplied =
          effect !== "none" && stopped.timeline.actionEvents.some((ev) => Boolean(ev.rect));

        if (!args.keepScene) {
          fs.rmSync(stopped.bundleDir, { recursive: true, force: true });
        }

        return jsonContent({
          status: "completed",
          sessionId: stopped.sessionId,
          bundleDir: args.keepScene ? stopped.bundleDir : null,
          videoPath: renderResult.outputPath,
          format: "mp4",
          encoderUsed: renderResult.encoderUsed,
          zoomApplied,
          sizeMB: `${sizeMB} MB`,
          diagnostics: stopped.diagnostics,
          captureStats: stopped.captureStats,
          verification: renderResult.verification,
        });
      } catch (err) {
        return errorContent("Error stopping recording", err);
      }
    },
  );

  // 4. Legacy Tool: convert_to_mp4
  server.registerTool(
    "convert_to_mp4",
    {
      description:
        "Render an .fscene v1 bundle (or manifest.json) to MP4 using hardware or LGPL software encoders in the Rust/FFmpeg compositor.",
      inputSchema: {
        inputPath: z
          .string()
          .min(1)
          .describe("Path to an .fscene bundle directory or manifest.json"),
        outputPath: z.string().optional().describe("Destination path for the rendered MP4"),
        fps: z.number().positive().optional().default(30).describe("Output frame rate"),
        aspect: AspectEnum.optional().default("16:9"),
        format: z
          .enum(["mp4-h264", "mp4-av1", "mp4-auto"])
          .optional()
          .default("mp4-auto")
          .describe("MP4 codec variant"),
        preferredEncoder: z.string().optional().describe("Preferred hardware/LGPL encoder"),
        verify: z.boolean().optional().default(true).describe("Verify output via ffprobe"),
        crf: z.number().optional().describe("Legacy quality hint (accepted for compatibility)"),
        preset: z.string().optional().describe("Legacy preset hint (accepted for compatibility)"),
        deleteOriginal: z
          .boolean()
          .optional()
          .default(false)
          .describe("Delete the source .fscene directory after successful render"),
      },
    },
    async (args) => {
      try {
        const sceneDir = resolveSceneDirFromPath(args.inputPath);
        const outPath = args.outputPath
          ? path.resolve(args.outputPath)
          : `${sceneDir.replace(/\.fscene$/i, "")}.mp4`;

        const result = await renderScene({
          sceneDir,
          outputPath: outPath,
          aspect: args.aspect as RenderAspect,
          format: args.format,
          fps: args.fps,
          enableCameraZoom: false,
          preferredEncoder: args.preferredEncoder,
          verify: args.verify,
        });

        if (args.deleteOriginal && fs.existsSync(sceneDir)) {
          fs.rmSync(sceneDir, { recursive: true, force: true });
        }

        return jsonContent({
          status: "converted",
          sceneDir,
          ...result,
        });
      } catch (err) {
        return errorContent("Error converting bundle to MP4", err);
      }
    },
  );

  // 5. Legacy Tool: cinematic_export
  server.registerTool(
    "cinematic_export",
    {
      description:
        "Render an .fscene v1 bundle with studio Brand Kit framing, spring camera zoom, cursor physics, and motion blur.",
      inputSchema: {
        sceneDir: z.string().optional().describe("Path to the .fscene v1 bundle directory"),
        videoPath: z
          .string()
          .optional()
          .describe("Legacy alias: path to .fscene directory or sibling recording path"),
        timelinePath: z.string().optional().describe("Legacy optional timeline path"),
        outputPath: z.string().optional().describe("Output path for the studio MP4"),
        effect: z
          .enum(["tooltip", "bubble", "magnify", "zoom"])
          .optional()
          .default("zoom")
          .describe("Visual effect mode"),
        zoomLevel: z
          .number()
          .min(1)
          .optional()
          .default(1.4)
          .describe("Spring camera max zoom scale factor"),
        fps: z.number().positive().optional().default(30).describe("Output frame rate"),
        aspect: AspectEnum.optional().default("16:9"),
        brandKit: BrandKitSchema.partial().optional().describe("Brand Kit overrides"),
        enableCameraZoom: z.boolean().optional().default(true),
        verify: z.boolean().optional().default(true),
        crf: z.number().optional().describe("Legacy quality hint (accepted for compatibility)"),
      },
    },
    async (args) => {
      try {
        const rawSource = args.sceneDir ?? args.videoPath;
        if (!rawSource) {
          throw new Error("Provide sceneDir (or legacy videoPath) pointing to an .fscene bundle.");
        }
        const sceneDir = resolveSceneDirFromPath(rawSource);
        const effectMode = args.effect ?? "zoom";
        const outFile = args.outputPath
          ? path.resolve(args.outputPath)
          : `${sceneDir.replace(/\.fscene$/i, "")}-${effectMode}.mp4`;

        const result = await renderScene({
          sceneDir,
          outputPath: outFile,
          aspect: args.aspect as RenderAspect,
          format: "mp4-auto",
          fps: args.fps,
          brandKit: args.brandKit ? { ...DEFAULT_BRAND_KIT, ...args.brandKit } : DEFAULT_BRAND_KIT,
          spring: { maxZoom: args.zoomLevel },
          enableCameraZoom: args.enableCameraZoom,
          verify: args.verify,
        });

        return jsonContent({
          status: "exported",
          effect: effectMode,
          zoomLevel: args.zoomLevel,
          sceneDir,
          ...result,
        });
      } catch (err) {
        return errorContent("Error in cinematic export", err);
      }
    },
  );

  // 6. Modern Tool: render_studio
  server.registerTool(
    "render_studio",
    {
      description:
        "Render one or multiple aspect ratios (16:9, 9:16, 1:1, WxH) and formats (mp4-h264, mp4-av1, gif, webp) from a single .fscene v1 bundle with full Brand Kit & spring camera physics.",
      inputSchema: {
        sceneDir: z.string().min(1).describe("Path to the .fscene v1 bundle directory"),
        outputPath: z.string().optional().describe("Output file path for single-aspect render"),
        outputDir: z
          .string()
          .optional()
          .describe("Output directory for multi-aspect renders (when aspects[] is provided)"),
        aspect: AspectEnum.optional().default("16:9"),
        aspects: z
          .array(AspectEnum)
          .optional()
          .describe('Multiple target aspects (e.g. ["16:9", "9:16", "1:1"])'),
        format: FormatEnum.optional().default("mp4-auto"),
        fps: z.number().positive().optional().default(30),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        brandKit: BrandKitSchema.partial().optional(),
        spring: SpringSchema.optional(),
        enableCameraZoom: z.boolean().optional().default(true),
        captionLocale: z.string().optional(),
        audioPath: z.string().optional(),
        preferredEncoder: z.string().optional(),
        ffmpegPath: z.string().optional(),
        verify: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const sceneDir = resolveSceneDirFromPath(args.sceneDir);
        const brandKit = args.brandKit
          ? { ...DEFAULT_BRAND_KIT, ...args.brandKit }
          : DEFAULT_BRAND_KIT;

        if (args.aspects && args.aspects.length > 0) {
          const outDir = path.resolve(args.outputDir ?? path.dirname(sceneDir));
          fs.mkdirSync(outDir, { recursive: true });
          const ext = args.format === "gif" ? "gif" : args.format === "webp" ? "webp" : "mp4";
          const outputs: MultiAspectOutputSpec[] = args.aspects.map((aspect) => {
            const slug = aspect.replace(/[^a-zA-Z0-9]+/g, "x");
            return {
              aspect: aspect as RenderAspect,
              outputPath: path.join(outDir, `studio-${slug}.${ext}`),
              format: args.format as OutputFormat,
              ...(args.audioPath ? { audioPath: path.resolve(args.audioPath) } : {}),
            };
          });
          const multi = await renderMultiAspect({
            sceneDir,
            outputs,
            fps: args.fps,
            brandKit,
            spring: args.spring,
            enableCameraZoom: args.enableCameraZoom,
            captionLocale: args.captionLocale,
            ffmpegPath: args.ffmpegPath,
            preferredEncoder: args.preferredEncoder,
            verify: args.verify,
            audioPath: args.audioPath ? path.resolve(args.audioPath) : undefined,
          });
          return jsonContent({ status: "rendered", mode: "multi-aspect", sceneDir, ...multi });
        }

        const ext = args.format === "gif" ? "gif" : args.format === "webp" ? "webp" : "mp4";
        const outputPath = args.outputPath
          ? path.resolve(args.outputPath)
          : path.join(path.resolve(args.outputDir ?? path.dirname(sceneDir)), `studio.${ext}`);

        const single = await renderScene({
          sceneDir,
          outputPath,
          aspect: args.aspect as RenderAspect,
          width: args.width,
          height: args.height,
          format: args.format as OutputFormat,
          fps: args.fps,
          brandKit,
          spring: args.spring,
          enableCameraZoom: args.enableCameraZoom,
          captionLocale: args.captionLocale,
          ffmpegPath: args.ffmpegPath,
          preferredEncoder: args.preferredEncoder,
          verify: args.verify,
          audioPath: args.audioPath ? path.resolve(args.audioPath) : undefined,
        });
        return jsonContent({ status: "rendered", mode: "single", sceneDir, result: single });
      } catch (err) {
        return errorContent("Error rendering studio output", err);
      }
    },
  );

  // 7. Modern Tool: narrate_scene
  server.registerTool(
    "narrate_scene",
    {
      description:
        "Synthesize local CPU ONNX voiceover narration, align word-level captions (.vtt/.srt/.json), plan idle-hold time-stretch, and mix a -14 LUFS master audio track into an .fscene v1 bundle.",
      inputSchema: {
        sceneDir: z.string().min(1).describe("Path to the .fscene v1 bundle directory"),
        cues: z
          .array(
            z.object({
              id: z.string().min(1),
              timestampMs: z.number().nonnegative(),
              endTimestampMs: z.number().nonnegative().optional(),
              narrate: z.union([z.string(), z.record(z.string(), z.string())]),
              voice: z.string().optional(),
              actionEventId: z.string().optional(),
              holdStrategy: z.enum(["stretch-idle", "trim", "overlap-warn"]).optional(),
            }),
          )
          .optional()
          .describe("Narration cues (defaults to timeline.narrationCues if omitted)"),
        locale: z.string().optional().default("en-US"),
        fallbackLocale: z.string().optional().default("en-US"),
        voice: z.string().optional(),
        speed: z.number().min(0.5).max(2.0).optional().default(1.0),
        modelsDir: z.string().optional(),
        allowOfflineFallback: z.boolean().optional().default(true),
        bgmPath: z.string().optional(),
        targetLufs: z.number().optional().default(-14.0),
        applyTimeStretch: z.boolean().optional().default(true),
        fps: z.number().positive().optional(),
        writeArtifacts: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const result = await narrateSceneBundle({
          ...args,
          sceneDir: resolveSceneDirFromPath(args.sceneDir),
        });
        return jsonContent({ status: "narrated", ...result });
      } catch (err) {
        return errorContent("Error narrating scene", err);
      }
    },
  );

  // 8. Modern Tool: emit_artifacts
  server.registerTool(
    "emit_artifacts",
    {
      description:
        "Emit deliverables (SOP Markdown/HTML guides, Interactive clickable HTML embed, SCORM 1.2/2004/xAPI LMS .zip package, and/or Video Suite) from an .fscene v1 bundle.",
      inputSchema: {
        sceneDir: z.string().min(1).describe("Path to the .fscene v1 bundle directory"),
        outputDir: z.string().min(1).describe("Output directory for emitted artifacts"),
        targets: z
          .array(z.enum(["video-suite", "sop", "interactive", "scorm"]))
          .optional()
          .default(["sop", "interactive", "scorm"]),
        locale: z.string().optional().default("en-US"),
        title: z.string().optional(),
        brandKit: BrandKitSchema.partial().optional(),
        videoPath: z.string().optional(),
        audioPath: z.string().optional(),
        sopFlavor: z
          .enum(["generic", "docusaurus", "mintlify", "gitbook", "confluence", "notion"])
          .optional()
          .default("generic"),
        scormStandard: z.enum(["scorm-1.2", "scorm-2004", "xapi"]).optional().default("scorm-2004"),
        videoVariants: z
          .array(
            z.enum([
              "plain",
              "studio-16x9",
              "reels-9x16",
              "social-1x1",
              "preview-gif",
              "preview-webp",
            ]),
          )
          .optional(),
      },
    },
    async (args) => {
      try {
        const sceneDir = resolveSceneDirFromPath(args.sceneDir);
        const outDir = path.resolve(args.outputDir);
        fs.mkdirSync(outDir, { recursive: true });

        const outputs: Record<string, unknown> = {};
        const targets = new Set(args.targets);

        if (targets.has("video-suite")) {
          outputs.videoSuite = await emitVideoSuite(sceneDir, path.join(outDir, "videos"), {
            variants: args.videoVariants,
            brandKit: args.brandKit,
            captionLocale: args.locale,
            audioPath: args.audioPath ? path.resolve(args.audioPath) : undefined,
          });
        }
        if (targets.has("sop")) {
          outputs.sop = await emitSopGuide(sceneDir, path.join(outDir, "sop"), {
            title: args.title,
            locale: args.locale,
            markdownFlavor: args.sopFlavor,
          });
        }
        if (targets.has("interactive")) {
          outputs.interactive = await emitInteractiveEmbed(
            sceneDir,
            path.join(outDir, "interactive"),
            {
              title: args.title,
              locale: args.locale,
            },
          );
        }
        if (targets.has("scorm")) {
          outputs.scorm = await emitScormPackage(sceneDir, path.join(outDir, "scorm-package.zip"), {
            title: args.title,
            locale: args.locale,
            standard: args.scormStandard,
            videoPath: args.videoPath ? path.resolve(args.videoPath) : undefined,
          });
        }

        return jsonContent({
          status: "emitted",
          sceneDir,
          outputDir: outDir,
          outputs,
        });
      } catch (err) {
        return errorContent("Error emitting artifacts", err);
      }
    },
  );

  // 9. Modern Tool: import_playwright_trace
  server.registerTool(
    "import_playwright_trace",
    {
      description:
        "Import an existing Playwright trace.zip into an .fscene v1 bundle with idle wait compression and synthesized 60Hz cursor trajectory.",
      inputSchema: {
        traceZipPath: z.string().min(1).describe("Path to Playwright trace.zip"),
        outputDir: z.string().min(1).describe("Destination .fscene bundle directory"),
        sessionId: z.string().optional(),
        title: z.string().optional(),
        url: z.string().optional(),
        nominalFps: z.number().positive().optional().default(60),
        idleThresholdMs: z.number().nonnegative().optional().default(600),
        deadGapSpeedup: z.number().positive().optional().default(6),
        minCollapsedGapMs: z.number().nonnegative().optional().default(120),
        defaultViewport: z
          .object({
            width: z.number().int().positive(),
            height: z.number().int().positive(),
            deviceScaleFactor: z.number().positive().optional(),
          })
          .optional(),
        computeSha256: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const imported = await fromPlaywrightTrace(
          path.resolve(args.traceZipPath),
          path.resolve(args.outputDir),
          {
            sessionId: args.sessionId,
            title: args.title,
            url: args.url,
            nominalFps: args.nominalFps,
            idleThresholdMs: args.idleThresholdMs,
            deadGapSpeedup: args.deadGapSpeedup,
            minCollapsedGapMs: args.minCollapsedGapMs,
            defaultViewport: args.defaultViewport,
            computeSha256: args.computeSha256,
          },
        );
        return jsonContent({
          status: "imported",
          bundleDir: imported.bundleDir,
          manifestPath: imported.manifestPath,
          timelinePath: imported.timelinePath,
          stats: imported.stats,
        });
      } catch (err) {
        return errorContent("Error importing Playwright trace", err);
      }
    },
  );

  // 10. Modern Tool: doctor
  server.registerTool(
    "doctor",
    {
      description:
        "Inspect native Rust .node addon availability, probed LGPL/hardware encoders, Playwright Chromium, desktop/mobile capture capabilities, and local AI model cache.",
      inputSchema: {
        modelsDir: z.string().optional().describe("Optional custom AI models directory"),
        ffmpegPath: z.string().optional().describe("Optional ffmpeg binary override"),
      },
    },
    async (args) => {
      try {
        const report = await collectDoctorReport(args);
        return jsonContent(report);
      } catch (err) {
        return errorContent("Error running doctor", err);
      }
    },
  );

  // 11. Studio Init
  server.registerTool(
    "studio_init",
    {
      description:
        "Scaffold a /product-video studio project directory with script.md, brand.json, and workspace folders.",
      inputSchema: {
        projectDir: z.string().describe("Target directory for the studio project"),
        mode: z
          .enum(["demo", "walkthrough", "presentation", "showcase", "ad"])
          .optional()
          .default("demo"),
        aspect: z.enum(["16:9", "9:16", "1:1"]).optional().default("16:9"),
        brand: z.string().optional().describe("Brand preset name or path to brand.json"),
        title: z.string().optional().describe("Opening headline/title"),
        voice: z
          .string()
          .optional()
          .describe("Voice spec (e.g., kokoro:af_heart, gemini:Kore, none)"),
      },
    },
    async (args) => {
      try {
        const res = scaffoldStudioProject(args.projectDir, {
          mode: args.mode as StudioMode,
          aspect: args.aspect as StudioAspect,
          brand: args.brand,
          title: args.title,
          voice: args.voice,
        });
        return jsonContent({ status: "initialized", ...res });
      } catch (err) {
        return errorContent("Error initializing studio project", err);
      }
    },
  );

  // 12. Studio Preview
  server.registerTool(
    "studio_preview",
    {
      description:
        "Render a fast ~3s tiled preview contact sheet (work/preview/contact.jpg) for visual inspection before full rendering.",
      inputSchema: {
        projectDir: z.string().describe("Studio project directory containing script.md"),
        brand: z.string().optional(),
        aspect: z.enum(["16:9", "9:16", "1:1"]).optional(),
        frameCount: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      try {
        const res = await previewStudioProject({
          projectDir: args.projectDir,
          brand: args.brand,
          aspect: args.aspect as StudioAspect | undefined,
          frameCount: args.frameCount,
        });
        return jsonContent({ status: "previewed", ...res });
      } catch (err) {
        return errorContent("Error previewing studio project", err);
      }
    },
  );

  // 13. Studio Render
  server.registerTool(
    "studio_render",
    {
      description:
        "Render a studio project (script.md + live captures + conceptual stages + narration + procedural Rust SFX/BGM) into MP4 and optional SOP/interactive/SCORM deliverables.",
      inputSchema: {
        projectDir: z.string(),
        brand: z.string().optional(),
        aspect: z.enum(["16:9", "9:16", "1:1"]).optional(),
        draft: z.boolean().optional().default(false),
        noVoice: z.boolean().optional().default(false),
        noCaptions: z.boolean().optional().default(false),
        allowLocaleFallback: z.boolean().optional().default(false),
        emitFormats: z.array(z.enum(["sop", "interactive", "scorm"])).optional(),
      },
    },
    async (args) => {
      try {
        const res = await renderStudioProject({
          projectDir: args.projectDir,
          brand: args.brand,
          aspect: args.aspect as StudioAspect | undefined,
          draft: args.draft,
          noVoice: args.noVoice,
          noCaptions: args.noCaptions,
          allowLocaleFallback: args.allowLocaleFallback,
          emitFormats: args.emitFormats,
        });
        return jsonContent({ status: "rendered", ...res });
      } catch (err) {
        return errorContent("Error rendering studio project", err);
      }
    },
  );

  // 14. Studio QA
  server.registerTool(
    "studio_qa",
    {
      description:
        "Run the 11-check automated studio QA gate (dimensions, fps, audio, A/V sync, duration cap, loudness, true peak, black frames, motion liveliness, DOM layout/contrast, narration overlap) and export contact.jpg + opening.jpg.",
      inputSchema: {
        projectDir: z.string(),
        videoPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const report = await runStudioQa({
          projectDir: args.projectDir,
          videoPath: args.videoPath,
        });
        return jsonContent({ status: report.passed ? "passed" : "failed", ...report });
      } catch (err) {
        return errorContent("Error running studio QA", err);
      }
    },
  );

  // 15. Studio Media
  server.registerTool(
    "studio_media",
    {
      description:
        "Normalize local, URL, or Wikimedia image/video assets into a studio project media/ folder and record attribution in work/media-sources.json.",
      inputSchema: {
        kind: z.enum(["image", "clip"]),
        source: z.string(),
        outPath: z.string(),
        credit: z.string().optional(),
        startSec: z.number().nonnegative().optional(),
        durationSec: z.number().positive().optional(),
      },
    },
    async (args) => {
      try {
        const entry =
          args.kind === "image"
            ? await ingestMediaImage({
                source: args.source,
                outPath: args.outPath,
                credit: args.credit,
              })
            : await ingestMediaClip({
                source: args.source,
                outPath: args.outPath,
                credit: args.credit,
                startSec: args.startSec,
                durationSec: args.durationSec,
              });
        return jsonContent({ status: "ingested", entry });
      } catch (err) {
        return errorContent("Error ingesting studio media", err);
      }
    },
  );

  // 16. Synthesize Procedural SFX / Ambient Bed
  server.registerTool(
    "synthesize_sfx",
    {
      description:
        "Synthesize deterministic 48kHz stereo procedural SFX tracks (click, pop, tick, whoosh, zoom, impact, chime, riser) or ambient synth beds (clean, warm, pulse, minimal) natively in Rust.",
      inputSchema: {
        outputPath: z.string(),
        mode: z.enum(["sfx", "ambient"]).default("sfx"),
        totalDurationMs: z.number().positive().default(3000),
        mood: z.enum(["clean", "warm", "pulse", "minimal"]).optional(),
        cues: z
          .array(
            z.object({
              kind: z.string(),
              startMs: z.number().nonnegative(),
              gain: z.number().optional(),
              pan: z.number().optional(),
            }),
          )
          .optional(),
      },
    },
    async (args) => {
      try {
        if (args.mode === "ambient") {
          const res = await synthesizeAmbientBed({
            mood: args.mood ?? "clean",
            durationMs: args.totalDurationMs,
            outputPath: args.outputPath,
          });
          return jsonContent({
            status: "synthesized",
            mode: "ambient",
            outputPath: res.outputPath,
            durationMs: res.durationMs,
            sampleRateHz: res.sampleRateHz,
            channels: res.channels,
          });
        }
        const res = await synthesizeSfxTrack({
          cues: args.cues ?? [{ kind: "pop", startMs: 100, gain: 0.8, pan: 0 }],
          totalDurationMs: args.totalDurationMs,
          outputPath: args.outputPath,
        });
        return jsonContent({
          status: "synthesized",
          mode: "sfx",
          outputPath: res.outputPath,
          durationMs: res.durationMs,
          sampleRateHz: res.sampleRateHz,
          channels: res.channels,
        });
      } catch (err) {
        return errorContent("Error synthesizing audio", err);
      }
    },
  );
}
