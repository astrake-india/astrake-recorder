import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_CORE_PACKAGES,
  ROOT_DIR,
  extractCargoWorkspaceVersion,
  listAllPackageJsons,
  listCrateCargoTomls,
  readJson,
  readReleaseMeta,
  readVersion,
  relPath,
  renderGeneratedVersionTs,
} from "./lib/workspace.mjs";

export function verifyVersions() {
  const expected = readVersion();
  const errors = [];

  for (const pkgPath of listAllPackageJsons()) {
    const pkg = readJson(pkgPath);
    if (pkg.version !== expected) {
      errors.push(`${relPath(pkgPath)}: version "${pkg.version}" !== "${expected}"`);
    }

    if (pkg.name === "@astrake/recorder") {
      const optDeps = pkg.optionalDependencies ?? {};
      for (const corePkg of NATIVE_CORE_PACKAGES) {
        if (optDeps[corePkg] !== expected) {
          errors.push(
            `${relPath(pkgPath)}: optionalDependencies["${corePkg}"]="${optDeps[corePkg]}" !== "${expected}"`,
          );
        }
      }
    }
  }

  const meta = readReleaseMeta();
  if (meta.version !== expected) {
    errors.push(`release.meta.json: version "${meta.version}" !== "${expected}"`);
  }

  const rootCargoPath = path.join(ROOT_DIR, "Cargo.toml");
  const rootCargoText = fs.readFileSync(rootCargoPath, "utf8");
  const cargoVersion = extractCargoWorkspaceVersion(rootCargoText);
  if (cargoVersion !== expected) {
    errors.push(`Cargo.toml: [workspace.package].version "${cargoVersion}" !== "${expected}"`);
  }

  for (const crateCargoPath of listCrateCargoTomls()) {
    const crateToml = fs.readFileSync(crateCargoPath, "utf8");
    const usesWorkspaceVersion =
      /^\s*version\.workspace\s*=\s*true\b/m.test(crateToml) ||
      /^\s*version\s*=\s*\{\s*workspace\s*=\s*true\s*\}/m.test(crateToml);
    if (!usesWorkspaceVersion) {
      errors.push(`${relPath(crateCargoPath)}: must inherit version via version.workspace = true`);
    }
  }

  const generatedVersionPath = path.join(
    ROOT_DIR,
    "packages",
    "shared",
    "src",
    "generated",
    "version.ts",
  );
  if (!fs.existsSync(generatedVersionPath)) {
    errors.push(`${relPath(generatedVersionPath)}: missing generated version file`);
  } else {
    const expectedTs = renderGeneratedVersionTs(expected);
    const actualTs = fs.readFileSync(generatedVersionPath, "utf8");
    if (actualTs !== expectedTs) {
      errors.push(`${relPath(generatedVersionPath)}: drifted from VERSION "${expected}"`);
    }
  }

  return { expected, errors };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { expected, errors } = verifyVersions();
  if (errors.length > 0) {
    console.error(`[version:check] FAILED (expected ${expected}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[version:check] OK — all workspace manifests and generated files match ${expected}.`,
  );
}
