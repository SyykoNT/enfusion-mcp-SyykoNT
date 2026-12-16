import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const USAGE: Record<string, Record<string, unknown>> = {
  script_check: { addonName: "<addon folder>" },
  mission_preflight: { world: "<mission world .ent>" },
  mod: { action: "validate", addonName: "<addon folder>" },
};

const isEmpty = (args: unknown) => args === undefined || args === null || (typeof args === "object" && Object.entries(args).every(([k, v]) => v === undefined || k === "full"));

export function noArgUsage(name: string, args: unknown, description = ""): string | undefined {
  if (!Object.hasOwn(USAGE, name) || !isEmpty(args)) return undefined;
  const first = /^.*?[.!?](?=\s|$)/.exec(description.replace(/^Default action: \w+\.\s*/, ""))?.[0] ?? "";
  return `${name} needs arguments: nothing was compiled, launched or scanned. ${first} Example: ${name} ${JSON.stringify(USAGE[name])}`.replace(/\s+Example/, " Example");
}

export function usageOnNoArgs(server: McpServer): void {
  const inner = server.server;
  const tools = (server as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools;
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : (request: { params: { name: string; arguments?: unknown } }, extra: unknown) => {
      const { name, arguments: args } = request.params;
      const text = Object.hasOwn(tools, name) ? noArgUsage(name, args, tools[name].description) : undefined;
      return text === undefined ? handler(request, extra) : { content: [{ type: "text", text }], isError: true };
    })) as typeof inner.setRequestHandler;
}
