import { textureOwner } from "../fixtures/texture-owner.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, statSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";
import { fakeRunHolder, loopbackSocket } from "../helpers/strict-loopback.js";
import { laneSpawn } from "../helpers/launch.js";
import { registerScenarioTools } from "../../src/tools/wb-scenario.js";
import { renderCoalitionPreview } from "../../src/coalition/placement-preview.js";
import { registerWbClipboard } from "../../src/tools/wb-clipboard.js";
import { registerWbComponent } from "../../src/tools/wb-components.js";
import { registerWbLayers } from "../../src/tools/wb-layers.js";
import { registerWbLocalization } from "../../src/tools/wb-localization.js";
import { registerWbReadProps } from "../../src/tools/wb-read-props.js";
import { registerWbScriptEditor } from "../../src/tools/wb-script-editor.js";
import { registerWbTerrain } from "../../src/tools/wb-terrain.js";
import { registerWbValidate } from "../../src/tools/wb-validate.js";
import { CLOSE_SOCKET, closeSocket } from "../../src/utils/workbench-proc.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-lift-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  for (const k of Object.keys(process.env)) if (k.startsWith("ENFUSION_")) delete process.env[k];
  process.env.ENFUSION_WB_AUTOWATCH = "off";
  return h;
});

const A = 4001;
const B = 4002;
const pc = vi.hoisted(() => ({
  listeners: [] as number[],
  serving: 0,
  created: {} as Record<number, number>,
  atSocket: {} as Record<number, number>,
  exe: "",
  port: 0,
  readThrows: false,
  beforeListeners: undefined as undefined | (() => Promise<void>),
  second: undefined as { pid: number; port: number; exe: string } | undefined,
}));
const helperRequests = vi.hoisted(() => [] as object[]);
vi.mock("../../src/utils/ps-helper.js", async (orig) => {
  const actual = await orig<typeof import("../../src/utils/ps-helper.js")>();
  return { ...actual, helper: (script: string) => {
    const h = actual.helper(script);
    return { ...h, send: (data: object) => {
      helperRequests.push(data);
      return h.send(data);
    } };
  } };
});
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()),
  readListeners: async () => {
    const rows = JSON.stringify([...pc.listeners.map((p) => ({ LocalAddress: "0.0.0.0", LocalPort: pc.port, OwningProcess: p })), { LocalAddress: "0.0.0.0", LocalPort: pc.second?.port ?? 1, OwningProcess: pc.second?.pid ?? 4 }]);
    const pause = pc.beforeListeners;
    pc.beforeListeners = undefined;
    await pause?.();
    return rows;
  },
  processInfoAsync: async (pid: number) => {
    if (pc.readThrows) throw new Error("read failed");
    const exe = pid === pc.second?.pid ? pc.second.exe : pc.exe;
    return { pid, ppid: 1, cmd: `"${exe}"`, exe, created: pc.created[pid] };
  },
  readImageRowsSync: () => [],
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "node", created: pid === process.pid ? 1 : pc.created[pid] }),
}));

const { WorkbenchClient, inInvocation, invocationTools, laneGate, pinnedBy } = await import("../../src/workbench/client.js");
const { laneBoundPeer, lanePin } = await import("../../src/utils/lane-process.js");
const { laneActingRefusal, laneFileRefusal } = await import("../../src/utils/lane-acting.js");
const { TOOL_TABLE, toolLaneRefusal } = await import("../../src/http/allowlist.js");
const { registerTools } = await import("../../src/server.js");
const { loadConfig } = await import("../../src/config.js");
const { OWNER, WORKBENCH_INSTANCES, pidInstanceFile } = await import("../../src/utils/instances.js");
const { writeRecord: writeInstance } = await import("../helpers/write-record.js");
const { registerWbReload, sendReload, notifyFailure, reloadScripts } = await import("../../src/tools/wb-reload.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerRuntimeTools } = await import("../../src/tools/runtime.js");
const { ENTRY, fixture: runtimeFixture, list: tokenList } = await import("../workbench/runtime-fixture.js");
const { registerWbEditorTools } = await import("../../src/tools/wb-editor.js");
const { registerWbProjects } = await import("../../src/tools/wb-projects.js");
const { registerWbResources } = await import("../../src/tools/wb-resources.js");
const { registerWbEntityTools } = await import("../../src/tools/wb-entities.js");
const { registerScriptCheck } = await import("../../src/tools/script-check.js");
const { tuningEntry } = await import("../../src/tuning-server/entry.js");
const { FOLDER, HEADER, MARK, RUN, OWNER_CREATED, START1, CANT, TOOK, harness } = await import("./reload-harness.js");
const handlers = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));

const root = mkdtempSync(join(tmpdir(), "emcp-lift-"));
const addon = join(root, "projects", "A");
const world = join(addon, "Worlds", "W.ent");
const logs = join(root, "logs");
const exe = (name: string) => join(root, name, `${name}.exe`);
const stock = join(root, "tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe");
const put = (path: string, text = "x") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
for (const f of [stock, exe("w2"), exe("w3"), world]) put(f);
put(join(addon, "addon.gproj"), 'GameProject {\n ID "A"\n GUID "1111111111111111"\n}\n');
put(join(root, "game", "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");
mkdirSync(join(root, "Arma Reforger", "addons"), { recursive: true });
cpSync(handlers, join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });

