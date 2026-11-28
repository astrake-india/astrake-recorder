import fs from "node:fs";
import path from "node:path";
import {
  NATIVE_CORE_PACKAGES,
  ROOT_DIR,
  listAllPackageJsons,
  readJson,
  readReleaseMeta,
  readVersion,
  relPath,
  renderGeneratedVersionTs,
  replaceCargoWorkspaceVersion,
  writeJsonIfChanged,
} from "./lib/workspace.mjs";

const version = readVersion();
const updatedFiles = [];

for (const pkgPath of listAllPackageJsons()) {
  const pkg = readJson(pkgPath);
  let changed = false;

  if (pkg.version !== version) {
    pkg.version = version;
    changed = true;
  }

  if (pkg.name === "@astrake/recorder") {
    pkg.optionalDependencies ??= {};
    for (const corePkg of NATIVE_CORE_PACKAGES) {
      if (pkg.optionalDependencies[corePkg] !== version) {
        pkg.optionalDependencies[corePkg] = version;
        changed = true;
      }
    }
  }

  if (changed && writeJsonIfChanged(pkgPath, pkg)) {
    updatedFiles.push(relPath(pkgPath));
  }
}

const metaPath = path.join(ROOT_DIR, "release.meta.json");
const meta = readReleaseMeta();
if (meta.version !== version) {
  meta.version = version;
  if (writeJsonIfChanged(metaPath, meta)) {
    updatedFiles.push(relPath(metaPath));
  }
}

const rootCargoPath = path.join(ROOT_DIR, "Cargo.toml");
const cargoText = fs.readFileSync(rootCargoPath, "utf8");
const nextCargoText = replaceCargoWorkspaceVersion(cargoText, version);
if (nextCargoText !== cargoText) {
  fs.writeFileSync(rootCargoPath, nextCargoText, "utf8");
  updatedFiles.push(relPath(rootCargoPath));
}

const generatedVersionPath = path.join(
  ROOT_DIR,
  "packages",
  "shared",
  "src",
  "generated",
  "version.ts",
);
fs.mkdirSync(path.dirname(generatedVersionPath), { recursive: true });
const nextVersionTs = renderGeneratedVersionTs(version);
const prevVersionTs = fs.existsSync(generatedVersionPath)
  ? fs.readFileSync(generatedVersionPath, "utf8")
  : null;
if (prevVersionTs !== nextVersionTs) {
  fs.writeFileSync(generatedVersionPath, nextVersionTs, "utf8");
  updatedFiles.push(relPath(generatedVersionPath));
}

if (updatedFiles.length === 0) {
  console.log(`[version:sync] All manifests already at ${version}.`);
} else {
  console.log(`[version:sync] Synced ${updatedFiles.length} file(s) to ${version}:`);
  for (const file of updatedFiles) {
    console.log(`  - ${file}`);
  }
}
