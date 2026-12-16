import { textureOwner } from "../fixtures/texture-owner.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { BoundPeer } from "../../src/workbench/client.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-lp-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const sys = vi.hoisted(() => ({ rows: [] as { pid: number; name: string; created: number; cmd?: string }[], signals: [] as unknown[][] }));
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()), readImageRowsSync: () => sys.rows }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  killPids: (...a: unknown[]) => void sys.signals.push(a),
  findPids: () => [],
}));

const { WorkbenchClient, invocationTools } = await import("../../src/workbench/client.js");
const { laneActingRefusal, netRefusal } = await import("../../src/utils/lane-acting.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerWbEditorTools } = await import("../../src/tools/wb-editor.js");
const { registerWbEntityTools } = await import("../../src/tools/wb-entities.js");
const { registerWbEntityDuplicate } = await import("../../src/tools/wb-entity-duplicate.js");
const { registerWbPrefabs } = await import("../../src/tools/wb-prefabs.js");
const { registerWbValidate } = await import("../../src/tools/wb-validate.js");
const { registerScenarioTools } = await import("../../src/tools/wb-scenario.js");
const { registerWbComponent } = await import("../../src/tools/wb-components.js");
const { registerWbClipboard } = await import("../../src/tools/wb-clipboard.js");
const { registerWbLayers } = await import("../../src/tools/wb-layers.js");
const { registerWbLocalization } = await import("../../src/tools/wb-localization.js");
const { registerWbScriptEditor } = await import("../../src/tools/wb-script-editor.js");
const { registerWbResources } = await import("../../src/tools/wb-resources.js");
const { registerWbProjects } = await import("../../src/tools/wb-projects.js");
const { registerCapture } = await import("../../src/tools/capture.js");
const { pidInstanceFile, writeInstance } = await import("../../src/utils/instances.js");

const root = mkdtempSync(join(tmpdir(), "emcp-lp-"));
const addon = join(root, "projects", "A");
mkdirSync(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
writeFileSync(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"), "// a handler\n");
writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "A"\n GUID "1111111111111111"\n}\n');
writeFileSync(join(addon, "P.et"), "GenericEntity {\n}\n");
writeFileSync(join(addon, "New.et"), "GenericEntity {\n}\n");
writeFileSync(join(addon, "P.et.meta"), 'MetaFileClass {\n Name "{2222222222222222}P.et"\n}\n');

const requests: { fn: string; params: Record<string, unknown> }[] = [];
const sockets: Socket[] = [];
const api = createServer((socket) => {
  sockets.push(socket);
  const chunks: Buffer[] = [];
  socket.on("data", (c) => chunks.push(c));
  socket.on("end", () => {
    const buf = Buffer.concat(chunks);
    let offset = decodeInt32LE(buf, 0).bytesRead;
    offset += decodePascalString(buf, offset).bytesRead;
    offset += decodePascalString(buf, offset).bytesRead;
    const { APIFunc, ...params } = JSON.parse(decodePascalString(buf, offset).value);
    requests.push({ fn: APIFunc, params });
    const reply = { status: "ok", mode: "edit", worldPath: "$A:W.ent", absPath: join(addon, "W.ent"), ancestorPath: "{3333333333333333}Prefabs/X.et",
      entityCount: 1, guards: 1, layerPath: "default", properties: [{ name: "position", value: "1 2 3" }, { name: "rotation", value: "0 0 0" }, { name: "parent", value: "(none)" }, { name: "children", value: "0" }] };
    socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify(reply))]));
  });
});
beforeAll(() => new Promise<void>((done) => api.listen(0, "127.0.0.1", done)));
afterAll(() => {
  for (const s of sockets) s.destroy();
  api.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const manifest = () =>
  (readdirSync(addon, { recursive: true }) as string[])
    .sort()
    .map((f) => `${f}:${statSync(join(addon, f)).isFile() ? createHash("sha256").update(readFileSync(join(addon, f))).digest("hex") : "dir"}`);

type Reply = { isError?: boolean; content: { text?: string }[] };
function setup(lane?: string) {
  const config = { lane, workbenchHost: "127.0.0.1", workbenchPort: (api.address() as AddressInfo).port, projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;
  const client = new WorkbenchClient("127.0.0.1", config.workbenchPort, config);
  client.worldProbe = { netstat: async () => "", titles: async () => ({ wins: [] }) };
  client.dialogProbe = async () => [];
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  const server = invocationTools({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, client);
  registerWbLaunch(server, config, client);
  registerWbEditorTools(server, client, config);
  registerWbEntityTools(server, client);
  registerWbEntityDuplicate(server, config, client);
  registerWbPrefabs(server, client, config);
  registerWbValidate(server, client);
  registerScenarioTools(server, client);
  registerWbComponent(server, client);
  registerWbClipboard(server, client);
  registerWbLayers(server, client, config);
  registerWbLocalization(server, client);
  registerWbScriptEditor(server, client);
  registerWbResources(server, client, config);
  registerWbProjects(server, client, {} as Config);
  client.portOwnerInfo = textureOwner(1, 1);
  return { tools, client, config };
}

const REFUSED: [string, Record<string, unknown>][] = [
  ["wb_play", {}],
  ["wb_stop", {}],
  ["wb_save", {}],
  ["wb_undo_redo", { action: "undo" }],
  ["wb_open_resource", { path: "Scripts/Game/X.c" }],
  ["wb_projects", { action: "open", name: "A" }],
  ["wb_cleanup", { modDir: addon }],
  ["wb_cleanup", { all: true }],
  ["wb_entity_create", { prefab: "{3333333333333333}Prefabs/X.et" }],
  ["wb_entity_delete", { name: "e" }],
  ["wb_entity_modify", { name: "e", action: "rename", value: "f" }],
  ["wb_entity_modify", { name: "e", action: "makeVisible" }],
  ["wb_entity_select", { action: "select", name: "e" }],
  ["wb_entity_select", { action: "clear" }],
  ["wb_entity_duplicate", { entityName: "e", destPath: "Prefabs/Copy.et", projectPath: addon, replaceInScene: true }],
  ["wb_component", { entityName: "e", action: "add", componentClass: "C" }],
  ["wb_clipboard", { action: "copy" }],
  ["wb_clipboard", { action: "paste" }],
  ["wb_layers", { action: "create", name: "L" }],
  ["wb_layers", { action: "toggleLock", layerPath: "L" }],
  ["wb_localization", { action: "insert", itemId: "I" }],
  ["wb_script_editor", { action: "setLine", line: 1, text: "x" }],
  ["wb_script_editor", { action: "openFile", path: "Scripts/Game/X.c" }],
  ["wb_resources", { action: "register", path: join(addon, "New.et") }],
  ["wb_resources", { action: "rebuild", path: "$A:P.et" }],
  ["wb_resources", { action: "open", path: "Scripts/Game/X.c" }],
  ["wb_prefabs", { action: "createTemplate", entityName: "e", templatePath: "Prefabs/N.et", projectPath: addon }],
  ["wb_prefabs", { action: "createChild", ancestor: "{3333333333333333}Prefabs/X.et", templatePath: "Prefabs/N.et", projectPath: addon }],
  ["wb_prefabs", { action: "setValue", prefabPath: "P.et", propertyKey: "coords", value: "1 2 3", projectPath: addon }],
  ["wb_prefabs", { action: "save", entityName: "e" }],
  ["wb_prefabs", { action: "locate", searchPath: "Prefabs/Weapons" }],
  ["wb_validate", { path: "Textures/T.edds" }],
  ["scenario_create", { type: "base", baseName: "B", baseFaction: "US", position: "0 0 0", patrolCount: 0 }],
];

beforeEach(() => {
  requests.length = 0;
  sys.rows = [];
  sys.signals.length = 0;
});

describe("acting paths on a lane that may not act", () => {
  it.each(REFUSED)("%s %j: refused, only reads sent, no signal, the addon unchanged", async (name, args) => {
    const { tools } = setup("W3");
    const before = manifest();
    const r = await tools[name](args);
    expect(r.content[0].text).toContain(name === "wb_cleanup" ? laneActingRefusal({ lane: "W3" }, "wb_cleanup removal")! : "PIN_UNBOUND: this session did not launch the run.");
    expect(r.isError).toBe(true);
    expect(requests.filter((q) => netRefusal({ lane: "W3" }, q.fn, q.params))).toEqual([]);
    expect(sys.signals).toEqual([]);
    expect(manifest()).toEqual(before);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["wb_entity_list", {}, "EMCP_WB_ListEntities"],
    ["wb_entity_inspect", { name: "e" }, "EMCP_WB_GetEntity"],
    ["wb_entity_select", { action: "getSelected" }, "EMCP_WB_SelectEntity"],
    ["wb_layers", { action: "list" }, "EMCP_WB_Layers"],
    ["wb_clipboard", { action: "hasCopied" }, "EMCP_WB_Clipboard"],
    ["wb_projects", { action: "list" }, "GetLoadedProjects"],
  ])("a read stays available: %s %j", async (name, args, fn) => {
    const { tools } = setup("W3");
    await tools[name](args);
    expect(requests.map((q) => q.fn)).toContain(fn);
  });

  it("lets every request through with no lane and on W1, and refuses an unknown function or a missing action elsewhere", () => {
    for (const lane of [undefined, "W1"]) expect(netRefusal({ lane }, "EMCP_WB_Exit", {})).toBeUndefined();
    for (const [fn, params] of [["EMCP_WB_Exit", {}], ["ReloadScripts", {}], ["EMCP_Mark_1", {}], ["toString", {}], ["EMCP_WB_Layers", {}], ["EMCP_WB_Resources", { action: "getInfo" }]] as const) {
      expect(netRefusal({ lane: "W3" }, fn, params), fn).toContain("Refused on lane W3:");
    }
  });

  it("sends nothing at all for a request that is not a read, whoever calls the client", async () => {
    const { client } = setup("W3");
    await expect(client.rawCall("EMCP_WB_Exit", { save: false })).rejects.toThrow("Refused on lane W3:");
    expect(requests).toEqual([]);
  });

  it.each(["W3", "W1", undefined])("an ordinary Node bound peer cannot authorize lane runtime on %s", async (lane) => {
    const { client } = setup(lane);
    const inspect = "EMCP_WB_RuntimeInspect";
    const exit = "EMCP_WB_Exit";
    const refuse = vi.fn(() => undefined);
    const peer: BoundPeer = {
      pid: 70, created: 7000, refuse,
      deps: {
        connection: async (c) => JSON.stringify({ LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: 70 }),
        proc: async () => ({ pid: 70, ppid: 1, cmd: "wb.exe", created: 7000 }),
      },
    };
    const sent = () => requests.map((q) => q.fn);
    if (lane === "W3") {
      const connections = sockets.length;
      await expect(client.rawCall(inspect, {})).rejects.toThrow("Refused on lane W3:");
      await expect(client.callBound(inspect, {}, peer)).rejects.toThrow("Refused on lane W3:");
      await expect(client.callBound(exit, {}, peer)).rejects.toThrow("Refused on lane W3:");
      expect(sockets).toHaveLength(connections);
      expect(sent()).toEqual([]);
      expect(refuse).not.toHaveBeenCalled();
      return;
    }

    await expect(client.rawCall(inspect, {})).resolves.toMatchObject({ status: "ok" });
    await expect(client.callBound(exit, {}, peer)).resolves.toMatchObject({ result: { status: "ok" } });
    await expect(client.callBound(inspect, {}, peer)).resolves.toMatchObject({ result: { status: "ok" } });
    expect(refuse).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual([inspect, exit, inspect]);
  });

  it("capture_screenshot and capture_sequence leave a Workbench window alone", async () => {
    const records = mkdtempSync(join(root, "records-"));
    writeInstance(pidInstanceFile(records, 4242), { kind: "workbench", name: "wb", pid: 4242, ownerPid: 999_996, ownerStartedAt: 1, ownerCreated: 1, startedAt: 1, exe: "wb.exe", port: 5777, created: 10 });
    const capture = vi.fn();
    const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
    const server = { registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer;
    registerCapture(server, setup("W3").config, {
      workbenchPids: () => [4242],
      proc: async () => ({ pid: 4242, ppid: 1, cmd: "", created: 10 }),
      workbenchRoot: records,
      clients: () => [],
      servers: () => [],
      home: root,
      helper: { capture, windows: async () => ({ wins: [{ hwnd: 5, cls: "Qt", text: "World Editor", visible: true }] }), foreground: async () => ({ pid: 1, hwnd: 1 }) } as never,
    });
    for (const name of ["capture_screenshot", "capture_sequence"]) {
      const r = await tools[name]({ windowId: "4242:5", maxDimension: 800, count: 2, intervalMs: 100, frames: false });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("Refused on lane W3:");
    }
    expect(capture).not.toHaveBeenCalled();
  });
});
