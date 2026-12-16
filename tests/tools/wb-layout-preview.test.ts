import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../../src/config.js";
import { pidInstanceFile, writeInstance, OWNER } from "../../src/utils/instances.js";
import { encodePng } from "../../src/utils/png.js";
import { WorkbenchClient, WorkbenchError, type BoundPeer, type WorkbenchCallOptions } from "../../src/workbench/client.js";
import { encodePascalString } from "../../src/workbench/protocol.js";
import { MAX_PATH_LENGTH, MAX_TRACKED, NOT_CREATED, registerWbLayoutPreview } from "../../src/tools/wb-layout-preview.js";
import type { CaptureDeps } from "../../src/tools/capture.js";
import { makeFakeStack } from "../pak/fake-stack.js";
import { MARK, PID, apiError, harness, listening, type Harness, type HarnessOptions } from "./reload-harness.js";
import { OWN_CMD, ownWorkbench } from "../helpers/own-workbench.js";

const net = vi.hoisted(() => ({ respond: (_func: string): Buffer | undefined => undefined }));
vi.mock("node:net", async (orig) => {
  const { EventEmitter } = await import("node:events");
  class Socket extends EventEmitter {
    localAddress = "127.0.0.1";
    localPort = 50_000;
    remoteAddress = "127.0.0.1";
    remotePort = 0;
    connect(port: number, _host: string, done: () => void) {
      this.remotePort = port;
      queueMicrotask(done);
    }
    end(request: Buffer) {
      const func = /"APIFunc":"([^"]+)"/.exec(request.toString("utf8"))?.[1] ?? "";
      setImmediate(() => {
        this.emit("data", net.respond(func));
        this.emit("end");
      });
    }
    destroy() {}
  }
  return { ...(await orig<typeof import("node:net")>()), Socket };
});

const source = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const HANDLER = source("mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_LayoutOverlay.c");
const body = (text: string, name: string) => text.slice(text.indexOf(name), text.indexOf("\n\t}\n", text.indexOf(name)));

