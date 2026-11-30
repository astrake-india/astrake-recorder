import type {
  DomRect,
  FSceneActionEvent,
  FSceneActionType,
  FSceneTimeline,
} from "@astrake/recorder-shared";

export interface ZoomCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ZoomChainTarget {
  timeSec: number;
  durationSec: number;
  holdUntilSec: number;
  panStartSec?: number;
  panEndSec?: number;
  crop: ZoomCrop;
  bbox: DomRect;
  type: FSceneActionType;
  selector?: string;
  actionId?: string;
}

export interface ZoomChain {
  startZoomSec: number;
  zoomedAtSec: number;
  unzoomAtSec: number;
  endZoomSec: number;
  zoomLevel: number;
  panDurationSec: number;
  targets: ZoomChainTarget[];
}

export interface ZoomSegment {
  startZoomSec: number;
  startHoldSec: number;
  endHoldSec: number;
  endZoomSec: number;
  crop: ZoomCrop;
  zoomLevel: number;
}

export interface ZoomChainOptions {
  zoomLevel?: number;
  transitionDurationSec?: number;
  holdPerTargetSec?: number;
  panDurationSec?: number;
  chainGapSec?: number;
  coalesceDistancePx?: number;
  coalesceGapSec?: number;
  zoomableActions?: FSceneActionType[];
  requireZoomFlag?: boolean;
}

export interface ZoomTimelineInput {
  viewport: { width: number; height: number };
  actionEvents: FSceneActionEvent[];
  durationMs?: number;
}

export interface ZoomCropPlan {
  viewport: { width: number; height: number };
  durationSec: number;
  chains: ZoomChain[];
  segments: ZoomSegment[];
}

