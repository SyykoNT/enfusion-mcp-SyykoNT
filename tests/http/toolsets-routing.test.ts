import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PINNED_PROFILE_TOOLS } from "../helpers/profile-tools.js";
import { send, tempDir } from "./helpers.js";
import type { startHttpServer } from "../../src/http/server.js";

const seen = vi.hoisted(() => ({
  ran: [] as string[],
  running: undefined as Awaited<ReturnType<typeof startHttpServer>> | undefined,
  tokenDir: "",
}));
vi.mock("../../src/http/server.js", async (original) => {
  const m = await original<typeof import("../../src/http/server.js")>();
  return {
    ...m,
    startHttpServer: async (options: Parameters<typeof m.startHttpServer>[0]) =>
      (seen.running = await m.startHttpServer({ ...options, port: 0, tokenDir: seen.tokenDir })),
  };
});
vi.mock("../../src/server.js", async (original) => {
  const m = await original<typeof import("../../src/server.js")>();
  return {
    registerTools(...args: Parameters<typeof m.registerTools>) {
      const [server] = args;
      const register = server.registerTool.bind(server) as (...rest: unknown[]) => unknown;
      server.registerTool = ((name: string, def: unknown) => register(name, def, () => {
        seen.ran.push(name);
        throw new Error("unexpected handler entry in a route test");
      })) as typeof server.registerTool;
      m.registerTools(...args);
    },
  };
});

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await seen.running?.close();
  seen.running = undefined;
  seen.ran.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type Settings = { preset?: string; entries?: string; coalition?: boolean; runtime?: boolean; profileLane?: string; writeRoots?: boolean };
async function start({ preset, entries, coalition, runtime, profileLane, writeRoots }: Settings = {}) {
  await seen.running?.close();
  seen.running = undefined;
  vi.resetModules();
  for (const key of Object.keys(process.env)) if (key.startsWith("ENFUSION_")) vi.stubEnv(key, undefined);
  const home = tempDir();
  seen.tokenDir = tempDir();
  const profileFile = join(home, "profiles.json");
  if (profileLane) {
    writeFileSync(profileFile, JSON.stringify({ project: { lane: profileLane, ...(writeRoots ? { writeRoots: [home] } : {}) } }));
    if (profileLane === "W2") {
      const lanesFile = join(home, "lanes.json");
      writeFileSync(lanesFile, JSON.stringify({ W2: { exe: "lane-two.exe", netApiPort: 1 } }));
      vi.stubEnv("ENFUSION_LANES_FILE", lanesFile);
    }
  }
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, ENFUSION_HTTP_PORT: "12345", ENFUSION_WB_AUTOWATCH: "off",
    ENFUSION_PROFILES_FILE: profileLane ? profileFile : undefined, ENFUSION_TOOLSET: preset, ENFUSION_TOOLS: entries,
    ENFUSION_COALITION_TOOLS: coalition ? "on" : undefined, ENFUSION_RUNTIME_CALLS: runtime ? "1" : undefined,
  })) vi.stubEnv(key, value);
  await import("../../src/index.js");
  const { port } = seen.running!;
  return { port, token: readFileSync(join(seen.tokenDir, "http-token"), "utf8"), path: profileLane ? "/mcp/project" : "/mcp" };
}
async function connect(settings?: Settings) {
  const { port, token, path } = await start(settings);
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return { client, names: async () => (await client.listTools()).tools.map((t) => t.name).sort() };
}

const before62: { all: string[]; coalition: string[] } = JSON.parse(readFileSync(new URL("./tools-62b6531.json", import.meta.url), "utf8"));
const ADDED = ["coalition_pr_synopsis", "mission_border", "mission_qa_lint", "audio_inspect", "capture_screenshot", "capture_sequence", "capture_viewport", "capture_windows", "script_check", "wb_control_action", "wb_controls", "wb_dialog_action", "wb_dialogs", "wb_layout_preview", "wb_native_probe", "wb_play_test", "wb_texture_import", "workshop_lookup", "workshop_publish", "world_diff"];
const RUNTIME = ["runtime_call", "runtime_inspect", "wb_diag_menu"];
const baseline = (coalition = false, runtime = false) =>
  [...before62.all, ...ADDED, "layer_edit", "mission_test_addon", ...(runtime ? RUNTIME : [])].filter((name) => coalition || ![...before62.coalition, "coalition_pr_synopsis", "mission_border", "mission_qa_lint", "mission_test_addon"].includes(name)).sort();
const combos = [[false, false, 91], [false, true, 94], [true, false, 104], [true, true, 107]] as const;
const { TOOLSETS } = await import("../../src/toolsets.js");

const call = (client: Client, name: string) => client.callTool({ name, arguments: {} });
const invalid = (text: string) => ({ code: -32602, message: `MCP error -32602: MCP error -32602: ${text}` });
const profileError = (name: string) => invalid(`Tool ${name} is not available in profile sessions; use a stdio session for it.`);
const toolsetError = (name: string) => invalid(`Tool ${name} is not available: this server's ENFUSION_TOOLSET or ENFUSION_TOOLS setting leaves it out.`);

it("refuses mission_test_addon in a Coalition-enabled HTTP profile before the handler", async () => {
  const parentDir = tempDir();
  const hash = () => createHash("sha256").update(JSON.stringify(readdirSync(parentDir))).digest("hex");
  const before = hash();
  const s = await connect({ profileLane: "W1", writeRoots: true, coalition: true });
  const name = "mission_test_addon";
  expect(await s.names()).not.toContain(name);
  await expect(s.client.callTool({ name, arguments: { name: "TestHooks", parentDir } })).rejects.toMatchObject(profileError(name));
  expect(seen.ran).toEqual([]);
  expect(hash()).toBe(before);
});

