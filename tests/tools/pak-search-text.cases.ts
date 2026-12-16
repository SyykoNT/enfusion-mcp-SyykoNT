import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { MAX_PAGE_CHARS } from "../../src/utils/paging.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { MCP_HOME } from "../../src/config.js";
import { scanPool } from "../../src/pak/scan-pool.js";
import { LIMITS, registerPakSearchText } from "../../src/tools/pak-search-text.js";
import { buildTestPak } from "../pak/test-pak.js";
import { makeFakeStack } from "../pak/fake-stack.js";
import { workerLog } from "../pak/scan-helpers.js";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../src/config.js", async (orig) => {
  const m = await orig<typeof import("../../src/config.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  home.dir = mkdtempSync(join(tmpdir(), "emcp-pst-home-"));
  return { ...m, MCP_HOME: home.dir };
});

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (p: Record<string, unknown>) => Promise<Result>;

const WS = "WsMod_ABCDEF0123456789";
const gproj = (id: string, guid: string, deps: string[]) =>
  `GameProject {\n ID "${id}"\n GUID "${guid}"\n TITLE "${id}"\n Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n}\n`;
const put = (root: string, rel: string, data: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
function packed(root: string, gprojName: string, gprojText: string, files: Record<string, string>) {
  put(root, gprojName, gprojText);
  writeFileSync(join(root, "data.pak"), buildTestPak(Object.entries(files).map(([path, content], i) => ({ path, content, compress: i % 2 === 0 }))));
}

let root: string;
let config: Config;
let search: Handler;
const run = (p: Record<string, unknown>) => search({ stack: "Root", ...p });
const body = (r: Result) => r.content[0].text;
const WIDE = ["widehit", "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india"];
const hitLines = (r: Result) => body(r).split("\n").filter((l) => /^\S+ \S+:\d+: /.test(l));

beforeAll(() => {
  expect(MCP_HOME).toBe(home.dir);
  expect(dirname(home.dir)).toBe(tmpdir());
  root = mkdtempSync(join(tmpdir(), "emcp-pst-"));
  packed(join(root, "game", "addons", "data"), "ArmaReforger.gproj", gproj("ArmaReforger", "58D0FB3206B6F859", []), {
    "Scripts/Game/Alpha.c": "class Alpha\r\n{\r\n\tvoid FindMe();\r\n}\r\n",
    "Scripts/Game/Start.c": "FindMe at start\nmiddle\nend FindMe",
    "Configs/Many.conf": Array.from({ length: 8 }, (_, i) => `row ${i} findme`).join("\n") + "\n",
    "UI/Text.layout": "Grüße FindMe here\n",
    "Prefabs/P.et": "GenericEntity {\n m_findme 1\n}\n",
    "Strings/Table.st": "FindMe in a string table\n",
    "Scripts/Game/Long.c": `${"x".repeat(300)} FindMe ${"y".repeat(300)}\n`,
    "Scripts/Game/Lines.c": Array.from({ length: 43 }, (_, i) => (i === 21 ? "centerhit" : `row ${i}`)).join("\n") + "\n",
    "Scripts/Game/Wide.c": Array.from({ length: 43 }, (_, i) => (i === 21 ? WIDE.join(" ") : `wide ${i} ${"=".repeat(190)}`)).join("\n") + "\n",
  });
  packed(join(root, "workshop", WS), "dev.gproj", gproj("WsMod", "ABCDEF0123456789", ["58D0FB3206B6F859"]), {
    "Scripts/Game/Ws.c": "modded class Alpha\n{\n\toverride void FindMe();\n}\n",
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Scripts/Game/Slow${i}.c`, `slow ${i}\n`])),
  });
  put(join(root, "workshop", WS), "ServerData.json", '{"id":"ABCDEF0123456789","name":"Ws Mod","revision":{"version":"1.0.0"}}');
  const projects = join(root, "projects");
  put(join(projects, "Root"), "addon.gproj", gproj("Root", "1234567890ABCDEF", ["58D0FB3206B6F859", "ABCDEF0123456789"]));
  put(join(projects, "Root"), "Scripts/Game/Root.c", "// FindMe loose\n");
  put(join(projects, "Slow"), "addon.gproj", gproj("Slow", "FEDCBA0987654321", ["58D0FB3206B6F859"]));
  put(join(projects, "Slow"), "Scripts/Game/Evil.c", `${"a".repeat(64)}!\n`);
  config = { gamePath: join(root, "game"), projectPath: projects, workshopPath: join(root, "workshop") } as Config;
  registerPakSearchText({ registerTool: (_n: string, _d: unknown, h: Handler) => void (search = h) } as unknown as McpServer, config);
});
afterAll(async () => {
  await scanPool.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home.dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  LIMITS.textMs = 40_000;
  LIMITS.matchMs = 10_000;
  LIMITS.textBytes = 1024 * 2 ** 20;
});

describe("pak_search_text matching", () => {
  it("literal, case-insensitive by default, over vanilla, Workshop and loose layers, with a header and counts per addon", async () => {
    const r = await run({ query: "findme" });
    expect(r.isError).toBeUndefined();
    const t = body(r);
    expect(t).toMatch(/^pak_search_text in stack "Root" \(3 of 3 layers, [\d.]+ MB searched; text [\d.]+ s: 0 store, 2 built, 1 fresh; match [\d.]+ s\)/);
    expect(t).toContain('query "findme": 16 hits in 8 files (ArmaReforger 14, WsMod 1, Root 1)');
    expect(hitLines(r)).toContain("ArmaReforger Scripts/Game/Alpha.c:3: \tvoid FindMe();");
    expect(hitLines(r)).toContain("WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();");
    expect(hitLines(r)).toContain("Root Scripts/Game/Root.c:1: // FindMe loose");
    expect(t).not.toContain("Table.st");
    expect(body(await run({ query: "findme" }))).toMatch(/text [\d.]+ s: 2 store, 0 built, 1 fresh/);
  });

  it("caseSensitive and regex", async () => {
    const cs = await run({ query: "findme", caseSensitive: true });
    expect(body(cs)).toContain('query "findme": 9 hits in 2 files (ArmaReforger 9)');
    const re = await run({ query: "void Find[M]e\\(", regex: true });
    expect(hitLines(re).sort()).toEqual(["ArmaReforger Scripts/Game/Alpha.c:3: \tvoid FindMe();", "WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();"]);
    const inline = await run({ queries: ["(?i)FINDME\\(", "void Find[M]e"], regex: true, caseSensitive: true });
    expect(body(inline)).toContain('query "(?i)FINDME\\(": 2 hits');
    expect(body(inline)).toContain('query "void Find[M]e": 2 hits');
    expect(body(await run({ query: "(?i)findme" }))).toContain('query "(?i)findme": no hits');
    expect(hitLines(await run({ query: "FindMe()" }))).toEqual(["ArmaReforger Scripts/Game/Alpha.c:3: \tvoid FindMe();", "WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();"]);
  });

  it("pathFilter, stored and uncached ext, addons", async () => {
    const pf = await run({ query: "findme", pathFilter: "scripts/GAME/" });
    expect(body(pf)).toContain('query "findme": 6 hits in 5 files');
    expect(body(pf)).not.toContain("Many.conf");
    const c = await run({ query: "findme", ext: ["c"] });
    expect(hitLines(c).every((l) => /\.c:\d+: /.test(l))).toBe(true);
    expect(body(c)).not.toContain("uncached scan");
    const st = await run({ query: "findme", ext: [".ST"] });
    expect(body(st)).toContain("uncached scan: .st read from the layers on this call, not stored");
    expect(hitLines(st)).toEqual(["ArmaReforger Strings/Table.st:1: FindMe in a string table"]);
    const mixed = await run({ query: "findme", ext: [".st", ".et"] });
    expect(hitLines(mixed).sort()).toEqual(["ArmaReforger Prefabs/P.et:2:  m_findme 1", "ArmaReforger Strings/Table.st:1: FindMe in a string table"]);
    for (const id of [WS, "wsmod", "ABCDEF0123456789"]) {
      const ad = await run({ query: "findme", addons: [id] });
      expect(body(ad)).toMatch(/\(1 of 1 layers/);
      expect(hitLines(ad)).toEqual(["WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();"]);
    }
  });

  it("searches two outside addons as two layers when the scope has none", async () => {
    let h!: Handler;
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer,
      { ...config, gamePath: join(root, "no-game"), workshopPath: join(root, "no-workshop") } as Config);
    const r = await h({ scope: "installed", queries: ["FindMe loose", "aaaa!"], addons: ["Root", "Slow"] });
    expect(r.isError).toBeUndefined();
    expect(hitLines(r).sort()).toEqual(["Root Scripts/Game/Root.c:1: // FindMe loose", `Slow Scripts/Game/Evil.c:1: ${"a".repeat(64)}!`]);
  });

  it("takes addons by relative folder path, and by path with no base game installed", async () => {
    const rel = relative(process.cwd(), join(root, "projects", "Slow"));
    expect(hitLines(await run({ query: "aaaa!", addons: [rel] }))).toEqual([`Slow Scripts/Game/Evil.c:1: ${"a".repeat(64)}!`]);
    let h!: Handler;
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer,
      { ...config, gamePath: join(root, "no-game") } as Config);
    const r = await h({ query: "FindMe loose", addons: [join(root, "projects", "Root")] });
    expect(r.isError).toBeUndefined();
    expect(hitLines(r)).toEqual(["Root Scripts/Game/Root.c:1: // FindMe loose"]);
    mkdirSync(join(root, "empty-game", "addons"), { recursive: true });
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer,
      { ...config, gamePath: join(root, "empty-game") } as Config);
    expect(hitLines(await h({ query: "FindMe loose", addons: [join(root, "projects", "Root")] }))).toEqual(["Root Scripts/Game/Root.c:1: // FindMe loose"]);
  });

  it("searches one folder once when it is named through a link too", async () => {
    const link = join(root, "linked-slow");
    symlinkSync(join(root, "projects", "Slow"), link, "junction");
    const r = await run({ query: "aaaa!", addons: [join(root, "projects", "Slow"), link] });
    unlinkSync(link);
    expect(hitLines(r)).toHaveLength(1);
  });

  it("takes an addon by folder path, and an addon outside the stack as its own layer with a note", async () => {
    const byPath = await run({ query: "findme", addons: [join(root, "workshop", WS)] });
    expect(hitLines(byPath)).toEqual(["WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();"]);
    const stackPath = await search({ query: "findme", stack: join(root, "projects", "Root") });
    expect(body(stackPath)).toContain("(ArmaReforger 14, WsMod 1, Root 1)");
    for (const outside of ["Slow", join(root, "projects", "Slow")]) {
      const r = await run({ query: "aaaa!", addons: ["Root", outside] });
      expect(r.isError, outside).toBeUndefined();
      expect(body(r)).toContain(`note: ${outside} is not in stack "Root"; searched as its own layer`);
      expect(body(r)).toMatch(/\(2 of 2 layers/);
      expect(hitLines(r)).toEqual([`Slow Scripts/Game/Evil.c:1: ${"a".repeat(64)}!`]);
    }
  });

  it("context lines marked, maxPerFile shown but all counted", async () => {
    const r = await run({ query: "void FindMe", context: 1, addons: ["ArmaReforger"] });
    expect(body(r)).toContain("ArmaReforger Scripts/Game/Alpha.c-2- {\nArmaReforger Scripts/Game/Alpha.c:3: \tvoid FindMe();\nArmaReforger Scripts/Game/Alpha.c-4- }\n--");
    const two = await run({ query: "middle", context: 14, addons: ["ArmaReforger"], ext: [".c"] });
    expect(body(two)).toContain("Start.c-1- FindMe at start\nArmaReforger Scripts/Game/Start.c:2: middle\nArmaReforger Scripts/Game/Start.c-3- end FindMe\n--");
    const wide = await run({ query: "centerhit", context: 20, addons: ["ArmaReforger"] });
    const ctxLines = body(wide).split("\n").filter((l) => l.includes("Lines.c"));
    expect(ctxLines).toHaveLength(41);
    expect(ctxLines[0]).toBe("ArmaReforger Scripts/Game/Lines.c-2- row 1");
    expect(ctxLines[40]).toBe("ArmaReforger Scripts/Game/Lines.c-42- row 41");
    const early = await run({ query: "^row 19$", regex: true, context: 20, pathFilter: "Lines.c" });
    expect(body(early)).toContain("Lines.c-1- row 0\n");
    const many = await run({ query: "findme", pathFilter: "Many.conf" });
    expect(body(many)).toContain('query "findme": 8 hits in 1 files (ArmaReforger 8)');
    expect(hitLines(many)).toEqual([0, 1, 2, 3, 4].map((i) => `ArmaReforger Configs/Many.conf:${i + 1}: row ${i} findme`));
    expect(body(many)).toContain("-- shown hits 1-5 of 5 (maxPerFile 5: 8 counted) (end)");
    expect(hitLines(await run({ query: "findme", pathFilter: "Many.conf", maxPerFile: 8 }))).toHaveLength(8);
  });

  it("keeps ten queries at context 20 inside the page budget, each with its hit and footer", async () => {
    const r = await run({ queries: WIDE, context: 20, limit: 1, pathFilter: "Wide.c" });
    expect(body(r).length).toBeLessThan(MAX_PAGE_CHARS + 2_000);
    for (const q of WIDE) expect(body(r), q).toContain(`query "${q}": 1 hits in 1 files`);
    expect(hitLines(r)).toHaveLength(WIDE.length);
    expect(body(r).match(/-- shown hits 1-1 of 1 \(end\)/g)).toHaveLength(WIDE.length);
  });

  it("paging footer over the shown hits of each query, batch grouped per query", async () => {
    const all = hitLines(await run({ query: "findme" }));
    const p1 = await run({ query: "findme", limit: 4 });
    expect(hitLines(p1)).toEqual(all.slice(0, 4));
    expect(body(p1)).toContain(`-- shown hits 1-4 of ${all.length} (maxPerFile 5: 16 counted); continue with offset=4`);
    const p2 = await run({ query: "findme", limit: 4, offset: 4 });
    expect(hitLines(p2)).toEqual(all.slice(4, 8));
    const last = await run({ query: "findme", offset: all.length - 1 });
    expect(body(last)).toContain(`-- shown hits ${all.length}-${all.length} of ${all.length} (maxPerFile 5: 16 counted) (end)`);
    expect(body(await run({ query: "findme", offset: 99 }))).toContain(`-- offset 99 is past the last shown hit (${all.length})`);
    const b = body(await run({ queries: ["override", "nothing like this", "class Alpha"] }));
    const at = (s: string) => b.indexOf(s);
    expect(at('query "override": 1 hits in 1 files (WsMod 1)')).toBeGreaterThan(0);
    expect(at('query "nothing like this": no hits')).toBeGreaterThan(at("WsMod Scripts/Game/Ws.c:3: \toverride void FindMe();"));
    expect(at('query "class Alpha": 2 hits in 2 files (ArmaReforger 1, WsMod 1)')).toBeGreaterThan(at('query "nothing like this"'));
    expect(at("WsMod Scripts/Game/Ws.c:1: modded class Alpha")).toBeGreaterThan(at('query "class Alpha"'));
  });

  it("decodes a hit line as UTF-8 and cuts a long line to 200 chars around the hit", async () => {
    expect(hitLines(await run({ query: "here" }))).toEqual(["ArmaReforger UI/Text.layout:1: Grüße FindMe here"]);
    const [long] = hitLines(await run({ query: "findme", pathFilter: "Long.c" }));
    const shown = long.split(": ").slice(1).join(": ");
    expect(shown).toBe(`...${"x".repeat(59)} FindMe ${"y".repeat(133)}...`);
    expect(shown.replace(/^\.\.\.|\.\.\.$/g, "")).toHaveLength(200);
    expect(shown).toContain("FindMe");
  });
});

describe("pak_search_text line numbers", () => {
  it("counts LF and CRLF lines, finds hits at the file start and on a last line with no final newline", async () => {
    const r = await run({ query: "findme", addons: ["ArmaReforger"], ext: [".c"] });
    expect(hitLines(r)).toEqual(expect.arrayContaining([
      "ArmaReforger Scripts/Game/Alpha.c:3: \tvoid FindMe();",
      "ArmaReforger Scripts/Game/Start.c:1: FindMe at start",
      "ArmaReforger Scripts/Game/Start.c:3: end FindMe",
    ]));
    expect(body(r)).not.toContain("\r");
    const end = await run({ query: "FindMe$", regex: true, addons: ["ArmaReforger"], ext: [".c"] });
    expect(hitLines(end)).toEqual(["ArmaReforger Scripts/Game/Start.c:3: end FindMe"]);
  });
});

describe("pak_search_text deadline", () => {
  it("(a+)+$ on a long line returns partial by 11 s and the event loop keeps running", async () => {
    let ticks = 0;
    const tick = setInterval(() => ticks++, 100);
    const started = Date.now();
    const r = await search({ stack: "Slow", query: "(a+)+$", regex: true });
    const took = Date.now() - started;
    clearInterval(tick);
    expect(r.isError).toBeUndefined();
    expect(took).toBeLessThan(11_000);
    expect(took).toBeGreaterThanOrEqual(9_900);
    expect(body(r)).toContain("partial: true");
    expect(body(r)).toContain("search stopped at 10.0 s; layers not finished: Slow");
    expect(ticks).toBeGreaterThan(80);
  }, 20_000);
});

describe("pak_search_text build cap", () => {
  it("answers with the ready layers, lists the slow one as building, and the next call finishes the same build", async () => {
    await run({ query: "findme" });
    const ws = join(root, "workshop", WS);
    const storeKey = createHash("sha256").update(resolve(ws)).digest("hex").slice(0, 16);
    for (const kind of ["text", "offsets"]) rmSync(join(home.dir, "pak-text", `pt-${storeKey}.${kind}`));
    const key = `layerText.built|${ws}`;
    const before = (await workerLog()).builds.get(key) ?? 0;
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const real = scanPool.run.bind(scanPool);
    let dispatches = 0;
    vi.spyOn(scanPool, "run").mockImplementation(async (job, args, onChunk) => {
      if (job === "layerText" && (args as { layer: { root: string } }).layer.root === ws) {
        dispatches++;
        await held;
      }
      return real(job, args, onChunk);
    });
    try {
      LIMITS.textMs = 1500;
      const first = await run({ query: "findme" });
      expect(first.isError).toBeUndefined();
      expect(body(first)).toMatch(/\(2 of 3 layers/);
      expect(body(first)).toContain("partial: true");
      expect(body(first)).toContain("still building: WsMod (the build goes on: call again)");
      expect(body(first)).toContain("(ArmaReforger 14, Root 1)");
      LIMITS.textMs = 40_000;
      const second = run({ query: "findme" });
      release();
      const completed = body(await second);
      expect(completed).not.toContain("partial: true");
      expect(completed).toContain("(ArmaReforger 14, WsMod 1, Root 1)");
      expect(dispatches).toBe(1);
      expect((await workerLog()).builds.get(key)).toBe(before + 1);
    } finally { release(); }
  });
});

describe("pak_search_text memory budget", () => {
  it("leaves out the layers whose text would pass the budget and says so", async () => {
    LIMITS.textBytes = 1;
    const t = body(await run({ query: "findme" }));
    expect(t).toMatch(/\(0 of 3 layers/);
    expect(t).toContain("partial: true");
    expect(t).toMatch(/not searched: .*ArmaReforger.*\(the search text budget of 0\.0 MB is used: narrow with stack or addons\)/);
  });
  it("does not start the extra extension scan of a layer whose stored text already passes the budget", async () => {
    LIMITS.textBytes = 1;
    const t = body(await run({ query: "findme", ext: ["c", "layer"] }));
    expect(t).toMatch(/\(0 of 3 layers/);
    expect(t).toMatch(/not searched: .*ArmaReforger/);
  });
});

describe("pak_search_text refusals", () => {
  it.each<[string, Record<string, unknown>, RegExp]>([
    ["no query", {}, /^Give query or queries$/],
    ["empty queries", { queries: [] }, /^Give query or queries$/],
    ["11 queries", { queries: Array.from({ length: 11 }, (_, i) => `q${i}`) }, /^At most 10 queries, got 11$/],
    ["an empty query", { queries: ["a", ""] }, /^A query is empty$/],
    ["invalid regex", { query: "(", regex: true }, /^Invalid regex "\(": Invalid regular expression: .*Unterminated group/],
    ["unknown stack", { stack: "NoSuchAddon", query: "x" }, /^No addon "NoSuchAddon" under /],
    ["unknown addon", { query: "x", addons: ["Nope"] }, /^No layer "Nope" in stack "Root"; its layers: ArmaReforger, WsMod, Root$/],
    ["stack and scope", { query: "x", scope: "installed" }, /^Give stack or scope, not both$/],
    ["context 21", { query: "x", context: 21 }, /^context must be 0 to 20, got 21$/],
    ["context -1", { query: "x", context: -1 }, /^context must be 0 to 20, got -1$/],
    ["limit 0", { query: "x", limit: 0 }, /^limit must be 1 to 500, got 0$/],
    ["limit 501", { query: "x", limit: 501 }, /^limit must be 1 to 500, got 501$/],
  ])("%s", async (_, p, msg) => {
    const r = await run(p);
    expect(r.isError).toBe(true);
    expect(body(r)).toMatch(msg);
  });
});

describe("pak_search_text with the text store behind a link", () => {
  it("answers isError with the reason and the path, never no hits", async () => {
    const store = join(home.dir, "pak-text");
    rmSync(store, { recursive: true, force: true });
    const outside = mkdtempSync(join(root, "emcp-pst-outside-"));
    symlinkSync(outside, store, "junction");
    try {
      const r = await run({ query: "findme" });
      expect(r.isError).toBe(true);
      expect(body(r).split("\n")[0]).toMatch(/^pak_search_text refused: the text store may not be used\. refused: .*pak-text is a junction, link or other reparse point$/);
      expect(body(r)).not.toContain("no hits");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      unlinkSync(store);
    }
  });
});

describe("pak_search_text with a damaged pak", () => {
  it("names the pak on every call and does not claim a complete search", async () => {
    const fake = makeFakeStack();
    const dir = join(fake.config.projectPath, "Broken");
    packed(dir, "addon.gproj", gproj("Broken", "BBBBBBBBBBBBBB01", []), { "Scripts/Good.c": "// GoodOnly\n" });
    put(dir, "ServerData.json", "{}");
    const whole = buildTestPak([{ path: "Scripts/Lost.c", content: "// LostOnly\n", compress: false }]);
    writeFileSync(join(dir, "data001.pak"), whole.subarray(0, whole.length / 2));
    let h!: Handler;
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer, fake.config);
    try {
      for (const ext of [undefined, undefined, [".c", ".st"]]) {
        const r = body(await h({ stack: "Broken", addons: ["Broken"], query: "LostOnly", ext }));
        expect(r).toMatch(/\(0 of 1 layers,/);
        expect(r).toContain("partial: true\nnot searched in Broken: data001.pak could not be read");
        expect(r).toContain('query "LostOnly": no hits in what was read');
        expect(r).not.toContain("skipped in Broken");
      }
      expect(body(await h({ stack: "Broken", addons: ["Broken"], query: "GoodOnly" }))).toContain("Broken Scripts/Good.c:1: // GoodOnly");
      writeFileSync(join(dir, "data001.pak"), whole);
      const repaired = body(await h({ stack: "Broken", addons: ["Broken"], query: "LostOnly" }));
      expect(repaired).toContain("Broken Scripts/Lost.c:1: // LostOnly");
      expect(repaired).not.toContain("partial: true");
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });
});

describe("pak_search_text scope installed", () => {
  it("searches the Workshop copy when a packed copy in a projects folder loads instead", async () => {
    const fake = makeFakeStack();
    const copy = join(fake.config.projectPath, "OldB");
    packed(copy, "addon.gproj", gproj("OldB", "BBBBBBBBBBBBBBBB", []), { "Scripts/Old.c": "// OldOnly\n" });
    let h!: Handler;
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer, fake.config);
    try {
      expect(body(await h({ scope: "installed", query: "GenericEntity" }))).toContain("(ArmaReforger 3, ModB 3)");
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });

  it("covers every installed Workshop addon, a Workshop copy a loose clone shadows included, plus the base game", async () => {
    const fake = makeFakeStack();
    let h!: Handler;
    registerPakSearchText({ registerTool: (_n: string, _d: unknown, f: Handler) => void (h = f) } as unknown as McpServer, fake.config);
    try {
      const r = await h({ scope: "installed", query: "GenericEntity" });
      expect(r.isError).toBeUndefined();
      expect(body(r)).toMatch(/^pak_search_text in every installed Workshop addon and the base game \(3 of 3 layers/);
      expect(body(r)).toContain("(ArmaReforger 3, ModB 3)");
      expect(body(await h({ scope: "installed", query: "x", addons: ["ModC_CCCCCCCCCCCCCCCC"] }))).toMatch(/\(1 of 1 layers/);
      const a = await h({ scope: "installed", query: "x", addons: ["AddonA"] });
      expect(a.isError).toBeUndefined();
      expect(body(a)).toContain("note: AddonA is not in every installed Workshop addon and the base game; searched as its own layer");
      const nope = await h({ scope: "installed", query: "x", addons: ["Nope"] });
      expect(body(nope)).toBe('No layer "Nope" in every installed Workshop addon and the base game; its layers: ArmaReforger, ModC, ModB');
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });
});
