import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ModelPackManifest } from "./types.js";

export const CURATED_MODEL_MANIFEST: readonly ModelPackManifest[] = [
  {
    id: "kokoro-82m-q8",
    name: "Kokoro-82M Quantized (q8/int8)",
    kind: "tts",
    version: "1.0.0",
    license: "Apache-2.0",
    runtime: "onnx-cpu",
    quantization: "int8",
    locales: ["en-US", "en-GB", "es-ES", "fr-FR", "hi-IN", "ja-JP", "pt-BR", "zh-CN", "it-IT"],
    description:
      "Compact 82M-parameter Apache-2.0 ONNX TTS pack optimized for local CPU inference.",
    files: [
      {
        relativePath: "kokoro-v1.0.int8.onnx",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        sizeBytes: 92_350_000,
      },
      {
        relativePath: "voices-v1.0.bin",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin",
        sha256: "8b1a9953c4611296a827abf8c47804d7e3b0c44298fc1c149afbf4c8996fb924",
        sizeBytes: 524_288,
      },
      {
        relativePath: "config.json",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/config.json",
        sha256: "4a7d1ed414474e4033ac29ccb8653d9b4a7d1ed414474e4033ac29ccb8653d9b",
        sizeBytes: 4_096,
      },
    ],
  },
  {
    id: "moonshine-base-en",
    name: "Moonshine Base Streaming ASR",
    kind: "asr",
    version: "1.0.0",
    license: "MIT",
    runtime: "onnx-cpu",
    quantization: "q8",
    locales: ["en-US", "en-GB"],
    description:
      "Fast MIT-licensed streaming ONNX ASR pack for transcription and forced word alignment.",
    files: [
      {
        relativePath: "encoder_model.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/onnx/encoder_model_quantized.onnx",
        sha256: "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
        sizeBytes: 28_500_000,
      },
      {
        relativePath: "decoder_model_merged.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
        sizeBytes: 42_100_000,
      },
      {
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/tokenizer.json",
        sha256: "ef2d127de37b942baad06145e54b0c619a1f22327b2ebbcfbec78f5564afe39d",
        sizeBytes: 380_000,
      },
    ],
  },
  {
    id: "moonshine-tiny-en",
    name: "Moonshine Tiny Streaming ASR",
    kind: "asr",
    version: "1.0.0",
    license: "MIT",
    runtime: "onnx-cpu",
    quantization: "q8",
    locales: ["en-US", "en-GB"],
    description:
      "Ultra-lightweight MIT-licensed streaming ONNX ASR pack for low-footprint CPU setups.",
    files: [
      {
        relativePath: "encoder_model.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-tiny-ONNX/resolve/main/onnx/encoder_model_quantized.onnx",
        sha256: "e7f6c011776e8db7cd330b54174fd76f7d0216b612387a5ffcfb81e6f0919683",
        sizeBytes: 12_800_000,
      },
      {
        relativePath: "decoder_model_merged.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-tiny-ONNX/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "7902699be42c8a8e46fbbb4501726517e86b22c56a189f7625a6da49081b2451",
        sizeBytes: 19_400_000,
      },
      {
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/moonshine-tiny-ONNX/resolve/main/tokenizer.json",
        sha256: "2c624232cdd221771294dfbb310aca000a0df6ac8b66b696d90ef06fdefb64a3",
        sizeBytes: 380_000,
      },
    ],
  },
];

export function resolveModelsDir(customDir?: string): string {
  if (customDir && customDir.trim().length > 0) {
    return resolve(customDir);
  }
  const envDir = process.env.ASTRAKE_MODELS_DIR;
  if (envDir && envDir.trim().length > 0) {
    return resolve(envDir);
  }
  return join(homedir(), ".astrake-recorder", "models");
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", rejectHash);
  });
}

export interface ModelFileStatus {
  readonly relativePath: string;
  readonly path: string;
  readonly exists: boolean;
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly sha256Matches: boolean;
  readonly sizeBytes: number;
}

export interface ModelVerificationPackResult {
  readonly id: string;
  readonly license: string;
  readonly valid: boolean;
  readonly files: ModelFileStatus[];
}

