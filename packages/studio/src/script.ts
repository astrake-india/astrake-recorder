import fs from "node:fs";
import path from "node:path";
import { BUILTIN_BRAND_PRESETS, resolveStudioBrand } from "./brand.js";
import {
  type StudioAspect,
  type StudioAudience,
  type StudioBeatKind,
  type StudioMode,
  type StudioNarrationTurn,
  type StudioProjectSpec,
  StudioProjectSpecSchema,
  type StudioSceneSpec,
  type StudioSceneVisual,
  type StudioSoundCue,
} from "./types.js";

function splitSemicolonParts(raw: string): string[] {
  return raw
    .split(/\s*;\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function parseVisualDirective(rawInput: string): StudioSceneVisual {
  const trimmed = rawInput.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    return { kind: "hook", raw: trimmed, headline: trimmed };
  }

  const prefix = trimmed.slice(0, colonIdx).trim().toLowerCase();
  const body = trimmed.slice(colonIdx + 1).trim();
  const parts = splitSemicolonParts(body);

  const kindMap: Record<string, StudioBeatKind> = {
    capture: "capture",
    stage: "stage",
    graphic: "stage",
    media: "media",
    image: "media",
    clip: "media",
    hook: "hook",
    title: "hook",
    stat: "stat",
    number: "stat",
    compare: "compare",
    callout: "callout",
    card: "callout",
    device: "device",
    quote: "quote",
    code: "code",
    cta: "cta",
  };

  const kind = kindMap[prefix];
  if (!kind) {
    return { kind: "hook", raw: trimmed, headline: trimmed };
  }

  switch (kind) {
    case "capture": {
      // capture: url=https://... ; actions=actions.json ; trace=trace.zip
      // OR capture: ./session.fscene OR capture: https://app.example.com
      const kv: Record<string, string> = {};
      for (const part of parts) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          kv[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
        }
      }
      const first = parts[0];
      const isDirectPath = first !== undefined && !first.includes("=") && !first.startsWith("http");
      const isDirectUrl = Boolean(first?.startsWith("http"));
      const pacingRaw = kv.pacing?.toLowerCase();
      const pacingVal =
        pacingRaw === "calm" || pacingRaw === "snappy" || pacingRaw === "exact"
          ? pacingRaw
          : undefined;
      const interceptRaw = kv.interceptspeech ?? kv.interceptspeechsynthesis;
      return {
        kind: "capture",
        raw: trimmed,
        source:
          kv.fscene ?? kv.bundle ?? (isDirectPath && first.endsWith(".fscene") ? first : undefined),
        url: kv.url ?? (isDirectUrl ? first : undefined),
        traceZip: kv.trace ?? (isDirectPath && first.endsWith(".zip") ? first : undefined),
        actionsJson: kv.actions ?? kv.script,
        actionsModule: kv.actionsmodule ?? kv["actions-module"],
        label: kv.label ?? kv.title,
        cameraZoom: kv.zoom === undefined ? undefined : kv.zoom.toLowerCase() !== "false",
        captureAudio: kv.audio === "true" || kv.audio === "1" || kv.captureaudio === "true",
        interceptSpeechSynthesis:
          interceptRaw === undefined ? undefined : interceptRaw === "true" || interceptRaw === "1",
        pacing: pacingVal,
      };
    }
    case "stage": {
      return {
        kind: "stage",
        raw: trimmed,
        source: parts[0] ?? "graphics/world.html",
        label: parts[1],
      };
    }
    case "media": {
      return {
        kind: "media",
        raw: trimmed,
        source: parts[0],
        caption: parts[1],
        credit: parts[2],
      };
    }
    case "hook": {
      return {
        kind: "hook",
        raw: trimmed,
        headline: parts[0] ?? "",
        subtext: parts[1],
        badge: parts[2],
      };
    }
    case "stat": {
      return {
        kind: "stat",
        raw: trimmed,
        value: parts[0] ?? "",
        label: parts[1] ?? "",
        subtext: parts[2],
        badge: parts[3],
      };
    }
    case "compare": {
      // compare: Before :: item 1, item 2 ; After :: item 1, item 2 [; Heading]
      const parseSide = (segment: string | undefined, fallbackHeading: string) => {
        if (!segment) return { heading: fallbackHeading, items: [] as string[] };
        const sep = segment.indexOf("::");
        if (sep === -1) {
          return {
            heading: fallbackHeading,
            items: segment
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          };
        }
        return {
          heading: segment.slice(0, sep).trim() || fallbackHeading,
          items: segment
            .slice(sep + 2)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
      };
      const left = parseSide(parts[0], "Before");
      const right = parseSide(parts[1], "After");
      return {
        kind: "compare",
        raw: trimmed,
        leftHeading: left.heading,
        leftItems: left.items,
        rightHeading: right.heading,
        rightItems: right.items,
        headline: parts[2],
      };
    }
    case "callout": {
      return {
        kind: "callout",
        raw: trimmed,
        headline: parts[0] ?? "",
        subtext: parts[1],
        badge: parts[2],
        source: parts[3],
      };
    }
    case "device": {
      const rawDevice = (parts[0] ?? "laptop").toLowerCase();
      const deviceKind =
        rawDevice === "phone" ||
        rawDevice === "browser" ||
        rawDevice === "product-box" ||
        rawDevice === "macos-window"
          ? rawDevice
          : "laptop";
      return {
        kind: "device",
        raw: trimmed,
        deviceKind,
        source: parts[1],
        headline: parts[2],
        subtext: parts[3],
      };
    }
    case "quote": {
      return {
        kind: "quote",
        raw: trimmed,
        headline: parts[0] ?? "",
        author: parts[1] ?? "Customer",
        role: parts[2],
        source: parts[3],
      };
    }
    case "code": {
      return {
        kind: "code",
        raw: trimmed,
        codeTitle: parts[0] ?? "snippet.ts",
        codeLines: parts.slice(1),
      };
    }
    case "cta": {
      return {
        kind: "cta",
        raw: trimmed,
        headline: parts[0] ?? "",
        subtext: parts[1],
        badge: parts[2],
      };
    }
  }
}

function parseTimeCell(raw: string): { sec: number | null; autoDurationSec?: number } {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") {
    return { sec: null };
  }
  const autoDurMatch = trimmed.match(/^auto\s*\(\s*([\d.]+)s?\s*\)$/);
  if (autoDurMatch) {
    return { sec: null, autoDurationSec: Number(autoDurMatch[1]) };
  }
  const cleaned = trimmed.replace(/s$/, "");
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed >= 0 ? { sec: parsed } : { sec: null };
}

