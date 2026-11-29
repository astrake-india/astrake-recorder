import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { probeEncoders } from "@astrake/recorder-native-bridge";

const execFileAsync = promisify(execFile);

export interface MediaSourceAttribution {
  readonly out: string;
  readonly source: string;
  readonly kind: "image" | "clip" | "generated";
  readonly credit?: string;
  readonly license?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationSec?: number;
  readonly fetchedAt: string;
}

export interface VisualAssetGenerationRequest {
  readonly prompt: string;
  readonly outPath: string;
  readonly width?: number;
  readonly height?: number;
  readonly style?: string;
}

export interface VisualAssetGenerator {
  readonly id: string;
  generate(request: VisualAssetGenerationRequest): Promise<{
    readonly path: string;
    readonly credit?: string;
  }>;
}

function findProjectRoot(outPath: string): string | null {
  let cur = path.dirname(path.resolve(outPath));
  for (let i = 0; i < 4; i++) {
    if (
      fs.existsSync(path.join(cur, "script.md")) ||
      fs.existsSync(path.join(cur, "work")) ||
      path.basename(cur) === "media"
    ) {
      if (path.basename(cur) === "media") {
        cur = path.dirname(cur);
      }
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function readMediaSources(projectDir: string): MediaSourceAttribution[] {
  const manifestPath = path.join(path.resolve(projectDir), "work", "media-sources.json");
  if (!fs.existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return Array.isArray(parsed) ? (parsed as MediaSourceAttribution[]) : [];
  } catch {
    return [];
  }
}

export function recordMediaSource(outPath: string, entry: MediaSourceAttribution): string | null {
  const projectRoot = findProjectRoot(outPath);
  if (!projectRoot) return null;
  const workDir = path.join(projectRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const manifestPath = path.join(workDir, "media-sources.json");
  const existing = readMediaSources(projectRoot).filter((item) => item.out !== entry.out);
  existing.push(entry);
  fs.writeFileSync(manifestPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  return manifestPath;
}

async function resolveWikimediaAsset(query: string): Promise<{
  readonly downloadUrl: string;
  readonly credit: string;
  readonly license?: string;
}> {
  const endpoint = new URL("https://commons.wikimedia.org/w/api.php");
  endpoint.searchParams.set("action", "query");
  endpoint.searchParams.set("format", "json");
  endpoint.searchParams.set("generator", "search");
  endpoint.searchParams.set("gsrnamespace", "6");
  endpoint.searchParams.set("gsrsearch", `${query} filetype:bitmap`);
  endpoint.searchParams.set("gsrlimit", "5");
  endpoint.searchParams.set("prop", "imageinfo");
  endpoint.searchParams.set("iiprop", "url|extmetadata");

  const res = await fetch(endpoint, {
    headers: {
      "user-agent":
        "AstrakeRecorderStudio/0.2.0 (https://github.com/astrake-india/astrake-recorder)",
    },
  });
  if (!res.ok) {
    throw new Error(`Wikimedia Commons lookup failed (${res.status}) for "${query}"`);
  }
  const payload = (await res.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          title?: string;
          imageinfo?: Array<{
            url?: string;
            extmetadata?: {
              Artist?: { value?: string };
              LicenseShortName?: { value?: string };
            };
          }>;
        }
      >;
    };
  };
  const pages = Object.values(payload.query?.pages ?? {});
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info?.url) continue;
    const rawArtist = info.extmetadata?.Artist?.value ?? "Wikimedia Commons";
    const cleanArtist = rawArtist
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const license = info.extmetadata?.LicenseShortName?.value;
    return {
      downloadUrl: info.url,
      credit: license ? `${cleanArtist} (${license})` : cleanArtist,
      license,
    };
  }
  throw new Error(`No suitable Wikimedia Commons asset found for "${query}"`);
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  const res = await fetch(url, {
    headers: { "user-agent": "AstrakeRecorderStudio/0.2.0" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch media URL (${res.status}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
}

async function resolveInputFile(
  source: string,
  tempDir: string,
  explicitCredit?: string,
): Promise<{ readonly localPath: string; readonly credit?: string; readonly license?: string }> {
  const trimmed = source.trim();
  if (trimmed.toLowerCase().startsWith("wikimedia:")) {
    const query = trimmed.slice("wikimedia:".length).trim();
    const resolved = await resolveWikimediaAsset(query);
    const ext = path.extname(new URL(resolved.downloadUrl).pathname) || ".img";
    const tempPath = path.join(tempDir, `wiki${ext}`);
    await downloadToFile(resolved.downloadUrl, tempPath);
    return {
      localPath: tempPath,
      credit: explicitCredit ?? resolved.credit,
      license: resolved.license,
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedUrl = new URL(trimmed);
    const ext = path.extname(parsedUrl.pathname) || ".bin";
    const tempPath = path.join(tempDir, `download${ext}`);
    await downloadToFile(trimmed, tempPath);
    return {
      localPath: tempPath,
      credit: explicitCredit ?? parsedUrl.hostname,
    };
  }

  const localPath = path.resolve(trimmed);
  if (!fs.existsSync(localPath)) {
    throw new Error(`Media source file does not exist: ${localPath}`);
  }
  return { localPath, credit: explicitCredit };
}

export interface IngestMediaImageOptions {
  readonly source: string;
  readonly outPath: string;
  readonly credit?: string;
  readonly maxDimensionPx?: number;
  readonly ffmpegPath?: string;
}

export async function ingestMediaImage(
  options: IngestMediaImageOptions,
): Promise<MediaSourceAttribution> {
  const outAbs = path.resolve(options.outPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(path.dirname(outAbs), ".media-tmp-"));

  try {
    const resolved = await resolveInputFile(options.source, tempDir, options.credit);
    const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });
    const maxDim = options.maxDimensionPx ?? 1920;
    const isPng = path.extname(outAbs).toLowerCase() === ".png";
    const scaleFilter = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;

    await execFileAsync(probe.ffmpegPath, [
      "-v",
      "error",
      "-y",
      "-i",
      resolved.localPath,
      "-vf",
      scaleFilter,
      "-frames:v",
      "1",
      ...(isPng ? [] : ["-q:v", "2"]),
      outAbs,
    ]);

    const ffprobeRes = await execFileAsync(probe.ffprobePath, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "json",
      outAbs,
    ]);
    const parsed = JSON.parse(ffprobeRes.stdout) as {
      streams?: Array<{ width?: number; height?: number }>;
    };
    const stream = parsed.streams?.[0];
    const root = findProjectRoot(outAbs);
    const relOut = root ? path.relative(root, outAbs).replace(/\\/g, "/") : outAbs;

    const entry: MediaSourceAttribution = {
      out: relOut,
      source: options.source,
      kind: "image",
      credit: resolved.credit,
      license: resolved.license,
      width: stream?.width,
      height: stream?.height,
      fetchedAt: new Date().toISOString(),
    };
    recordMediaSource(outAbs, entry);
    return entry;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface IngestMediaClipOptions {
  readonly source: string;
  readonly outPath: string;
  readonly startSec?: number;
  readonly durationSec?: number;
  readonly fps?: number;
  readonly keepAudio?: boolean;
  readonly credit?: string;
  readonly ffmpegPath?: string;
}

export async function ingestMediaClip(
  options: IngestMediaClipOptions,
): Promise<MediaSourceAttribution> {
  const outAbs = path.resolve(options.outPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(path.dirname(outAbs), ".clip-tmp-"));

  try {
    const resolved = await resolveInputFile(options.source, tempDir, options.credit);
    const probe = await probeEncoders({ ffmpegPath: options.ffmpegPath });
    const encoder = probe.selectedH264 ?? probe.selectedAv1;
    if (!encoder) {
      throw new Error(
        "No GPL-clean H.264 or AV1 encoder available from probeEncoders() to normalize media clip.",
      );
    }

    const args: string[] = ["-v", "error", "-y"];
    if (options.startSec !== undefined && options.startSec > 0) {
      args.push("-ss", String(options.startSec));
    }
    args.push("-i", resolved.localPath);
    if (options.durationSec !== undefined && options.durationSec > 0) {
      args.push("-t", String(options.durationSec));
    }
    const fps = options.fps ?? 30;
    args.push(
      "-vf",
      `fps=${fps},scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`,
      "-c:v",
      encoder,
      "-pix_fmt",
      "yuv420p",
      "-g",
      String(Math.max(15, Math.round(fps / 2))),
      "-movflags",
      "+faststart",
    );
    if (options.keepAudio) {
      args.push("-c:a", "aac", "-b:a", "192k");
    } else {
      args.push("-an");
    }
    args.push(outAbs);

    await execFileAsync(probe.ffmpegPath, args);

    const ffprobeRes = await execFileAsync(probe.ffprobePath, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,duration",
      "-of",
      "json",
      outAbs,
    ]);
    const parsed = JSON.parse(ffprobeRes.stdout) as {
      streams?: Array<{ width?: number; height?: number; duration?: string }>;
    };
    const stream = parsed.streams?.[0];
    const root = findProjectRoot(outAbs);
    const relOut = root ? path.relative(root, outAbs).replace(/\\/g, "/") : outAbs;

    const entry: MediaSourceAttribution = {
      out: relOut,
      source: options.source,
      kind: "clip",
      credit: resolved.credit,
      license: resolved.license,
      width: stream?.width,
      height: stream?.height,
      durationSec: stream?.duration ? Number(stream.duration) : options.durationSec,
      fetchedAt: new Date().toISOString(),
    };
    recordMediaSource(outAbs, entry);
    return entry;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
