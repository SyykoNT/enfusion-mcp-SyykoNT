import { afterAll, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { registerWbEditorTools } from "../../src/tools/wb-editor.js";
import type { Config } from "../../src/config.js";
import { ownWorkbench } from "../helpers/own-workbench.js";

type Result = { content: { text: string }[]; isError?: boolean };

function setup(mode = "edit", ping = mode) {
  const client = new WorkbenchClient("127.0.0.1", 5775);
  ownWorkbench(client);
  client.worldProbe = { netstat: async () => "Active Connections\r\n", titles: async () => ({ wins: [] }) };
  const sent: string[] = [];
  let opened = "";
  const env = { openFails: false };
  vi.spyOn(client as unknown as { rawCall: (f: string, p: Record<string, unknown>) => Promise<unknown> }, "rawCall").mockImplementation(async (f, p) => {
    sent.push(f === "EMCP_WB_EditorControl" ? `${f}:${p.action}` : f);
    const read = f === "EMCP_WB_GetState" ? mode : f === "EMCP_WB_Ping" ? ping : undefined;
    if (read === "throw") throw new WorkbenchError("Response too large", "PROTOCOL_ERROR");
    if (read !== undefined) return read === "error" ? { status: "error", message: "boom" } : { status: "ok", mode: read };
    if (p.action === "openResource" && env.openFails) return { status: "error", message: `Workbench could not open: ${p.path}` };
    if (p.action === "openResource") opened = String(p.path);
    if (p.action === "worldInfo") return { status: "ok", worldPath: `$Test:${opened}`, absPath: "" };
    return { status: "ok", message: "done" };
  });
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  registerWbEditorTools({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => (tools[n] = h) } as unknown as McpServer, client, {} as Config);
  const mutations = () => sent.filter((s) => /:(undo|redo|openResource)$/.test(s));
  return { client, tools, sent, env, mutations };
}

const CALLS: [string, string, Record<string, unknown>][] = [
  ["undo", "wb_undo_redo", { action: "undo" }],
  ["redo", "wb_undo_redo", { action: "redo" }],
  ["a world open", "wb_open_resource", { path: "Worlds/A.ent" }],
  ["a non-world open", "wb_open_resource", { path: "Prefabs/A.et" }],
];

describe.each(CALLS)("%s", (_name, tool, args) => {
  it("is refused in Play with the existing refusal text and zero mutating calls", async () => {
    const s = setup("game");
    const r = await s.tools[tool](args);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Workbench is in play mode (read just now). Call wb_stop first, or wait for the play test to end.");
    expect(s.mutations()).toEqual([]);
  });

  it("goes ahead in Edit, with the mode read right before the write", async () => {
    const s = setup("edit");
    expect((await s.tools[tool](args)).isError).toBeUndefined();
    expect(s.mutations()).toHaveLength(1);
    expect(s.sent[s.sent.indexOf(s.mutations()[0]) - 1]).toBe("EMCP_WB_GetState");
  });

  it.each(["throw", "error", "strange"])("sends no mutation when the mode read is %s", async (mode) => {
    const s = setup(mode);
    expect((await s.tools[tool](args)).isError).toBe(true);
    expect(s.mutations()).toEqual([]);
  });
});

describe("with no world open", () => {
  it.each(["Worlds/First.ent", "Prefabs/A.et"])("%s opens", async (path) => {
    const s = setup("no_world");
    expect((await s.tools.wb_open_resource({ path })).isError).toBeUndefined();
    expect(s.mutations()).toHaveLength(1);
  });

  it("undo is refused", async () => {
    const s = setup("no_world");
    expect((await s.tools.wb_undo_redo({ action: "undo" })).content[0].text).toContain("no world is open");
    expect(s.mutations()).toEqual([]);
  });
});

describe("the earlier refusals stay before anything is sent", () => {
  it("refuses a .gproj with no NET call", async () => {
    const s = setup("game");
    expect((await s.tools.wb_open_resource({ path: "addon.gproj" })).isError).toBe(true);
    expect(s.sent).toEqual([]);
  });

  it.each([
    ["an unsaved world", "The world open in Workbench", async (c: WorkbenchClient) => vi.spyOn(c, "checkWorldOpen").mockResolvedValue({ refuse: "The world open in Workbench has unsaved changes" })],
    ["an unsaved layer", "this MCP created a layer", async (c: WorkbenchClient) => vi.spyOn(c, "checkWorldOpen").mockResolvedValue({ refuse: "Refused: this MCP created a layer" })],
  ])("refuses %s with no NET call", async (_n, text, arrange) => {
    const s = setup("edit");
    await arrange(s.client);
    expect((await s.tools.wb_open_resource({ path: "Worlds/A.ent" })).content[0].text).toContain(text);
    expect(s.sent).toEqual([]);
  });
});

const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const projects: string[] = [];
afterAll(() => projects.forEach((d) => rmSync(d, { recursive: true, force: true })));

function project(handler: "bundled" | "old" | "none") {
  const dir = mkdtempSync(join(tmpdir(), "emcp-ping-"));
  projects.push(dir);
  const to = join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP");
  mkdirSync(to, { recursive: true });
  if (handler !== "none") cpSync(join(bundled, "EMCP_WB_Ping.c"), join(to, "EMCP_WB_Ping.c"));
  if (handler === "old") writeFileSync(join(to, "EMCP_WB_Ping.c"), "// answers edit during Play\n");
  return dir;
}

describe("after a refused open has left the world stale", () => {
  async function stale(ping: string, handler: "bundled" | "old" | "none" = "bundled", created = Date.now() + 60_000) {
    const s = setup("edit", ping);
    ownWorkbench(s.client, 4242, `ArmaReforgerWorkbenchSteamDiag.exe -gproj "${join(project(handler), "addon.gproj")}"`, created);
    s.client.worldProbe = { netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4242\r\n", titles: async () => ({ wins: [] }) };
    s.env.openFails = true;
    await s.tools.wb_open_resource({ path: "Worlds/NoSuch.ent" });
    s.env.openFails = false;
    s.sent.length = 0;
    return s;
  }

  it("the recovering open reads the mode with Ping, never GetState, and goes ahead in Edit", async () => {
    const s = await stale("edit");
    expect((await s.tools.wb_open_resource({ path: "Worlds/A.ent" })).isError).toBeUndefined();
    expect(s.sent.slice(0, 2)).toEqual(["EMCP_WB_Ping", "EMCP_WB_EditorControl:openResource"]);
  });

  it.each(["game", "throw", "error", "strange"])("sends no open when that read is %s", async (ping) => {
    const s = await stale(ping);
    expect((await s.tools.wb_open_resource({ path: "Worlds/A.ent" })).isError).toBe(true);
    expect(s.sent).toEqual(["EMCP_WB_Ping"]);
  });

  it.each<[string, "bundled" | "old" | "none", number | undefined, string]>([
    ["an older Ping, which answers edit during Play", "old", undefined, "is not shown to be this MCP version's"],
    ["no Ping in its project", "none", undefined, "is not shown to be this MCP version's"],
    ["a Ping written after the Workbench started", "bundled", 1_000, "changed after that Workbench started"],
  ])("refuses the recovery open with %s, and reads nothing from it", async (_n, handler, created, why) => {
    const s = await stale("edit", handler, created);
    const r = await s.tools.wb_open_resource({ path: "Worlds/A.ent" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(why);
    expect(r.content[0].text).toContain("Restart Workbench instead. Nothing was sent.");
    expect(s.sent).toEqual([]);
  });

  it("undo stays refused, with nothing sent", async () => {
    const s = await stale("edit");
    expect((await s.tools.wb_undo_redo({ action: "undo" })).isError).toBe(true);
    expect(s.sent).toEqual([]);
  });
});
