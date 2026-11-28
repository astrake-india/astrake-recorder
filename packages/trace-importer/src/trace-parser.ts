import type { A11yNodeInfo, DomRect, FSceneActionType } from "@astrake/recorder-shared";

export interface ParsedTraceFrame {
  resourcePath: string;
  timestampMs: number;
  width?: number;
  height?: number;
}

export interface ParsedTraceAction {
  id: string;
  startMs: number;
  endMs: number;
  type: FSceneActionType;
  selector?: string;
  label?: string;
  value?: string;
  key?: string;
  url?: string;
  point?: { x: number; y: number };
  rect?: DomRect;
  a11y?: A11yNodeInfo;
  metadata?: Record<string, unknown>;
}

export interface ParsedPlaywrightTrace {
  title?: string;
  url?: string;
  platform?: string;
  userAgent?: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  actions: ParsedTraceAction[];
  frames: ParsedTraceFrame[];
  minTimestampMs: number;
  maxTimestampMs: number;
}

interface RawTraceEvent {
  type?: string;
  callId?: string;
  startTime?: number;
  endTime?: number;
  timestamp?: number;
  time?: number;
  wallTime?: number;
  monotonicTime?: number;
  class?: string;
  method?: string;
  apiName?: string;
  title?: string;
  params?: Record<string, unknown>;
  point?: { x?: number; y?: number };
  rect?: DomRect;
  boundingBox?: DomRect;
  a11y?: A11yNodeInfo;
  sha1?: string;
  width?: number;
  height?: number;
  options?: {
    viewport?: { width?: number; height?: number };
    deviceScaleFactor?: number;
    userAgent?: string;
  };
  platform?: string;
  snapshot?: {
    callId?: string;
    timestamp?: number;
    viewport?: { width?: number; height?: number };
    frameUrl?: string;
  };
}

function mapPlaywrightMethod(
  methodRaw: string,
  params?: Record<string, unknown>,
): FSceneActionType | null {
  const m = methodRaw.trim().toLowerCase();
  if (m === "click" || m === "check" || m === "uncheck") {
    if (params?.button === "right") return "rightClick";
    if (params?.clickCount === 2) return "dblclick";
    return "click";
  }
  if (m === "dblclick") return "dblclick";
  if (m === "rightclick") return "rightClick";
  if (m === "hover") return "hover";
  if (m === "fill" || m === "type" || m === "presssequentially") return "type";
  if (m === "clear") return "clear";
  if (m === "selectoption" || m === "select") return "select";
  if (m === "press") return "press";
  if (m === "goto" || m === "navigate") return "navigate";
  if (m === "setinputfiles" || m === "upload") return "upload";
  if (m === "draganddrop" || m === "drag") return "drag";
  if (m === "tap") return "tap";
  if (m === "scroll" || m === "wheel") return "scroll";
  if (m === "waitforselector" || m === "waitfortimeout" || m === "waitforloadstate") return "wait";
  if (m.startsWith("expect") || m.startsWith("assert")) return "assert";
  return null;
}

function extractPoint(ev: RawTraceEvent | undefined): { x: number; y: number } | undefined {
  if (!ev) return undefined;
  if (
    ev.point &&
    typeof ev.point.x === "number" &&
    typeof ev.point.y === "number" &&
    Number.isFinite(ev.point.x) &&
    Number.isFinite(ev.point.y)
  ) {
    return { x: ev.point.x, y: ev.point.y };
  }
  const pos = ev.params?.position as { x?: number; y?: number } | undefined;
  if (pos && typeof pos.x === "number" && typeof pos.y === "number") {
    return { x: pos.x, y: pos.y };
  }
  return undefined;
}

function extractRect(
  ev: RawTraceEvent | undefined,
  point?: { x: number; y: number },
): DomRect | undefined {
  const candidate = ev?.rect ?? ev?.boundingBox ?? (ev?.params?.rect as DomRect | undefined);
  if (
    candidate &&
    typeof candidate.x === "number" &&
    typeof candidate.y === "number" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number"
  ) {
    return {
      x: candidate.x,
      y: candidate.y,
      width: Math.max(1, candidate.width),
      height: Math.max(1, candidate.height),
    };
  }
  if (point) {
    return {
      x: Math.max(0, Math.round(point.x - 44)),
      y: Math.max(0, Math.round(point.y - 18)),
      width: 88,
      height: 36,
    };
  }
  return undefined;
}

function extractSelectValue(params?: Record<string, unknown>): string | undefined {
  if (!params) return undefined;
  if (typeof params.value === "string") return params.value;
  if (typeof params.label === "string") return params.label;
  if (Array.isArray(params.options) && params.options.length > 0) {
    const first = params.options[0] as { value?: string; label?: string } | string;
    if (typeof first === "string") return first;
    return first?.label ?? first?.value;
  }
  return undefined;
}

