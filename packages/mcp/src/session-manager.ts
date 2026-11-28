import {
  type BrowserWorkerClient,
  type StartWebRecordingOptions,
  type StartWebRecordingResult,
  type StopWebRecordingResult,
  type WebRecorderAction,
  createBrowserWorkerClient,
  interactWithPage,
  startRecording,
  stopRecording,
} from "@astrake/recorder-capture-web";

interface TrackedSession {
  mode: "direct" | "worker";
  bundleDir: string;
  workerClient?: BrowserWorkerClient;
}

function shouldUseNodeBrowserWorker(): boolean {
  const versions = process.versions as Record<string, string | undefined>;
  return typeof versions.bun === "string" && process.platform === "win32";
}

/**
 * Manages live `.fscene` web recording sessions, isolating Playwright inside a
 * Node worker subprocess when running under Bun on Windows.
 */
export class McpRecordingSessionManager {
  private readonly sessions = new Map<string, TrackedSession>();

  async start(
    options: Omit<StartWebRecordingOptions, "browser">,
  ): Promise<StartWebRecordingResult> {
    if (shouldUseNodeBrowserWorker()) {
      const workerClient = await createBrowserWorkerClient({
        headless: options.headless,
        deviceScaleFactor: options.preset === "mobile" ? 2 : 1,
      });
      try {
        const started = await workerClient.startRecording(options);
        this.sessions.set(started.sessionId, {
          mode: "worker",
          bundleDir: started.bundleDir,
          workerClient,
        });
        return started;
      } catch (err) {
        await workerClient.close().catch(() => {});
        throw err;
      }
    }

    const started = await startRecording(options);
    this.sessions.set(started.sessionId, {
      mode: "direct",
      bundleDir: started.bundleDir,
    });
    return started;
  }

  async interact(sessionId: string, actions: WebRecorderAction[]): Promise<string[]> {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) {
      throw new Error(`No active recording session with ID: ${sessionId}`);
    }
    if (tracked.mode === "worker" && tracked.workerClient) {
      return tracked.workerClient.interact(sessionId, actions);
    }
    return interactWithPage(sessionId, actions);
  }

  async stop(sessionId: string): Promise<StopWebRecordingResult> {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) {
      throw new Error(`No active recording session with ID: ${sessionId}`);
    }
    this.sessions.delete(sessionId);

    if (tracked.mode === "worker" && tracked.workerClient) {
      try {
        return await tracked.workerClient.stopRecording(sessionId);
      } finally {
        await tracked.workerClient.close().catch(() => {});
      }
    }

    return stopRecording(sessionId);
  }

  async closeAll(): Promise<void> {
    const entries = [...this.sessions.entries()];
    this.sessions.clear();
    for (const [sessionId, tracked] of entries) {
      if (tracked.mode === "worker" && tracked.workerClient) {
        await tracked.workerClient.stopRecording(sessionId).catch(() => {});
        await tracked.workerClient.close().catch(() => {});
      } else {
        await stopRecording(sessionId).catch(() => {});
      }
    }
  }
}