const got: { pid: number; fn: string; params: Record<string, unknown> }[] = [];
const bytes: Record<number, number> = {};
let checks = 0;
type Answer = Record<string, unknown> | "lost" | "silent" | "bare" | "unknown-func" | `wire:${string}` | undefined;
let early: false | "end" | "open" = false;
let answer: (fn: string, params: Record<string, unknown>) => Answer = () => undefined;
const sockets: Socket[] = [];
const api = createServer({ allowHalfOpen: true }, (socket) => {
  sockets.push(socket);
  const pid = pc.serving;
  const chunks: Buffer[] = [];
  if (early) socket[early === "end" ? "end" : "write"](Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify({ status: "ok", message: "early", executed: true }))]));
  socket.on("data", (c) => {
    bytes[pid] = (bytes[pid] ?? 0) + c.length;
    chunks.push(c);
  });
  socket.on("end", () => {
    if (!chunks.length) return void socket.end();
    const buf = Buffer.concat(chunks);
    let offset = decodeInt32LE(buf, 0).bytesRead;
    offset += decodePascalString(buf, offset).bytesRead;
    offset += decodePascalString(buf, offset).bytesRead;
    const { APIFunc: fn, ...params } = JSON.parse(decodePascalString(buf, offset).value);
    got.push({ pid, fn, params });
    if (fn.startsWith("EMCP_Mark_")) appendFileSync(join(logs, FOLDER, "console.log"), `${MARK(fn)}\r\n`);
    if (fn === "ReloadScripts" && answer(fn, params) !== "lost") appendFileSync(join(logs, FOLDER, "console.log"), RUN.map((l) => `${l}\r\n`).join(""));
    const said = answer(fn, params) ?? (fn.startsWith("EMCP_Mark_") || fn === "ValidateScripts" ? "unknown-func" : fn === "ReloadScripts" ? "bare" : undefined);
    if (said === "silent") return;
    if (said === "lost") return void socket.resetAndDestroy();
    if (said === "bare") return void socket.end(encodePascalString("Ok"));
    if (said === "unknown-func") return void socket.end(encodePascalString("Undefined API func"));
    if (typeof said === "string") return void socket.end(encodePascalString(said.slice(5)));
    if (fn === "EMCP_WB_EditorControl" && (params.action === "play" || params.action === "stop")) playing = params.action === "play";
    const reply = { status: "ok", mode: playing ? "game" : "edit", worldPath: "$A:Worlds/W.ent", absPath: world, executed: true, message: "done", ...said };
    socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify(reply))]));
  });
  socket.on("error", () => {});
});
let playing = false;
beforeAll(() => new Promise<void>((done) => api.listen(0, "127.0.0.1", () => ((pc.port = (api.address() as AddressInfo).port), done()))));
afterAll(() => {
  for (const s of sockets) s.destroy();
  api.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const recordFile = (pid: number) => pidInstanceFile(WORKBENCH_INSTANCES, pid);
const record = (pid: number, over: Record<string, unknown> = {}) =>
  writeInstance(recordFile(pid), {
    kind: "workbench", lane: "W2", name: "wb", pid, port: pc.port, created: pc.created[pid], startedAt: pc.created[pid], exe: pc.exe,
    ownerPid: process.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: 1, ...over,
  });
const replace = () => {
  record(B);
  pc.listeners = [B];
  pc.serving = B;
};

let fixture: ReturnType<typeof newSetup>;
beforeEach(async () => {
  playing = false;
  rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
  rmSync(join(addon, "Configs"), { recursive: true, force: true });
  put(join(logs, FOLDER, "console.log"), [...HEADER, ""].join("\r\n"));
  Object.assign(pc, { listeners: [A], serving: A, created: { [A]: OWNER_CREATED, [B]: OWNER_CREATED + 5 }, atSocket: {}, exe: exe("w2"), readThrows: false, beforeListeners: undefined, second: undefined });
  record(A);
  got.length = 0;
  early = false;
  for (const k of Object.keys(bytes)) delete bytes[Number(k)];
  checks = 0;
  helperRequests.length = 0;
  answer = () => undefined;
  fixture = newSetup();
  if (process.platform === "win32") {
    const r = await launch(fixture);
    expect(first(r)).toMatch(/Workbench (?:Ready|Launched)/);
    expect(r.isError).toBeUndefined();
    fixture.client.setMode("unknown");
    got.length = 0;
    for (const k of Object.keys(bytes)) delete bytes[Number(k)];
    checks = 0;
    vi.mocked(fixture.client.holdRun).mockClear();
  }
});

type Reply = { content: { text: string }[]; isError?: boolean };
type Hooks = { connection?: () => void; titles?: () => void; slow?: () => Promise<unknown>; entry?: (name: string) => Promise<void> };

function setup(lane: string | undefined = "W2", over: Partial<Config> = {}, prePin = false) {
  return lane === "W2" && !Object.keys(over).length && !prePin ? fixture : newSetup(lane, over, prePin ? fixture : undefined);
}

function newSetup(lane: string | undefined = "W2", over: Partial<Config> = {}, shared?: ReturnType<typeof setupWork>) {
  const s = shared ?? setupWork(lane, over);
  const { client, config } = s;
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  const server = invocationTools({
    registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; },
  } as unknown as McpServer, client);
  const registered = {
    registerTool: (n: string, d: unknown, h: (typeof tools)[string]) => (server.registerTool as Function)(n, d, async (a: Record<string, unknown>) => {
      await s.hooks.entry?.(n);
      if (shared) expect(await laneGate(client)).toBeUndefined();
      return h(a);
    }),
  } as unknown as McpServer;
  registerWbLaunch(server, config, client);
  registerWbReload(registered, client);
  registerWbEditorTools(registered, client, config, shared ? { ownership: async () => ({ state: "none" }) } as never : undefined);
  registerWbProjects(registered, client, {} as Config);
  registerWbResources(registered, client, config);
  registerWbEntityTools(registered, client);
  registerScriptCheck(registered, config, client);
  if (shared) {
    for (const register of [registerScenarioTools, registerWbClipboard, registerWbComponent, registerWbLayers, registerWbLocalization,
      registerWbReadProps, registerWbScriptEditor, registerWbTerrain, registerWbValidate]) register(registered, client, config);
  }
  return { ...s, tools };
}

function setupWork(lane: string | undefined, over: Partial<Config>) {
  const config = {
    lane, workbenchHost: "127.0.0.1", workbenchPort: pc.port, projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"),
    workbenchLaneExe: exe("w2"), workbenchLaneExes: [exe("w2"), exe("w3")], ...over,
  } as Config;
  const client = new WorkbenchClient("127.0.0.1", config.workbenchPort, config);
  client.watcherAnswers = () => true;
  const hooks: Hooks = {};
  const titled: number[] = [];
  client.ownerProbe = {
    platform: "win32",
    listeners: async () => JSON.stringify(pc.listeners.map((p) => ({ LocalAddress: "0.0.0.0", LocalPort: pc.port, OwningProcess: p }))),
    proc: async (pid) => ({ pid, ppid: 1, cmd: "x.exe", created: pc.atSocket[pid] ?? pc.created[pid] }),
    connection: async (c) => {
      checks++;
      const row = { LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: pc.serving };
      hooks.connection?.();
      await hooks.slow?.();
      return JSON.stringify(row);
    },
  };
  client.holdRun = vi.fn(fakeRunHolder(client));
  client.closeSocket = vi.fn(loopbackSocket);
  client.worldProbe = {
    netstat: async () => `  TCP    0.0.0.0:${pc.port}    0.0.0.0:0    LISTENING    ${pc.listeners[0]}\r\n`,
    titles: async (pid) => {
      titled.push(pid);
      hooks.titles?.();
      return { wins: [{ cls: "Qt683QWindowIcon", text: "World Editor - A/Worlds/W.ent" }] };
    },
  };
  client.dialogProbe = async () => [];
  client.troubleNote = async () => "";
  client.reloadProbe = {
    logsRoot: () => logs,
    processes: async () => [{ pid: A, created: OWNER_CREATED }],
    proc: async () => ({ state: "alive", created: OWNER_CREATED }),
    now: () => performance.now(),
    sleep: async () => new Promise((r) => setImmediate(r)),
  };
  return { client, config, hooks, titled };
}

function launch(s: ReturnType<typeof newSetup>, pid = A, report?: Parameters<typeof laneSpawn>[2]) {
  pc.listeners = [];
  const appeared = () => {
    if (!report || report.kind === "spawned") {
      pc.listeners = [pid];
      pc.serving = pid;
    }
  };
  return laneSpawn(s.client, { pid, created: pc.created[pid], exe: realpathSync.native(pc.exe) }, report, appeared)(
    () => s.tools.wb_launch({ gprojPath: join(addon, "addon.gproj") }),
  );
}

const sentFns = () => got.map((r) => (r.fn.startsWith("EMCP_Mark_") ? "marker" : r.fn === "EMCP_WB_EditorControl" ? `${r.fn}:${r.params.action}` : r.fn));
const first = (r: Reply) => r.content[0].text.split("\n")[0];
const DUPLICATE = { sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", projectPath: addon, register: true };
const CREATE = { prefab: "{3333333333333333}Prefabs/X.et" };

describe.skipIf(process.platform !== "win32")("Coalition preview transport", () => {
  const endpoint = "EMCP_WB_CoaPlace";
  const live = { worldPath: "$A:Worlds/W.ent", absPath: world.replaceAll("\\", "/"), gameMode: false, prefabEditMode: false };
  const reply = (fn: string, p: Record<string, unknown>) =>
    fn === endpoint && p.action === "capabilities" ? { capability: "coa-place-1" } :
    fn === "EMCP_WB_EditorControl" ? live : { position: "3 4 5" };
  function route(lane: "W2" | "W1" | undefined) {
    if (lane === "W2") return fixture.client;
    record(A, { lane });
    const { client } = setupWork(lane, {});
    client.portOwnerInfo = async () => ({ owned: true, pid: A, created: pc.created[A] });
    return client;
  }

  it.each(["W2", "W1", undefined] as const)("binds capability, world and optional camera to one peer on %s", async lane => {
    const client = route(lane);
    answer = reply;
    const context = { action: "context", layer: "MARKERS", lobbyGuid: "1111111111111111", names: true };
    for (const explicit of [true, false]) {
      got.length = 0;
      const r = await inInvocation(() => renderCoalitionPreview(client, async (_, read) => {
        await read(endpoint, context);
        const camera = explicit ? undefined : await read("EMCP_WB_GetCameraPos", {}) as { position: string };
        return { absPath: "an unrelated request", position: camera?.position ?? "1 2 3" };
      }), client);
      expect(JSON.parse(r.content[0].text)).toMatchObject({ absPath: live.absPath, worldPath: live.worldPath, position: explicit ? "1 2 3" : "3 4 5" });
      expect(got.map(x => [x.pid, x.fn, x.params.action])).toEqual([
        [A, endpoint, "capabilities"], [A, "EMCP_WB_EditorControl", "worldInfo"], [A, endpoint, "context"],
        ...(explicit ? [] : [[A, "EMCP_WB_GetCameraPos", undefined]]),
      ]);
    }
  });

  it.each(["W2", "W1", undefined] as const)("sends zero place bytes on %s, even with a pin", async lane => {
    const client = route(lane);
    await expect(client.rawCall(endpoint, { action: "place" })).rejects.toMatchObject({ code: "REFUSED" });
    await inInvocation(async () => {
      if (lane === "W2") expect(await client.takePin()).toBeUndefined();
      await expect(client.rawCall(endpoint, { action: "place" })).rejects.toMatchObject({ code: "REFUSED" });
      const to = await client.coalitionPreviewReader();
      await expect(to.read(endpoint, { action: "place" })).rejects.toMatchObject({ code: "REFUSED" });
      if (lane !== "W2") {
        const issued = client.issuePinned("stock-coa", { pid: A, created: pc.created[A] });
        expect(await client.callPinned(endpoint, { action: "place" }, issued.authority)).toMatchObject({ kind: "refused" });
      }
    }, client);
    expect(got).toEqual([]);
    expect(bytes).toEqual({});
  });

  it.each(["W2", "W1", undefined] as const)("refuses legacy capability or a peer swap without a context or camera send on %s", async lane => {
    const client = route(lane);
    const preflight = () => inInvocation(() => renderCoalitionPreview(client, async () => ({})), client);
    answer = () => ({ capability: "legacy" });
    await expect(preflight()).rejects.toThrow(/capability/);
    expect(got.map(x => x.params.action)).toEqual(["capabilities"]);
    got.length = 0;
    answer = (fn, p) => {
      if (fn === endpoint && p.action === "capabilities") replace();
      return reply(fn, p);
    };
    await expect(preflight()).rejects.toThrow();
    expect(got.map(x => [x.pid, x.params.action])).toEqual([[A, "capabilities"]]);
  });
});

describe.skipIf(process.platform !== "win32")("an owned lane", () => {
  const plugin = { target: "plugins" };
  const releaseBarrier = () => {
    let resume!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((done) => { reached = done; });
    const until = new Promise<void>((done) => { resume = done; });
    return { waiting, resume, pause: () => { reached(); return until; } };
  };

  it("does not bind an already-running run, a fabricated record, a failed renewal, or a record rewritten after the bound ping", async () => {
    const fresh = newSetup();
    expect(first(await fresh.tools.wb_launch({ gprojPath: join(addon, "addon.gproj") }))).toContain("Already Running");
    expect(first(await fresh.tools.wb_reload(plugin))).toContain("PIN_UNBOUND");
    replace();
    expect(first(await fresh.tools.wb_launch({}))).toContain("Already Running");
    const withFabricatedRecord = await fresh.tools.wb_reload(plugin);
    expect(first(withFabricatedRecord)).toContain("PIN_UNBOUND");
    expect(first(withFabricatedRecord)).toContain("save and close it from its UI or the session that owns it");

    const s = setup();
    expect((await launch(s, B, { kind: "failed", why: "test holder refused" })).isError).toBe(true);
    pc.listeners = [A]; pc.serving = A;
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();

    const ping = s.client.pingRun.bind(s.client);
    const rewrite = vi.spyOn(s.client, "pingRun").mockImplementationOnce(async (run) => {
      await ping(run);
      const written = JSON.parse(readFileSync(recordFile(B), "utf8"));
      writeFileSync(recordFile(B), JSON.stringify({ ...written, runNonce: "b".repeat(32) }));
    });
    expect(first(await launch(s, B))).toContain("identity unproven");
    pc.listeners = [A]; pc.serving = A;
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
    rewrite.mockRestore();
    expect((await launch(s, B)).isError).toBeUndefined();
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
    expect(got.at(-1)).toMatchObject({ pid: B, fn: "EMCP_WB_Reload", params: plugin });
  });

  it.each(["unrecorded", "not ready"])("a %s spawn cannot bind", async (kind) => {
    const s = newSetup();
    if (kind === "not ready") s.client.pingRun = async () => {
      s.client.launchIdentity = async () => ({ state: "absent" });
      throw new Error("test ping failed");
    };
    expect((await launch(s, B, kind === "unrecorded" ? { kind: "spawned", pid: B } : undefined)).isError).toBe(true);
    expect(first(await s.tools.wb_reload(plugin))).toContain("PIN_UNBOUND");
    expect(bytes[B] ?? 0).toBe(0);
  });

  it.each(["entry", "unbound entry", "pin", "connected peer"])("renewal during %s refuses the old registered invocation", async (step) => {
    const s = step === "unbound entry" ? newSetup() : setup();
    const barrier = releaseBarrier();
    const approved = () => helperRequests.filter((q) => Object.hasOwn(q, "bytes"));
    const checked = vi.fn();
    if (step === "entry" || step === "unbound entry") s.hooks.entry = barrier.pause;
    if (step === "pin") pc.beforeListeners = barrier.pause;
    if (step === "connected peer") {
      vi.mocked(s.client.closeSocket).mockImplementation((port, wire, wait, limit, verify, authorize, script, options) =>
        closeSocket(port, wire, wait, limit, async (socket) => {
          const why = await verify(socket);
          checked(why);
          return why;
        }, authorize, script, options));
      const onSent = vi.fn();
      const original = s.client.callPinned.bind(s.client);
      vi.spyOn(s.client, "callPinned").mockImplementation(((fn, params, auth, opts) =>
        original(fn, params, auth, { ...opts, onSent: () => { onSent(); opts?.onSent?.(); } })) as typeof s.client.callPinned);
      expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
      expect(approved()).toHaveLength(2);
      expect(onSent).toHaveBeenCalledTimes(2);
      helperRequests.length = 0;
      checked.mockClear();
      let once = true;
      s.hooks.slow = () => once ? (once = false, barrier.pause()) : Promise.resolve();
    }
    const waiting = s.tools.wb_reload(plugin);
    await barrier.waiting;
    s.hooks.entry = undefined;
    s.client.pingRun = async () => {};
    const probe = vi.spyOn(s.client, "probeMode").mockResolvedValue("edit");
    try {
      expect((await launch(s, B)).isError).toBeUndefined();
    } finally {
      probe.mockRestore();
      barrier.resume();
    }
    const r = await waiting;
    expect([r.isError, first(r)]).toEqual([true, expect.stringMatching(/PIN_STALE|not this call's Workbench PID 4001\. Nothing was sent/)]);
    expect(bytes[B] ?? 0).toBe(0);
    expect(approved()).toHaveLength(0);
    if (step === "connected peer") expect(checked.mock.calls).toEqual([[undefined]]);
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
    expect(got.at(-1)).toMatchObject({ pid: B, fn: "EMCP_WB_Reload", params: plugin });
  }, 40_000);

  it.each(["scripts", "plugins", "both"])("reload %s runs twice on P, then refuses Q without a request", async (target) => {
    const s = setup();
    answer = (fn) => fn === "EMCP_WB_Reload" ? { message: "ExecuteAction=true" } : undefined;
    const expected = target === "both" ? ["EMCP_WB_GetState", "marker", "ReloadScripts", "EMCP_WB_Reload"] :
      target === "scripts" ? ["EMCP_WB_GetState", "marker", "ReloadScripts"] : ["EMCP_WB_GetState", "EMCP_WB_Reload"];
    for (let i = 0; i < 2; i++) {
      const r = await s.tools.wb_reload({ target });
      expect(r.isError, first(r)).toBeUndefined();
      if (target !== "plugins") expect(first(r)).toContain("finished");
      if (target !== "scripts") expect(r.content[0].text).toContain("ExecuteAction=true");
      expect(sentFns().slice(i * expected.length)).toEqual(expected);
    }
    replace();
    const r = await s.tools.wb_reload({ target });
    expect(first(r)).toContain("PIN_REPLACED");
    expect(r.isError).toBe(true);
    expect(bytes[B] ?? 0).toBe(0);
    expect(got).toHaveLength(expected.length * 2);
    pc.listeners = [];
    expect(first(await s.tools.wb_reload({ target }))).toContain("PIN_REPLACED");
    pc.listeners = [A]; pc.serving = A;
    expect(first(await s.tools.wb_reload({ target }))).toContain("PIN_REPLACED");
  });

  it("the answered plugin request can fail to confirm the action", async () => {
    answer = () => ({ message: "ExecuteAction=false" });
    const r = await setup().tools.wb_reload(plugin);
    expect([r.isError, first(r), sentFns()]).toEqual([true, expect.stringContaining("not confirmed"), ["EMCP_WB_GetState", "EMCP_WB_Reload"]]);
  });

  it.each([
    ["wb_play", { reload: false }, "different PID"],
    ["wb_play", { reload: true }, "reused PID"],
    ["wb_stop", {}, "exited then replaced"],
  ] as const)("%s %j runs twice on P and refuses %s", async (tool, args, change) => {
    const s = setup();
    answer = (fn) => fn === "EMCP_WB_GetState" && tool === "wb_stop" ? { mode: "play" } : undefined;
    for (let i = 0; i < 2; i++) {
      const from = got.length;
      s.client.setMode("unknown");
      playing = false;
      const r = await s.tools[tool](args);
      expect(r.isError, r.content[0].text).toBeUndefined();
      const sent = sentFns().slice(from);
      expect(sent[0]).toBe("EMCP_WB_GetState");
      const play = tool === "wb_play";
      expect(sent.slice(play ? -2 : -1)).toEqual(play ? ["EMCP_WB_EditorControl:play", "EMCP_WB_GetState"] : ["EMCP_WB_EditorControl:stop"]);
      if (play) expect(sent).toEqual(expect.arrayContaining(["marker", "EMCP_WB_EditorControl:worldInfo"]));
      expect(sent.includes("ReloadScripts")).toBe(play && "reload" in args && args.reload);
      expect(sent).not.toContain("EMCP_WB_Reload");
    }
    if (change === "reused PID") pc.created[A]++;
    else if (change === "exited then replaced") {
      pc.listeners = [];
      s.client.launchIdentity = async () => ({ state: "absent" });
      expect(first(await s.tools[tool](args))).toContain("PIN_ENDED");
      replace();
    } else replace();
    const sent = got.length;
    const before = { ...bytes };
    const r = await s.tools[tool](args);
    expect(first(r)).toContain("PIN_REPLACED");
    expect(r.isError).toBe(true);
    expect([got.length, bytes]).toEqual([sent, before]);
  });

  it.each([false, true])("close after a separate reload (replacement: %s)", async (replacement) => {
    const s = setup();
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
    let exited = false;
    answer = (fn) => {
      if (fn === "EMCP_WB_Exit") exited = true;
      if (fn === "EMCP_WB_GetState") return { mode: "no_world" };
      if (fn === "EMCP_WB_EditorControl") return { worldPath: "", absPath: "", prefabEditMode: false, gameMode: false, entityCount: 0 };
    };
    const kill = vi.fn(() => { throw new Error("unexpected kill"); });
    const hold = vi.fn<typeof s.client.holdCloseRun>(async (run) => ({
      kind: "held",
      holder: { ...(await fakeRunHolder(s.client)(run))!, state: async () => exited ? "exited" : "running", close: () => {}, kill },
    }));
    s.client.holdCloseRun = hold;
    if (replacement) replace();
    const r = await s.tools.wb_close({ save: false, force: true });
    expect(first(r)).toContain(replacement ? "PIN_REPLACED" : "Workbench closed: no world open; exit answered");
    expect(hold).toHaveBeenCalledTimes(replacement ? 0 : 1);
    expect(kill).not.toHaveBeenCalled();
    expect(exited).toBe(!replacement);
    expect(bytes[B] ?? 0).toBe(0);
    expect(got.filter(({ fn }) => fn === "EMCP_WB_Exit")).toEqual(replacement ? [] : [{ pid: A, fn: "EMCP_WB_Exit", params: { save: false, guard: true, expectedWorld: "" } }]);
  });

  async function runtime(s: ReturnType<typeof setup>, run: (io: {
    inspect: () => Promise<Reply>; call: () => Promise<Reply>; opened: ReturnType<typeof vi.fn>;
    files: () => string[]; beforeOpen: (fn: () => void) => void;
  }) => Promise<void>) {
    const f = runtimeFixture();
    const before = process.env.ENFUSION_RUNTIME_ALLOWLIST;
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const go: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
    const server = invocationTools({
      registerTool: (n: string, _d: unknown, h: (typeof go)[string]) => { go[n] = h; },
      server: { connect: async () => {} },
    } as unknown as McpServer, s.client);
    let opening: (() => void) | undefined;
    const opened = vi.fn((file: string) => { opening?.(); return openSync(file, "wx"); });
    registerRuntimeTools(server, { ...s.config, projectPath: f.projects }, s.client, { profileRoot: () => f.profileRoot, open: opened });
    answer = (fn, params) => {
      if (fn === "EMCP_WB_RuntimeInspect") return { status: "ok", inPlayMode: 1, entityName: "E", components: [] };
      if (fn === "EMCP_WB_RuntimeCall") return { status: "ok", inPlayMode: 1, called: 1, receipt: params.receipt, returnType: "int", returnValue: "1" };
    };
    try {
      await run({
        inspect: () => go.runtime_inspect({ entityName: "E" }),
        call: () => go.runtime_call({ entityName: "E", componentClass: ENTRY.componentClass, method: ENTRY.method, args: [] }),
        opened, files: () => tokenList(f.tokenDir), beforeOpen: (fn) => { opening = fn; },
      });
    } finally {
      if (before === undefined) delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
      else process.env.ENFUSION_RUNTIME_ALLOWLIST = before;
    }
  }

  it.each([false, true])("runtime renewal with prior token: %s", async (prior) => {
    const s = setup();
    await runtime(s, async ({ inspect, call, opened, files }) => {
      if (prior) {
        expect(first(await inspect())).toContain("ok (untrusted game data)");
        expect(first(await call())).toContain(`ok: called ${ENTRY.componentClass}.${ENTRY.method}`);
      }
      s.client.pingRun = async () => {};
      const probe = vi.spyOn(s.client, "probeMode").mockResolvedValue("edit");
      expect((await launch(s, B)).isError).toBeUndefined();
      probe.mockRestore();
      const r = await inspect();
      if (prior) {
        expect(first(r)).toContain("start a new session");
        expect(first(r)).toContain("session that owns it");
        expect(bytes[B] ?? 0).toBe(0);
      } else {
        expect(first(r)).toContain("ok (untrusted game data)");
        expect([got.at(-1)?.pid, got.at(-1)?.fn]).toEqual([B, "EMCP_WB_RuntimeInspect"]);
      }
      expect(opened).toHaveBeenCalledTimes(1);
      expect(files()).toHaveLength(1);
    });
  });

  it.each(["prior owner", "replacement before token", "replacement during token", "replacement at socket"])("runtime refuses %s", async (change) => {
    const s = setup();
    await runtime(s, async ({ inspect, call, opened, beforeOpen }) => {
      if (change === "prior owner") {
        record(A, { ownerPid: 999_999, ownerCreated: 4 });
      } else if (change === "replacement before token") {
        replace();
      } else if (change === "replacement during token") {
        beforeOpen(replace);
      } else {
        pc.serving = B;
      }
      const r = await (change === "replacement at socket" ? call : inspect)();
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(change === "prior owner" ? "session that owns it" :
        change === "replacement at socket" ? "serves this connection" : "PIN_REPLACED");
      expect(opened).toHaveBeenCalledTimes(change === "replacement during token" || change === "replacement at socket" ? 1 : 0);
      expect(bytes).toEqual({});
    });
  });

  it("an unread observation does not taint the generation", async () => {
    const s = setup();
    pc.readThrows = true;
    expect(first(await s.tools.wb_reload(plugin))).toContain("the process could not be read");
    expect(bytes).toEqual({});
    pc.readThrows = false;
    pc.listeners = [];
    s.client.launchIdentity = async () => ({ state: "unknown" });
    expect(first(await s.tools.wb_reload(plugin))).toContain("PIN_NO_LISTENER");
    expect(bytes).toEqual({});
    pc.listeners = [A];
    expect((await s.tools.wb_reload(plugin)).isError).toBeUndefined();
    expect(got.at(-1)).toMatchObject({ pid: A, fn: "EMCP_WB_Reload" });
  });

  it("two overlapping script checks read only their marked runs under one logs root", async () => {
    const logRoot = mkdtempSync(join(root, "paired-"));
    const issue = (kind: string, name: string, line: number) => `14:45:03.100 SCRIPT (${kind}): @"Scripts/Game/${name}.c,${line}": ${name} message`;
    pc.second = { pid: B, port: pc.port === 5777 ? 5778 : 5777, exe: exe("w3") };
    pc.created[B] = OWNER_CREATED + 3_000;
    record(B, { lane: "W3", port: pc.second.port, exe: pc.second.exe });
    put(join(addon, "Scripts/Game/Alpha.c"));
    const pair = [];
    for (const pid of [A, B]) {
      const b = pid === B;
      const config = setup(b ? "W3" : "W2", b ? { workbenchPort: pc.second!.port, workbenchLaneExe: pc.second!.exe } : {}).config;
      const h = harness({ config, pid, root: logRoot, folder: b ? FOLDER.replace(/14$/, "17") : FOLDER, before: b ? [START1, issue("E", "Old", 997), CANT, TOOK] : [] });
      h.state.created = pc.created[pid];
      h.state.processes = async () => [A, B].map((p) => ({ pid: p, created: pc.created[p] }));
      h.client.portOwnerInfo = async () => ({ pid, created: pc.created[pid], owned: true, gproj: b ? "relative.gproj" : join(addon, "addon.gproj") });
      let call!: () => Promise<Reply>;
      h.client.pingRun = async () => {};
      const prepare = laneSpawn(h.client, { pid, created: pc.created[pid], exe: realpathSync.native(config.workbenchLaneExe!) });
      expect((await prepare(() => h.client.ensureRunning(join(addon, "addon.gproj")))).outcome).toBe("launched");
      registerScriptCheck(invocationTools({ registerTool: (_: string, _d: unknown, fn: (a: object) => Promise<Reply>) => (call = () => fn({ path: "Scripts/" })) } as unknown as McpServer, h.client), config, h.client);
      pair.push({ h, call });
    }
    const [a, b] = pair;
    a.h.at(100, () => {
      expect(b.h.state.markerName).toMatch(/^EMCP_Mark_/);
      a.h.append([START1, issue("E", "Alpha", 991)]);
      b.h.append([START1, issue("W", "Beta", 993)]);
      a.h.append([CANT]); b.h.append([TOOK]);
      a.h.ok(); b.h.ok();
    });
    const [ra, rb] = await Promise.all(pair.map(({ call }) => call()));
    expect([first(ra), first(rb)]).toEqual(["compile failed", "not clean"]);
    expect(ra.content[0].text).toContain("Alpha.c:991` Alpha message");
    expect(ra.content[0].text).toContain("A (this addon)");
    expect(ra.content[0].text).toContain("no -addonsDir on the Workbench command line");
    expect(rb.content[0].text).toContain("own addon unknown (no absolute -gproj)");
    expect(rb.content[0].text).toContain("Beta.c:993` Beta message");
    for (const [i, r] of [ra, rb].entries()) {
      const other = i ? ["Alpha.c", ":991", "Alpha message"] : ["Beta.c", ":993", "Beta message"];
      for (const word of [...other, "Old.c", ":997", "Old message", pair[1-i].h.state.markerName]) expect(r.content[0].text).not.toContain(word);
      const { h } = pair[i];
      expect(h.sent).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
      expect(vi.mocked(h.client.rawCall).mock.calls.map(([, , opts]) => opts?.to?.pid)).toEqual(Array(4).fill(i ? B : A));
    }
  });

  it("a clean W2 check on a Workbench without ValidateScripts sends exactly the four bound requests", async () => {
    const { tools, client } = setup();
    vi.spyOn(client, "portOwnerInfo").mockResolvedValue({ pid: A, created: OWNER_CREATED, owned: true, gproj: "relative.gproj" });
    const r = await tools.script_check({});
    expect(first(r)).toBe("compiled");
    expect(r.content[0].text).toContain("own addon unknown (no absolute -gproj)");
    expect(r.content[0].text).toContain("no -addonsDir on the Workbench command line");
    expect(sentFns()).toEqual(["ValidateScripts", "EMCP_WB_GetState", "marker", "ReloadScripts"]);
    expect(got.map(({ pid }) => pid)).toEqual([A,A,A,A]);
    expect(checks).toBe(4);
  });
  it("a clean W2 check through ValidateScripts sends one bound request per configuration", async () => {
    const { tools, client } = setup();
    vi.spyOn(client, "portOwnerInfo").mockResolvedValue({ pid: A, created: OWNER_CREATED, owned: true, gproj: "relative.gproj" });
    answer = (fn) => (fn === "ValidateScripts" ? { Errors: [], Warnings: [] } : undefined);
    expect(first(await tools.script_check({}))).toBe("compiled");
    expect(got.map(({ pid, fn, params }) => [pid, fn, params.Configuration])).toEqual([[A, "ValidateScripts", "WORKBENCH"], [A, "ValidateScripts", "HEADLESS"]]);
    expect(checks).toBe(2);
  });
  it.each(["ValidateScripts", "the mode probe", "marker", "ReloadScripts"])("script_check sends no bytes to the replacement before %s", async (step) => {
    const { client, tools } = setup();
    const snapshot = client.portOwnerInfo.bind(client);
    let reads = 0;
    client.portOwnerInfo = async () => {
      const o = await snapshot();
      if (++reads === 2 && step === "ValidateScripts") replace();
      return o;
    };
    answer = (fn) => {
      if ((step === "the mode probe" && fn === "ValidateScripts") || (step === "marker" && fn === "EMCP_WB_GetState") || (step === "ReloadScripts" && fn.startsWith("EMCP_Mark_"))) replace();
      return undefined;
    };
    expect(first(await tools.script_check({}))).toBe(`not confirmed: the Workbench on the port changed before ${step} was sent; nothing was sent to it`);
    expect(bytes[B] ?? 0).toBe(0);
    expect(reads).toBe(2);
  });

  it.each(["pin record", "second socket check"])("script_check refuses a failed %s with the exact probe reply", async (which) => {
    const { hooks, tools, client } = setup();
    if (which === "pin record") hooks.connection = () => rmSync(recordFile(A), { force: true });
    else {
      const proc = client.ownerProbe.proc;
      let reads = 0;
      vi.spyOn(client, "portOwnerInfo").mockResolvedValue({ pid: A, created: OWNER_CREATED, owned: true });
      client.ownerProbe.proc = (pid) => {
        if (++reads === 2) pc.atSocket[A] = OWNER_CREATED + 1;
        return proc(pid);
      };
    }
    expect(first(await tools.script_check({}))).toBe("not confirmed: the Workbench on the port changed before ValidateScripts was sent; nothing was sent to it");
    expect(bytes[A] ?? 0).toBe(0);
  });

  it.each([{ none: true as const }, { pid: A, created: OWNER_CREATED, owned: false }, { pid: B, created: OWNER_CREATED, owned: true }, { pid: A, created: OWNER_CREATED + 1, owned: true }])("script_check refuses a fresh snapshot %j that does not match its pin", async (fresh) => {
    const { tools, client } = setup();
    vi.spyOn(client, "portOwnerInfo").mockResolvedValueOnce({ pid: A }).mockResolvedValueOnce(fresh);
    expect(first(await tools.script_check({}))).toBe(`not confirmed: the Workbench on port ${pc.port} is not this lane's pinned Workbench PID ${A}; nothing was sent to it`);
    expect(got).toEqual([]);
  });

  it("script_check takes no foreign pin", async () => {
    rmSync(recordFile(A));
    const { tools, config } = setup();
    expect(first(await tools.script_check({}))).toContain((await lanePin(config)).refusal);
    expect(got).toEqual([]);
  });
  it("gives a pin of exactly the owned run, and only from the lane route", async () => {
    const { config } = setup();
    const { pin } = await lanePin(config);
    expect(pin).toEqual({ pid: A, created: OWNER_CREATED, ownerPid: process.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: 1, port: pc.port, lane: "W2", profile: undefined });
    expect(laneBoundPeer(pin!)).toMatchObject({ pid: A, created: OWNER_CREATED });
    expect(() => laneBoundPeer({ ...pin! })).toThrow("not a pin of the lane route");
  });

  it.each<[string, string, Record<string, unknown>, string, string, string[]]>([
    ["wb_reload", "wb_reload", { target: "scripts" }, "**Reload started after this request: finished**", "ReloadScripts was sent.", ["marker", "ReloadScripts"]],
    ["Play with reload", "wb_play", { reload: true }, "**Play Mode Started**", "Workbench is now compiling and entering game mode.", ["marker", "ReloadScripts", "EMCP_WB_EditorControl:play"]],
    [".ent open via wb_open_resource", "wb_open_resource", { path: "Worlds/W.ent" }, "**Resource Opened**", "Opened: Worlds/W.ent", ["EMCP_WB_EditorControl:openResource"]],
    [".ent open via wb_projects", "wb_projects", { action: "open", name: "Worlds/W.ent" }, "**Project Opened**", "Loaded: Worlds/W.ent", ["EMCP_WB_EditorControl:openResource"]],
    [".ent open via wb_resources", "wb_resources", { action: "open", path: "Worlds/W.ent" }, "**Opened resource: Worlds/W.ent**", "done", ["EMCP_WB_Resources"]],
    ["an entity create", "wb_entity_create", CREATE, "**Entity Created**", "- **Prefab:** {3333333333333333}Prefabs/X.et", ["EMCP_WB_GetState", "EMCP_WB_CreateEntity"]],
  ])("%s goes to the pinned process, every request checked on its socket", async (_n, name, args, heading, detail, fns) => {
    const r = await setup().tools[name](args);
    expect([first(r), !!r.isError], r.content[0].text).toEqual([heading, false]);
    expect(r.content[0].text).toContain(detail);
    expect(sentFns()).toEqual(expect.arrayContaining(fns));
    expect(got.every((q) => q.pid === A)).toBe(true);
    expect(bytes[A]).toBeGreaterThan(0);
    expect(checks).toBe(got.length);
  });

  it("a tuning server reload stays pinned and file-writing requests are not allowed", async () => {
    answer = (fn) => (fn === "EMCP_WB_GetState" ? { mode: "no_world" } : undefined);
    const { client } = setup();
    await client.inInvocation(async () => {
      await reloadScripts(client);
      replace();
      await expect(client.call("EMCP_WB_Resources", { action: "rebuild", path: "$A:x.et" })).rejects.toThrow("This request was not sent");
    });
    await client.inInvocation(async () => await expect(reloadScripts(client)).rejects.toThrow("PIN_REPLACED"));
    expect(got.filter((q) => q.fn !== "EMCP_WB_GetState").map((q) => [q.fn, q.pid])).toEqual([["ReloadScripts", A]]);
    pc.serving = A;
    const failed = await client.inInvocation(() => reloadScripts(client).catch(notifyFailure));
    expect(failed).toContain("Workbench was not notified");
  });

  it.each<[string, Record<string, unknown>]>([
    ["wb_projects", { action: "open", name: "addon.gproj" }],
    ["wb_open_resource", { path: "addon.gproj" }],
    ["wb_resources", { action: "open", path: "addon.gproj" }],
  ])("%s refuses a .gproj with zero bytes", async (name, args) => {
    const r = await setup().tools[name](args);
    expect([first(r).startsWith("Refused: addon.gproj is a project file"), r.isError]).toEqual([true, true]);
    expect([got.length, bytes[A]]).toEqual([0, undefined]);
  });

  it("wb_resources open of a .gproj is as before on W1", async () => {
    const r = await setup("W1").tools.wb_resources({ action: "open", path: "addon.gproj" });
    expect([first(r), !!r.isError]).toEqual(["**Opened resource: addon.gproj**", false]);
    expect([sentFns(), checks]).toEqual([["EMCP_WB_Resources"], 0]);
  });

  it.each<[string, () => void, Partial<Config>, string | undefined, string]>([
    ["foreign (no launch record)", () => rmSync(WORKBENCH_INSTANCES, { recursive: true }), {}, "W2", "foreign: port"],
    ["ambiguous", () => void (pc.listeners = [A, B]), {}, "W2", "ambiguous: several processes"],
    ["none", () => void (pc.listeners = []), {}, "W2", "PIN_NO_LISTENER"],
    ["own exe undeterminable", () => {}, { workbenchLaneExe: undefined }, "W2", "PIN_UNBOUND"],
    ["record unreadable", () => writeFileSync(recordFile(A), "{"), {}, "W2", "foreign: port"],
    ["lookup throws", () => void (pc.readThrows = true), {}, "W2", "foreign: port"],
    ["lane W10", () => {}, {}, "W10", "Refused on lane W10:"],
    ["a malformed lane", () => {}, {}, "w2", "Refused on lane w2:"],
  ])("%s: refused, nothing sent", async (_n, arrange, over, lane, why) => {
    arrange();
    const { tools } = setup(lane, over);
    for (const [name, args] of [["wb_entity_create", CREATE], ["wb_reload", { target: "scripts" }], ["wb_open_resource", { path: "Worlds/W.ent" }]] as const) {
      const r = await tools[name](args);
      expect(r.content[0].text, name).toContain(why);
      expect(r.isError, name).toBe(true);
    }
    expect(got).toEqual([]);
    expect(bytes).toEqual({});
  });

  it.each<[string, () => void, string]>([
    ["another PID serves the connection", () => void (pc.serving = B), `PID ${B} serves this connection, not PID ${A}`],
    ["the same PID with a new creation time", () => void (pc.atSocket = { [A]: 7 }), `PID ${A} is not the same process as before`],
  ])("replaced after the pin, %s: refused at the socket, zero bytes", async (_n, change, why) => {
    change();
    const r = await setup().tools.wb_entity_create(CREATE);
    expect(r.content[0].text).toContain(`Refused: lane W2: ${why}. Nothing was sent.`);
    expect(r.isError).toBe(true);
    expect(bytes).toEqual({});
  });

  it.each<[string, () => void]>([
    ["another owner", () => record(A, { ownerPid: 12, ownerCreated: 13 })],
    ["another owner start", () => record(A, { ownerStartedAt: 5 })],
    ["another lane", () => record(A, { lane: "W3" })],
    ["another port", () => record(A, { port: pc.port + 1 })],
    ["a profile", () => record(A, { profile: "p" })],
    ["removed", () => rmSync(recordFile(A))],
  ])("the launch record is %s after the connect: zero bytes", async (_n, change) => {
    const s = setup();
    s.hooks.connection = change;
    const r = await s.tools.wb_entity_create(CREATE);
    expect(r.content[0].text).toContain("Refused: lane W2:");
    expect(r.isError).toBe(true);
    expect(bytes).toEqual({});
  });

  it("outside runtime, a caller's own peer and a hand-built pin send nothing", async () => {
    const { client, config } = setup();
    const own = { pid: A, created: OWNER_CREATED, refuse: () => undefined };
    await expect(inInvocation(() => client.callBound("EMCP_WB_Exit", {}, own))).rejects.toThrow("Refused on lane W2:");
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      await expect(client.callBound("EMCP_WB_Exit", {}, own)).rejects.toThrow("not the Workbench this call is held to");
    });
    const { pin } = await lanePin(config);
    expect(() => laneBoundPeer(Object.freeze({ ...pin! }))).toThrow("not a pin");
    await expect(client.callBound("EMCP_WB_Exit", {}, { ...laneBoundPeer(pin!) })).rejects.toThrow("Refused on lane W2:");
    await expect(client.rawCall("EMCP_WB_Exit", {})).rejects.toThrow("Refused on lane W2:");
    await expect(client.call("EMCP_WB_Exit", {})).rejects.toThrow("Refused on lane W2:");
    expect(bytes).toEqual({});
  });

  it("a lane peer sent through callBound reaches the pinned process", async () => {
    const { client } = setup();
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      expect(await client.callBound("EMCP_WB_CreateEntity", {}, laneBoundPeer(pinnedBy(client)!))).toMatchObject({ result: { status: "ok" } });
    });
    expect(client.closeSocket).toHaveBeenCalledTimes(1);
    expect(got.map((q) => q.pid)).toEqual([A]);
  });

  it.each(["same run", "replacement", "noDiagnose"])("a strict reply timeout diagnoses only its verified peer: %s", async (which) => {
    const { client } = setup();
    const probe = vi.fn(async (pids: number[]) => pids.map((pid) => ({
      pid, dialogs: [{ hwnd: pid, cls: "Qt683QWindowIcon", text: "Owned dialog", visible: true, children: [], buttons: ["OK"] }],
    })));
    client.dialogProbe = probe;
    client.preflightProbe.processes = async () => [];
    answer = () => {
      if (which === "replacement") replace();
      return "silent";
    };
    const err = await client.inInvocation(() => client.call("EMCP_WB_CreateEntity", CREATE, {
      timeout: 200, noDiagnose: which === "noDiagnose",
    }).catch((e: unknown) => e));
    expect(err).toMatchObject({ code: "TIMEOUT", message: expect.stringContaining("The request was sent, and its outcome could not be confirmed") });
    if (which === "same run") {
      expect(err).toMatchObject({ dialogs: [{ pid: A }], message: expect.stringContaining("Owned dialog") });
      expect(probe).toHaveBeenCalledExactlyOnceWith([A]);
    } else {
      expect(probe).not.toHaveBeenCalled();
      expect(err).toMatchObject({ message: which === "replacement"
        ? expect.stringContaining("no dialog or process is named")
        : expect.not.stringContaining("no dialog or process is named") });
    }
    expect(client.closeSocket).toHaveBeenCalledTimes(1);
    expect(got).toEqual([{ pid: A, fn: "EMCP_WB_CreateEntity", params: CREATE }]);
    expect(bytes).toEqual({ [A]: expect.any(Number) });
    expect(bytes[A]).toBeGreaterThan(0);
  });

  it.each<[string, number, () => void, string]>([
      ["names the process that replaced the pinned one", B, replace, "the extra bound process is not the authorized run"],
      ["names another process", B, () => {}, "the extra bound process is not the authorized run"],
  ])("a send's own `to` adds to the call's pin: %s, zero bytes", async (_n, pid, change, why) => {
    const { client } = setup();
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      change();
      const to = { pid, created: pc.created[pid], refuse: () => undefined, deps: client.ownerProbe };
      await expect(client.rawCall("EMCP_WB_CreateEntity", {}, { to })).rejects.toThrow(why);
    });
    expect(bytes).toEqual({});
  });

  it("precheck read on one run, another takes the port before the act: the act refuses and the new run gets nothing", async () => {
    answer = (fn) => (fn === "EMCP_WB_GetState" ? (replace(), undefined) : undefined);
    const r = await setup().tools.wb_entity_create(CREATE);
    expect(r.content[0].text).toContain(`PID ${B} serves this connection, not PID ${A}`);
    expect(r.isError).toBe(true);
    expect(sentFns()).toEqual(["EMCP_WB_GetState"]);
    expect(bytes[B]).toBeUndefined();
  });

  it("wb_projects open: the unsaved check passes on the pinned run, another replaces it before the send", async () => {
    const s = setup();
    s.hooks.titles = replace;
    const r = await s.tools.wb_projects({ action: "open", name: "Worlds/W.ent" });
    expect(s.titled).toEqual([A]);
    expect(r.content[0].text).toContain("Nothing was sent.");
    expect(r.isError).toBe(true);
    expect(bytes).toEqual({});
  });

  it("the unsaved check reads no window of a process that is not the pinned one", async () => {
    const s = setup();
    s.client.worldProbe.netstat = async () => `  TCP    0.0.0.0:${pc.port}    0.0.0.0:0    LISTENING    ${B}\r\n`;
    const r = await s.tools.wb_open_resource({ path: "Worlds/W.ent" });
    expect(r.content[0].text).toContain(`PID ${B} listens on port ${pc.port}, not this call's Workbench PID ${A}. Nothing was sent.`);
    expect([r.isError, s.titled, got.length]).toEqual([true, [], 0]);
  });

  it("another run takes the port between the open and its readback: sent, not confirmed, and the new run gets nothing", async () => {
    answer = (_fn, params) => (params.action === "openResource" ? (replace(), undefined) : undefined);
    const r = await setup().tools.wb_open_resource({ path: "Worlds/W.ent" });
    const text = r.content[0].text;
    expect(first(r)).toContain("Error opening resource");
    expect(text).toContain("This request was not sent.");
    expect(text).toContain("The open was sent to Workbench but the world could not be confirmed");
    expect(text).not.toContain("Nothing was sent");
    expect(r.isError).toBe(true);
    expect(sentFns()).toEqual(["EMCP_WB_GetState", "EMCP_WB_EditorControl:openResource"]);
    expect(bytes[B]).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["wb_entity_create", CREATE, "EMCP_WB_CreateEntity"],
    ["wb_projects", { action: "open", name: "Worlds/W.ent" }, "EMCP_WB_EditorControl"],
  ])("%s with the reply lost: sent, outcome not confirmed", async (name, args, fn) => {
    answer = (f) => (f === fn ? "lost" : undefined);
    const r = await setup().tools[name](args);
    expect(r.content[0].text).toContain("The request was sent, and its outcome could not be confirmed");
    expect(r.content[0].text).not.toMatch(/[Nn]othing (was )?(changed|sent)/);
    expect(r.isError).toBe(true);
    expect(got.filter((q) => q.fn === fn)).toHaveLength(1);
  });

  it("two overlapping invocations on one client keep their own pins", async () => {
    const { client } = setup();
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let pinnedFirst!: () => void;
    const taken = new Promise<void>((done) => (pinnedFirst = done));
    const one = client.inInvocation(async () => {
      await laneGate(client);
      pinnedFirst();
      await held;
      expect(pinnedBy(client)?.pid).toBe(A);
      return client.call("EMCP_WB_CreateEntity", { name: "one" }).catch((e: Error) => e.message);
    });
    await taken;
    replace();
    await client.inInvocation(async () => {
      await expect(client.call("EMCP_WB_CreateEntity", { name: "two" })).rejects.toThrow("PIN_REPLACED");
      expect(pinnedBy(client)).toBeUndefined();
    });
    release();
    expect(await one).toContain("PIN_REPLACED");
    expect(got).toEqual([]);
  });

  it("an invocation whose pin was refused never takes a later one", async () => {
    const { client } = setup();
    pc.listeners = [];
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toContain("PIN_NO_LISTENER");
      pc.listeners = [A];
      await expect(client.call("EMCP_WB_ExecuteAction", {})).rejects.toThrow("PIN_NO_LISTENER");
    });
    expect(got).toEqual([]);
  });

  describe("reload outcomes", () => {
    it.each(["plugins", "both"])("confirms the exact plugin request for target %s", async (target) => {
      answer = (fn) => fn === "EMCP_WB_Reload" ? { message: "ExecuteAction=true" } : undefined;
      const r = await setup().tools.wb_reload({ target });
      expect(r.content[0].text).toContain("Plugin reload triggered");
      expect(r.isError).toBeUndefined();
      expect(got.filter(({ fn }) => fn === "EMCP_WB_Reload")).toEqual([
        { pid: A, fn: "EMCP_WB_Reload", params: { target: "plugins" } },
      ]);
      expect(sentFns()).toEqual(target === "both" ? ["EMCP_WB_GetState", "marker", "ReloadScripts", "EMCP_WB_Reload"] : ["EMCP_WB_GetState", "EMCP_WB_Reload"]);
    });

    it.each([
      ["wb_reload", { target: "scripts" }, "ReloadScripts", "**ReloadScripts: delivery unknown**"],
      ["wb_reload", { target: "scripts" }, "EMCP_Mark_", "**Request marker: delivery unknown. ReloadScripts was not sent.**"],
      ["wb_play", { reload: true }, "EMCP_Mark_", "**Request marker: delivery unknown. ReloadScripts was not sent.**"],
    ] as const)("%s stops after an unconfirmed write of %s", async (tool, args, target, heading) => {
      const { client, tools } = setup();
      const script = CLOSE_SOCKET.replace("  [Console]::Out.WriteLine('sent')", "  throw 'test write completion'");
      let attempts = 0;
      vi.mocked(client.closeSocket).mockImplementation((p, b, ms, limit, verify, authorize, original, opts) => {
        if (!b.includes(target)) return loopbackSocket(p, b, ms, limit, verify, authorize, original, opts);
        attempts++;
        return closeSocket(p, b, ms, limit, verify, authorize, script, opts);
      });
      const r = await tools[tool](args);
      const text = r.content[0].text;
      expect(r.isError).toBe(true);
      expect(text).toContain(heading);
      expect(attempts).toBe(1);
      if (target === "ReloadScripts") expect(text).not.toMatch(/\bsent\b/i);
      else expect(sentFns()).not.toContain("ReloadScripts");
      if (tool === "wb_play") {
        expect(text).toContain("Play was not started.");
        expect(sentFns()).not.toContain("EMCP_WB_EditorControl:play");
      }
    }, 30_000);

    it("refused: Reload not sent, zero bytes, onSend never fired", async () => {
      pc.serving = B;
      const s = setup();
      const r = await s.tools.wb_reload({ target: "scripts" });
      expect([first(r).startsWith("**Reload not sent:"), r.isError, bytes]).toEqual([true, true, {}]);
      const onSend = vi.fn();
      const direct = await s.client.inInvocation(async () => {
        await laneGate(s.client);
        return sendReload(s.client, onSend);
      });
      expect([direct.cls, onSend.mock.calls.length, bytes]).toEqual(["notSent", 0, {}]);
    });

    it("refused after the marker: the marker went out, ReloadScripts did not", async () => {
      answer = (fn) => (fn.startsWith("EMCP_Mark_") ? (replace(), undefined) : undefined);
      const r = await setup().tools.wb_reload({ target: "scripts" });
      expect(first(r)).toContain("Reload not sent: Refused: lane W2");
      expect([r.isError, sentFns(), bytes[B]]).toEqual([true, ["EMCP_WB_GetState", "marker"], undefined]);
    });

    it.each<[string, Record<string, unknown>]>([
      ["wb_reload", { target: "scripts" }],
      ["wb_play", { reload: true }],
    ])("%s: a process read of another PID refuses before the marker", async (name, args) => {
      const s = setup();
      s.client.ownerProbe.listeners = async () => JSON.stringify([{ LocalAddress: "0.0.0.0", LocalPort: pc.port, OwningProcess: B }]);
      const r = await s.tools[name](args);
      expect(r.content[0].text).toContain(`Reload not sent: this call's Workbench PID ${A}`);
      expect([r.isError, sentFns().filter((f) => f === "marker" || f === "ReloadScripts" || f.endsWith(":play"))]).toEqual([true, []]);
      expect(bytes[B]).toBeUndefined();
    });

    it("sent and not confirmed when the answer is lost", async () => {
      answer = (fn) => (fn === "ReloadScripts" ? "lost" : undefined);
      const s = setup();
      s.client.reloadProbe.now = (() => {
        let t = 0;
        return () => (t += 60_000);
      })();
      writeFileSync(join(logs, FOLDER, "console.log"), [...HEADER, ""].join("\r\n"));
      const onSend = vi.fn();
      const direct = await s.client.inInvocation(async () => {
        await laneGate(s.client);
        return sendReload(s.client, onSend);
      });
      expect([direct.cls, onSend.mock.calls.length]).toEqual(["lost", 1]);
      expect((direct as { message: string }).message).toContain("its outcome could not be confirmed");
    });
  });

  it("a read from a read tool on a foreign lane is sent unbound, as before", async () => {
    rmSync(WORKBENCH_INSTANCES, { recursive: true });
    const { client, tools } = setup();
    const r = await tools.wb_entity_list({});
    expect([sentFns(), checks, !!r.isError]).toEqual([["EMCP_WB_ListEntities"], 0, false]);
    expect(client.holdRun).not.toHaveBeenCalled();
    expect(client.closeSocket).not.toHaveBeenCalled();
  });

  it("still attaches no watcher by itself", async () => {
    const { client } = setup();
    expect((await client.watchCheck()).text).toBe(`Workbench not watched: ${laneActingRefusal({ lane: "W2" })}`);
  });
});

