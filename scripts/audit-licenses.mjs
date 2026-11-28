import fs from "node:fs";
import path from "node:path";
import {
  ROOT_DIR,
  listAllPackageJsons,
  listCrateCargoTomls,
  readJson,
  relPath,
} from "./lib/workspace.mjs";

const FORBIDDEN_PACKAGES_AND_CRATES = [
  "libx264",
  "libx265",
  "x264",
  "x265",
  "espeak",
  "espeak-ng",
  "espeakng",
  "piper-tts",
  "piper-phonemize",
  "ffmpeg-static",
];

const FORBIDDEN_SOURCE_PATTERNS = [
  { label: "libx264", regex: /\blibx264\b/i },
  { label: "libx265", regex: /\blibx265\b/i },
  { label: "espeak-ng/espeak", regex: /\bespeak(?:-ng)?\b/i },
  { label: "piper", regex: /\bpiper(?:[-_](?:tts|phonemize|rs))?\b/i },
  { label: "Bun global in packages/*", regex: /\bBun\./ },
];

const GPL_DISALLOWED_REGEX = /\b(?:A?GPL(?:-[23]\.0(?:-(?:only|or-later))?|v[23]\+?))\b/i;

function isDisallowedLicense(licenseStr) {
  if (!licenseStr || typeof licenseStr !== "string") return false;
  const normalized = licenseStr.trim();
  if (!GPL_DISALLOWED_REGEX.test(normalized)) return false;
  // Allow LGPL (does not match \bA?GPL) and allow explicit permissive dual-licenses (e.g. "MIT OR GPL-2.0")
  if (/\bOR\b/i.test(normalized)) {
    const parts = normalized.split(/\bOR\b/i).map((p) => p.trim());
    const hasPermissive = parts.some((p) =>
      /^(MIT|Apache-2\.0|BSD-|ISC|MPL-2\.0|Zlib|Unlicense)/i.test(p),
    );
    if (hasPermissive) return false;
  }
  return true;
}

function collectFiles(dir, extensions) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") {
        continue;
      }
      results.push(...collectFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

const violations = [];

// 1. Audit Cargo.toml files (root + crates/*)
const cargoTomls = [path.join(ROOT_DIR, "Cargo.toml"), ...listCrateCargoTomls()];
for (const tomlPath of cargoTomls) {
  const text = fs.readFileSync(tomlPath, "utf8");
  const rel = relPath(tomlPath);

  const licenseMatch = text.match(/^\s*license\s*=\s*"([^"]+)"/m);
  if (licenseMatch && isDisallowedLicense(licenseMatch[1])) {
    violations.push(`${rel}: disallowed Cargo license "${licenseMatch[1]}"`);
  }

  for (const forbidden of FORBIDDEN_PACKAGES_AND_CRATES) {
    const crateDepRegex = new RegExp(
      `^\\s*${forbidden.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*=`,
      "im",
    );
    if (crateDepRegex.test(text)) {
      violations.push(`${rel}: forbidden crate dependency "${forbidden}"`);
    }
  }
}

// 2. Audit Cargo.lock if present
const cargoLockPath = path.join(ROOT_DIR, "Cargo.lock");
if (fs.existsSync(cargoLockPath)) {
  const lockText = fs.readFileSync(cargoLockPath, "utf8");
  const pkgBlocks = lockText.split("[[package]]");
  for (const block of pkgBlocks) {
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m);
    if (!nameMatch) continue;
    const pkgName = nameMatch[1];
    if (FORBIDDEN_PACKAGES_AND_CRATES.includes(pkgName.toLowerCase())) {
      violations.push(`Cargo.lock: forbidden crate "${pkgName}"`);
    }
  }
}

// 3. Audit all workspace package.json manifests
for (const pkgPath of listAllPackageJsons()) {
  const pkg = readJson(pkgPath);
  const rel = relPath(pkgPath);

  if (isDisallowedLicense(pkg.license)) {
    violations.push(`${rel}: disallowed package license "${pkg.license}"`);
  }

  for (const depField of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const deps = pkg[depField];
    if (!deps || typeof deps !== "object") continue;
    for (const depName of Object.keys(deps)) {
      const lower = depName.toLowerCase();
      if (FORBIDDEN_PACKAGES_AND_CRATES.some((bad) => lower === bad || lower.includes(bad))) {
        violations.push(`${rel}: forbidden npm dependency "${depName}" in ${depField}`);
      }
    }
  }
}

// 4. Audit installed node_modules/*/package.json if node_modules exists
function auditNodeModulesDir(nmDir) {
  if (!fs.existsSync(nmDir)) return;
  for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    const full = path.join(nmDir, entry.name);
    if (entry.name.startsWith("@")) {
      auditNodeModulesDir(full);
      continue;
    }
    const pkgJsonPath = path.join(full, "package.json");
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const pkg = readJson(pkgJsonPath);
      if (isDisallowedLicense(pkg.license)) {
        violations.push(
          `${relPath(pkgJsonPath)}: disallowed installed dependency license "${pkg.license}"`,
        );
      }
      const lower = String(pkg.name || "").toLowerCase();
      if (FORBIDDEN_PACKAGES_AND_CRATES.includes(lower)) {
        violations.push(`${relPath(pkgJsonPath)}: forbidden installed package "${pkg.name}"`);
      }
    } catch {
      // Ignore malformed third-party package.json stubs
    }
  }
}
auditNodeModulesDir(path.join(ROOT_DIR, "node_modules"));

// 5. Scan packages/*/src and crates/*/src for forbidden encoders/TTS/Bun.* globals
const packagesDir = path.join(ROOT_DIR, "packages");
if (fs.existsSync(packagesDir)) {
  for (const pkgEntry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkgEntry.isDirectory()) continue;
    const srcDir = path.join(packagesDir, pkgEntry.name, "src");
    for (const file of collectFiles(srcDir, [".ts", ".tsx", ".mts", ".js", ".mjs"])) {
      const content = fs.readFileSync(file, "utf8");
      for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
        if (rule.regex.test(content)) {
          violations.push(`${relPath(file)}: matched forbidden pattern (${rule.label})`);
        }
      }
    }
  }
}

const cratesDir = path.join(ROOT_DIR, "crates");
if (fs.existsSync(cratesDir)) {
  for (const crateEntry of fs.readdirSync(cratesDir, { withFileTypes: true })) {
    if (!crateEntry.isDirectory()) continue;
    const srcDir = path.join(cratesDir, crateEntry.name, "src");
    for (const file of collectFiles(srcDir, [".rs"])) {
      const content = fs.readFileSync(file, "utf8");
      for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
        if (rule.label.startsWith("Bun")) continue;
        if (rule.regex.test(content)) {
          violations.push(`${relPath(file)}: matched forbidden pattern (${rule.label})`);
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error("[audit:licenses] FAILED — policy/license violations detected:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  "[audit:licenses] OK — zero GPL crates/deps, forbidden binaries, or Bun.* globals found.",
);
