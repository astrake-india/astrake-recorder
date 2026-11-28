import fs from "node:fs";
import path from "node:path";
import { launchRecorderBrowser } from "@astrake/recorder-capture-web";

const [, , mode, htmlPath] = process.argv;
if (!mode || !htmlPath) {
  throw new Error("Usage: node playwright-embed-runner.mjs <interactive|scorm> <htmlPath>");
}

const resolvedHtml = path.resolve(htmlPath);
const fileUrl = `file:///${resolvedHtml.replace(/\\/g, "/")}`;
const browser = await launchRecorderBrowser({ headless: true });

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err?.message || String(err));
  });

  if (mode === "interactive") {
    await page.goto(fileUrl, { waitUntil: "domcontentloaded" });

    const initialCounter = await page.textContent('[data-testid="step-counter"]');
    const hotspot1Pos = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="hotspot-btn"]');
      return btn ? { left: btn.style.left, top: btn.style.top, text: btn.textContent } : null;
    });

    // Click pulsing hotspot to advance step 1 -> step 2
    await page.click('[data-testid="hotspot-btn"]');
    const afterClickCounter = await page.textContent('[data-testid="step-counter"]');

    // Keyboard navigation ArrowLeft back to step 1, then ArrowRight to step 2 and completion
    await page.keyboard.press("ArrowLeft");
    const afterLeftCounter = await page.textContent('[data-testid="step-counter"]');
    await page.keyboard.press("ArrowRight");
    const afterRightCounter = await page.textContent('[data-testid="step-counter"]');

    // Advance until completion card is visible
    for (let i = 0; i < 10; i++) {
      const doneVisible = await page.isVisible('[data-testid="completion-card"]');
      if (doneVisible) break;
      await page.click('[data-testid="hotspot-btn"]');
    }
    const completionVisible = await page.isVisible('[data-testid="completion-card"]');

    await page.click('[data-testid="restart-btn"]');
    const afterRestartCounter = await page.textContent('[data-testid="step-counter"]');

    await context.close();
    process.stdout.write(
      JSON.stringify({
        ok: true,
        initialCounter,
        hotspot1Pos,
        afterClickCounter,
        afterLeftCounter,
        afterRightCounter,
        completionVisible,
        afterRestartCounter,
        consoleErrors,
        pageErrors,
      }),
    );
  } else if (mode === "scorm") {
    // Provide a mock SCORM 2004 API_1484_11 on window before load to verify LMS calls
    await page.addInitScript(() => {
      const calls = [];
      window.__scormCalls = calls;
      window.API_1484_11 = {
        Initialize(arg) {
          calls.push(["Initialize", arg]);
          return "true";
        },
        SetValue(k, v) {
          calls.push(["SetValue", k, v]);
          return "true";
        },
        GetValue() {
          return "";
        },
        Commit(arg) {
          calls.push(["Commit", arg]);
          return "true";
        },
        Terminate(arg) {
          calls.push(["Terminate", arg]);
          return "true";
        },
      };
    });

    await page.goto(fileUrl, { waitUntil: "domcontentloaded" });
    const badge = await page.textContent("#lms-status-badge");
    await page.click('#quiz-form button[type="submit"]');
    const quizResult = await page.textContent("#quiz-result");
    const scormCalls = await page.evaluate(() => window.__scormCalls);

    await context.close();
    process.stdout.write(
      JSON.stringify({
        ok: true,
        badge,
        quizResult,
        scormCalls,
        consoleErrors,
        pageErrors,
      }),
    );
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
} finally {
  await browser.close().catch(() => {});
}
