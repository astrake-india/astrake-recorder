import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  TelemetryCollector,
  type WebRecorderDiagnostics,
  buildDiagnosticError,
  createCdpFrameRecorder,
} from "@astrake/recorder-capture-web";
import {
  type A11yNodeInfo,
  type DomRect,
  FSCENE_SCHEMA_VERSION,
  type FSceneActionType,
  type FSceneMouseButton,
  type FScenePointerState,
  PRODUCT_VERSION,
  parseFSceneManifest,
} from "@astrake/recorder-shared";
import type { ConsoleMessage, Page, Response } from "playwright";
import type {
  StudioCaptureResult,
  StudioCaptureSession,
  WithStudioCaptureOptions,
} from "./types.js";

interface BrowserTelemetryPayload {
  kind: "pointer" | "click" | "dblclick" | "contextmenu" | "input" | "keydown" | "scroll";
  x?: number;
  y?: number;
  state?: FScenePointerState;
  button?: FSceneMouseButton;
  selector?: string;
  label?: string;
  value?: string;
  key?: string;
  code?: string;
  masked?: boolean;
  rect?: DomRect;
  a11y?: A11yNodeInfo;
}

const BROWSER_TELEMETRY_HOOK_SCRIPT = (bindingName: string) => {
  const win = window as unknown as Record<string, unknown>;
  if (win.__astrakeStudioHookInstalled) return;
  win.__astrakeStudioHookInstalled = true;

  const emit = (payload: unknown) => {
    const fn = win[bindingName];
    if (typeof fn === "function") {
      try {
        (fn as (p: unknown) => void)(payload);
      } catch {
        // Ignore teardown races
      }
    }
  };

  const describeElement = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return {};
    const htmlEl = target as HTMLElement;
    const tag = target.tagName.toLowerCase();
    const id = target.id ? `#${target.id}` : "";
    const dataTestId = target.getAttribute("data-testid");
    const selector = id || (dataTestId ? `[data-testid="${dataTestId}"]` : tag);
    const rectRaw = target.getBoundingClientRect();
    const rect =
      rectRaw.width > 0 || rectRaw.height > 0
        ? {
            x: Math.round(rectRaw.x * 100) / 100,
            y: Math.round(rectRaw.y * 100) / 100,
            width: Math.round(rectRaw.width * 100) / 100,
            height: Math.round(rectRaw.height * 100) / 100,
          }
        : undefined;

    const ariaLabel = target.getAttribute("aria-label")?.trim();
    let labelText: string | undefined;
    if (target.id) {
      const labelEl = document.querySelector(`label[for="${CSS.escape(target.id)}"]`);
      labelText = labelEl?.textContent?.trim() || undefined;
    }
    const textContent = htmlEl.innerText?.trim() || target.textContent?.trim() || undefined;
    const name = ariaLabel || labelText || textContent?.slice(0, 80);
    const inputEl = target as HTMLInputElement;
    const isPassword = inputEl.type === "password";

    return {
      selector,
      label: name,
      masked: isPassword,
      rect,
      a11y: {
        role: target.getAttribute("role") || tag,
        name,
        label: labelText || ariaLabel,
      },
    };
  };

  const mapButton = (btn: number): "left" | "right" | "middle" =>
    btn === 2 ? "right" : btn === 1 ? "middle" : "left";

  let lastMoveAt = 0;
  document.addEventListener(
    "pointermove",
    (e) => {
      const now = performance.now();
      if (now - lastMoveAt < 14) return;
      lastMoveAt = now;
      emit({
        kind: "pointer",
        x: e.clientX,
        y: e.clientY,
        state: e.buttons > 0 ? "drag" : "move",
        button: e.buttons > 0 ? "left" : "none",
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "mousedown",
    (e) => {
      const info = describeElement(e.target);
      emit({
        kind: "pointer",
        x: e.clientX,
        y: e.clientY,
        state: "down",
        button: mapButton(e.button),
        rect: info.rect,
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "mouseup",
    (e) => {
      emit({
        kind: "pointer",
        x: e.clientX,
        y: e.clientY,
        state: "up",
        button: "none",
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "click",
    (e) => {
      const info = describeElement(e.target);
      emit({
        kind: "click",
        x: e.clientX,
        y: e.clientY,
        button: mapButton(e.button),
        ...info,
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "dblclick",
    (e) => {
      const info = describeElement(e.target);
      emit({
        kind: "dblclick",
        x: e.clientX,
        y: e.clientY,
        ...info,
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "contextmenu",
    (e) => {
      const info = describeElement(e.target);
      emit({
        kind: "contextmenu",
        x: e.clientX,
        y: e.clientY,
        ...info,
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "input",
    (e) => {
      const target = e.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
      const info = describeElement(target);
      const rawVal = target && "value" in target ? String(target.value ?? "") : undefined;
      emit({
        kind: "input",
        value: info.masked ? "***" : rawVal,
        ...info,
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "keydown",
    (e) => {
      const info = describeElement(e.target);
      emit({
        kind: "keydown",
        key: info.masked && e.key.length === 1 ? "*" : e.key,
        code: e.code,
        ...info,
      });
    },
    { capture: true, passive: true },
  );
};

/**
 * Drop-in Playwright fixture wrapper attaching CDP monotonic frame reordering +
 * 60Hz pointer/DOM/keystroke telemetry directly inside existing `*.spec.ts` suites.
 */
export async function withStudioCapture(
  page: Page,
  opts: WithStudioCaptureOptions,
): Promise<StudioCaptureSession>;
export async function withStudioCapture<T>(
  page: Page,
  opts: WithStudioCaptureOptions,
  fn: (studio: StudioCaptureSession) => Promise<T>,
): Promise<{ result: T; capture: StudioCaptureResult }>;
export async function withStudioCapture<T = void>(
  page: Page,
  opts: WithStudioCaptureOptions,
  fn?: (studio: StudioCaptureSession) => Promise<T>,
): Promise<StudioCaptureSession | { result: T; capture: StudioCaptureResult }> {
  const sessionId =
    opts.sessionId ?? `studio_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const folderName = opts.filename
    ? path.basename(opts.filename, path.extname(opts.filename))
    : sessionId;
  const bundleDir = path.resolve(opts.bundleDir ?? path.join(opts.outputDir, folderName));
  await fs.mkdir(bundleDir, { recursive: true });

  const vpSize = page.viewportSize() ?? opts.fallbackViewport ?? { width: 1280, height: 720 };
  const viewport = {
    width: vpSize.width,
    height: vpSize.height,
    deviceScaleFactor: opts.fallbackViewport?.deviceScaleFactor ?? 1,
  };
  const fps = opts.fps ?? 60;
  const strict = opts.strict ?? false;
  const allowedConsoleErrors = opts.allowedConsoleErrors ?? [];
  const allowedHttpErrors = opts.allowedHttpErrors ?? [];

  const diagnostics: WebRecorderDiagnostics = {
    pageErrors: [],
    consoleErrors: [],
    httpErrors: [],
  };

  const telemetry = new TelemetryCollector();
  const bindingName = `__astrakeTelemetry_${sessionId.replace(/[^a-zA-Z0-9_]/g, "_")}`;

  let startedAtWallMs = Date.now();
  let stopped = false;

  const onPageError = (err: Error): void => {
    diagnostics.pageErrors.push(err?.message || String(err));
  };
  const onConsole = (msg: ConsoleMessage): void => {
    if (msg.type() !== "error") return;
    const text = msg.text() || "";
    if (allowedConsoleErrors.some((pat) => text.includes(pat))) return;
    diagnostics.consoleErrors.push(text);
  };
  const onResponse = (res: Response): void => {
    try {
      const status = res.status();
      if (status < 400) return;
      const resUrl = res.url();
      const pageUrl = page.url();
      if (pageUrl && pageUrl !== "about:blank") {
        const resOrigin = new URL(resUrl).origin;
        const pageOrigin = new URL(pageUrl).origin;
        if (resOrigin !== pageOrigin) return;
      }
      if (
        allowedHttpErrors.some((pat) => resUrl.includes(pat) || `${status}:${resUrl}`.includes(pat))
      ) {
        return;
      }
      const parsed = new URL(resUrl);
      diagnostics.httpErrors.push(`${status} ${res.request().method()} ${parsed.pathname}`);
    } catch {
      // Ignore invalid URLs
    }
  };
  const onFrameNavigated = (frame: ReturnType<Page["mainFrame"]>): void => {
    if (stopped || frame !== page.mainFrame()) return;
    const navUrl = frame.url();
    if (!navUrl || navUrl === "about:blank") return;
    telemetry.recordAction({
      timestampMs: Math.max(0, Date.now() - startedAtWallMs),
      type: "navigate",
      url: navUrl,
      label: `Navigate to ${navUrl}`,
    });
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);
  page.on("framenavigated", onFrameNavigated);

  await page
    .exposeFunction(bindingName, (payload: BrowserTelemetryPayload) => {
      if (stopped || !payload) return;
      const ts = Math.max(0, Date.now() - startedAtWallMs);

      if (payload.kind === "pointer") {
        if (typeof payload.x === "number" && typeof payload.y === "number") {
          telemetry.updatePointer(
            payload.x,
            payload.y,
            payload.state ?? "move",
            payload.button ?? "none",
            payload.rect,
          );
        }
        return;
      }

      if (payload.rect) {
        telemetry.recordDomSnapshot({
          selector: payload.selector,
          rect: payload.rect,
          a11y: payload.a11y,
        });
      }

      if (payload.kind === "keydown" && payload.key) {
        telemetry.recordKeystroke({
          key: payload.key,
          code: payload.code,
          text: !payload.masked && payload.key.length === 1 ? payload.key : undefined,
          masked: Boolean(payload.masked),
          targetRect: payload.rect,
        });
        return;
      }

      if (payload.kind === "input") {
        telemetry.recordAction({
          timestampMs: ts,
          type: "type",
          selector: payload.selector,
          label: payload.label ? `Enter ${payload.label}` : undefined,
          value: payload.value,
          rect: payload.rect,
          a11y: payload.a11y,
          metadata: payload.masked ? { masked: true } : undefined,
        });
        return;
      }

      if (
        payload.kind === "click" ||
        payload.kind === "dblclick" ||
        payload.kind === "contextmenu"
      ) {
        const actionType: FSceneActionType =
          payload.kind === "dblclick"
            ? "dblclick"
            : payload.kind === "contextmenu" || payload.button === "right"
              ? "rightClick"
              : "click";
        telemetry.recordAction({
          timestampMs: ts,
          type: actionType,
          selector: payload.selector,
          label: payload.label ? `Click ${payload.label}` : undefined,
          rect: payload.rect,
          a11y: payload.a11y,
          metadata:
            typeof payload.x === "number" && typeof payload.y === "number"
              ? { point: { x: payload.x, y: payload.y } }
              : undefined,
        });
      }
    })
    .catch(() => {
      // Ignore if already exposed or mock page lacks exposeFunction
    });

  await page.addInitScript(BROWSER_TELEMETRY_HOOK_SCRIPT, bindingName).catch(() => {});
  await page.evaluate(BROWSER_TELEMETRY_HOOK_SCRIPT, bindingName).catch(() => {});

  const initialUrl = page.url();
  const initialTitle = await page.title().catch(() => undefined);
  const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);

  const cdpRecorder = createCdpFrameRecorder({
    page,
    context: page.context(),
    bundleDir,
    sessionId,
    target: {
      kind: "web",
      title: opts.title ?? (initialTitle || undefined),
      url: initialUrl && initialUrl !== "about:blank" ? initialUrl : undefined,
      platform: os.platform(),
      userAgent,
    },
    viewport,
    nominalFps: fps,
    format: opts.format ?? "webp",
    quality: opts.quality ?? 90,
    maxFramesInFlight: opts.maxFramesInFlight ?? 3,
    holdoutMs: opts.holdoutMs ?? 180,
    writeManifestOnStop: false,
  });

  const recInfo = await cdpRecorder.start();
  startedAtWallMs = recInfo.startedAtWallMs;
  telemetry.start(startedAtWallMs, {
    x: Math.round(viewport.width * 0.5),
    y: Math.round(viewport.height * 0.35),
  });

  const cleanupListeners = (): void => {
    page.off("pageerror", onPageError);
    page.off("console", onConsole);
    page.off("response", onResponse);
    page.off("framenavigated", onFrameNavigated);
  };

  const session: StudioCaptureSession = {
    sessionId,
    bundleDir,
    page,

    markChapter(label: string) {
      return telemetry.recordAction({
        timestampMs: Math.max(0, Date.now() - startedAtWallMs),
        type: "chapter",
        label,
      });
    },

    recordAction(event) {
      return telemetry.recordAction({
        timestampMs: Math.max(0, Date.now() - startedAtWallMs),
        ...event,
      });
    },

    async stop(): Promise<StudioCaptureResult> {
      if (stopped) {
        throw new Error(`Studio capture session "${sessionId}" is already stopped`);
      }
      stopped = true;
      cleanupListeners();
      telemetry.stop();
      const rec = await cdpRecorder.stop();

      if (strict) {
        const msg = buildDiagnosticError(diagnostics);
        if (msg) {
          throw new Error(`Strict accuracy gate failed during studio capture:\n${msg}`);
        }
      }

      const finalUrl = page.url();
      const finalTitle = await page.title().catch(() => undefined);
      const timeline = telemetry.buildTimeline();
      const manifest = parseFSceneManifest({
        schemaVersion: FSCENE_SCHEMA_VERSION,
        producerVersion: PRODUCT_VERSION,
        sessionId,
        createdAt: new Date().toISOString(),
        target: {
          kind: "web",
          title: opts.title ?? (finalTitle || initialTitle || undefined),
          url:
            finalUrl && finalUrl !== "about:blank"
              ? finalUrl
              : initialUrl && initialUrl !== "about:blank"
                ? initialUrl
                : undefined,
          platform: os.platform(),
          userAgent,
        },
        viewport,
        durationMs: Math.max(0, Math.round(rec.durationMs)),
        nominalFps: fps,
        frames: rec.frames,
        tracks: {
          timeline: "timeline.json",
          audio: [],
          captions: [],
        },
        captureStats: rec.stats,
      });

      const manifestPath = path.join(bundleDir, "manifest.json");
      const timelinePath = path.join(bundleDir, "timeline.json");
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      await fs.writeFile(timelinePath, JSON.stringify(timeline, null, 2));

      return {
        sessionId,
        bundleDir,
        manifestPath,
        timelinePath,
        manifest,
        timeline,
        diagnostics,
        captureStats: rec.stats,
      };
    },

    async abort(): Promise<void> {
      if (stopped) return;
      stopped = true;
      cleanupListeners();
      telemetry.stop();
      await cdpRecorder.abort().catch(() => {});
    },
  };

  if (fn) {
    try {
      const result = await fn(session);
      const capture = await session.stop();
      return { result, capture };
    } catch (err) {
      await session.abort();
      throw err;
    }
  }

  return session;
}
