import fs from "node:fs/promises";
import path from "node:path";
import {
  type DomRect,
  type FSceneActionEvent,
  type FSceneCaptionSegment,
  type FSceneFrameEntry,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import type { LoadedFSceneBundle } from "./types.js";

/**
 * Loads and Zod-validates an `.fscene` v1 directory (`manifest.json` + `timeline.json`).
 */
export async function loadFSceneBundle(sceneDir: string): Promise<LoadedFSceneBundle> {
  const resolvedDir = path.resolve(sceneDir);
  const manifestRaw = await fs.readFile(path.join(resolvedDir, "manifest.json"), "utf8");
  const manifest = parseFSceneManifest(JSON.parse(manifestRaw) as unknown);

  const timelineRel = manifest.tracks.timeline || "timeline.json";
  const timelineRaw = await fs.readFile(path.join(resolvedDir, timelineRel), "utf8");
  const timeline = parseFSceneTimeline(JSON.parse(timelineRaw) as unknown);

  return { sceneDir: resolvedDir, manifest, timeline };
}

/**
 * Finds the captured frame closest to (and preferably at or before) `timestampMs`.
 */
export function findFrameAtTimestamp(
  frames: FSceneFrameEntry[],
  timestampMs: number,
): FSceneFrameEntry | undefined {
  if (frames.length === 0) return undefined;
  let best = frames[0];
  for (const frame of frames) {
    if (frame.timestampMs <= timestampMs) {
      best = frame;
    } else {
      break;
    }
  }
  return best;
}

interface LocaleTemplates {
  click: (target: string) => string;
  dblclick: (target: string) => string;
  rightClick: (target: string) => string;
  hover: (target: string) => string;
  type: (target: string, val: string) => string;
  clear: (target: string) => string;
  pinInput: (target: string) => string;
  select: (target: string, val: string) => string;
  autocomplete: (target: string, val: string) => string;
  press: (key: string) => string;
  scroll: () => string;
  drag: (target: string) => string;
  upload: (target: string) => string;
  navigate: (url: string) => string;
  tap: (target: string) => string;
  swipe: () => string;
  fallback: (type: string, target: string) => string;
}

const LOCALE_TEMPLATES: Record<string, LocaleTemplates> = {
  en: {
    click: (t) => `Click ${t}`,
    dblclick: (t) => `Double-click ${t}`,
    rightClick: (t) => `Right-click ${t}`,
    hover: (t) => `Hover over ${t}`,
    type: (t, v) => (v ? `Enter "${v}" into ${t}` : `Type into ${t}`),
    clear: (t) => `Clear ${t}`,
    pinInput: (t) => `Enter verification code in ${t}`,
    select: (t, v) => (v ? `Select "${v}" from ${t}` : `Choose an option in ${t}`),
    autocomplete: (t, v) => (v ? `Search and select "${v}" in ${t}` : `Use autocomplete ${t}`),
    press: (k) => `Press ${k || "Enter"}`,
    scroll: () => "Scroll page content",
    drag: (t) => `Drag ${t}`,
    upload: (t) => `Upload file to ${t}`,
    navigate: (u) => `Navigate to ${u || "page"}`,
    tap: (t) => `Tap ${t}`,
    swipe: () => "Swipe screen",
    fallback: (type, t) => `${type} ${t}`.trim(),
  },
  es: {
    click: (t) => `Haz clic en ${t}`,
    dblclick: (t) => `Haz doble clic en ${t}`,
    rightClick: (t) => `Haz clic derecho en ${t}`,
    hover: (t) => `Pasa el cursor sobre ${t}`,
    type: (t, v) => (v ? `Escribe "${v}" en ${t}` : `Escribe en ${t}`),
    clear: (t) => `Limpia ${t}`,
    pinInput: (t) => `Introduce el código en ${t}`,
    select: (t, v) => (v ? `Selecciona "${v}" en ${t}` : `Selecciona una opción en ${t}`),
    autocomplete: (t, v) => (v ? `Busca y selecciona "${v}" en ${t}` : `Usa autocompletar en ${t}`),
    press: (k) => `Pulsa ${k || "Enter"}`,
    scroll: () => "Desplaza la página",
    drag: (t) => `Arrastra ${t}`,
    upload: (t) => `Sube un archivo en ${t}`,
    navigate: (u) => `Navega a ${u || "la página"}`,
    tap: (t) => `Toca ${t}`,
    swipe: () => "Desliza la pantalla",
    fallback: (type, t) => `${type} ${t}`.trim(),
  },
  fr: {
    click: (t) => `Cliquez sur ${t}`,
    dblclick: (t) => `Double-cliquez sur ${t}`,
    rightClick: (t) => `Faites un clic droit sur ${t}`,
    hover: (t) => `Survolez ${t}`,
    type: (t, v) => (v ? `Saisissez "${v}" dans ${t}` : `Saisissez du texte dans ${t}`),
    clear: (t) => `Effacez ${t}`,
    pinInput: (t) => `Saisissez le code dans ${t}`,
    select: (t, v) => (v ? `Sélectionnez "${v}" dans ${t}` : `Choisissez une option dans ${t}`),
    autocomplete: (t, v) => (v ? `Recherchez et sélectionnez "${v}" dans ${t}` : `Utilisez ${t}`),
    press: (k) => `Appuyez sur ${k || "Entrée"}`,
    scroll: () => "Faites défiler la page",
    drag: (t) => `Faites glisser ${t}`,
    upload: (t) => `Importez un fichier dans ${t}`,
    navigate: (u) => `Accédez à ${u || "la page"}`,
    tap: (t) => `Touchez ${t}`,
    swipe: () => "Balayez l'écran",
    fallback: (type, t) => `${type} ${t}`.trim(),
  },
  de: {
    click: (t) => `Klicken Sie auf ${t}`,
    dblclick: (t) => `Doppelklicken Sie auf ${t}`,
    rightClick: (t) => `Rechtsklicken Sie auf ${t}`,
    hover: (t) => `Bewegen Sie den Mauszeiger über ${t}`,
    type: (t, v) => (v ? `Geben Sie "${v}" in ${t} ein` : `Geben Sie Text in ${t} ein`),
    clear: (t) => `Leeren Sie ${t}`,
    pinInput: (t) => `Code in ${t} eingeben`,
    select: (t, v) => (v ? `Wählen Sie "${v}" in ${t} aus` : `Option in ${t} auswählen`),
    autocomplete: (t, v) => (v ? `Suchen und wählen Sie "${v}" in ${t}` : `${t} verwenden`),
    press: (k) => `Drücken Sie ${k || "Enter"}`,
    scroll: () => "Seite scrollen",
    drag: (t) => `Ziehen Sie ${t}`,
    upload: (t) => `Datei in ${t} hochladen`,
    navigate: (u) => `Öffnen Sie ${u || "die Seite"}`,
    tap: (t) => `Tippen Sie auf ${t}`,
    swipe: () => "Wischen",
    fallback: (type, t) => `${type} ${t}`.trim(),
  },
  ja: {
    click: (t) => `${t} をクリックします`,
    dblclick: (t) => `${t} をダブルクリックします`,
    rightClick: (t) => `${t} を右クリックします`,
    hover: (t) => `${t} にカーソルを合わせます`,
    type: (t, v) => (v ? `${t} に「${v}」と入力します` : `${t} に入力します`),
    clear: (t) => `${t} をクリアします`,
    pinInput: (t) => `${t} にコードを入力します`,
    select: (t, v) => (v ? `${t} から「${v}」を選択します` : `${t} から選択します`),
    autocomplete: (t, v) => (v ? `${t} で「${v}」を検索して選択します` : `${t} で候補を選択します`),
    press: (k) => `${k || "Enter"} キーを押します`,
    scroll: () => "画面をスクロールします",
    drag: (t) => `${t} をドラッグします`,
    upload: (t) => `${t} にファイルをアップロードします`,
    navigate: (u) => `${u || "ページ"} に移動します`,
    tap: (t) => `${t} をタップします`,
    swipe: () => "画面をスワイプします",
    fallback: (type, t) => `${type} ${t}`.trim(),
  },
};

function resolveTargetDisplay(action: FSceneActionEvent): string {
  if (action.a11y?.name) return `"${action.a11y.name}"`;
  if (action.a11y?.label) return `"${action.a11y.label}"`;
  if (action.label) return action.label;
  if (action.selector) return `\`${action.selector}\``;
  return "the target control";
}

export function formatLocalizedActionDescription(
  action: FSceneActionEvent,
  locale = "en-US",
): string {
  const lang = (locale.split(/[-_]/)[0] ?? "en").toLowerCase();
  const tpl = LOCALE_TEMPLATES[lang] ?? (LOCALE_TEMPLATES.en as LocaleTemplates);
  const target = resolveTargetDisplay(action);
  const value = action.value ?? "";

  switch (action.type) {
    case "click":
      return tpl.click(target);
    case "dblclick":
      return tpl.dblclick(target);
    case "rightClick":
      return tpl.rightClick(target);
    case "hover":
      return tpl.hover(target);
    case "type":
      return tpl.type(target, value);
    case "clear":
      return tpl.clear(target);
    case "pinInput":
      return tpl.pinInput(target);
    case "select":
      return tpl.select(target, value);
    case "autocomplete":
      return tpl.autocomplete(target, value);
    case "press":
      return tpl.press(action.key ?? "Enter");
    case "scroll":
      return tpl.scroll();
    case "drag":
      return tpl.drag(target);
    case "upload":
      return tpl.upload(target);
    case "navigate":
      return tpl.navigate(action.url ?? "");
    case "tap":
      return tpl.tap(target);
    case "swipe":
      return tpl.swipe();
    default:
      return tpl.fallback(action.type, target);
  }
}

export function resolveActionCoordinates(
  action: FSceneActionEvent,
  bundle: LoadedFSceneBundle,
): { x: number; y: number; rect?: DomRect } {
  if (action.rect) {
    return {
      x: Math.round(action.rect.x + action.rect.width / 2),
      y: Math.round(action.rect.y + action.rect.height / 2),
      rect: action.rect,
    };
  }

  const metaPt = action.metadata?.point as { x?: number; y?: number } | undefined;
  if (typeof metaPt?.x === "number" && typeof metaPt?.y === "number") {
    return { x: Math.round(metaPt.x), y: Math.round(metaPt.y) };
  }

  // Match closest pointer sample
  let bestSample = bundle.timeline.pointerSamples[0];
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const sample of bundle.timeline.pointerSamples) {
    const diff = Math.abs(sample.timestampMs - action.timestampMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestSample = sample;
    }
  }
  if (bestSample) {
    return {
      x: Math.round(bestSample.x),
      y: Math.round(bestSample.y),
      rect: bestSample.targetRect,
    };
  }

  return {
    x: Math.round(bundle.manifest.viewport.width / 2),
    y: Math.round(bundle.manifest.viewport.height / 2),
  };
}

export function isInteractiveStepAction(action: FSceneActionEvent): boolean {
  return action.type !== "wait" && action.type !== "assert" && action.type !== "chapter";
}

export function formatCaptionsToVtt(segments: FSceneCaptionSegment[]): string {
  const formatTs = (ms: number): string => {
    const safe = Math.max(0, Math.round(ms));
    const hours = Math.floor(safe / 3_600_000);
    const mins = Math.floor((safe % 3_600_000) / 60_000);
    const secs = Math.floor((safe % 60_000) / 1000);
    const millis = safe % 1000;
    return (
      `${String(hours).padStart(2, "0")}:` +
      `${String(mins).padStart(2, "0")}:` +
      `${String(secs).padStart(2, "0")}.` +
      `${String(millis).padStart(3, "0")}`
    );
  };

  const lines = ["WEBVTT", ""];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    lines.push(String(i + 1));
    lines.push(`${formatTs(seg.startMs)} --> ${formatTs(Math.max(seg.startMs + 1, seg.endMs))}`);
    lines.push(seg.text);
    lines.push("");
  }
  return lines.join("\n");
}
