import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type CaptureAdapter,
  type CaptureSessionConfig,
  type DomRect,
  FSCENE_SCHEMA_VERSION,
  type FSceneActionEvent,
  type FSceneActionType,
  type FSceneAudioTrack,
  type FSceneBundle,
  type FSceneCaptureStats,
  type FSceneDomSnapshot,
  type FSceneFrameFormat,
  type FSceneKeystrokeEvent,
  type FSceneManifest,
  type FSceneMouseButton,
  type FScenePointerSample,
  type FScenePointerState,
  type FSceneTarget,
  type FSceneTimeline,
  type FSceneViewport,
  PRODUCT_VERSION,
  type PacingPauseMap,
  type PacingPresetName,
  type PacingProfile,
  type PacingRule,
  parseFSceneManifest,
  parseFSceneTimeline,
} from "@astrake/recorder-shared";
import { type Browser, type BrowserContext, type Locator, type Page, chromium } from "playwright";
import {
  type CdpFrameRecorder,
  createCdpFrameRecorder,
  writeCdpManifest,
} from "./cdp/cdp-recorder.js";
import {
  PACING_PROFILE,
  computeKeystrokeDelay,
  createRng,
  moveMouseHuman,
  resolvePacingProfile,
  resolvePauseMs,
  resolveWaitMs,
  typeHuman,
} from "./pacing/pacing.js";
import { type BuiltinUiPresetName, type WebUiPreset, resolveUiPreset } from "./presets/index.js";

export interface ChromiumLaunchOptions {
  headless?: boolean;
  deviceScaleFactor?: number;
  captureAudio?: boolean;
}

export interface WebRecorderDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: string[];
}

export interface StartWebRecordingOptions {
  url: string;
  outputDir: string;
  width?: number;
  height?: number;
  preset?: "desktop" | "mobile";
  uiPreset?: BuiltinUiPresetName | WebUiPreset;
  theme?: "dark" | "light";
  filename?: string;
  fps?: number;
  format?: Extract<FSceneFrameFormat, "jpeg" | "webp">;
  quality?: number;
  maxFramesInFlight?: number;
  holdoutMs?: number;
  initStorage?: Record<string, string> | null;
  browser?: Browser | null;
  allowSse?: boolean;
  strict?: boolean;
  allowedHttpErrors?: string[];
  allowedConsoleErrors?: string[];
  legacyDomCursor?: boolean;
  pacing?: PacingPresetName | PacingProfile;
  pacingRules?: PacingRule[];
  scrollMarginPx?: number;
  smoothPreClickScroll?: boolean;
  headless?: boolean;
  captureAudio?: boolean;
  interceptSpeechSynthesis?: boolean;
  ffmpegPath?: string;
}

export interface StartWebRecordingResult {
  sessionId: string;
  url: string;
  bundleDir: string;
  viewport: FSceneViewport;
  cssViewport: { width: number; height: number };
  deviceScaleFactor: number;
  outputDir: string;
}

export interface StopWebRecordingResult {
  sessionId: string;
  bundleDir: string;
  manifestPath: string;
  timelinePath: string;
  manifest: FSceneManifest;
  timeline: FSceneTimeline;
  diagnostics: WebRecorderDiagnostics;
  captureStats: FSceneCaptureStats;
}

export interface WebActionBase {
  id?: string;
  pace?: keyof PacingPauseMap;
  paceOverride?: boolean;
  pauseAfter?: number;
  timeout?: number;
  zoom?: boolean | number;
}

export type ScrollEasing = "linear" | "easeInOut";

export type WebRecorderAction =
  | (WebActionBase & { type: "wait"; ms?: number })
  | (WebActionBase & { type: "waitForAudioIdle"; timeout?: number })
  | (WebActionBase & { type: "scroll"; x?: number; y?: number; smooth?: boolean })
  | (WebActionBase & {
      type: "scrollTo";
      y?: number;
      fraction?: number;
      selector?: string;
      containerSelector?: string;
      durationMs?: number;
      easing?: ScrollEasing;
    })
  | (WebActionBase & { type: "click"; selector: string })
  | (WebActionBase & { type: "hover"; selector: string })
  | (WebActionBase & {
      type: "type";
      selector: string;
      text: string;
      clear?: boolean;
      masked?: boolean;
    })
  | (WebActionBase & {
      type: "pinInput";
      selector: string;
      pin: string;
      mode?: "type" | "keypad";
      keypadSelectorTemplate?: string;
    })
  | (WebActionBase & {
      type: "datePicker";
      selector: string;
      date: string;
      mode?: "calendar" | "type";
    })
  | (WebActionBase & { type: "clear"; selector: string })
  | (WebActionBase & { type: "upload"; selector: string; files: string | string[] })
  | (WebActionBase & { type: "press"; key?: string; selector?: string })
  | (WebActionBase & { type: "select"; selector: string; value?: string; label?: string })
  | (WebActionBase & {
      type: "autocomplete";
      selector: string;
      query: string;
      optionText?: string;
      inputSelector?: string;
    })
  | (WebActionBase & { type: "navigate"; url: string })
  | (WebActionBase & {
      type: "waitForSelector";
      selector: string;
      state?: "attached" | "detached" | "visible" | "hidden";
    })
  | (WebActionBase & { type: "assertVisible"; selector: string })
  | (WebActionBase & { type: "assertUrl"; includes?: string; regex?: string })
  | (WebActionBase & { type: "assertText"; selector: string; contains?: string })
  | (WebActionBase & { type: "evaluate"; script: string });

interface ActiveWebSession {
  sessionId: string;
  url: string;
  browser: Browser;
  ownsBrowser: boolean;
  context: BrowserContext;
  page: Page;
  cdpRecorder: CdpFrameRecorder;
  bundleDir: string;
  outputDir: string;
  startedAt: number;
  viewport: FSceneViewport;
  cssViewport: { width: number; height: number };
  deviceScaleFactor: number;
  mousePos: { x: number; y: number };
  rng: () => number;
  lastPauseMs: number;
  strict: boolean;
  diagnostics: WebRecorderDiagnostics;
  preset: WebUiPreset;
  pacing: PacingProfile;
  pacingRules?: PacingRule[];
  scrollMarginPx: number;
  smoothPreClickScroll: boolean;
  telemetry: TelemetryCollector;
  target: FSceneTarget;
  captureAudio: boolean;
  interceptSpeechSynthesis: boolean;
  ffmpegPath?: string;
}

/**
 * Decoupled 60Hz pointer, click, keystroke, DOM-bbox, and a11y telemetry collector.
 */
export class TelemetryCollector {
  private readonly pointerSamples: FScenePointerSample[] = [];
  private readonly actionEvents: FSceneActionEvent[] = [];
  private readonly keystrokes: FSceneKeystrokeEvent[] = [];
  private readonly domRects: FSceneDomSnapshot[] = [];

  private startedAtWallMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentX = 0;
  private currentY = 0;
  private currentState: FScenePointerState = "idle";
  private currentButton: FSceneMouseButton = "none";
  private currentTargetRect: DomRect | undefined;
  private lastSampleTsMs = -1;
  private actionSeq = 0;

