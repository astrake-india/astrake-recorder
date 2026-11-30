import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveNodeExecutable, writeFSceneBundle } from "@astrake/recorder-capture-web";
import {
  FSCENE_SCHEMA_VERSION,
  type FSceneFrameEntry,
  type FSceneManifest,
  type FSceneTimeline,
  PRODUCT_VERSION,
} from "@astrake/recorder-shared";
import { chromium } from "playwright";
import { brandToCssVars } from "./brand.js";
import { STAGE_CSS, STAGE_JS, aspectToDimensions, renderBuiltInBeatHtml } from "./stage-kit.js";
import type { StudioAspect, StudioBrandTheme, StudioSceneSpec } from "./types.js";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

async function withStaticServer<T>(
  rootDir: string,
  routes: Map<string, string>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const absRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const routeHtml = routes.get(reqUrl.pathname);
    if (routeHtml !== undefined) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(routeHtml);
      return;
    }

    const rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    const targetPath = path.resolve(absRoot, rel);
    if (!targetPath.startsWith(absRoot) || !fs.existsSync(targetPath)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(targetPath).toLowerCase();
    res.writeHead(200, { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
    fs.createReadStream(targetPath).pipe(res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface StageDomAuditResult {
  readonly errors: string[];
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly layoutViolations: string[];
  readonly lowContrastWarnings: string[];
}

export function resolveStudioChromiumLaunchOptions(): Parameters<typeof chromium.launch>[0] {
  const args = [
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-renderer-priority",
    "--font-render-hinting=none",
  ];
  if (
    process.platform === "linux" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    args.push("--no-sandbox");
  }
  return { headless: true, args };
}

export function shouldDelegatePlaywrightToNode(): boolean {
  const versions = process.versions as Record<string, string | undefined>;
  return typeof versions.bun === "string";
}

function browserDomAuditEvaluator(args: { w: number; h: number; maxSafeY: number }) {
  const { w, h, maxSafeY } = args;
  const layoutViolations: string[] = [];
  const lowContrastWarnings: string[] = [];

  function parseRgba(css: string): [number, number, number, number] {
    const m = css.match(/rgba?\(([^)]+)\)/);
    if (!m?.[1]) return [0, 0, 0, 0];
    const parts = m[1].split(",").map((s) => Number(s.trim()));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
  }

  function luminance(rgb: [number, number, number]): number {
    const linear = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
  }

  const bgColor = getComputedStyle(document.body).backgroundColor || "rgb(9, 9, 11)";
  const [bgR, bgG, bgB] = parseRgba(bgColor);
  const bgLum = luminance([bgR, bgG, bgB]);

  const elements = Array.from(document.querySelectorAll("h1,h2,h3,p,span,div,pre,li"));
  for (const el of elements) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.hasAttribute("data-layout-allow-overflow")) continue;
    const text = (el.innerText ?? "").trim();
    if (!text || el.children.length > 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;

    if (rect.right > w + 4 || rect.left < -4 || rect.top < -4) {
      layoutViolations.push(
        `Overflow element "${text.slice(0, 32)}" at (${Math.round(rect.left)},${Math.round(rect.top)})`,
      );
    }
    if (rect.bottom > maxSafeY && rect.bottom <= h + 4) {
      layoutViolations.push(
        `Text "${text.slice(0, 32)}" enters caption safe zone (bottom=${Math.round(rect.bottom)} > ${maxSafeY})`,
      );
    }

    const fg = getComputedStyle(el).color;
    const [fgR, fgG, fgB] = parseRgba(fg);
    const fgLum = luminance([fgR, fgG, fgB]);
    const hi = Math.max(bgLum, fgLum);
    const lo = Math.min(bgLum, fgLum);
    const contrast = (hi + 0.05) / (lo + 0.05);
    if (contrast < 3.0) {
      lowContrastWarnings.push(`Low contrast (${contrast.toFixed(2)}) for "${text.slice(0, 28)}"`);
    }
  }

  return { layoutViolations, lowContrastWarnings };
}

export async function auditStageDom(
  page: import("playwright").Page,
  width: number,
  height: number,
): Promise<StageDomAuditResult> {
  const safeBottom = Math.round(height * 0.8);
  const audit = await page.evaluate(browserDomAuditEvaluator, {
    w: width,
    h: height,
    maxSafeY: safeBottom,
  });

  return {
    errors: [...audit.layoutViolations],
    consoleErrors: [],
    pageErrors: [],
    layoutViolations: audit.layoutViolations,
    lowContrastWarnings: audit.lowContrastWarnings,
  };
}

interface PlaywrightWorkerJobItem {
  readonly url?: string;
  readonly html?: string;
  readonly width: number;
  readonly height: number;
  readonly format: "jpeg" | "png";
  readonly quality?: number;
  readonly steps: Array<{ readonly tSec: number; readonly outPath: string }>;
  readonly auditAtSec?: number;
}

async function runPlaywrightJobsInNode(
  jobs: readonly PlaywrightWorkerJobItem[],
): Promise<StageDomAuditResult> {
  const reqBase = typeof __filename === "string" ? pathToFileURL(__filename).href : import.meta.url;
  const req = createRequire(reqBase);
  const playwrightUrl = pathToFileURL(req.resolve("playwright")).href;
  const nodeExe = resolveNodeExecutable();
  const launchOptions = resolveStudioChromiumLaunchOptions();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astrake-pw-jobs-"));
  const jobsFile = path.join(tmpDir, "jobs.json");
  fs.writeFileSync(jobsFile, JSON.stringify({ jobs }), "utf8");

  const scriptSource = `
import fs from "node:fs";
import playwrightPkg from ${JSON.stringify(playwrightUrl)};
const { chromium } = playwrightPkg;
const auditFn = ${browserDomAuditEvaluator.toString()};
const payload = JSON.parse(fs.readFileSync(process.env.ASTRAKE_STEP_JOBS_FILE, "utf8"));

const consoleErrors = [];
const pageErrors = [];
const layoutViolations = [];
const lowContrastWarnings = [];

const browser = await chromium.launch(${JSON.stringify(launchOptions)});
try {
  for (const job of payload.jobs) {
    const context = await browser.newContext({
      viewport: { width: job.width, height: job.height },
      deviceScaleFactor: 1,
    });
    try {
      const page = await context.newPage();
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      if (job.url) {
        await page.goto(job.url, { waitUntil: "load" });
      } else if (job.html) {
        await page.setContent(job.html, { waitUntil: "load" });
      }

      for (const step of job.steps) {
        await page.evaluate((t) => {
          const seeker = window.__astrakeSeek;
          if (typeof seeker === "function") seeker(t);
        }, step.tSec);
        await page.screenshot(
          job.format === "jpeg"
            ? { path: step.outPath, type: "jpeg", quality: job.quality ?? 92 }
            : { path: step.outPath, type: "png" },
        );
      }

      if (typeof job.auditAtSec === "number") {
        await page.evaluate((t) => {
          const seeker = window.__astrakeSeek;
          if (typeof seeker === "function") seeker(t);
        }, job.auditAtSec);
        const res = await page.evaluate(auditFn, {
          w: job.width,
          h: job.height,
          maxSafeY: Math.round(job.height * 0.8),
        });
        layoutViolations.push(...res.layoutViolations);
        lowContrastWarnings.push(...res.lowContrastWarnings);
      }
    } finally {
      await context.close().catch(() => {});
    }
  }
} finally {
  await browser.close();
}

process.stdout.write(JSON.stringify({ consoleErrors, pageErrors, layoutViolations, lowContrastWarnings }));
`;

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(nodeExe, ["--input-type=module", "-"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ASTRAKE_STEP_JOBS_FILE: jobsFile },
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d));
      child.stderr.on("data", (d: Buffer) => stderrChunks.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(
            new Error(
              `Node Playwright worker failed (${code}): ${Buffer.concat(stderrChunks).toString("utf8")}`,
            ),
          );
          return;
        }
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString("utf8")) as {
          consoleErrors: string[];
          pageErrors: string[];
          layoutViolations: string[];
          lowContrastWarnings: string[];
        };
        resolve({
          errors: [...parsed.consoleErrors, ...parsed.pageErrors, ...parsed.layoutViolations],
          consoleErrors: parsed.consoleErrors,
          pageErrors: parsed.pageErrors,
          layoutViolations: parsed.layoutViolations,
          lowContrastWarnings: parsed.lowContrastWarnings,
        });
      });
      child.stdin.end(scriptSource);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildCustomStageDocument(
  htmlContent: string,
  scene: StudioSceneSpec,
  brand: StudioBrandTheme,
  durationSec: number,
  width: number,
  height: number,
): string {
  const vars = Object.entries(brandToCssVars(brand))
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  const injectedHead = `<style>:root { ${vars} } ${STAGE_CSS}</style>
<script>window.__ASTRAKE_STUDIO__ = ${JSON.stringify({ sceneId: scene.id, durationSec, width, height })};</script>
<script>${STAGE_JS}</script>`;

  if (/<\/head>/i.test(htmlContent)) {
    return htmlContent.replace(/<\/head>/i, `${injectedHead}\n</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${injectedHead}</head><body>${htmlContent}</body></html>`;
}

export interface RenderStageToFSceneOptions {
  readonly projectDir: string;
  readonly scene: StudioSceneSpec;
  readonly brand: StudioBrandTheme;
  readonly aspect: StudioAspect;
  readonly durationSec: number;
  readonly fps: number;
  readonly outSceneDir: string;
  readonly frameFormat?: "jpeg" | "png";
  readonly browser?: import("playwright").Browser;
}

export async function renderStageToFScene(options: RenderStageToFSceneOptions): Promise<{
  readonly sceneDir: string;
  readonly frameCount: number;
  readonly audit: StageDomAuditResult;
}> {
  const { width, height } = aspectToDimensions(options.aspect);
  const fps = Math.max(1, Math.min(60, Math.round(options.fps)));
  const totalFrames = Math.max(2, Math.round(options.durationSec * fps));
  const routes = new Map<string, string>();

  const stagePath = "/__astrake_stage__.html";
  if (options.scene.visual.kind === "stage" && options.scene.visual.source) {
    const customPath = path.resolve(options.projectDir, options.scene.visual.source);
    if (!fs.existsSync(customPath)) {
      throw new Error(`Missing custom stage HTML file: ${customPath}`);
    }
    const rawHtml = fs.readFileSync(customPath, "utf8");
    routes.set(
      stagePath,
      buildCustomStageDocument(
        rawHtml,
        options.scene,
        options.brand,
        options.durationSec,
        width,
        height,
      ),
    );
  }

  return withStaticServer(options.projectDir, routes, async (baseUrl) => {
    if (!routes.has(stagePath)) {
      routes.set(
        stagePath,
        renderBuiltInBeatHtml({
          scene: options.scene,
          brand: options.brand,
          aspect: options.aspect,
          durationSec: options.durationSec,
          mediaBaseUrl: baseUrl,
        }),
      );
    }

    const framesDir = path.join(path.resolve(options.outSceneDir), "frames");
    fs.mkdirSync(framesDir, { recursive: true });
    const frameFormat = options.frameFormat ?? "jpeg";
    const ext = frameFormat === "jpeg" ? "jpg" : "png";

    const frames: FSceneFrameEntry[] = [];
    const midSec = options.durationSec * 0.5;
    let audit: StageDomAuditResult;

    if (!options.browser && shouldDelegatePlaywrightToNode()) {
      const steps: Array<{ tSec: number; outPath: string; fileName: string; timestampMs: number }> =
        [];
      for (let i = 0; i < totalFrames; i++) {
        const tSec = i / fps;
        const timestampMs = Math.round(tSec * 1000 * 1000) / 1000;
        const fileName = `frame-${String(i).padStart(6, "0")}.${ext}`;
        steps.push({
          tSec,
          outPath: path.join(framesDir, fileName),
          fileName,
          timestampMs,
        });
      }
      audit = await runPlaywrightJobsInNode([
        {
          url: `${baseUrl}${stagePath}`,
          width,
          height,
          format: frameFormat,
          quality: 92,
          steps: steps.map((s) => ({ tSec: s.tSec, outPath: s.outPath })),
          auditAtSec: midSec,
        },
      ]);
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        if (!s) continue;
        const stat = fs.statSync(s.outPath);
        frames.push({
          index: i,
          timestampMs: s.timestampMs,
          path: `frames/${s.fileName}`,
          format: frameFormat,
          width,
          height,
          byteSize: stat.size,
          monotonicSeq: i,
        });
      }
    } else {
      const ownsBrowser = !options.browser;
      const browser =
        options.browser ?? (await chromium.launch(resolveStudioChromiumLaunchOptions()));
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("pageerror", (err) => {
          pageErrors.push(err.message);
        });

        await page.goto(`${baseUrl}${stagePath}`, { waitUntil: "load" });

        for (let i = 0; i < totalFrames; i++) {
          const tSec = i / fps;
          const timestampMs = Math.round(tSec * 1000 * 1000) / 1000;
          await page.evaluate((t) => {
            const seeker = (window as unknown as { __astrakeSeek?: (sec: number) => void })
              .__astrakeSeek;
            if (typeof seeker === "function") seeker(t);
          }, tSec);
          const fileName = `frame-${String(i).padStart(6, "0")}.${ext}`;
          const absFrame = path.join(framesDir, fileName);
          await page.screenshot(
            frameFormat === "jpeg"
              ? { path: absFrame, type: "jpeg", quality: 92 }
              : { path: absFrame, type: "png" },
          );
          const stat = fs.statSync(absFrame);
          frames.push({
            index: i,
            timestampMs,
            path: `frames/${fileName}`,
            format: frameFormat,
            width,
            height,
            byteSize: stat.size,
            monotonicSeq: i,
          });
        }

        await page.evaluate((t) => {
          const seeker = (window as unknown as { __astrakeSeek?: (sec: number) => void })
            .__astrakeSeek;
          if (typeof seeker === "function") seeker(t);
        }, midSec);
        const domAudit = await auditStageDom(page, width, height);
        audit = {
          errors: [...consoleErrors, ...pageErrors, ...domAudit.layoutViolations],
          consoleErrors,
          pageErrors,
          layoutViolations: domAudit.layoutViolations,
          lowContrastWarnings: domAudit.lowContrastWarnings,
        };
      } finally {
        await context.close().catch(() => {});
        if (ownsBrowser) {
          await browser.close();
        }
      }
    }

    const manifest: FSceneManifest = {
      schemaVersion: FSCENE_SCHEMA_VERSION,
      producerVersion: PRODUCT_VERSION,
      sessionId: `studio-${options.scene.id}`,
      createdAt: new Date().toISOString(),
      target: {
        kind: "web",
        title: options.scene.visual.headline ?? options.scene.id,
      },
      viewport: { width, height, deviceScaleFactor: 1 },
      durationMs: Math.round(options.durationSec * 1000),
      nominalFps: fps,
      frames,
      tracks: {
        timeline: "timeline.json",
        audio: [],
        captions: [],
      },
    };

    const timeline: FSceneTimeline = {
      schemaVersion: FSCENE_SCHEMA_VERSION,
      pointerSamples: [],
      actionEvents: [
        {
          id: `chapter-${options.scene.id}`,
          timestampMs: 0,
          endTimestampMs: manifest.durationMs,
          type: "chapter",
          label: options.scene.visual.headline ?? options.scene.note ?? options.scene.id,
        },
      ],
      keystrokes: [],
      domRects: [],
      narrationCues: options.scene.narrationText
        ? [
            {
              id: options.scene.id,
              timestampMs: 0,
              endTimestampMs: manifest.durationMs,
              text: options.scene.narrationText,
              holdStrategy: "stretch-idle",
            },
          ]
        : [],
      captions: {},
    };

    writeFSceneBundle(options.outSceneDir, manifest, timeline);
    return {
      sceneDir: path.resolve(options.outSceneDir),
      frameCount: frames.length,
      audit,
    };
  });
}

