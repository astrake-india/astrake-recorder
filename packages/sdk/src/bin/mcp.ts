#!/usr/bin/env node

import { startMcpStdioServer } from "@astrake/recorder-mcp";

async function main(): Promise<void> {
  const running = await startMcpStdioServer();

  const shutdown = async () => {
    await running.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
