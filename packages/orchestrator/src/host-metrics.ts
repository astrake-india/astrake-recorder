import os from "node:os";
import type {
  HostConcurrencyOptions,
  HostMetricsSnapshot,
  ResolvedHostConcurrency,
} from "./types.js";

function roundTenths(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Collects portable host CPU and memory metrics via `node:os`.
 */
export function collectHostMetrics(): HostMetricsSnapshot {
  const cpuList = os.cpus();
  const cpuCount = Math.max(1, cpuList?.length || 1);
  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();

  return {
    platform: os.platform(),
    arch: os.arch(),
    cpuCount,
    totalMemBytes,
    freeMemBytes,
    totalRamGB: roundTenths(totalMemBytes / 1024 ** 3),
    freeRamGB: roundTenths(freeMemBytes / 1024 ** 3),
  };
}

function isPositiveOverride(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

/**
 * Auto-tunes capture and render worker concurrency from `os.cpus()` and `os.freemem()`
 * while respecting explicit overrides, workflow count, and `PolicyGate` worker limits.
 */
export function resolveHostConcurrency(
  options: HostConcurrencyOptions = {},
  hostOverride?: HostMetricsSnapshot,
): ResolvedHostConcurrency {
  const host = hostOverride ?? collectHostMetrics();
  const maxAutoCapture = Math.max(1, Math.floor(options.maxAutoCaptureWorkers ?? 3));
  const maxAutoRender = Math.max(1, Math.floor(options.maxAutoRenderWorkers ?? 2));

  const autoTunedCapture = !isPositiveOverride(options.captureWorkers);
  const autoTunedRender = !isPositiveOverride(options.renderWorkers);

  // Conservative memory/CPU budget (~2.2 GB free RAM and 2 CPUs per capture worker).
  const autoCapture = Math.min(
    maxAutoCapture,
    Math.max(1, Math.floor(host.freeRamGB / 2.2)),
    Math.max(1, Math.floor(host.cpuCount / 2)),
  );
  const autoRender = Math.min(maxAutoRender, Math.max(1, Math.floor(host.cpuCount / 3)));

  let captureWorkers = autoTunedCapture
    ? autoCapture
    : Math.max(1, Math.floor(options.captureWorkers as number));
  let renderWorkers = autoTunedRender
    ? autoRender
    : Math.max(1, Math.floor(options.renderWorkers as number));

  if (typeof options.workflowCount === "number") {
    captureWorkers =
      options.workflowCount <= 0 ? 0 : Math.min(captureWorkers, options.workflowCount);
  }

  if (isPositiveOverride(options.policyMaxWorkers)) {
    const policyCap = Math.floor(options.policyMaxWorkers);
    if (captureWorkers > 0) {
      captureWorkers = Math.min(captureWorkers, policyCap);
    }
    renderWorkers = Math.min(renderWorkers, policyCap);
  }

  return {
    host,
    captureWorkers,
    renderWorkers: Math.max(1, renderWorkers),
    autoTunedCapture,
    autoTunedRender,
  };
}
