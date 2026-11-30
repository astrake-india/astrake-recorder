import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readFSceneBundle } from "@astrake/recorder-capture-web";
import { probeEncoders } from "@astrake/recorder-native-bridge";
import { resolveStudioBrand } from "./brand.js";
import { captureHtmlScreenshot } from "./frame-step.js";
import { loadStudioProject } from "./script.js";
import type { StudioBrandTheme, StudioProjectSpec } from "./types.js";

const execFileAsync = promisify(execFile);

export interface YoutubeChapterItem {
  readonly startSec: number;
  readonly title: string;
}

export interface GeneratePublishPackOptions {
  readonly projectDir: string;
  readonly videoPath?: string;
  readonly brand?: string;
  readonly thumbnail?: boolean;
  readonly heroScene?: string;
  readonly heroSec?: number;
  readonly chaptersOutPath?: string;
  readonly thumbnailOutPath?: string;
  readonly ffmpegPath?: string;
}

export interface PublishPackResult {
  readonly projectDir: string;
  readonly chaptersPath: string;
  readonly chaptersText: string;
  readonly chapters: YoutubeChapterItem[];
  readonly thumbnailPath?: string;
  readonly thumbnailBytes?: number;
}

/**
 * Sanitizes chapter/description labels for YouTube Studio validation
 * (which rejects `<` and `>` angled brackets cleanly).
 */