it.each(combos.flatMap(([c, r, n]) => [undefined, "all"].map((p) => [c, r, n, p] as const)))(
  "A3 lists the pinned HTTP names at COALITION=%s runtime=%s count=%i preset=%s",
  async (coalition, runtime, count, preset) => {
    const s = await connect({ coalition, runtime, preset });
    const names = await s.names();
    expect(names).toHaveLength(count);
    expect(names).toEqual(baseline(coalition, runtime));
  },
);
it.each([undefined, "-wb_close,+capture_screenshot,+audio_inspect"])("A4 narrows HTTP core with adjustments %j", async (entries) => {
  const s = await connect({ preset: "core", entries });
  expect(await s.names()).toEqual(baseline().filter((name) =>
    entries ? (TOOLSETS.core.includes(name) && name !== "wb_close") || name === "capture_screenshot" || name === "audio_inspect" : TOOLSETS.core.includes(name)));
});
it("A12 refuses a bad toolset on HTTP reload without quoting it", async () => {
  const { port, token } = await start();
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("ENFUSION_TOOLS", ",+SA1-TEST-MARKER-7f3a");
  const reply = await send(port, token);
  expect(reply.status).toBe(500);
  expect(JSON.parse(reply.body).error.message).toBe("Internal server error");
  expect(stderr.mock.calls).toEqual([[
    "[enfusion-mcp] ERROR: HTTP request failed: ENFUSION_TOOLS entry 2 is not +name or -name of a known tool. The server did not start: fix that entry in this server's MCP config and restart it.",
  ]]);
  expect(reply.body + JSON.stringify(stderr.mock.calls)).not.toContain("SA1-TEST");
  expect(seen.running!.sessions.size).toBe(0);
});
it("A13 cannot add any of the non-profile tools even with all switches on", async () => {
  const entries = baseline(true, true).filter((name) => !PINNED_PROFILE_TOOLS.includes(name)).map((name) => `+${name}`).join(",");
  const s = await connect({ preset: "all", entries, profileLane: "W1", writeRoots: true, coalition: true, runtime: true });
  expect(await s.names()).toEqual(PINNED_PROFILE_TOOLS);
});
it("A13 intersects an adjusted core with the authoritative routed profile", async () => {
  const s = await connect({ preset: "core", entries: "+workshop_publish,+capture_screenshot,+audio_inspect", profileLane: "W1", writeRoots: true });
  expect(await s.names()).toEqual(PINNED_PROFILE_TOOLS.filter((name) => TOOLSETS.core.includes(name)));
  for (const name of ["workshop_publish", "capture_screenshot", "audio_inspect"])
    await expect(call(s.client, name)).rejects.toMatchObject(profileError(name));
  expect(seen.ran).toEqual([]);
});
it("A14 retains the writer-without-roots refusal when the writer is added", async () => {
  const s = await connect({ entries: "+config_create", profileLane: "W1" });
  expect(await s.names()).not.toContain("config_create");
  await expect(call(s.client, "config_create")).rejects.toMatchObject(invalid("Tool config_create requires a profile with writeRoots or a stdio session."));
  expect(seen.ran).toEqual([]);
});
it("A14 retains the generic profile refusal for an added publisher", async () => {
  const s = await connect({ entries: "+workshop_publish", profileLane: "W1", writeRoots: true });
  expect(await s.names()).not.toContain("workshop_publish");
  await expect(call(s.client, "workshop_publish")).rejects.toMatchObject(profileError("workshop_publish"));
  expect(seen.ran).toEqual([]);
});
it("A14 checks the profile before the toolset for dropped and never-offered names", async () => {
  const s = await connect({ preset: "core", profileLane: "W1", writeRoots: true });
  expect((await s.names()).length).toBeGreaterThan(0);
  for (const name of ["workshop_publish", "runtime_call", "audio_inspect"])
    await expect(call(s.client, name)).rejects.toMatchObject(profileError(name));
  await expect(call(s.client, "config_create")).rejects.toMatchObject(toolsetError("config_create"));
  expect(seen.ran).toEqual([]);
});
it("A14 leaves the kept W2 wb_close profile lane refusal intact", async () => {
  const full = await connect({ profileLane: "W2" });
  const base = await call(full.client, "wb_close");
  expect(base).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("Refused on lane W2: wb_close under a profile") }] });
  await full.client.close();
  const narrow = await connect({ preset: "core", profileLane: "W2" });
  expect(await narrow.names()).toContain("wb_close");
  expect(await call(narrow.client, "wb_close")).toEqual(base);
  expect(seen.ran).toEqual([]);
});
it("A15 can remove a listed tool from a routed profile", async () => {
  const s = await connect({ entries: "-wb_diagnose", profileLane: "W1" });
  expect(await s.names()).not.toContain("wb_diagnose");
  await expect(call(s.client, "wb_diagnose")).rejects.toMatchObject(toolsetError("wb_diagnose"));
  expect(seen.ran).toEqual([]);
});
it.each([undefined, "W1"])("A18 exposes no tool methods for an empty HTTP set, profile lane %s", async (profileLane) => {
  const s = await connect({ preset: "core", entries: TOOLSETS.core.map((name) => `-${name}`).join(","), profileLane });
  expect(s.client.getServerCapabilities()).toMatchObject({ prompts: {}, resources: {} });
  expect(s.client.getServerCapabilities()).not.toHaveProperty("tools");
  const missing = { code: -32601, message: "MCP error -32601: Method not found" };
  await expect(s.names()).rejects.toMatchObject(missing);
  await expect(call(s.client, "wb_diagnose")).rejects.toMatchObject(missing);
  expect(seen.ran).toEqual([]);
});
