import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Socket } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { formatDialogs, type DialogProbe, type WinInfo } from "../../src/watchdog/signals.js";
import { registerWbEditorTools, sameWorld } from "../../src/tools/wb-editor.js";
import type { Config } from "../../src/config.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";
import { ownWorkbench } from "../helpers/own-workbench.js";

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

function mockWorkbench(handler: (apiFunc: string, params: Record<string, unknown>) => unknown) {
  const open = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => {
      const buf = Buffer.concat(chunks);
      let offset = decodeInt32LE(buf, 0).bytesRead;
      offset += decodePascalString(buf, offset).bytesRead;
      offset += decodePascalString(buf, offset).bytesRead;
      const { APIFunc, ...params } = JSON.parse(decodePascalString(buf, offset).value);
      const answer = handler(APIFunc, params);
      if (answer !== undefined) socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify(answer))]));
    });
  });
  server.listen(0);
  const addr = server.address();
  return {
    port: addr && typeof addr !== "string" ? addr.port : 0,
    close: () => new Promise<void>((res) => {
      server.close(() => res());
      for (const s of open) s.destroy();
    }),
  };
}

let mock: ReturnType<typeof mockWorkbench> | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function setup(handler: (apiFunc: string, params: Record<string, unknown>) => unknown) {
  let opening = false;
  mock = mockWorkbench((f, p) => {
    const answer = handler(f, p);
    opening ||= p.action === "openResource";
    return answer === undefined && f === "EMCP_WB_GetState" && !opening ? { status: "ok", mode: "edit" } : answer;
  });
  const client = new WorkbenchClient("127.0.0.1", mock.port);
  ownWorkbench(client, 4242);
  client.worldProbe = { netstat: async () => "Active Connections\r\n", titles: async () => ({ unavailable: "not reached" }) };
  const tools: Record<string, { description: string; run: Handler }> = {};
  registerWbEditorTools(
    { registerTool: (n: string, d: { description: string }, h: Handler) => (tools[n] = { description: d.description, run: h }) } as unknown as McpServer,
    client,
    {} as Config
  );
  return { client, tool: tools.wb_open_resource, port: mock.port };
}

