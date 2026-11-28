import { PRODUCT_VERSION } from "@astrake/recorder-shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type DoctorReport, collectDoctorReport } from "./doctor.js";
import {
  type NarrateSceneOptions,
  type NarrateSceneResult,
  narrateSceneBundle,
} from "./narrate.js";
import { McpRecordingSessionManager } from "./session-manager.js";
import { registerRecorderMcpTools } from "./tools.js";

export const MCP_VERSION = PRODUCT_VERSION;

export { collectDoctorReport, type DoctorReport };
export { narrateSceneBundle, type NarrateSceneOptions, type NarrateSceneResult };
export { McpRecordingSessionManager };
export { registerRecorderMcpTools };

export interface CreatedMcpServer {
  server: McpServer;
  sessionManager: McpRecordingSessionManager;
  close: () => Promise<void>;
}

/**
 * Instantiates the `@astrake/recorder-mcp` server with all legacy and modern tools registered.
 */
export function createMcpServer(): CreatedMcpServer {
  const server = new McpServer({
    name: "astrake-recorder",
    version: PRODUCT_VERSION,
  });
  const sessionManager = new McpRecordingSessionManager();
  registerRecorderMcpTools(server, sessionManager);

  return {
    server,
    sessionManager,
    async close() {
      await sessionManager.closeAll();
      await server.close();
    },
  };
}

/**
 * Starts the `astrake-recorder` MCP server over stdio transport.
 */
export async function startMcpStdioServer(): Promise<CreatedMcpServer> {
  const instance = createMcpServer();
  const transport = new StdioServerTransport();
  await instance.server.connect(transport);
  return instance;
}
