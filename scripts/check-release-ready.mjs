import path from "node:path";
import { verifyVersions } from "./check-version.mjs";
import { ROOT_DIR, readJson, readReleaseMeta, readVersion } from "./lib/workspace.mjs";

const blockers = [];
const version = readVersion();
const meta = readReleaseMeta();

if (version === "0.0.0") {
  blockers.push('Root VERSION is "0.0.0" (internal pre-release; publishing is blocked).');
}

if (meta.stage === "internal-development") {
  blockers.push('release.meta.json stage is still "internal-development".');
}

for (const field of ["repositoryUrl", "homepage", "npmRegistry", "npmAccess"]) {
  const val = meta[field];
  if (val === null || val === undefined || (typeof val === "string" && val.trim().length === 0)) {
    blockers.push(`release.meta.json.${field} is null/empty.`);
  }
}

const { errors: versionErrors } = verifyVersions();
for (const err of versionErrors) {
  blockers.push(`Version drift: ${err}`);
}

const sdkPkgPath = path.join(ROOT_DIR, "packages", "sdk", "package.json");
const sdkPkg = readJson(sdkPkgPath);
if (!sdkPkg.publishConfig?.registry || !sdkPkg.publishConfig?.access) {
  blockers.push(
    "packages/sdk/package.json is missing publishConfig.registry or publishConfig.access (run meta:sync after populating release.meta.json).",
  );
}

if (blockers.length > 0) {
  console.error("[check:release-ready] BLOCKED — package publishing is not permitted:");
  for (const blocker of blockers) {
    console.error(`  - ${blocker}`);
  }
  console.error(
    "See docs/architecture/versioning-and-release.md for the 0.0.0 -> 0.1.0 checklist.",
  );
  process.exit(1);
}

console.log(`[check:release-ready] OK — ${sdkPkg.name}@${version} is ready for release.`);
