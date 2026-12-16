import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tempDir } from "./helpers.js";
import { PINNED_WITHOUT_WRITE_ROOTS } from "../helpers/profile-tools.js";

const probes = vi.hoisted(() => ({
  net: vi.fn(() => { throw new Error("unexpected Workbench call"); }),
  owner: vi.fn(() => { throw new Error("unexpected ownership probe"); }),
  child: vi.fn(() => { throw new Error("unexpected process call"); }),
  capture: vi.fn(() => { throw new Error("unexpected capture"); }),
  extra: false,
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  exec: probes.child, execSync: probes.child, execFile: probes.child, execFileSync: probes.child,
  spawn: probes.child, spawnSync: probes.child, fork: probes.child,
}));
vi.mock("../../src/utils/process.js", async (original) => ({
  ...await original<typeof import("../../src/utils/process.js")>(),
  workbenchCommandLines: () => [],
}));
vi.mock("../../src/utils/instances.js", async (original) => ({
  ...await original<typeof import("../../src/utils/instances.js")>(),
  workbenchOwnership: probes.owner,
}));
vi.mock("../../src/watchdog/win-helper.js", async (original) => {
  const m = await original<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...m, helper: { ...m.helper, foreground: probes.capture, capture: probes.capture, windows: probes.capture } };
});
vi.mock("../../src/tools/api-search.js", async (original) => {
  const m = await original<typeof import("../../src/tools/api-search.js")>();
  return {
    registerApiSearch(...args: Parameters<typeof m.registerApiSearch>) {
      m.registerApiSearch(...args);
      if (probes.extra) args[0].registerTool("zz_unclassified", {}, () => ({ content: [{ type: "text", text: "ran" }] }));
    },
  };
});

const home = tempDir();
vi.stubEnv("USERPROFILE", home);
vi.stubEnv("HOME", home);
const { loadConfig } = await import("../../src/config.js");
const { TOOL_TABLE } = await import("../../src/http/allowlist.js");
const { registerTools } = await import("../../src/server.js");
const { TOOLSETS } = await import("../../src/toolsets.js");
const { WorkbenchClient } = await import("../../src/workbench/client.js");