export async function captureStagePreviewFrames(options: {
  readonly projectDir: string;
  readonly scenes: ReadonlyArray<{
    readonly scene: StudioSceneSpec;
    readonly durationSec: number;
  }>;
  readonly brand: StudioBrandTheme;
  readonly aspect: StudioAspect;
  readonly frameCount?: number;
  readonly outDir: string;
}): Promise<{ readonly framePaths: string[] }> {
  const { width, height } = aspectToDimensions(options.aspect);
  const targetFrames = Math.max(1, options.frameCount ?? 8);
  const totalDur = Math.max(
    1,
    options.scenes.reduce((acc, s) => acc + s.durationSec, 0),
  );
  fs.mkdirSync(options.outDir, { recursive: true });
  const framePaths: string[] = [];

  return withStaticServer(options.projectDir, new Map(), async (baseUrl) => {
    const jobs: PlaywrightWorkerJobItem[] = [];
    for (let i = 0; i < targetFrames; i++) {
      const sampleT = (i / Math.max(1, targetFrames - 1)) * Math.max(0.1, totalDur - 0.05);
      let cursor = 0;
      let chosen = options.scenes[0];
      let localT = 0;
      for (const entry of options.scenes) {
        if (sampleT <= cursor + entry.durationSec || entry === options.scenes.at(-1)) {
          chosen = entry;
          localT = Math.max(0, sampleT - cursor);
          break;
        }
        cursor += entry.durationSec;
      }
      if (!chosen) continue;

      let html: string;
      if (chosen.scene.visual.kind === "stage" && chosen.scene.visual.source) {
        const customPath = path.resolve(options.projectDir, chosen.scene.visual.source);
        html = fs.existsSync(customPath)
          ? buildCustomStageDocument(
              fs.readFileSync(customPath, "utf8"),
              chosen.scene,
              options.brand,
              chosen.durationSec,
              width,
              height,
            )
          : renderBuiltInBeatHtml({
              scene: chosen.scene,
              brand: options.brand,
              aspect: options.aspect,
              durationSec: chosen.durationSec,
              mediaBaseUrl: baseUrl,
            });
      } else {
        html = renderBuiltInBeatHtml({
          scene: chosen.scene,
          brand: options.brand,
          aspect: options.aspect,
          durationSec: chosen.durationSec,
          mediaBaseUrl: baseUrl,
        });
      }

      const outJpg = path.join(options.outDir, `frame-${String(i).padStart(3, "0")}.jpg`);
      framePaths.push(outJpg);
      jobs.push({
        html,
        width,
        height,
        format: "jpeg",
        quality: 90,
        steps: [{ tSec: localT, outPath: outJpg }],
      });
    }

    if (shouldDelegatePlaywrightToNode()) {
      await runPlaywrightJobsInNode(jobs);
      return { framePaths };
    }

    const browser = await chromium.launch(resolveStudioChromiumLaunchOptions());
    try {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      for (const job of jobs) {
        if (job.html) {
          await page.setContent(job.html, { waitUntil: "load" });
        }
        for (const step of job.steps) {
          await page.evaluate((t) => {
            const seeker = (window as unknown as { __astrakeSeek?: (sec: number) => void })
              .__astrakeSeek;
            if (typeof seeker === "function") seeker(t);
          }, step.tSec);
          await page.screenshot({ path: step.outPath, type: "jpeg", quality: 90 });
        }
      }
      return { framePaths };
    } finally {
      await browser.close();
    }
  });
}

export async function captureHtmlScreenshot(options: {
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly outPath: string;
}): Promise<void> {
  fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
  if (shouldDelegatePlaywrightToNode()) {
    await runPlaywrightJobsInNode([
      {
        html: options.html,
        width: options.width,
        height: options.height,
        format: "png",
        steps: [{ tSec: 0, outPath: options.outPath }],
      },
    ]);
    return;
  }
  const browser = await chromium.launch(resolveStudioChromiumLaunchOptions());
  try {
    const context = await browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: 1,
    });
    try {
      const page = await context.newPage();
      await page.setContent(options.html, { waitUntil: "load" });
      await page.screenshot({ path: options.outPath, type: "png" });
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}