function parseSoundLine(line: string): StudioSoundCue | null {
  // Format: - @s02:handshake+0.10: whoosh 0.8 pan=0.3
  const trimmed = line.replace(/^[-*]\s*/, "").trim();
  const match = trimmed.match(
    /^@([A-Za-z0-9_-]+)(?::([^+:\s]+))?(?:\s*([+-]?\d+(?:\.\d+)?))?\s*:\s*(.+)$/,
  );
  if (!match) return null;
  const sceneId = match[1] ?? "s01";
  const anchorWord = match[2];
  const offsetSec = match[3] ? Number(match[3]) : 0;
  const spec = (match[4] ?? "").trim();
  const tokens = spec.split(/\s+/).filter(Boolean);
  const kind = tokens[0] ?? "pop";
  let gain = 0.85;
  let pan = 0;

  for (const token of tokens.slice(1)) {
    if (token.startsWith("pan=")) {
      const n = Number(token.slice(4));
      if (Number.isFinite(n)) pan = Math.max(-1, Math.min(1, n));
    } else if (/^[\d.]+$/.test(token)) {
      const n = Number(token);
      if (Number.isFinite(n)) gain = Math.max(0, Math.min(2, n));
    }
  }

  return {
    raw: trimmed,
    sceneId,
    anchorWord,
    offsetSec: Number.isFinite(offsetSec) ? offsetSec : 0,
    kind,
    gain,
    pan,
  };
}