function buildActionLabel(
  type: FSceneActionType,
  rawTitle?: string,
  selector?: string,
  url?: string,
  value?: string,
): string | undefined {
  if (rawTitle && rawTitle.trim().length > 0) return rawTitle.trim();
  if (type === "navigate" && url) return `Navigate to ${url}`;
  if (selector && value) return `${type} "${value}" on ${selector}`;
  if (selector) return `${type} ${selector}`;
  return undefined;
}

/**
 * Parses Playwright trace NDJSON lines (`trace.trace`) and matches screencast/resource image paths.
 */
export function parsePlaywrightTraceEntries(params: {
  ndjsonTexts: string[];
  resourcePaths: string[];
  defaultViewport?: { width: number; height: number; deviceScaleFactor?: number };
}): ParsedPlaywrightTrace {
  const { ndjsonTexts, resourcePaths, defaultViewport } = params;
  const resourceLookup = new Map<string, string>();
  const sortedImageResources: string[] = [];

  for (const resPath of resourcePaths) {
    const normalized = resPath.replace(/\\/g, "/");
    const base = normalized.split("/").pop() ?? normalized;
    const stem = base.replace(/\.(jpe?g|png|webp)$/i, "");
    resourceLookup.set(normalized, normalized);
    resourceLookup.set(base, normalized);
    resourceLookup.set(stem, normalized);
    if (/^resources\//i.test(normalized) && /\.(jpe?g|png|webp)$/i.test(normalized)) {
      sortedImageResources.push(normalized);
    }
  }
  sortedImageResources.sort();

  const beforeMap = new Map<string, RawTraceEvent>();
  const afterMap = new Map<string, RawTraceEvent>();
  const inputMap = new Map<string, RawTraceEvent>();
  const directActions: RawTraceEvent[] = [];
  const rawFrames: Array<{
    resourcePath: string;
    timestampMs: number;
    width?: number;
    height?: number;
  }> = [];

  let viewport = {
    width: defaultViewport?.width ?? 1280,
    height: defaultViewport?.height ?? 720,
    deviceScaleFactor: defaultViewport?.deviceScaleFactor ?? 1,
  };
  let title: string | undefined;
  let url: string | undefined;
  let platform: string | undefined;
  let userAgent: string | undefined;

  const timestamps: number[] = [];

  for (const text of ndjsonTexts) {
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev: RawTraceEvent;
      try {
        ev = JSON.parse(trimmed) as RawTraceEvent;
      } catch {
        continue;
      }

      if (ev.type === "context-options") {
        if (ev.options?.viewport?.width && ev.options?.viewport?.height) {
          viewport = {
            width: ev.options.viewport.width,
            height: ev.options.viewport.height,
            deviceScaleFactor: ev.options.deviceScaleFactor ?? viewport.deviceScaleFactor,
          };
        }
        if (ev.options?.userAgent) userAgent = ev.options.userAgent;
        if (ev.platform) platform = ev.platform;
        if (typeof ev.monotonicTime === "number") timestamps.push(ev.monotonicTime);
        continue;
      }

      if (ev.type === "frame-snapshot" && ev.snapshot) {
        if (ev.snapshot.viewport?.width && ev.snapshot.viewport?.height) {
          viewport = {
            ...viewport,
            width: ev.snapshot.viewport.width,
            height: ev.snapshot.viewport.height,
          };
        }
        if (!url && ev.snapshot.frameUrl && ev.snapshot.frameUrl !== "about:blank") {
          url = ev.snapshot.frameUrl;
        }
        if (typeof ev.snapshot.timestamp === "number") {
          timestamps.push(ev.snapshot.timestamp);
        }
        continue;
      }

      if (ev.type === "screencast-frame" && ev.sha1) {
        const resPath =
          resourceLookup.get(ev.sha1) ??
          resourceLookup.get(`resources/${ev.sha1}`) ??
          resourceLookup.get(`${ev.sha1}.jpeg`) ??
          resourceLookup.get(`${ev.sha1}.jpg`) ??
          resourceLookup.get(`${ev.sha1}.png`) ??
          resourceLookup.get(`${ev.sha1}.webp`);
        const ts = typeof ev.timestamp === "number" ? ev.timestamp : 0;
        timestamps.push(ts);
        if (resPath) {
          rawFrames.push({
            resourcePath: resPath,
            timestampMs: ts,
            width: ev.width,
            height: ev.height,
          });
        }
        continue;
      }

      if (ev.type === "before" && ev.callId) {
        beforeMap.set(ev.callId, ev);
        if (typeof ev.startTime === "number") timestamps.push(ev.startTime);
        continue;
      }

      if (ev.type === "after" && ev.callId) {
        afterMap.set(ev.callId, ev);
        if (typeof ev.endTime === "number") timestamps.push(ev.endTime);
        continue;
      }

      if (ev.type === "input" && ev.callId) {
        inputMap.set(ev.callId, ev);
        continue;
      }

      if (ev.type === "action") {
        directActions.push(ev);
        if (typeof ev.startTime === "number") timestamps.push(ev.startTime);
        if (typeof ev.endTime === "number") timestamps.push(ev.endTime);
        if (typeof ev.timestamp === "number") timestamps.push(ev.timestamp);
      }
    }
  }

  const parsedActions: ParsedTraceAction[] = [];
  let seq = 0;

  const pushParsedAction = (
    before: RawTraceEvent,
    after?: RawTraceEvent,
    input?: RawTraceEvent,
  ): void => {
    const methodRaw = before.method ?? before.apiName ?? "";
    const mappedType = mapPlaywrightMethod(methodRaw, before.params);
    if (!mappedType) return;

    const startMs = before.startTime ?? before.timestamp ?? before.time ?? 0;
    const endMs = Math.max(
      startMs,
      after?.endTime ?? before.endTime ?? startMs + (mappedType === "type" ? 180 : 60),
    );
    const selector =
      typeof before.params?.selector === "string" ? before.params.selector : undefined;
    const actionUrl = typeof before.params?.url === "string" ? before.params.url : undefined;
    if (!url && actionUrl) url = actionUrl;

    const value =
      typeof before.params?.value === "string"
        ? before.params.value
        : typeof before.params?.text === "string"
          ? before.params.text
          : extractSelectValue(before.params);

    const key = typeof before.params?.key === "string" ? before.params.key : undefined;
    const point = extractPoint(input) ?? extractPoint(after) ?? extractPoint(before);
    const rect = extractRect(after, point) ?? extractRect(before, point);
    const masked =
      before.params?.masked === true || /password|pin|secret|token/i.test(selector ?? "");

    parsedActions.push({
      id: before.callId ?? `pw_${++seq}`,
      startMs,
      endMs,
      type: mappedType,
      selector,
      label: buildActionLabel(
        mappedType,
        before.title,
        selector,
        actionUrl,
        masked ? "***" : value,
      ),
      value: masked && value ? "***" : value,
      key,
      url: actionUrl,
      point,
      rect,
      a11y: before.a11y ?? after?.a11y,
      metadata: {
        playwrightMethod: methodRaw,
        ...(point ? { point } : {}),
        ...(masked ? { masked: true } : {}),
      },
    });
  };

  for (const [callId, before] of beforeMap.entries()) {
    pushParsedAction(before, afterMap.get(callId), inputMap.get(callId));
  }

  for (const direct of directActions) {
    pushParsedAction(direct);
  }

  parsedActions.sort((a, b) => a.startMs - b.startMs);

  // Normalize base timestamp relative to earliest observed event
  let minTs = timestamps.length > 0 ? Math.min(...timestamps) : 0;
  let maxTs = timestamps.length > 0 ? Math.max(...timestamps) : 0;
  if (parsedActions.length > 0) {
    const firstActionTs = parsedActions[0]?.startMs ?? minTs;
    const lastActionTs = Math.max(...parsedActions.map((a) => a.endMs));
    if (timestamps.length === 0) {
      minTs = firstActionTs;
      maxTs = lastActionTs;
    } else {
      minTs = Math.min(minTs, firstActionTs);
      maxTs = Math.max(maxTs, lastActionTs);
    }
  }

  // Fall back to raw resources/*.jpeg if trace.trace omitted screencast-frame records
  let frames = rawFrames;
  if (frames.length === 0 && sortedImageResources.length > 0) {
    const span = Math.max(500, maxTs - minTs);
    frames = sortedImageResources.map((resPath, i) => ({
      resourcePath: resPath,
      timestampMs:
        sortedImageResources.length === 1
          ? minTs
          : minTs + (i / (sortedImageResources.length - 1)) * span,
    }));
  }

  frames.sort((a, b) => a.timestampMs - b.timestampMs);

  const normalizedActions = parsedActions.map((a) => ({
    ...a,
    startMs: Math.max(0, a.startMs - minTs),
    endMs: Math.max(0, a.endMs - minTs),
  }));

  const normalizedFrames = frames.map((f) => ({
    ...f,
    timestampMs: Math.max(0, f.timestampMs - minTs),
  }));

  return {
    title,
    url,
    platform,
    userAgent,
    viewport,
    actions: normalizedActions,
    frames: normalizedFrames,
    minTimestampMs: minTs,
    maxTimestampMs: Math.max(minTs, maxTs),
  };
}
