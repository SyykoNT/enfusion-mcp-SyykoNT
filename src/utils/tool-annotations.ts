import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

const SAFETY = JSON.parse(readFileSync(new URL("../../data/tool-safety.json", import.meta.url), "utf-8")) as {
  classes: Record<string, ToolAnnotations>;
  tools: Record<string, string>;
};

export function annotationsOf(name: string): ToolAnnotations | undefined {
  const cls = Object.hasOwn(SAFETY.tools, name) ? SAFETY.tools[name] : undefined;
  return cls !== undefined && Object.hasOwn(SAFETY.classes, cls) ? SAFETY.classes[cls] : undefined;
}

export function annotateTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: object, cb: unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: object, cb: unknown) =>
    register(name, { ...config, annotations: annotationsOf(name) }, cb);
}