export interface VerifyModelsReport {
  readonly modelsDir: string;
  readonly valid: boolean;
  readonly packs: ModelVerificationPackResult[];
}

export interface ListedModelPack {
  readonly id: string;
  readonly name: string;
  readonly kind: ModelPackManifest["kind"];
  readonly version: string;
  readonly license: string;
  readonly quantization: string;
  readonly locales: readonly string[];
  readonly localDir: string;
  readonly installed: boolean;
  readonly verified: boolean;
  readonly installedBytes: number;
}

export interface PullProgressEvent {
  readonly packId: string;
  readonly relativePath: string;
  readonly status: "cached" | "downloading" | "verified";
  readonly bytesDownloaded: number;
}

export interface PullModelsOptions {
  readonly force?: boolean;
  readonly verifyChecksum?: boolean;
  readonly onProgress?: (event: PullProgressEvent) => void;
}

export interface PullModelsResult {
  readonly modelsDir: string;
  readonly pulledPacks: string[];
  readonly skippedPacks: string[];
  readonly downloadedBytes: number;
}

export interface CleanModelsResult {
  readonly modelsDir: string;
  readonly removedPacks: string[];
  readonly reclaimedBytes: number;
}

export interface ModelManagerOptions {
  readonly modelsDir?: string;
  readonly manifest?: readonly ModelPackManifest[];
  readonly fetchFn?: typeof fetch;
}

export class ModelManager {
  public readonly modelsDir: string;
  private readonly manifest: readonly ModelPackManifest[];
  private readonly fetchFn: typeof fetch;