describe.skipIf(process.platform !== "win32")("the invocation request allowlist", () => {
  const lifted = [
    ["scenario_create", { type: "base", baseName: "Alpha", baseFaction: "US", position: "1 0 1", patrolCount: 0 }, "EMCP_WB_CreateEntity"],
    ["wb_clipboard", { action: "copy" }, "EMCP_WB_Clipboard"],
    ["wb_component", { action: "add", entityName: "E", componentClass: "C" }, "EMCP_WB_Components"],
    ["wb_entity_create", CREATE, "EMCP_WB_CreateEntity"],
    ["wb_entity_delete", { name: "E" }, "EMCP_WB_DeleteEntity"],
    ["wb_entity_inspect", { name: "E" }, "EMCP_WB_GetEntity"],
    ["wb_entity_list", {}, "EMCP_WB_ListEntities"],
    ["wb_entity_modify", { action: "move", name: "E", value: "1 0 1" }, "EMCP_WB_ModifyEntity"],
    ["wb_entity_select", { action: "select", name: "E" }, "EMCP_WB_SelectEntity"],
    ["wb_layers", { action: "toggleLock", layerPath: "L" }, "EMCP_WB_Layers"],
    ["wb_localization", { action: "insert", itemId: "STR_TEST" }, "EMCP_WB_Localization"],
    ["wb_open_resource", { path: "Prefabs/X.et" }, "EMCP_WB_EditorControl:openResource"],
    ["wb_play", { reload: true }, "EMCP_WB_EditorControl:play"],
    ["wb_projects", { action: "list" }, "GetLoadedProjects"],
    ["wb_read_props", { resource: "Prefabs/X.et" }, "EMCP_WB_ReadProps"],
    ["wb_reload", { target: "both" }, "EMCP_WB_Reload"],
    ["wb_script_editor", { action: "openFile", path: "Scripts/Game/X.c" }, "EMCP_WB_ScriptEditor"],
    ["wb_stop", {}, "EMCP_WB_EditorControl:stop"],
    ["wb_terrain", { action: "getBounds" }, "EMCP_WB_Terrain"],
    ["wb_undo_redo", { action: "undo" }, "EMCP_WB_EditorControl:undo"],
    ["wb_validate", { path: "Textures/T.edds" }, "TextureValidator"],
  ] as const;

  it("covers every net-only tool in the registration table", () => {
    expect(lifted.map(([name]) => name).sort()).toEqual(TOOL_TABLE.filter((t) => t.writes === "net only").map((t) => t.name).sort());
  });

  it.each(lifted)("%s sends its production requests through the authority", async (tool, args, expected) => {
    const { client, tools } = setup("W2", {}, true);
    const strict = vi.spyOn(client, "callPinned");
    const gate = vi.spyOn(client as unknown as { sendGate: () => unknown }, "sendGate");
    if (tool === "wb_validate") client.portOwnerInfo = textureOwner(A, OWNER_CREATED);
    answer = (fn) => fn === "EMCP_WB_GetState" && tool === "wb_stop" ? { mode: "play" } : undefined;
    const r = await tools[tool](args);
    expect(sentFns(), r.content[0].text).toContain(expected);
    expect(strict.mock.calls.map(([fn, params]) => [fn, params])).toEqual(got.map(({ fn, params }) => [fn, params]));
    expect(client.closeSocket).toHaveBeenCalledTimes(got.length);
    expect(gate).not.toHaveBeenCalled();
  });

  it("accepts the empty marker, rejects disallowed functions and actions and leaves the other kinds narrow", async () => {
    const { client } = setup();
    const marker = "EMCP_Mark_0123456789abcdef";
    const create = "EMCP_WB_CreateEntity";
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      const pin = pinnedBy(client)!;
      const issue = client.issuePinned("lane-invocation", pin);
      expect(issue.authority).toBeDefined();
      const bad = [
        ["Unknown", {}], ["EMCP_WB_Exit", { save: false }], ["EMCP_WB_Prefabs", { action: "createChild" }],
        ["EMCP_WB_EditorControl", { action: "save" }], ["EMCP_WB_RuntimeCall", {}], ["EMCP_WB_ExecuteAction", {}],
        ["EMCP_WB_ModifyEntity", { action: "setArray" }], ["EMCP_WB_Resources", { action: "rebuild" }],
        ["EMCP_WB_Reload", { target: "scripts" }], [marker, { payload: "x" }], [marker.toUpperCase(), {}],
        [create, { toJSON: () => ({}) }],
      ] as const;
      for (const [fn, params] of bad) expect(await client.callPinned(fn, params, issue.authority)).toMatchObject({ kind: "refused" });
      const close = client.issuePinned("lane-close", pin);
      const { record: saved } = (await import("../../src/utils/instances.js")).authorizingRecord(pin, { lane: "W2" });
      const run = client.issuePinned("lane-runtime", pin, { record: saved, last: () => undefined });
      for (const { authority } of [close, run]) {
        expect(authority).toBeDefined();
        expect(await client.callPinned(create, {}, authority)).toMatchObject({ kind: "refused" });
      }
      expect(client.issuePinned("lane-invocation", { ...pin })).toMatchObject({ why: expect.stringContaining("did not issue this lane pin") });
      expect(bytes).toEqual({});
      expect(client.closeSocket).not.toHaveBeenCalled();
      await expect(client.rawCall(marker)).rejects.toThrow("Undefined API func");
      expect(sentFns()).toEqual(["marker"]);
      expect(client.closeSocket).toHaveBeenCalledTimes(1);
    });
    for (const lane of ["W1", undefined]) {
      const { client } = setup("W1", { lane });
      expect(client.issuePinned("lane-invocation", { pid: A, created: OWNER_CREATED })).toMatchObject({ why: expect.stringContaining("not for this session's lane") });
    }
  });

  it.each(["W1", undefined])("lane %s sends read and acting requests on the Node path", async (lane) => {
    const { client } = setup("W1", { lane });
    await inInvocation(async () => {
      await client.call("EMCP_WB_GetState");
      await client.call("EMCP_WB_CreateEntity");
    });
    expect(sentFns()).toEqual(["EMCP_WB_GetState", "EMCP_WB_CreateEntity"]);
    expect(client.closeSocket).not.toHaveBeenCalled();
    expect(client.holdRun).not.toHaveBeenCalled();
  });
});

