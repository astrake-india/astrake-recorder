import fs from "node:fs";
import path from "node:path";
import {
  ROOT_DIR,
  listAllPackageJsons,
  readJson,
  readReleaseMeta,
  relPath,
  writeJsonIfChanged,
} from "./lib/workspace.mjs";

function normalizeGitRepoUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("git+")) {
    return trimmed;
  }
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed.endsWith(".git") ? `git+${trimmed}` : `git+${trimmed}.git`;
  }
  return trimmed;
}

const meta = readReleaseMeta();
const updated = [];

for (const pkgPath of listAllPackageJsons()) {
  const pkg = readJson(pkgPath);
  const before = JSON.stringify(pkg);
  const isRoot = path.resolve(pkgPath) === path.join(ROOT_DIR, "package.json");
  const isPublishable = !isRoot && !pkg.private;

  if (typeof meta.license === "string" && meta.license.length > 0) {
    pkg.license = meta.license;
  }

  if (typeof meta.author === "string" && meta.author.trim().length > 0) {
    pkg.author = meta.author.trim();
  }

  if (
    isPublishable &&
    typeof meta.repositoryUrl === "string" &&
    meta.repositoryUrl.trim().length > 0
  ) {
    pkg.repository = {
      type: "git",
      url: normalizeGitRepoUrl(meta.repositoryUrl),
      directory: path.dirname(relPath(pkgPath)),
    };
  } else {
    pkg.repository = undefined;
  }

  if (isPublishable && typeof meta.homepage === "string" && meta.homepage.trim().length > 0) {
    pkg.homepage = meta.homepage.trim();
  } else {
    pkg.homepage = undefined;
  }

  if (
    isPublishable &&
    typeof meta.npmRegistry === "string" &&
    meta.npmRegistry.trim().length > 0 &&
    typeof meta.npmAccess === "string" &&
    meta.npmAccess.trim().length > 0
  ) {
    pkg.publishConfig = {
      registry: meta.npmRegistry.trim(),
      access: meta.npmAccess.trim(),
    };
  } else {
    pkg.publishConfig = undefined;
  }

  if (JSON.stringify(pkg) !== before && writeJsonIfChanged(pkgPath, pkg)) {
    updated.push(relPath(pkgPath));
  }
}

const rootCargoPath = path.join(ROOT_DIR, "Cargo.toml");
const cargoText = fs.readFileSync(rootCargoPath, "utf8");
let nextCargoText = cargoText;
if (typeof meta.license === "string" && meta.license.trim().length > 0) {
  nextCargoText = nextCargoText.replace(
    /(\[workspace\.package\][\s\S]*?^\s*license\s*=\s*)"[^"]+"/m,
    `$1"${meta.license.trim()}"`,
  );
}
if (typeof meta.author === "string" && meta.author.trim().length > 0) {
  nextCargoText = nextCargoText.replace(
    /(\[workspace\.package\][\s\S]*?^\s*authors\s*=\s*)\[[^\]]*\]/m,
    `$1["${meta.author.trim()}"]`,
  );
}
if (nextCargoText !== cargoText) {
  fs.writeFileSync(rootCargoPath, nextCargoText, "utf8");
  updated.push(relPath(rootCargoPath));
}

if (updated.length === 0) {
  console.log("[meta:sync] All manifests already match release.meta.json.");
} else {
  console.log(`[meta:sync] Updated ${updated.length} manifest(s) from release.meta.json:`);
  for (const file of updated) {
    console.log(`  - ${file}`);
  }
}
