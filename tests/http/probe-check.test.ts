import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerApiSearch } from "../../src/tools/api-search.js";
import { SearchEngine } from "../../src/index/search-engine.js";
import { hasClassRecord } from "./probe-check.js";

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
const ask = async (engine: SearchEngine, query: string) => {
  let h!: Handler;
  registerApiSearch({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, engine);
  return (await h({ query, type: "class", source: "all", limit: 10, format: "detailed" })).content[0].text;
};

describe("the latency probe accepts a class record and nothing else", () => {
  it("the real record of a class passes", async () => {
    expect(hasClassRecord(await ask(new SearchEngine(join(__dirname, "..", "..", "data")), "IEntity"), "IEntity")).toBe(true);
  });

  it("the no-match reply, which repeats the name, fails", async () => {
    const empty = mkdtempSync(join(tmpdir(), "emcp-probe-empty-"));
    try {
      const text = await ask(new SearchEngine(empty), "IEntity");
      expect(text).toBe('No classes found matching "IEntity".');
      expect(hasClassRecord(text, "IEntity")).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("a mention inside another record fails", () => {
    expect(hasClassRecord("## IEntityProxy\nInherits from: IEntity", "IEntity")).toBe(false);
  });
});
