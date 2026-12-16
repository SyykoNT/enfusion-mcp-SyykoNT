import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { OWNER, type Instance } from "../../src/utils/instances.js";
import type { ProcRow } from "../../src/workbench/launch-preflight.js";
import type { Config } from "../../src/config.js";
import { ownWorkbench } from "../helpers/own-workbench.js";

const PORT = 5775;
const DEAD = 19664;
const STARTED = 1_000_000;
const CRASHED = (who: string) =>
  `Workbench appears to have crashed: ${who}. Tell the user before starting Workbench again.`;
const UNTOLD = (port = PORT) => `Could not tell which Workbench serves NET API port ${port}, so no dialog or process is named.`;
const reporter = (pid: number, ppid = DEAD): ProcRow => ({ pid, ppid, name: "CrashReporter.exe", created: STARTED + 500 });

type Probes = {
  listed?: number;
  live?: boolean;
  rows?: () => Promise<ProcRow[]>;
  alive?: (pid: number) => boolean;
  record?: number;
};

function probes(c: WorkbenchClient, p: Probes) {
  ownWorkbench(c, p.listed);
  if (!p.live) c.ownerProbe.proc = async () => undefined;
  const record = p.record ?? c.port;
  c.preflightProbe = {
    ...c.preflightProbe,
    processes: p.rows ?? (async () => []),
    record: (pid) => (pid === DEAD ? ({ kind: "workbench", pid, port: record, created: STARTED, ownerPid: OWNER.pid, ownerCreated: 1 } as Instance) : undefined),
    witnessed: () => true,
    alive: p.alive ?? (() => false),
  };
  c.dialogProbe = async () => [];
}

