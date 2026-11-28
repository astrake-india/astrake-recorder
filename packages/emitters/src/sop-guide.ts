import fs from "node:fs/promises";
import path from "node:path";
import {
  findFrameAtTimestamp,
  formatLocalizedActionDescription,
  isInteractiveStepAction,
  loadFSceneBundle,
  resolveActionCoordinates,
} from "./bundle-loader.js";
import { annotateRgbaAndEncodePng, computeCropWindow, loadFrameRgba } from "./png-annotator.js";
import type { SopGuideOptions, SopGuideResult, SopMarkdownFlavor, SopStepItem } from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeMd(text: string): string {
  return text.replace(/([[\]])/g, "\\$1");
}

function formatDurationBadge(ms: number): string {
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

function buildMarkdownDocument(params: {
  title: string;
  locale: string;
  flavor: SopMarkdownFlavor;
  targetUrl?: string;
  durationMs: number;
  steps: SopStepItem[];
}): string {
  const { title, locale, flavor, targetUrl, durationMs, steps } = params;
  const lines: string[] = [];

  if (flavor === "docusaurus" || flavor === "mintlify") {
    lines.push("---");
    lines.push(`title: "${title.replace(/"/g, '\\"')}"`);
    lines.push(`description: "Step-by-step interactive SOP (${steps.length} steps)"`);
    lines.push("---");
    lines.push("");
  }

  lines.push(`# ${title}`);
  lines.push("");

  const metaParts = [
    `Locale: \`${locale}\``,
    `Steps: \`${steps.length}\``,
    `Duration: \`${formatDurationBadge(durationMs)}\``,
  ];
  if (targetUrl) {
    metaParts.push(`Target: ${targetUrl}`);
  }

  if (flavor === "docusaurus") {
    lines.push(":::info Walkthrough Summary");
    lines.push(metaParts.join(" | "));
    lines.push(":::");
  } else if (flavor === "mintlify") {
    lines.push(`<Info>${metaParts.join(" · ")}</Info>`);
  } else if (flavor === "gitbook") {
    lines.push('{% hint style="info" %}');
    lines.push(metaParts.join(" | "));
    lines.push("{% endhint %}");
  } else {
    lines.push(`> **Summary:** ${metaParts.join(" | ")}`);
  }
  lines.push("");

  let activeChapter: string | undefined;
  for (const step of steps) {
    if (step.chapterTitle && step.chapterTitle !== activeChapter) {
      activeChapter = step.chapterTitle;
      lines.push(`## ${activeChapter}`);
      lines.push("");
    }

    lines.push(`### Step ${step.stepNumber}: ${step.title}`);
    lines.push("");
    lines.push(step.description);
    lines.push("");
    if (step.selector || step.value || step.url) {
      const details: string[] = [];
      if (step.selector) details.push(`Selector: \`${step.selector}\``);
      if (step.value) details.push(`Value: \`${step.value}\``);
      if (step.url) details.push(`URL: \`${step.url}\``);
      details.push(`Coordinate: \`(${step.calloutPoint.x}, ${step.calloutPoint.y})\``);
      lines.push(`- ${details.join(" · ")}`);
      lines.push("");
    }
    lines.push(`![Step ${step.stepNumber}: ${escapeMd(step.title)}](./${step.imageRelPath})`);
    lines.push("");
  }

  return lines.join("\n");
}

function buildHtmlDocument(params: {
  title: string;
  locale: string;
  targetUrl?: string;
  durationMs: number;
  steps: SopStepItem[];
}): string {
  const { title, locale, targetUrl, durationMs, steps } = params;

  const stepCards = steps
    .map((step) => {
      const chapterBanner = step.chapterTitle
        ? `<div class="chapter-pill">${escapeHtml(step.chapterTitle)}</div>`
        : "";
      const metaChips = [
        `<span class="chip">${escapeHtml(step.actionType)}</span>`,
        `<span class="chip">@ ${formatDurationBadge(step.timestampMs)}</span>`,
        `<span class="chip">(${step.calloutPoint.x}, ${step.calloutPoint.y})</span>`,
        step.selector ? `<code class="chip">${escapeHtml(step.selector)}</code>` : "",
      ]
        .filter(Boolean)
        .join("");

      return `      <article class="step-card" id="step-${step.stepNumber}" data-step="${step.stepNumber}">
        ${chapterBanner}
        <header class="step-header">
          <span class="step-badge">${step.stepNumber}</span>
          <div>
            <h2>${escapeHtml(step.title)}</h2>
            <p class="step-desc">${escapeHtml(step.description)}</p>
          </div>
        </header>
        <div class="meta-row">${metaChips}</div>
        <figure class="step-figure">
          <img src="./${escapeHtml(step.imageRelPath)}" alt="Step ${step.stepNumber}: ${escapeHtml(step.title)}" loading="lazy" />
        </figure>
      </article>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="${escapeHtml(locale)}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --accent: #ef4444;
      --chip-bg: #f1f5f9;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
    }
    .container {
      max-width: 920px;
      margin: 0 auto;
      padding: 36px 20px 72px;
    }
    .doc-header {
      margin-bottom: 28px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }
    .doc-header h1 {
      margin: 0 0 8px;
      font-size: 28px;
    }
    .doc-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      font-size: 13px;
      color: var(--muted);
    }
    .step-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 20px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05);
    }
    .chapter-pill {
      display: inline-block;
      margin-bottom: 10px;
      padding: 2px 10px;
      border-radius: 999px;
      background: #eff6ff;
      color: #1d4ed8;
      font-size: 12px;
      font-weight: 600;
    }
    .step-header {
      display: flex;
      gap: 14px;
      align-items: flex-start;
    }
    .step-badge {
      flex: none;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      background: var(--accent);
      color: #ffffff;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      margin-top: 2px;
    }
    .step-header h2 {
      margin: 0 0 4px;
      font-size: 18px;
    }
    .step-desc {
      margin: 0;
      color: var(--muted);
      font-size: 14px;
    }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 12px 0 14px 46px;
    }
    .chip {
      background: var(--chip-bg);
      color: var(--muted);
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 12px;
    }
    .step-figure {
      margin: 0;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      background: #0f172a;
    }
    .step-figure img {
      display: block;
      width: 100%;
      height: auto;
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="doc-header">
      <h1>${escapeHtml(title)}</h1>
      <div class="doc-meta">
        <span>Locale: <strong>${escapeHtml(locale)}</strong></span>
        <span>Steps: <strong>${steps.length}</strong></span>
        <span>Duration: <strong>${formatDurationBadge(durationMs)}</strong></span>
        ${targetUrl ? `<span>URL: <code>${escapeHtml(targetUrl)}</code></span>` : ""}
      </div>
    </header>
    <section aria-label="SOP Steps">
${stepCards}
    </section>
  </main>
</body>
</html>
`;
}

/**
 * Emits clean static Markdown and HTML SOP guides with cropped/annotated keyframe PNGs
 * (numbered callout rings drawn over exact `(x, y)` coordinates in pure TypeScript).
 */
export async function emitSopGuide(
  sceneDir: string,
  outputDir: string,
  opts: SopGuideOptions = {},
): Promise<SopGuideResult> {
  const bundle = await loadFSceneBundle(sceneDir);
  const resolvedOut = path.resolve(outputDir);
  const assetsDir = path.join(resolvedOut, "assets");
  await fs.mkdir(assetsDir, { recursive: true });

  const locale = opts.locale ?? "en-US";
  const formats = new Set(opts.formats ?? ["markdown", "html"]);
  const flavor = opts.markdownFlavor ?? "generic";
  const title = opts.title ?? bundle.manifest.target.title ?? "Standard Operating Procedure";
  const cropToTarget = opts.cropToTarget !== false;
  const cropPaddingPx = opts.cropPaddingPx ?? 180;
  const minCropSize = opts.minCropSize ?? { width: 640, height: 360 };
  const calloutColor = opts.calloutColor ?? "#EF4444";

  const cueByActionId = new Map<string, string>();
  for (const cue of bundle.timeline.narrationCues) {
    if (cue.actionEventId && (!cue.locale || cue.locale === locale)) {
      cueByActionId.set(cue.actionEventId, cue.text);
    }
  }

  let currentChapter: string | undefined;
  const steps: SopStepItem[] = [];
  let stepSeq = 0;

  for (const action of bundle.timeline.actionEvents) {
    if (action.type === "chapter") {
      currentChapter = action.label ?? currentChapter;
      continue;
    }
    if (!isInteractiveStepAction(action)) continue;

    stepSeq++;
    const frameEntry = findFrameAtTimestamp(bundle.manifest.frames, action.timestampMs);
    const frameW = frameEntry?.width ?? bundle.manifest.viewport.width;
    const frameH = frameEntry?.height ?? bundle.manifest.viewport.height;
    const coords = resolveActionCoordinates(action, bundle);

    const cropRect = computeCropWindow({
      frameWidth: frameW,
      frameHeight: frameH,
      point: { x: coords.x, y: coords.y },
      targetRect: coords.rect,
      cropToTarget,
      paddingPx: cropPaddingPx,
      minCropSize,
    });

    const imageName = `step-${String(stepSeq).padStart(2, "0")}.png`;
    const imageRelPath = `assets/${imageName}`;
    const imagePath = path.join(assetsDir, imageName);

    const rgba = frameEntry
      ? await loadFrameRgba({
          framePath: path.join(bundle.sceneDir, frameEntry.path),
          format: frameEntry.format,
          width: frameEntry.width,
          height: frameEntry.height,
          ffmpegPath: opts.ffmpegPath,
        })
      : await loadFrameRgba({
          framePath: "",
          format: "png",
          width: frameW,
          height: frameH,
        });

    const pngBuf = annotateRgbaAndEncodePng({
      image: rgba,
      stepNumber: stepSeq,
      point: { x: coords.x, y: coords.y },
      cropRect,
      targetRect: coords.rect,
      calloutColor,
    });
    await fs.writeFile(imagePath, pngBuf);

    const localizedDescription =
      opts.formatStepDescription?.(action, locale, stepSeq) ??
      cueByActionId.get(action.id) ??
      formatLocalizedActionDescription(action, locale);

    steps.push({
      stepNumber: stepSeq,
      actionId: action.id,
      timestampMs: action.timestampMs,
      title: action.label || localizedDescription,
      description: localizedDescription,
      actionType: action.type,
      selector: action.selector,
      value: action.value,
      url: action.url,
      calloutPoint: { x: coords.x, y: coords.y },
      cropRect,
      targetRect: coords.rect,
      imageRelPath,
      imagePath,
      chapterTitle: currentChapter,
    });
  }

  let markdownPath: string | undefined;
  let htmlPath: string | undefined;

  if (formats.has("markdown")) {
    markdownPath = path.join(resolvedOut, "guide.md");
    const md = buildMarkdownDocument({
      title,
      locale,
      flavor,
      targetUrl: bundle.manifest.target.url,
      durationMs: bundle.manifest.durationMs,
      steps,
    });
    await fs.writeFile(markdownPath, md, "utf8");
  }

  if (formats.has("html")) {
    htmlPath = path.join(resolvedOut, "guide.html");
    const html = buildHtmlDocument({
      title,
      locale,
      targetUrl: bundle.manifest.target.url,
      durationMs: bundle.manifest.durationMs,
      steps,
    });
    await fs.writeFile(htmlPath, html, "utf8");
  }

  return {
    outputDir: resolvedOut,
    markdownPath,
    htmlPath,
    assetsDir,
    steps,
  };
}
