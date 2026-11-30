import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ModelPackManifest } from "./types.js";

export const KOKORO_STARTER_VOICES = [
  "af_heart",
  "am_michael",
  "bf_emma",
  "bm_george",
  "hf_alpha",
  "hm_omega",
] as const;

export const KOKORO_VOICE_IDS: readonly string[] = [
  "af",
  "af_alloy",
  "af_aoede",
  "af_bella",
  "af_heart",
  "af_jessica",
  "af_kore",
  "af_nicole",
  "af_nova",
  "af_river",
  "af_sarah",
  "af_sky",
  "am_adam",
  "am_echo",
  "am_eric",
  "am_fenrir",
  "am_liam",
  "am_michael",
  "am_onyx",
  "am_puck",
  "am_santa",
  "bf_alice",
  "bf_emma",
  "bf_isabella",
  "bf_lily",
  "bm_daniel",
  "bm_fable",
  "bm_george",
  "bm_lewis",
  "ef_dora",
  "em_alex",
  "em_santa",
  "ff_siwis",
  "hf_alpha",
  "hf_beta",
  "hm_omega",
  "hm_psi",
  "if_sara",
  "im_nicola",
  "jf_alpha",
  "jf_gongitsune",
  "jf_nezumi",
  "jf_tebukuro",
  "jm_kumo",
  "pf_dora",
  "pm_alex",
  "pm_santa",
  "zf_xiaobei",
  "zf_xiaoni",
  "zf_xiaoxiao",
  "zf_xiaoyi",
  "zm_yunjian",
  "zm_yunxi",
  "zm_yunxia",
  "zm_yunyang",
];

const KOKORO_HF_VOICE_BASE =
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices";

