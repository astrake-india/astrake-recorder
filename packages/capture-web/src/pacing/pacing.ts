import {
  DEFAULT_CALM_TRAINING_PACING,
  EXACT_PACING_PROFILE,
  type FSceneActionEvent,
  type FSceneMouseButton,
  type FScenePointerState,
  type PacingPauseMap,
  type PacingPresetName,
  type PacingProfile,
  type PacingRule,
  SNAPPY_PACING_PROFILE,
} from "@astrake/recorder-shared";
import type { Page } from "playwright";

export const PACING_PROFILE: PacingProfile = DEFAULT_CALM_TRAINING_PACING;
export { EXACT_PACING_PROFILE, SNAPPY_PACING_PROFILE, type PacingPresetName };

export function resolvePacingProfile(
  input?: PacingPresetName | PacingProfile | string,
): PacingProfile {
  if (!input) return PACING_PROFILE;
  if (typeof input === "object") return input;
  const key = input.trim().toLowerCase();
  if (key === "snappy") return SNAPPY_PACING_PROFILE;
  if (key === "exact") return EXACT_PACING_PROFILE;
  return PACING_PROFILE;
}

export type PacingActionInput = {
  type: string;
  selector?: string;
  mode?: string;
  pace?: keyof PacingPauseMap;
  paceOverride?: boolean;
  pauseAfter?: number;
  ms?: number;
};

export interface PacingMouseSession {
  cssViewport?: { width: number; height: number };
  mousePos?: { x: number; y: number };
  rng?: () => number;
  onPointerSample?: (sample: {
    x: number;
    y: number;
    state: FScenePointerState;
    button?: FSceneMouseButton;
  }) => void;
}

export interface KeystrokeTrace {
  key: string;
  code?: string;
  text?: string;
  masked: boolean;
}

/**
 * Default extensible heuristics replacing product-specific button regexes.
 * Callers can override or extend via `profile.rules` or `customRules`.
 */