function parseNarrationLine(line: string, index: number): StudioNarrationTurn | null {
  const rawLine = line.replace(/^[-*]\s*/, "").trim();
  const match = rawLine.match(
    /^([A-Za-z0-9_-]+)(?:@(action:[^\s:\[]+|[^\s:\[]+))?(?:\s*\[([A-Za-z0-9_-]+)\])?\s*:\s*(.+)$/,
  );
  if (!match) return null;

  const sceneId = (match[1] ?? "").trim();
  const anchorRaw = (match[2] ?? "").trim();
  const speaker = (match[3] ?? "narrator").trim().toLowerCase() || "narrator";
  const rawBody = (match[4] ?? "").trim();
  const dualParts = rawBody.split(/\s*\|\|\s*spoken\s*:\s*/i);
  const text = (dualParts[0] ?? "").trim();
  const spokenText = dualParts[1]?.trim() || undefined;
  if (!sceneId || !text) return null;

  let anchorKind: StudioNarrationTurn["anchorKind"] = "scene";
  let offsetSec = 0;
  let actionId: string | undefined;

  if (anchorRaw) {
    if (anchorRaw.toLowerCase().startsWith("action:")) {
      anchorKind = "action";
      const rest = anchorRaw.slice("action:".length);
      const offMatch = rest.match(/^(.+?)([+-]\d+(?:\.\d+)?)s?$/i);
      if (offMatch?.[1]) {
        actionId = offMatch[1].trim();
        offsetSec = Number(offMatch[2] ?? "0") || 0;
      } else {
        actionId = rest.trim();
      }
    } else if (anchorRaw.toLowerCase().startsWith("after")) {
      anchorKind = "after";
      const offMatch = anchorRaw.match(/^after([+-]\d+(?:\.\d+)?)s?$/i);
      offsetSec = offMatch?.[1] ? Number(offMatch[1]) || 0 : 0;
    } else {
      anchorKind = "offset";
      offsetSec = Number(anchorRaw.replace(/s$/i, "")) || 0;
    }
  }

  return {
    id: `${sceneId}-t${index}`,
    sceneId,
    speaker,
    anchorKind,
    offsetSec,
    actionId,
    text,
    ...(spokenText ? { spokenText } : {}),
  };
}

function parseVoicesHeader(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const voices: Record<string, string> = {};
  for (const part of raw.split(/\s*,\s*/)) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const role = part.slice(0, eq).trim().toLowerCase();
      const spec = part.slice(eq + 1).trim();
      if (role && spec) {
        voices[role] = spec;
      }
    }
  }
  return voices;
}

