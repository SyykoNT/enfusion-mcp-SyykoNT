import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { writeRecord } from "../helpers/write-record.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "emcp-bound-"));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const sys = vi.hoisted(() => ({
  alive: new Set<number>(),
  taskkill: [] as string[][],
  ignorePolite: false,
  onKill: (_args: string[]) => {},
  wire: [] as Buffer[],
  connected: () => {},
  connectedTo: [] as { end: () => void; answer: () => void }[],
  ownerLookup: () => 1000,
}));
vi.mock("node:net", async (orig) => {
  const { EventEmitter } = await import("node:events");
  const str = (s: string) => {
    const b = Buffer.from(s);
    const n = Buffer.alloc(4);
    n.writeInt32LE(b.length);
    return Buffer.concat([n, b]);
  };
  class Socket extends EventEmitter {
    localAddress = "127.0.0.1";
    localPort = 50_000;
    remoteAddress = "127.0.0.1";
    remotePort = 0;
    connect(port: number, _host: string, done: () => void) {
      this.remotePort = port;
      queueMicrotask(() => {
        sys.connectedTo.push({ end: () => this.emit("end"), answer: () => this.reply() });
        sys.connected();
        done();
      });
    }
    write(b: Buffer) {
      sys.wire.push(b);
      return true;
    }
    end(b?: Buffer) {
      if (b) sys.wire.push(b);
      setImmediate(() => {
        sys.alive.delete(70);
        this.reply();
      });
    }
    reply() {
      this.emit("data", Buffer.concat([str("Ok"), str('{"saved":false}')]));
      this.emit("end");
    }
    destroy() {}
  }
  return { ...(await orig<typeof import("node:net")>()), Socket };
});
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFileSync: vi.fn((cmd: string, args: string[]) => {
    if (cmd === "tasklist") return [...sys.alive].map((p) => `"ArmaReforgerWorkbenchSteamDiag.exe","${p}","Console","1","1 K"`).join("\n");
    if (cmd === "netstat") return "";
    if (cmd === "taskkill") {
      sys.taskkill.push(args);
      sys.onKill(args);
      return "";
    }
    throw new Error(`unexpected ${cmd}`);
  }),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  sleep: () => Promise.resolve(),
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "wb.exe", created: pid === 10 ? sys.ownerLookup() : pid * 100 }),
  crashReporters: () => [],
}));
vi.spyOn(process, "kill").mockImplementation(() => true);

const { ownWorkbench } = await import("../helpers/own-workbench.js");
const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { encodeRequest } = await import("../../src/workbench/protocol.js");
const { WORKBENCH_INSTANCES, connectionPid, ownCreated, pidInstanceFile } = await import("../../src/utils/instances.js");

const bytes = () => sys.wire.reduce((n, b) => n + b.length, 0);
const exitFrame = encodeRequest("EnfusionMCP", "EMCP_WB_Exit", { save: false });
const record = (pid: number, over: Record<string, unknown> = {}, owner: { pid: number; created: number } = { pid: process.pid, created: ownCreated()! }) =>
  writeRecord(pidInstanceFile(WORKBENCH_INSTANCES, pid), {
    kind: "workbench", name: "default", pid, port: 5775, created: pid * 100, startedAt: pid * 100, exe: "wb.exe",
    ownerPid: owner.pid, ownerStartedAt: owner.created, ownerCreated: owner.created, ...over,
  });
const listeners = async () => JSON.stringify({ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 70 });
const serving = (pid: number) => async () =>
  JSON.stringify({ LocalAddress: "127.0.0.1", LocalPort: 5775, RemoteAddress: "127.0.0.1", RemotePort: 50_000, OwningProcess: pid });

interface Case {
  connection?: () => Promise<string>;
  createdAtConnect?: number;
  atConnect?: () => void;
}
function reads(c: Case) {
  let up = false;
  sys.connected = () => {
    up = true;
    c.atConnect?.();
  };
  return {
    platform: "win32" as const,
    listeners,
    connection: c.connection ?? serving(70),
    proc: async (pid: number) => ({ pid, ppid: 1, cmd: "wb.exe", created: up && pid === 70 ? (c.createdAtConnect ?? 7000) : pid * 100 }),
  };
}

