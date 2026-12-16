#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./server.js";
import { buildInfo, serverVersion } from "./tools/env-check.js";
import { loadConfig, type Config } from "./config.js";
import { holdLogs, logger, releaseLogs } from "./utils/logger.js";
import { serverInstructions } from "./server-instructions.js";
import { startupRefusal } from "./startup-refusal.js";

function createServer(config: Config): McpServer {
  const server = new McpServer({
    name: "enfusion-mcp",
    version: serverVersion(buildInfo),
  }, { instructions: serverInstructions(config) });
  registerTools(server, config);
  return server;
}

const httpPort = process.env.ENFUSION_HTTP_PORT;
if (!httpPort) {
  holdLogs();
  let config: Config | undefined;
  try {
    config = loadConfig();
  } catch {
  }
  releaseLogs(config !== undefined);
  const transport = new StdioServerTransport();
  if (config) {
    if (process.env.ENFUSION_PROFILES_FILE) logger.warn("ENFUSION_PROFILES_FILE is ignored outside HTTP mode (ENFUSION_HTTP_PORT).");
    await createServer(config).connect(transport);
    logger.info("enfusion-mcp server started");
  } else {
    const refusal = startupRefusal();
    transport.onmessage = (m) => {
      if ("method" in m && "id" in m) void transport.send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: refusal } });
    };
    await transport.start();
    logger.error(refusal);
    process.exitCode = 1;
  }
} else {
  holdLogs();
  let refusal: string | undefined;
  try {
    const { startHttpServer } = await import("./http/server.js");
    const { parseHttpPort } = await import("./http/checks.js");
    const { loadProfiles, applyProfile } = await import("./http/profiles.js");
    const port = parseHttpPort(httpPort);
    let profiles: ReturnType<typeof loadProfiles>;
    try {
      profiles = loadProfiles();
      loadConfig();
    } catch {
      refusal = startupRefusal();
    }
    const reload = (): Config => {
      holdLogs();
      try {
        const config = loadConfig();
        releaseLogs(true);
        return config;
      } catch {
        releaseLogs(false);
        throw new Error(startupRefusal());
      }
    };
    const sessionConfig = (name?: string) => (name === undefined ? reload() : applyProfile(reload(), profiles!.get(name)!));
    await startHttpServer({ port, profiles, refusal, createServer: (name) => createServer(sessionConfig(name)) });
    releaseLogs(refusal === undefined);
    if (refusal === undefined) logger.info(`enfusion-mcp HTTP server started on http://127.0.0.1:${port}/mcp${profiles ? "/<profile>" : ""}`);
    else logger.error(refusal);
  } catch (e) {
    releaseLogs(false);
    logger.error(refusal ?? (e as Error).message.replace(/\s*[\r\n]+\s*/g, " "));
    process.exit(1);
  }
}
