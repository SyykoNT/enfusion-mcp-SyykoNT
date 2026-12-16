import { describe, it, expect } from "vitest";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SearchEngine } from "../../src/index/search-engine.js";
import { registerApiSearch } from "../../src/tools/api-search.js";

const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../data");
type Result = { content: { text: string }[]; isError?: boolean };
let handler!: (a: Record<string, unknown>) => Promise<Result>;
registerApiSearch({ registerTool: (_n: string, _d: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer, new SearchEngine(dataDir));
const search = (a: Record<string, unknown>) => handler({ type: "any", source: "all", limit: 10, format: "detailed", ...a });
const text = async (a: Record<string, unknown>) => (await search(a)).content[0].text;

describe("api_search ranking and labels", () => {
  it("shows the inherited methods of the exact class among several matches", async () => {
    const one = await text({ query: "GenericEntity", type: "class", source: "enfusion", limit: 1 });
    expect(one).toContain("GetID");
    for (const type of ["class", "any"]) {
      const many = await text({ query: "GenericEntity", type, source: "enfusion" });
      expect(many, type).toMatch(/## GenericEntity\b(?! \(inexact\))/);
      expect(many, type).toContain("GetID");
    }
  });

  it("refuses an empty query", async () => {
    for (const query of ["", "   "]) {
      const r = await search({ query });
      expect(r.isError, JSON.stringify(query)).toBe(true);
      expect(r.content[0].text).toMatch(/^query is empty/);
    }
  });

  it("says when nothing matches the name exactly, and marks every hit inexact", async () => {
    const t = await text({ query: "GetGame" });
    expect(t.split("\n")[0]).toBe('No exact match for "GetGame"; every hit below only contains or resembles it.');
    expect(t).toContain("## GetGameMaterials (inexact)");
    expect(t).toMatch(/\*\*Method:\*\* Game\.proto external UserSettings GetGameUserSettings \(\) \(inexact\)/);
    const m = await text({ query: "GetGame", type: "method" });
    expect(m.split("\n")[0]).toMatch(/^No exact match for "GetGame"/);
    expect(m).toMatch(/^1\. .*GetGame\w+ \(.*\) \(inexact\)$/m);
  });

  it("puts an exact name first and leaves it unmarked, marking the others", async () => {
    const t = await text({ query: "EntityID", limit: 3 });
    expect(t.startsWith("## EntityID\n")).toBe(true);
    expect(t).toContain("GetLocalIdentityId () (inexact)");
    const m = await text({ query: "GetCLIParam", type: "method" });
    expect(m).toMatch(/^1\. System\.static proto bool GetCLIParam \(string param, out string val\)$/m);
    expect(m).toMatch(/^2\. .*GetCLIParameterValues .* \(inexact\)$/m);
  });

  it("puts an exact property before enums matched through a value, and marks tree secondary hits", async () => {
    const t = await text({ query: "NONE" });
    expect(t.split("\n")[0]).not.toMatch(/^No exact match/);
    expect(t).toMatch(/^\*\*Property:\*\* \w+\.NONE : /);
    const tree = await text({ query: "EntityID", format: "tree", limit: 3 });
    expect(tree).toMatch(/^- BackendApi\.GetLocalIdentityId \(method\) \(inexact\)$/m);
    const cls = await text({ query: "IEntit", type: "class", format: "tree", limit: 3 });
    expect(cls.split("\n")[0]).toMatch(/^No exact match/);
    expect(cls).toMatch(/^Class Hierarchy: \w+ \(inexact\)$/m);
  });

  it("takes Class.Method only for type any or method", async () => {
    const asClass = await text({ query: "System.GetCLIParam", type: "class" });
    expect(asClass).not.toContain("GetCLIParam (string param");
  });

  it("finds a destructor by Class.~Class", async () => {
    expect(await text({ query: "Serializer.~Serializer", type: "method" })).toMatch(/^1\. Serializer\..*~Serializer/m);
  });

  it("finds a class both APIs have in the source asked for", async () => {
    for (const type of ["class", "any"]) {
      expect((await text({ query: "RplComponent", type, source: "enfusion" })).startsWith("## RplComponent\n"), type).toBe(true);
    }
    const tree = await text({ query: "RplComponent", type: "class", source: "enfusion", format: "tree", limit: 1 });
    expect(tree).toMatch(/BaseRplComponent[\s\S]*└── RplComponent/);
    expect(await text({ query: "RplComponent", type: "class", source: "enfusion", limit: 1 })).toContain("IsProxy");
  });

  it("follows the parents of the source asked for when both APIs have the class", async () => {
    for (const source of ["enfusion", "all"]) {
      expect(await text({ query: "RplComponent.IsProxy", type: "method", source }), source).toContain("BaseRplComponent.");
    }
  });

  it("finds Class.Method in the class or its parents, and says when there is none", async () => {
    const own = await text({ query: "SCR_BaseGameMode.OnPlayerKilled" });
    expect(own).toMatch(/^1\. SCR_BaseGameMode\.override void OnPlayerKilled /m);
    expect(own).not.toContain("inexact");
    const inherited = await text({ query: "scr_chimeracharacter.getcharactercontroller" });
    expect(inherited).toMatch(/^1\. SCR_ChimeraCharacter\..*GetCharacterController /m);
    expect(inherited).toMatch(/^2\. ChimeraCharacter\..*GetCharacterController /m);
    const none = await search({ query: "Game.GetGame" });
    expect(none.content[0].text).toBe('Method GetGame is not in the indexed inheritance chain of class Game; the index can lack a parent. Search "GetGame" alone for every class.');
  });
});
