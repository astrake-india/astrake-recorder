import type {
  DomRect,
  FSceneActionEvent,
  FSceneKeystrokeEvent,
  FScenePointerSample,
  FScenePointerState,
} from "@astrake/recorder-shared";

export interface TimeSegment {
  origStartMs: number;
  origEndMs: number;
  mappedStartMs: number;
  mappedEndMs: number;
  speedup: number;
}

export interface TimelineCompressionPlan {
  segments: TimeSegment[];
  collapsedGapCount: number;
  originalDurationMs: number;
  compressedDurationMs: number;
  remap: (origMs: number) => number;
}

/**
 * Builds a monotonic piecewise-linear time-remapping plan that compresses idle wait
 * gaps (`> idleThresholdMs`) between active intervals by `deadGapSpeedup` (4x-8x default).
 */
export function buildTimelineCompressionPlan(
  intervals: Array<{ startMs: number; endMs: number }>,
  totalDurationMs: number,
  options: {
    idleThresholdMs?: number;
    deadGapSpeedup?: number;
    minCollapsedGapMs?: number;
  } = {},
): TimelineCompressionPlan {
  const idleThresholdMs = Math.max(100, options.idleThresholdMs ?? 600);
  const deadGapSpeedup = Math.max(1, options.deadGapSpeedup ?? 6);
  const minCollapsedGapMs = Math.max(40, options.minCollapsedGapMs ?? 120);
  const safeTotalMs = Math.max(0, totalDurationMs);

  if (safeTotalMs === 0) {
    return {
      segments: [],
      collapsedGapCount: 0,
      originalDurationMs: 0,
      compressedDurationMs: 0,
      remap: () => 0,
    };
  }

  // Expand each action interval slightly so lead-in cursor motion and post-action settle remain at 1x.
  const padded = intervals
    .map((iv) => ({
      startMs: Math.max(0, Math.min(safeTotalMs, iv.startMs - 160)),
      endMs: Math.max(0, Math.min(safeTotalMs, Math.max(iv.startMs, iv.endMs) + 200)),
    }))
    .sort((a, b) => a.startMs - b.startMs);

  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const iv of padded) {
    const last = merged[merged.length - 1];
    if (!last || iv.startMs - last.endMs > idleThresholdMs) {
      merged.push({ ...iv });
    } else {
      last.endMs = Math.max(last.endMs, iv.endMs);
    }
  }

  const segments: TimeSegment[] = [];
  let cursorOrig = 0;
  let cursorMapped = 0;
  let collapsedGapCount = 0;

  const pushGap = (gapEndOrig: number): void => {
    const gapLen = gapEndOrig - cursorOrig;
    if (gapLen <= 0) return;
    if (gapLen > idleThresholdMs && deadGapSpeedup > 1) {
      const compressedLen = Math.max(Math.min(gapLen, minCollapsedGapMs), gapLen / deadGapSpeedup);
      const effectiveSpeedup = gapLen / compressedLen;
      segments.push({
        origStartMs: cursorOrig,
        origEndMs: gapEndOrig,
        mappedStartMs: cursorMapped,
        mappedEndMs: cursorMapped + compressedLen,
        speedup: effectiveSpeedup,
      });
      cursorMapped += compressedLen;
      collapsedGapCount++;
    } else {
      segments.push({
        origStartMs: cursorOrig,
        origEndMs: gapEndOrig,
        mappedStartMs: cursorMapped,
        mappedEndMs: cursorMapped + gapLen,
        speedup: 1,
      });
      cursorMapped += gapLen;
    }
    cursorOrig = gapEndOrig;
  };

  for (const active of merged) {
    if (active.startMs > cursorOrig) {
      pushGap(active.startMs);
    }
    const activeStart = Math.max(cursorOrig, active.startMs);
    const activeEnd = Math.max(activeStart, active.endMs);
    if (activeEnd > activeStart) {
      const len = activeEnd - activeStart;
      segments.push({
        origStartMs: activeStart,
        origEndMs: activeEnd,
        mappedStartMs: cursorMapped,
        mappedEndMs: cursorMapped + len,
        speedup: 1,
      });
      cursorMapped += len;
      cursorOrig = activeEnd;
    }
  }

  if (cursorOrig < safeTotalMs) {
    pushGap(safeTotalMs);
  }

  const compressedDurationMs = Math.round(cursorMapped);

  const remap = (origMs: number): number => {
    const clamped = Math.max(0, Math.min(safeTotalMs, origMs));
    for (const seg of segments) {
      if (clamped <= seg.origEndMs) {
        const span = seg.origEndMs - seg.origStartMs;
        if (span <= 0) return Math.round(seg.mappedStartMs);
        const ratio = (clamped - seg.origStartMs) / span;
        return Math.round(seg.mappedStartMs + ratio * (seg.mappedEndMs - seg.mappedStartMs));
      }
    }
    return compressedDurationMs;
  };

  return {
    segments,
    collapsedGapCount,
    originalDurationMs: Math.round(safeTotalMs),
    compressedDurationMs,
    remap,
  };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function resolveActionTargetPoint(
  action: FSceneActionEvent,
  fallback: { x: number; y: number },
): { x: number; y: number; rect?: DomRect } {
  if (action.rect) {
    return {
      x: Math.round((action.rect.x + action.rect.width / 2) * 100) / 100,
      y: Math.round((action.rect.y + action.rect.height / 2) * 100) / 100,
      rect: action.rect,
    };
  }
  const metaPoint = action.metadata?.point as { x?: number; y?: number } | undefined;
  if (typeof metaPoint?.x === "number" && typeof metaPoint?.y === "number") {
    return { x: metaPoint.x, y: metaPoint.y };
  }
  return fallback;
}

