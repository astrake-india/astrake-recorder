import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PRODUCT_VERSION } from "@astrake/recorder-shared";
import type { AuditManifest, AuditManifestInput } from "./types.js";

export const AUDIT_MANIFEST_SCHEMA_VERSION = "1.0.0" as const;

function roundHundredths(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Builds a structured `AuditManifest` payload anchored to `PRODUCT_VERSION`.
 */
export function buildAuditManifest(input: AuditManifestInput): AuditManifest {
  const passed = input.workflows.filter((wf) => wf.status === "passed").length;
  const failed = input.workflows.filter((wf) => wf.status === "failed").length;
  const skipped = input.workflows.filter((wf) => wf.status === "skipped").length;

  let totalArtifactDurationSec = 0;
  let totalArtifactsEmitted = 0;
  let totalGateViolations = 0;

  for (const wf of input.workflows) {
    totalArtifactsEmitted += wf.artifacts.length;
    totalGateViolations += wf.gates.totalViolations;
    const primaryDuration =
      wf.artifacts.find((art) => typeof art.durationSec === "number")?.durationSec ?? 0;
    totalArtifactDurationSec += primaryDuration;
  }

  return {
    schemaVersion: AUDIT_MANIFEST_SCHEMA_VERSION,
    productVersion: PRODUCT_VERSION,
    suiteId: input.suiteId,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    mode: input.mode,
    theme: input.theme,
    host: input.host,
    concurrency: input.concurrency,
    policy: input.policy,
    summary: {
      total: input.workflows.length,
      passed,
      failed,
      skipped,
      totalWallClockMs: input.totalWallClockMs,
      totalWallClockSec: roundHundredths(input.totalWallClockMs / 1000),
      totalArtifactDurationSec: roundHundredths(totalArtifactDurationSec),
      totalArtifactsEmitted,
      totalGateViolations,
    },
    workflows: input.workflows,
  };
}

/**
 * Writes the structured `AuditManifest` JSON file to disk, creating parent directories if needed.
 */
export async function writeAuditManifest(
  manifestPath: string,
  manifest: AuditManifest,
): Promise<string> {
  const resolved = path.resolve(manifestPath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return resolved;
}