  start(startedAtWallMs: number, initialPos: { x: number; y: number }): void {
    this.startedAtWallMs = startedAtWallMs;
    this.currentX = initialPos.x;
    this.currentY = initialPos.y;
    this.currentState = "idle";
    this.currentButton = "none";
    this.pushPointerSample(0, this.currentX, this.currentY, "idle", "none");

    // 60Hz (~16.67ms) continuous pointer sampler decoupled from CDP frame cadence.
    this.timer = setInterval(() => {
      const ts = Math.max(0, Date.now() - this.startedAtWallMs);
      if (ts > this.lastSampleTsMs) {
        this.pushPointerSample(
          ts,
          this.currentX,
          this.currentY,
          this.currentState,
          this.currentButton,
          this.currentTargetRect,
        );
      }
    }, 16);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  updatePointer(
    x: number,
    y: number,
    state: FScenePointerState,
    button: FSceneMouseButton = "none",
    targetRect?: DomRect,
  ): void {
    this.currentX = Math.round(x * 100) / 100;
    this.currentY = Math.round(y * 100) / 100;
    this.currentState = state;
    this.currentButton = button;
    this.currentTargetRect = targetRect;

    const ts = Math.max(this.lastSampleTsMs, Date.now() - this.startedAtWallMs);
    this.pushPointerSample(ts, this.currentX, this.currentY, state, button, targetRect);
  }

  recordKeystroke(event: Omit<FSceneKeystrokeEvent, "timestampMs">): void {
    const timestampMs = Math.max(0, Date.now() - this.startedAtWallMs);
    this.keystrokes.push({
      timestampMs,
      ...event,
    });
  }

  recordDomSnapshot(snapshot: Omit<FSceneDomSnapshot, "timestampMs">): void {
    const timestampMs = Math.max(0, Date.now() - this.startedAtWallMs);
    this.domRects.push({
      timestampMs,
      ...snapshot,
    });
  }

  recordAction(event: Omit<FSceneActionEvent, "id"> & { id?: string }): FSceneActionEvent {
    const built: FSceneActionEvent = {
      ...event,
      id: event.id && event.id.trim().length > 0 ? event.id : `act_${++this.actionSeq}`,
    };
    this.actionEvents.push(built);
    return built;
  }

  buildTimeline(): FSceneTimeline {
    return parseFSceneTimeline({
      schemaVersion: FSCENE_SCHEMA_VERSION,
      pointerSamples: this.pointerSamples,
      actionEvents: this.actionEvents,
      keystrokes: this.keystrokes,
      domRects: this.domRects,
      narrationCues: [],
      captions: {},
    });
  }

  private pushPointerSample(
    timestampMs: number,
    x: number,
    y: number,
    state: FScenePointerState,
    button: FSceneMouseButton,
    targetRect?: DomRect,
  ): void {
    const ts = Math.max(0, Math.round(timestampMs * 100) / 100);
    if (ts === this.lastSampleTsMs && this.pointerSamples.length > 0) {
      const prev = this.pointerSamples[this.pointerSamples.length - 1] as FScenePointerSample;
      prev.x = x;
      prev.y = y;
      prev.state = state;
      prev.button = button;
      if (targetRect) prev.targetRect = targetRect;
      return;
    }
    this.lastSampleTsMs = ts;
    this.pointerSamples.push({
      timestampMs: ts,
      x,
      y,
      state,
      button,
      ...(targetRect ? { targetRect } : {}),
    });
  }
}

const activeSessions = new Map<string, ActiveWebSession>();

/**
 * Resolves a usable Chromium / headless-shell binary across Linux and Windows environments.
 */
export function resolveChromiumLaunchOptions(
  options: ChromiumLaunchOptions = {},
): Parameters<typeof chromium.launch>[0] {
  const headless = options.headless ?? process.env.HEADLESS !== "false";
  const deviceScaleFactor = options.deviceScaleFactor ?? 1;

  const args = [
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-renderer-priority",
    "--font-render-hinting=none",
  ];
  if (options.captureAudio) {
    args.push("--autoplay-policy=no-user-gesture-required");
  }
  if (Number(deviceScaleFactor) > 1) {
    args.push(`--force-device-scale-factor=${Number(deviceScaleFactor)}`);
  }
  if (
    process.platform === "linux" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }

  if (process.env.CHROME_EXECUTABLE_PATH && fs.existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
    return { headless, args, executablePath: process.env.CHROME_EXECUTABLE_PATH };
  }
  if (process.env.CHROME_CHANNEL) {
    return { headless, args, channel: process.env.CHROME_CHANNEL };
  }

  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && fs.existsSync(defaultExe)) {
      return { headless, args };
    }
  } catch {
    // Fall back to cache scan
  }

  const cacheRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "win32"
      ? path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
          "ms-playwright",
        )
      : path.join(os.homedir(), ".cache", "ms-playwright"));

  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot);
    const parseRev = (name: string): number => {
      const m = name.match(/-(\d+)$/);
      return m ? Number(m[1]) : 0;
    };
    const candidates: string[] = [];

    if (headless) {
      const shellDirs = dirs
        .filter((d) => d.startsWith("chromium_headless_shell-"))
        .sort((a, b) => parseRev(b) - parseRev(a));
      for (const dir of shellDirs) {
        const base = path.join(cacheRoot, dir);
        const rels =
          process.platform === "win32"
            ? [
                "chrome-headless-shell-win64/chrome-headless-shell.exe",
                "chrome-win/headless_shell.exe",
              ]
            : [
                "chrome-headless-shell-linux64/chrome-headless-shell",
                "chrome-linux/headless_shell",
              ];
        for (const rel of rels) {
          const p = path.join(base, rel);
          if (fs.existsSync(p)) candidates.push(p);
        }
      }
    }

    const fullDirs = dirs
      .filter((d) => d.startsWith("chromium-"))
      .sort((a, b) => parseRev(b) - parseRev(a));
    for (const dir of fullDirs) {
      const base = path.join(cacheRoot, dir);
      const rels =
        process.platform === "win32"
          ? ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"]
          : ["chrome-linux64/chrome", "chrome-linux/chrome"];
      for (const rel of rels) {
        const p = path.join(base, rel);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }

    if (candidates.length > 0) {
      return { headless, args, executablePath: candidates[0] };
    }
  }

  return { headless, args, channel: "chrome" };
}

/**
 * Launches a Chromium browser instance configured safely for headless or headed capture.
 */
export async function launchRecorderBrowser(options: ChromiumLaunchOptions = {}): Promise<Browser> {
  const launchOpts = resolveChromiumLaunchOptions(options);
  try {
    return await chromium.launch(launchOpts);
  } catch (err) {
    if (launchOpts?.channel || launchOpts?.executablePath) {
      return await chromium.launch({
        headless: launchOpts.headless,
        args: launchOpts.args,
      });
    }
    throw err;
  }
}

export function buildDiagnosticError(diagnostics: WebRecorderDiagnostics): string {
  const parts: string[] = [];
  if (diagnostics.pageErrors.length > 0) {
    parts.push(`Uncaught pageerror(s): ${diagnostics.pageErrors.join(" | ")}`);
  }
  if (diagnostics.consoleErrors.length > 0) {
    parts.push(`Console error(s): ${diagnostics.consoleErrors.join(" | ")}`);
  }
  if (diagnostics.httpErrors.length > 0) {
    parts.push(`HTTP >=400 API response(s): ${diagnostics.httpErrors.join(" | ")}`);
  }
  return parts.join("\n");
}

function assertStrictDiagnostics(session: ActiveWebSession): void {
  if (!session.strict) return;
  const msg = buildDiagnosticError(session.diagnostics);
  if (msg) {
    throw new Error(`Strict accuracy gate failed:\n${msg}`);
  }
}

function resolveTargetIsoDate(dateSpec: string): {
  iso: string;
  display: string;
  digits: string;
  year: number;
  month: number;
  day: number;
} {
  const raw = String(dateSpec || "today").trim();
  const todayUtc = new Date().toISOString().slice(0, 10);
  let iso: string;
  if (raw.toLowerCase() === "today") {
    iso = todayUtc;
  } else if (/^[+-]\d+d$/i.test(raw)) {
    const days = Number(raw.slice(0, -1));
    const [y, m, d] = todayUtc.split("-").map(Number);
    const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
    iso = dt.toISOString().slice(0, 10);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    iso = raw;
  } else {
    throw new Error(
      `Invalid datePicker target "${dateSpec}". Expected "today", "+Nd", "-Nd", or "YYYY-MM-DD".`,
    );
  }
  const [yearStr, monthStr, dayStr] = iso.split("-");
  return {
    iso,
    display: `${dayStr}/${monthStr}/${yearStr}`,
    digits: `${dayStr}${monthStr}${yearStr}`,
    year: Number(yearStr),
    month: Number(monthStr),
    day: Number(dayStr),
  };
}

function getScopedLocator(page: Page, selector: string, preset: WebUiPreset): Locator {
  const base = page.locator(selector);
  if (preset.preferVisibleLocator) {
    return base.locator("visible=true").first();
  }
  return base.first();
}

async function waitForPageSettled(
  page: Page,
  preset: WebUiPreset,
  skeletonTimeoutMs = 6000,
): Promise<void> {
  const rootSel = (preset.appRootSelectors ?? ["#app > *", "body > *"]).join(", ");
  await page.waitForSelector(rootSel, { state: "visible", timeout: 20000 });

  const contentSel = (preset.contentReadySelectors ?? ["main", "form"]).join(", ");
  await page.waitForSelector(contentSel, { state: "visible", timeout: 15000 }).catch(() => {});

  const skeletonSelectors = preset.skeletonSelectors ?? [];
  if (skeletonSelectors.length > 0) {
    const combined = skeletonSelectors.join(", ");
    await page
      .waitForFunction(
        (sel: string) => {
          const nodes = document.querySelectorAll(sel);
          for (const n of nodes) {
            const rect = n.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return false;
          }
          return true;
        },
        combined,
        { timeout: skeletonTimeoutMs },
      )
      .catch(() => {});
  }

  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await page.waitForTimeout(150);
}

async function extractA11yInfo(el: Locator, maskValue = false) {
  try {
    return await el.evaluate((node, shouldMask) => {
      const htmlEl = node as HTMLElement;
      const tag = node.tagName.toLowerCase();
      const inputEl = node as HTMLInputElement;
      const explicitRole = node.getAttribute("role") ?? undefined;
      const implicitRole =
        tag === "button"
          ? "button"
          : tag === "a"
            ? "link"
            : tag === "select"
              ? "combobox"
              : tag === "textarea"
                ? "textbox"
                : tag === "input"
                  ? inputEl.type === "checkbox"
                    ? "checkbox"
                    : inputEl.type === "radio"
                      ? "radio"
                      : "textbox"
                  : undefined;

      const ariaLabel = node.getAttribute("aria-label")?.trim();
      let labelText: string | undefined;
      if (node.id) {
        const labelEl = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
        labelText = labelEl?.textContent?.trim() || undefined;
      }
      const textContent = htmlEl.innerText?.trim() || node.textContent?.trim() || undefined;
      const placeholder = node.getAttribute("placeholder")?.trim() || undefined;
      const name = ariaLabel || labelText || textContent || placeholder;
      const description =
        node.getAttribute("aria-description")?.trim() ||
        node.getAttribute("title")?.trim() ||
        undefined;

      let value: string | undefined;
      if ("value" in inputEl && typeof inputEl.value === "string" && inputEl.value.length > 0) {
        const isSecret = shouldMask || inputEl.type === "password";
        value = isSecret ? "***" : inputEl.value;
      }

      return {
        role: explicitRole || implicitRole,
        name: name ? name.slice(0, 120) : undefined,
        label: labelText || ariaLabel,
        description,
        value,
      };
    }, maskValue);
  } catch {
    return undefined;
  }
}

