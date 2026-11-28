import fs from "node:fs/promises";
import path from "node:path";
import {
  type MultiAspectOutputSpec,
  type RenderResult,
  renderMultiAspect,
  renderScene,
} from "@astrake/recorder-native-bridge";
import { type BrandKit, DEFAULT_BRAND_KIT, parseBrandKit } from "@astrake/recorder-shared";
import type { VideoSuiteOptions, VideoSuiteResult, VideoSuiteVariant } from "./types.js";

const ALL_VARIANTS: VideoSuiteVariant[] = [
  "plain",
  "studio-16x9",
  "reels-9x16",
  "social-1x1",
  "preview-gif",
  "preview-webp",
];

function createPlainBrandKit(override?: Partial<BrandKit> | BrandKit): BrandKit {
  const base = parseBrandKit({
    name: "plain",
    introSlate: { enabled: false },
    outroSlate: { enabled: false },
    backdrop: {
      kind: "solid",
      colors: ["#000000"],
      paddingPx: 0,
      borderRadiusPx: 0,
    },
    bezel: { kind: "none" },
    shadow: { enabled: false },
    cursor: { style: "macos", smoothing: "spring", motionBlur: false },
    captions: { enabled: false },
    lowerThirds: { enabled: false },
    keyboardHud: { enabled: false },
    watermark: { enabled: false },
  });
  return override ? parseBrandKit({ ...base, ...override }) : base;
}

/**
 * Coordinates rendering the full Video Suite (`plain.mp4`, `studio-16x9.mp4`, `reels-9x16.mp4`,
 * `social-1x1.mp4`, `preview.gif`, `preview.webp`) from a single `.fscene` v1 bundle.
 */
export async function emitVideoSuite(
  sceneDir: string,
  outputDir: string,
  opts: VideoSuiteOptions = {},
): Promise<VideoSuiteResult> {
  const startedAt = Date.now();
  const resolvedSceneDir = path.resolve(sceneDir);
  const resolvedOutputDir = path.resolve(outputDir);
  await fs.mkdir(resolvedOutputDir, { recursive: true });

  const variants = new Set<VideoSuiteVariant>(opts.variants ?? ALL_VARIANTS);
  const renderer = opts.renderer ?? { renderScene, renderMultiAspect };
  const studioBrandKit = opts.brandKit
    ? parseBrandKit({ ...DEFAULT_BRAND_KIT, ...opts.brandKit })
    : DEFAULT_BRAND_KIT;
  const plainBrandKit = createPlainBrandKit(opts.plainBrandKit);
  const fps = opts.fps ?? 30;
  const previewFps = opts.previewFps ?? 12;
  const previewWidth = opts.previewWidth ?? 480;
  const previewHeight = opts.previewHeight ?? 270;
  const verify = opts.verify !== false;
  const enableCameraZoom = opts.enableCameraZoom !== false;

  const results: Partial<Record<VideoSuiteVariant, RenderResult>> = {};
  let multiAspectResult: VideoSuiteResult["multiAspect"];

  if (variants.has("plain")) {
    results.plain = await renderer.renderScene({
      sceneDir: resolvedSceneDir,
      outputPath: path.join(resolvedOutputDir, "plain.mp4"),
      aspect: "16:9",
      format: "mp4-auto",
      fps,
      brandKit: plainBrandKit,
      enableCameraZoom: false,
      ffmpegPath: opts.ffmpegPath,
      preferredEncoder: opts.preferredEncoder,
      verify,
      audioPath: opts.audioPath,
    });
  }

  const aspectVariants: Array<{ variant: VideoSuiteVariant; spec: MultiAspectOutputSpec }> = [];
  if (variants.has("studio-16x9")) {
    aspectVariants.push({
      variant: "studio-16x9",
      spec: {
        aspect: "16:9",
        outputPath: path.join(resolvedOutputDir, "studio-16x9.mp4"),
        format: "mp4-auto",
      },
    });
  }
  if (variants.has("reels-9x16")) {
    aspectVariants.push({
      variant: "reels-9x16",
      spec: {
        aspect: "9:16",
        outputPath: path.join(resolvedOutputDir, "reels-9x16.mp4"),
        format: "mp4-auto",
      },
    });
  }
  if (variants.has("social-1x1")) {
    aspectVariants.push({
      variant: "social-1x1",
      spec: {
        aspect: "1:1",
        outputPath: path.join(resolvedOutputDir, "social-1x1.mp4"),
        format: "mp4-auto",
      },
    });
  }

  if (aspectVariants.length > 0) {
    if (opts.audioPath) {
      for (const item of aspectVariants) {
        results[item.variant] = await renderer.renderScene({
          sceneDir: resolvedSceneDir,
          outputPath: item.spec.outputPath,
          aspect: item.spec.aspect,
          format: item.spec.format,
          fps,
          brandKit: studioBrandKit,
          spring: opts.spring,
          enableCameraZoom,
          captionLocale: opts.captionLocale,
          ffmpegPath: opts.ffmpegPath,
          preferredEncoder: opts.preferredEncoder,
          verify,
          audioPath: opts.audioPath,
        });
      }
    } else {
      multiAspectResult = await renderer.renderMultiAspect({
        sceneDir: resolvedSceneDir,
        outputs: aspectVariants.map((a) => a.spec),
        fps,
        brandKit: studioBrandKit,
        spring: opts.spring,
        enableCameraZoom,
        captionLocale: opts.captionLocale,
        ffmpegPath: opts.ffmpegPath,
        preferredEncoder: opts.preferredEncoder,
        verify,
      });
      for (let i = 0; i < aspectVariants.length; i++) {
        const item = aspectVariants[i];
        const res = multiAspectResult.results[i];
        if (item && res) {
          results[item.variant] = res;
        }
      }
    }
  }

  if (variants.has("preview-gif")) {
    results["preview-gif"] = await renderer.renderScene({
      sceneDir: resolvedSceneDir,
      outputPath: path.join(resolvedOutputDir, "preview.gif"),
      width: previewWidth,
      height: previewHeight,
      format: "gif",
      fps: previewFps,
      brandKit: studioBrandKit,
      spring: opts.spring,
      enableCameraZoom,
      captionLocale: opts.captionLocale,
      ffmpegPath: opts.ffmpegPath,
      verify,
    });
  }

  if (variants.has("preview-webp")) {
    results["preview-webp"] = await renderer.renderScene({
      sceneDir: resolvedSceneDir,
      outputPath: path.join(resolvedOutputDir, "preview.webp"),
      width: previewWidth,
      height: previewHeight,
      format: "webp",
      fps: previewFps,
      brandKit: studioBrandKit,
      spring: opts.spring,
      enableCameraZoom,
      captionLocale: opts.captionLocale,
      ffmpegPath: opts.ffmpegPath,
      // ffprobe does not report stream dimensions/duration for animated WebP containers
      verify: false,
    });
  }

  return {
    outputDir: resolvedOutputDir,
    results,
    multiAspect: multiAspectResult,
    totalDurationMs: Date.now() - startedAt,
  };
}