export function parseStudioScript(
  markdown: string,
  fallbackSlug = "product-video",
): StudioProjectSpec {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headers = new Map<string, string>();
  let title = "Product Video";
  let currentSection = "header";

  const turnsByScene = new Map<string, StudioNarrationTurn[]>();
  const sceneRows: Array<{
    id: string;
    startRaw: string;
    endRaw: string;
    visualRaw: string;
    note: string;
  }> = [];
  const soundCues: StudioSoundCue[] = [];
  const captionFixes: Array<[string, string]> = [];
  const pronunciations: Record<string, string> = {};
  const emphasis: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("# ") && currentSection === "header") {
      title = line.slice(2).trim();
      continue;
    }

    const sectionMatch = line.match(/^##\s+(.+)$/);
    if (sectionMatch) {
      currentSection = (sectionMatch[1] ?? "").trim().toLowerCase();
      continue;
    }

    if (currentSection === "header") {
      const kv = line.match(/^([A-Za-z][A-Za-z0-9 _-]+)\s*:\s*(.+)$/);
      if (kv) {
        headers.set((kv[1] ?? "").trim().toLowerCase(), (kv[2] ?? "").trim());
      }
      continue;
    }

    if (currentSection === "narration") {
      if (line.startsWith("-") || line.startsWith("*")) {
        const preliminaryCount =
          [...turnsByScene.values()].reduce((acc, v) => acc + v.length, 0) + 1;
        const turn = parseNarrationLine(line, preliminaryCount);
        if (turn) {
          const list = turnsByScene.get(turn.sceneId) ?? [];
          list.push({ ...turn, id: `${turn.sceneId}-t${list.length + 1}` });
          turnsByScene.set(turn.sceneId, list);
        }
      }
      continue;
    }

    if (currentSection === "scenes") {
      if (!line.startsWith("|")) continue;
      if (/^\|\s*id\s*\|/i.test(line) || /^\|\s*[-:]+/.test(line)) continue;
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.length >= 4 && cells[0]) {
        sceneRows.push({
          id: cells[0],
          startRaw: cells[1] ?? "auto",
          endRaw: cells[2] ?? "auto",
          visualRaw: cells[3] ?? "",
          note: cells[4] ?? "",
        });
      }
      continue;
    }

    if (currentSection === "sound" || currentSection === "sfx") {
      if (line.startsWith("-") || line.startsWith("*")) {
        const cue = parseSoundLine(line);
        if (cue) soundCues.push(cue);
      }
      continue;
    }

    if (currentSection === "caption fixes") {
      const fixMatch = line.match(/^[-*]\s*(.+?)\s*->\s*(.+)$/);
      if (fixMatch?.[1] && fixMatch[2]) {
        captionFixes.push([fixMatch[1].trim(), fixMatch[2].trim()]);
      }
      continue;
    }

    if (currentSection === "pronunciation" || currentSection === "pronunciations") {
      const pMatch = line.match(/^[-*]\s*(.+?)\s*->\s*(.+)$/);
      if (pMatch?.[1] && pMatch[2]) {
        pronunciations[pMatch[1].trim()] = pMatch[2].trim();
      }
      continue;
    }

    if (currentSection === "emphasis") {
      const em = line.replace(/^[-*]\s*/, "").trim();
      if (em) emphasis.push(em);
    }
  }

  const slugMatch = title.match(/^script\.md\s*:\s*(.+)$/i);
  const slugRaw = (slugMatch?.[1] ?? title ?? fallbackSlug)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = slugRaw || fallbackSlug;

  const modeRaw = (headers.get("mode") ?? "demo").toLowerCase();
  const mode: StudioMode =
    modeRaw === "walkthrough" ||
    modeRaw === "presentation" ||
    modeRaw === "showcase" ||
    modeRaw === "ad"
      ? modeRaw
      : "demo";

  const aspectRaw = headers.get("aspect") ?? "16:9";
  const aspect: StudioAspect = aspectRaw === "9:16" || aspectRaw === "1:1" ? aspectRaw : "16:9";

  const audienceRaw = (headers.get("audience") ?? "general").toLowerCase();
  const audience: StudioAudience =
    audienceRaw === "eli5" || audienceRaw === "technical" ? audienceRaw : "general";

  const maxDurRaw = Number(headers.get("max duration") ?? "120");
  const fpsRaw = Number(headers.get("fps") ?? "30");
  const speedRaw = Number(headers.get("voice speed") ?? "1");
  const musicLevelRaw = Number(headers.get("music level") ?? "-19");
  const captionsRaw = (headers.get("captions") ?? "auto").toLowerCase();
  const sfxRaw = (headers.get("sound effects") ?? "on").toLowerCase();
  const allowFallbackRaw = (headers.get("allow locale fallback") ?? "false").toLowerCase();
  const voices = parseVoicesHeader(headers.get("voices"));
  const primaryVoice = headers.get("voice") ?? voices.narrator ?? "kokoro:af_heart";

  const cameraZoomHeader = headers.get("camera zoom")?.toLowerCase();
  const cameraZoom =
    cameraZoomHeader === undefined
      ? undefined
      : cameraZoomHeader !== "false" && cameraZoomHeader !== "off" && cameraZoomHeader !== "no";

  const idleMotionHeader = (
    headers.get("idle motion") ?? headers.get("idle hold motion")
  )?.toLowerCase();
  const idleHoldMotion =
    idleMotionHeader === "none" || idleMotionHeader === "subtle" || idleMotionHeader === "ken-burns"
      ? idleMotionHeader
      : undefined;

  const pacingHeader = headers.get("pacing")?.toLowerCase();
  const pacing =
    pacingHeader === "calm" || pacingHeader === "snappy" || pacingHeader === "exact"
      ? pacingHeader
      : undefined;

  const qaProfileHeader = headers.get("qa profile")?.toLowerCase();
  const qaProfile = qaProfileHeader === "dashboard" ? "dashboard" : "cinematic";
  const ttsModule = headers.get("tts module")?.trim() || undefined;

  const scenes: StudioSceneSpec[] = sceneRows.map((row) => {
    const startInfo = parseTimeCell(row.startRaw);
    const endInfo = parseTimeCell(row.endRaw);
    const turns = turnsByScene.get(row.id) ?? [];
    return {
      id: row.id,
      startSec: startInfo.sec,
      endSec: endInfo.sec,
      autoDurationSec: endInfo.autoDurationSec ?? startInfo.autoDurationSec,
      visual: parseVisualDirective(row.visualRaw),
      note: row.note,
      narrationText: turns.map((t) => t.text).join(" "),
      turns,
    };
  });

  return StudioProjectSpecSchema.parse({
    title,
    slug,
    mode,
    aspect,
    audience,
    brandPresetOrPath: headers.get("brand") ?? headers.get("style") ?? "studio-dark",
    maxDurationSec: Number.isFinite(maxDurRaw) && maxDurRaw > 0 ? maxDurRaw : 120,
    fps: Number.isFinite(fpsRaw) && fpsRaw > 0 ? fpsRaw : 30,
    voice: primaryVoice,
    voices,
    voiceSpeed: Number.isFinite(speedRaw) ? speedRaw : 1,
    locale: headers.get("locale") ?? "en-US",
    allowLocaleFallback:
      allowFallbackRaw === "true" || allowFallbackRaw === "on" || allowFallbackRaw === "yes",
    pronunciations,
    ttsModule,
    cameraZoom,
    idleHoldMotion,
    pacing,
    qaProfile,
    captions: captionsRaw === "on" || captionsRaw === "off" ? captionsRaw : "auto",
    music: headers.get("music") ?? "synth:clean",
    musicLevelDb: Number.isFinite(musicLevelRaw) ? musicLevelRaw : -19,
    soundEffects: sfxRaw !== "off" && sfxRaw !== "false" && sfxRaw !== "none",
    scenes,
    soundCues,
    captionFixes,
    emphasis,
  });
}