/**
 * Synthesizes continuous 60Hz smoothstep cursor trajectories with perpendicular arc
 * and click/type states across compressed action events.
 */
export function synthesizeCursorTrajectory(params: {
  actions: FSceneActionEvent[];
  viewport: { width: number; height: number };
  durationMs: number;
  nominalFps?: number;
}): FScenePointerSample[] {
  const { actions, viewport, durationMs, nominalFps = 60 } = params;
  const stepMs = 1000 / Math.max(1, nominalFps);
  const vw = Math.max(2, viewport.width);
  const vh = Math.max(2, viewport.height);
  const samples: FScenePointerSample[] = [];

  const pushSample = (
    tsMs: number,
    x: number,
    y: number,
    state: FScenePointerState,
    button: "none" | "left" | "right" | "middle" = "none",
    targetRect?: DomRect,
  ): void => {
    const roundedTs = Math.max(0, Math.round(tsMs * 100) / 100);
    const cx = Math.round(clamp(x, 1, vw - 1) * 100) / 100;
    const cy = Math.round(clamp(y, 1, vh - 1) * 100) / 100;
    const prev = samples[samples.length - 1];
    if (prev && Math.abs(roundedTs - prev.timestampMs) < 0.01) {
      prev.x = cx;
      prev.y = cy;
      prev.state = state;
      prev.button = button;
      if (targetRect) prev.targetRect = targetRect;
      return;
    }
    if (prev && roundedTs < prev.timestampMs) {
      return;
    }
    samples.push({
      timestampMs: roundedTs,
      x: cx,
      y: cy,
      state,
      button,
      ...(targetRect ? { targetRect } : {}),
    });
  };

  let curX = Math.round(vw * 0.5);
  let curY = Math.round(vh * 0.35);
  let curTs = 0;

  pushSample(0, curX, curY, "idle", "none");

  const sortedActions = [...actions].sort((a, b) => a.timestampMs - b.timestampMs);

  for (let idx = 0; idx < sortedActions.length; idx++) {
    const action = sortedActions[idx];
    if (!action) continue;
    const target = resolveActionTargetPoint(action, { x: curX, y: curY });
    const dist = Math.hypot(target.x - curX, target.y - curY);

    const travelBudgetMs = dist >= 2 ? clamp(dist / 0.65, 110, 320) : 0;
    const arrivalTs = Math.max(curTs, action.timestampMs);
    const travelStartTs = Math.max(curTs, arrivalTs - travelBudgetMs);

    // Fill idle gap before travel starts at 60Hz
    for (let t = curTs + stepMs; t < travelStartTs - 1; t += stepMs) {
      pushSample(t, curX, curY, "idle", "none");
    }

    if (dist >= 2 && arrivalTs > travelStartTs) {
      const span = arrivalTs - travelStartTs;
      const steps = Math.max(4, Math.round(span / stepMs));
      const dx = target.x - curX;
      const dy = target.y - curY;
      const nx = -dy / dist;
      const ny = dx / dist;
      const arcSign = idx % 2 === 0 ? 1 : -1;
      const arcAmp = Math.min(18, dist * 0.04) * arcSign;

      for (let i = 1; i <= steps; i++) {
        const uRaw = i / steps;
        const u = uRaw * uRaw * (3 - 2 * uRaw);
        const arc = i === steps ? 0 : Math.sin(Math.PI * uRaw) * arcAmp;
        const px = i === steps ? target.x : curX + dx * u + nx * arc;
        const py = i === steps ? target.y : curY + dy * u + ny * arc;
        const sampleTs = travelStartTs + uRaw * span;
        pushSample(
          sampleTs,
          px,
          py,
          i === steps ? "hover" : "move",
          "none",
          i === steps ? target.rect : undefined,
        );
      }
    } else if (arrivalTs > curTs) {
      pushSample(arrivalTs, target.x, target.y, "hover", "none", target.rect);
    }

    curX = target.x;
    curY = target.y;
    curTs = arrivalTs;

    if (
      action.type === "click" ||
      action.type === "dblclick" ||
      action.type === "rightClick" ||
      action.type === "tap"
    ) {
      const btn = action.type === "rightClick" ? "right" : "left";
      const downTs = curTs + 16;
      const upTs = Math.max(downTs + 34, action.endTimestampMs ?? downTs + 45);
      pushSample(downTs, curX, curY, "down", btn, target.rect);
      pushSample(upTs, curX, curY, "up", "none", target.rect);
      curTs = upTs;
    } else if (action.type === "type" || action.type === "pinInput") {
      const endTs = Math.max(curTs + 50, action.endTimestampMs ?? curTs + 180);
      for (let t = curTs + stepMs; t <= endTs; t += stepMs) {
        pushSample(t, curX, curY, "text", "none", target.rect);
      }
      curTs = endTs;
    } else if (action.type === "drag" && action.endTimestampMs && action.endTimestampMs > curTs) {
      const endTs = action.endTimestampMs;
      for (let t = curTs + stepMs; t <= endTs; t += stepMs) {
        pushSample(t, curX, curY, "drag", "left", target.rect);
      }
      curTs = endTs;
    }
  }

  const finalTs = Math.max(curTs, durationMs);
  for (let t = curTs + stepMs; t <= finalTs; t += stepMs) {
    pushSample(t, curX, curY, "idle", "none");
  }
  if (finalTs > curTs) {
    pushSample(finalTs, curX, curY, "idle", "none");
  }

  return samples;
}