function setup(fail: WorkbenchError, p: Probes = {}, host = "127.0.0.1", config: Partial<Config> = {}) {
  const c = new WorkbenchClient(host, PORT, config as Config);
  (c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(fail);
  probes(c, p);
  return c;
}
const timeout = () => new WorkbenchError('Workbench call "EMCP_WB_GetState" timed out after 10000ms', "TIMEOUT");
const reset = () => new WorkbenchError("Connection error: read ECONNRESET", "PROTOCOL_ERROR");
const msg = (c: WorkbenchClient) => c.call("EMCP_WB_GetState").catch((e: WorkbenchError) => e);

describe("a failed call with no live Workbench says it appears to have crashed", () => {
  it("names the CrashReporter and the port", async () => {
    const err = await msg(setup(timeout(), { listed: DEAD, rows: async () => [reporter(49736)] }));
    expect(err.code).toBe("TIMEOUT");
    expect(err.message).toBe([timeout().message, CRASHED("CrashReporter PID 49736 is running; port 5775 is still listed for PID 19664")].join("\n"));
  });

  it("says only that the CrashReporter runs when nothing is listed", async () => {
    expect((await msg(setup(timeout(), { rows: async () => [reporter(49736)] }))).message).toContain(
      "Workbench appears to have crashed: CrashReporter PID 49736 is running. Tell the user"
    );
  });

  it("says the port is still listed for a recorded PID that is no longer running", async () => {
    const alive = vi.fn(() => false);
    const err = await msg(setup(timeout(), { listed: DEAD, alive }));
    expect(err.message).toBe([timeout().message, CRASHED("port 5775 is still listed for PID 19664, which is no longer running")].join("\n"));
    expect(alive).toHaveBeenCalledWith(DEAD);
  });

  it("a live process on the port that is not a Workbench is not named", async () => {
    const err = await msg(setup(timeout(), { listed: DEAD, alive: () => true }));
    expect(err.message).toBe([timeout().message, UNTOLD()].join("\n"));
  });

  it("a dead listener with no launch record for this port is not named", async () => {
    expect((await msg(setup(timeout(), { listed: DEAD, record: 5776 }))).message).toBe([timeout().message, UNTOLD()].join("\n"));
    expect((await msg(setup(timeout(), { listed: 31 }))).message).toBe([timeout().message, UNTOLD()].join("\n"));
  });

  it("says only that it cannot tell when no CrashReporter runs and the port is free", async () => {
    expect((await msg(setup(timeout()))).message).toBe([timeout().message, UNTOLD()].join("\n"));
  });

  it("says it with the automatic watch on, beside the watch note", async () => {
    const c = setup(timeout(), { rows: async () => [reporter(7)] }, "127.0.0.1", { autoWatch: true });
    c.watchCheck = async () => ({ ok: false, text: "Workbench not watched: nothing listens." });
    const err = await msg(c);
    expect(err.message).toContain("Workbench appears to have crashed: CrashReporter PID 7 is running");
    expect(err.message).toContain("Watchdog: Workbench not watched: nothing listens.");
  });

  it("a live Workbench (a hang or a dialog) gets no crash line and keeps the dialog report", async () => {
    const modal = { hwnd: 5, cls: "Qt683QWindowIcon", text: "Validating $A:Worlds/B.ent", visible: true, children: [], buttons: ["Yes", "No"] };
    const unanswered = Object.assign(timeout(), { peer: { pid: 4242, created: 1_000 } });
    const c = setup(unanswered, { listed: 4242, live: true, rows: async () => [reporter(49736)] });
    c.dialogProbe = async () => [{ pid: 4242, dialogs: [modal] }];
    const err = await msg(c);
    expect(err.message).not.toContain("crashed");
    expect(err.message).not.toContain("49736");
    expect(err.message).toContain("timed out after 10000ms");
    expect(err.message).toContain("Validating");
    expect(err.dialogs).toHaveLength(1);
  });

  it("a probe that throws or fails never hides the timeout", async () => {
    const boom = async (): Promise<never> => { throw new Error("no powershell"); };
    const c = setup(timeout(), { rows: boom });
    c.ownerProbe.listeners = boom;
    const all = await msg(c);
    expect(all.code).toBe("TIMEOUT");
    expect(all.message).toBe([timeout().message, UNTOLD()].join("\n"));
    expect((await msg(setup(timeout(), { listed: DEAD, rows: boom }))).message).toContain("port 5775 is still listed for PID 19664");
    const unheard = setup(timeout(), { rows: async () => [reporter(49736)] });
    unheard.ownerProbe.listeners = boom;
    expect((await msg(unheard)).message).toBe([timeout().message, UNTOLD()].join("\n"));
  });

  it("is not run for a Workbench on another machine", async () => {
    const rows = vi.fn(async () => [reporter(1)]);
    const c = setup(timeout(), { rows }, "10.0.0.5");
    const listeners = vi.spyOn(c.ownerProbe, "listeners");
    const err = await msg(c);
    expect(err.message).toBe([timeout().message, "Workbench dialogs and processes not checked: the NET API host is not this PC."].join("\n"));
    expect(rows).not.toHaveBeenCalled();
    expect(listeners).not.toHaveBeenCalled();
  });

  it("a connection reset gets the line; with a live Workbench it is unchanged and nothing is probed for dialogs", async () => {
    const err = await msg(setup(reset(), { listed: DEAD, rows: async () => [reporter(49736)] }));
    expect(err.code).toBe("PROTOCOL_ERROR");
    expect(err.message).toBe([reset().message, CRASHED("CrashReporter PID 49736 is running; port 5775 is still listed for PID 19664")].join("\n"));
    expect((await msg(setup(reset()))).message).toBe([reset().message, UNTOLD()].join("\n"));
    const live = setup(reset(), { listed: 4242, live: true });
    const dialogs = vi.spyOn(live, "dialogProbe");
    expect((await msg(live)).message).toBe(reset().message);
    expect(dialogs).not.toHaveBeenCalled();
  });

  it("another protocol error is not checked", async () => {
    const rows = vi.fn(async () => [reporter(1)]);
    const other = new WorkbenchError("Response too large", "PROTOCOL_ERROR");
    expect((await msg(setup(other, { rows }))).message).toBe("Response too large");
    expect(rows).not.toHaveBeenCalled();
  });
});

describe("through a real socket", () => {
  let server: Server | undefined;
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    server = undefined;
  });
  const listen = async (onData: (s: Socket) => void) => {
    let connections = 0;
    server = createServer({ allowHalfOpen: true }, (s) => { connections++; sockets.push(s); s.on("data", () => onData(s)); });
    await new Promise<void>((res) => server!.listen(0, "127.0.0.1", res));
    const c = new WorkbenchClient("127.0.0.1", (server.address() as { port: number }).port, {} as Config);
    probes(c, { rows: async () => [reporter(49736)] });
    return { c, connections: () => connections };
  };

  it("a timeout gets the line and makes no second NET API call", async () => {
    const { c, connections } = await listen(() => {});
    const err = await c.call("EMCP_WB_GetState", {}, { timeout: 150 }).catch((e) => e);
    expect(err.code).toBe("TIMEOUT");
    expect(err.message).toContain("timed out after 150ms");
    expect(err.message).toContain("Workbench appears to have crashed: CrashReporter PID 49736 is running");
    expect(connections()).toBe(1);
  });

  it("a reset connection gets the line", async () => {
    const { c, connections } = await listen((s) => s.resetAndDestroy());
    const err = await c.call("EMCP_WB_GetState", {}, { timeout: 2000 }).catch((e) => e);
    expect(err.code).toBe("PROTOCOL_ERROR");
    expect(err.message).toContain("ECONNRESET");
    expect(err.message).toContain("Workbench appears to have crashed: CrashReporter PID 49736 is running");
    expect(connections()).toBe(1);
  });
});

describe("the logs folder the line names", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const temp = () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-crash-"));
    dirs.push(root);
    vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("HOME", root);
    return root;
  };
  it("W5: omits a nearby log folder created only by another run", async () => {
    const root = temp();
    const folder = "logs_2026-11-10_12-00-01";
    mkdirSync(join(root, "logs", folder), { recursive: true });
    const started = new Date(2026, 10, 10, 12).getTime();
    const rows = vi.fn(async () => [{ ...reporter(49736), created: started + 500 }]);
    const alive = vi.fn(() => false);
    const client = setup(timeout(), { rows, alive }, "127.0.0.1", { projectPath: join(root, "proj") });
    const record = client.preflightProbe.record;
    client.preflightProbe.record = (pid) => {
      const r = record(pid);
      return r && { ...r, created: started };
    };
    const err = await msg(client);
    expect(err.message).toContain(CRASHED("CrashReporter PID 49736 is running"));
    expect(err.message).not.toContain(folder);
    expect(rows).toHaveBeenCalledExactlyOnceWith([]);
    expect(alive).toHaveBeenCalledExactlyOnceWith(DEAD);
  });
});