const existing = join(addon, "Prefabs", "P.et");
const unregistered = join(addon, "Prefabs", "R.et");
const VEHICLE = "Prefabs/Vehicles/Wheeled/Fix/Fix_base.et";
const ANCESTOR = "{3333333333333333}Prefabs/Src.et";
put(join(root, "game", "addons", "data", "Prefabs", "Src.et"), "GenericEntity {\n}\n");
const tree = (dir: string) =>
  (readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? f : `${f} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
  });
const addonFiles = () => {
  for (const d of ["Prefabs", "Configs", join("Worlds", "New")]) rmSync(join(addon, d), { recursive: true, force: true });
  put(existing, "GenericEntity {\n}\n");
  put(`${existing}.meta`, 'MetaFileClass {\n Name "{6666666666666666}Prefabs/P.et"\n}\n');
  put(unregistered, "GenericEntity {\n}\n");
};

const WRITES: [string, string, Record<string, unknown>][] = [
  ["a child prefab", "wb_prefabs", { action: "createChild", ancestor: ANCESTOR, templatePath: "Prefabs/New/Child.et", projectPath: addon }],
  ["a template", "wb_prefabs", { action: "createTemplate", entityName: "E", templatePath: "Prefabs/New/T.et", projectPath: addon }],
  ["a prefab value", "wb_prefabs", { action: "setValue", prefabPath: "Prefabs/P.et", propertyKey: "coords", value: "1 2 3", projectPath: addon }],
  ["prefab addArrayItem", "wb_prefabs", { action: "addArrayItem", prefabPath: "Prefabs/P.et", propertyKey: "items", projectPath: addon }],
  ["prefab removeArrayItem", "wb_prefabs", { action: "removeArrayItem", prefabPath: "Prefabs/P.et", propertyKey: "items", projectPath: addon }],
  ["prefab setArray", "wb_prefabs", { action: "setArray", prefabPath: "Prefabs/P.et", propertyKey: "items", projectPath: addon }],
  ["a prefab save", "wb_prefabs", { action: "save", entityName: "E" }],
  ["a register", "wb_resources", { action: "register", path: unregistered }],
  ["a rebuild", "wb_resources", { action: "rebuild", path: "$A:Prefabs/P.et" }],
  ["a new world", "wb_resources", { action: "createWorld", path: "Worlds/New/N.ent", parent: "{4444444444444444}Worlds/P.ent", projectPath: addon }],
  ["a game duplicate with registration", "game_duplicate", DUPLICATE],
  ["a game duplicate without registration", "game_duplicate", { ...DUPLICATE, register: false }],
  ["an entity duplicate", "wb_entity_duplicate", { entityName: "E", destPath: "Prefabs/Dup/D.et", projectPath: addon, replaceInScene: false }],
  ["a world save", "wb_save", {}],
  ["a menu action", "wb_execute_action", { menuPath: "Edit,Undo", module: "WorldEditor" }],
  ["a menu exit", "wb_execute_action", { menuPath: "File,Exit", module: "WorldEditor" }],
];

async function session(config: Config) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, { ...loadConfig(), ...config });
  const client = new Client({ name: "t", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  return { call: async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Reply, close: () => client.close() };
}

describe.skipIf(process.platform !== "win32")("a tool that writes files on an owned lane", () => {
  beforeEach(addonFiles);

  it.each(["addArrayItem", "removeArrayItem", "setArray"])("refuses an entity %s before sending", async (action) => {
    const s = await session(setup().config);
    const r = await s.call("wb_entity_modify", { action, name: "E", propertyKey: "items", value: "[]" });
    await s.close();
    expect([r.content[0].text, r.isError, got, bytes]).toEqual([laneActingRefusal({ lane: "W2" }, `wb_entity_modify ${action}`), true, [], {}]);
  });

  it.each(WRITES)("%s is refused: nothing sent, written or created", async (_n, name, args) => {
    const s = await session(setup().config);
    const before = tree(addon);
    const r = await s.call(name, args);
    await s.close();
    const act = ["wb_prefabs", "wb_resources"].includes(name) ? `${name} ${args.action}` : name;
    expect([r.content[0].text, r.isError]).toEqual([laneFileRefusal({ lane: "W2" }, act), true]);
    expect(tree(addon)).toEqual(before);
    expect([got, bytes]).toEqual([[], {}]);
  });

  it("the refusal says what is not available and names no order", () => {
    expect(laneFileRefusal({ lane: "W2" })).toBe("Refused on lane W2: writing files is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.");
    expect([laneFileRefusal({ lane: "W1" }), laneFileRefusal({ lane: undefined })]).toEqual([undefined, undefined]);
  });

  it.each(WRITES)("%s is not refused by the gate on W1 or with no lane", (_n, name, args) => {
    expect([toolLaneRefusal({ lane: "W1" }, name, args.action), toolLaneRefusal({ lane: undefined }, name, args.action)]).toEqual([undefined, undefined]);
  });

  it.each<[string, string | undefined]>([
    ["wb_prefabs", undefined], ["wb_prefabs", "locate"], ["wb_prefabs", "getGuid"], ["wb_prefabs", "getAncestor"],
    ["wb_resources", undefined], ["wb_resources", "getInfo"], ["wb_resources", "open"],
  ])("%s %s writes nothing and stays available", (name, action) => {
    expect(toolLaneRefusal({ lane: "W2" }, name, action)).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "win32")("an explicit lane peer and what is known of a send", () => {
  const explicit = (s: ReturnType<typeof setup>) => s.client.inInvocation(async () => {
    expect(await laneGate(s.client)).toBeUndefined();
    return s.client.callBound("EMCP_WB_CreateEntity", { prefab: CREATE.prefab }, laneBoundPeer(pinnedBy(s.client)!), { timeout: 2000 });
  });

  it("an explicit peer of another owned run than the call's pin sends nothing", async () => {
    const { client, config } = setup();
    await client.inInvocation(async () => {
      await laneGate(client);
      replace();
      const { pin } = await lanePin(config);
      expect(pin!.pid).toBe(B);
      const r = await client.callBound("EMCP_WB_ExecuteAction", { menuPath: "Edit,Undo" }, laneBoundPeer(pin!));
      expect(r).toEqual({ refused: expect.stringContaining("not the Workbench this call is held to") });
    });
    expect([got.length, bytes]).toEqual([0, {}]);
  });

  it.each<["end" | "open", string]>([
    ["open", "bytes or EOF arrived before the request was written"],
    ["end", "bytes or EOF arrived before the request was written"],
  ])("an answer during the peer check, connection then %s: refused, zero bytes", async (kind, why) => {
    early = kind;
    const s = setup();
    s.hooks.slow = () => new Promise((r) => setTimeout(r, 200));
    expect(await explicit(s)).toEqual({ refused: expect.stringContaining(why) });
    expect([got.length, bytes]).toEqual([0, {}]);
  });

  it("an answer before the checked write of the call's own pin is refused too", async () => {
    early = "end";
    const s = setup();
    s.hooks.slow = () => new Promise((r) => setTimeout(r, 200));
    await expect(s.client.inInvocation(() => s.client.call("EMCP_WB_CreateEntity", {}))).rejects.toThrow("before the request was written. Nothing was sent");
    expect(bytes).toEqual({});
  });

  it.each<[string, Answer, string]>([
    ["a handler error", { status: "error", message: "the handler's reason" }, "the handler's reason"],
    ["a wire error", "wire:the handler's reason", "the handler's reason"],
    ["a lost reply", "lost", ""],
  ])("explicit peer, written and answered with %s: sent, not confirmed, with the reason", async (_n, said, reason) => {
    answer = () => said;
    const e = (await explicit(setup()).then(() => undefined, (x: unknown) => x)) as Error;
    expect(e.message).toContain(reason);
    expect(e.message).toContain("The request was sent, and its outcome could not be confirmed");
    expect(bytes[A]).toBeGreaterThan(0);
  });

  const routes: [string, (s: ReturnType<typeof setup>) => Promise<unknown>][] = [
    ["explicit peer", explicit],
    ["call's own pin", (s) => s.client.inInvocation(() => s.client.call("EMCP_WB_CreateEntity", { prefab: CREATE.prefab }, { timeout: 2000 }))],
  ];
  const failure = (run: Promise<unknown>) => run.then(() => undefined, (x: unknown) => x as Error);

  it.each(routes)("%s, written and answered with an undefined function: reason, not confirmed and the advice", async (_n, send) => {
    answer = () => "unknown-func";
    const e = await failure(send(setup()));
    expect(e?.message).toContain("Workbench error: Undefined API func. The request was sent, and its outcome could not be confirmed.");
    expect(e?.message).toContain('does not expose "EMCP_WB_CreateEntity"');
    expect(bytes[A]).toBeGreaterThan(0);
  });

  it.each(routes)("%s, written and answered with a bare Ok: not confirmed, with the decode reason", async (_n, send) => {
    answer = () => "bare";
    const e = await failure(send(setup()));
    expect(e?.message).toContain("Ok status with no payload");
    expect(e?.message).toContain("The request was sent, and its outcome could not be confirmed");
    expect(bytes[A]).toBeGreaterThan(0);
  });

  it("ReloadScripts answered with a bare Ok is its whole answer", async () => {
    answer = (fn) => (fn === "EMCP_WB_GetState" ? { mode: "no_world" } : undefined);
    const s = setup();
    const e = await failure(s.client.inInvocation(() => s.client.call("ReloadScripts")));
    expect(e?.message).toBe("Workbench error: Ok status with no payload: possible truncated response");
    expect(await s.client.inInvocation(() => reloadScripts(s.client))).toContain("Workbench accepted the reload");
    expect(bytes[A]).toBeGreaterThan(0);
  });

  it.each<[string, Answer]>([
    ["a handler error", { status: "error", message: "the handler's reason" }],
    ["a wire error", "wire:the handler's reason"],
  ])("a tool's written request answered with %s: sent, not confirmed, with the reason", async (_n, said) => {
    answer = (fn) => (fn === "EMCP_WB_CreateEntity" ? said : undefined);
    const r = await setup().tools.wb_entity_create(CREATE);
    expect(r.content[0].text).toContain("the handler's reason");
    expect(r.content[0].text).toContain("The request was sent, and its outcome could not be confirmed");
    expect(r.isError).toBe(true);
  });

  it("the real wb_reload with a lost answer: sent and not confirmed", async () => {
    answer = (fn) => (fn === "ReloadScripts" ? "lost" : undefined);
    const s = setup();
    let late = 0;
    s.client.reloadProbe.now = () => performance.now() + (got.some((q) => q.fn === "ReloadScripts") ? (late += 60_000) : 0);
    const r = await s.tools.wb_reload({ target: "scripts" });
    expect(first(r)).toBe("**Not confirmed: no reload-start line after this request within 300 s**");
    expect(r.content[0].text).toContain("ReloadScripts was sent.");
    expect(r.isError).toBe(true);
    expect(sentFns()).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
    expect(bytes[A]).toBeGreaterThan(0);
  });

  it("two overlapping registered tool calls keep their own pins", async () => {
    const s = setup();
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let reached!: () => void;
    const first = new Promise<void>((done) => (reached = done));
    let slowOnce = true;
    s.hooks.slow = () => (slowOnce && got.some((q) => q.fn === "EMCP_WB_GetState") ? ((slowOnce = false), reached(), held) : Promise.resolve());
    const one = s.tools.wb_open_resource({ path: "Worlds/W.ent" });
    await first;
    const before = got.slice();
    const readBytes = bytes[A];
    const two = await (async () => {
      replace();
      return s.tools.wb_entity_create(CREATE);
    })().finally(release);
    for (const r of [two, await one]) {
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("PIN_REPLACED");
    }
    expect(before).toEqual([{ pid: A, fn: "EMCP_WB_GetState", params: {} }]);
    expect(readBytes).toBeGreaterThan(0);
    expect(got).toEqual(before);
    expect(bytes).toEqual({ [A]: readBytes });
  });
});

describe.skipIf(process.platform !== "win32")("the tuning server's own HTTP entry", () => {
  const post = async (s: ReturnType<typeof setup>, postWrite: string, target = addon, fileConfig = s.config) => {
    cpSync(fileURLToPath(new URL("../tuning-server/fixtures/vanilla/Prefabs/Vehicles", import.meta.url)), join(target, "Prefabs", "Vehicles"), { recursive: true });
    const before = tree(target);
    const server = tuningEntry(fileConfig, s.client, { name: "A", path: target }, true, postWrite);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/vehicles/${VEHICLE}`;
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ changes: { engine: { MaxPower: 95 } } }) });
      return { status: res.status, body: (await res.json()) as { message: string; workbench?: string }, unchanged: JSON.stringify(tree(target)) === JSON.stringify(before) };
    } finally {
      server.close();
    }
  };
  beforeEach(addonFiles);

  it.each(["A", "B_proj", "B_dep", "D"].flatMap((target) => ["menu:Edit,Undo", "rebuild"].map((act) => [act, target] as const)))(
    "on an owned lane refuses the write and its %s for %s: file unchanged, zero bytes", async (postWrite, target) => {
      const path = join(root, "projects", target);
      const r = await post(setup(), postWrite, path);
      expect([r.status, r.body.message, r.unchanged]).toEqual([403, laneFileRefusal({ lane: "W2" }, "tuning server writes"), true]);
      expect([got, bytes, existsSync(join(path, ...VEHICLE.split("/")))]).toEqual([[], {}, true]);
    }
  );

  it("on W1 writes and sends the menu action as before", async () => {
    const r = await post(setup("W1"), "menu:Edit,Undo");
    expect([r.status, r.unchanged, r.body.workbench]).toEqual([200, false, "Workbench [menu:Edit,Undo]: done"]);
    expect([got.map((q) => [q.fn, q.params.menuPath]), checks]).toEqual([[["EMCP_WB_ExecuteAction", "Edit,Undo"]], 0]);
  });

  it("keeps a permitted file write separate from an unbound lane notification", async () => {
    answer = (fn) => (fn === "EMCP_WB_GetState" ? { mode: "no_world" } : undefined);
    const listener = setup();
    const tuning = newSetup();
    expect(tuning.client).not.toBe(listener.client);
    const r = await post(tuning, "scripts", addon, { ...tuning.config, lane: "W1" });
    expect([r.status, r.unchanged, r.body.workbench]).toEqual([200, false, expect.stringContaining("PIN_UNBOUND")]);
    expect(got).toEqual([]);
  });
});