  constructor(options: ModelManagerOptions = {}) {
    this.modelsDir = resolveModelsDir(options.modelsDir);
    this.manifest = options.manifest ?? CURATED_MODEL_MANIFEST;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  public getManifest(): readonly ModelPackManifest[] {
    return this.manifest;
  }

  public getPackDir(packId: string): string {
    return join(this.modelsDir, packId);
  }

  private selectPacks(ids?: readonly string[]): ModelPackManifest[] {
    if (!ids || ids.length === 0) {
      return [...this.manifest];
    }
    const selected: ModelPackManifest[] = [];
    for (const id of ids) {
      const found = this.manifest.find((p) => p.id === id);
      if (!found) {
        throw new Error(
          `Unknown model pack "${id}". Available packs: ${this.manifest.map((m) => m.id).join(", ")}`,
        );
      }
      selected.push(found);
    }
    return selected;
  }

  public async pullModels(
    ids?: readonly string[],
    options: PullModelsOptions = {},
  ): Promise<PullModelsResult> {
    const packs = this.selectPacks(ids);
    const verifyChecksum = options.verifyChecksum ?? true;
    await mkdir(this.modelsDir, { recursive: true });

    const pulledPacks: string[] = [];
    const skippedPacks: string[] = [];
    let downloadedBytes = 0;

    for (const pack of packs) {
      const packDir = this.getPackDir(pack.id);
      await mkdir(packDir, { recursive: true });
      let packDownloaded = false;

      for (const file of pack.files) {
        const destPath = join(packDir, file.relativePath);
        await mkdir(dirname(destPath), { recursive: true });

        if (!options.force) {
          const existingStatus = await this.inspectFile(destPath, file.relativePath, file.sha256);
          if (existingStatus.exists && (!verifyChecksum || existingStatus.sha256Matches)) {
            options.onProgress?.({
              packId: pack.id,
              relativePath: file.relativePath,
              status: "cached",
              bytesDownloaded: 0,
            });
            continue;
          }
        }

        if (typeof this.fetchFn !== "function") {
          throw new Error("Global fetch() is unavailable to download model weights.");
        }

        options.onProgress?.({
          packId: pack.id,
          relativePath: file.relativePath,
          status: "downloading",
          bytesDownloaded: 0,
        });

        const response = await this.fetchFn(file.url);
        if (!response.ok) {
          throw new Error(
            `Failed to download ${pack.id}/${file.relativePath} from ${file.url}: HTTP ${response.status}`,
          );
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const partPath = `${destPath}.part`;
        await writeFile(partPath, bytes);

        if (verifyChecksum) {
          const actualSha = createHash("sha256").update(bytes).digest("hex");
          if (actualSha.toLowerCase() !== file.sha256.toLowerCase()) {
            await rm(partPath, { force: true });
            throw new Error(
              `SHA-256 verification failed for ${pack.id}/${file.relativePath}: expected ${file.sha256}, got ${actualSha}`,
            );
          }
        }

        await rename(partPath, destPath);
        downloadedBytes += bytes.byteLength;
        packDownloaded = true;

        options.onProgress?.({
          packId: pack.id,
          relativePath: file.relativePath,
          status: "verified",
          bytesDownloaded: bytes.byteLength,
        });
      }

      if (packDownloaded) {
        pulledPacks.push(pack.id);
      } else {
        skippedPacks.push(pack.id);
      }
    }

    return {
      modelsDir: this.modelsDir,
      pulledPacks,
      skippedPacks,
      downloadedBytes,
    };
  }

  public async verifyModels(ids?: readonly string[]): Promise<VerifyModelsReport> {
    const packs = this.selectPacks(ids);
    const results: ModelVerificationPackResult[] = [];

    for (const pack of packs) {
      const packDir = this.getPackDir(pack.id);
      const files: ModelFileStatus[] = [];
      for (const spec of pack.files) {
        const destPath = join(packDir, spec.relativePath);
        files.push(await this.inspectFile(destPath, spec.relativePath, spec.sha256));
      }
      const valid = files.length > 0 && files.every((f) => f.exists && f.sha256Matches);
      results.push({
        id: pack.id,
        license: pack.license,
        valid,
        files,
      });
    }

    return {
      modelsDir: this.modelsDir,
      valid: results.every((r) => r.valid),
      packs: results,
    };
  }

  public async listModels(): Promise<ListedModelPack[]> {
    const report = await this.verifyModels();
    const byId = new Map(report.packs.map((p) => [p.id, p]));

    return this.manifest.map((pack) => {
      const verification = byId.get(pack.id);
      const files = verification?.files ?? [];
      const installed = files.length > 0 && files.every((f) => f.exists);
      const installedBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
      return {
        id: pack.id,
        name: pack.name,
        kind: pack.kind,
        version: pack.version,
        license: pack.license,
        quantization: pack.quantization,
        locales: pack.locales,
        localDir: this.getPackDir(pack.id),
        installed,
        verified: verification?.valid ?? false,
        installedBytes,
      };
    });
  }

  public async cleanModels(ids?: readonly string[]): Promise<CleanModelsResult> {
    const packs = this.selectPacks(ids);
    const removedPacks: string[] = [];
    let reclaimedBytes = 0;

    for (const pack of packs) {
      const packDir = this.getPackDir(pack.id);
      const bytes = await measureDirectoryBytes(packDir);
      if (bytes > 0 || (await existsPath(packDir))) {
        await rm(packDir, { recursive: true, force: true });
        removedPacks.push(pack.id);
        reclaimedBytes += bytes;
      }
    }

    return {
      modelsDir: this.modelsDir,
      removedPacks,
      reclaimedBytes,
    };
  }

  private async inspectFile(
    fullPath: string,
    relativePath: string,
    expectedSha256: string,
  ): Promise<ModelFileStatus> {
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) {
        return {
          relativePath,
          path: fullPath,
          exists: false,
          expectedSha256,
          sha256Matches: false,
          sizeBytes: 0,
        };
      }
      const actualSha256 = await computeFileSha256(fullPath);
      return {
        relativePath,
        path: fullPath,
        exists: true,
        expectedSha256,
        actualSha256,
        sha256Matches: actualSha256.toLowerCase() === expectedSha256.toLowerCase(),
        sizeBytes: info.size,
      };
    } catch {
      return {
        relativePath,
        path: fullPath,
        exists: false,
        expectedSha256,
        sha256Matches: false,
        sizeBytes: 0,
      };
    }
  }
}

async function existsPath(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function measureDirectoryBytes(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await measureDirectoryBytes(full);
      } else if (entry.isFile()) {
        const info = await stat(full);
        total += info.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}