async function parkCursorForTyping(
  page: Page,
  session: ActiveWebSession,
  rawBbox: DomRect | null,
): Promise<void> {
  if (!rawBbox) return;
  const vw = session.cssViewport.width;
  const vh = session.cssViewport.height;
  const parkX = Math.min(vw - 24, Math.max(24, rawBbox.x + rawBbox.width - 12));
  const belowY = rawBbox.y + rawBbox.height + 14;
  const aboveY = rawBbox.y - 14;
  const parkY = belowY <= vh - 24 ? belowY : Math.max(24, aboveY);

  await page
    .evaluate(() =>
      (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(true),
    )
    .catch(() => {});
  await moveMouseHuman(
    page,
    {
      cssViewport: session.cssViewport,
      mousePos: session.mousePos,
      rng: session.rng,
      onPointerSample: (s) => session.telemetry.updatePointer(s.x, s.y, "text", s.button),
    },
    parkX,
    parkY,
    { fast: true, profile: session.pacing },
  );
  session.telemetry.updatePointer(parkX, parkY, "text", "none", rawBbox);
}

function mapActionType(actionType: WebRecorderAction["type"]): FSceneActionType {
  switch (actionType) {
    case "datePicker":
      return "select";
    case "scrollTo":
      return "scroll";
    case "waitForSelector":
    case "waitForAudioIdle":
      return "wait";
    case "assertVisible":
    case "assertUrl":
    case "assertText":
      return "assert";
    case "evaluate":
      return "custom";
    default:
      return actionType;
  }
}

async function glideScroll(
  page: Page,
  opts: {
    y?: number;
    fraction?: number;
    selector?: string;
    containerSelector?: string;
    durationMs?: number;
    easing?: "linear" | "easeInOut";
  },
): Promise<number> {
  const durationMs = Math.max(0, Math.round(opts.durationMs ?? 600));
  const easing = opts.easing ?? "easeInOut";
  return await page.evaluate(
    async ({ y, fraction, selector, containerSelector, durMs, easeMode }) => {
      const container = containerSelector
        ? (document.querySelector(containerSelector) as HTMLElement | null)
        : null;
      const startY = container ? container.scrollTop : window.scrollY;
      const maxY = container
        ? Math.max(0, container.scrollHeight - container.clientHeight)
        : Math.max(0, document.documentElement.scrollHeight - window.innerHeight);

      let targetY = startY;
      if (typeof fraction === "number" && Number.isFinite(fraction)) {
        targetY = Math.max(0, Math.min(maxY, maxY * Math.max(0, Math.min(1, fraction))));
      } else if (typeof y === "number" && Number.isFinite(y)) {
        targetY = Math.max(0, Math.min(maxY, y));
      } else if (selector) {
        const el = document.querySelector(selector);
        if (el) {
          const rect = el.getBoundingClientRect();
          if (container) {
            const cRect = container.getBoundingClientRect();
            const desiredTop =
              container.scrollTop + (rect.top - cRect.top) - container.clientHeight * 0.35;
            targetY = Math.max(0, Math.min(maxY, desiredTop));
          } else {
            const desiredTop = window.scrollY + rect.top - window.innerHeight * 0.35;
            targetY = Math.max(0, Math.min(maxY, desiredTop));
          }
        }
      }

      const delta = targetY - startY;
      const applyScroll = (val: number) => {
        if (container) {
          container.scrollTop = val;
        } else {
          window.scrollTo({ top: val, behavior: "instant" as ScrollBehavior });
        }
      };

      if (durMs <= 16 || Math.abs(delta) < 1) {
        applyScroll(targetY);
        return Math.round(targetY);
      }

      await new Promise<void>((resolve) => {
        const t0 = performance.now();
        const step = (now: number) => {
          const t = Math.min(1, (now - t0) / durMs);
          const eased =
            easeMode === "linear" ? t : t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
          applyScroll(startY + delta * eased);
          if (t < 1) {
            requestAnimationFrame(step);
          } else {
            applyScroll(targetY);
            resolve();
          }
        };
        requestAnimationFrame(step);
      });

      return Math.round(targetY);
    },
    {
      y: opts.y,
      fraction: opts.fraction,
      selector: opts.selector,
      containerSelector: opts.containerSelector,
      durMs: durationMs,
      easeMode: easing,
    },
  );
}

async function ensureTargetVisibleSmoothly(
  page: Page,
  targetLoc: Locator,
  selector: string,
  vh: number,
  marginPx: number,
  smooth: boolean,
): Promise<void> {
  if (!smooth) {
    await targetLoc.scrollIntoViewIfNeeded().catch(() => {});
    return;
  }
  const box = await targetLoc.boundingBox().catch(() => null);
  if (box && box.y >= marginPx && box.y + box.height <= vh - marginPx) {
    return;
  }
  await glideScroll(page, { selector, durationMs: 320, easing: "easeInOut" }).catch(() => {});
  const afterBox = await targetLoc.boundingBox().catch(() => null);
  if (!afterBox || afterBox.y < marginPx || afterBox.y + afterBox.height > vh - marginPx) {
    // Nested scrollable container fallback when window scroll cannot reveal target
    await targetLoc.scrollIntoViewIfNeeded().catch(() => {});
  }
}

const execFileAsync = promisify(execFile);

function resolveCaptureFfmpegPath(explicit?: string): string {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const winWinget = path.join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe");
    if (fs.existsSync(winWinget)) return winWinget;
  }
  return explicit || process.env.FFMPEG_PATH || "ffmpeg";
}

function resolveBundleDir(outputDir: string, baseName: string): string {
  const resolved = path.resolve(outputDir);
  if (resolved.endsWith(".fscene")) {
    return resolved;
  }
  return path.join(resolved, `${baseName}.fscene`);
}

export function writeFSceneBundle(
  bundleDir: string,
  manifest: FSceneManifest,
  timeline: FSceneTimeline,
): {
  manifestPath: string;
  timelinePath: string;
  manifest: FSceneManifest;
  timeline: FSceneTimeline;
} {
  const validManifest = parseFSceneManifest(manifest);
  const validTimeline = parseFSceneTimeline(timeline);

  fs.mkdirSync(bundleDir, { recursive: true });
  const manifestPath = path.join(bundleDir, "manifest.json");
  const timelinePath = path.join(bundleDir, validManifest.tracks.timeline || "timeline.json");

  fs.writeFileSync(manifestPath, JSON.stringify(validManifest, null, 2));
  fs.writeFileSync(timelinePath, JSON.stringify(validTimeline, null, 2));

  return {
    manifestPath,
    timelinePath,
    manifest: validManifest,
    timeline: validTimeline,
  };
}

export function readFSceneBundle(bundleDir: string): FSceneBundle {
  const manifestPath = path.join(bundleDir, "manifest.json");
  const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
  const manifest = parseFSceneManifest(rawManifest);

  const timelinePath = path.join(bundleDir, manifest.tracks.timeline || "timeline.json");
  const rawTimeline = JSON.parse(fs.readFileSync(timelinePath, "utf8")) as unknown;
  const timeline = parseFSceneTimeline(rawTimeline);

  return { manifest, timeline };
}

/**
 * Launches or reuses a Chromium browser, navigates to `url`, waits for hydration/skeletons,
 * installs strict diagnostics gates, and starts Direct CDP `.fscene` v1 capture.
 */