export const INDIC_RASA_SUPPORTED_LOCALES = [
  "hi-IN",
  "bn-IN",
  "ta-IN",
  "te-IN",
  "mr-IN",
  "gu-IN",
  "kn-IN",
  "ml-IN",
  "pa-IN",
  "as-IN",
  "or-IN",
  "brx-IN",
  "mni-IN",
] as const;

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
      "Compact 82M-parameter Apache-2.0 ONNX TTS pack with Misaki lexicons and starter multi-speaker voices.",
    files: [
      {
        relativePath: "kokoro-v1.0.int8.onnx",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx",
        sha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
        sizeBytes: 92_361_116,
      },
      {
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/tokenizer.json",
        sha256: "77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34",
        sizeBytes: 3_497,
      },
      {
        relativePath: "config.json",
        url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/config.json",
        sha256: "df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f",
        sizeBytes: 44,
      },
      {
        relativePath: "us_gold.json",
        url: "https://raw.githubusercontent.com/hexgrad/misaki/fba1236595f2d2bf21d414ba6e57d25256afada3/misaki/data/us_gold.json",
        sha256: "dc414872a49a28ae6c141463d502fd945f3b2fde040484fdc47d00cc4612686f",
        sizeBytes: 3_000_469,
      },
      {
        relativePath: "gb_gold.json",
        url: "https://raw.githubusercontent.com/hexgrad/misaki/fba1236595f2d2bf21d414ba6e57d25256afada3/misaki/data/gb_gold.json",
        sha256: "29e62f4b60261c88f7f3c2c7811ca3825978948090b72d2b27d565b729282f71",
        sizeBytes: 2_838_552,
      },
      {
        relativePath: "voices/af_heart.bin",
        url: `${KOKORO_HF_VOICE_BASE}/af_heart.bin`,
        sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
        sizeBytes: 522_240,
      },
      {
        relativePath: "voices/am_michael.bin",
        url: `${KOKORO_HF_VOICE_BASE}/am_michael.bin`,
        sha256: "1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1",
        sizeBytes: 522_240,
      },
      {
        relativePath: "voices/bf_emma.bin",
        url: `${KOKORO_HF_VOICE_BASE}/bf_emma.bin`,
        sha256: "669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73",
        sizeBytes: 522_240,
      },
      {
        relativePath: "voices/bm_george.bin",
        url: `${KOKORO_HF_VOICE_BASE}/bm_george.bin`,
        sha256: "c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc",
        sizeBytes: 522_240,
      },
      {
        relativePath: "voices/hf_alpha.bin",
        url: `${KOKORO_HF_VOICE_BASE}/hf_alpha.bin`,
        sha256: "040be6a4425411cc01fda5fd06693c76bfa78572632852bc8cda9c99232ffb56",
        sizeBytes: 522_240,
      },
      {
        relativePath: "voices/hm_omega.bin",
        url: `${KOKORO_HF_VOICE_BASE}/hm_omega.bin`,
        sha256: "b02d9222d9ed00ce26b302173a862c2c93f96cc40b5c422b8d14910b9ff34137",
        sizeBytes: 522_240,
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
        sha256: "1dd9ab0a7f987113d30affcba5a068d11c8f90fa0223caa3e491ade431ad9751",
        sizeBytes: 20_513_063,
      },
      {
        relativePath: "decoder_model_merged.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "cc9f3cd6698a369c6008b41aa60aa3fb3322e7f03c9bdf19d8e6b7200afca4f3",
        sizeBytes: 42_498_870,
      },
      {
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/tokenizer.json",
        sha256: "7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f",
        sizeBytes: 3_761_754,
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
        sha256: "c6fc4b7bc5af75c0591fd157a1f3829b533d18e9769a888fd95a62e470dd4f4a",
        sizeBytes: 7_937_661,
      },
      {
        relativePath: "decoder_model_merged.onnx",
        url: "https://huggingface.co/onnx-community/moonshine-tiny-ONNX/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "eed87831c3a6103534aae7d47a5d485025c659a1323901513961c39fe8a1a367",
        sizeBytes: 20_243_286,
      },
      {
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/moonshine-tiny-ONNX/resolve/main/tokenizer.json",
        sha256: "7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f",
        sizeBytes: 3_761_754,
      },
    ],
  },
  {
    id: "indic-rasa-13",
    name: "AI4Bharat Indic Rasa-13 VITS (13 Indian Languages)",
    kind: "tts",
    version: "1.0.0",
    license: "CC-BY-4.0",
    runtime: "onnx-cpu",
    quantization: "fp32",
    locales: INDIC_RASA_SUPPORTED_LOCALES,
    description:
      "Offline CC-BY-4.0 13-language Indic ONNX VITS pack (hi, bn, ta, te, mr, gu, kn, ml, pa, as, or, brx, mni) with Unicode char tokens and zero GPL dependencies.",
    files: [
      {
        relativePath: "model.onnx",
        url: "https://huggingface.co/MatiasLin/sherpa-onnx-vits-rasa-13/resolve/main/model.onnx",
        sha256: "4473f8d0b6f738196c1626bbf337cda99b34749b638bb7234c4cb8e1992bf804",
        sizeBytes: 123_338_635,
      },
      {
        relativePath: "tokens.txt",
        url: "https://huggingface.co/MatiasLin/sherpa-onnx-vits-rasa-13/resolve/main/tokens.txt",
        sha256: "32ad56b2533484ccd61f8c783cc32b1f90ae06e65469476548c2f832eb6d3a9c",
        sizeBytes: 9_556,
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

export interface PullKokoroVoiceOptions {
  readonly force?: boolean;
  readonly verifyChecksum?: boolean;
}

export interface PullKokoroVoiceResult {
  readonly voiceId: string;
  readonly path: string;
  readonly downloadedBytes: number;
  readonly cached: boolean;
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

  public async pullKokoroVoice(
    voiceId: string,
    options: PullKokoroVoiceOptions = {},
  ): Promise<PullKokoroVoiceResult> {
    const cleanVoice = voiceId.trim();
    if (!KOKORO_VOICE_IDS.includes(cleanVoice)) {
      throw new Error(
        `Unknown Kokoro voice "${voiceId}". Available voices: ${KOKORO_VOICE_IDS.join(", ")}`,
      );
    }

    const packDir = this.getPackDir("kokoro-82m-q8");
    const relPath = `voices/${cleanVoice}.bin`;
    const destPath = join(packDir, relPath);
    await mkdir(dirname(destPath), { recursive: true });

    const kokoroPack = this.manifest.find((m) => m.id === "kokoro-82m-q8");
    const starterSpec = kokoroPack?.files.find((f) => f.relativePath === relPath);
    const verifyChecksum = options.verifyChecksum ?? true;

    if (!options.force) {
      try {
        const info = await stat(destPath);
        if (info.isFile() && info.size > 0 && info.size % 1024 === 0) {
          if (!verifyChecksum || !starterSpec) {
            return { voiceId: cleanVoice, path: destPath, downloadedBytes: 0, cached: true };
          }
          const actualSha = await computeFileSha256(destPath);
          if (actualSha.toLowerCase() === starterSpec.sha256.toLowerCase()) {
            return { voiceId: cleanVoice, path: destPath, downloadedBytes: 0, cached: true };
          }
        }
      } catch {
        // Proceed to download
      }
    }

    if (typeof this.fetchFn !== "function") {
      throw new Error("Global fetch() is unavailable to download Kokoro voice weights.");
    }

    const url = starterSpec?.url ?? `${KOKORO_HF_VOICE_BASE}/${cleanVoice}.bin`;
    const response = await this.fetchFn(url);
    if (!response.ok) {
      throw new Error(
        `Failed to download Kokoro voice "${cleanVoice}" from ${url}: HTTP ${response.status}`,
      );
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength % 1024 !== 0) {
      throw new Error(
        `Downloaded Kokoro voice "${cleanVoice}" has unexpected byte length ${bytes.byteLength} (expected non-empty multiple of 1024).`,
      );
    }

    const partPath = `${destPath}.part`;
    await writeFile(partPath, bytes);
    if (verifyChecksum && starterSpec) {
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      if (actualSha.toLowerCase() !== starterSpec.sha256.toLowerCase()) {
        await rm(partPath, { force: true });
        throw new Error(
          `SHA-256 verification failed for Kokoro voice "${cleanVoice}": expected ${starterSpec.sha256}, got ${actualSha}`,
        );
      }
    }

    await rename(partPath, destPath);
    return {
      voiceId: cleanVoice,
      path: destPath,
      downloadedBytes: bytes.byteLength,
      cached: false,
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
