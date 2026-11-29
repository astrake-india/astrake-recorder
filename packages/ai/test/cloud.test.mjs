import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ElevenLabsTtsProvider,
  GeminiLyriaMusicProvider,
  GeminiTtsProvider,
  OpenAiTtsProvider,
  resolveTtsProvider,
} from "../dist/index.js";

describe("@astrake/recorder-ai cloud audio providers", () => {
  it("errors cleanly when API keys are missing", async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevEleven = process.env.ELEVENLABS_API_KEY;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    Reflect.deleteProperty(process.env, "ELEVENLABS_API_KEY");
    Reflect.deleteProperty(process.env, "OPENAI_API_KEY");

    try {
      await assert.rejects(
        () => new GeminiTtsProvider().synthesize({ text: "hello", locale: "en-US" }),
        /GEMINI_API_KEY/,
      );
      await assert.rejects(
        () => new GeminiLyriaMusicProvider().generate({ prompt: "pulse", durationSec: 5 }),
        /GEMINI_API_KEY/,
      );
      await assert.rejects(
        () => new ElevenLabsTtsProvider().synthesize({ text: "hello", locale: "en-US" }),
        /ELEVENLABS_API_KEY/,
      );
      await assert.rejects(
        () => new OpenAiTtsProvider().synthesize({ text: "hello", locale: "en-US" }),
        /OPENAI_API_KEY/,
      );
    } finally {
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      if (prevEleven !== undefined) process.env.ELEVENLABS_API_KEY = prevEleven;
      if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
    }
  });

  it("wraps PCM payloads into WAV and estimates word timings for mocked providers", async () => {
    const pcm = Buffer.alloc(4800, 1); // 100ms of 24kHz 16-bit mono
    const gemini = new GeminiTtsProvider({
      apiKey: "test-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/L16;rate=24000",
                        data: pcm.toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const gemRes = await gemini.synthesize({
      text: "Launch faster with deterministic video.",
      locale: "en-US",
    });
    assert.equal(gemRes.backend, "cloud");
    assert.equal(gemRes.audio.sampleRateHz, 24000);
    assert.equal(gemRes.audio.wavBytes[0], 0x52); // R
    assert.equal(gemRes.wordTimings.length, 5);

    const eleven = new ElevenLabsTtsProvider({
      apiKey: "el-key",
      fetchImpl: async () => new Response(pcm, { status: 200 }),
    });
    const elRes = await eleven.synthesize({ text: "Crisp product showcase", locale: "en-US" });
    assert.equal(elRes.backend, "cloud");
    assert.equal(elRes.wordTimings.length, 3);

    const lyria = new GeminiLyriaMusicProvider({
      apiKey: "test-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            predictions: [{ bytesBase64Encoded: pcm.toString("base64"), mimeType: "audio/wav" }],
          }),
          { status: 200 },
        ),
    });
    const musRes = await lyria.generate({ prompt: "warm clean pulse", durationSec: 8 });
    assert.equal(musRes.durationMs, 8000);
    assert.equal(musRes.mimeType, "audio/wav");

    const openai = new OpenAiTtsProvider({
      apiKey: "oa-key",
      fetchImpl: async () => new Response(gemRes.audio.wavBytes, { status: 200 }),
    });
    const oaRes = await openai.synthesize({ text: "OpenAI voice test", locale: "en-US" });
    assert.equal(oaRes.backend, "cloud");
    assert.equal(oaRes.wordTimings.length, 3);
  });

  it("resolves TTS provider specs cleanly", () => {
    assert.equal(resolveTtsProvider("none").provider, null);
    assert.equal(resolveTtsProvider("kokoro:af_nova").kind, "kokoro");
    assert.equal(resolveTtsProvider("kokoro:af_nova").voice, "af_nova");
    assert.equal(resolveTtsProvider("gemini:Puck").kind, "gemini");
    assert.equal(resolveTtsProvider("elevenlabs:voice123").kind, "elevenlabs");
    assert.equal(resolveTtsProvider("openai:shimmer").kind, "openai");
  });
});