export async function startRecording(
  options: StartWebRecordingOptions,
): Promise<StartWebRecordingResult> {
  const {
    url,
    outputDir,
    width,
    height,
    preset = "desktop",
    uiPreset: uiPresetInput = "generic-web",
    theme = (process.env.RECORD_THEME as "dark" | "light") || "dark",
    filename,
    fps = 60,
    format = "webp",
    quality = 90,
    maxFramesInFlight = 3,
    holdoutMs = 180,
    initStorage = null,
    browser = null,
    allowSse = false,
    strict = true,
    allowedHttpErrors = [],
    allowedConsoleErrors = [],
    legacyDomCursor = false,
    pacing: pacingInput = PACING_PROFILE,
    pacingRules,
    scrollMarginPx = 96,
    smoothPreClickScroll = true,
    headless,
    captureAudio = false,
    interceptSpeechSynthesis,
    ffmpegPath,
  } = options;
  const pacing = resolvePacingProfile(pacingInput);
  const shouldInterceptSpeech = interceptSpeechSynthesis ?? captureAudio;

  const uiPreset = resolveUiPreset(uiPresetInput);
  const sessionId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const resolvedOutDir = path.resolve(outputDir || "./recordings");
  const baseName = filename ? path.basename(filename, path.extname(filename)) : sessionId;
  const bundleDir = resolveBundleDir(resolvedOutDir, baseName);
  fs.mkdirSync(bundleDir, { recursive: true });

  const normalizedTheme = String(theme).toLowerCase() === "light" ? "light" : "dark";
  const isMobile = String(preset).toLowerCase() === "mobile";
  const vw = Number(width) || (isMobile ? 390 : Number(process.env.RECORD_WIDTH) || 1280);
  const vh = Number(height) || (isMobile ? 844 : Number(process.env.RECORD_HEIGHT) || 720);
  const deviceScaleFactor = isMobile ? 2 : 1;
  const viewport: FSceneViewport = { width: vw, height: vh, deviceScaleFactor };

  const ownsBrowser = !browser;
  const activeBrowser =
    browser || (await launchRecorderBrowser({ headless, deviceScaleFactor, captureAudio }));

  const context = await activeBrowser.newContext({
    viewport: { width: vw, height: vh },
    deviceScaleFactor,
    ...(isMobile ? { isMobile: true, hasTouch: true } : {}),
    colorScheme: normalizedTheme,
  });

  await context.addInitScript(
    ({
      storageEntries,
      selectedTheme,
      suppressEvents,
      themeClasses,
      themeStorageKeys,
      injectedCss,
    }) => {
      try {
        if (storageEntries && typeof storageEntries === "object") {
          for (const [k, v] of Object.entries(storageEntries)) {
            window.localStorage.setItem(k, String(v));
          }
        }
      } catch {
        // Ignore restricted storage origins
      }

      try {
        const isDark = selectedTheme === "dark";
        for (const key of themeStorageKeys) {
          window.localStorage.setItem(key, key.includes("dark") ? String(isDark) : selectedTheme);
        }
        const applyThemeClasses = () => {
          const root = document.documentElement;
          if (!root) return;
          for (const cls of themeClasses) {
            root.classList.toggle(cls, isDark);
          }
        };
        applyThemeClasses();
        document.addEventListener("DOMContentLoaded", applyThemeClasses);
      } catch {
        // Ignore
      }

      try {
        if (suppressEvents.length > 0 && typeof window.EventSource === "function") {
          const origAdd = window.EventSource.prototype.addEventListener;
          window.EventSource.prototype.addEventListener = function (
            this: EventSource,
            type: string,
            ...rest: [unknown, unknown?]
          ) {
            if (suppressEvents.includes(type)) return;
            return origAdd.apply(this, [type, ...rest] as Parameters<typeof origAdd>);
          };
        }
      } catch {
        // Ignore
      }

      if (injectedCss) {
        const injectStyle = () => {
          const style = document.createElement("style");
          style.textContent = injectedCss;
          (document.head || document.documentElement).appendChild(style);
        };
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", injectStyle);
        } else {
          injectStyle();
        }
      }

      try {
        window.print = () => {};
        window.open = () =>
          ({
            focus: () => {},
            print: () => {},
            close: () => {},
            document: { write: () => {}, close: () => {} },
          }) as unknown as Window;
      } catch {
        // Ignore
      }
    },
    {
      storageEntries: initStorage,
      selectedTheme: normalizedTheme,
      suppressEvents: allowSse ? [] : (uiPreset.suppressSseEvents ?? []),
      themeClasses: uiPreset.themeClasses ?? ["dark"],
      themeStorageKeys: uiPreset.themeStorageKeys ?? ["theme"],
      injectedCss: uiPreset.injectedCss ?? "",
    },
  );

  if (legacyDomCursor) {
    await context.addInitScript((mobileMode) => {
      (window as { __astrakeSetTyping?: (flag: boolean) => void }).__astrakeSetTyping = (flag) => {
        const el = document.getElementById("astrake-cursor");
        if (el) el.classList.toggle("typing", Boolean(flag));
      };

      const injectCursor = () => {
        if (document.getElementById("astrake-cursor")) return;
        const size = mobileMode ? 22 : 20;
        const clickSize = mobileMode ? 16 : 14;
        const style = document.createElement("style");
        style.textContent = `
          #astrake-cursor {
            position: fixed; top: -40px; left: -40px;
            width: ${size}px; height: ${size}px; border-radius: 50%;
            background: rgba(255, 82, 82, 0.82); border: 2px solid rgba(255, 255, 255, 0.95);
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35); pointer-events: none;
            z-index: 2147483647; transform: translate(-50%, -50%);
            transition: width 0.12s ease, height 0.12s ease, opacity 0.18s ease, transform 0.18s ease;
          }
          #astrake-cursor.clicking { width: ${clickSize}px; height: ${clickSize}px; }
          #astrake-cursor.typing { opacity: 0.28; transform: translate(-50%, -50%) scale(0.82); }
        `;
        (document.head || document.documentElement).appendChild(style);
        const cursor = document.createElement("div");
        cursor.id = "astrake-cursor";
        (document.body || document.documentElement).appendChild(cursor);
        document.addEventListener(
          "mousemove",
          (e) => {
            cursor.style.left = `${e.clientX}px`;
            cursor.style.top = `${e.clientY}px`;
          },
          true,
        );
        document.addEventListener(
          "mousedown",
          (e) => {
            cursor.style.left = `${e.clientX}px`;
            cursor.style.top = `${e.clientY}px`;
            cursor.classList.add("clicking");
          },
          true,
        );
        document.addEventListener("mouseup", () => cursor.classList.remove("clicking"), true);
      };

      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", injectCursor);
      } else {
        injectCursor();
      }
    }, isMobile);
  }

  if (captureAudio || shouldInterceptSpeech) {
    await context.addInitScript(
      ({ enableAudioTap, enableSpeechHook }) => {
        const w = window as unknown as Record<string, unknown>;
        const state = {
          activeMediaCount: 0,
          activeOscillators: 0,
          activeSpeechCount: 0,
          lastAudioAtMs: 0,
          speechEvents: [] as Array<{
            id: string;
            text: string;
            lang: string;
            rate: number;
            wallMs: number;
          }>,
          recorderStartWallMs: 0,
          recordingMimeType: "",
        };
        w.__astrakeAudioState = state;
        w.__astrakeIsAudioIdle = () =>
          state.activeMediaCount <= 0 &&
          state.activeOscillators <= 0 &&
          state.activeSpeechCount <= 0 &&
          (state.lastAudioAtMs === 0 || Date.now() - state.lastAudioAtMs > 180);

        let masterCtx: AudioContext | null = null;
        let masterDest: MediaStreamAudioDestinationNode | null = null;
        let recorder: MediaRecorder | null = null;
        const chunks: Blob[] = [];
        const ctxDestMap = new WeakMap<BaseAudioContext, MediaStreamAudioDestinationNode>();
        const hookedMedia = new WeakSet<HTMLMediaElement>();

        const ensureMasterRecorder = (): {
          ctx: AudioContext;
          dest: MediaStreamAudioDestinationNode;
        } | null => {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioCtx || typeof MediaRecorder === "undefined") return null;
          if (!masterCtx) {
            masterCtx = new AudioCtx();
            masterDest = masterCtx.createMediaStreamDestination();
            // Keep silent carrier so MediaRecorder continuously timestamps packets while active
            const silentOsc = masterCtx.createOscillator();
            (silentOsc as unknown as { __astrakeInternal?: boolean }).__astrakeInternal = true;
            const silentGain = masterCtx.createGain();
            silentGain.gain.value = 0;
            silentOsc.connect(silentGain);
            silentGain.connect(masterDest);
            silentOsc.start();
            if (masterCtx.state === "suspended") {
              void masterCtx.resume().catch(() => {});
            }
            const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
            const chosenMime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
            state.recordingMimeType = chosenMime || "audio/webm";
            recorder = chosenMime
              ? new MediaRecorder(masterDest.stream, { mimeType: chosenMime })
              : new MediaRecorder(masterDest.stream);
            recorder.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };
            state.recorderStartWallMs = Date.now();
            recorder.start(100);
          } else if (masterCtx.state === "suspended") {
            void masterCtx.resume().catch(() => {});
          }
          return masterDest ? { ctx: masterCtx, dest: masterDest } : null;
        };

        if (enableAudioTap) {
          const origConnect = AudioNode.prototype.connect;
          const connectNode = origConnect as unknown as (
            this: AudioNode,
            dest: AudioNode,
          ) => AudioNode;
          AudioNode.prototype.connect = function (
            this: AudioNode,
            destNode: unknown,
            ...rest: unknown[]
          ): unknown {
            const ret = origConnect.apply(this, [destNode, ...rest] as Parameters<
              typeof origConnect
            >);
            try {
              const ctx = this.context;
              if (ctx && destNode === ctx.destination) {
                const master = ensureMasterRecorder();
                if (master) {
                  state.lastAudioAtMs = Date.now();
                  if (ctx === master.ctx) {
                    connectNode.call(this, master.dest);
                  } else {
                    let subDest = ctxDestMap.get(ctx);
                    if (!subDest && "createMediaStreamDestination" in ctx) {
                      subDest = (ctx as AudioContext).createMediaStreamDestination();
                      ctxDestMap.set(ctx, subDest);
                      const bridged = master.ctx.createMediaStreamSource(subDest.stream);
                      connectNode.call(bridged, master.dest);
                    }
                    if (subDest) {
                      connectNode.call(this, subDest);
                    }
                  }
                }
              }
            } catch {
              // Ignore cross-context or disposed node errors
            }
            return ret;
          } as typeof AudioNode.prototype.connect;

          const hookScheduleProto = (proto: unknown) => {
            const p = proto as { start?: (...a: number[]) => void } | undefined;
            if (!p?.start) return;
            const origStart = p.start;
            p.start = function (this: AudioScheduledSourceNode, ...args: number[]) {
              if ((this as unknown as { __astrakeInternal?: boolean }).__astrakeInternal) {
                return origStart.apply(this, args);
              }
              state.activeOscillators++;
              state.lastAudioAtMs = Date.now();
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                state.activeOscillators = Math.max(0, state.activeOscillators - 1);
                state.lastAudioAtMs = Date.now();
              };
              this.addEventListener?.("ended", finish, { once: true });
              const res = origStart.apply(this, args);
              const stopArg = typeof args[2] === "number" ? args[2] : undefined;
              if (stopArg && stopArg > 0) {
                setTimeout(finish, Math.round(stopArg * 1000) + 60);
              }
              return res;
            };
          };
          hookScheduleProto(window.OscillatorNode?.prototype);
          hookScheduleProto(window.AudioBufferSourceNode?.prototype);

          const origPlay = HTMLMediaElement.prototype.play;
          HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
            state.activeMediaCount++;
            state.lastAudioAtMs = Date.now();
            if (!hookedMedia.has(this)) {
              hookedMedia.add(this);
              const markDone = () => {
                state.activeMediaCount = Math.max(0, state.activeMediaCount - 1);
                state.lastAudioAtMs = Date.now();
              };
              this.addEventListener("ended", markDone);
              this.addEventListener("pause", markDone);
              try {
                const master = ensureMasterRecorder();
                const mediaCap = this as HTMLMediaElement & {
                  captureStream?: () => MediaStream;
                  mozCaptureStream?: () => MediaStream;
                };
                const stream = mediaCap.captureStream?.() ?? mediaCap.mozCaptureStream?.();
                if (master && stream && stream.getAudioTracks().length > 0) {
                  const src = master.ctx.createMediaStreamSource(stream);
                  src.connect(master.dest);
                }
              } catch {
                // Ignore tainted cross-origin media elements
              }
            }
            return origPlay.apply(this);
          };
        }

        if (enableSpeechHook && "speechSynthesis" in window && window.speechSynthesis) {
          let speechSeq = 0;
          const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
          const synth = window.speechSynthesis;
          const origCancel = synth.cancel.bind(synth);
          synth.speak = (utterance: SpeechSynthesisUtterance) => {
            const text = String(utterance?.text ?? "").trim();
            if (!text) return;
            const rate = Math.max(0.25, Math.min(4, Number(utterance.rate || 1)));
            const wallMs = Date.now();
            const id = `app_speech_${++speechSeq}`;
            state.speechEvents.push({
              id,
              text,
              lang: String(utterance.lang || navigator.language || "en-US"),
              rate,
              wallMs,
            });
            state.activeSpeechCount++;
            state.lastAudioAtMs = wallMs;
            const words = Math.max(1, text.split(/\s+/).length);
            const estMs = Math.max(250, Math.round((words * 320) / rate));
            const t1 = setTimeout(() => {
              pendingTimers.delete(t1);
              try {
                utterance.onstart?.(new Event("start") as unknown as SpeechSynthesisEvent);
              } catch {
                // Ignore handler errors
              }
            }, 10);
            const t2 = setTimeout(() => {
              pendingTimers.delete(t2);
              state.activeSpeechCount = Math.max(0, state.activeSpeechCount - 1);
              state.lastAudioAtMs = Date.now();
              try {
                utterance.onend?.(new Event("end") as unknown as SpeechSynthesisEvent);
              } catch {
                // Ignore handler errors
              }
            }, estMs);
            pendingTimers.add(t1);
            pendingTimers.add(t2);
          };
          synth.cancel = () => {
            for (const t of pendingTimers) clearTimeout(t);
            pendingTimers.clear();
            state.activeSpeechCount = 0;
            origCancel();
          };
        }

        w.__astrakeFlushCapturedAudio = async () => {
          let base64 = "";
          if (recorder && recorder.state !== "inactive") {
            await new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 1500);
              recorder?.addEventListener(
                "stop",
                () => {
                  clearTimeout(timeout);
                  resolve();
                },
                { once: true },
              );
              try {
                recorder?.stop();
              } catch {
                clearTimeout(timeout);
                resolve();
              }
            });
          }
          if (chunks.length > 0) {
            const blob = new Blob(chunks, { type: state.recordingMimeType || "audio/webm" });
            const buf = new Uint8Array(await blob.arrayBuffer());
            if (buf.byteLength > 0) {
              const parts: string[] = [];
              const step = 0x8000;
              for (let i = 0; i < buf.length; i += step) {
                parts.push(String.fromCharCode(...buf.subarray(i, i + step)));
              }
              base64 = btoa(parts.join(""));
            }
          }
          if (masterCtx) {
            await masterCtx.close().catch(() => {});
          }
          return {
            mimeType: state.recordingMimeType || "audio/webm",
            base64,
            recorderStartWallMs: state.recorderStartWallMs,
            speechEvents: state.speechEvents,
          };
        };
      },
      { enableAudioTap: captureAudio, enableSpeechHook: shouldInterceptSpeech },
    );
  }

  const diagnostics: WebRecorderDiagnostics = {
    pageErrors: [],
    consoleErrors: [],
    httpErrors: [],
  };
  const targetOrigin = new URL(url).origin;

  const page = await context.newPage();
  const initMouse = { x: Math.round(vw * 0.5), y: Math.round(vh * 0.35) };
  let cdpRecorder: CdpFrameRecorder | null = null;

  page.on("pageerror", (err) => {
    diagnostics.pageErrors.push(err?.message || String(err));
  });

  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text() || "";
    if (allowedConsoleErrors.some((pat) => text.includes(pat))) return;
    diagnostics.consoleErrors.push(text);
  });

  page.on("response", (res) => {
    try {
      const status = res.status();
      if (status < 400) return;
      const resUrl = res.url();
      const parsed = new URL(resUrl);
      if (parsed.origin !== targetOrigin) return;
      if (
        allowedHttpErrors.some((pat) => resUrl.includes(pat) || `${status}:${resUrl}`.includes(pat))
      ) {
        return;
      }
      diagnostics.httpErrors.push(`${status} ${res.request().method()} ${parsed.pathname}`);
    } catch {
      // Ignore malformed URLs
    }
  });

  let startedAtWallMs = Date.now();
  let pageTitle: string | undefined;
  let userAgent: string | undefined;
  const telemetry = new TelemetryCollector();

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitForPageSettled(page, uiPreset, 6000);
    await page.mouse.move(initMouse.x, initMouse.y).catch(() => {});
    pageTitle = await page.title().catch(() => undefined);
    userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);

    if (strict) {
      const errMsg = buildDiagnosticError(diagnostics);
      if (errMsg) {
        throw new Error(`Initial page load accuracy gate failed (${url}):\n${errMsg}`);
      }
    }

    const target: FSceneTarget = {
      kind: "web",
      title: pageTitle || undefined,
      url,
      platform: os.platform(),
      userAgent,
    };

    cdpRecorder = createCdpFrameRecorder({
      page,
      context,
      bundleDir,
      sessionId,
      target,
      viewport,
      nominalFps: fps,
      format,
      quality,
      maxFramesInFlight,
      holdoutMs,
      writeManifestOnStop: false,
    });
    const recInfo = await cdpRecorder.start();
    startedAtWallMs = recInfo.startedAtWallMs;
    telemetry.start(startedAtWallMs, initMouse);

    activeSessions.set(sessionId, {
      sessionId,
      url,
      browser: activeBrowser,
      ownsBrowser,
      context,
      page,
      cdpRecorder,
      bundleDir,
      outputDir: resolvedOutDir,
      startedAt: startedAtWallMs,
      viewport,
      cssViewport: { width: vw, height: vh },
      deviceScaleFactor,
      mousePos: initMouse,
      rng: createRng(filename || sessionId),
      lastPauseMs: 0,
      strict: strict !== false,
      diagnostics,
      preset: uiPreset,
      pacing,
      pacingRules,
      scrollMarginPx,
      smoothPreClickScroll,
      telemetry,
      target,
      captureAudio,
      interceptSpeechSynthesis: shouldInterceptSpeech,
      ffmpegPath,
    });
  } catch (err) {
    telemetry.stop();
    await cdpRecorder?.abort().catch(() => {});
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    if (ownsBrowser) {
      await activeBrowser.close().catch(() => {});
    }
    throw err;
  }

  return {
    sessionId,
    url,
    bundleDir,
    viewport,
    cssViewport: { width: vw, height: vh },
    deviceScaleFactor,
    outputDir: resolvedOutDir,
  };
}

