# SSOT Versioning & `0.0.0` -> `0.1.0` Release Handoff

---

## 1. Single Source of Truth (`VERSION`)

The root file [`VERSION`](../../VERSION) is the **sole authoritative version** for the entire `@astrake/recorder` monorepo:

- During Wave 0 and initial internal builds, `VERSION` MUST contain exact text `0.0.0` (no `v` prefix, no whitespace).
- Every workspace manifest, npm platform binary wrapper, `optionalDependencies` pin, Rust workspace package version, and generated TypeScript constant derives from `VERSION`:
  - Root `package.json` (`version`)
  - All `packages/*/package.json` (`version`)
  - All `npm/*/package.json` (`version`)
  - `packages/sdk/package.json` (`@astrake/recorder` `optionalDependencies` pins for all 5 `@astrake/recorder-core-*` packages)
  - Root `Cargo.toml` (`[workspace.package].version`)
  - All workspace crates `crates/*/Cargo.toml` (`version.workspace = true`)
  - Generated TypeScript constant [`packages/shared/src/generated/version.ts`](../../packages/shared/src/generated/version.ts) (`export const PRODUCT_VERSION = "0.0.0";`)

---

## 2. Release Metadata (`release.meta.json`)

Root [`release.meta.json`](../../release.meta.json) holds repository and npm publishing metadata:

- While `VERSION === "0.0.0"`, `repositoryUrl`, `homepage`, `npmRegistry`, and `npmAccess` MUST remain `null`.
- `packages/sdk/package.json` defines `"prepublishOnly": "node ../../scripts/check-release-ready.mjs"`, and `.github/workflows/release.yml` invokes `node scripts/check-release-ready.mjs` before packaging or publishing.
- Any attempt to publish while `VERSION === "0.0.0"` or while any required publish field in `release.meta.json` is `null` fails immediately with a non-zero exit code.

---

## 3. Automation Scripts (`scripts/*.mjs`)

All scripts are pure Node.js ESM (`>=20`) with zero `Bun.*` globals:

| Script | NPM Command | Purpose |
| :--- | :--- | :--- |
| [`scripts/sync-version.mjs`](../../scripts/sync-version.mjs) | `bun run version:sync` | Reads `VERSION` and propagates it across `package.json`, `packages/*/package.json`, `npm/*/package.json`, `@astrake/recorder` `optionalDependencies`, `Cargo.toml`, and `packages/shared/src/generated/version.ts`. |
| [`scripts/check-version.mjs`](../../scripts/check-version.mjs) | `bun run version:check` | Fails if any manifest, `optionalDependencies` pin, `Cargo.toml`, crate `version.workspace = true`, or `version.ts` drifts from `VERSION`. |
| [`scripts/sync-release-meta.mjs`](../../scripts/sync-release-meta.mjs) | `bun run meta:sync` | Propagates non-null `repositoryUrl`, `homepage`, and `publishConfig` (`npmRegistry`, `npmAccess`) from `release.meta.json` to manifests (and removes `publishConfig` when null). |
| [`scripts/check-release-ready.mjs`](../../scripts/check-release-ready.mjs) | `bun run check:release-ready` | Hard-blocks publishing if `VERSION === "0.0.0"`, any version check fails, or `repositoryUrl`/`homepage`/`npmRegistry`/`npmAccess` is `null`. |
| [`scripts/audit-licenses.mjs`](../../scripts/audit-licenses.mjs) | `bun run audit:licenses` | Audits `Cargo.toml`/`Cargo.lock`, `package.json` dependencies, and `packages/*/src` + `crates/*/src` to block GPLv2/GPLv3 crates/deps and forbidden binaries (`libx264`, `libx265`, `espeak`, `piper`). |

---

## 4. `0.0.0` -> `0.1.0` Handoff Checklist

When ready to cut the first public MIT release (`0.1.0`) for `https://github.com/astrake-india/astrake-recorder` on `https://registry.npmjs.org/`:

1. **Bind npm OIDC Trusted Publishers:** Configure Trusted Publishing (`astrake-india/astrake-recorder`, workflow `release.yml`) on `npmjs.com` for `@astrake/recorder` and all 5 `@astrake/recorder-core-*` packages (`--allow-stage-publish --allow-publish`, zero `NPM_TOKEN` secret required).
2. **Set `VERSION`:** Update root `VERSION` from `0.0.0` to `0.1.0`.
3. **Populate `release.meta.json`:** Set `stage: "public-release"`, `license: "MIT"`, `author: "Astrake India"`, `repositoryUrl: "https://github.com/astrake-india/astrake-recorder.git"`, `homepage: "https://github.com/astrake-india/astrake-recorder#readme"`, `npmRegistry: "https://registry.npmjs.org/"`, and `npmAccess: "public"`.
4. **Sync Versions & Metadata:**
   ```bash
   bun run version:sync
   bun run meta:sync
   ```
5. **Run Full Verification Gate:**
   ```bash
   bun run verify:all
   bun run check:release-ready
   ```
6. **Confirm Native Builds & Artifacts:** Verify all 5 `napi-rs` targets build cleanly (`win32-x64-msvc`, `linux-x64-gnu`, `linux-arm64-gnu`, `darwin-arm64`, `darwin-x64`) and that binary symbols are stripped.
7. **Commit & Tag Release:**
   ```bash
   git add -A
   git commit -m "chore(release): prepare v0.1.0"
   git tag v0.1.0
   git push origin main --tags
   ```
8. **Automated OIDC Release Pipeline:** GitHub Actions [`.github/workflows/release.yml`](../../.github/workflows/release.yml) validates `check-release-ready.mjs`, builds all 5 native `.node` binaries, places them in `npm/core-*`, runs `audit:licenses`, creates the GitHub Release, and publishes `@astrake/recorder-core-*` followed by `@astrake/recorder` via OIDC `--provenance --access public` (falling back to `npm stage publish` for maintainer 2FA approval when required).
