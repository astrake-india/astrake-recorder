import fs from "node:fs/promises";
import path from "node:path";
import type { FSceneFrameFormat } from "@astrake/recorder-shared";
import {
  findFrameAtTimestamp,
  formatLocalizedActionDescription,
  isInteractiveStepAction,
  loadFSceneBundle,
  resolveActionCoordinates,
} from "./bundle-loader.js";
import type {
  InteractiveEmbedOptions,
  InteractiveEmbedResult,
  InteractiveEmbedStep,
} from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function mimeForFormat(format: FSceneFrameFormat): string {
  if (format === "png") return "image/png";
  if (format === "webp") return "image/webp";
  return "image/jpeg";
}

function buildInteractiveHtml(params: {
  title: string;
  locale: string;
  accentColor: string;
  theme: "dark" | "light";
  steps: InteractiveEmbedStep[];
}): string {
  const { title, locale, accentColor, theme, steps } = params;
  const serializedSteps = JSON.stringify(steps).replace(/</g, "\\u003c");
  const isLight = theme === "light";

  return `<!DOCTYPE html>
<html lang="${escapeHtml(locale)}" data-theme="${theme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: ${isLight ? "#f1f5f9" : "#09090b"};
      --panel: ${isLight ? "#ffffff" : "#18181b"};
      --border: ${isLight ? "#cbd5e1" : "#27272a"};
      --text: ${isLight ? "#0f172a" : "#fafafa"};
      --muted: ${isLight ? "#475569" : "#a1a1aa"};
      --accent: ${escapeHtml(accentColor)};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .walkthrough-shell {
      width: 100%;
      max-width: 1040px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }
    .wt-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 14px 20px;
      border-bottom: 1px solid var(--border);
    }
    .wt-title {
      font-size: 16px;
      font-weight: 700;
      margin: 0;
    }
    .wt-counter {
      font-size: 13px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .progress-track {
      height: 4px;
      background: var(--border);
      width: 100%;
    }
    .progress-fill {
      height: 100%;
      background: var(--accent);
      width: 0%;
      transition: width 220ms ease;
    }
    .stage-wrap {
      position: relative;
      width: 100%;
      background: #020617;
      overflow: hidden;
      user-select: none;
    }
    .stage-img {
      display: block;
      width: 100%;
      height: auto;
    }
    .hotspot-marker {
      position: absolute;
      transform: translate(-50%, -50%);
      width: 34px;
      height: 34px;
      border-radius: 50%;
      border: 3px solid #ffffff;
      background: var(--accent);
      color: #082f49;
      font-weight: 800;
      font-size: 13px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
      z-index: 4;
      padding: 0;
    }
    .hotspot-marker::after {
      content: "";
      position: absolute;
      inset: -8px;
      border-radius: 50%;
      border: 2px solid var(--accent);
      animation: hotspot-pulse 1.8s infinite ease-out;
      pointer-events: none;
    }
    @keyframes hotspot-pulse {
      0% { transform: scale(0.85); opacity: 0.95; }
      75% { transform: scale(1.55); opacity: 0; }
      100% { transform: scale(1.55); opacity: 0; }
    }
    .tooltip-callout {
      position: absolute;
      z-index: 5;
      width: min(300px, calc(100% - 24px));
      background: rgba(15, 23, 42, 0.95);
      color: #f8fafc;
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 10px;
      padding: 12px 14px;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.45);
      pointer-events: auto;
    }
    .tooltip-kicker {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--accent);
      font-weight: 700;
      margin-bottom: 4px;
    }
    .tooltip-title {
      font-size: 14px;
      font-weight: 700;
      margin: 0 0 4px;
    }
    .tooltip-desc {
      font-size: 13px;
      color: #cbd5e1;
      margin: 0 0 8px;
    }
    .tooltip-hint {
      font-size: 11px;
      color: #94a3b8;
    }
    .completion-overlay {
      position: absolute;
      inset: 0;
      background: rgba(9, 9, 11, 0.86);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 8;
      padding: 24px;
    }
    .completion-overlay.visible {
      display: flex;
    }
    .completion-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px 28px;
      text-align: center;
      max-width: 420px;
    }
    .wt-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      border-top: 1px solid var(--border);
    }
    .btn {
      background: var(--accent);
      color: #082f49;
      border: none;
      border-radius: 8px;
      padding: 8px 14px;
      font-weight: 700;
      font-size: 13px;
      cursor: pointer;
    }
    .btn.secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .step-dots {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      justify-content: center;
    }
    .step-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      border: none;
      padding: 0;
      background: var(--border);
      cursor: pointer;
    }
    .step-dot.active {
      background: var(--accent);
      transform: scale(1.25);
    }
  </style>
</head>
<body>
  <section class="walkthrough-shell" role="region" aria-label="${escapeHtml(title)}" data-testid="walkthrough-root">
    <header class="wt-header">
      <h1 class="wt-title">${escapeHtml(title)}</h1>
      <span class="wt-counter" data-testid="step-counter">Step 1 of ${Math.max(1, steps.length)}</span>
    </header>
    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${Math.max(1, steps.length)}" aria-valuenow="1" data-testid="progress-bar">
      <div class="progress-fill" data-testid="progress-fill"></div>
    </div>

    <div class="stage-wrap" data-testid="stage-wrap">
      <img class="stage-img" data-testid="stage-img" alt="Walkthrough frame" />
      <button type="button" class="hotspot-marker" data-testid="hotspot-btn" data-hotspot="true" aria-label="Next step hotspot">1</button>
      <div class="tooltip-callout" data-testid="tooltip-callout" role="status">
        <div class="tooltip-kicker" data-testid="tooltip-kicker">Step 1</div>
        <div class="tooltip-title" data-testid="tooltip-title"></div>
        <div class="tooltip-desc" data-testid="tooltip-desc"></div>
        <div class="tooltip-hint">Click the pulsing hotspot or press ArrowRight</div>
      </div>
      <div class="completion-overlay" data-testid="completion-overlay">
        <div class="completion-card" data-testid="completion-card">
          <h2 style="margin:0 0 8px;">Walkthrough Complete</h2>
          <p style="margin:0 0 16px;color:var(--muted);">You completed all ${steps.length} interactive steps.</p>
          <button type="button" class="btn" data-testid="restart-btn">Restart Walkthrough</button>
        </div>
      </div>
    </div>

    <footer class="wt-footer">
      <button type="button" class="btn secondary" data-testid="prev-btn">Previous</button>
      <div class="step-dots" data-testid="step-dots"></div>
      <button type="button" class="btn" data-testid="next-btn">Next</button>
    </footer>
  </section>

  <script>
    (function () {
      var STEPS = ${serializedSteps};
      var currentIndex = 0;
      var completed = false;

      var counterEl = document.querySelector('[data-testid="step-counter"]');
      var progressBarEl = document.querySelector('[data-testid="progress-bar"]');
      var progressFillEl = document.querySelector('[data-testid="progress-fill"]');
      var stageImgEl = document.querySelector('[data-testid="stage-img"]');
      var hotspotEl = document.querySelector('[data-testid="hotspot-btn"]');
      var tooltipEl = document.querySelector('[data-testid="tooltip-callout"]');
      var kickerEl = document.querySelector('[data-testid="tooltip-kicker"]');
      var titleEl = document.querySelector('[data-testid="tooltip-title"]');
      var descEl = document.querySelector('[data-testid="tooltip-desc"]');
      var prevBtn = document.querySelector('[data-testid="prev-btn"]');
      var nextBtn = document.querySelector('[data-testid="next-btn"]');
      var dotsEl = document.querySelector('[data-testid="step-dots"]');
      var completionOverlay = document.querySelector('[data-testid="completion-overlay"]');
      var restartBtn = document.querySelector('[data-testid="restart-btn"]');

      function renderDots() {
        dotsEl.innerHTML = "";
        for (var i = 0; i < STEPS.length; i++) {
          (function (idx) {
            var dot = document.createElement("button");
            dot.type = "button";
            dot.className = "step-dot" + (idx === currentIndex && !completed ? " active" : "");
            dot.setAttribute("data-testid", "step-dot");
            dot.setAttribute("aria-label", "Go to step " + (idx + 1));
            dot.addEventListener("click", function () {
              completed = false;
              currentIndex = idx;
              render();
            });
            dotsEl.appendChild(dot);
          })(i);
        }
      }

      function positionTooltip(xPct, yPct) {
        var placeLeft = xPct > 58;
        var placeAbove = yPct > 62;
        tooltipEl.style.left = placeLeft ? "auto" : Math.min(68, Math.max(2, xPct + 3)) + "%";
        tooltipEl.style.right = placeLeft ? Math.min(68, Math.max(2, 100 - xPct + 3)) + "%" : "auto";
        tooltipEl.style.top = placeAbove ? "auto" : Math.min(72, Math.max(4, yPct + 4)) + "%";
        tooltipEl.style.bottom = placeAbove ? Math.min(72, Math.max(4, 100 - yPct + 4)) + "%" : "auto";
      }

      function render() {
        if (!STEPS.length) {
          counterEl.textContent = "No steps";
          hotspotEl.style.display = "none";
          tooltipEl.style.display = "none";
          prevBtn.disabled = true;
          nextBtn.disabled = true;
          return;
        }

        if (completed) {
          completionOverlay.classList.add("visible");
          hotspotEl.style.display = "none";
          tooltipEl.style.display = "none";
          progressFillEl.style.width = "100%";
          progressBarEl.setAttribute("aria-valuenow", String(STEPS.length));
          counterEl.textContent = "Completed (" + STEPS.length + " / " + STEPS.length + ")";
          prevBtn.disabled = false;
          nextBtn.disabled = true;
          renderDots();
          return;
        }

        completionOverlay.classList.remove("visible");
        var step = STEPS[currentIndex];
        var total = STEPS.length;
        var pct = ((currentIndex + 1) / total) * 100;

        counterEl.textContent = "Step " + (currentIndex + 1) + " of " + total;
        progressFillEl.style.width = pct.toFixed(1) + "%";
        progressBarEl.setAttribute("aria-valuenow", String(currentIndex + 1));
        stageImgEl.src = step.imageSrc;
        stageImgEl.alt = "Step " + step.stepNumber + ": " + step.title;

        hotspotEl.style.display = "flex";
        hotspotEl.style.left = step.xPercent + "%";
        hotspotEl.style.top = step.yPercent + "%";
        hotspotEl.textContent = String(step.stepNumber);
        hotspotEl.setAttribute("data-step-index", String(currentIndex));
        hotspotEl.setAttribute("aria-label", step.description);

        tooltipEl.style.display = "block";
        kickerEl.textContent = "Step " + step.stepNumber + " · " + step.actionType;
        titleEl.textContent = step.title;
        descEl.textContent = step.description;
        positionTooltip(step.xPercent, step.yPercent);

        prevBtn.disabled = currentIndex === 0;
        nextBtn.disabled = false;
        nextBtn.textContent = currentIndex === total - 1 ? "Finish" : "Next";
        renderDots();
      }

      function goNext() {
        if (!STEPS.length || completed) return;
        if (currentIndex < STEPS.length - 1) {
          currentIndex++;
        } else {
          completed = true;
        }
        render();
      }

      function goPrev() {
        if (!STEPS.length) return;
        if (completed) {
          completed = false;
          currentIndex = STEPS.length - 1;
        } else if (currentIndex > 0) {
          currentIndex--;
        }
        render();
      }

      hotspotEl.addEventListener("click", goNext);
      nextBtn.addEventListener("click", goNext);
      prevBtn.addEventListener("click", goPrev);
      restartBtn.addEventListener("click", function () {
        completed = false;
        currentIndex = 0;
        render();
      });

      document.addEventListener("keydown", function (e) {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          goNext();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          goPrev();
        } else if (e.key === "Home") {
          completed = false;
          currentIndex = 0;
          render();
        } else if (e.key === "End" && STEPS.length > 0) {
          completed = false;
          currentIndex = STEPS.length - 1;
          render();
        }
      });

      render();
    })();
  </script>
</body>
</html>
`;
}

