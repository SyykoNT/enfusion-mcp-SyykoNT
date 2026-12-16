import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { generateGproj } from "../../src/templates/gproj.js";
import { registerWbConnect } from "../../src/tools/wb-connect.js";
import { registerWbState } from "../../src/tools/wb-state.js";
import { connectionPid, pidInstanceFile, type ServedConnection } from "../../src/utils/instances.js";
import type { ProcInfo } from "../../src/utils/process.js";
import { ensureWatched } from "../../src/watchdog/auto-attach.js";
import type { StartWatcher } from "../../src/watchdog/wb-watch.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import * as disk from "../../src/workbench/handler-presence.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";
import { rmSync } from "../helpers/rm-tree.js";

const wire = vi.hoisted(() => ({
  writes: [] as Buffer[],
  check: vi.fn(async (): Promise<string | undefined> => undefined),
}));

vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  holdRun: async () => ({ check: wire.check, release: () => {} }),
  closeSocket: async (...args: Parameters<typeof import("../../src/utils/lane-process.js").closeSocket>) => {
    const [port, bytes, , , verify, authorize] = args;
    const why = (await verify({ remotePort: port, remoteAddress: "127.0.0.1", localPort: 12345, localAddress: "127.0.0.1" })) ?? authorize();
    if (why !== undefined) return { kind: "refused", why };
    wire.writes.push(bytes);
    return { kind: "reply", bytes: Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]) };
  },
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: () => [],
  crashReporters: () => [],
}));
vi.mock("../../src/workbench/status.js", async (orig) => ({ ...(await orig<typeof import("../../src/workbench/status.js")>()), formatConnectionStatus: () => "" }));

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "emcp-handler-presence-")); });
afterEach(() => {
  vi.restoreAllMocks();
  wire.writes.length = 0;
  wire.check.mockClear();
  rmSync(root, { recursive: true, force: true });
});

function addon(name: string, dependencies?: string[]): string {
  mkdirSync(join(root, name));
  const file = join(root, name, "addon.gproj");
  writeFileSync(file, generateGproj({ name, dependencies }));
  return file;
}

function bundle(name: string): void {
  const folder = join(root, name, "Scripts", "WorkbenchGame", "EnfusionMCP");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "EMCP_WB_GetState.c"), "// disk evidence, not a registered handler\n");
}

const cmd = (project: string) => `ArmaReforgerWorkbenchSteamDiag.exe -gproj "${project}"`;
const absentLine = "EMCP handlers not loaded in this Workbench's project";
const incident = "Incident shape";
function incidentAddon(): string {
  const project = addon(incident, ["ABCDABCDABCDABCD", "1234123412341234"]);
  const folder = join(dirname(project), "Scripts", "WorkbenchGame");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "FixturePing.c"), "class FixturePing : NetApiHandler {}\n");
  return project;
}
const absentReply = (project: string) => `${absentLine}: ${project}. ` +
  "No standard EMCP bundle found in the startup project's Scripts/WorkbenchGame/EnfusionMCP folder; " +
  "runtime registration, including dependencies, was not verified. No request was sent.";

it("matches the exact connected socket from netstat, not an arbitrary listener or a second address", async () => {
  const c = { address: "::1", port: 5775, peerAddress: "::1", peerPort: 50000 };
  const rows = [
    "TCP  0.0.0.0:5775  0.0.0.0:0  LISTENING  7",
    "TCP  127.0.0.1:5775  127.0.0.1:50000  ESTABLISHED  17",
    "TCP  [::1]:50000  [::1]:5775  ESTABLISHED  52",
    "TCP  [::1]:5775  [::1]:50000  VERBUNDEN  42",
  ].join("\r\n");
  expect(await connectionPid(c, (pair) => disk.netstatConnection(pair, async () => rows))).toBe(42);
  expect(await connectionPid(c, (pair) => disk.netstatConnection(pair, async () => `${rows}\r\nTCP [::1]:5775 [::1]:50000 ESTABLISHED 99`))).toBe("who serves this connection could not be read");
});

