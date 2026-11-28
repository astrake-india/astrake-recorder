import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { DomRect, FSceneFrameFormat } from "@astrake/recorder-shared";

const execFileAsync = promisify(execFile);

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC_TABLE[(crc ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    (((buf[offset] ?? 0) << 24) >>> 0) +
    ((buf[offset + 1] ?? 0) << 16) +
    ((buf[offset + 2] ?? 0) << 8) +
    (buf[offset + 3] ?? 0)
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-TS PNG decoder supporting 8-bit RGB, RGBA, Grayscale, and Grayscale+Alpha.
 */
export function decodePngToRgba(pngBytes: Uint8Array): RgbaImage {
  if (pngBytes.length < 33) {
    throw new Error("Invalid PNG: buffer too short");
  }
  for (let i = 0; i < 8; i++) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature");
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatParts: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= pngBytes.length) {
    const length = readU32BE(pngBytes, offset);
    const type = String.fromCharCode(
      pngBytes[offset + 4] ?? 0,
      pngBytes[offset + 5] ?? 0,
      pngBytes[offset + 6] ?? 0,
      pngBytes[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.length) break;

    if (type === "IHDR" && length >= 13) {
      width = readU32BE(pngBytes, dataStart);
      height = readU32BE(pngBytes, dataStart + 4);
      bitDepth = pngBytes[dataStart + 8] ?? 8;
      colorType = pngBytes[dataStart + 9] ?? 6;
    } else if (type === "IDAT") {
      idatParts.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8) {
    throw new Error(`Unsupported PNG format: ${width}x${height} bitDepth=${bitDepth}`);
  }

  const channels =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const totalLen = idatParts.reduce((sum, p) => sum + p.byteLength, 0);
  const compressed = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of idatParts) {
    compressed.set(part, pos);
    pos += part.byteLength;
  }

  const inflated = zlib.inflateSync(compressed);
  const bpp = channels;
  const stride = width * bpp;
  const unfiltered = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (1 + stride);
    const filterType = inflated[srcRowStart] ?? 0;
    const dstRowStart = y * stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcRowStart + 1 + x] ?? 0;
      const a = x >= bpp ? (unfiltered[dstRowStart + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (unfiltered[dstRowStart - stride + x] ?? 0) : 0;
      const c = y > 0 && x >= bpp ? (unfiltered[dstRowStart - stride + x - bpp] ?? 0) : 0;

      let val = raw;
      if (filterType === 1) val = (raw + a) & 0xff;
      else if (filterType === 2) val = (raw + b) & 0xff;
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      unfiltered[dstRowStart + x] = val;
    }
  }

  if (channels === 4) {
    return { width, height, data: unfiltered };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (channels === 3) {
      rgba[i * 4] = unfiltered[i * 3] ?? 0;
      rgba[i * 4 + 1] = unfiltered[i * 3 + 1] ?? 0;
      rgba[i * 4 + 2] = unfiltered[i * 3 + 2] ?? 0;
      rgba[i * 4 + 3] = 255;
    } else if (channels === 2) {
      const g = unfiltered[i * 2] ?? 0;
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = unfiltered[i * 2 + 1] ?? 255;
    } else {
      const g = unfiltered[i] ?? 0;
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  }
  return { width, height, data: rgba };
}

/**
 * Pure-TS RGBA PNG encoder using `node:zlib`.
 */
export function encodeRgbaToPng(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const makeChunk = (type: string, chunkData: Uint8Array): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(chunkData.byteLength, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcInput = new Uint8Array(4 + chunkData.byteLength);
    crcInput.set(typeBuf, 0);
    crcInput.set(chunkData, 4);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([len, typeBuf, Buffer.from(chunkData), crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const dstRow = y * stride;
    raw[dstRow] = 0;
    const srcStart = y * width * 4;
    raw.set(data.subarray(srcStart, srcStart + width * 4), dstRow + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createPlaceholderRgba(width: number, height: number): RgbaImage {
  const w = Math.max(2, Math.round(width));
  const h = Math.max(2, Math.round(height));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = 15;
      data[idx + 1] = 23;
      data[idx + 2] = 42;
      data[idx + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/**
 * Loads a source `.fscene` frame into RGBA pixels. Uses pure-TS decoding for PNGs
 * and optional `ffmpeg` rawvideo decoding for JPEG/WebP when available.
 */
export async function loadFrameRgba(params: {
  framePath: string;
  format: FSceneFrameFormat;
  width: number;
  height: number;
  ffmpegPath?: string;
}): Promise<RgbaImage> {
  const { framePath, format, width, height, ffmpegPath } = params;
  try {
    const bytes = await fs.readFile(framePath);
    if (format === "png" || (bytes[0] === 0x89 && bytes[1] === 0x50)) {
      return decodePngToRgba(bytes);
    }

    const bin = ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg";
    const { stdout } = await execFileAsync(
      bin,
      ["-v", "error", "-i", framePath, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
      { encoding: "buffer", maxBuffer: Math.max(16 * 1024 * 1024, width * height * 8) },
    );
    const expectedBytes = width * height * 4;
    if (stdout.byteLength >= expectedBytes) {
      return {
        width,
        height,
        data: new Uint8Array(stdout.subarray(0, expectedBytes)),
      };
    }
  } catch {
    // Fall back cleanly if ffmpeg isn't on PATH or frame is unreadable
  }
  return createPlaceholderRgba(width, height);
}

export function cropRgba(image: RgbaImage, rect: DomRect): RgbaImage {
  const x0 = Math.max(0, Math.min(image.width - 1, Math.round(rect.x)));
  const y0 = Math.max(0, Math.min(image.height - 1, Math.round(rect.y)));
  const cw = Math.max(2, Math.min(image.width - x0, Math.round(rect.width)));
  const ch = Math.max(2, Math.min(image.height - y0, Math.round(rect.height)));

  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOffset = ((y0 + y) * image.width + x0) * 4;
    const dstOffset = y * cw * 4;
    out.set(image.data.subarray(srcOffset, srcOffset + cw * 4), dstOffset);
  }
  return { width: cw, height: ch, data: out };
}

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 6) {
    return [
      Number.parseInt(clean.slice(0, 2), 16) || 239,
      Number.parseInt(clean.slice(2, 4), 16) || 68,
      Number.parseInt(clean.slice(4, 6), 16) || 68,
    ];
  }
  return [239, 68, 68];
}

function blendPixel(
  img: RgbaImage,
  px: number,
  py: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const x = Math.round(px);
  const y = Math.round(py);
  if (x < 0 || y < 0 || x >= img.width || y >= img.height || alpha <= 0) return;
  const a = Math.min(1, alpha);
  const idx = (y * img.width + x) * 4;
  const inv = 1 - a;
  img.data[idx] = Math.round((img.data[idx] ?? 0) * inv + r * a);
  img.data[idx + 1] = Math.round((img.data[idx + 1] ?? 0) * inv + g * a);
  img.data[idx + 2] = Math.round((img.data[idx + 2] ?? 0) * inv + b * a);
  img.data[idx + 3] = 255;
}

function drawFilledCircle(
  img: RgbaImage,
  cx: number,
  cy: number,
  radius: number,
  color: [number, number, number],
  alpha = 1,
): void {
  const rMax = Math.ceil(radius + 1.5);
  for (let dy = -rMax; dy <= rMax; dy++) {
    for (let dx = -rMax; dx <= rMax; dx++) {
      const dist = Math.hypot(dx, dy);
      if (dist <= radius + 0.75) {
        const cov = dist <= radius - 0.5 ? 1 : Math.max(0, radius + 0.75 - dist) / 1.25;
        blendPixel(img, cx + dx, cy + dy, color[0], color[1], color[2], cov * alpha);
      }
    }
  }
}

function drawRing(
  img: RgbaImage,
  cx: number,
  cy: number,
  radius: number,
  thickness: number,
  color: [number, number, number],
  alpha = 1,
): void {
  const half = thickness / 2;
  const rMax = Math.ceil(radius + half + 1.5);
  for (let dy = -rMax; dy <= rMax; dy++) {
    for (let dx = -rMax; dx <= rMax; dx++) {
      const dist = Math.abs(Math.hypot(dx, dy) - radius);
      if (dist <= half + 0.8) {
        const cov = dist <= half - 0.4 ? 1 : Math.max(0, half + 0.8 - dist) / 1.2;
        blendPixel(img, cx + dx, cy + dy, color[0], color[1], color[2], cov * alpha);
      }
    }
  }
}

function drawRectOutline(
  img: RgbaImage,
  rect: DomRect,
  thickness: number,
  color: [number, number, number],
  alpha = 0.85,
): void {
  const x0 = Math.max(0, Math.round(rect.x));
  const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(img.width - 1, Math.round(rect.x + rect.width));
  const y1 = Math.min(img.height - 1, Math.round(rect.y + rect.height));
  for (let t = 0; t < thickness; t++) {
    for (let x = x0; x <= x1; x++) {
      blendPixel(img, x, y0 + t, color[0], color[1], color[2], alpha);
      blendPixel(img, x, y1 - t, color[0], color[1], color[2], alpha);
    }
    for (let y = y0; y <= y1; y++) {
      blendPixel(img, x0 + t, y, color[0], color[1], color[2], alpha);
      blendPixel(img, x1 - t, y, color[0], color[1], color[2], alpha);
    }
  }
}

// 5x7 crisp bitmap digits 0-9
const DIGIT_GLYPHS: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

function drawStepNumber(
  img: RgbaImage,
  cx: number,
  cy: number,
  stepNumber: number,
  scale = 2,
): void {
  const text = String(stepNumber);
  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const gap = scale;
  const totalW = text.length * glyphW + (text.length - 1) * gap;
  const startX = Math.round(cx - totalW / 2);
  const startY = Math.round(cy - glyphH / 2);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "0";
    const rows = DIGIT_GLYPHS[ch] ?? (DIGIT_GLYPHS["0"] as string[]);
    const gx = startX + i * (glyphW + gap);
    for (let row = 0; row < 7; row++) {
      const pattern = rows[row] ?? "";
      for (let col = 0; col < 5; col++) {
        if (pattern[col] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            blendPixel(img, gx + col * scale + sx, startY + row * scale + sy, 255, 255, 255, 1);
          }
        }
      }
    }
  }
}

export function computeCropWindow(params: {
  frameWidth: number;
  frameHeight: number;
  point: { x: number; y: number };
  targetRect?: DomRect;
  cropToTarget: boolean;
  paddingPx: number;
  minCropSize: { width: number; height: number };
}): DomRect {
  const { frameWidth, frameHeight, point, targetRect, cropToTarget, paddingPx, minCropSize } =
    params;
  if (!cropToTarget) {
    return { x: 0, y: 0, width: frameWidth, height: frameHeight };
  }

  const anchor = targetRect ?? {
    x: point.x - 40,
    y: point.y - 20,
    width: 80,
    height: 40,
  };
  const desiredW = Math.min(frameWidth, Math.max(minCropSize.width, anchor.width + paddingPx * 2));
  const desiredH = Math.min(
    frameHeight,
    Math.max(minCropSize.height, anchor.height + paddingPx * 2),
  );

  const cx = anchor.x + anchor.width / 2;
  const cy = anchor.y + anchor.height / 2;
  const x = Math.max(0, Math.min(frameWidth - desiredW, Math.round(cx - desiredW / 2)));
  const y = Math.max(0, Math.min(frameHeight - desiredH, Math.round(cy - desiredH / 2)));

  return {
    x,
    y,
    width: Math.round(desiredW),
    height: Math.round(desiredH),
  };
}

/**
 * Composites a cropped PNG with an optional target bounding highlight and a
 * numbered callout ring anchored directly over `(x, y)` in pure TypeScript.
 */
export function annotateRgbaAndEncodePng(params: {
  image: RgbaImage;
  stepNumber: number;
  point: { x: number; y: number };
  cropRect: DomRect;
  targetRect?: DomRect;
  calloutColor?: string;
}): Buffer {
  const { image, stepNumber, point, cropRect, targetRect, calloutColor = "#EF4444" } = params;
  const cropped = cropRgba(image, cropRect);
  const color = parseHexColor(calloutColor);

  const localX = Math.max(16, Math.min(cropped.width - 16, point.x - cropRect.x));
  const localY = Math.max(16, Math.min(cropped.height - 16, point.y - cropRect.y));

  if (targetRect) {
    drawRectOutline(
      cropped,
      {
        x: targetRect.x - cropRect.x,
        y: targetRect.y - cropRect.y,
        width: targetRect.width,
        height: targetRect.height,
      },
      2,
      color,
      0.85,
    );
  }

  // Halo + callout ring directly centered on exact (x, y)
  drawRing(cropped, localX, localY, 24, 5, [255, 255, 255], 0.95);
  drawRing(cropped, localX, localY, 24, 3, color, 1);

  // Numbered badge anchored cleanly at top-right of the callout ring
  const badgeX = Math.max(18, Math.min(cropped.width - 18, localX + 24));
  const badgeY = Math.max(18, Math.min(cropped.height - 18, localY - 24));
  drawFilledCircle(cropped, badgeX, badgeY, 15, [255, 255, 255], 0.98);
  drawFilledCircle(cropped, badgeX, badgeY, 13, color, 1);
  drawStepNumber(cropped, badgeX, badgeY, stepNumber, 2);

  return encodeRgbaToPng(cropped);
}