export const DEFAULT_PACING_RULES: PacingRule[] = [
  {
    id: "generic-submit-click",
    actionTypes: ["click"],
    selectorPattern:
      /\b(?:Save|Submit|Confirm|Create|Complete|Continue|Next|Done|Apply|Finish|Sign In|Check In|Cancel)\b/i,
    pauseMs: PACING_PROFILE.pause.submit,
  },
  {
    id: "generic-modal-open-click",
    actionTypes: ["click"],
    selectorPattern: /\b(?:Open Modal|New Item|Add Entry|Create New|Book|Schedule)\b/i,
    pauseMs: PACING_PROFILE.pause.modal,
  },
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function hashSeed(seed: string | number | undefined): number {
  const str = String(seed ?? "astrake-calm-training");
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0 || 1;
}

/**
 * Deterministic Mulberry32 PRNG seeded per session so human timing variance is reproducible.
 */
export function createRng(seed?: string | number): () => number {
  let state = typeof seed === "number" && Number.isFinite(seed) ? seed >>> 0 || 1 : hashSeed(seed);
  return function nextRandom(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Computes natural keystroke delay for Calm Training (~95ms/char avg) or PIN (~135ms/digit avg).
 */
export function computeKeystrokeDelay(
  char: string,
  prevChar: string,
  rng?: () => number,
  kind: "text" | "pin" = "text",
  profile: PacingProfile = PACING_PROFILE,
): number {
  const r = typeof rng === "function" ? rng() : Math.random();
  if (kind === "pin") {
    return Math.round(profile.pinMinMs + r * (profile.pinMaxMs - profile.pinMinMs));
  }

  let delay = profile.typingMinMs + r * (profile.typingMaxMs - profile.typingMinMs);
  if (prevChar && /[ ,.;:/\-]/.test(prevChar)) {
    delay += 38;
  }
  if (char && /^[A-Z]$/.test(char) && (!prevChar || !/^[A-Z]$/.test(prevChar))) {
    delay += 22;
  }
  return Math.round(delay);
}

function toRuleActionType(actionType: string): FSceneActionEvent["type"] {
  switch (actionType) {
    case "datePicker":
      return "select";
    case "waitForSelector":
      return "wait";
    case "assertVisible":
    case "assertUrl":
    case "assertText":
      return "assert";
    case "evaluate":
      return "custom";
    default:
      return actionType as FSceneActionEvent["type"];
  }
}

function matchesSelectorPattern(selector: string, pattern?: RegExp | string): boolean {
  if (!pattern) return true;
  if (typeof pattern === "string") {
    return selector.toLowerCase().includes(pattern.toLowerCase());
  }
  return pattern.test(selector);
}

/**
 * Resolves canonical post-action pause duration (ms) for Calm Training consistency,
 * evaluating configurable `PacingRule[]` heuristics before action-type fallbacks.
 */
export function resolvePauseMs(
  action: PacingActionInput | undefined,
  profile: PacingProfile = PACING_PROFILE,
  customRules?: PacingRule[],
): number {
  if (!action) return profile.pause.click;

  if (typeof action.pauseAfter === "number" && Number.isFinite(action.pauseAfter)) {
    return Math.max(0, action.pauseAfter);
  }
  if (action.pace && profile.pause[action.pace] != null) {
    return profile.pause[action.pace];
  }

  const rules = customRules ?? profile.rules ?? DEFAULT_PACING_RULES;
  const mappedType = toRuleActionType(action.type);
  const selector = String(action.selector ?? "");
  const inDialog = /\[role=["'](?:alert)?dialog["']\]/i.test(selector);

  for (const rule of rules) {
    if (!rule.actionTypes.includes(mappedType)) continue;
    if (rule.id === "generic-modal-open-click" && inDialog) continue;
    if (matchesSelectorPattern(selector, rule.selectorPattern)) {
      return Math.max(0, rule.pauseMs);
    }
  }

  switch (action.type) {
    case "type":
    case "clear":
      return profile.pause.field;
    case "datePicker":
      return action.mode === "calendar" ? profile.pause.select : profile.pause.field;
    case "select":
    case "autocomplete":
    case "pinInput":
    case "press":
    case "upload":
      return profile.pause.select;
    case "navigate":
      return profile.pause.page;
    case "scroll":
    case "scrollTo":
      return profile.pause.scroll;
    default:
      return profile.pause.click;
  }
}

/**
 * Honors explicit numeric wait duration (`action.ms`) verbatim, falling back to pacing rules only when omitted.
 */
export function resolveWaitMs(
  action: PacingActionInput | undefined,
  profile: PacingProfile = PACING_PROFILE,
): number {
  if (typeof action?.ms === "number" && Number.isFinite(action.ms)) {
    return Math.max(0, action.ms);
  }
  if (action?.pace && profile.pause[action.pace] != null) {
    return profile.pause[action.pace];
  }
  return clamp(profile.pause.intro, 800, profile.pause.closing || profile.pause.intro || 800);
}

/**
 * Smoothstep distance-proportional mouse travel (~520 px/s) with a subtle perpendicular arc
 * and wall-clock pacing so CPU jitter never warps pointer velocity.
 */
export async function moveMouseHuman(
  page: Pick<Page, "mouse" | "waitForTimeout">,
  session: PacingMouseSession,
  targetX: number,
  targetY: number,
  opts: { fast?: boolean; profile?: PacingProfile } = {},
): Promise<void> {
  const profile = opts.profile ?? PACING_PROFILE;
  const vw = session.cssViewport?.width ?? 1280;
  const vh = session.cssViewport?.height ?? 720;
  const tx = clamp(Number(targetX), 1, vw - 1);
  const ty = clamp(Number(targetY), 1, vh - 1);

  if (!session.mousePos) {
    session.mousePos = { x: Math.round(vw * 0.5), y: Math.round(vh * 0.35) };
  }

  const x0 = session.mousePos.x;
  const y0 = session.mousePos.y;
  const dx = tx - x0;
  const dy = ty - y0;
  const dist = Math.hypot(dx, dy);

  if (dist < 2) {
    session.mousePos = { x: tx, y: ty };
    session.onPointerSample?.({ x: tx, y: ty, state: "hover", button: "none" });
    return;
  }

  const durationMs = opts.fast
    ? clamp(dist / 0.9, 140, 260)
    : clamp(dist / (profile.mouseSpeedPxPerSec / 1000), profile.mouseMinMs, profile.mouseMaxMs);
  const steps = Math.max(8, Math.round(durationMs / profile.mouseStepMs));

  const nx = -dy / dist;
  const ny = dx / dist;
  const arcSign = typeof session.rng === "function" ? (session.rng() > 0.5 ? 1 : -1) : 1;
  const arcAmp = opts.fast ? 0 : Math.min(16, dist * 0.035) * arcSign;

  const tStart = Date.now();
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = t * t * (3 - 2 * t);
    const arc = i === steps ? 0 : Math.sin(Math.PI * t) * arcAmp;
    const x = i === steps ? tx : clamp(x0 + dx * u + nx * arc, 1, vw - 1);
    const y = i === steps ? ty : clamp(y0 + dy * u + ny * arc, 1, vh - 1);

    await page.mouse.move(x, y);
    session.mousePos = { x, y };
    session.onPointerSample?.({
      x,
      y,
      state: i === steps ? "hover" : "move",
      button: "none",
    });

    const targetElapsed = Math.round(i * (durationMs / steps));
    const remainingMs = tStart + targetElapsed - Date.now();
    if (remainingMs > 2) {
      await page.waitForTimeout(remainingMs);
    }
  }

  session.mousePos = { x: tx, y: ty };
}

/**
 * Types text character-by-character using deterministic Calm Training human cadence.
 */
export async function typeHuman(
  page: Pick<Page, "keyboard" | "waitForTimeout">,
  text: string,
  rng?: () => number,
  kind: "text" | "pin" = "text",
  onKeystroke?: (trace: KeystrokeTrace) => void,
  profile: PacingProfile = PACING_PROFILE,
): Promise<void> {
  const chars = Array.from(String(text ?? ""));
  let prev = "";
  const masked = kind === "pin";
  for (const ch of chars) {
    if (ch === "\n") {
      await page.keyboard.press("Enter");
      onKeystroke?.({ key: "Enter", code: "Enter", masked });
    } else if (/^[\x20-\x7e]$/.test(ch)) {
      await page.keyboard.type(ch);
      onKeystroke?.({
        key: masked ? "*" : ch,
        text: masked ? undefined : ch,
        masked,
      });
    } else {
      await page.keyboard.insertText(ch);
      onKeystroke?.({
        key: masked ? "*" : ch,
        text: masked ? undefined : ch,
        masked,
      });
    }
    const delayMs = computeKeystrokeDelay(ch, prev, rng, kind, profile);
    if (delayMs > 0) {
      await page.waitForTimeout(delayMs);
    }
    prev = ch;
  }
}