/**
 * Synthesizes keystroke events from `type`, `pinInput`, and `press` actions.
 */
export function synthesizeKeystrokesFromActions(
  actions: FSceneActionEvent[],
): FSceneKeystrokeEvent[] {
  const keystrokes: FSceneKeystrokeEvent[] = [];

  for (const action of actions) {
    if (action.type === "press" && action.key) {
      keystrokes.push({
        timestampMs: action.timestampMs,
        key: action.key,
        code: action.key,
        masked: false,
        targetRect: action.rect,
      });
      continue;
    }

    if ((action.type === "type" || action.type === "pinInput") && action.value) {
      const masked =
        action.type === "pinInput" ||
        action.metadata?.masked === true ||
        /password|pin|secret|token/i.test(action.selector ?? "");
      const chars = Array.from(action.value);
      const endTs = Math.max(action.timestampMs + chars.length * 25, action.endTimestampMs ?? 0);
      const span = Math.max(1, endTs - action.timestampMs);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i] ?? "";
        const ts = Math.round(action.timestampMs + (i / Math.max(1, chars.length)) * span);
        keystrokes.push({
          timestampMs: ts,
          key: masked ? "*" : ch,
          text: masked ? undefined : ch,
          masked,
          targetRect: action.rect,
        });
      }
    }
  }

  return keystrokes.sort((a, b) => a.timestampMs - b.timestampMs);
}