/**
 * Executes an ordered list of UI actions on an active web capture session,
 * recording decoupled 60Hz pointer samples, keystrokes, DOM rects, a11y metadata, and semantic actions.
 */
export async function interactWithPage(
  sessionId: string,
  actions: WebRecorderAction[],
): Promise<string[]> {
  const session = activeSessions.get(sessionId);
  if (!session) {
    throw new Error(`No active recording session with ID: ${sessionId}`);
  }

  const { page, startedAt, preset, pacing, pacingRules, telemetry } = session;
  const results: string[] = [];

  const movePointer = async (x: number, y: number, fast = false, targetRect?: DomRect) => {
    await moveMouseHuman(
      page,
      {
        cssViewport: session.cssViewport,
        mousePos: session.mousePos,
        rng: session.rng,
        onPointerSample: (s) => telemetry.updatePointer(s.x, s.y, s.state, s.button, targetRect),
      },
      x,
      y,
      { fast, profile: pacing },
    );
  };

  for (const action of actions) {
    let rawBbox: DomRect | null = null;
    let targetA11y: Awaited<ReturnType<typeof extractA11yInfo>>;

    const selector = "selector" in action ? action.selector : undefined;
    const needsVisibleTarget =
      Boolean(selector) &&
      [
        "click",
        "type",
        "clear",
        "hover",
        "select",
        "autocomplete",
        "pinInput",
        "datePicker",
        "assertVisible",
        "assertText",
      ].includes(action.type);

    if (selector && needsVisibleTarget) {
      const targetLoc = getScopedLocator(page, selector, preset);
      await targetLoc.waitFor({ state: "visible", timeout: action.timeout || 15000 });
      await ensureTargetVisibleSmoothly(
        page,
        targetLoc,
        selector,
        session.cssViewport.height,
        session.scrollMarginPx,
        session.smoothPreClickScroll,
      );
      await page.waitForTimeout(80);
      rawBbox = await targetLoc.boundingBox();
      targetA11y = await extractA11yInfo(
        targetLoc,
        action.type === "pinInput" || (action.type === "type" && Boolean(action.masked)),
      );

      if (rawBbox) {
        telemetry.recordDomSnapshot({
          selector,
          rect: rawBbox,
          a11y: targetA11y,
        });
      }

      if (
        rawBbox &&
        (["click", "type", "hover", "select", "autocomplete"].includes(action.type) ||
          (action.type === "pinInput" && action.mode !== "keypad"))
      ) {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const cx = rawBbox.x + rawBbox.width / 2;
        const cy = rawBbox.y + rawBbox.height / 2;
        await movePointer(cx, cy, false, rawBbox);
        await page.waitForTimeout(pacing.preClickBeatMs);
      }
    }

    const timestampMs = Math.max(0, Date.now() - startedAt);
    let pauseMs = 0;

    switch (action.type) {
      case "wait": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const waitMs = resolveWaitMs(action, pacing);
        pauseMs = waitMs;
        await page.waitForTimeout(waitMs);
        results.push(`waited ${waitMs}ms`);
        break;
      }

      case "scroll": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        await page.evaluate(
          ({ x, y, smooth }) => {
            window.scrollBy({
              left: x || 0,
              top: y ?? 300,
              behavior: smooth !== false ? "smooth" : "auto",
            });
          },
          { x: action.x, y: action.y, smooth: action.smooth },
        );
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        if (pauseMs > 0) {
          await page.waitForTimeout(pauseMs);
        }
        results.push(`scrolled (${action.x || 0}, ${action.y ?? 300})`);
        break;
      }

      case "scrollTo": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const landedY = await glideScroll(page, {
          y: action.y,
          fraction: action.fraction,
          selector: action.selector,
          containerSelector: action.containerSelector,
          durationMs: action.durationMs,
          easing: action.easing,
        });
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        if (pauseMs > 0) {
          await page.waitForTimeout(pauseMs);
        }
        results.push(`scrolledTo (y=${landedY}, durationMs=${action.durationMs ?? 600})`);
        break;
      }

      case "click": {
        const loc = getScopedLocator(page, action.selector, preset);
        if (rawBbox) {
          telemetry.updatePointer(
            rawBbox.x + rawBbox.width / 2,
            rawBbox.y + rawBbox.height / 2,
            "down",
            "left",
            rawBbox,
          );
        }
        await loc.click({ noWaitAfter: true, timeout: action.timeout || 10000 });
        if (rawBbox) {
          telemetry.updatePointer(
            rawBbox.x + rawBbox.width / 2,
            rawBbox.y + rawBbox.height / 2,
            "up",
            "none",
            rawBbox,
          );
        }
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`clicked ${action.selector}`);
        break;
      }

      case "hover": {
        const loc = getScopedLocator(page, action.selector, preset);
        await loc.hover({ timeout: action.timeout || 10000 });
        if (rawBbox) {
          telemetry.updatePointer(
            rawBbox.x + rawBbox.width / 2,
            rawBbox.y + rawBbox.height / 2,
            "hover",
            "none",
            rawBbox,
          );
        }
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`hovered ${action.selector}`);
        break;
      }

      case "type": {
        const targetLoc = getScopedLocator(page, action.selector, preset);
        await targetLoc.waitFor({ state: "visible", timeout: action.timeout || 15000 });
        await targetLoc.click({ noWaitAfter: true, timeout: action.timeout || 10000 });
        if (action.clear) {
          const existingVal = await targetLoc.inputValue().catch(() => "");
          if (existingVal) {
            await page.keyboard.press("ControlOrMeta+a");
            await page.keyboard.press("Backspace");
            const leftover = await targetLoc.inputValue().catch(() => "");
            if (leftover) await targetLoc.fill("");
          }
        }
        const fieldBox = (await targetLoc.boundingBox()) || rawBbox;
        await parkCursorForTyping(page, session, fieldBox);
        await typeHuman(
          page,
          action.text || "",
          session.rng,
          "text",
          (trace) => {
            telemetry.recordKeystroke({
              key: trace.key,
              code: trace.code,
              text: action.masked ? undefined : trace.text,
              masked: Boolean(action.masked),
              targetRect: fieldBox ?? undefined,
            });
          },
          pacing,
        );
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`typed "${action.masked ? "***" : action.text}" into ${action.selector}`);
        break;
      }

      case "pinInput": {
        const digits = String(action.pin || "").replace(/\D/g, "");
        if (action.mode === "keypad") {
          await page
            .evaluate(() =>
              (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
            )
            .catch(() => {});
          let prev = "";
          const tpl =
            action.keypadSelectorTemplate ||
            'button.au-pin-key[aria-label="Digit {digit}"], button[aria-label="Digit {digit}"]';
          for (const d of digits) {
            const btnSel = tpl.replaceAll("{digit}", d);
            const btn = getScopedLocator(page, btnSel, preset);
            await btn.waitFor({ state: "visible", timeout: 8000 });
            const bBox = await btn.boundingBox();
            if (bBox) {
              await movePointer(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2, false, bBox);
              await page.waitForTimeout(80);
              telemetry.updatePointer(
                bBox.x + bBox.width / 2,
                bBox.y + bBox.height / 2,
                "down",
                "left",
                bBox,
              );
            }
            await btn.click({ noWaitAfter: true });
            telemetry.recordKeystroke({
              key: "*",
              masked: true,
              targetRect: bBox ?? rawBbox ?? undefined,
            });
            await page.waitForTimeout(computeKeystrokeDelay(d, prev, session.rng, "pin", pacing));
            prev = d;
          }
        } else {
          const pinLoc = getScopedLocator(page, action.selector, preset);
          await pinLoc.click({ noWaitAfter: true, timeout: 8000 });
          await parkCursorForTyping(page, session, rawBbox);
          await typeHuman(
            page,
            digits,
            session.rng,
            "pin",
            () => {
              telemetry.recordKeystroke({
                key: "*",
                masked: true,
                targetRect: rawBbox ?? undefined,
              });
            },
            pacing,
          );
        }
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`entered PIN (${digits.length} digits)`);
        break;
      }

      case "datePicker": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const target = resolveTargetIsoDate(action.date);
        const mode = action.mode === "type" ? "type" : "calendar";
        const rootLoc = getScopedLocator(page, action.selector, preset);
        const tagName = await rootLoc.evaluate((node) => node.tagName.toLowerCase());

        const inputLoc =
          tagName === "input"
            ? rootLoc
            : rootLoc
                .locator('input[placeholder="DD/MM/YYYY"], input[inputmode="numeric"], input')
                .first();
        const openBtnSel =
          preset.calendarSelectors?.openButton ?? 'button[aria-label="Open Calendar"]';
        const calendarBtnLoc =
          tagName === "input"
            ? rootLoc.locator("xpath=..").locator(openBtnSel).first()
            : rootLoc.locator(openBtnSel).first();

        if (mode === "type") {
          await inputLoc.waitFor({ state: "visible", timeout: action.timeout || 10000 });
          await inputLoc.scrollIntoViewIfNeeded().catch(() => {});
          const iBox = await inputLoc.boundingBox();
          if (iBox) {
            await movePointer(iBox.x + iBox.width / 2, iBox.y + iBox.height / 2, false, iBox);
            await page.waitForTimeout(pacing.preClickBeatMs);
          }
          await inputLoc.click({ noWaitAfter: true });
          const existingVal = await inputLoc.inputValue().catch(() => "");
          if (existingVal) {
            await page.keyboard.press("ControlOrMeta+a");
            await page.keyboard.press("Backspace");
            const leftover = await inputLoc.inputValue().catch(() => "");
            if (leftover) await inputLoc.fill("");
          }
          await parkCursorForTyping(page, session, iBox || rawBbox);
          await typeHuman(
            page,
            target.digits,
            session.rng,
            "text",
            (trace) => {
              telemetry.recordKeystroke({
                key: trace.key,
                text: trace.text,
                masked: false,
                targetRect: iBox ?? undefined,
              });
            },
            pacing,
          );
          await page.waitForTimeout(150);
          const actual = (await inputLoc.inputValue()).trim();
          if (actual !== target.display) {
            throw new Error(
              `DatePicker type verification failed on ${action.selector}: expected "${target.display}", got "${actual}"`,
            );
          }
        } else {
          await calendarBtnLoc.waitFor({ state: "visible", timeout: action.timeout || 10000 });
          await calendarBtnLoc.scrollIntoViewIfNeeded().catch(() => {});
          const btnBox = await calendarBtnLoc.boundingBox();
          if (btnBox) {
            await movePointer(
              btnBox.x + btnBox.width / 2,
              btnBox.y + btnBox.height / 2,
              false,
              btnBox,
            );
            await page.waitForTimeout(pacing.preClickBeatMs);
          }
          await calendarBtnLoc.click({ noWaitAfter: true });

          const calRootSel = preset.calendarSelectors?.root ?? '[data-slot="calendar"]';
          const calLoc = page.locator(calRootSel).first();
          await calLoc.waitFor({ state: "visible", timeout: 8000 });
          await page.waitForTimeout(300);

          const nativeSel =
            preset.calendarSelectors?.nativeSelect ?? 'select[data-slot="native-select"]';
          const selects = calLoc.locator(nativeSel);
          if ((await selects.count()) >= 2) {
            const monthSelect = selects.nth(0);
            const yearSelect = selects.nth(1);
            const curYear = Number(await yearSelect.inputValue());
            if (curYear !== target.year) {
              const yBox = await yearSelect.boundingBox();
              if (yBox) {
                await movePointer(yBox.x + yBox.width / 2, yBox.y + yBox.height / 2, false, yBox);
                await page.waitForTimeout(pacing.preClickBeatMs);
              }
              await yearSelect.selectOption(String(target.year));
              await page.waitForTimeout(300);
            }
            const curMonth = Number(await monthSelect.inputValue());
            if (curMonth !== target.month) {
              const mBox = await monthSelect.boundingBox();
              if (mBox) {
                await movePointer(mBox.x + mBox.width / 2, mBox.y + mBox.height / 2, false, mBox);
                await page.waitForTimeout(pacing.preClickBeatMs);
              }
              await monthSelect.selectOption(String(target.month));
              await page.waitForTimeout(300);
            }
          }

          const cellSelBase =
            preset.calendarSelectors?.dayCell(target.iso) ?? `[data-value="${target.iso}"]`;
          let dayLoc = calLoc
            .locator(`${cellSelBase}:not([data-outside-view]):not([data-disabled])`)
            .first();
          if ((await dayLoc.count()) === 0) {
            dayLoc = calLoc.locator(`${cellSelBase}:not([data-disabled])`).first();
          }
          await dayLoc.waitFor({ state: "visible", timeout: 5000 });
          await dayLoc.scrollIntoViewIfNeeded().catch(() => {});
          const dBox = await dayLoc.boundingBox();
          if (dBox) {
            await movePointer(dBox.x + dBox.width / 2, dBox.y + dBox.height / 2, false, dBox);
            await page.waitForTimeout(160);
          }
          await dayLoc.click({ noWaitAfter: true });
          await calLoc.waitFor({ state: "hidden", timeout: 5000 });
          await page.waitForTimeout(150);

          const actual = (await inputLoc.inputValue()).trim();
          if (actual !== target.display) {
            throw new Error(
              `DatePicker calendar verification failed on ${action.selector}: expected "${target.display}", got "${actual}"`,
            );
          }
        }

        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`set date "${target.display}" (${mode}) in ${action.selector}`);
        break;
      }

      case "clear": {
        const loc = getScopedLocator(page, action.selector, preset);
        await loc.fill("");
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`cleared ${action.selector}`);
        break;
      }

      case "upload": {
        const loc = getScopedLocator(page, action.selector, preset);
        await loc.setInputFiles(action.files);
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`uploaded files to ${action.selector}`);
        break;
      }

      case "press": {
        const key = action.key || "Enter";
        if (action.selector) {
          await getScopedLocator(page, action.selector, preset).press(key);
        } else {
          await page.keyboard.press(key);
        }
        telemetry.recordKeystroke({
          key,
          code: key,
          masked: false,
          targetRect: rawBbox ?? undefined,
        });
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`pressed ${key}`);
        break;
      }

      case "select": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const loc = getScopedLocator(page, action.selector, preset);
        const tagName = await loc.evaluate((node) => node.tagName.toLowerCase());

        if (tagName === "select") {
          const opt = action.value !== undefined ? action.value : { label: action.label ?? "" };
          await loc.selectOption(opt);
        } else {
          const trigger =
            tagName === "button" ? loc : loc.locator('button[role="combobox"], button').first();
          const tBox = await trigger.boundingBox();
          if (tBox) {
            await movePointer(tBox.x + tBox.width / 2, tBox.y + tBox.height / 2, false, tBox);
            await page.waitForTimeout(100);
          }
          await trigger.click({ noWaitAfter: true });
          await page.waitForTimeout(300);

          const optionText = action.label || action.value || "";
          const baseOpts = preset.comboboxOptionSelectors ?? ['[role="option"]'];
          const optionSelector = optionText
            ? baseOpts.map((sel) => `${sel}:has-text("${optionText}")`).join(", ")
            : baseOpts.join(", ");

          const optLoc = page.locator(optionSelector).first();
          await optLoc.waitFor({ state: "visible", timeout: action.timeout || 10000 });
          await optLoc.scrollIntoViewIfNeeded().catch(() => {});
          const oBox = await optLoc.boundingBox();
          if (oBox) {
            await movePointer(oBox.x + oBox.width / 2, oBox.y + oBox.height / 2, false, oBox);
            await page.waitForTimeout(pacing.preClickBeatMs);
          }
          await optLoc.click({ noWaitAfter: true });
        }
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`selected "${action.label || action.value}" in ${action.selector}`);
        break;
      }

      case "autocomplete": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const triggerLoc = getScopedLocator(page, action.selector, preset);
        await triggerLoc.waitFor({ state: "visible", timeout: action.timeout || 10000 });
        const tagName = await triggerLoc.evaluate((node) => node.tagName.toLowerCase());
        await triggerLoc.click({ noWaitAfter: true, timeout: 10000 });
        await page.waitForTimeout(250);

        let inputLoc: Locator;
        if (tagName === "input" || tagName === "textarea") {
          inputLoc = triggerLoc;
        } else {
          const innerCount = await triggerLoc.locator('input[role="combobox"], input').count();
          if (innerCount > 0) {
            inputLoc = triggerLoc.locator('input[role="combobox"], input').first();
          } else {
            const inputSel =
              action.inputSelector ||
              (preset.comboboxInputSelectors ?? ['input[role="combobox"]']).join(", ");
            inputLoc = page.locator(inputSel).first();
            await inputLoc.waitFor({ state: "visible", timeout: 10000 });
          }
        }

        const iBox = await inputLoc.boundingBox();
        if (iBox) {
          await movePointer(iBox.x + iBox.width / 2, iBox.y + iBox.height / 2, false, iBox);
          await page.waitForTimeout(120);
        }
        await inputLoc.click({ noWaitAfter: true });
        await inputLoc.fill("");
        await parkCursorForTyping(page, session, iBox || rawBbox);
        await typeHuman(
          page,
          action.query || "",
          session.rng,
          "text",
          (trace) => {
            telemetry.recordKeystroke({
              key: trace.key,
              text: trace.text,
              masked: false,
              targetRect: iBox ?? undefined,
            });
          },
          pacing,
        );

        const baseOpts = preset.comboboxOptionSelectors ?? ['[role="option"]'];
        const itemSel = action.optionText
          ? baseOpts.map((sel) => `${sel}:has-text("${action.optionText}")`).join(", ")
          : baseOpts.join(", ");
        const itemLoc = page.locator(itemSel).first();
        await itemLoc.waitFor({ state: "visible", timeout: action.timeout || 12000 });
        await page.waitForTimeout(250);

        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const itemBox = await itemLoc.boundingBox();
        if (itemBox) {
          await movePointer(
            itemBox.x + itemBox.width / 2,
            itemBox.y + itemBox.height / 2,
            false,
            itemBox,
          );
          await page.waitForTimeout(pacing.preClickBeatMs);
        }
        await itemLoc.click({ noWaitAfter: true });
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(
          `autocompleted "${action.query}" -> "${action.optionText || "first"}" in ${action.selector}`,
        );
        break;
      }

      case "navigate": {
        await page
          .evaluate(() =>
            (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
          )
          .catch(() => {});
        const targetUrl = new URL(action.url, page.url()).toString();
        let didSpaNavigate = false;
        try {
          const currentUrlObj = new URL(page.url());
          const targetUrlObj = new URL(targetUrl);
          if (currentUrlObj.origin === targetUrlObj.origin) {
            const fullPath = targetUrlObj.pathname + targetUrlObj.search + targetUrlObj.hash;
            didSpaNavigate = await page.evaluate(async (dest: string) => {
              const appEl = document.querySelector("#app") as {
                __vue_app__?: {
                  config?: {
                    globalProperties?: {
                      $router?: {
                        options?: { history?: { base?: string } };
                        push: (p: string) => Promise<void>;
                      };
                    };
                  };
                };
              } | null;
              const router = appEl?.__vue_app__?.config?.globalProperties?.$router;
              if (!router) return false;
              const base = String(router.options?.history?.base || "").replace(/\/$/, "");
              let pushPath = dest;
              if (base && (pushPath === base || pushPath.startsWith(`${base}/`))) {
                pushPath = pushPath.slice(base.length) || "/";
              }
              await router.push(pushPath);
              return true;
            }, fullPath);
          }
        } catch {
          didSpaNavigate = false;
        }

        if (!didSpaNavigate) {
          await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: action.timeout || 30000,
          });
        }
        await waitForPageSettled(page, preset, 4000);
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push(`navigated to ${targetUrl} (spa: ${didSpaNavigate})`);
        break;
      }

      case "waitForSelector": {
        const loc = getScopedLocator(page, action.selector, preset);
        await loc.waitFor({
          state: action.state || "visible",
          timeout: action.timeout || 15000,
        });
        results.push(`found ${action.selector} (${action.state || "visible"})`);
        break;
      }

      case "assertVisible":
        results.push(`asserted visible ${action.selector}`);
        break;

      case "assertUrl": {
        const currentUrl = page.url();
        const ok = action.includes
          ? currentUrl.includes(action.includes)
          : action.regex
            ? new RegExp(action.regex).test(currentUrl)
            : true;
        if (!ok) {
          throw new Error(
            `URL assertion failed: expected "${action.includes || action.regex}", got "${currentUrl}"`,
          );
        }
        results.push(`asserted URL contains ${action.includes || action.regex}`);
        break;
      }

      case "assertText": {
        const loc = getScopedLocator(page, action.selector, preset);
        const txt = (await loc.textContent()) || "";
        if (action.contains && !txt.includes(action.contains)) {
          throw new Error(
            `Text assertion failed on ${action.selector}: expected "${action.contains}", got "${txt.slice(0, 120)}"`,
          );
        }
        results.push(`asserted text on ${action.selector}`);
        break;
      }

      case "evaluate": {
        await page.evaluate(action.script);
        pauseMs = resolvePauseMs(action, pacing, pacingRules);
        await page.waitForTimeout(pauseMs);
        results.push("evaluated script");
        break;
      }

      case "waitForAudioIdle": {
        await page
          .waitForFunction(
            () =>
              (window as { __astrakeIsAudioIdle?: () => boolean }).__astrakeIsAudioIdle?.() !==
              false,
            undefined,
            { timeout: action.timeout || 15000 },
          )
          .catch(() => {});
        pauseMs = 200;
        await page.waitForTimeout(pauseMs);
        results.push("waited for audio idle");
        break;
      }
    }

    if (pauseMs > 0) {
      session.lastPauseMs = pauseMs;
    }

    assertStrictDiagnostics(session);

    const endTimestampMs = Math.max(timestampMs, Date.now() - startedAt);
    const metadata: Record<string, unknown> = {
      originalActionType: action.type,
    };
    if (
      (action.type === "wait" || action.type === "waitForAudioIdle") &&
      endTimestampMs - timestampMs > 1500
    ) {
      metadata.idleHold = true;
    }
    if (action.id) {
      metadata.actionId = action.id;
    }
    if (action.zoom !== undefined) {
      metadata.zoom = action.zoom;
    }

    telemetry.recordAction({
      id: action.id,
      timestampMs,
      endTimestampMs,
      type: mapActionType(action.type),
      selector,
      label: "label" in action ? action.label : undefined,
      value:
        action.type === "type"
          ? action.masked
            ? "***"
            : action.text
          : action.type === "select"
            ? action.value
            : action.type === "datePicker"
              ? action.date
              : undefined,
      key: action.type === "press" ? action.key || "Enter" : undefined,
      url: action.type === "navigate" ? action.url : undefined,
      rect: rawBbox ?? undefined,
      a11y: targetA11y,
      paceHint: action.pace,
      metadata,
    });
  }

  return results;
}