beforeEach(() => {
  sys.alive = new Set([70]);
  sys.taskkill = [];
  sys.wire = [];
  sys.connected = () => {};
  sys.connectedTo = [];
  sys.ownerLookup = () => 1000;
  sys.ignorePolite = false;
  rmSync(pidInstanceFile(WORKBENCH_INSTANCES, 70), { recursive: true, force: true });
  sys.onKill = (args) => {
    if (args.includes("/F") || !sys.ignorePolite) sys.alive.delete(Number(args[args.indexOf("/PID") + 1]));
  };
});

const unchecked = "who serves this connection could not be read";
const handover = () => record(71, { profile: "b" });
const file = () => pidInstanceFile(WORKBENCH_INSTANCES, 70);
const target = { pid: 70, created: 7000 };
describe("strict recovery transport, called directly without a watcher", () => {
  const run = async (c: Case) => {
    record(70, {}, { pid: 10, created: 1000 });
    const deps = reads(c);
    const client = new WorkbenchClient("127.0.0.1", 5775);
    client.holdRun = async ({ pid, created }) => ({
      release: () => {},
      check: async () => {
        const served = await connectionPid({ address: "127.0.0.1", port: 5775, peerAddress: "127.0.0.1", peerPort: 50_000 }, deps.connection);
        if (typeof served === "string") return served;
        if (served !== pid) return `PID ${served} serves this connection, not PID ${pid}`;
        const current = (await deps.proc(pid)).created;
        if (!Number.isFinite(current)) return `PID ${pid} could not be read`;
        return current === created ? undefined : `PID ${pid} is not the same process as before`;
      },
    });
    client.closeSocket = async (port, body, _ms, _max, verify, auth) => {
      let end!: () => void;
      const closed = new Promise<string>((done) => (end = () => done("the connection closed or timed out before it was checked")));
      sys.connectedTo.push({ end, answer: end });
      sys.connected();
      const why = await Promise.race([closed, verify({ localAddress: "127.0.0.1", localPort: 50_000, remoteAddress: "127.0.0.1", remotePort: port })]) ?? auth();
      if (why) return { kind: "refused", why };
      sys.wire.push(body);
      return { kind: "lost", why: "no usable reply" };
    };
    const issued = client.issuePinned("recovery", target, { deps: { ...deps, owner: { pid: 10, created: 1000 } } });
    expect(issued.authority).toBeDefined();
    return client.callPinned("EMCP_WB_Exit", { save: false }, issued.authority);
  };
  const notSent = (why: string) => ({ kind: "refused", why });

  it("an absent or unissued recovery authority refuses before connecting, with no alternate send", async () => {
    record(70);
    const client = new WorkbenchClient("127.0.0.1", 5775);
    const issued = client.issuePinned("recovery", target);
    expect(issued.authority).toBeDefined();
    const socket = vi.spyOn(client, "closeSocket").mockResolvedValue({ kind: "lost", why: "tripwire" });
    const hold = vi.spyOn(client, "holdRun").mockResolvedValue(undefined);
    const fallback = [vi.spyOn(client, "call"), vi.spyOn(client, "rawCall"), vi.spyOn(client, "callBound")];
    for (const authority of [undefined, target, { ...issued.authority }]) {
      expect(await client.callPinned("EMCP_WB_Exit", { save: false }, authority))
        .toEqual(notSent("the request has no issued authority for this operation"));
    }
    for (const spy of [socket, hold, ...fallback]) expect(spy).not.toHaveBeenCalled();
    expect(sys.connectedTo).toEqual([]);
    expect(bytes()).toBe(0);
  });

  it("stdio, owned and exact: the exit frame is written", async () => {
    expect(await run({})).toMatchObject({ kind: "lost" });
    expect(Buffer.concat(sys.wire)).toEqual(exitFrame);
  });

  it.each<[string, () => void]>([
    ["truncated JSON", () => writeFileSync(file(), '{"kind":"workbench","pid":70,"prof')],
    ["missing", () => rmSync(file())],
    ["a folder", () => { rmSync(file()); mkdirSync(file()); }],
    ["null", () => writeFileSync(file(), "null")],
    ["empty", () => writeFileSync(file(), "{}")],
    ["for another PID", () => writeFileSync(file(), '{"kind":"workbench","pid":71}')],
    ["of another kind", () => writeFileSync(file(), '{"kind":"client","pid":70}')],
    ["of another profile", () => record(70, { profile: "a" }, { pid: 10, created: 1000 })],
  ])("the launch record becomes %s before the write", async (_name, atConnect) => {
    expect(await run({ atConnect })).toMatchObject({ kind: "refused" });
    expect(bytes()).toBe(0);
  });

  it.each<[string, Case, string]>([
    ["the port was handed to PID 71 of profile b", { connection: serving(71), atConnect: handover }, "PID 71 serves this connection, not PID 70"],
    ["the peer read fails", { connection: async () => "" }, unchecked],
    ["the peer read throws", { connection: async () => { throw new Error("boom"); } }, unchecked],
    ["a second row of this connection cannot be read", { connection: async () => `[${await serving(70)()},{"LocalAddress":"127.0.0.1","LocalPort":5775,"RemoteAddress":null,"RemotePort":50000,"OwningProcess":71}]` }, unchecked],
    ["PID 70 has another creation time", { createdAtConnect: 9000 }, "PID 70 is not the same process as before"],
    ["PID 70 cannot be read", { createdAtConnect: NaN }, "PID 70 could not be read"],
  ])("%s: nothing written", async (_n, c, why) => {
    const r = await run(c);
    expect(bytes()).toBe(0);
    expect(r).toEqual(notSent(why));
  });

  it("the server closes the connection during the check: nothing written, also after the read returns", async () => {
    let answer!: (json: string) => void;
    const r = run({
      connection: () => {
        sys.connectedTo[0].end();
        return new Promise((done) => (answer = done));
      },
    });
    expect(await r).toEqual(notSent("the connection closed or timed out before it was checked"));
    answer(await serving(70)());
    await new Promise((done) => setImmediate(done));
    expect(bytes()).toBe(0);
  });
});

