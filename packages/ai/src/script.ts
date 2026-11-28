import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type FSceneHoldStrategy,
  type FSceneNarrationCue,
  FSceneNarrationCueSchema,
} from "@astrake/recorder-shared";
import type { LocaleCode, TranslatorProvider } from "./types.js";

export type MultilingualText = string | Record<LocaleCode, string>;

export interface GlossaryRule {
  readonly term: string;
  readonly replacement?: string;
  readonly byLocale?: Record<LocaleCode, string>;
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
}

export interface ExternalLocaleFileData {
  readonly cues: Record<string, string>;
  readonly glossary: GlossaryRule[];
}

export interface ScriptCueInput {
  readonly id: string;
  readonly timestampMs: number;
  readonly endTimestampMs?: number;
  readonly narrate: MultilingualText;
  readonly voice?: string;
  readonly actionEventId?: string;
  readonly holdStrategy?: FSceneHoldStrategy;
}

export interface ResolveScriptOptions {
  readonly cues: readonly ScriptCueInput[];
  readonly targetLocale: LocaleCode;
  readonly fallbackLocale?: LocaleCode;
  readonly localeOverrides?: Record<string, string>;
  readonly glossary?: readonly GlossaryRule[];
  readonly translator?: TranslatorProvider;
}

/**
 * Loads an external JSON locale file supporting either a flat `{ [cueId]: text }` map
 * or a structured `{ cues: { ... }, glossary?: GlossaryRule[] | Record<string, string> }` payload.
 */
export async function loadLocaleFile(filePath: string): Promise<ExternalLocaleFileData> {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid locale JSON file at ${filePath}: expected an object.`);
  }

  const record = parsed as Record<string, unknown>;
  if (record.cues && typeof record.cues === "object" && !Array.isArray(record.cues)) {
    const cues: Record<string, string> = {};
    for (const [k, v] of Object.entries(record.cues as Record<string, unknown>)) {
      if (typeof v === "string") {
        cues[k] = v;
      }
    }
    const glossary = normalizeGlossaryField(record.glossary);
    return { cues, glossary };
  }

  const cues: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string") {
      cues[k] = v;
    }
  }
  return { cues, glossary: [] };
}

export async function loadLocaleFromDir(
  localesDir: string,
  locale: LocaleCode,
): Promise<ExternalLocaleFileData | undefined> {
  const candidates = [
    join(localesDir, `${locale}.json`),
    join(localesDir, `${locale.split("-")[0]}.json`),
  ];
  for (const candidate of candidates) {
    try {
      return await loadLocaleFile(candidate);
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

function normalizeGlossaryField(raw: unknown): GlossaryRule[] {
  if (!raw) {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is GlossaryRule =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as GlossaryRule).term === "string",
    );
  }
  if (typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, val]) => typeof val === "string")
      .map(([term, replacement]) => ({
        term,
        replacement: replacement as string,
      }));
  }
  return [];
}

/**
 * Deterministically applies SaaS glossary term overrides (longest terms first) so brand names,
 * UI labels, and acronyms stay consistent across localized scripts.
 */
export function applyGlossaryOverrides(
  text: string,
  locale: LocaleCode,
  glossary: readonly GlossaryRule[],
): string {
  if (glossary.length === 0 || text.length === 0) {
    return text;
  }

  const sorted = [...glossary].sort((a, b) => b.term.length - a.term.length);
  let output = text;

  for (const rule of sorted) {
    if (!rule.term) {
      continue;
    }
    const replacement = resolveRuleReplacement(rule, locale);
    if (replacement === undefined) {
      continue;
    }
    const escaped = escapeRegExp(rule.term);
    const wholeWord = rule.wholeWord ?? true;
    const pattern = wholeWord ? `\\b${escaped}\\b` : escaped;
    const flags = rule.caseSensitive ? "g" : "gi";
    output = output.replace(new RegExp(pattern, flags), () => replacement);
  }

  return output;
}

function resolveRuleReplacement(rule: GlossaryRule, locale: LocaleCode): string | undefined {
  if (rule.byLocale) {
    if (typeof rule.byLocale[locale] === "string") {
      return rule.byLocale[locale];
    }
    const lang = locale.split("-")[0];
    if (lang && typeof rule.byLocale[lang] === "string") {
      return rule.byLocale[lang];
    }
  }
  return rule.replacement;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickInlineLocaleText(
  narrate: MultilingualText,
  targetLocale: LocaleCode,
  fallbackLocale: LocaleCode,
): { text?: string; resolvedLocale?: LocaleCode } {
  if (typeof narrate === "string") {
    return { text: narrate, resolvedLocale: fallbackLocale };
  }
  if (typeof narrate[targetLocale] === "string") {
    return { text: narrate[targetLocale], resolvedLocale: targetLocale };
  }
  const shortTarget = targetLocale.split("-")[0];
  if (shortTarget) {
    for (const [key, value] of Object.entries(narrate)) {
      if (
        key.split("-")[0]?.toLowerCase() === shortTarget.toLowerCase() &&
        typeof value === "string"
      ) {
        return { text: value, resolvedLocale: key };
      }
    }
  }
  if (typeof narrate[fallbackLocale] === "string") {
    return { text: narrate[fallbackLocale], resolvedLocale: fallbackLocale };
  }
  const firstEntry = Object.entries(narrate).find(([, v]) => typeof v === "string");
  return firstEntry
    ? { text: firstEntry[1], resolvedLocale: firstEntry[0] }
    : { text: undefined, resolvedLocale: undefined };
}

/**
 * Resolves multilingual cues into validated `FSceneNarrationCue[]` for a target locale,
 * applying external locale JSON overrides, optional translator fallback, and SaaS glossary rules.
 */
export async function resolveLocalizedCues(
  options: ResolveScriptOptions,
): Promise<FSceneNarrationCue[]> {
  const fallbackLocale = options.fallbackLocale ?? "en-US";
  const glossary = options.glossary ?? [];
  const resolved: FSceneNarrationCue[] = [];

  for (const cue of options.cues) {
    const overrideText = options.localeOverrides?.[cue.id];
    let text: string;

    if (typeof overrideText === "string" && overrideText.trim().length > 0) {
      text = overrideText;
    } else {
      const picked = pickInlineLocaleText(cue.narrate, options.targetLocale, fallbackLocale);
      if (!picked.text || picked.text.trim().length === 0) {
        throw new Error(
          `Narration cue "${cue.id}" has no text for locale "${options.targetLocale}" or fallback "${fallbackLocale}".`,
        );
      }

      if (
        options.translator &&
        picked.resolvedLocale &&
        picked.resolvedLocale.toLowerCase() !== options.targetLocale.toLowerCase()
      ) {
        const translated = await options.translator.translate({
          text: picked.text,
          sourceLocale: picked.resolvedLocale,
          targetLocale: options.targetLocale,
        });
        text = translated.text;
      } else {
        text = picked.text;
      }
    }

    const withGlossary = applyGlossaryOverrides(text, options.targetLocale, glossary).trim();
    resolved.push(
      FSceneNarrationCueSchema.parse({
        id: cue.id,
        timestampMs: cue.timestampMs,
        endTimestampMs: cue.endTimestampMs,
        text: withGlossary,
        locale: options.targetLocale,
        voice: cue.voice,
        actionEventId: cue.actionEventId,
        holdStrategy: cue.holdStrategy ?? "stretch-idle",
      }),
    );
  }

  return resolved;
}