/**
 * Stops CDP capture cleanly after closing hold beat, writes Zod-validated `.fscene` v1
 * `manifest.json` and `timeline.json`, and asserts strict diagnostics gates.
 */
export async function stopRecording(sessionId: string): Promise<StopWebRecordingResult> {
  const session = activeSessions.get(sessionId);
  if (!session) {
    throw new Error(`No active recording session with ID: ${sessionId}`);
  }

  const {
    browser,
    ownsBrowser,
    context,
    page,
    cdpRecorder,
    bundleDir,
    startedAt,
    viewport,
    diagnostics,
    strict,
    lastPauseMs,
    pacing,
    telemetry,
    target,
    captureAudio,
    interceptSpeechSynthesis,
    ffmpegPath,
  } = session;
  activeSessions.delete(sessionId);

  await page
    .evaluate(() =>
      (window as { __astrakeSetTyping?: (v: boolean) => void }).__astrakeSetTyping?.(false),
    )
    .catch(() => {});

  const extraClosingMs = Math.max(0, pacing.pause.closing - (lastPauseMs || 0));
  if (extraClosingMs > 0) {
    await page.waitForTimeout(extraClosingMs).catch(() => {});
  }

  let capturedAudioPayload:
    | {
        mimeType?: string;
        base64?: string;
        recorderStartWallMs?: number;
        speechEvents?: Array<{
          id: string;
          text: string;
          lang: string;
          rate: number;
          wallMs: number;
        }>;
      }
    | null
    | undefined = null;
  if (captureAudio || interceptSpeechSynthesis) {
    capturedAudioPayload = await page
      .evaluate(() =>
        (
          window as {
            __astrakeFlushCapturedAudio?: () => Promise<{
              mimeType?: string;
              base64?: string;
              recorderStartWallMs?: number;
              speechEvents?: Array<{
                id: string;
                text: string;
                lang: string;
                rate: number;
                wallMs: number;
              }>;
            }>;
          }
        ).__astrakeFlushCapturedAudio?.(),
      )
      .catch(() => null);
  }

  telemetry.stop();
  const rec = await cdpRecorder.stop();

  await page.close().catch(() => {});
  await context.close().catch(() => {});
  if (ownsBrowser) {
    await browser.close().catch(() => {});
  }

  if (strict) {
    const msg = buildDiagnosticError(diagnostics);
    if (msg) {
      throw new Error(`Strict accuracy gate failed during recording:\n${msg}`);
    }
  }

  if (capturedAudioPayload?.speechEvents) {
    for (const ev of capturedAudioPayload.speechEvents) {
      telemetry.recordAction({
        id: ev.id,
        timestampMs: Math.max(0, ev.wallMs - startedAt),
        type: "custom",
        label: ev.text,
        metadata: {
          originalActionType: "app-speech",
          text: ev.text,
          lang: ev.lang,
          rate: ev.rate,
        },
      });
    }
  }

  const audioTracks: FSceneAudioTrack[] = [];
  if (captureAudio && capturedAudioPayload?.base64) {
    const rawBytes = Buffer.from(capturedAudioPayload.base64, "base64");
    if (rawBytes.byteLength > 0) {
      const audioDir = path.join(bundleDir, "audio");
      fs.mkdirSync(audioDir, { recursive: true });
      const tmpExt = (capturedAudioPayload.mimeType || "").includes("ogg") ? "ogg" : "webm";
      const tmpRawPath = path.join(audioDir, `app-audio-raw.${tmpExt}`);
      const wavPath = path.join(audioDir, "app-audio.wav");
      fs.writeFileSync(tmpRawPath, rawBytes);
      const ffmpegBin = resolveCaptureFfmpegPath(ffmpegPath);
      await execFileAsync(ffmpegBin, [
        "-v",
        "error",
        "-y",
        "-i",
        tmpRawPath,
        "-ar",
        "48000",
        "-ac",
        "2",
        "-c:a",
        "pcm_s16le",
        wavPath,
      ]);
      fs.rmSync(tmpRawPath, { force: true });
      const wavSize = fs.existsSync(wavPath) ? fs.statSync(wavPath).size : 0;
      const pcmDurationMs =
        wavSize > 44 ? Math.round(((wavSize - 44) / (48000 * 2 * 2)) * 1000 * 100) / 100 : 0;
      const startMs =
        capturedAudioPayload.recorderStartWallMs && capturedAudioPayload.recorderStartWallMs > 0
          ? Math.max(
              0,
              Math.round((capturedAudioPayload.recorderStartWallMs - startedAt) * 100) / 100,
            )
          : 0;
      audioTracks.push({
        id: "app-audio",
        kind: "system",
        path: "audio/app-audio.wav",
        format: "wav",
        sampleRateHz: 48000,
        channels: 2,
        durationMs: pcmDurationMs,
        startMs,
      });
    }
  }

  const timeline = telemetry.buildTimeline();
  const manifest = parseFSceneManifest({
    schemaVersion: FSCENE_SCHEMA_VERSION,
    producerVersion: PRODUCT_VERSION,
    sessionId,
    createdAt: new Date().toISOString(),
    target,
    viewport,
    durationMs: Math.max(0, Math.round(rec.durationMs)),
    nominalFps: 60,
    frames: rec.frames,
    tracks: {
      timeline: "timeline.json",
      audio: audioTracks,
      captions: [],
    },
    captureStats: rec.stats,
  });

  const written = writeFSceneBundle(bundleDir, manifest, timeline);

  return {
    sessionId,
    bundleDir,
    manifestPath: written.manifestPath,
    timelinePath: written.timelinePath,
    manifest: written.manifest,
    timeline: written.timeline,
    diagnostics,
    captureStats: rec.stats,
  };
}