export function sanitizeYoutubeText(raw: string): string {
  return raw
    .replaceAll("<->", "↔")
    .replaceAll("->", "→")
    .replaceAll("<-", "←")
    .replaceAll(">=", "≥")
    .replaceAll("<=", "≤")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatYoutubeTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatYoutubeChapters(chapters: ReadonlyArray<YoutubeChapterItem>): string {
  const normalized = chapters
    .map((c, idx) => ({
      startSec: idx === 0 ? 0 : Math.max(0, Math.floor(c.startSec)),
      title: sanitizeYoutubeText(c.title) || `Scene ${idx + 1}`,
    }))
    .sort((a, b) => a.startSec - b.startSec);

  if (normalized.length === 0) {
    return "0:00 Overview\n";
  }
  normalized[0] = { startSec: 0, title: normalized[0]?.title ?? "Scene 1" };

  const deduped: YoutubeChapterItem[] = [];
  for (const ch of normalized) {
    const prev = deduped.at(-1);
    if (prev && prev.startSec === ch.startSec && prev.title === ch.title) continue;
    deduped.push(ch);
  }
  return `${deduped.map((c) => `${formatYoutubeTimestamp(c.startSec)} ${c.title}`).join("\n")}\n`;
}

function findLatestVideo(projectDir: string): string | undefined {
  const rendersDir = path.join(path.resolve(projectDir), "renders");
  if (!fs.existsSync(rendersDir)) return undefined;
  const mp4s = fs
    .readdirSync(rendersDir)
    .filter((f) => f.endsWith(".mp4"))
    .map((f) => {
      const full = path.join(rendersDir, f);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return mp4s[0]?.full;
}

function extractChaptersFromProject(
  projectDir: string,
  spec: StudioProjectSpec,
): YoutubeChapterItem[] {
  const schedulePath = path.join(projectDir, "work", "audio-schedule.json");
  const sceneLabelById = new Map(
    spec.scenes.map((s) => [s.id, s.visual.headline ?? s.visual.label ?? s.note ?? s.id]),
  );

  if (fs.existsSync(schedulePath)) {
    try {
      const sched = JSON.parse(fs.readFileSync(schedulePath, "utf8")) as {
        spans?: Array<{ id: string; startMs: number; endMs: number }>;
      };
      if (Array.isArray(sched.spans) && sched.spans.length > 0) {
        return sched.spans.map((s, idx) => ({
          startSec: idx === 0 ? 0 : s.startMs / 1000,
          title: sceneLabelById.get(s.id) ?? s.id,
        }));
      }
    } catch {
      // Fall through to script timings
    }
  }

  let cursor = 0;
  return spec.scenes.map((s, idx) => {
    const startSec = idx === 0 ? 0 : (s.startSec ?? cursor);
    const dur =
      s.startSec !== null && s.endSec !== null
        ? Math.max(0.5, s.endSec - s.startSec)
        : (s.autoDurationSec ?? 3.5);
    cursor = startSec + dur;
    return {
      startSec,
      title: sceneLabelById.get(s.id) ?? s.id,
    };
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildThumbnailHtml(options: {
  readonly spec: StudioProjectSpec;
  readonly brand: StudioBrandTheme;
  readonly heroFrameDataUri?: string;
}): string {
  const { spec, brand, heroFrameDataUri } = options;
  const title = sanitizeYoutubeText(spec.title);
  const badge = escapeHtml(spec.mode.toUpperCase());
  const hookScene = spec.scenes[0];
  const subtitle = sanitizeYoutubeText(
    hookScene?.visual.subtext ?? hookScene?.visual.headline ?? "Studio Product Walkthrough",
  );

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        width: 1280px;
        height: 720px;
        overflow: hidden;
        background: ${brand.background};
        color: ${brand.text};
        font-family: ${brand.fontFamily};
      }
      .canvas {
        position: relative;
        width: 1280px;
        height: 720px;
        padding: 52px 56px;
        display: grid;
        grid-template-columns: ${heroFrameDataUri ? "1.02fr 1.18fr" : "1fr"};
        gap: 36px;
        align-items: center;
        background:
          radial-gradient(880px 560px at 82% 20%, ${brand.accent}33, transparent 70%),
          radial-gradient(640px 440px at 14% 88%, ${brand.accentSecondary}24, transparent 72%),
          ${brand.background};
      }
      .copy {
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
      .pill {
        align-self: flex-start;
        padding: 8px 18px;
        border-radius: 999px;
        font-size: 16px;
        font-weight: 700;
        letter-spacing: 0.1em;
        color: ${brand.accentSecondary};
        background: ${brand.surfaceAlt};
        border: 1px solid ${brand.border};
      }
      h1 {
        margin: 0;
        font-size: ${title.length > 34 ? "48px" : "56px"};
        line-height: 1.08;
        font-weight: 800;
        letter-spacing: -0.02em;
        color: ${brand.text};
      }
      p {
        margin: 0;
        font-size: 24px;
        line-height: 1.38;
        color: ${brand.muted};
        max-width: 520px;
      }
      .brand-foot {
        margin-top: 8px;
        font-size: 18px;
        font-weight: 600;
        color: ${brand.accent};
      }
      .frame-card {
        width: 100%;
        border-radius: 20px;
        background: ${brand.surface};
        border: 1.5px solid ${brand.border};
        box-shadow: 0 28px 70px rgba(0, 0, 0, 0.45);
        overflow: hidden;
      }
      .chrome {
        height: 30px;
        padding: 0 14px;
        display: flex;
        align-items: center;
        gap: 7px;
        background: ${brand.surfaceAlt};
        border-bottom: 1px solid ${brand.border};
      }
      .dot { width: 10px; height: 10px; border-radius: 50%; background: ${brand.muted}; opacity: 0.5; }
      .hero-img {
        display: block;
        width: 100%;
        height: 410px;
        object-fit: cover;
        object-position: center top;
      }
    </style>
  </head>
  <body>
    <div class="canvas">
      <div class="copy">
        <span class="pill">${badge}</span>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(subtitle)}</p>
        ${brand.logoText ? `<div class="brand-foot">${escapeHtml(sanitizeYoutubeText(brand.logoText))}</div>` : ""}
      </div>
      ${
        heroFrameDataUri
          ? `<div class="frame-card">
              <div class="chrome"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
              <img class="hero-img" src="${heroFrameDataUri}" alt="Preview frame" />
            </div>`
          : ""
      }
    </div>
  </body>
</html>`;
}

export async function generatePublishPack(
  options: GeneratePublishPackOptions,
): Promise<PublishPackResult> {
  const projectDir = path.resolve(options.projectDir);
  const spec = loadStudioProject(projectDir);
  const brand = resolveStudioBrand({
    brandFlagOrPath: options.brand ?? spec.brandPresetOrPath,
    projectDir,
    presetName: spec.brandPresetOrPath,
  });

  const chapters = extractChaptersFromProject(projectDir, spec);
  const chaptersText = formatYoutubeChapters(chapters);
  const chaptersPath = path.resolve(
    options.chaptersOutPath ?? path.join(projectDir, "work", "youtube-chapters.txt"),
  );
  fs.mkdirSync(path.dirname(chaptersPath), { recursive: true });
  fs.writeFileSync(chaptersPath, chaptersText, "utf8");

  let thumbnailPath: string | undefined;
  let thumbnailBytes: number | undefined;

  if (options.thumbnail !== false) {
    const outThumb = path.resolve(
      options.thumbnailOutPath ?? path.join(projectDir, "work", "thumbnail.png"),
    );
    fs.mkdirSync(path.dirname(outThumb), { recursive: true });

    const videoPath = options.videoPath
      ? path.resolve(options.videoPath)
      : findLatestVideo(projectDir);

    let heroDataUri: string | undefined;
    let sampleSec = options.heroSec;
    if (sampleSec === undefined && options.heroScene) {
      const idx = spec.scenes.findIndex((s) => s.id === options.heroScene);
      if (idx >= 0 && chapters[idx]) {
        const nextStart = chapters[idx + 1]?.startSec ?? (chapters[idx]?.startSec ?? 0) + 3;
        sampleSec = ((chapters[idx]?.startSec ?? 0) + nextStart) / 2;
      }
    }
    if (sampleSec === undefined) {
      const captureIdx = spec.scenes.findIndex((s) => s.visual.kind === "capture");
      if (captureIdx >= 0 && chapters[captureIdx]) {
        const nextStart =
          chapters[captureIdx + 1]?.startSec ?? (chapters[captureIdx]?.startSec ?? 0) + 3;
        sampleSec = ((chapters[captureIdx]?.startSec ?? 0) + nextStart) / 2;
      } else {
        sampleSec = 1.0;
      }
    }

    if (videoPath && fs.existsSync(videoPath)) {
      const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });
      const tmpHero = path.join(projectDir, "work", ".hero-frame.jpg");
      try {
        await execFileAsync(probe.ffmpegPath, [
          "-v",
          "error",
          "-y",
          "-ss",
          Math.max(0, sampleSec).toFixed(2),
          "-i",
          videoPath,
          "-frames:v",
          "1",
          "-q:v",
          "2",
          tmpHero,
        ]);
        if (fs.existsSync(tmpHero)) {
          const b64 = fs.readFileSync(tmpHero).toString("base64");
          heroDataUri = `data:image/jpeg;base64,${b64}`;
        }
      } catch {
        // Fall back to master bundle frame if video seek fails
      } finally {
        fs.rmSync(tmpHero, { force: true });
      }
    }

    if (!heroDataUri) {
      const masterDir = path.join(projectDir, "work", "master.fscene");
      if (fs.existsSync(path.join(masterDir, "manifest.json"))) {
        try {
          const bundle = await readFSceneBundle(masterDir);
          const midFrame =
            bundle.manifest.frames[Math.floor(bundle.manifest.frames.length * 0.45)] ??
            bundle.manifest.frames[0];
          if (midFrame) {
            const absFrame = path.join(masterDir, midFrame.path);
            if (fs.existsSync(absFrame)) {
              const mime =
                midFrame.format === "png"
                  ? "image/png"
                  : midFrame.format === "webp"
                    ? "image/webp"
                    : "image/jpeg";
              heroDataUri = `data:${mime};base64,${fs.readFileSync(absFrame).toString("base64")}`;
            }
          }
        } catch {
          // Proceed without embedded hero frame
        }
      }
    }

    const html = buildThumbnailHtml({ spec, brand, heroFrameDataUri: heroDataUri });
    await captureHtmlScreenshot({
      html,
      width: 1280,
      height: 720,
      outPath: outThumb,
    });

    // Guarantee YouTube < 2 MB PNG limit
    const maxBytes = 2_000_000;
    let size = fs.existsSync(outThumb) ? fs.statSync(outThumb).size : 0;
    if (size >= maxBytes) {
      const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });
      const quantizedPath = `${outThumb}.quant.png`;
      try {
        await execFileAsync(probe.ffmpegPath, [
          "-v",
          "error",
          "-y",
          "-i",
          outThumb,
          "-vf",
          "split[a][b];[a]palettegen=max_colors=224[p];[b][p]paletteuse",
          quantizedPath,
        ]);
        if (fs.existsSync(quantizedPath) && fs.statSync(quantizedPath).size < size) {
          fs.renameSync(quantizedPath, outThumb);
          size = fs.statSync(outThumb).size;
        }
      } finally {
        fs.rmSync(quantizedPath, { force: true });
      }
    }

    thumbnailPath = outThumb;
    thumbnailBytes = size;
  }

  return {
    projectDir,
    chaptersPath,
    chaptersText,
    chapters,
    thumbnailPath,
    thumbnailBytes,
  };
}