it("uses the standard loose project only, not packages or ambiguous layouts", () => {
  const a = addon("A");
  const b = addon("B", ["ABCDABCDABCDABCD"]);
  const c = addon("C");
  bundle("C");
  const check = (p: string, extra = "") => disk.inspectHandlerDisk(p, cmd(p) + extra, "EnfusionMCP");
  expect(check(a, ` -addonsDir "${root}"`)).toBe("absent");
  expect(check(a, " -addons=C")).toBe("unknown");
  expect(check(b)).toBe("absent");
  expect(check(c)).toBe("present");
  expect(check(join(root, "missing.gproj"))).toBe("unknown");
  mkdirSync(join(root, "A", "Scripts", "WorkbenchGame"), { recursive: true });
  writeFileSync(join(root, "A", "Scripts", "WorkbenchGame", "MovedHandler.c"), "");
  expect(check(a)).toBe("absent");
  writeFileSync(b, generateGproj({ name: "B", dependencies: ["not-a-guid"] }));
  expect(check(b)).toBe("unknown");
  writeFileSync(join(root, "B", "addon.gproj"), generateGproj({ name: "B" }));
  writeFileSync(join(root, "B", "data.pak"), "");
  expect(check(b)).toBe("unknown");
});

describe.skipIf(process.platform !== "win32")("the local handler gate", () => {
  let project: string;
  let proc: ProcInfo;
  let client: WorkbenchClient;
  let port: number;
  let sent: string[];
  let answerCustom: boolean;
  let stall: boolean;
  const handlers = () => sent.filter((f) => f.startsWith("EMCP_"));
  const sockets = new Set<Socket>();
  const listener = () => JSON.stringify({ LocalPort: port, OwningProcess: proc.pid });
  const readProc = async () => proc;
  const owner = { pid: 70, created: 1000 };
  let server: ReturnType<typeof createServer>;
  beforeEach(async () => {
    project = addon("Test project");
    proc = { pid: 42, ppid: 1, created: 1000, cmd: cmd(project), exe: "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe" };
    sent = [];
    answerCustom = stall = false;
    server = createServer({ allowHalfOpen: true }, (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
      const chunks: Buffer[] = [];
      s.on("data", (b) => chunks.push(b));
      s.on("end", () => {
        if (!chunks.length) return s.end();
        const buf = Buffer.concat(chunks);
        let offset = decodeInt32LE(buf, 0).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        const { APIFunc } = JSON.parse(decodePascalString(buf, offset).value);
        sent.push(APIFunc);
        if (stall) return;
        if (!answerCustom && APIFunc.startsWith("EMCP_WB_")) return s.end(encodePascalString("Failed to call not existing Net API function"));
        s.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"mode":"edit","status":"ok"}')]));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as { port: number }).port;
    client = new WorkbenchClient("127.0.0.1", port, { autoWatch: true } as Config);
    const connection = async (c: ServedConnection) => JSON.stringify({
      LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: proc.pid,
    });
    client.ownerProbe = { platform: "win32", proc: readProc, listeners: async () => listener(), connection, root };
    client.handlerConnection = connection;
    client.watchCheck = async () => ({ ok: true, text: "test watch note" });
    client.dialogProbe = async () => [];
    client.worldProbe.netstat = async () => "";
  });
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });

  function runTool(register = registerWbState) {
    type Reply = { content: { text: string }[]; isError?: boolean };
    let run!: () => Promise<Reply>;
    register({ registerTool: (_: string, __: unknown, handler: typeof run) => (run = handler) } as unknown as McpServer, client);
    return run();
  }

  function record() {
    writeFileSync(pidInstanceFile(root, proc.pid), JSON.stringify({
      kind: "workbench", pid: proc.pid, created: proc.created, startedAt: proc.created, port, exe: process.execPath,
      ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created,
    }));
    return { ...client.ownership(), owner };
  }

  const fixture = (shape: string) => {
    if (shape === incident) {
      project = incidentAddon();
      proc.cmd = cmd(project);
    }
  };

  it.each(["base-only", incident])("%s: does not send on first, repeated, concurrent, bound, raw or strict pinned paths; the built-in still works", async (shape) => {
    fixture(shape);
    const reads = vi.spyOn(disk, "inspectHandlerDisk");
    const onSend = vi.fn();
    const expected = `${absentLine}: ${project}.`;
    const [first] = await Promise.all([
      runTool(),
      expect(client.rawCall("EMCP_WB_Ping", {}, { onSend })).rejects.toThrow(expected),
      expect(client.call("EMCP_WB_GetState")).rejects.toThrow(expected),
    ]);
    expect(first.isError).toBeUndefined();
    expect(first.content[0].text).toContain(absentReply(project));
    await expect(client.callBound("EMCP_WB_Ping", {}, {
      ...proc, deps: client.ownership(), refuse: () => undefined,
    })).rejects.toThrow(expected);
    expect(await client.probeMode()).toBe("no_handlers");
    const authority = client.issuePinned("recovery", proc, { deps: record() }).authority;
    expect(authority).toBeDefined();
    const pinned = await client.callPinned("EMCP_WB_Exit", { save: false }, authority);
    expect(pinned).toMatchObject({ kind: "refused", why: expect.stringContaining(expected) });
    expect(wire.check).toHaveBeenCalledOnce();
    expect(wire.writes).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledOnce();
    await client.call("GetLoadedProjects");
    expect(handlers()).toEqual([]);
    expect(sent.at(-1)).toBe("GetLoadedProjects");
  });

  it.each(["PID", "creation time", "startup project"])("does not re-use absence after a change in %s", async (change) => {
    await expect(client.rawCall("EMCP_WB_Ping")).rejects.toThrow(absentLine);
    if (change === "PID") proc.pid++;
    if (change === "creation time") proc.created++;
    if (change === "startup project") proc.cmd = cmd(addon("New project"));
    bundle(change === "startup project" ? "New project" : "Test project");
    answerCustom = true;
    const text = (await runTool()).content[0].text;
    expect(text).toContain(change === "startup project" ? join(root, "New project", "addon.gproj") : project);
    expect(text).toContain("bundle files on disk; runtime registration not verified");
    expect(text).toContain("Runtime: EMCP_WB_GetState replied.");
    expect(handlers()).toEqual(["EMCP_WB_GetState"]);
  });

  it("allows the incident shape with the standard bundle installed and reports the actual handler reply", async () => {
    fixture(incident);
    cpSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url),
      join(dirname(project), "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
    answerCustom = true;
    const reply = await runTool();
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toContain(`Startup project (-gproj): ${project}\nEMCP handler evidence: bundle files on disk; runtime registration not verified.\nRuntime: EMCP_WB_GetState replied.`);
    expect(handlers()).toEqual(["EMCP_WB_GetState"]);
  });

  it.each(["relative", "missing", "unread", "non-Windows", "remote", "ambiguous startup"])("preserves custom sends for unknown evidence: %s", async (why) => {
    if (why === "relative") proc.cmd = cmd(".\\addon.gproj");
    if (why === "missing") proc.cmd = cmd(join(root, "missing.gproj"));
    if (why === "unread") client.ownerProbe.proc = async () => { throw new Error("inspection failed"); };
    if (why === "non-Windows") client.ownerProbe.platform = "linux";
    if (why === "remote") client = new WorkbenchClient("::ffff:127.0.0.1", port);
    if (why === "ambiguous startup") proc.cmd = `${cmd(incidentAddon())} -gproj "${project}"`;
    answerCustom = true;
    const text = (await runTool()).content[0].text;
    expect(text).toContain("EMCP handler evidence: unknown.");
    expect(text).toContain("Runtime: EMCP_WB_GetState replied.");
    expect(handlers()).toEqual(["EMCP_WB_GetState"]);
  });

  it("wb_connect reports why Ping was withheld without sending it", async () => {
    fixture(incident);
    const reply = await runTool(registerWbConnect);
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toMatch(/^\*\*Workbench Connected\*\*/);
    expect(reply.content[0].text).toContain(absentReply(project));
    expect(handlers()).toEqual([]);
  });

  it("does not write after the local unbound socket closes during inspection", async () => {
    let reading!: () => void;
    let release!: (p: ProcInfo) => void;
    const procRead = new Promise<void>((resolve) => { reading = resolve; });
    const finish = new Promise<ProcInfo>((resolve) => { release = resolve; });
    client.ownerProbe.proc = () => {
      reading();
      return finish;
    };
    const onSend = vi.fn();
    const result = expect(client.rawCall("EMCP_WB_GetState", {}, { onSend })).rejects.toMatchObject({
      code: "PROTOCOL_ERROR", message: "The port closed or answered before this call's request was written",
    });
    await procRead;
    for (const s of sockets) s.end();
    try {
      await result;
    } finally {
      release(proc);
    }
    await new Promise<void>((done) => setImmediate(done));
    expect(onSend).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("reports disk evidence on timeout without losing watch and dialog diagnostics", async () => {
    bundle("Test project");
    stall = true;
    client.dialogProbe = async () => [{ pid: proc.pid, dialogs: [{ hwnd: 5, cls: "QtWindow", title: "Test dialog", text: "Test dialog", visible: true }] }];
    client.preflightProbe.processes = async () => [];
    const failure = await client.call("EMCP_WB_GetState", {}, { timeout: 60 }).catch((e) => e);
    expect(failure).toMatchObject({ code: "TIMEOUT", dialogs: expect.any(Array) });
    expect(failure.message).toContain(`Startup project (-gproj): ${project}`);
    expect(failure.message).toContain("bundle files on disk; runtime registration not verified");
    expect(failure.message).toContain("test watch note");
    const call = client.call.bind(client);
    vi.spyOn(client, "call").mockImplementation((api, params, options) => call(api, params, { ...options, timeout: 60 }));
    const state = await runTool();
    expect(state.isError).toBe(true);
    expect(state.content[0].text).toContain("Workbench call \"IsWorkbenchRunning\" timed out");
    expect(state.content[0].text).toContain("Test dialog");
    expect(state.content[0].text).toContain("test watch note");
    expect(state.content[0].text).not.toContain("Runtime: EMCP_WB_GetState replied.");
    expect(sent).toEqual(["EMCP_WB_GetState", "IsWorkbenchRunning"]);
  });

  it("does not let handler evidence override a pinned socket check or final authority", async () => {
    bundle("Test project");
    const deps = record();
    const denied = client.issuePinned("recovery", proc, { deps, last: () => "last authority refused" }).authority;
    expect(await client.callPinned("EMCP_WB_Exit", { save: false }, denied)).toMatchObject({ kind: "refused", why: "last authority refused" });
    wire.check.mockResolvedValueOnce("serving process changed");
    const permitted = client.issuePinned("recovery", proc, { deps }).authority;
    expect(await client.callPinned("EMCP_WB_Exit", { save: false }, permitted)).toMatchObject({ kind: "refused", why: "serving process changed" });
    expect(wire.writes).toEqual([]);
    expect(await client.callPinned("EMCP_WB_Exit", { save: false }, permitted)).toMatchObject({ kind: "answered" });
    expect(wire.writes).toHaveLength(1);
  });

  it.each(["base-only", incident])("%s: still automatically checks and attaches a process watcher without making a custom probe", async (shape) => {
    fixture(shape);
    const start = vi.fn((o: StartWatcher) => {
      writeFileSync(join(root, `${o.pid}.lock`), "4321");
      return 4321;
    });
    const netstat = vi.fn(async () => `TCP 0.0.0.0:${port} 0.0.0.0:0 LISTENING ${proc.pid}\r\n`);
    client.watchCheck = () => ensureWatched(port, "127.0.0.1", {
      stateDir: root, platform: "win32", netstat, proc: readProc, owned: () => false, alive: () => true, start,
      base: {}, settleMs: 0,
    });
    await expect(client.call("EMCP_WB_GetState")).rejects.toThrow(absentLine);
    expect(await client.watchNote()).toContain("Attached watcher PID 4321");
    await expect(client.call("EMCP_WB_GetState")).rejects.toThrow(absentLine);
    expect(netstat).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0]).toMatchObject({ auto: true, owned: false, pid: proc.pid, stateDir: root });
    expect(sent).toEqual([]);
  });
});
