import { beforeEach, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { buildStack, metaCache } from "../../src/pak/stack.js";
import { resolveGameDataPath } from "../../src/utils/game-paths.js";
import { registerAssetSearch } from "../../src/tools/asset-search.js";
import { registerGameRead } from "../../src/tools/game-read.js";
import { registerResourceResolve } from "../../src/tools/resource-resolve.js";

vi.mock("../../src/pak/stack.js", () => ({ buildStack: vi.fn(), metaCache: { clear: vi.fn() } }));
vi.mock("../../src/utils/game-paths.js", () => ({ resolveGameDataPath: vi.fn() }));

beforeEach(() => { vi.clearAllMocks(); });

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
function profiledTool(register: (server: McpServer, config: Config) => void) {
  let handler!: Handler;
  register({ registerTool: (_name: string, _definition: unknown, run: Handler) => { handler = run; } } as unknown as McpServer,
    { profile: "test", defaultMod: "Example", gamePath: "unused" } as Config);
  return handler;
}

const refusal = (tool: string) => ({
  type: "text",
  text: `${tool} not available in HTTP profile sessions yet: these reads are not confined to the profile's roots; use a stdio session`,
});

it("refuses game_read before source discovery, once per valid batch item, preserving argument errors", async () => {
  const read = profiledTool(registerGameRead);
  const item = { path: "Example.c" };
  const reads = [item, { ...item, addon: "Example" }];
  const denied = refusal("game_read");
  for (const args of reads) {
    expect(await read(args)).toEqual({ isError: true, content: [denied] });
  }
  expect(await read({ reads })).toEqual({ isError: true, content: [denied, denied] });
  for (const [args, message] of [
    [{}, "Pass path, or reads for several files."],
    [{ ...item, reads }, "Pass path (with offset, limit, addon) or reads, not both; each reads item carries its own offset, limit and addon."],
    [{ reads: [] }, "reads takes 1 to 8 items, got 0."],
    [{ reads: Array(9).fill(item) }, "reads takes 1 to 8 items, got 9."],
  ] as const) {
    expect(await read(args)).toEqual({ isError: true, content: [{ type: "text", text: message }] });
  }
  expect(resolveGameDataPath).not.toHaveBeenCalled();
  expect(buildStack).not.toHaveBeenCalled();
});

it("refuses asset_search with refresh before touching paths or invalidating the cache", async () => {
  const search = profiledTool(registerAssetSearch);
  for (const selector of [{}, { stack: "Example" }, { addons: ["Example"] }]) {
    expect(await search({ query: "Example", type: "any", limit: 20, refresh: true, ...selector }))
      .toEqual({ isError: true, content: [refusal("asset_search")] });
  }
  expect(metaCache.clear).not.toHaveBeenCalled();
  expect(resolveGameDataPath).not.toHaveBeenCalled();
  expect(buildStack).not.toHaveBeenCalled();
});

it("refuses resource_resolve before discovering a default or explicit stack", async () => {
  const resolve = profiledTool(registerResourceResolve);
  const path = "Prefabs/Example.et";
  for (const args of [
    { action: "stack" },
    { action: "effective", path },
    { action: "providers", path, stack: "Example" },
    { action: "diff", path, stack: "Example", againstStack: "Other" },
  ]) {
    expect(await resolve(args)).toEqual({ isError: true, content: [refusal("resource_resolve")] });
  }
  expect(buildStack).not.toHaveBeenCalled();
});