/**
 * Convenience single-call capture runner executing start -> interact -> stop.
 */
export async function recordWebSession(
  options: StartWebRecordingOptions,
  actions: WebRecorderAction[],
): Promise<StopWebRecordingResult> {
  const started = await startRecording(options);
  try {
    if (actions.length > 0) {
      await interactWithPage(started.sessionId, actions);
    }
    return await stopRecording(started.sessionId);
  } catch (err) {
    if (activeSessions.has(started.sessionId)) {
      const s = activeSessions.get(started.sessionId);
      activeSessions.delete(started.sessionId);
      s?.telemetry.stop();
      await s?.cdpRecorder.abort().catch(() => {});
      await s?.page.close().catch(() => {});
      await s?.context.close().catch(() => {});
      if (s?.ownsBrowser) {
        await s.browser.close().catch(() => {});
      }
    }
    throw err;
  }
}

export function getActiveSession(sessionId: string): ActiveWebSession | null {
  return activeSessions.get(sessionId) ?? null;
}

/**
 * Adapter implementation conforming to `@astrake/recorder-shared` `CaptureAdapter` contract.
 */
export class WebCaptureAdapter implements CaptureAdapter {
  readonly id = "capture-web";
  readonly targetKind = "web" as const;

  private cdp: CdpFrameRecorder | null = null;
  private config: CaptureSessionConfig | null = null;
  private page: Page | null = null;
  private context: BrowserContext | null = null;
  private browser: Browser | null = null;
  private ownsBrowser = false;