describe("wb_open_resource", () => {
  it("the description warns about the Loading world dialog and says to wb_save first", () => {
    const { description } = setup(() => undefined).tool;
    expect(description).toContain("\"Loading world\"");
    expect(description).toContain("Run wb_save first");
  });

  const timedOut = async (probe: () => Promise<DialogProbe[]>, path = "Worlds/Other.ent") => {
    const t = setup(() => undefined);
    let opening = false;
    t.client.dialogProbe = async () => (opening ? probe() : []);
    const call = t.client.call.bind(t.client);
    vi.spyOn(t.client, "call").mockImplementation((f, p, o) => {
      opening ||= p?.action === "openResource";
      return call(f, p, { ...o, timeout: 300 });
    });
    return t.tool.run({ path });
  };

  it("a timeout tells the user the Loading world dialog is probably waiting", async () => {
    const r = await timedOut(async () => [{ pid: 4242, dialogs: [{ hwnd: 1, cls: "Qt683QWindowIcon", text: "Loading world" }] }]);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Error opening resource:");
    expect(r.content[0].text).toContain("Workbench PID 4242 has a dialog open");
    expect(r.content[0].text).toContain("A timeout here usually means Workbench is showing the \"Loading world\" dialog");
    expect(r.content[0].text).toContain("use wb_save before opening another world");
  });

  it("a probe that could not run is reported, and the Loading world hint stays for a world", async () => {
    const note = "dialog check unavailable: only Windows can be checked";
    const hint = "usually means Workbench is showing the \"Loading world\" dialog";
    const world = await timedOut(async () => [{ pid: 4242, unavailable: "only Windows can be checked" }]);
    expect(world.content[0].text).toContain(`Workbench PID 4242 (${note})`);
    expect(world.content[0].text).toContain(hint);
    const prefab = await timedOut(async () => [{ pid: 4242, unavailable: "only Windows can be checked" }], "Prefabs/X.et");
    expect(prefab.content[0].text).toContain(note);
    expect(prefab.content[0].text).not.toContain(hint);
    const threw = await timedOut(() => Promise.reject(new Error("boom")));
    expect(threw.content[0].text).toContain("(dialog check unavailable: boom)");
    expect(threw.content[0].text).toContain(hint);
  });

  it("the Loading world hint is only for .ent paths and only when no other dialog was named", async () => {
    const t = setup(() => undefined);
    const timeout = (dialogs: DialogProbe[]) =>
      vi.spyOn(t.client, "call").mockRejectedValue(new WorkbenchError(["timed out", formatDialogs(dialogs)].join("\n"), "TIMEOUT", dialogs));
    const win = (text: string, cls: string): WinInfo => ({ hwnd: 1, cls, text });
    const hinted = async (path: string) => (await t.tool.run({ path })).content[0].text.includes("usually means");

    timeout([{ pid: 1, dialogs: [] }]);
    expect(await hinted("Prefabs/X.et")).toBe(false);
    expect(await hinted("Worlds/Other.ent")).toBe(true);
    timeout([{ pid: 1, dialogs: [win("Script Authorization Required", "#32770")] }]);
    expect(await hinted("Worlds/Other.ent")).toBe(false);
    timeout([{ pid: 1, dialogs: [win("Loading world", "Qt683QWindowIcon")] }]);
    expect(await hinted("Worlds/Other.ent")).toBe(true);
    expect(await hinted("Prefabs/X.et")).toBe(false);
  });

  it("the hint follows the structured dialog probe, not the message text", async () => {
    const t = setup(() => undefined);
    const hinted = async () => (await t.tool.run({ path: "Worlds/Other.ent" })).content[0].text.includes("usually means");
    const dialogs: DialogProbe[] = [{ pid: 1, dialogs: [{ hwnd: 1, cls: "#32770", text: "Script Authorization Required" }] }];
    vi.spyOn(t.client, "call").mockRejectedValue(new WorkbenchError("timed out", "TIMEOUT", dialogs));
    expect(await hinted()).toBe(false);
    vi.spyOn(t.client, "call").mockRejectedValue(new WorkbenchError("timed out", "TIMEOUT", undefined));
    expect(await hinted()).toBe(true);
  });

  it("a timeout on the obsolete-structure prompt explains it and what each answer does", async () => {
    const t = setup(() => undefined);
    const win = (text: string, body: string): WinInfo => ({ hwnd: 1, cls: "#32770", text, children: [{ hwnd: 2, cls: "Static", text: body }] });
    const OBSOLETE = "File data structure of the world is obsolete and needs to be changed. Do you want to change it now?";
    const timeout = (dialogs: DialogProbe[]) =>
      vi.spyOn(t.client, "call").mockRejectedValue(new WorkbenchError(["timed out", formatDialogs(dialogs)].join("\n"), "TIMEOUT", dialogs));
    const text = async (path: string) => (await t.tool.run({ path })).content[0].text;

    timeout([{ pid: 1, dialogs: [win("Enfusion Workbench", OBSOLETE)] }]);
    const hint = await text("Worlds/New.ent");
    expect(hint).toContain("older version");
    expect(hint).toContain("<Name>_Layers");
    expect(hint).toContain("The user must answer it in Workbench");
    expect(hint).toContain("No loads the world as it is, Yes converts it in memory");
    expect(hint).toContain("next save may write the old layout again");
    expect(hint).toContain("wb_resources createWorld");
    expect(hint).not.toContain("usually means");
    expect(hint).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
    expect(await text("Prefabs/X.et")).not.toContain("older version");
    timeout([{ pid: 1, dialogs: [{ hwnd: 1, cls: "Qt683QWindowIcon", text: "Loading world" }] }]);
    const loading = await text("Worlds/New.ent");
    expect(loading).toContain("usually means Workbench is showing the \"Loading world\" dialog");
    expect(loading).not.toContain("older version");
    timeout([{ pid: 1, dialogs: [win("Script Authorization Required", "Authorize")] }]);
    const other = await text("Worlds/New.ent");
    expect(other).not.toContain("older version");
    expect(other).not.toContain("usually means");
  });

  it("the description says the obsolete-structure prompt is explained in the reply", () => {
    const { description } = setup(() => undefined).tool;
    expect(description).toContain("File data structure of the world is obsolete");
    expect(description).toContain("wb_resources createWorld");
  });

  it("another error carries no dialog hint", async () => {
    const t = setup(() => ({ status: "error", message: "Workbench could not open: X.ent" }));
    const r = await t.tool.run({ path: "X.ent" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain("Loading world");
  });
});

describe("wb_open_resource names the world Workbench reports after a .ent open", () => {
  const REPORTED = "$TestAddon:Worlds/A.ent";
  const ABS = "D:/work/addon/Worlds/A.ent";
  const PORT_LINE = (port: number) => `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    4242\r\n`;

  function world(over: Partial<Record<"open" | "worldInfo" | "state", () => unknown>> = {}) {
    const sent: string[] = [];
    const t = setup((f, p) => {
      sent.push(f === "EMCP_WB_EditorControl" ? `${f}:${p.action}` : f);
      if (f === "EMCP_WB_GetState") return over.state && sent.some((s) => s.endsWith(":openResource")) ? over.state() : { status: "ok", mode: "edit", entityCount: 174312, currentSubScene: 2 };
      if (p.action === "worldInfo") return over.worldInfo ? over.worldInfo() : { status: "ok", worldPath: REPORTED, absPath: ABS, prefabEditMode: 0, gameMode: 0 };
      if (p.action === "openResource") return over.open ? over.open() : { status: "ok", message: "Opened resource" };
      return { status: "ok" };
    });
    t.client.ownerProbe.listeners = async () => "";
    return { ...t, sent, opens: () => sent.filter((s) => s.endsWith(":openResource")).length, run: (requested = "Worlds/A.ent") => t.tool.run({ path: requested }) };
  }

  it("names the reported path, the absolute path, the entity count and the sub-scene", async () => {
    const w = world();
    const r = await w.run();
    expect(r.isError).toBeUndefined();
    const text = r.content[0].text;
    expect(text).toContain("Opened: Worlds/A.ent");
    expect(text).toContain(`- **World path:** ${REPORTED}`);
    expect(text).toContain(`- **Absolute path:** ${ABS}`);
    expect(text).toContain("- **Entity count:** 174312");
    expect(text).toContain("- **Sub-scene:** 2");
    expect(w.sent).toEqual(["EMCP_WB_GetState", "EMCP_WB_EditorControl:openResource", "EMCP_WB_EditorControl:worldInfo", "EMCP_WB_GetState"]);
  });

  it("leaves out the absolute path when Workbench resolves none", async () => {
    const r = await world({ worldInfo: () => ({ status: "ok", worldPath: REPORTED, absPath: "" }) }).run();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(`- **World path:** ${REPORTED}`);
    expect(r.content[0].text).not.toContain("Absolute path");
  });

  it("requested A, Workbench reports B: an error naming both", async () => {
    const w = world({ worldInfo: () => ({ status: "ok", worldPath: "$TestAddon:Worlds/B.ent", absPath: "D:/work/addon/Worlds/B.ent" }) });
    const r = await w.run("Worlds/A.ent");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The requested world is not the one open");
    expect(r.content[0].text).toContain("Requested: Worlds/A.ent");
    expect(r.content[0].text).toContain("Workbench reports: $TestAddon:Worlds/B.ent");
    expect(r.content[0].text).not.toContain("**Resource Opened**");
    expect(w.opens()).toBe(1);
  });

  it.each([
    ["relative", "Worlds/A.ent"],
    ["backslashes", "Worlds\\A.ent"],
    ["case", "WORLDS/a.ENT"],
    ["{GUID} prefix", "{AAAAAAAAAAAAAAAA}Worlds/A.ent"],
    ["$addon: prefix", "$TestAddon:Worlds/A.ent"],
    ["$addon: prefix, other case", "$testaddon:worlds/a.ent"],
    ["absolute, compared with the absolute path", "D:/work/addon/Worlds/A.ent"],
    ["absolute with backslashes and case", "d:\\WORK\\Addon\\worlds\\a.ent"],
  ])("a request in this form names the open world: %s", async (_form, requested) => {
    const r = await world().run(requested);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(`- **World path:** ${REPORTED}`);
  });

  it.each([
    ["another file", "Worlds/B.ent"],
    ["another folder", "Other/Worlds/A.ent"],
    ["another addon prefix", "$OtherAddon:Worlds/A.ent"],
    ["an absolute path of another file", "D:/work/addon/Worlds/B.ent"],
    ["an absolute path in another folder", "E:/elsewhere/Worlds/A.ent"],
  ])("a request for %s is an error", async (_form, requested) => {
    const r = await world().run(requested);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The requested world is not the one open");
    expect(r.content[0].text).toContain(`Requested: ${requested}`);
  });

  it("an absolute request with no resolved absolute path matches by its tail", async () => {
    const w = () => world({ worldInfo: () => ({ status: "ok", worldPath: REPORTED, absPath: "" }) });
    expect((await w().run("D:/work/addon/Worlds/A.ent")).isError).toBeUndefined();
    expect((await w().run("D:/work/addon/Worlds/B.ent")).isError).toBe(true);
  });

  it("an empty reported path after an ok open is an error", async () => {
    const r = await world({ worldInfo: () => ({ status: "ok", worldPath: "", absPath: "" }) }).run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("reports no world path");
    expect(r.content[0].text).not.toContain("**Resource Opened**");
  });

  it.each([
    ["worldInfo is refused by an old handler", { worldInfo: () => ({ status: "error", message: "Unknown action: worldInfo. Valid: play, stop" }) }],
    ["worldInfo fails", { worldInfo: () => ({ status: "error", message: "boom" }) }],
    ["the state read fails", { state: () => ({ status: "error", message: "boom" }) }],
  ])("when %s, the reply says the open was sent but not confirmed, and the open is not repeated", async (_n, over) => {
    const w = world(over);
    const r = await w.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The open was sent to Workbench but the world could not be confirmed");
    expect(r.content[0].text).not.toContain("**Resource Opened**");
    expect(w.opens()).toBe(1);
  });

  it("a follow-up read that times out is an error and the open is not repeated", async () => {
    const w = world({ worldInfo: () => undefined });
    const call = w.client.call.bind(w.client);
    vi.spyOn(w.client, "call").mockImplementation((f, p, o) => call(f, p, { ...o, timeout: 300 }));
    w.client.dialogProbe = async () => [];
    const r = await w.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The open was sent to Workbench but the world could not be confirmed");
    expect(w.opens()).toBe(1);
  });

  it("a failed open sends no follow-up read, replies as before, and the world stays marked stale", async () => {
    const w = world({ open: () => ({ status: "error", message: "Workbench could not open: Worlds/NoSuch.ent" }) });
    w.client.worldProbe = { netstat: async () => PORT_LINE(w.port), titles: async () => ({ wins: [] }) };
    const r = await w.run("Worlds/NoSuch.ent");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Error opening resource: ");
    expect(r.content[0].text).toContain("Workbench could not open");
    expect(w.sent).toEqual(["EMCP_WB_GetState", "EMCP_WB_EditorControl:openResource"]);
    await expect(w.client.call("EMCP_WB_GetState")).rejects.toThrow("Refused");
    expect(w.sent).toEqual(["EMCP_WB_GetState", "EMCP_WB_EditorControl:openResource"]);
  });

  it.each(["Scripts/Game/X.c", "Prefabs/X.et"])("a non-world open of %s reads the mode, sends one write and replies as before", async (path) => {
    const w = world({ open: () => ({ status: "ok", message: "Opened in the editor" }) });
    const r = await w.run(path);
    expect(r.isError).toBeUndefined();
    expect(w.sent).toEqual(["EMCP_WB_GetState", "EMCP_WB_EditorControl:openResource"]);
    expect(r.content[0].text).toContain(`**Resource Opened**\n\nOpened: ${path}\nOpened in the editor`);
    expect(r.content[0].text).not.toContain("World path");
  });

  it("the description names the new reply and the mismatch error", () => {
    const { description } = world().tool;
    expect(description).toContain("the reply names the world path Workbench reports");
    expect(description).toContain("the entity count and the sub-scene");
    expect(description).toContain("an error when Workbench reports a different world than the one requested");
    expect(description).not.toMatch(/B-\d+|F3\.\d+/);
  });
});

describe("sameWorld", () => {
  it.each([
    ["Worlds/A.ent", "$T:Worlds/A.ent", "", true],
    ["{AAAAAAAAAAAAAAAA}Worlds/A.ent", "{AAAAAAAAAAAAAAAA}Worlds/A.ent", "", true],
    ["{AAAAAAAAAAAAAAAA}Worlds/A.ent", "{BBBBBBBBBBBBBBBB}Worlds/A.ent", "", false],
    ["{AAAAAAAAAAAAAAAA}Worlds/A.ent", "$T:Worlds/A.ent", "", true],
    ["$T:Worlds/A.ent", "$U:Worlds/A.ent", "", false],
    ["Worlds/A.ent", "$T:Worlds/B.ent", "", false],
    ["/Worlds/A.ent", "$T:Worlds/A.ent", "", true],
  ])("%s against %s (abs %j) is %s", (requested, reported, abs, expected) => {
    expect(sameWorld(requested, reported, abs)).toBe(expected);
  });
});

describe("wb_open_resource without the MCP handlers", () => {
  function bare() {
    const sent: { f: string; p: Record<string, unknown> }[] = [];
    const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (c) => chunks.push(c));
      socket.on("end", () => {
        const buf = Buffer.concat(chunks);
        let offset = decodeInt32LE(buf, 0).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        const { APIFunc, ...p } = JSON.parse(decodePascalString(buf, offset).value);
        sent.push({ f: APIFunc, p });
        socket.end(APIFunc === "OpenResource" ? Buffer.concat([encodePascalString("Ok"), encodePascalString('{"Opened":true}')]) : encodePascalString("Undefined API func"));
      });
    });
    server.listen(0);
    const client = new WorkbenchClient("127.0.0.1", (server.address() as { port: number }).port);
    ownWorkbench(client, 4242);
    client.worldProbe = { netstat: async () => "Active Connections\r\n", titles: async () => ({ unavailable: "not reached" }) };
    const tools: Record<string, Handler> = {};
    registerWbEditorTools({ registerTool: (n: string, _d: unknown, h: Handler) => (tools[n] = h) } as unknown as McpServer, client, {} as Config);
    return { sent, run: tools.wb_open_resource, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it("opens a resource that is not a world with the built-in OpenResource", async () => {
    const b = bare();
    try {
      const r = await b.run({ path: "Scripts/Game/My.c" });
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Resource Opened**");
      expect(r.content[0].text).toContain("OpenResource");
      expect(b.sent.filter((s) => s.f === "OpenResource")).toEqual([{ f: "OpenResource", p: { ResourceName: "Scripts/Game/My.c" } }]);
    } finally { await b.close(); }
  });

  it("uses OpenResource when only the open handler is missing from the bundle", async () => {
    const seen: string[] = [];
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.probeMode = async () => "edit";
    client.call = (async (f: string) => {
      seen.push(f);
      if (f === "OpenResource") return { Opened: true };
      throw new WorkbenchError("Undefined API func", "API_ERROR");
    }) as never;
    const tools: Record<string, Handler> = {};
    registerWbEditorTools({ registerTool: (n: string, _d: unknown, h: Handler) => (tools[n] = h) } as unknown as McpServer, client, {} as Config);
    expect((await tools.wb_open_resource({ path: "Scripts/Game/My.c" })).content[0].text).toContain("**Resource Opened**");
    expect(seen).toEqual(["EMCP_WB_EditorControl", "OpenResource"]);
    client.checkWorldOpen = async () => ({ warn: "" });
    seen.length = 0;
    expect((await tools.wb_open_resource({ path: "Worlds/My.ent" })).isError).toBe(true);
    expect(seen).not.toContain("OpenResource");
  });

  it("refuses a world: OpenResource is not sent", async () => {
    const b = bare();
    try {
      const r = await b.run({ path: "Worlds/My.ent" });
      expect(r.isError).toBe(true);
      expect(b.sent.some((s) => s.f === "OpenResource")).toBe(false);
    } finally { await b.close(); }
  });
});