const DEFAULT_ZOOMABLE_ACTIONS: FSceneActionType[] = [
  "click",
  "dblclick",
  "type",
  "hover",
  "select",
  "autocomplete",
  "pinInput",
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Computes crop coordinates centered on a target bounding box within viewport bounds.
 */
export function computeCropForBbox(
  bbox: DomRect,
  zoomLevel: number,
  viewportWidth: number,
  viewportHeight: number,
): ZoomCrop {
  const safeZoom = Math.max(1, zoomLevel);
  const cropW = Math.round(viewportWidth / safeZoom);
  const cropH = Math.round(viewportHeight / safeZoom);
  const centerX = bbox.x + bbox.width / 2;
  const centerY = bbox.y + bbox.height / 2;
  const cropX = Math.round(clamp(centerX - cropW / 2, 0, Math.max(0, viewportWidth - cropW)));
  const cropY = Math.round(clamp(centerY - cropH / 2, 0, Math.max(0, viewportHeight - cropH)));
  return { x: cropX, y: cropY, width: cropW, height: cropH };
}

/**
 * Groups nearby zoomable `.fscene` action events into smooth camera zoom chains.
 * Within a chain, the camera zooms in once on the first target, smoothly pans between
 * subsequent targets, and zooms out only after the final target completes.
 */
export function buildZoomChains(
  timeline: ZoomTimelineInput,
  options: ZoomChainOptions = {},
): ZoomChain[] {
  const zoomLevel = options.zoomLevel ?? 1.4;
  const transitionDurationSec = options.transitionDurationSec ?? 0.55;
  const holdPerTargetSec = options.holdPerTargetSec ?? 1.6;
  const panDurationSec = options.panDurationSec ?? 0.45;
  const chainGapSec = options.chainGapSec ?? 2.5;
  const coalesceDistancePx = options.coalesceDistancePx ?? 28;
  const coalesceGapSec = options.coalesceGapSec ?? 2.5;
  const zoomableActions = options.zoomableActions ?? DEFAULT_ZOOMABLE_ACTIONS;
  const requireZoomFlag = options.requireZoomFlag ?? false;

  const vw = timeline.viewport.width;
  const vh = timeline.viewport.height;

  const rawTargets: ZoomChainTarget[] = [];
  for (const event of timeline.actionEvents) {
    if (!zoomableActions.includes(event.type)) continue;
    if (!event.rect) continue;
    if (event.metadata?.zoom === false) continue;
    if (typeof event.metadata?.zoom === "number" && event.metadata.zoom <= 1) continue;
    if (
      requireZoomFlag &&
      event.metadata?.zoom !== true &&
      !(typeof event.metadata?.zoom === "number" && event.metadata.zoom > 1)
    )
      continue;

    const targetZoom =
      typeof event.metadata?.zoom === "number" && event.metadata.zoom > 1
        ? event.metadata.zoom
        : zoomLevel;
    const crop = computeCropForBbox(event.rect, targetZoom, vw, vh);
    const timeSec = event.timestampMs / 1000;
    const actualActionDurSec =
      event.endTimestampMs != null && event.endTimestampMs >= event.timestampMs
        ? (event.endTimestampMs - event.timestampMs) / 1000
        : 0;
    const holdDurSec = Math.max(holdPerTargetSec, actualActionDurSec + 0.6);

    const prev = rawTargets[rawTargets.length - 1];
    if (
      prev &&
      Math.hypot(crop.x - prev.crop.x, crop.y - prev.crop.y) < coalesceDistancePx &&
      timeSec - prev.holdUntilSec < coalesceGapSec
    ) {
      prev.holdUntilSec = Math.max(prev.holdUntilSec, timeSec + holdDurSec);
      prev.durationSec = prev.holdUntilSec - prev.timeSec;
      continue;
    }

    rawTargets.push({
      timeSec,
      durationSec: holdDurSec,
      holdUntilSec: timeSec + holdDurSec,
      crop,
      bbox: event.rect,
      type: event.type,
      selector: event.selector,
      actionId: event.id,
    });
  }

  if (rawTargets.length === 0) return [];

  const grouped: ZoomChainTarget[][] = [];
  let currentChain: ZoomChainTarget[] = [rawTargets[0] as ZoomChainTarget];

  for (let i = 1; i < rawTargets.length; i++) {
    const prev = currentChain[currentChain.length - 1] as ZoomChainTarget;
    const curr = rawTargets[i] as ZoomChainTarget;
    const gapSec = curr.timeSec - prev.holdUntilSec;

    if (gapSec <= chainGapSec) {
      currentChain.push(curr);
    } else {
      grouped.push(currentChain);
      currentChain = [curr];
    }
  }
  grouped.push(currentChain);

  return grouped.map((targets) => {
    const first = targets[0] as ZoomChainTarget;
    const last = targets[targets.length - 1] as ZoomChainTarget;

    const leadIn = Math.min(transitionDurationSec, 0.25);
    const startZoomSec = Math.max(0, first.timeSec - leadIn);
    const zoomedAtSec = startZoomSec + transitionDurationSec;
    const unzoomAtSec = Math.max(last.holdUntilSec, zoomedAtSec + 0.4);
    const endZoomSec = unzoomAtSec + transitionDurationSec;

    for (let i = 0; i < targets.length - 1; i++) {
      const current = targets[i] as ZoomChainTarget;
      const next = targets[i + 1] as ZoomChainTarget;
      current.panStartSec = Math.max(current.timeSec + 0.2, next.timeSec - panDurationSec);
      current.panEndSec = next.timeSec;
    }

    return {
      startZoomSec,
      zoomedAtSec,
      unzoomAtSec,
      endZoomSec,
      zoomLevel,
      panDurationSec,
      targets,
    };
  });
}

/**
 * Produces flattened zoom segments for downstream compositors from zoom chains.
 */
export function buildZoomSegments(
  timeline: ZoomTimelineInput,
  options: ZoomChainOptions = {},
): ZoomSegment[] {
  const chains = buildZoomChains(timeline, options);
  return chains.map((chain) => ({
    startZoomSec: chain.startZoomSec,
    startHoldSec: chain.zoomedAtSec,
    endHoldSec: chain.unzoomAtSec,
    endZoomSec: chain.endZoomSec,
    crop: (chain.targets[0] as ZoomChainTarget).crop,
    zoomLevel: chain.zoomLevel,
  }));
}

/**
 * Generates a complete camera crop plan directly from an `.fscene` timeline and viewport.
 */
export function planZoomCrops(
  timeline: Pick<FSceneTimeline, "actionEvents">,
  viewport: { width: number; height: number },
  durationMs: number,
  options: ZoomChainOptions = {},
): ZoomCropPlan {
  const input: ZoomTimelineInput = {
    viewport,
    actionEvents: timeline.actionEvents,
    durationMs,
  };
  const chains = buildZoomChains(input, options);
  const segments = chains.map((chain) => ({
    startZoomSec: chain.startZoomSec,
    startHoldSec: chain.zoomedAtSec,
    endHoldSec: chain.unzoomAtSec,
    endZoomSec: chain.endZoomSec,
    crop: (chain.targets[0] as ZoomChainTarget).crop,
    zoomLevel: chain.zoomLevel,
  }));
  return {
    viewport,
    durationSec: Math.round((durationMs / 1000) * 1000) / 1000,
    chains,
    segments,
  };
}
