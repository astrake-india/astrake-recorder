import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_BRAND_KIT,
  FSceneCaptionSegmentSchema,
  FSceneNarrationCueSchema,
  PRODUCT_VERSION,
} from "@astrake/recorder-shared";
import {
  AI_VERSION,
  AiProviderRegistry,
  CURATED_MODEL_MANIFEST,
  EdgeTtsProvider,
  GeminiTtsProvider,
  INDIC_RASA_SUPPORTED_LOCALES,
  KOKORO_STARTER_VOICES,
  KOKORO_VOICE_IDS,
  LocalIndicRasaTtsProvider,
  LocalKokoroTtsProvider,
  ModelManager,
  applyGlossaryOverrides,
  buildBrandKitCaptionTrack,
  buildCaptionSegmentsFromWordTimings,
  createDefaultAiRegistry,
  emitSrt,
  emitVtt,
  emitWordTimingsJson,
  estimateWordTimings,
  generateEdgeSecMsGecToken,
  loadLocaleFile,
  loadLocaleFromDir,
  parseTtsProviderSpec,
  registerTtsProvider,
  resolveLocalizedCues,
  resolveModelsDir,
  resolveTtsProvider,
  unregisterTtsProvider,
  validateTtsLocale,
  writeCaptionArtifacts,
} from "../dist/index.js";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("@astrake/recorder-ai", () => {
  it("exposes AI_VERSION matching root PRODUCT_VERSION and resolves ~/.astrake-recorder/models", () => {
    assert.equal(AI_VERSION, PRODUCT_VERSION);
    const defaultDir = resolveModelsDir();
    assert.ok(defaultDir.endsWith(join(".astrake-recorder", "models")));

    const kokoro = CURATED_MODEL_MANIFEST.find((m) => m.id === "kokoro-82m-q8");
    const moonshine = CURATED_MODEL_MANIFEST.find((m) => m.id === "moonshine-base-en");
    assert.equal(kokoro?.license, "Apache-2.0");
    assert.equal(moonshine?.license, "MIT");
  });

  it("pulls, verifies SHA-256, lists, and cleans models on demand", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "astrake-ai-models-"));
    try {
      const weightsBytes = new TextEncoder().encode("synthetic-kokoro-int8-onnx-bytes");
      const configBytes = new TextEncoder().encode('{"sample_rate":24000}');
      const testManifest = [
        {
          id: "test-kokoro-pack",
          name: "Test Kokoro Pack",
          kind: "tts",
          version: "1.0.0",
          license: "Apache-2.0",
          runtime: "onnx-cpu",
          quantization: "int8",
          locales: ["en-US"],
          description: "Test pack",
          files: [
            {
              relativePath: "model.onnx",
              url: "https://models.local/kokoro.onnx",
              sha256: sha256Hex(weightsBytes),
              sizeBytes: weightsBytes.byteLength,
            },
            {
              relativePath: "config.json",
              url: "https://models.local/config.json",
              sha256: sha256Hex(configBytes),
              sizeBytes: configBytes.byteLength,
            },
          ],
        },
      ];

      const payloads = new Map([
        ["https://models.local/kokoro.onnx", weightsBytes],
        ["https://models.local/config.json", configBytes],
      ]);

      const manager = new ModelManager({
        modelsDir: tmpDir,
        manifest: testManifest,
        fetchFn: async (url) => {
          const data = payloads.get(String(url));
          if (!data) {
            return new Response("Not Found", { status: 404 });
          }
          return new Response(data, { status: 200 });
        },
      });

      const beforeList = await manager.listModels();
      assert.equal(beforeList[0]?.installed, false);
      assert.equal(beforeList[0]?.verified, false);

      const pulled = await manager.pullModels(["test-kokoro-pack"]);
      assert.deepEqual(pulled.pulledPacks, ["test-kokoro-pack"]);
      assert.equal(pulled.downloadedBytes, weightsBytes.byteLength + configBytes.byteLength);

      const verified = await manager.verifyModels(["test-kokoro-pack"]);
      assert.equal(verified.valid, true);

      const afterList = await manager.listModels();
      assert.equal(afterList[0]?.installed, true);
      assert.equal(afterList[0]?.verified, true);

      // Corrupt a file and confirm SHA-256 verification catches it
      await writeFile(join(tmpDir, "test-kokoro-pack", "config.json"), "tampered");
      const tampered = await manager.verifyModels(["test-kokoro-pack"]);
      assert.equal(tampered.valid, false);
      assert.equal(tampered.packs[0]?.files[1]?.sha256Matches, false);

      const cleaned = await manager.cleanModels(["test-kokoro-pack"]);
      assert.deepEqual(cleaned.removedPacks, ["test-kokoro-pack"]);
      assert.ok(cleaned.reclaimedBytes > 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("registers only local CPU ONNX providers by default and supports offline fallback + native bridge", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "astrake-ai-reg-"));
    try {
      const registry = createDefaultAiRegistry({ modelsDir: tmpDir });
      const listed = registry.listProviders();
      assert.deepEqual(listed.tts, ["local-kokoro-onnx"]);
      assert.deepEqual(listed.asr, ["local-moonshine-onnx"]);
      assert.deepEqual(listed.translators, []);

      const tts = registry.getTts();
      assert.equal(tts.isLocal, true);
      const wavOutPath = join(tmpDir, "narration.wav");
      const synth = await tts.synthesize({
        text: "Click New Project to launch your workspace.",
        locale: "en-US",
        outputPath: wavOutPath,
      });

      assert.equal(synth.backend, "offline-fallback");
      assert.equal(String.fromCharCode(...synth.audio.wavBytes.slice(0, 4)), "RIFF");
      assert.ok(synth.audio.durationMs > 300);
      assert.equal(synth.wordTimings.length, 7);

      const asr = registry.getAsr();
      assert.equal(asr.isLocal, true);
      const aligned = await asr.alignWords({
        audioPath: wavOutPath,
        referenceText: "Click New Project to launch your workspace.",
        locale: "en-US",
      });
      assert.equal(aligned.length, 7);
      assert.ok((aligned[0]?.startMs ?? -1) >= 0);

      // Verify custom native bridge hook takes precedence when supplied
      const nativeRegistry = createDefaultAiRegistry({
        modelsDir: tmpDir,
        nativeBridge: {
          async synthesizeTts() {
            return {
              wavBytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
              sampleRateHz: 24000,
              channels: 1,
              durationMs: 900,
              wordTimings: [{ word: "Hello", startMs: 0, endMs: 900, confidence: 0.99 }],
            };
          },
        },
      });
      const nativeRes = await nativeRegistry.getTts().synthesize({
        text: "Hello",
        locale: "en-US",
      });
      assert.equal(nativeRes.backend, "native-onnx");
      assert.equal(nativeRes.audio.durationMs, 900);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves multilingual scripts, external locale JSON files, and SaaS glossary overrides", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "astrake-ai-script-"));
    try {
      const dePath = join(tmpDir, "de-DE.json");
      await writeFile(
        dePath,
        JSON.stringify({
          cues: {
            "cue-1": "Klicken Sie im Workspace auf Neues Projekt in Astrake Recorder.",
          },
          glossary: [
            {
              term: "Workspace",
              byLocale: { "de-DE": "Arbeitsbereich" },
            },
          ],
        }),
        "utf8",
      );

      const loaded = await loadLocaleFile(dePath);
      const fromDir = await loadLocaleFromDir(tmpDir, "de-DE");
      assert.ok(fromDir);
      assert.equal(loaded.cues["cue-1"], fromDir.cues["cue-1"]);

      const glossary = [
        ...loaded.glossary,
        { term: "Astrake Recorder", replacement: "Astrake Studio", caseSensitive: true },
      ];

      assert.equal(
        applyGlossaryOverrides("Open Astrake Recorder Workspace now.", "de-DE", glossary),
        "Open Astrake Studio Arbeitsbereich now.",
      );

      const cues = await resolveLocalizedCues({
        cues: [
          {
            id: "cue-1",
            timestampMs: 0,
            endTimestampMs: 1400,
            narrate: {
              "en-US": "Click New Project in Astrake Recorder.",
              "es-ES": "Haz clic en Nuevo Proyecto en Astrake Recorder.",
            },
            actionEventId: "act-1",
          },
          {
            id: "cue-2",
            timestampMs: 1400,
            endTimestampMs: 2600,
            narrate: "Save your workflow.",
          },
        ],
        targetLocale: "de-DE",
        localeOverrides: loaded.cues,
        glossary,
        translator: {
          id: "mock-local-translator",
          name: "Mock Translator",
          isLocal: true,
          async translate(req) {
            return {
              providerId: "mock-local-translator",
              text: `[de] ${req.text}`,
              sourceLocale: req.sourceLocale,
              targetLocale: req.targetLocale,
            };
          },
        },
      });

      assert.equal(cues.length, 2);
      assert.equal(
        cues[0]?.text,
        "Klicken Sie im Arbeitsbereich auf Neues Projekt in Astrake Studio.",
      );
      assert.equal(cues[1]?.text, "[de] Save your workflow.");
      for (const cue of cues) {
        FSceneNarrationCueSchema.parse(cue);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits SRT, VTT, word-timings JSON, and Brand Kit karaoke/pill caption tracks", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "astrake-ai-caps-"));
    try {
      const words = [
        { word: "Click", startMs: 0, endMs: 300, confidence: 0.98 },
        { word: "New", startMs: 320, endMs: 600, confidence: 0.97 },
        { word: "Project", startMs: 620, endMs: 1050, confidence: 0.99 },
        { word: "to", startMs: 1080, endMs: 1220, confidence: 0.95 },
        { word: "begin.", startMs: 1240, endMs: 1750, confidence: 0.99 },
      ];
      const segments = buildCaptionSegmentsFromWordTimings(words, { maxWordsPerSegment: 5 });
      assert.equal(segments.length, 1);
      FSceneCaptionSegmentSchema.parse(segments[0]);

      const srt = emitSrt(segments);
      assert.ok(srt.includes("00:00:00,000 --> 00:00:01,750"));
      assert.ok(srt.includes("Click New Project to begin."));

      const vtt = emitVtt(segments);
      assert.ok(vtt.startsWith("WEBVTT\n\n00:00:00.000 --> 00:00:01.750"));

      const jsonRaw = emitWordTimingsJson(segments, "en-US");
      const parsedJson = JSON.parse(jsonRaw);
      assert.equal(parsedJson.locale, "en-US");
      assert.equal(parsedJson.segments[0].words.length, 5);

      const brandCues = buildBrandKitCaptionTrack(
        segments,
        {
          ...DEFAULT_BRAND_KIT,
          captions: {
            ...DEFAULT_BRAND_KIT.captions,
            style: "karaoke",
            maxLines: 2,
          },
        },
        { maxCharsPerLine: 18 },
      );
      assert.equal(brandCues.length, 1);
      assert.equal(brandCues[0]?.style.style, "karaoke");
      assert.equal(brandCues[0]?.lines.length, 2);
      assert.equal(brandCues[0]?.words[0]?.lineIndex, 0);
      assert.equal(brandCues[0]?.words[4]?.lineIndex, 1);

      const track = await writeCaptionArtifacts(tmpDir, "en-US", segments);
      assert.equal(track.locale, "en-US");
      assert.equal(track.srtPath, "captions/captions-en-US.srt");
      assert.equal(track.vttPath, "captions/captions-en-US.vtt");
      assert.equal(track.jsonPath, "captions/captions-en-US.json");

      const registry = new AiProviderRegistry();
      assert.throws(() => registry.getTts());
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates TTS locales cleanly, exposes 55 Kokoro voices, and pulls individual voices", async () => {
    assert.equal(KOKORO_VOICE_IDS.length, 55);
    assert.equal(KOKORO_STARTER_VOICES.length, 6);

    const kokoro = new LocalKokoroTtsProvider();
    assert.equal(validateTtsLocale(kokoro, "en-US").supported, true);
    assert.throws(() => validateTtsLocale(kokoro, "en-IN"), /does not support locale "en-IN"/i);
    assert.equal(validateTtsLocale(kokoro, "en-IN", { allowFallback: true }).supported, false);

    const gemini = new GeminiTtsProvider({ apiKey: "test-key" });
    assert.equal(validateTtsLocale(gemini, "en-IN").supported, true);

    const tmpDir = await mkdtemp(join(tmpdir(), "astrake-ai-voice-pull-"));
    try {
      const fakeVoiceBytes = new Uint8Array(2048);
      fakeVoiceBytes.fill(7);
      const manager = new ModelManager({
        modelsDir: tmpDir,
        fetchFn: async (url) => {
          if (String(url).endsWith("/am_adam.bin")) {
            return new Response(fakeVoiceBytes, { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        },
      });
      const firstPull = await manager.pullKokoroVoice("am_adam");
      assert.equal(firstPull.cached, false);
      assert.equal(firstPull.downloadedBytes, 2048);

      const secondPull = await manager.pullKokoroVoice("am_adam");
      assert.equal(secondPull.cached, true);
      assert.equal(secondPull.downloadedBytes, 0);

      await assert.rejects(
        () => manager.pullKokoroVoice("non_existent_voice"),
        /Unknown Kokoro voice/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports indic-rasa-13 offline manifest, EdgeTtsProvider (with mock WS), query params, and custom TtsProvider registration", async () => {
    const indicPack = CURATED_MODEL_MANIFEST.find((m) => m.id === "indic-rasa-13");
    assert.ok(indicPack, "expected indic-rasa-13 in CURATED_MODEL_MANIFEST");
    assert.equal(indicPack.license, "CC-BY-4.0");
    assert.ok(INDIC_RASA_SUPPORTED_LOCALES.includes("bn-IN"));
    assert.ok(INDIC_RASA_SUPPORTED_LOCALES.includes("hi-IN"));
    assert.ok(INDIC_RASA_SUPPORTED_LOCALES.includes("ta-IN"));

    const parsedSpec = parseTtsProviderSpec("edge:en-IN-PrabhatNeural?rate=+8%&pitch=+7Hz");
    assert.equal(parsedSpec.head, "edge");
    assert.equal(parsedSpec.voice, "en-IN-PrabhatNeural");
    assert.deepEqual(parsedSpec.params, { rate: "+8%", pitch: "+7Hz" });

    const edgeResolved = resolveTtsProvider("edge:bn-IN-BashkarNeural?rate=+5%");
    assert.equal(edgeResolved.kind, "edge");
    assert.equal(edgeResolved.voice, "bn-IN-BashkarNeural");
    assert.equal(edgeResolved.params.rate, "+5%");
    assert.equal(validateTtsLocale(edgeResolved.provider, "bn-IN").supported, true);

    const indicResolved = resolveTtsProvider("indic:12?emotion=4");
    assert.equal(indicResolved.kind, "indic");
    assert.equal(indicResolved.voice, "12");
    assert.equal(validateTtsLocale(indicResolved.provider, "bn-IN").supported, true);
    assert.ok(indicResolved.provider instanceof LocalIndicRasaTtsProvider);

    // Custom provider factory via scoped option & global registry
    const makeFakeWav = (durMs = 500) => {
      const sr = 24000;
      const samples = Math.round((durMs / 1000) * sr);
      const buf = new ArrayBuffer(44 + samples * 2);
      const view = new DataView(buf);
      const bytes = new Uint8Array(buf);
      bytes.set([0x52, 0x49, 0x46, 0x46], 0);
      view.setUint32(4, 36 + samples * 2, true);
      bytes.set([0x57, 0x41, 0x56, 0x45], 8);
      bytes.set([0x66, 0x6d, 0x74, 0x20], 12);
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sr, true);
      view.setUint32(28, sr * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      bytes.set([0x64, 0x61, 0x74, 0x61], 36);
      view.setUint32(40, samples * 2, true);
      return bytes;
    };

    const customProvider = {
      id: "sarvam-mock",
      name: "Sarvam Mock",
      isLocal: false,
      supportedLocales: ["bn-IN", "hi-IN"],
      async synthesize(req) {
        const wavBytes = makeFakeWav(400);
        return {
          providerId: "sarvam-mock",
          locale: req.locale,
          voice: req.voice ?? "default",
          audio: { wavBytes, sampleRateHz: 24000, channels: 1, durationMs: 400 },
          wordTimings: estimateWordTimings(req.text, 400),
          backend: "cloud",
        };
      },
    };
    registerTtsProvider("sarvam", customProvider);
    try {
      const fromReg = resolveTtsProvider("sarvam:anushka?pace=1.1");
      assert.equal(fromReg.kind, "custom");
      assert.equal(fromReg.voice, "anushka");
      assert.equal(fromReg.params.pace, "1.1");
      assert.equal(fromReg.provider, customProvider);
    } finally {
      unregisterTtsProvider("sarvam");
    }

    // Sec-MS-GEC token format + EdgeTtsProvider end-to-end with mock WebSocket + WordBoundary
    const token = generateEdgeSecMsGecToken(1_700_000_000_000);
    assert.match(token, /^[0-9A-F]{64}$/);

    const sentFrames = [];
    const edgeMock = new EdgeTtsProvider({
      wsFactory: () => {
        const emitter = new EventEmitter();
        setTimeout(() => emitter.emit("open"), 5);
        return {
          on(ev, fn) {
            emitter.on(ev, fn);
          },
          send(data) {
            sentFrames.push(String(data));
            if (String(data).includes("Path:ssml")) {
              const metaBody = JSON.stringify({
                Metadata: [
                  {
                    Type: "WordBoundary",
                    Data: { Offset: 0, Duration: 2_500_000, text: { Text: "Thik" } },
                  },
                  {
                    Type: "WordBoundary",
                    Data: { Offset: 2_600_000, Duration: 2_400_000, text: { Text: "ache" } },
                  },
                ],
              });
              emitter.emit(
                "message",
                `X-RequestId:1\r\nContent-Type:application/json\r\nPath:audio.metadata\r\n\r\n${metaBody}`,
                false,
              );
              const hdr = Buffer.from("Path:audio\r\nContent-Type:audio/mpeg\r\n", "utf8");
              const frame = Buffer.alloc(2 + hdr.length + 16);
              frame.writeUInt16BE(hdr.length, 0);
              hdr.copy(frame, 2);
              emitter.emit("message", frame, true);
              emitter.emit("message", "X-RequestId:1\r\nPath:turn.end\r\n\r\n{}", false);
            }
          },
          close() {},
        };
      },
      decodeAudioToWav: async () => makeFakeWav(500),
    });

    const edgeOut = await edgeMock.synthesize({
      text: "ঠিক আছে।",
      locale: "bn-IN",
      voice: "bn-IN-BashkarNeural",
      params: { rate: "+8%", pitch: "+7Hz" },
    });
    assert.equal(edgeOut.backend, "cloud");
    assert.equal(edgeOut.audio.durationMs, 500);
    assert.equal(edgeOut.wordTimings.length, 2);
    assert.ok(sentFrames.some((f) => f.includes("rate='+8%'") && f.includes("pitch='+7Hz'")));
  });
});
