import fs from "node:fs";
import path from "node:path";
import { launchRecorderBrowser } from "@astrake/recorder-capture-web";
import { parseFSceneManifest, parseFSceneTimeline } from "@astrake/recorder-shared";
import { startDemoAppServer } from "../../../fixtures/demo-app/dist/index.js";
import { withStudioCapture } from "../dist/index.js";

const [, , outputDirArg] = process.argv;
if (!outputDirArg) {
  throw new Error("Usage: node studio-capture-runner.mjs <outputDir>");
}

const demoApp = await startDemoAppServer();
const browser = await launchRecorderBrowser({ headless: true });

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await page.goto(demoApp.url, { waitUntil: "domcontentloaded" });

  const studio = await withStudioCapture(page, {
    outputDir: outputDirArg,
    filename: "demo-studio-fixture",
    title: "Demo App Studio Capture",
    format: "webp",
    strict: true,
  });

  studio.markChapter("Fill Form");
  await page.click("#full-name-input");
  await page.fill("#full-name-input", "Grace Hopper");
  await page.click("#pin-input");
  await page.keyboard.type("123456");
  await page.selectOption("#native-role-select", "admin");
  await page.click("#submit-form-btn");
  await page.waitForSelector("#form-status");
  await page.waitForTimeout(160);

  const result = await studio.stop();
  const manifest = parseFSceneManifest(JSON.parse(fs.readFileSync(result.manifestPath, "utf8")));
  const timeline = parseFSceneTimeline(JSON.parse(fs.readFileSync(result.timelinePath, "utf8")));

  await context.close();

  process.stdout.write(
    JSON.stringify({
      ok: true,
      bundleDir: result.bundleDir,
      frameCount: manifest.frames.length,
      actionCount: timeline.actionEvents.length,
      pointerSampleCount: timeline.pointerSamples.length,
      keystrokeCount: timeline.keystrokes.length,
      hasMaskedPinKeystroke: timeline.keystrokes.some((k) => k.masked && k.key === "*"),
      hasChapter: timeline.actionEvents.some(
        (a) => a.type === "chapter" && a.label === "Fill Form",
      ),
      hasClickAction: timeline.actionEvents.some((a) => a.type === "click"),
      reorderedFrames: result.captureStats.reorderedFrames,
      outputManifestPath: path.resolve(result.manifestPath),
    }),
  );
} finally {
  await browser.close().catch(() => {});
  await demoApp.close().catch(() => {});
}