/**
 * Emits a zero-dependency self-contained HTML+JS+CSS interactive clickable walkthrough embed
 * with pulsing hotspot markers, keyboard navigation (`ArrowRight`/`ArrowLeft`), progress bar, and callouts.
 */
export async function emitInteractiveEmbed(
  sceneDir: string,
  outputDir: string,
  opts: InteractiveEmbedOptions = {},
): Promise<InteractiveEmbedResult> {
  const bundle = await loadFSceneBundle(sceneDir);
  const resolvedOut = path.resolve(outputDir);
  await fs.mkdir(resolvedOut, { recursive: true });

  const locale = opts.locale ?? "en-US";
  const inlineImages = opts.inlineImages !== false;
  const assetsDir = path.join(resolvedOut, "assets");
  if (!inlineImages) {
    await fs.mkdir(assetsDir, { recursive: true });
  }

  const cueByActionId = new Map<string, string>();
  for (const cue of bundle.timeline.narrationCues) {
    if (cue.actionEventId && (!cue.locale || cue.locale === locale)) {
      cueByActionId.set(cue.actionEventId, cue.text);
    }
  }

  const imageCache = new Map<string, string>();
  const steps: InteractiveEmbedStep[] = [];
  let stepNumber = 0;

  for (const action of bundle.timeline.actionEvents) {
    if (!isInteractiveStepAction(action)) continue;
    stepNumber++;

    const frame = findFrameAtTimestamp(bundle.manifest.frames, action.timestampMs);
    const frameW = frame?.width ?? bundle.manifest.viewport.width;
    const frameH = frame?.height ?? bundle.manifest.viewport.height;
    const coords = resolveActionCoordinates(action, bundle);

    let imageSrc = "";
    if (frame) {
      const cached = imageCache.get(frame.path);
      if (cached) {
        imageSrc = cached;
      } else {
        const bytes = await fs.readFile(path.join(bundle.sceneDir, frame.path));
        if (inlineImages) {
          imageSrc = `data:${mimeForFormat(frame.format)};base64,${bytes.toString("base64")}`;
        } else {
          const assetName = path.basename(frame.path);
          await fs.writeFile(path.join(assetsDir, assetName), bytes);
          imageSrc = `./assets/${assetName}`;
        }
        imageCache.set(frame.path, imageSrc);
      }
    }

    const xPercent = Math.round(Math.max(2, Math.min(98, (coords.x / frameW) * 100)) * 100) / 100;
    const yPercent = Math.round(Math.max(2, Math.min(98, (coords.y / frameH) * 100)) * 100) / 100;
    const description =
      cueByActionId.get(action.id) ?? formatLocalizedActionDescription(action, locale);

    steps.push({
      stepNumber,
      actionId: action.id,
      timestampMs: action.timestampMs,
      title: action.label || description,
      description,
      actionType: action.type,
      x: coords.x,
      y: coords.y,
      xPercent,
      yPercent,
      targetRect: coords.rect,
      frameWidth: frameW,
      frameHeight: frameH,
      imageSrc,
    });
  }

  const title = opts.title ?? bundle.manifest.target.title ?? "Interactive Walkthrough";
  const filename = opts.filename ?? "index.html";
  const htmlPath = path.join(resolvedOut, filename);

  const html = buildInteractiveHtml({
    title,
    locale,
    accentColor: opts.accentColor ?? "#38BDF8",
    theme: opts.theme ?? "dark",
    steps,
  });

  await fs.writeFile(htmlPath, html, "utf8");

  return {
    outputDir: resolvedOut,
    htmlPath,
    stepCount: steps.length,
    steps,
  };
}