export function loadStudioProject(projectDir: string): StudioProjectSpec {
  const scriptPath = path.join(path.resolve(projectDir), "script.md");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Missing script.md in studio project directory: ${projectDir}`);
  }
  const markdown = fs.readFileSync(scriptPath, "utf8");
  const fallbackSlug = path.basename(path.resolve(projectDir));
  return parseStudioScript(markdown, fallbackSlug);
}

export function syncSceneTimingsToScript(
  scriptPath: string,
  timings: ReadonlyArray<{ id: string; startSec: number; endSec: number }>,
): void {
  const byId = new Map(timings.map((t) => [t.id, t]));
  const raw = fs.readFileSync(scriptPath, "utf8");
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let inScenes = false;

  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      inScenes = trimmed.toLowerCase() === "## scenes";
      return line;
    }
    if (!inScenes || !trimmed.startsWith("|")) return line;
    if (/^\|\s*id\s*\|/i.test(trimmed) || /^\|\s*[-:]+/.test(trimmed)) return line;

    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const id = cells[0];
    if (!id) return line;
    const timing = byId.get(id);
    if (!timing) return line;

    cells[1] = `${timing.startSec.toFixed(2)}s`;
    cells[2] = `${timing.endSec.toFixed(2)}s`;
    return `| ${cells.join(" | ")} |`;
  });

  fs.writeFileSync(scriptPath, `${updated.join("\n").trimEnd()}\n`, "utf8");
}

export interface ScaffoldStudioProjectOptions {
  readonly mode?: StudioMode;
  readonly aspect?: StudioAspect;
  readonly brand?: string;
  readonly title?: string;
  readonly voice?: string;
}

export function scaffoldStudioProject(
  projectDir: string,
  options: ScaffoldStudioProjectOptions = {},
): {
  readonly projectDir: string;
  readonly scriptPath: string;
  readonly brandPath: string;
} {
  const resolved = path.resolve(projectDir);
  fs.mkdirSync(path.join(resolved, "graphics"), { recursive: true });
  fs.mkdirSync(path.join(resolved, "media"), { recursive: true });
  fs.mkdirSync(path.join(resolved, "captures"), { recursive: true });
  fs.mkdirSync(path.join(resolved, "renders"), { recursive: true });
  fs.mkdirSync(path.join(resolved, "work"), { recursive: true });

  const slug = path.basename(resolved) || "product-video";
  const mode = options.mode ?? "demo";
  const aspect = options.aspect ?? "16:9";
  const brand = resolveStudioBrand({ brandFlagOrPath: options.brand });
  const voice = options.voice ?? "kokoro:af_heart";

  const presetBrand = BUILTIN_BRAND_PRESETS[brand.name] ?? brand;
  const brandPath = path.join(resolved, "brand.json");
  if (!fs.existsSync(brandPath)) {
    fs.writeFileSync(brandPath, `${JSON.stringify(presetBrand, null, 2)}\n`, "utf8");
  }

  const starterScript = [
    `# script.md: ${slug}`,
    "",
    `Mode: ${mode}`,
    `Aspect: ${aspect}`,
    "Audience: general",
    `Brand: ${presetBrand.name}`,
    `Voice: ${voice}`,
    "Voice speed: 1.0",
    "Captions: auto",
    "Music: synth:clean",
    "Music level: -19",
    "Sound effects: on",
    "",
    "## Narration",
    `- s01: ${options.title ?? "Meet your faster product workflow."} One workspace from brief to finished release.`,
    "- s02: Every interaction stays crisp at sixty frames per second with automatic voice sync.",
    "- s03: Ship your product video across desktop, mobile, and documentation in one command.",
    "",
    "## Scenes",
    "| id | start | end | visual | note |",
    "|---|---|---|---|---|",
    `| s01 | auto | auto(3.0s) | hook: ${options.title ?? "Ship Product Videos Faster"} ; Zero-boilerplate studio workflow ; ${mode.toUpperCase()} | Opening hook card |`,
    "| s02 | auto | auto(3.5s) | stat: 60 FPS ; Studio Precision ; Spring camera + crisp vector cursor + auto-ducked voiceover ; ENGINE | Core capability proof |",
    "| s03 | auto | auto(3.0s) | cta: Ready in Seconds ; Export 16:9, 9:16, SOP & SCORM from one timeline ; START | Closing CTA |",
    "",
    "## Sound",
    "- @s01+0.10: impact 0.75",
    "- @s02+0.05: whoosh 0.70 pan=-0.2",
    "- @s03+0.15: chime 0.80 pan=0.2",
    "",
  ].join("\n");

  const scriptPath = path.join(resolved, "script.md");
  fs.writeFileSync(scriptPath, starterScript, "utf8");
  return { projectDir: resolved, scriptPath, brandPath };
}
