import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z, type ZodTypeAny } from "zod";
import { exampleCall, mendNearMisses, NEEDED } from "../../src/utils/action-arg.js";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, homedir: () => `${actual.tmpdir()}/emcp-validation-errors-home-${process.pid}` };
});

let server: McpServer;
let client: Client;

beforeAll(async () => {
  server = new McpServer({ name: "t", version: "0" });
  registerTools(server, loadConfig());
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});
afterAll(() => client.close());

const schema = (tool: string) => (server as unknown as { _registeredTools: Record<string, { inputSchema: ZodTypeAny }> })._registeredTools[tool].inputSchema;
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
};

describe("near-miss arguments seen in call history are accepted", () => {
  it.each([
    ["api_search", { query: "BaseCompartmentSlot", type: "methods" }, { type: "method" }],
    ["log_read", { source: "workbench", level: "error" }, { level: ["E"] }],
    ["log_watch", { action: "wait", source: "workbench", patterns: ["SCRIPT"] }, { patterns: [{ name: "SCRIPT", regex: "SCRIPT" }] }],
  ])("%s %j", async (tool, args, want) => {
    const parsed = await schema(tool).safeParseAsync(args);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject(want);
  });
});

describe("validation errors a model can act on", () => {
  it.each([
    ["economy", {}, /category/],
    ["workshop_lookup", { guid: "nothex" }, /guid/],
    ["wiki_read", { title: "Server Config", maxChars: 500 }, /maxChars.*2000/],
    ["log_read", { source: "workbench", limit: "five" }, /limit.*number/],
  ])("%s %j names the field, what it expected and a valid call", async (tool, args, field) => {
    const r = await call(tool, args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(field);
    expect(r.text).toMatch(new RegExp(`A valid call: ${tool} \\{`));
    expect(r.text).not.toMatch(/-32602/);
  });
});

describe("near-miss mending stays inside the schema", () => {
  it("a plural action is not mended, so lane policy sees the action that runs", async () => {
    expect((await schema("wb_resources").safeParseAsync({ action: "createWorlds", path: "Worlds/Test.ent" })).success).toBe(false);
  });

  it("plurals in -ies become -y", async () => {
    const parsed = await schema("api_search").safeParseAsync({ query: "BaseCompartmentSlot", type: "properties" });
    expect(parsed.data).toMatchObject({ type: "property" });
  });

  it("log_read takes level words it knows and refuses others", async () => {
    expect((await schema("log_read").safeParseAsync({ source: "workbench", level: ["warning"] })).data).toMatchObject({ level: ["W"] });
    expect((await schema("log_read").safeParseAsync({ source: "workbench", level: ["bogus"] })).success).toBe(false);
  });

  it("a tool with no arguments accepts a call that omits them", async () => {
    expect((await schema("capture_windows").safeParseAsync(undefined)).success).toBe(true);
  });

  it("never suggests the paging keys for a mistyped argument", async () => {
    const r = await call("wb_state", { verbose: true });
    expect(r.text).toContain('unknown argument "verbose"');
    expect(r.text).not.toMatch(/did you mean "(cursor|full)"|wb_state \{"(cursor|full)"/);
  });

  it("an inherited object key is an unknown argument, not a crash", async () => {
    const r = await call("api_search", { query: "x", toString: true });
    expect(r.text).toContain('unknown argument "toString"');
  });
});

describe("a failed union says what each branch expected", () => {
  it("log_watch patterns", async () => {
    const r = await call("log_watch", { action: "wait", source: "workbench", patterns: [5] });
    expect(r.text).toMatch(/patterns.*[Ee]xpected (object|string)/);
    expect(r.text).not.toContain("Invalid input;");
  });
});

describe("the example call in an error is valid", () => {
  it("for every tool", async () => {
    const bad: string[] = [];
    for (const [name, tool] of Object.entries((server as unknown as { _registeredTools: Record<string, { inputSchema?: ZodTypeAny & { shape?: Record<string, ZodTypeAny> } }> })._registeredTools)) {
      const shape = tool.inputSchema?.shape;
      if (!shape) continue;
      for (const also of [[], ...Object.keys(shape).map((k) => [k])]) {
        const example = exampleCall(name, shape, also, tool.inputSchema);
        const parsed = await tool.inputSchema!.safeParseAsync(JSON.parse(example.slice(name.length + 1)));
        if (!parsed.success) bad.push(`${example}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("nested arguments", () => {
  it("a misspelled nested key is refused, and one value is taken for a nested list", async () => {
    expect((await call("log_watch", { source: "workbench", assert: { mustMtch: ["SCRIPT"] } })).text).toContain("mustMtch");
    const parsed = await schema("log_watch").safeParseAsync({ source: "workbench", assert: { mustMatch: "SCRIPT" } });
    expect(parsed.data).toMatchObject({ assert: { mustMatch: ["SCRIPT"] } });
  });

  it("a nested layout node keeps its recursion and refuses unknown keys", async () => {
    const seen: string[] = [];
    for (const [name, tool] of Object.entries((server as unknown as { _registeredTools: Record<string, { inputSchema?: ZodTypeAny }> })._registeredTools)) if (!tool.inputSchema) seen.push(name);
    expect(seen).toEqual([]);
    const r = await call("layout_create", { name: "X", root: { type: "FrameWidgetClass", zzNope: 1 } });
    expect(r.text).toContain("zzNope");
  });
});

describe("what a field expects", () => {
  it.each([
    ["log_read", { source: "workbench", level: "bogus" }, /level.*tags/],
    ["workshop_lookup", { guid: "zzzzzzzzzzzzzzzz" }, /guid: Invalid \(.+\)/],
    ["log_watch", { source: "workbench", patterns: [{ name: "x" }] }, /patterns\.0: regex: Required/],
  ])("%s %j", async (tool, args, want) => {
    expect((await call(tool, args)).text).toMatch(want);
  });

  it("an example holds what the tool needs beyond its schema", async () => {
    expect((await call("wiki_read", { title: "Server Config", maxChars: 500 })).text).toMatch(/wiki_read \{"title":"Server Config","maxChars":/);
    expect((await call("wb_handlers", { action: "bad" })).text).toContain('"gprojPath"');
  });

  it("an unknown key with a line break stays on one line", async () => {
    expect((await call("api_search", { query: "x", "bad\nkey": true })).text).not.toContain("\n");
  });

  it("an example keeps what the call had right", async () => {
    expect((await call("log_read", { source: "workbench", level: "bogus" })).text).toContain('A valid call: log_read {"source":"workbench"');
    expect((await call("wiki_read", { title: "Server Config", maxChars: 500 })).text).toContain('wiki_read {"title":"Server Config","maxChars":');
    expect((await call("mod", { action: "bad" })).text).toContain('mod {"action":"validate"}');
    const reads = (await call("game_read", { reads: [{ path: "x", adon: "Scratch" }] })).text;
    expect(reads).toMatch(/unknown argument "adon", did you mean "addon"/);
    expect(reads).toMatch(/A valid call: game_read \{"reads":\[\{"path":"\.\.\."\}\]\}/);
    expect((await call("server_config", { name: "T", password: "hunter2", port: "x" })).text).not.toContain("hunter2");
  });

  it("a misspelled nested key is named with the nearest one, and one layout child is taken for a list", async () => {
    expect((await call("log_watch", { source: "workbench", assert: { mustMtch: ["SCRIPT"] } })).text).toContain('did you mean "mustMatch"');
    const parsed = await schema("layout_create").safeParseAsync({ name: "L", root: { name: "Root", type: "Frame", children: { name: "C", type: "Text" } } });
    expect(parsed.success).toBe(true);
  });

  it("an example repeats no booking proof or control text", async () => {
    for (const [tool, args] of [["wb_close", { grant: "dummy-proof", force: "yes" }], ["wb_launch", { grant: "dummy-proof", waitSeconds: 9999 }], ["wb_control_action", { value: "dummy-proof", nope: 1 }]] as const) {
      const r = await call(tool, args);
      expect(r.text, tool).toContain("A valid call");
      expect(r.text, tool).not.toContain("dummy-proof");
    }
  });

  it("an example holds what its action needs, under the name the call used", async () => {
    expect((await call("log_watch", { action: "wait", source: "workbench", patterns: ["Foo"], timeoutSec: 0 })).text).toContain('"patterns":["Foo"]');
    expect((await call("log_watch", { action: "wait", source: "workbench", timeoutSec: 0 })).text).toMatch(/A valid call: log_watch .*"patterns":\[/);
    expect((await call("mod", { action: "build", ouputPath: "D:/build" })).text).toMatch(/A valid call: mod .*"addonName":/);
    const handlers = (await call("wb_handlers", { addonName: "Scratch", action: "statuz" })).text;
    expect(handlers).toContain('"addonName":"Scratch"');
    expect(handlers.split("A valid call")[1]).not.toContain("gprojPath");
  });

  it("a nested typo inside a union is named too, without the other branch's complaint", async () => {
    const extra = (await call("log_watch", { source: "workbench", patterns: [{ name: "foo", regex: "bar", regx: "x" }] })).text;
    expect(extra).toContain('did you mean "regex"');
    const missing = (await call("log_watch", { source: "workbench", patterns: [{ name: "foo", regx: "x" }] })).text;
    expect(missing).toContain('did you mean "regex"');
    expect(missing).not.toContain("Expected string, received object");
  });

  it("a list sent as JSON text is that list, and any other single value is its one element", () => {
    const shape = { names: z.array(z.string()) };
    const names = (v: unknown) => (mendNearMisses(shape, { names: v }) as { names: unknown }).names;
    expect(names('["x","y"]')).toEqual(["x", "y"]);
    expect(names(' ["x"]')).toEqual(["x"]);
    expect(names("x")).toEqual(["x"]);
    expect(names("[A-Z]+")).toEqual(["[A-Z]+"]);
    expect(names(["[\"x\"]"])).toEqual(["[\"x\"]"]);
    const inner = { patterns: z.array(z.object({ kinds: z.array(z.enum(["error", "warning"])) })) };
    expect(mendNearMisses(inner, { patterns: '[{"kinds":"errors"}]' })).toEqual({ patterns: [{ kinds: ["error"] }] });
  });

  it("an example never pairs arguments a tool takes only one of", async () => {
    const example = async (tool: string, args: Record<string, unknown>) => JSON.parse((await call(tool, args)).text.split(`A valid call: ${tool} `)[1]);
    expect(await example("resource_resolve", { action: "efective" })).toHaveProperty("path");
    expect(await example("game_read", { path: "test.et", read: ["note"] })).toEqual({ path: "test.et" });
    expect(await example("pak_search_text", { query: "Test", stack: "Scratch", scope: "all" })).not.toHaveProperty("scope");
    expect(await example("pak_search_text", { query: "Test", addon: "Mission", scope: "all" })).toEqual({ query: "Test", addon: "Mission" });
    expect(Object.keys(await example("game_read", { addon: "Mission", read: [{ path: "test.et" }] }))).toEqual(["reads"]);
    expect(await example("audio_inspect", { action: "summry" })).toHaveProperty("path");
    expect(await example("wb_launch", { action: "start", gprojPath: "C:/scratch/addon.gproj" })).toEqual({ gprojPath: "C:/scratch/addon.gproj" });
  });

  it("every needed argument is one its tool has, and an example for that action shows it", () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, { ...loadConfig(), coalitionTools: true });
    const schema = (tool: string) => (server as unknown as { _registeredTools: Record<string, { inputSchema: ZodTypeAny }> })._registeredTools[tool].inputSchema;
    for (const [key, needs] of Object.entries(NEEDED)) {
      const [tool, action, form] = key.split(" ");
      const s = schema(tool) as unknown as { shape?: Record<string, ZodTypeAny>; _def: { schema?: { shape: Record<string, ZodTypeAny> } } };
      const shape = s.shape ?? s._def.schema!.shape;
      for (const n of needs) for (const k of n.split("|")) expect(Object.keys(shape), key).toContain(k);
      const example = JSON.parse(exampleCall(tool, shape, [], schema(tool), action ? { action, ...(form && { [form]: "x" }) } : {}).slice(tool.length + 1));
      for (const n of needs) expect(Object.keys(example), key).toContain(n.split("|")[0]);
    }
  });

  it("an example drops one of two arguments that exclude each other, though both were valid", async () => {
    const shown = async (tool: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name: tool, arguments: args });
      return (r.content as { text: string }[])[0].text.split("A valid call:")[1];
    };
    const search = await shown("pak_search_text", { query: "Test", addon: "Mission", scope: "installed", limit: "bad" });
    expect(search).toContain('"query"');
    expect(search.includes('"scope"') && search.includes('"addon"')).toBe(false);
    const find = await shown("audio_inspect", { action: "find", path: "something.acp", evnt: "my_event" });
    expect(find).toContain('"event"');
    expect(find).not.toContain('"path"');
    expect(await shown("wb_prefabs", { action: "locat" })).toBeDefined();
  });

  it("a layer_edit add example keeps the form the call used, and an action without a target shows none", async () => {
    const example = async (tool: string, args: Record<string, unknown>) => JSON.parse((await call(tool, args)).text.split(`A valid call: ${tool} `)[1]);
    const given = { modName: "Mission", files: ["a.layer"] };
    const text = { ...given, action: "add", file: "a.layer", text: "GenericEntity NewEntity { }" };
    expect(await example("layer_edit", { ...text, apply: "false" })).toEqual({ ...text, apply: false });
    const property = { ...given, action: "add", name: "Foo", property: "m_X", value: "1" };
    expect(await example("layer_edit", { ...property, apply: "false" })).toEqual({ ...property, apply: false });
    expect(await example("layer_edit", { ...given, action: "set", name: "Foo", apply: "false" })).toMatchObject({ name: "Foo", property: "...", value: "..." });
    expect(await example("layer_edit", { ...text, apply: true, verbose: true })).toEqual({ ...text, apply: false });
    const create = { action: "create", name: "TestScene", projectPath: "D:/OtherProjects" };
    expect(await example("mod", { ...create, descripton: "demo" })).toMatchObject(create);
    expect(await example("mod", { ...create, projectTitle: "Demo" })).toMatchObject(create);
    const long = { ...create, projectPath: `C:/${"Community/".repeat(13)}Addons` };
    expect(await example("mod", { ...long, descripton: "demo" })).toMatchObject(long);
    expect(await example("layer_edit", { ...text, apply: true, force: true })).toEqual({ ...text, apply: false });
    const files = ["Infantry", "Vehicles", "Objectives", "Decorations", "SpawnPoints", "Buildings"].map((n) => `Worlds/Operations/CooperativeScenarios/Layers/${n}.layer`);
    expect(await example("layer_edit", { ...text, files, file: files[0], apply: true, force: true })).toEqual({ ...text, files, file: files[0], apply: false });
    expect(await example("layer_edit", { ...text, files: "a.layer", verbose: true })).toMatchObject({ files: ["a.layer"], file: "a.layer" });
    expect(await example("wb_prefabs", { action: "locat", searchPath: "Prefabs/Test", addon: "Mission" })).toEqual({ action: "locate", searchPath: "Prefabs/Test" });
  });
});
