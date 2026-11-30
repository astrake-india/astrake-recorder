#!/usr/bin/env node

/**
 * Persistent Playwright browser-worker process speaking line-delimited JSON-RPC over stdin/stdout.
 * Keeps one Chromium instance per deviceScaleFactor alive across sequential workflows,
 * isolating Playwright's Node child-process pipes cleanly from Bun orchestrators on Windows.
 */
import readline from "node:readline";
import type { Browser } from "playwright";
import {
  type StartWebRecordingOptions,
  type WebRecorderAction,
  interactWithPage,
  launchRecorderBrowser,
  startRecording,
  stopRecording,
} from "../recorder.js";

const browsers = new Map<string, Browser>();

async function getBrowser(
  dpr = 1,
  headless = process.env.HEADLESS !== "false",
  captureAudio = false,
): Promise<Browser> {
  const dprVal = Number(dpr) > 1 ? Number(dpr) : 1;
  const key = `${dprVal}:${captureAudio ? 1 : 0}`;
  let browser = browsers.get(key);
  if (!browser || !browser.isConnected()) {
    browser = await launchRecorderBrowser({
      headless,
      deviceScaleFactor: dprVal,
      captureAudio,
    });
    browsers.set(key, browser);
  }
  return browser;
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Number.POSITIVE_INFINITY,
});

function reply(id: number | null, result: unknown = null, error: unknown = null): void {
  const errObj = error
    ? {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }
    : null;
  const payload = errObj ? { id, ok: false, error: errObj } : { id, ok: true, result };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

let queue: Promise<void> = Promise.resolve();

interface RpcRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let req: RpcRequest;
    try {
      req = JSON.parse(trimmed) as RpcRequest;
    } catch (err) {
      reply(null, null, err);
      return;
    }

    const { id, method, params = {} } = req;
    try {
      if (method === "init") {
        const dpr = Number(params.deviceScaleFactor ?? 1) || 1;
        const headless =
          typeof params.headless === "boolean" ? params.headless : process.env.HEADLESS !== "false";
        const browser = await getBrowser(dpr, headless);
        reply(id, { version: browser.version(), deviceScaleFactor: dpr });
        return;
      }

      if (method === "startRecording") {
        const startParams = params as unknown as StartWebRecordingOptions;
        const dpr = String(startParams.preset || "desktop").toLowerCase() === "mobile" ? 2 : 1;
        const headless =
          typeof startParams.headless === "boolean"
            ? startParams.headless
            : process.env.HEADLESS !== "false";
        const browser = await getBrowser(dpr, headless, Boolean(startParams.captureAudio));
        const res = await startRecording({ ...startParams, browser });
        reply(id, res);
        return;
      }

      if (method === "interact") {
        const sessionId = String(params.sessionId ?? "");
        const actions = (
          Array.isArray(params.actions) ? params.actions : []
        ) as WebRecorderAction[];
        const res = await interactWithPage(sessionId, actions);
        reply(id, res);
        return;
      }

      if (method === "stopRecording") {
        const sessionId = String(params.sessionId ?? "");
        const res = await stopRecording(sessionId);
        reply(id, res);
        return;
      }

      if (method === "shutdown") {
        for (const browser of browsers.values()) {
          await browser.close().catch(() => {});
        }
        browsers.clear();
        reply(id, { closed: true });
        process.exit(0);
      }

      throw new Error(`Unknown browser-worker method: ${method}`);
    } catch (err) {
      reply(id, null, err);
    }
  });
});

rl.on("close", async () => {
  for (const browser of browsers.values()) {
    await browser.close().catch(() => {});
  }
  browsers.clear();
  process.exit(0);
});