describe("handler source (D1, D1a, D1b)", () => {
  it("has no BOM and is the whole manifest change (a bundled .c file)", () => {
    expect(readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_LayoutOverlay.c", import.meta.url)).subarray(0, 3).toString("hex")).not.toBe("efbbbf");
    expect(HANDLER).toContain("class EMCP_WB_LayoutOverlay : NetApiHandler");
  });

  it("D1: one CreateWidgets, RemoveFromHierarchy only over the tracked list, none of the banned classes, weak tracking", () => {
    expect(HANDLER.match(/CreateWidgets\(/g)).toHaveLength(1);
    expect(HANDLER.match(/RemoveFromHierarchy\(/g)).toHaveLength(1);
    const removing = body(HANDLER, "protected static int RemoveTracked()");
    expect(removing).toContain("foreach (Widget widget : s_aTracked)");
    expect(removing).toContain("widget.RemoveFromHierarchy();");
    expect(HANDLER.match(/RemoveTracked\(\)/g)).toHaveLength(4);
    for (const banned of ["FileIO", "System.", "MenuManager", "WorldEditorAPI", "WorldEditor", "IEntity", "BaseWorld"]) expect(HANDLER, banned).not.toContain(banned);
    expect(HANDLER).not.toMatch(/array<\s*ref\b/);
    expect(HANDLER).toContain("static ref array<Widget> s_aTracked = new array<Widget>();");
    expect(HANDLER.match(/GetWorld\(\)/g)).toHaveLength(1);
    expect(HANDLER).not.toMatch(/GetWorld\(\)\./);
  });

  it("D1: the caps and the path rule equal the TypeScript ones", () => {
    expect(HANDLER).toContain(`MAX_PATH_LENGTH = ${MAX_PATH_LENGTH};`);
    expect(HANDLER).toContain(`MAX_TRACKED = ${MAX_TRACKED};`);
    expect(MAX_TRACKED).toBe(16);
    expect(HANDLER).toContain(`resp.message = "${NOT_CREATED}";`);
    const rule = body(HANDLER, "protected static bool IsLayoutPath(string path)");
    for (const piece of ['path.Get(0) != "{"', 'path.Get(17) != "}"', "i < 17", "rest.Length() > MAX_PATH_LENGTH", 'lower.EndsWith(".layout")', 'part == ".."', 's_aTracked.Count() >= MAX_TRACKED']) {
      expect(HANDLER, piece).toContain(piece);
    }
    expect(rule).toContain('rest.StartsWith("/") || rest.StartsWith("\\\\")');
  });

  it("D1a: one readiness function with exactly the four conditions, and CreateWidgets only after it", () => {
    expect(HANDLER.match(/static bool IsReady\(\)/g)).toHaveLength(1);
    expect(body(HANDLER, "protected static bool IsReady()")).toContain("if (GetGame() && GetGame().InPlayMode() && GetGame().GetWorld() && GetGame().GetWorkspace())\n\t\t\treturn true;");
    const reply = HANDLER.slice(HANDLER.indexOf("override JsonApiStruct GetResponse"));
    const ready = reply.indexOf("!IsReady()");
    expect(ready).toBeGreaterThan(0);
    expect(reply.indexOf('req.action == "clear"')).toBeGreaterThan(ready);
    expect(reply.indexOf("CreateWidgets(")).toBeGreaterThan(ready);
    expect(reply.indexOf("DropEnded();")).toBeGreaterThan(0);
    expect(reply.indexOf("DropEnded();")).toBeLessThan(reply.indexOf("InPlayMode()"));
  });

  it("D1: replace removes the earlier widgets only after CreateWidgets returned a widget", () => {
    const reply = HANDLER.slice(HANDLER.indexOf("override JsonApiStruct GetResponse"));
    const created = reply.indexOf("CreateWidgets(");
    const nullCheck = reply.indexOf(NOT_CREATED);
    const removal = reply.indexOf("if (req.replace)");
    expect(created).toBeGreaterThan(0);
    expect(nullCheck).toBeGreaterThan(created);
    expect(removal).toBeGreaterThan(nullCheck);
    expect(reply).toMatch(/if \(req\.replace\)\n\t\t\tresp\.removed = RemoveTracked\(\);/);
  });

  it("D1b: calls only the allowed engine methods", () => {
    const code = HANDLER.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const calls = new Set([...code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]));
    const engine = ["GetGame", "GetWorkspace", "InPlayMode", "GetWorld", "CreateWidgets", "RemoveFromHierarchy"];
    const plain = ["GetRequest", "GetResponse", "RegV", "Cast", "Length", "Get", "Substring", "Contains", "StartsWith", "EndsWith", "ToLower", "Replace", "Split", "Insert", "Count", "Clear"];
    const own = ["IsLayoutPath", "IsReady", "RemoveTracked", "DropEnded", "Done", "EMCP_WB_LayoutOverlayRequest", "EMCP_WB_LayoutOverlayResponse", "foreach", "if", "for"];
    expect([...calls].filter((c) => ![...engine, ...plain, ...own].includes(c))).toEqual([]);
    for (const used of engine) expect(calls.has(used), used).toBe(true);
  });
});

const DEAD = 900_001;
const CREATED = OWNER.startedAt + 1_000;
const GUID = "ABCD000000000001";
const SHAPE = `{${GUID}}UI/layouts/Panel.layout`;
const NOTHING_SHOWN = "Nothing was shown.";
const LANE = (lane: string) => `Refused on lane ${lane}: wb_layout_preview is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.`;

const pixels = (rgba: number[]) => {
  const data = Buffer.alloc(8 * 6 * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  data.set([1, 2, 3, 255], 0);
  return encodePng({ width: 8, height: 6, data });
};
const view = { hwnd: 77, cls: "Qt683QWindowIcon", text: "World Editor - QXSpike/Worlds/QX.ent", visible: true };

type Reply = Record<string, unknown>;
type Result = { isError: boolean; text: string; image?: { data?: string } };
const meta = (guid: string, path: string) => `MetaFileClass {\n Name "{${guid}}${path}"\n}\n`;

let stackRoot: string;
let stackConfig: Config;
let work: string;
beforeEach(() => {
  const made = makeFakeStack();
  stackRoot = made.root;
  stackConfig = { ...made.config, workbenchHost: "127.0.0.1" } as Config;
  const addon = join(stackConfig.projectPath, "AddonL");
  const put = (rel: string, text: string) => {
    mkdirSync(join(addon, rel, ".."), { recursive: true });
    writeFileSync(join(addon, rel), text);
  };
  put("addon.gproj", `GameProject {\n ID "AddonL"\n GUID "AAAAAAAAAAAA0001"\n TITLE "AddonL"\n Dependencies {\n  "58D0FB3206B6F859"\n }\n}\n`);
  put("UI/layouts/Panel.layout", "FrameWidgetClass {\n}\n");
  put("UI/layouts/Panel.layout.meta", meta(GUID, "UI/layouts/Panel.layout"));
  put("UI/layouts/Loud.LAYOUT", "FrameWidgetClass {\n}\n");
  put("UI/layouts/Loud.LAYOUT.meta", meta("ABCD000000000002", "UI/layouts/Loud.LAYOUT"));
  put("UI/layouts/NoMeta.layout", "FrameWidgetClass {\n}\n");
  put("Prefabs/Thing.et", "GenericEntity {\n}\n");
  put("Prefabs/Thing.et.meta", meta("ABCD000000000003", "Prefabs/Thing.et"));
  work = mkdtempSync(join(tmpdir(), "emcp-layout-"));
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== 0) throw new Error(`nothing may be signalled: ${String(pid)} ${String(signal)}`);
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(stackRoot, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

interface Rig {
  wireReply?: string;
  windows?: unknown[];
  png?: Buffer;
  handler?: (params: Record<string, unknown>, n: number) => Reply | Promise<Reply>;
  opts?: HarnessOptions;
  config?: Partial<Config>;
  ownership?: { state: "owned" | "foreign" | "none"; pid?: number };
  onMarker?: (n: number, h: Harness) => void;
  noEnd?: boolean;
  noLogs?: boolean;
  swap?: { at: number; kind: "pid" | "created" };
  holder?: "owned" | "foreign";
}

function rig(o: Rig = {}) {
  const h = harness(o.opts);
  if (o.noLogs) h.client.reloadProbe.logsRoot = () => undefined;
  let markers = 0;
  h.state.onMarker = () => {
    markers++;
    o.onMarker?.(markers, h);
  };
  if (o.noEnd) {
    const real = vi.mocked(h.client.rawCall).getMockImplementation()!;
    vi.mocked(h.client.rawCall).mockImplementation(((f: string, ...rest: unknown[]) => {
      if (f.startsWith("EMCP_Mark_") && markers === 1) return Promise.reject(apiError("Workbench error: Undefined API func"));
      return (real as (...a: unknown[]) => unknown)(f, ...rest);
    }) as never);
  }
  let n = 0;
  const handled: Record<string, unknown>[] = [];
  const peers: BoundPeer[] = [];
  const options: (WorkbenchCallOptions | undefined)[] = [];
  const wire: string[] = [];
  let unbound = 0;
  const reply = (params: Record<string, unknown>) => (o.handler ?? (() => ({ status: "ok", tracked: 1, removed: 0, created: 1 })))(params, ++n);
  if (o.swap || o.wireReply !== undefined) {
    vi.mocked(h.client.rawCall).mockRestore();
    net.respond = (func) => {
      wire.push(func.startsWith("EMCP_Mark_") ? "marker" : func);
      if (func.startsWith("EMCP_Mark_")) {
        h.append([MARK(func)]);
        return encodePascalString("Undefined API func");
      }
      return Buffer.concat([encodePascalString("Ok"), encodePascalString(o.wireReply ?? JSON.stringify(reply({})))]);
    };
    let connections = 0;
    h.client.ownerProbe.connection = async () => {
      const { at, kind } = o.swap ?? {};
      const other = at !== undefined && ++connections >= at;
      if (other && kind === "created") h.state.created += 999;
      return JSON.stringify({ LocalAddress: "127.0.0.1", LocalPort: 5775, RemoteAddress: "127.0.0.1", RemotePort: 50_000, OwningProcess: other && kind === "pid" ? PID + 1 : PID });
    };
  } else {
    const viaMock = h.client.rawCall;
    const forbid = () => {
      unbound++;
      throw new Error("an unbound send to Workbench");
    };
    vi.spyOn(h.client, "call").mockImplementation(forbid as never);
    (h.client as { rawCall: unknown }).rawCall = forbid;
    vi.spyOn(h.client, "callBound").mockImplementation((async (api: string, params: Record<string, unknown>, to: BoundPeer, opts?: WorkbenchCallOptions) => {
      peers.push(to);
      options.push(opts);
      if (api.startsWith("EMCP_Mark_")) return { result: await viaMock(api, params, opts) };
      expect(api).toBe("EMCP_WB_LayoutOverlay");
      handled.push(params);
      return { result: await reply(params) };
    }) as never);
  }

  const helper = {
    windows: vi.fn<CaptureDeps["helper"]["windows"]>(async () => ({ wins: (o.windows ?? [view, { hwnd: 5, cls: "Qt683QWindowIcon", text: "Enfusion Workbench - x", visible: true }]) as never })),
    capture: vi.fn<CaptureDeps["helper"]["capture"]>(async () => ({ width: 0, height: 0, png: (o.png ?? pixels([255, 0, 255, 255])).toString("base64") })),
    foreground: vi.fn<CaptureDeps["helper"]["foreground"]>(async () => ({ hwnd: 1, pid: 2, title: "x" })),
  };
  const proc = { pid: PID, ppid: 1, cmd: "x.exe", created: h.state.created };
  if (o.holder === "owned") proc.created += 5_000;
  writeInstance(pidInstanceFile(join(work, "instances"), PID), {
    kind: "workbench", name: `n${PID}`, pid: PID, ownerPid: DEAD, ownerStartedAt: CREATED, startedAt: proc.created, created: proc.created, ownerCreated: CREATED, exe: "x.exe",
  });
  if (o.holder === "foreign") proc.created += 5_000;
  const capture: CaptureDeps = {
    helper, workbenchPids: () => [PID], clients: () => [], servers: () => [], proc: async () => proc, ownerProc: () => undefined,
    workbenchRoot: join(work, "instances"), home: join(work, "home"), now: () => new Date("2026-11-30T11:22:33.045Z"), maxBase64: 16_000_000,
  };
  const ownership = vi.fn(async (_port: number) => o.ownership ?? { state: "owned" as const, pid: PID, proc: { pid: PID, ppid: 1, cmd: "x.exe", created: h.state.created } });
  const config = { ...stackConfig, lane: undefined, ...o.config } as Config;
  const watchCheck = vi.fn(async () => ({ ok: true, text: "Workbench PID 4242 is watched by watcher PID 600.", run: { pid: PID, created: h.state.created } }));
  const runWatchCheck = vi.spyOn(h.client as unknown as { runWatchCheck: () => unknown }, "runWatchCheck");
  if (config.autoWatch) {
    (h.client as unknown as { config: Config }).config = config;
    h.client.watchCheck = watchCheck;
  }
  const run = async (args: Record<string, unknown>): Promise<Result> => {
    const server = new McpServer({ name: "t", version: "0" });
    registerWbLayoutPreview(server, config, h.client, { ownership, capture });
    const mcp = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), mcp.connect(b)]);
    try {
      const r = await mcp.callTool({ name: "wb_layout_preview", arguments: args });
      expect(unbound).toBe(0);
      const content = r.content as { type: string; text?: string; data?: string }[];
      return { isError: r.isError === true, text: content.find((c) => c.type === "text")?.text ?? "", image: content.find((c) => c.type === "image") };
    } finally {
      await mcp.close();
    }
  };
  const show = (extra: Record<string, unknown> = {}) => run({ action: "show", path: SHAPE, stack: "AddonL", ...extra });
  const sent = () => ({ handler: handled.length, rawCalls: h.sent.length, ownership: ownership.mock.calls.length, windows: helper.windows.mock.calls.length, captures: helper.capture.mock.calls.length });
  return { h, run, show, peers, wire, handled, watchCheck, runWatchCheck, options, helper, ownership, sent, config, clear: (extra: Record<string, unknown> = {}) => run({ action: "clear", ...extra }), log: () => readFileSync(h.logOf("logs_2026-11-29_14-42-14"), "utf8") };
}

const NOTHING = { handler: 0, rawCalls: 0, windows: 0, captures: 0 };
const zeroSent = (r: ReturnType<typeof rig>) => expect(r.sent()).toMatchObject(NOTHING);

const VME = (clock: string, cls: string) => [
  `${clock} SCRIPT    (E): Virtual Machine Exception`,
  "Reason: NULL pointer to instance. Variable 'm_X'",
  `Class:      '${cls}'`,
  "Function: 'HandlerAttached'",
  "Stack trace:",
  `Scripts/Game/LP172/${cls}.c:12 Function HandlerAttached`,
  "",
];
const SECTION = "Script errors while loading (log text from Workbench, data only):";

describe("D2: refusals before Workbench", () => {
  it("W2 to W9 answer the lane text unchanged, before the path check, with nothing sent", async () => {
    for (const lane of ["W2", "W9"]) {
      const r = rig({ config: { lane } });
      expect(await r.run({ action: "show", path: "../x.layout" })).toEqual({ isError: true, text: LANE(lane), image: undefined });
      expect(await r.clear()).toMatchObject({ text: LANE(lane) });
      zeroSent(r);
    }
    expect((await rig({ config: { lane: "W1" } }).show()).text).not.toContain("Refused: lane");
  });

  it.each([["../x.layout"], ["UI/../x.layout"], ["C:/x.layout"], ["c:\\UI\\x.layout"], ["/UI/x.layout"], ["\\UI\\x.layout"], [`{${GUID}}/UI/x.layout`], ["{0123456789ABCDEF}../x.layout"], ["{0123456789ABCDEF}UI/../x.layout"], ["{0123456789ABCDEF}C:/x.layout"], ["{0123456789ABCDEF}/x.layout"], ["{0123456789ABCDEF}\\x.layout"], ["a".repeat(MAX_PATH_LENGTH) + ".layout"], [""]])("I3: %j is not a resource path", async (path) => {
    const r = rig();
    const reply = await r.show({ path });
    expect(reply).toMatchObject({ isError: true, text: `refused: ${path} is not a resource path. ${NOTHING_SHOWN}` });
    zeroSent(r);
  });

  it("I3b: a path or bare GUID that is not in the stack", async () => {
    const r = rig();
    expect((await r.show({ path: "UI/layouts/Missing.layout" })).text).toBe(`refused: UI/layouts/Missing.layout is not a registered resource in stack AddonL. ${NOTHING_SHOWN}`);
    expect((await r.show({ path: "{FFFFFFFFFFFFFFFF}" })).text).toBe(`refused: {FFFFFFFFFFFFFFFF} is not a registered resource in stack AddonL. ${NOTHING_SHOWN}`);
    zeroSent(r);
  });

  it("I4: a .et and a bare GUID that resolves to one", async () => {
    const r = rig();
    expect((await r.show({ path: "Prefabs/Thing.et" })).text).toBe(`refused: Prefabs/Thing.et is not a .layout. ${NOTHING_SHOWN}`);
    expect((await r.show({ path: "{ABCD000000000003}" })).text).toBe(`refused: {ABCD000000000003} is not a .layout. ${NOTHING_SHOWN}`);
    zeroSent(r);
  });

  it("I5: no GUID, and a GUID prefix naming another resource", async () => {
    const r = rig();
    expect((await r.show({ path: "UI/layouts/NoMeta.layout" })).text).toBe(`refused: UI/layouts/NoMeta.layout has no GUID (no .meta), so it is not registered. ${NOTHING_SHOWN}`);
    expect((await r.show({ path: "{ABCD0000000000FF}UI/layouts/Panel.layout" })).text).toBe(
      `refused: {ABCD0000000000FF} is not the GUID of UI/layouts/Panel.layout in stack AddonL ({${GUID}}). ${NOTHING_SHOWN}`
    );
    zeroSent(r);
  });

  it("I12: a Workbench that is not owned, not running, or on another PC", async () => {
    const cases = [
      [{ state: "foreign" }, "refused: the Workbench on port 5775 was not started by this MCP"],
      [{ state: "none" }, "refused: the Workbench on port 5775 is not running"],
    ] as const;
    for (const [ownership, text] of cases) {
      const r = rig({ ownership });
      expect((await r.show()).text).toBe(`${text}. ${NOTHING_SHOWN}`);
      expect((await r.clear()).text).toBe(`${text}. Nothing was removed.`);
      zeroSent(r);
    }
    const far = rig({ config: { workbenchHost: "10.0.0.5" } });
    expect((await far.show()).text).toBe(`refused: the Workbench on port 5775 was not started by this MCP. ${NOTHING_SHOWN}`);
    expect(far.ownership).not.toHaveBeenCalled();
    zeroSent(far);
  });

  it("I20: an unknown key, and path, replace or stack with clear", async () => {
    const r = rig();
    expect(await r.run({ action: "show", path: SHAPE, extra: 1 })).toMatchObject({ isError: true });
    expect(await r.run({ action: "clear", maxDimension: 100 })).toMatchObject({ isError: true });
    for (const extra of [{ path: SHAPE }, { replace: true }, { stack: "AddonL" }]) {
      expect(await r.clear(extra)).toMatchObject({ isError: true, text: "refused: path, replace and stack are for show only. Nothing was removed." });
    }
    expect((await r.run({ action: "show", stack: "AddonL" })).text).toBe(`refused: show needs a path. ${NOTHING_SHOWN}`);
    zeroSent(r);
  });

  it("takes the stack from the input, else ENFUSION_DEFAULT_MOD", async () => {
    const r = rig({ config: { defaultMod: "AddonL" } });
    const reply = await r.run({ action: "show", path: "UI/layouts/Panel.layout" });
    expect(reply.isError).toBe(false);
    expect(r.handled[0]).toEqual({ action: "show", path: SHAPE, replace: true });
    expect((await r.run({ action: "show", path: "UI/layouts/Panel.layout", stack: "AddonA" })).text).toMatch(/not a registered resource in stack AddonA/);
  });

  it("I1 and I2: edit mode and a world that is not ready; no picture", async () => {
    const edit = rig({ handler: () => ({ status: "refused", created: 0, message: "not in Play: start Play with wb_play first", tracked: 0 }) });
    expect(await edit.show()).toMatchObject({ isError: true, text: `refused: not in Play: start Play with wb_play first. ${NOTHING_SHOWN}\ntracked: 0` });
    const loading = rig({ handler: () => ({ status: "not_ready", created: 0, message: "the world is still loading", tracked: 2 }) });
    expect(await loading.show()).toMatchObject({ isError: true, text: `refused: not ready: the world is still loading. ${NOTHING_SHOWN}\ntracked: 2` });
    for (const r of [edit, loading]) expect(r.sent()).toMatchObject({ handler: 1, windows: 0, captures: 0 });
  });

  it("A9: clear before the world is ready says so", async () => {
    const r = rig({ handler: () => ({ status: "not_ready", created: 0, message: "the world is still loading", tracked: 2 }) });
    expect(await r.clear()).toMatchObject({ isError: true, text: "refused: not ready: the world is still loading; nothing was removed\ntracked: 2" });
  });

  it("I16: handlers that are not loaded give the client's text verbatim, and nothing is sent after it", async () => {
    const text = 'Workbench is running but does not expose "EMCP_WB_LayoutOverlay": the MCP handlers are not loaded.';
    const r = rig({
      handler: () => {
        throw new WorkbenchError(text, "API_ERROR");
      },
    });
    expect(await r.show()).toEqual({ isError: true, text, image: undefined });
    expect(await r.clear()).toEqual({ isError: true, text, image: undefined });
    expect(r.h.sent).toEqual(["marker"]);
    expect(r.sent()).toMatchObject({ windows: 0, captures: 0 });
  });

  it("I17: a handler call that times out says the layout may be shown, and takes no picture", async () => {
    const r = rig({
      handler: () => {
        throw new WorkbenchError("Workbench did not answer in 10 s", "TIMEOUT");
      },
    });
    expect(await r.show()).toMatchObject({ isError: true, text: "refused: Workbench did not answer in 10 s; the layout may still have been shown; call clear after the dialog is answered" });
    expect((await r.clear()).text).toContain("the layout may still be shown; call clear again after the dialog is answered");
    expect(r.h.sent).toEqual(["marker"]);
    expect(r.sent()).toMatchObject({ windows: 0, captures: 0 });
  });
});

describe("D3: show and clear", () => {
  it("I31: the recorded handler reply shows the widget", async () => {
    const r = rig({ wireReply: source("tests/fixtures/172-real-handler-reply.json"), config: { lane: "W1" } });
    const gate = vi.spyOn(r.h.client as unknown as { sendGate: () => unknown }, "sendGate");
    const wire = vi.spyOn(r.h.client, "closeSocket");
    const held = vi.spyOn(r.h.client, "holdRun");
    expect(await r.show()).toMatchObject({ isError: false, text: expect.stringContaining(`shown: ${SHAPE}`) });
    expect(r.wire).toContain("EMCP_WB_LayoutOverlay");
    expect(gate).toHaveBeenCalled();
    expect(wire).not.toHaveBeenCalled();
    expect(held).not.toHaveBeenCalled();
  });

  it.each([true, 0, false])("I31: created %s", async (created) => {
    const r = rig({ wireReply: JSON.stringify({ status: "ok", created }) });
    expect(await r.show()).toMatchObject({ isError: !created, text: expect.stringContaining(created ? `shown: ${SHAPE}` : NOT_CREATED) });
    expect(r.sent().captures).toBe(created ? 1 : 0);
  });

  it.each(["1", 2, null, undefined])("I32: malformed created %s", async (created) => {
    const r = rig({ wireReply: JSON.stringify({ status: "ok", created }) });
    const why = "refused: EMCP_WB_LayoutOverlay gave a malformed reply (created); ";
    expect(await r.show()).toMatchObject({ isError: true, text: why + "nothing more was done; the layout may still have been shown" });
    expect(await r.clear()).toMatchObject({ isError: true, text: why + "the outcome is unknown; layouts may already have been removed; call clear again" });
    expect(r.sent().captures).toBe(0);
  });

  it("K2: handler flags are not compared to boolean literals outside flag", () => {
    const tool = source("src/tools/wb-layout-preview.ts").replace(/^const flag = .*;$/m, "");
    expect(tool).not.toMatch(/(?:===\s*(?:true|false)\b|\b(?:true|false)\s*===|reply\??\.created\s*!==\s*(?:true|false)\b)/);
  });

  it("shows: the request, the picture first, and the lines", async () => {
    const r = rig();
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(r.handled).toEqual([{ action: "show", path: SHAPE, replace: true }]);
    expect(reply.image?.data).toBeTruthy();
    const lines = reply.text.split("\n");
    expect(lines.slice(0, 3)).toEqual([`shown: ${SHAPE}`, "tracked: 1", "removed: 0"]);
    expect(lines).toContain("route: window capture (PrintWindow of the whole Workbench window)");
    expect(lines.find((l) => l.startsWith("saved: "))).toBeTruthy();
    expect(lines).toContain("captured size: 8x6");
    expect(readdirSync(join(work, "home", "captures")).length).toBe(1);
  });

  it("matches .layout case-insensitively and sends the provider's GUID and path", async () => {
    const r = rig();
    expect((await r.show({ path: "UI/layouts/Loud.LAYOUT" })).isError).toBe(false);
    expect(r.handled[0]).toMatchObject({ path: "{ABCD000000000002}UI/layouts/Loud.LAYOUT" });
    expect((await r.show({ path: "{abcd000000000001}UI/layouts/Panel.layout" })).isError).toBe(false);
    expect(r.handled[1]).toMatchObject({ path: SHAPE });
  });

  it("I7 and I8: replace is sent as given and the counts come from the handler", async () => {
    const r = rig({ handler: (_p, n) => ({ status: "ok", tracked: n === 1 ? 1 : n === 2 ? 1 : 2, removed: n === 2 ? 1 : 0, created: 1 }) });
    await r.show();
    expect((await r.show()).text.split("\n").slice(1, 3)).toEqual(["tracked: 1", "removed: 1"]);
    expect((await r.show({ replace: false })).text).toContain("tracked: 2");
    expect(r.handled.map((p) => p.replace)).toEqual([true, true, false]);
  });

  it("I8: a 17th stacked show is refused by the handler and nothing is captured", async () => {
    const r = rig({ handler: () => ({ status: "refused", created: 0, message: "16 layouts are already shown: clear first", tracked: 16 }) });
    expect(await r.show({ replace: false })).toMatchObject({ isError: true, text: `refused: 16 layouts are already shown: clear first. ${NOTHING_SHOWN}\ntracked: 16` });
    expect(r.sent().captures).toBe(0);
  });

  it("I9 and K7: CreateWidgets returned null, with the script-error section", async () => {
    const r = rig({ handler: () => ({ status: "refused", message: NOT_CREATED, tracked: 3, created: 0 }) });
    expect(await r.show()).toMatchObject({
      isError: true,
      text:
        `refused: Workbench could not create ${SHAPE} (${NOT_CREATED}); check that the project this Workbench loaded holds it. ${NOTHING_SHOWN}\ntracked: 3\n${SECTION} none`,
    });
    expect(r.sent()).toMatchObject({ windows: 0, captures: 0 });
  });

  it("false success: an ok without created, or an unknown status, is a refusal", async () => {
    for (const reply of [{ status: "ok", tracked: 1, created: 0 }, { status: "maybe", created: 0, tracked: 0 }, {}]) {
      const r = rig({ handler: () => reply });
      expect((await r.show()).isError).toBe(true);
      expect((await r.clear()).isError).toBe(reply.status === "ok" ? false : true);
      expect(r.sent().captures).toBe(0);
    }
  });

  it("I10 and clear: cleared and tracked, no picture, no log work", async () => {
    const r = rig({ handler: () => ({ status: "ok", created: 0, tracked: 0, removed: 0 }) });
    expect(await r.clear()).toEqual({ isError: false, text: "cleared: 0\ntracked: 0", image: undefined });
    const two = rig({ handler: () => ({ status: "ok", created: 0, tracked: 0, removed: 2 }) });
    expect((await two.clear()).text).toBe("cleared: 2\ntracked: 0");
    expect(two.handled).toEqual([{ action: "clear" }]);
    expect(two.h.sent).toEqual([]);
    expect(two.sent()).toMatchObject({ windows: 0, captures: 0 });
  });

  it("I11: clear after Play ended", async () => {
    const r = rig({ handler: () => ({ status: "refused", created: 0, message: "not in Play: start Play with wb_play first", tracked: 0 }) });
    expect(await r.clear()).toMatchObject({ isError: true, text: "refused: not in Play: start Play with wb_play first. Nothing was removed.\ntracked: 0" });
  });

  it("I14: two clients on two ports call only their own, and the tool keeps no state", async () => {
    const a = rig();
    const b = rig();
    Object.defineProperty(b.h.client, "port", { value: 5776 });
    await a.show();
    await b.show();
    await a.clear();
    expect(a.handled.map((p) => p.action)).toEqual(["show", "clear"]);
    expect(b.handled.map((p) => p.action)).toEqual(["show"]);
    expect(a.ownership.mock.calls).toEqual([[5775], [5775]]);
    expect(b.ownership.mock.calls).toEqual([[5776]]);
  });
});

describe("D4: script errors while loading (K5)", () => {
  const lines = (...parts: string[][]) => parts.flat();
  const withErrors = (between: string[], after: string[] = []) =>
    rig({
      opts: { before: VME("14:40:00.000", "Early") },
      handler: (_p) => (rigRef.h.append(between), { status: "ok", tracked: 1, removed: 0, created: 1 }),
      onMarker: (n, h) => n === 2 && h.append(after),
    });
  let rigRef: ReturnType<typeof rig>;
  const make = (between: string[], after: string[] = []) => (rigRef = withErrors(between, after));

  it("counts only the lines between the two markers", async () => {
    const r = make(lines(VME("14:45:02.000", "LP172_ThrowHandler"), VME("14:45:02.100", "LP172_ThrowHandler")), VME("14:45:09.000", "Late"));
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(`${SECTION}\n- 2 x NULL pointer to instance. Variable 'm_X' (LP172_ThrowHandler.c:12 HandlerAttached)`);
    expect(reply.text).not.toContain("Early");
    expect(reply.text).not.toContain("Late");
    expect(r.h.sent.filter((s) => s === "marker")).toHaveLength(2);
  });

  it("an error after the end marker is not counted (the end-marker bound)", async () => {
    const r = make([], VME("14:45:09.000", "Late"));
    expect((await r.show()).text).toContain(`${SECTION} none`);
  });

  it("I6: a widget that was created and threw is shown, with the group, and no isError", async () => {
    const r = make(VME("14:45:02.000", "LP172_ThrowHandler"));
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(reply.image).toBeTruthy();
    expect(reply.text).toContain("1 x NULL pointer");
  });

  it("I6: a null create with a throwing script keeps the K7 text and lists the group", async () => {
    const r = rig({
      handler: () => (r.h.append(VME("14:45:02.000", "LP172_ThrowHandler")), { status: "refused", created: 0, message: NOT_CREATED, tracked: 0 }),
    });
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("Workbench could not create");
    expect(reply.text).toContain("1 x NULL pointer");
  });

  it("lists at most 10 groups, without control characters", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `14:45:02.${String(i).padStart(3, "0")} SCRIPT    (E): problem number ${"x".repeat(i + 1)}\u0007`);
    const r = make(many);
    const rows = (await r.show()).text.split("\n").filter((l) => l.startsWith("- "));
    expect(rows).toHaveLength(10);
    expect(rows.join("")).not.toContain("\u0007");
  });

  it("I25: a control character in a frame file name or the reason is removed from the reply line", async () => {
    const r = make(VME("14:45:02.000", "Bad\tName\u0007"));
    const rows = (await r.show()).text.split("\n").filter((l) => l.startsWith("- "));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("(Bad Name .c:12 HandlerAttached)");
    expect(rows[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it.each([
    ["the owner is unknown", () => rig({ handler: undefined }), (r: ReturnType<typeof rig>) => (r.h.state.listeners = listening(1, 2)), "Workbench owner unknown"],
    ["the marker is in no log", () => rig({ opts: { markerIn: [] } }), () => undefined, "the request marker was not found in one log"],
    ["the log may be shared", () => rig(), (r: ReturnType<typeof rig>) => (r.h.state.processes = async () => [{ pid: PID, created: r.h.state.created }, { pid: 77, created: r.h.state.created + 700 }]), "the log may be shared with Workbench PID 77"],
    ["no logs folder is set", () => rig({ noLogs: true }), () => undefined, "no logs folder is configured"],
  ])("I19: %s gives not checked, and the show and picture still come back", async (_why, build, change, reason) => {
    const r = build();
    change(r);
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(reply.image).toBeTruthy();
    expect(reply.text).toContain(`Script errors: not checked (${reason}`);
    expect(reply.text).not.toContain(SECTION);
  });

  it("I19: an end marker that never reaches the log gives not checked after 5 s of the fake clock", async () => {
    const r = rig({ noEnd: true });
    const before = r.h.state.clock;
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain("Script errors: not checked (end marker missing)");
    expect(r.h.state.clock - before).toBeGreaterThanOrEqual(5_000);
  });

  it("I26: the picture is taken before the log is read, also when the end marker never comes", async () => {
    const order: string[] = [];
    const r = rig({ noEnd: true, handler: () => (order.push("handler"), { status: "ok", tracked: 1, removed: 0, created: 1 }) });
    r.helper.capture.mockImplementation(async () => (order.push("capture"), { width: 0, height: 0, png: pixels([255, 0, 255, 255]).toString("base64") }));
    const sleep = r.h.client.reloadProbe.sleep;
    r.h.client.reloadProbe.sleep = async (ms) => (order.includes("handler") && order.push("log read"), sleep(ms));
    const reply = await r.show();
    expect(order).toEqual(["handler", "capture", "log read", ...order.slice(3)]);
    expect(order.slice(3).every((s) => s === "log read")).toBe(true);
    expect(reply.isError).toBe(false);
    expect(reply.text.split("\n").at(-1)).toBe("Script errors: not checked (end marker missing)");
  });

  it("a dialog at the end marker is an error that names it, with no picture", async () => {
    const r = rig();
    const bound = vi.mocked(r.h.client.callBound).getMockImplementation()!;
    let marks = 0;
    vi.mocked(r.h.client.callBound).mockImplementation((async (api: string, ...rest: unknown[]) => {
      if (api.startsWith("EMCP_Mark_") && ++marks === 2) {
        throw new WorkbenchError('a dialog blocks Workbench: "Reload world"', "TIMEOUT", [{ pid: PID, dialogs: [{ hwnd: 1, cls: "Qt", text: "Reload world" } as never] }]);
      }
      return (bound as (...a: unknown[]) => unknown)(api, ...rest);
    }) as never);
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('"Reload world"');
    expect(reply.text).toContain("still shown and tracked");
    expect(r.helper.capture).not.toHaveBeenCalled();
  });

  it("reuses markedLog and the reload-log parsers, with no second marker finder", () => {
    const tool = source("src/tools/wb-layout-preview.ts");
    expect(tool).toContain('import { markedLog } from "./wb-editor.js";');
    expect(tool).toContain('import { parseRecord } from "../workbench/reload-log.js";');
    for (const second of ["findMarker(", "logCandidates(", "sharedLog(", "new ReloadLog("]) expect(tool, second).not.toContain(second);
    expect(MARK("x")).toContain("Failed to call not existing Net API function");
  });
});

describe("F1: every send goes to the owned process only (A1, I23)", () => {
  const AT_HANDLER = "the layout may still have been shown";
  const REASON = { pid: `PID ${PID + 1} serves this connection, not PID ${PID}`, created: `PID ${PID} is not the same process as before` };
  const GONE = (kind: "pid" | "created") => `refused: the Workbench on this port is no longer the owned one (${REASON[kind]})`;
  const SEND_POINTS = [
    [1, "the start marker", [], "nothing was sent"],
    [2, "the handler call", ["marker"], "nothing was sent"],
    [3, "the end marker", ["marker", "EMCP_WB_LayoutOverlay"], `${AT_HANDLER}; call clear once the owned Workbench answers on this port`],
  ] as const;

  it.each(SEND_POINTS.flatMap(([at, name, wire, text]) => (["pid", "created"] as const).map((kind) => [at, name, kind, wire, text] as const)))(
    "I23: send %i (%s) when another process takes the port (%s): that send and every later one carry zero bytes",
    async (at, _name, kind, wire, text) => {
      const r = rig({ swap: { at, kind } });
      const reply = await r.show();
      expect(reply).toEqual({ isError: true, text: `${GONE(kind)}; ${text}`, image: undefined });
      expect(r.wire).toEqual(wire);
      expect(r.sent().captures).toBe(0);
    }
  );

  it.each(["pid", "created"] as const)("I23: clear sends only the handler call, and a swap before it carries zero bytes (%s)", async (kind) => {
    const r = rig({ swap: { at: 1, kind } });
    expect(await r.clear()).toEqual({ isError: true, text: `${GONE(kind)}; nothing was removed`, image: undefined });
    expect(r.wire).toEqual([]);
  });

  it("with no swap the three sends reach the owned process, in order", async () => {
    const r = rig({ swap: { at: 99, kind: "pid" } });
    const reply = await r.show();
    expect(reply.isError).toBe(false);
    expect(r.wire).toEqual(["marker", "EMCP_WB_LayoutOverlay", "marker"]);
  });

  it("each send is bound to the PID and creation time of the ownership read", async () => {
    const r = rig();
    await r.show();
    await r.clear();
    expect(r.peers).toHaveLength(4);
    for (const to of r.peers) expect(to).toMatchObject({ pid: PID, created: r.h.state.created });
  });

  it("a Workbench whose start time was not read is not trusted", async () => {
    const r = rig({ ownership: { state: "owned", pid: PID } });
    expect((await r.show()).text).toBe(`refused: the Workbench on port 5775 cannot be identified (its start time was not read). ${NOTHING_SHOWN}`);
    zeroSent(r);
  });

  it("source pin: the tool has no unbound call, rawCall or callBound-free send to Workbench", () => {
    const code = source("src/tools/wb-layout-preview.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const count = (re: RegExp) => (code.match(re) ?? []).length;
    expect(count(/\.(call|rawCall)\b/g)).toBe(0);
    expect(count(/\brawCall\b/g)).toBe(1);
    expect(count(/\bquiet\.callBound\b/g)).toBe(1);
    expect(count(/\bclient\.callBound\b/g)).toBe(0);
    expect(code).toContain("autoWatch: false");
    expect(code).toContain("noWatch: true");
    expect([...code.matchAll(/\bclient\.(?!js\b)(\w+)/g)].map((m) => m[1]).every((m) => ["port", "ownerProbe", "reloadProbe", "blockingDialog"].includes(m))).toBe(true);
    expect(code).toContain("markedLog(seen, await reloadOwner(client))");
    expect(code).toContain("Object.create(quiet, ");
    expect(count(/\bbound(<\w+>)?\(/g)).toBe(3);
    expect(code).not.toMatch(/\b(new WorkbenchClient|Socket|createConnection|fetch)\b/);
  });
});

describe("G1: this tool never starts the automatic watcher (B1, I27, I28)", () => {
  const WATCH = { autoWatch: true };
  const dialogs = [{ pid: PID, dialogs: [{ hwnd: 1, cls: "Qt683QWindowIcon", text: "Loading world" }] }];
  const timingOut = (r: ReturnType<typeof rig>) => {
    const real = WorkbenchClient.prototype.rawCall;
    r.h.client.dialogProbe = async () => dialogs as never;
    ownWorkbench(r.h.client, PID, OWN_CMD, r.h.state.created);
    vi.spyOn(r.h.client, "rawCall").mockImplementation(function (this: WorkbenchClient, f: string, p?: Record<string, unknown>, o?: WorkbenchCallOptions) {
      const silent = Object.assign(new WorkbenchError("timed out after 10000ms", "TIMEOUT"), { peer: { pid: PID, created: r.h.state.created } });
      return f === "EMCP_WB_LayoutOverlay" ? Promise.reject(silent) : real.call(this, f, p, o);
    } as never);
  };

  it("control: the session client itself starts a check on a send and names the watcher in a timeout reply", async () => {
    const r = rig({ swap: { at: 99, kind: "pid" }, config: WATCH });
    await r.h.client.call("EMCP_WB_Ping");
    expect(r.watchCheck).toHaveBeenCalledTimes(1);
    timingOut(r);
    r.watchCheck.mockClear();
    const err = await r.h.client.call("EMCP_WB_LayoutOverlay").catch((e: Error) => e);
    expect(err.message).toContain("Watchdog:");
  });

  it.each([1, 2, 3])("I27: with the watch on, a swap at send %i starts no watcher check and writes nothing to the replacement", async (at) => {
    const r = rig({ swap: { at, kind: "pid" }, config: WATCH });
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("no longer the owned one");
    expect(r.wire).toEqual(["marker", "EMCP_WB_LayoutOverlay"].slice(0, at - 1));
    expect(r.runWatchCheck).not.toHaveBeenCalled();
    expect(r.watchCheck).not.toHaveBeenCalled();
  });

  it("I27: the same for clear, and a show that is not swapped never starts one either", async () => {
    const swapped = rig({ swap: { at: 1, kind: "created" }, config: WATCH });
    expect((await swapped.clear()).isError).toBe(true);
    expect(swapped.wire).toEqual([]);
    const plain = rig({ swap: { at: 99, kind: "pid" }, config: WATCH });
    expect((await plain.show()).isError).toBe(false);
    for (const r of [swapped, plain]) {
      expect(r.runWatchCheck).not.toHaveBeenCalled();
      expect(r.watchCheck).not.toHaveBeenCalled();
    }
  });

  it("I28: a timed-out handler call lists the dialogs and has no watcher line, and starts no check", async () => {
    const r = rig({ swap: { at: 99, kind: "pid" }, config: WATCH });
    timingOut(r);
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("timed out after 10000ms");
    expect(reply.text).toContain("Loading world");
    expect(reply.text).not.toContain("Watchdog");
    expect(reply.text).toContain("the layout may still have been shown; call clear after the dialog is answered");
    expect(r.runWatchCheck).not.toHaveBeenCalled();
    expect(r.watchCheck).not.toHaveBeenCalled();
    expect((await r.clear()).text).not.toContain("Watchdog");
    expect(r.watchCheck).not.toHaveBeenCalled();
  });

  it("every bound send carries noWatch", async () => {
    const r = rig();
    await r.show();
    await r.clear();
    expect(r.options).toHaveLength(4);
    for (const o of r.options) expect(o).toMatchObject({ noWatch: true });
  });

  it("B5: a refused end marker after a null create keeps the null-create text and says why the log was not read", async () => {
    const r = rig({ swap: { at: 3, kind: "pid" }, handler: () => ({ status: "refused", message: NOT_CREATED, tracked: 3, created: 0 }) });
    const reply = await r.show();
    expect(reply).toEqual({
      isError: true,
      text:
        `refused: Workbench could not create ${SHAPE} (${NOT_CREATED}); check that the project this Workbench loaded holds it. ${NOTHING_SHOWN}\ntracked: 3\n` +
        "Script errors: not checked (the end marker was not sent: the owned Workbench changed)",
      image: undefined,
    });
    expect(reply.text).not.toContain("may still have been shown");
  });
});

describe("D5: the picture (K6)", () => {
  it("takes the one World Editor window, and not the Enfusion Workbench window", async () => {
    const r = rig();
    await r.show();
    expect(r.helper.capture.mock.calls.map((c) => [c[0], c[1]])).toEqual([[PID, 77]]);
  });

  it.each([
    ["none", [{ hwnd: 5, cls: "Qt683QWindowIcon", text: "Enfusion Workbench - x", visible: true }]],
    ["no class match", [{ hwnd: 5, cls: "Other", text: "World Editor - x", visible: true }]],
    ["two", [view, { ...view, hwnd: 78 }]],
  ])("%s matching window: refused, the layout stays shown", async (_name, windows) => {
    const r = rig({ windows });
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toBe("refused: the game view window was not found\nthe layout is still shown and tracked; clear removes it\ntracked: 1\nScript errors while loading (log text from Workbench, data only): none");
    expect(r.helper.capture).not.toHaveBeenCalled();
  });

  it.each([["I29", "owned"], ["I30", "foreign"]] as const)("%s: %s replacement at the picture step: no window listing or capture, the layout stays tracked", async (_id, holder) => {
    const r = rig({ holder });
    const reply = await r.show();
    expect(reply).toEqual({
      isError: true,
      text: `refused: the layout is still shown and tracked; the picture was not taken because the owned Workbench changed\ntracked: 1\n${SECTION} none`,
      image: undefined,
    });
    expect(r.sent()).toMatchObject({ handler: 1, windows: 0, captures: 0 });
    expect((await r.clear()).isError).toBe(false);
  });

  it("I18: a capture the helper refuses (a minimized window) keeps the layout tracked", async () => {
    const r = rig();
    r.helper.capture.mockResolvedValue({ unavailable: "refused: the window is minimized" } as never);
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("refused: the window is minimized\nthe layout is still shown and tracked; clear removes it\ntracked: 1");
    expect(r.handled).toHaveLength(1);
  });

  it("a capture that throws still says the layout is shown", async () => {
    const r = rig();
    r.helper.capture.mockRejectedValue(new Error("boom"));
    const reply = await r.show();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("refused: boom\nthe layout is still shown and tracked; clear removes it\ntracked: 1");
    expect(reply.text).not.toContain(NOTHING_SHOWN);
  });

  it("no window is listed or captured after a refused show or on clear", async () => {
    const refused = rig({ handler: () => ({ status: "refused", created: 0, message: "x", tracked: 0 }) });
    await refused.show();
    const cleared = rig({ handler: () => ({ status: "ok", created: 0, removed: 1, tracked: 0 }) });
    await cleared.clear();
    for (const r of [refused, cleared]) expect(r.sent()).toMatchObject({ windows: 0, captures: 0 });
  });

  it("reports the size and the blank check of the picture", async () => {
    const r = rig({ png: Buffer.from(encodePng({ width: 4, height: 4, data: Buffer.alloc(64, 255) })) });
    expect((await r.show({ maxDimension: 320 })).text).toContain("blank: yes (#FFFFFF)");
  });
});

describe("D6: through the real gates", () => {
  it("I13 and I15: the lane refusal and the profile refusal come from the real registration", async () => {
    const home = mkdtempSync(join(tmpdir(), "emcp-layout-home-"));
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
    process.env.USERPROFILE = process.env.HOME = home;
    process.env.ENFUSION_WB_AUTOWATCH = "off";
    try {
      const { registerTools } = await import("../../src/server.js");
      const { loadConfig } = await import("../../src/config.js");
      const sent = vi.fn(async () => ({ status: "ok" }));
      const { WorkbenchClient } = await import("../../src/workbench/client.js");
      vi.spyOn(WorkbenchClient.prototype, "rawCall").mockImplementation(sent as never);
      const base = { ...loadConfig(), projectPath: join(home, "projects"), gamePath: join(home, "game"), workbenchPath: join(home, "none"), workbenchPort: 1 } as Config;
      const open = async (config: Config) => {
        const server = new McpServer({ name: "t", version: "0" });
        registerTools(server, config);
        const mcp = new Client({ name: "c", version: "0" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(a), mcp.connect(b)]);
        return mcp;
      };
      const w2 = await open({ ...base, lane: "W2" });
      const r = (await w2.callTool({ name: "wb_layout_preview", arguments: { action: "show", path: "../x.layout" } })) as { isError?: boolean; content: { text: string }[] };
      expect(r).toMatchObject({ isError: true, content: [{ text: LANE("W2") }] });
      await w2.close();
      const profiled = await open({ ...base, profile: "p", writeRoots: [home] } as Config);
      await expect(profiled.callTool({ name: "wb_layout_preview", arguments: { action: "clear" } })).rejects.toThrow("Tool wb_layout_preview is not available in profile sessions");
      await profiled.close();
      expect(sent).not.toHaveBeenCalled();
    } finally {
      process.env.USERPROFILE = saved.USERPROFILE;
      process.env.HOME = saved.HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