  constructor(
    private readonly targetUrl: string,
    private readonly browserInstance?: Browser,
  ) {}

  async start(config: CaptureSessionConfig): Promise<void> {
    this.config = config;
    const activeBrowser =
      this.browserInstance ??
      (await launchRecorderBrowser({ deviceScaleFactor: config.viewport.deviceScaleFactor }));
    this.browser = activeBrowser;
    this.ownsBrowser = !this.browserInstance;

    this.context = await activeBrowser.newContext({
      viewport: { width: config.viewport.width, height: config.viewport.height },
      deviceScaleFactor: config.viewport.deviceScaleFactor,
    });
    this.page = await this.context.newPage();
    await this.page.goto(this.targetUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

    const preset = resolveUiPreset(config.uiPreset as WebUiPreset | undefined);
    await waitForPageSettled(this.page, preset, 4000);

    this.cdp = createCdpFrameRecorder({
      page: this.page,
      context: this.context,
      bundleDir: config.outputDir,
      sessionId: config.sessionId,
      target: { kind: "web", url: this.targetUrl },
      viewport: config.viewport,
      nominalFps: config.fps ?? 60,
      writeManifestOnStop: true,
    });
    await this.cdp.start();
  }

  async stop(): Promise<FSceneCaptureStats> {
    if (!this.cdp) {
      throw new Error("WebCaptureAdapter is not started");
    }
    const res = await this.cdp.stop();
    await this.page?.close().catch(() => {});
    await this.context?.close().catch(() => {});
    if (this.ownsBrowser) {
      await this.browser?.close().catch(() => {});
    }
    if (this.config) {
      writeCdpManifest({
        bundleDir: this.config.outputDir,
        sessionId: this.config.sessionId,
        target: { kind: "web", url: this.targetUrl },
        viewport: this.config.viewport,
        durationMs: res.durationMs,
        nominalFps: this.config.fps ?? 60,
        frames: res.frames,
        captureStats: res.stats,
      });
    }
    return res.stats;
  }

  getStats(): FSceneCaptureStats {
    if (!this.cdp) {
      return {
        receivedFrames: 0,
        emittedFrames: 0,
        reorderedFrames: 0,
        droppedOutOfOrderFrames: 0,
      };
    }
    return this.cdp.getStats();
  }
}