describe("callBound", () => {
  it("a server that answers before the write got nothing, and the call says so", async () => {
    const answers = async () => {
      sys.connectedTo[0].answer();
      return serving(70)();
    };
    const r = await client().callBound("EMCP_WB_Exit", {}, to(answers));
    expect(r).toEqual({ refused: "the connection closed or timed out before it was checked" });
    expect(bytes()).toBe(0);
  });

  const to = (connection: () => Promise<string>, refuse: () => string | undefined = () => undefined) => ({
    pid: 70,
    created: 7000,
    refuse,
    deps: { connection, proc: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: 7000 }) },
  });
  const client = () => {
    sys.alive.clear();
    const c = new WorkbenchClient("127.0.0.1", 5775);
    c.worldProbe = { netstat: async () => "", titles: async () => ({ unavailable: "not reached" }) };
    ownWorkbench(c);
    return c;
  };

  it("a check that outlasts the call's timeout writes nothing, also when it passes later", async () => {
    let answer!: (json: string) => void;
    const r = await client().callBound("EMCP_WB_Exit", {}, to(() => new Promise((done) => (answer = done))), { timeout: 20 });
    expect(r).toEqual({ refused: "the connection closed or timed out before it was checked" });
    answer(await serving(70)());
    await new Promise((done) => setImmediate(done));
    expect(bytes()).toBe(0);
  });

  it("a process read that throws writes nothing", async () => {
    const peer = to(serving(70));
    peer.deps.proc = async () => {
      throw new Error("boom");
    };
    expect(await client().callBound("EMCP_WB_Exit", {}, peer)).toEqual({ refused: "the connection could not be checked: boom" });
    expect(bytes()).toBe(0);
  });

  it("a record test that throws writes nothing", async () => {
    const r = await client().callBound("EMCP_WB_Exit", {}, to(serving(70), () => { throw new Error("boom"); }));
    expect(r).toEqual({ refused: "the connection could not be checked: boom" });
    expect(bytes()).toBe(0);
  });

  it("the record test runs after every read, with the write in the same tick", async () => {
    const order: string[] = [];
    sys.connected = () => order.push("connected");
    await client().callBound("EMCP_WB_Exit", {}, {
      pid: 70,
      created: 7000,
      refuse: () => {
        order.push("record");
        queueMicrotask(() => order.push(`later, ${bytes() ? "written" : "unwritten"}`));
        return undefined;
      },
      deps: {
        connection: async () => (order.push("peer"), serving(70)()),
        proc: async (pid) => (order.push("process"), { pid, ppid: 1, cmd: "", created: 7000 }),
      },
    });
    expect(order).toEqual(["connected", "peer", "process", "record", "later, written"]);
  });

  it("a plain call writes at connect, with no check", async () => {
    const c = client();
    await c.call("EMCP_WB_Exit", { save: false });
    expect(Buffer.concat(sys.wire)).toEqual(exitFrame);
  });
});