const clients: Client[] = [];
beforeEach(() => {
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("HOME", home);
  for (const key of Object.keys(process.env)) if (key.startsWith("ENFUSION_")) vi.stubEnv(key, undefined);
  vi.stubEnv("ENFUSION_WB_AUTOWATCH", "off");
  vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(probes.net);
  vi.spyOn(WorkbenchClient.prototype, "callPinned").mockImplementation(probes.net);
  vi.spyOn(WorkbenchClient.prototype, "issuePinned").mockImplementation(probes.net);
  vi.spyOn(WorkbenchClient.prototype, "diagnose").mockResolvedValue({
    host: "127.0.0.1", port: 1, netApi: "refused",
    workbenchExe: null, projectPath: null, defaultMod: null,
    bundledScripts: { exists: true, path: "bundled" },
    standaloneAddon: { exists: false, path: "none", fileCount: 0 },
    installedMods: [],
  });
  probes.child.mockClear();
  probes.owner.mockClear();
  probes.net.mockClear();
  probes.capture.mockClear();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  probes.extra = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const before62: { all: string[]; coalition: string[] } = JSON.parse(readFileSync(new URL("./tools-62b6531.json", import.meta.url), "utf8"));
const ADDED = ["coalition_pr_synopsis", "mission_border", "mission_qa_lint", "audio_inspect", "capture_screenshot", "capture_sequence", "capture_viewport", "capture_windows", "script_check", "wb_control_action", "wb_controls", "wb_dialog_action", "wb_dialogs", "wb_layout_preview", "wb_native_probe", "wb_play_test", "wb_texture_import", "workshop_lookup", "workshop_publish", "world_diff"];
const RUNTIME = ["runtime_call", "runtime_inspect", "wb_diag_menu"];
const baseline = (coalition = false, runtime = false) =>
  [...before62.all, ...ADDED, "layer_edit", "mission_test_addon", ...(runtime ? RUNTIME : [])].filter((name) => coalition || ![...before62.coalition, "coalition_pr_synopsis", "mission_border", "mission_qa_lint", "mission_test_addon"].includes(name)).sort();
const combinations = [[false, false, 91], [false, true, 94], [true, false, 104], [true, true, 107]] as const;

type Settings = { preset?: string; entries?: string; coalition?: boolean; runtime?: boolean; lane?: string; profile?: string };
async function session({ preset, entries, coalition, runtime, lane, profile }: Settings = {}) {
  vi.stubEnv("ENFUSION_TOOLSET", preset);
  vi.stubEnv("ENFUSION_TOOLS", entries);
  vi.stubEnv("ENFUSION_COALITION_TOOLS", coalition ? "on" : undefined);
  vi.stubEnv("ENFUSION_RUNTIME_CALLS", runtime ? "1" : undefined);
  const config = { ...loadConfig(), lane, profile };
  const server = new McpServer({ name: "test", version: "0" });
  const ran: string[] = [];
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, def: unknown, handler: (...args: unknown[]) => unknown) =>
    register(name, def, (...args: unknown[]) => (ran.push(name), handler(...args)))) as typeof server.registerTool;
  const connect = server.server.connect;
  registerTools(server, config);
  const hooked = server.server.connect !== connect;
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await server.connect(far);
  await client.connect(near);
  return { client, ran, hooked, names: async () => (await client.listTools()).tools.map((t) => t.name).sort() };
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
async function result(client: Client, name: string, args?: Record<string, unknown>) {
  const r = await call(client, name, args);
  return { isError: r.isError === true, text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
}
const error = (text: string) => ({ isError: true, text });
const notFound = (name: string) => error(`MCP error -32602: Tool ${name} not found`);
const toolsetError = (name: string) => ({
  code: -32602,
  message: `MCP error -32602: MCP error -32602: Tool ${name} is not available: this server's ENFUSION_TOOLSET or ENFUSION_TOOLS setting leaves it out.`,
});

it("A2 pins the all-on baseline to the tool table", () => {
  expect(baseline(true, true)).toEqual(TOOL_TABLE.map((t) => t.name));
});
it.each(combinations)("A2 defaults at COALITION=%s runtime=%s list the pinned %i names", async (coalition, runtime, count) => {
  for (const [preset, entries] of [
    [undefined, undefined], ["", undefined], ["   ", undefined], ["all", undefined],
    ["ALL", undefined], [" all ", undefined], ["all", ""], ["all", ","],
  ]) {
    const s = await session({ preset, entries, coalition, runtime });
    const names = await s.names();
    expect(names).toHaveLength(count);
    expect(names).toEqual(baseline(coalition, runtime));
  }
});
it.each([undefined, "-wb_close,+capture_screenshot"])("A4 narrows core with adjustments %j", async (entries) => {
  const s = await session({ preset: "core", entries });
  expect(await s.names()).toEqual(baseline().filter((name) =>
    entries ? (TOOLSETS.core.includes(name) && name !== "wb_close") || name === "capture_screenshot" : TOOLSETS.core.includes(name)));
});
it.each(Object.keys(TOOLSETS).flatMap((preset) => combinations.map(([c, r]) => [preset as keyof typeof TOOLSETS, c, r] as const)))(
  "A5 lists the %s preset with COALITION=%s runtime=%s", async (preset, coalition, runtime) => {
    const s = await session({ preset, coalition, runtime });
    const names = await s.names();
    expect(names).toEqual(baseline(coalition, runtime).filter((name) => TOOLSETS[preset].includes(name)));
    expect(names).not.toContain("audio_inspect");
  },
);

it("A7 refuses the removed wb_close before its handler", async () => {
  const s = await session({ preset: "core", entries: "-wb_close" });
  expect(await s.names()).not.toContain("wb_close");
  await expect(call(s.client, "wb_close")).rejects.toMatchObject(toolsetError("wb_close"));
  expect(s.ran).toEqual([]);
});
it("A8 adds capture_screenshot and reaches its range check only", async () => {
  const s = await session({ preset: "core", entries: "+capture_screenshot" });
  expect(await s.names()).toContain("capture_screenshot");
  expect(await result(s.client, "capture_screenshot", { windowId: "1:9007199254740992" }))
    .toEqual(error("refused: the window id is out of range"));
  expect(s.ran).toEqual(["capture_screenshot"]);
  expect(probes.capture).not.toHaveBeenCalled();
});
it("A9 cannot add tools whose opt-in is off", async () => {
  const s = await session({ preset: "core", entries: "+runtime_call,+mission_inspect" });
  const names = await s.names();
  expect(names.length).toBeGreaterThan(0);
  for (const name of ["runtime_call", "mission_inspect"]) {
    expect(names).not.toContain(name);
    expect(await result(s.client, name)).toEqual(notFound(name));
  }
  expect(s.ran).toEqual([]);
});
it("A14b/A20 checks toolset before lane and keeps the lane refusal on a listed tool", async () => {
  const full = await session({ lane: "W2" });
  const core = await session({ lane: "W2", preset: "core" });
  const control = await result(full.client, "wb_control_action");
  expect(control).toEqual(error(expect.stringContaining("Refused on lane W2: wb_control_action")));
  await expect(call(core.client, "wb_control_action")).rejects.toMatchObject(toolsetError("wb_control_action"));
  expect(await core.names()).toContain("wb_cleanup");
  const cleanup = await result(full.client, "wb_cleanup");
  expect(cleanup).toEqual(error(expect.stringContaining("Refused on lane W2: wb_cleanup")));
  expect(await result(core.client, "wb_cleanup")).toEqual(cleanup);
  expect([...full.ran, ...core.ran]).toEqual([]);
});
it("A16 keeps the kept handler's reply about wb_dialogs after removing that tool", async () => {
  const full = await session();
  const core = await session({ preset: "core", entries: "-wb_dialogs" });
  const base = await result(full.client, "wb_dialog_action", { id: "x" });
  expect(base).toEqual(error(expect.stringContaining("wb_dialogs")));
  expect(await result(core.client, "wb_dialog_action", { id: "x" })).toEqual(base);
  await expect(call(core.client, "wb_dialogs")).rejects.toMatchObject(toolsetError("wb_dialogs"));
  expect(core.ran).toEqual(["wb_dialog_action"]);
});
it("A17 removes the runtime transport hook with all three runtime tools", async () => {
  const s = await session({ runtime: true, entries: RUNTIME.map((name) => `-${name}`).join(",") });
  expect(s.hooked).toBe(false);
  const names = await s.names();
  for (const name of RUNTIME) {
    expect(names).not.toContain(name);
    for (const args of [{}, { nope: 1 }]) expect(await result(s.client, name, args)).toEqual(notFound(name));
  }
  expect(s.ran).toEqual([]);
});
it("A17 preserves the hook and SDK validation with partial runtime removal", async () => {
  const s = await session({ runtime: true, entries: "-wb_diag_menu" });
  expect(s.hooked).toBe(true);
  expect(await s.names()).not.toContain("wb_diag_menu");
  await expect(call(s.client, "wb_diag_menu")).rejects.toMatchObject(toolsetError("wb_diag_menu"));
  for (const name of ["wb_diag_menu", "runtime_call"]) {
    expect(await result(s.client, name, { nope: 1 })).toEqual(error("arguments: unexpected key"));
  }
  expect(await result(s.client, "runtime_call")).toEqual(error(expect.stringMatching(
    /^Input validation error: Invalid arguments for tool runtime_call:/,
  )));
  expect(s.ran).toEqual([]);
  expect(await result(s.client, "runtime_call", { entityName: "e", componentClass: "C", method: "m" }))
    .toEqual(error("no runtime allowlist: set ENFUSION_RUNTIME_ALLOWLIST"));
  expect(s.ran).toEqual(["runtime_call"]);
  for (const probe of [probes.net, probes.owner]) expect(probe).not.toHaveBeenCalled();
  expect((probes.child.mock.calls as unknown as string[][]).filter(([exe]) => exe !== "tasklist")).toEqual([]);
});
it("A18 initializes without tool methods when no registration reaches the SDK", async () => {
  const s = await session({ preset: "core", entries: TOOLSETS.core.map((name) => `-${name}`).join(","), runtime: true });
  expect(s.client.getServerCapabilities()).not.toHaveProperty("tools");
  await expect(s.names()).rejects.toMatchObject({ code: -32601 });
  await expect(call(s.client, "wb_diag_menu", { nope: 1 })).rejects.toMatchObject({ code: -32601 });
  expect(s.ran).toEqual([]);
});
it("A19 passes never-offered names to the SDK, including prototype names", async () => {
  const full = await session();
  const core = await session({ preset: "core" });
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "__defineGetter__", "no_such_tool"]) {
    const base = await result(full.client, name);
    expect(base).toEqual(name === "no_such_tool" ? notFound(name) : error(`MCP error -32602: Tool ${name} disabled`));
    expect(await result(core.client, name)).toEqual(base);
  }
  expect([...full.ran, ...core.ran]).toEqual([]);
});
it("A19b admits an unclassified SDK registration under all and drops it under core", async () => {
  probes.extra = true;
  const full = await session({ lane: "W1" });
  const core = await session({ lane: "W1", preset: "core" });
  expect(await full.names()).toContain("zz_unclassified");
  expect(await result(full.client, "zz_unclassified")).toEqual({ isError: false, text: "ran" });
  expect(full.ran).toEqual(["zz_unclassified"]);
  expect(await core.names()).not.toContain("zz_unclassified");
  await expect(call(core.client, "zz_unclassified")).rejects.toMatchObject(toolsetError("zz_unclassified"));
  expect(core.ran).toEqual([]);
});
it("A20 diagnoses the actual tool count for all, core, a profile and a one-tool session", async () => {
  for (const [settings, label, expected] of [
    [{}, "all", baseline().length],
    [{ preset: "core" }, "core", TOOLSETS.core.length],
    [{ profile: "test" }, "all", PINNED_WITHOUT_WRITE_ROOTS.length],
    [{ preset: "core", entries: TOOLSETS.core.filter((name) => name !== "wb_diagnose").map((name) => `-${name}`).join(",") }, "core", 1],
  ] as const) {
    const s = await session(settings);
    const names = await s.names();
    expect(names).toHaveLength(expected);
    const reply = await result(s.client, "wb_diagnose");
    expect(reply.isError).toBe(false);
    expect(reply.text.split("\n").find((line) => line.startsWith("- **Toolset:**"))).toBe(`- **Toolset:** ${label}, ${names.length} tools`);
  }
});
