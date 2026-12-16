import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { heldSeam } from "../../src/utils/held-files.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerCapture, ownedTargets, type CaptureDeps } from "../../src/tools/capture.js";
import { INSTANCE_FILE, OWNER, ownCreated, pidInstanceFile, writeInstance, type Instance } from "../../src/utils/instances.js";
import { decodePng, encodePng } from "../../src/utils/png.js";
import type { ProcInfo } from "../../src/utils/process.js";
import type { Config } from "../../src/config.js";
import { createHelper } from "../../src/watchdog/win-helper.js";
import { laneActingRefusal } from "../../src/utils/lane-acting.js";

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync), lstatSync: vi.fn(actual.lstatSync) };
});

const DEAD = 900_001;
const LIVE = 900_002;
const UNREAD = 900_003;
const THROWS = 900_004;
const EPERM = 900_005;
const OTHER = 900_006;
const REUSED = 900_007;
const MISREAD = 900_008;
const CREATED = OWNER.startedAt + 1_000;

let root: string;
let config: Config;
let procs: Map<number, ProcInfo>;
let workbenches: number[];
let clients: ProcInfo[];
let servers: ProcInfo[];
let terminating: number[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-capture-"));
  config = { clientProfilesRoot: join(root, "client-profiles") } as Config;
  procs = new Map();
  workbenches = [];
  clients = [];
  servers = [];
  terminating = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== 0) return (terminating.push(pid), true);
    if (pid === DEAD) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (pid === EPERM) throw Object.assign(new Error("not allowed"), { code: "EPERM" });
    if (pid === OTHER) throw new Error("no code");
    if ([LIVE, UNREAD, THROWS, REUSED, MISREAD].includes(pid)) return true;
    if (pid === process.pid) return true;
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
});
afterEach(() => {
  expect(terminating).toEqual([]);
  vi.restoreAllMocks();
  vi.mocked(writeFileSync).mockClear();
  rmSync(root, { recursive: true, force: true });
});

const proc = (pid: number, cmd = ""): ProcInfo => {
  const p = { pid, ppid: 1, cmd, created: CREATED + pid };
  procs.set(pid, p);
  return p;
};
const record = (kind: Instance["kind"], p: ProcInfo, owner: "own" | number, extra: Partial<Instance> = {}): Instance => ({
  kind,
  name: `n${p.pid}`,
  pid: p.pid,
  ownerPid: owner === "own" ? OWNER.pid : owner,
  ownerStartedAt: owner === "own" ? OWNER.startedAt : CREATED,
  startedAt: p.created,
  created: p.created,
  exe: "x.exe",
  ...extra,
});

function workbench(pid: number, over: Partial<Instance> | null = {}) {
  const p = proc(pid);
  workbenches.push(pid);
  if (over) writeInstance(pidInstanceFile(join(root, "instances"), pid), record("workbench", p, DEAD, { created: p.created, ownerCreated: CREATED, ...over }));
  return p;
}
function client(pid: number, owner: "own" | number | null, extra: Partial<Instance> = {}) {
  const p = proc(pid);
  clients.push(p);
  if (owner !== null) writeInstance(pidInstanceFile(config.clientProfilesRoot, pid), record("client", p, owner, extra));
  return p;
}
function profiled(list: ProcInfo[], kind: "client" | "server", pid: number, owner: "own" | number, extra: Partial<Instance> = {}) {
  const dir = join(root, `profile ${pid}`);
  const p = proc(pid, `x.exe -profile "${dir}"`);
  list.push(p);
  writeInstance(join(dir, INSTANCE_FILE), record(kind, p, owner, extra));
  return p;
}

const pngOf = (width: number, height: number, change?: (data: Buffer) => void) => {
  const data = Buffer.alloc(width * height * 4, Buffer.from([1, 171, 255, 255]));
  change?.(data);
  return encodePng({ width, height, data });
};
const shotOf = (png: Buffer) => ({ width: 0, height: 0, png: png.toString("base64") });
const odd = (data: Buffer) => void (data[4] = 9);

const win = { hwnd: 77, cls: "Qt683QWindowIcon", text: "World Editor", owner: 0, ownerEnabled: null };
function fakeHelper() {
  return {
    windows: vi.fn<CaptureDeps["helper"]["windows"]>(async () => ({ wins: [win] })),
    capture: vi.fn<CaptureDeps["helper"]["capture"]>(async () => shotOf(pngOf(8, 6, odd))),
    foreground: vi.fn<CaptureDeps["helper"]["foreground"]>(async () => ({ hwnd: 5, pid: 6, title: "other" })),
  };
}
function deps(over: Partial<CaptureDeps> = {}): CaptureDeps {
  return {
    helper: fakeHelper(),
    workbenchPids: () => workbenches,
    clients: () => clients,
    servers: () => servers,
    proc: async (pid) => procs.get(pid),
    ownerProc: (pid) => {
      const row = (of: number, created: number) => ({ pid: of, ppid: 1, cmd: "", created });
      if (pid === LIVE) return row(pid, CREATED - 1000);
      if (pid === REUSED || pid === EPERM || pid === OTHER) return row(pid, CREATED + 60_000);
      return pid === MISREAD ? row(REUSED, CREATED + 60_000) : undefined;
    },
    workbenchRoot: join(root, "instances"),
    home: join(root, "home"),
    now: () => new Date("2026-11-29T11:22:33.045Z"),
    maxBase64: 16_000_000,
    ...over,
  };
}

type Result = { isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] };
async function call(d: CaptureDeps, name: string, args?: Record<string, unknown>, session = config): Promise<Result> {
  const server = new McpServer({ name: "t", version: "0" });
  registerCapture(server, session, d);
  const mcp = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), mcp.connect(a)]);
  try {
    return (await mcp.callTool({ name, arguments: args })) as Result;
  } finally {
    await mcp.close();
  }
}
const textOf = (r: Result) => r.content.find((c) => c.type === "text")!.text!;
const shoot = (d: CaptureDeps, windowId: string, maxDimension?: number) => call(d, "capture_screenshot", { windowId, ...(maxDimension === undefined ? {} : { maxDimension }) });
const captures = (d: CaptureDeps) => (existsSync(join(d.home, "captures")) ? readdirSync(join(d.home, "captures")) : []);
const listed = async (d: CaptureDeps) => (await ownedTargets(config, d)).targets.map((t) => `${t.pid} ${t.kind} ${t.why}`);

describe("owned targets", () => {
  it("lists an owned Workbench, and not one with no record, another start time or a live other owner", async () => {
    workbench(10);
    workbench(11, null);
    workbench(12, { created: 5 });
    workbench(13, { ownerPid: LIVE });
    const got = await ownedTargets(config, deps());
    expect(got).toEqual({ targets: [{ pid: 10, kind: "workbench", created: CREATED + 10, why: "ended-owner" }], skipped: 3 });
  });

  it.skipIf(process.platform !== "win32")("names a Workbench this process started as own", async () => {
    workbench(10, { ownerPid: process.pid, ownerCreated: ownCreated() });
    expect(await listed(deps())).toEqual(["10 workbench own"]);
  });

  it("lists own and orphan clients, peers and servers, and not foreign or stale ones", async () => {
    client(20, "own");
    client(21, DEAD);
    client(22, LIVE);
    client(23, "own", { startedAt: CREATED - 60_000 });
    client(24, null);
    client(25, UNREAD);
    profiled(clients, "client", 30, "own");
    profiled(clients, "client", 31, LIVE);
    profiled(servers, "server", 40, "own");
    profiled(servers, "server", 41, DEAD);
    profiled(servers, "server", 42, LIVE);
    const got = await ownedTargets(config, deps());
    expect(await listed(deps())).toEqual(["20 client own", "21 client ended-owner", "30 client own", "40 server own", "41 server ended-owner"]);
    expect(got.skipped).toBe(6);
  });

  const wrongType: [keyof Instance, unknown][] = [["kind", 7], ["pid", "20"], ["ownerPid", String(DEAD)], ["ownerStartedAt", String(CREATED)], ["startedAt", String(CREATED)], ["created", String(CREATED + 20)]];
  it.each([
    ...wrongType.flatMap(([field, type]) => [[field, "missing", undefined], [field, "null", null], [field, "of the wrong type", type]] as const),
    ["kind", "naming a Workbench", "workbench"] as const,
    ["pid", "of another process", 21] as const,
    ["ownerPid", "that is no PID", 0] as const,
  ])("takes no client or server from a record with %s %s", async (field, _how, value) => {
    for (const owner of ["own", DEAD] as const) {
      clients = [];
      client(20, owner, { [field]: value });
      const s = proc(40, `x.exe -profile "${join(root, "profile 40")}"`);
      servers = [s];
      writeInstance(join(root, "profile 40", INSTANCE_FILE), { ...record("server", s, owner), [field]: value });
      expect(await listed(deps()), owner === "own" ? "own" : "ended owner").toEqual([]);
    }
  });

  type Fault = (p: { pid: number; startedAt: number }) => Partial<Instance>;
  const recorded = (kind: "client" | "server", pid: number, owner: "own" | number, fault: Fault) => {
    clients = [];
    servers = [];
    const extra = fault({ pid, startedAt: CREATED + pid });
    if (kind === "client") client(pid, owner, extra);
    else profiled(servers, "server", pid, owner, extra);
  };
  const kinds = ["client", "server"] as const;
  const sound: Fault = () => ({});

  it.each(kinds)("takes a %s from a sound record: own, owner gone, owner PID reused", async (kind) => {
    for (const [owner, why] of [["own", "own"], [DEAD, "ended-owner"], [REUSED, "ended-owner"]] as const) {
      recorded(kind, 20, owner, sound);
      expect(await listed(deps())).toEqual([`20 ${kind} ${why}`]);
    }
  });

  const faults: [string, ("own" | number)[], Fault, number?][] = [
    ["1: class foreign (live other owner)", [LIVE], sound],
    ["1: class stale (created 1 ms from the process's)", ["own", DEAD], (p) => ({ created: p.startedAt + 1 })],
    ["1: class stale (created 5 s from the process's)", ["own", DEAD], (p) => ({ created: p.startedAt + 5000 })],
    ["I17: no created in the record", ["own", DEAD], () => ({ created: undefined })],
    ["2: kind of the other list", ["own", DEAD], () => ({ kind: "workbench" })],
    ["2: ownerPid past 32 bits", [DEAD], () => ({ ownerPid: 0x1_0000_0000 })],
    ["2: startedAt a string", ["own", DEAD], (p) => ({ startedAt: String(p.startedAt) as unknown as number })],
    ["3: pid of another process", ["own", DEAD], (p) => ({ pid: p.pid + 1 })],
    ["3: ownerPid the process itself", [DEAD], (p) => ({ ownerPid: p.pid }), DEAD],
    ["4: ownerStartedAt equal to startedAt", [DEAD], (p) => ({ ownerStartedAt: p.startedAt })],
    ["4: ownerStartedAt after startedAt", [DEAD], (p) => ({ ownerStartedAt: p.startedAt + 1 })],
    ["4: own record not started after its launcher", ["own"], () => ({ startedAt: OWNER.startedAt })],
    ["5: owner unreadable", [UNREAD], sound],
    ["5: owner EPERM", [EPERM], sound],
    ["5: owner check failing another way", [OTHER], sound],
    ["5: owner read giving another PID's row", [MISREAD], sound],
    ["5: owner running since before the record's owner start", [LIVE], sound],
  ];
  it.each(kinds.flatMap((kind) => faults.map(([name, owners, fault, pid]) => [kind, name, owners, fault, pid ?? 20] as const)))(
    "no %s target and no capture, rule %s",
    async (kind, name, owners, fault, pid) => {
      for (const owner of owners) {
        recorded(kind, pid, owner, fault);
        const d = deps();
        expect(await listed(d)).toEqual([]);
        expect(textOf(await shoot(d, `${pid}:77`))).toMatch(/^refused: pid \d+ is not /);
        expect(d.helper.capture).not.toHaveBeenCalled();
      }
    }
  );

  it("takes no client from a server record, and no server from a client record", async () => {
    profiled(clients, "server", 30, "own");
    profiled(servers, "client", 40, "own");
    expect(await listed(deps())).toEqual([]);
  });

  it("leaves out a process with no creation time", async () => {
    const p = client(20, "own");
    clients = [{ ...p, created: undefined as unknown as number }];
    expect(await listed(deps())).toEqual([]);
  });

  it("a throwing process read or scan leaves that PID out and the others still list", async () => {
    workbench(10);
    workbench(11);
    client(20, "own");
    client(21, THROWS);
    profiled(servers, "server", 40, "own");
    const d = deps({
      proc: async (pid) => {
        if (pid === 10) throw new Error("read failed");
        return procs.get(pid);
      },
      ownerProc: () => {
        throw new Error("owner read failed");
      },
    });
    expect(await listed(d)).toEqual(["11 workbench ended-owner", "20 client own", "40 server own"]);
    const noClients = deps({
      clients: () => {
        throw new Error("no list");
      },
    });
    expect(await listed(noClients)).toEqual(["10 workbench ended-owner", "11 workbench ended-owner", "40 server own"]);
  });
});

describe("capture_windows", () => {
  it("lists an unread window as unread and never captures it", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.windows).mockResolvedValue({ wins: [{ hwnd: 77, cls: "", text: "", unread: true }] });
    expect(textOf(await call(d, "capture_windows")).split("\n")).toContain("- id 10:77 | pid 10 | workbench | ended-owner | unread: true");
    expect(textOf(await shoot(d, "10:77"))).toBe("refused: the window could not be read as Workbench-owned");
    expect(d.helper.capture).not.toHaveBeenCalled();
  });
  it("lists id, pid, kind, why, class and title, and flags dialogs", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.windows).mockResolvedValue({
      wins: [win, { ...win, hwnd: 78, owner: 77, ownerEnabled: false }, { ...win, hwnd: 79, cls: "#32770" }, { ...win, hwnd: 80, owner: 5, ownerEnabled: null }, { ...win, hwnd: 0 }],
    });
    const lines = textOf(await call(d, "capture_windows")).split("\n").slice(1);
    expect(lines[0]).toBe('- id 10:77 | pid 10 | workbench | ended-owner | class "Qt683QWindowIcon" | title "World Editor"');
    expect(lines.map((l) => l.endsWith(" | dialog: true"))).toEqual([false, true, true, false]);
    expect(d.helper.windows).toHaveBeenCalledWith(10, false, CREATED + 10);
    expect(captures(d)).toEqual([]);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });

  it("strips control characters from a title and cuts it to 200 characters", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.windows).mockResolvedValue({ wins: [{ ...win, text: `a\u0000\n\u001b\u007f\u0085\u009fb${"x".repeat(300)}` }] });
    expect(textOf(await call(d, "capture_windows"))).toContain(`title "ab${"x".repeat(198)}"`);
  });

  it("lists one target's failure and still lists the others", async () => {
    workbench(10);
    client(20, "own");
    const d = deps();
    vi.mocked(d.helper.windows).mockImplementation(async (pid) => (pid === 10 ? { unavailable: "the helper ended before it answered" } : { wins: [win] }));
    const got = textOf(await call(d, "capture_windows"));
    expect(got).toContain("- pid 10 | workbench | ended-owner | windows not listed: the helper ended before it answered");
    expect(got).toContain("- id 20:77 | pid 20 | client | own |");
  });

  it("does not list windows read for a PID that changed meanwhile", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.windows).mockImplementation(async () => {
      procs.set(10, { ...procs.get(10)!, created: 1 });
      return { wins: [{ ...win, text: "someone else" }] };
    });
    const got = textOf(await call(d, "capture_windows"));
    expect(got).toContain("windows not listed: the process changed during the read");
    expect(got).not.toContain("someone else");
  });

  it("says when nothing is owned, with the count skipped and no titles", async () => {
    workbench(11, null);
    client(22, LIVE);
    const d = deps();
    expect(textOf(await call(d, "capture_windows"))).toBe(
      "No owned Workbench, game client, peer or server is running. Skipped as not started by this MCP: 2 running Workbench, client or server process(es)."
    );
    expect(d.helper.windows).not.toHaveBeenCalled();
  });
});

describe("capture_screenshot", () => {
  it.each(["0:1", "01:5", "1:0x10", " 1:2", "1:2 ", "+1:2", "1e3:2", "1:", "1:2\n", `1:${"1".repeat(21)}`])("refuses the window id %j by its schema", async (windowId) => {
    const d = deps();
    const r = await shoot(d, windowId);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/validation/i);
    expect(d.helper.foreground).not.toHaveBeenCalled();
  });

  it("refuses a handle past the safe integers, and a maxDimension outside 320 to 3840", async () => {
    const d = deps();
    expect(textOf(await shoot(d, `1:${"9".repeat(20)}`))).toBe("refused: the window id is out of range");
    for (const bad of [319, 3841, 320.5]) expect(textOf(await shoot(d, "1:2", bad)), String(bad)).toMatch(/validation/i);
    for (const good of [320, 3840]) expect(textOf(await shoot(d, "1:2", good)), String(good)).toMatch(/^refused: pid 1 is not /);
  });

  it("refuses a PID that is not a target and never captures it", async () => {
    client(22, LIVE);
    const d = deps();
    const r = await shoot(d, "22:77");
    expect(r).toMatchObject({ isError: true });
    expect(textOf(r)).toBe("refused: pid 22 is not a Workbench, game client, peer or server started by this MCP");
    expect(d.helper.capture).not.toHaveBeenCalled();
    expect(d.helper.windows).not.toHaveBeenCalled();
  });

  it.each(["A", "B_proj", "B_dep", "D"])("refuses to capture a Workbench window on a lane copy with target %s", async (name) => {
    workbench(10, { gproj: join(root, name, "addon.gproj") });
    const d = deps();
    const session = { ...config, lane: "W2" };
    for (const tool of ["capture_screenshot", "capture_sequence"]) {
      const r = await call(d, tool, { windowId: "10:77" }, session);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toBe(laneActingRefusal(session, "Workbench window capture"));
    }
    expect(d.helper.windows).not.toHaveBeenCalled();
    expect(d.helper.capture).not.toHaveBeenCalled();
    expect(captures(d)).toEqual([]);
  });

  it("has the helper accept only the stock images and the lane exes of the calling session", async () => {
    workbench(10);
    const d = deps();
    const session = async (lane: string) => {
      await call(d, "capture_screenshot", { windowId: "10:77" }, { ...config, workbenchLaneExes: [`C:\\lanes\\${lane}\\Lane${lane}Workbench.exe`] });
      const images = vi.mocked(d.helper.capture).mock.lastCall![2]!;
      return async (image: string) => {
        const real = createHelper({ imageOf: async () => image, spawn: (() => { throw new Error("admitted"); }) as never });
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { value: "win32" });
        const answer = real.capture(10, 77, images);
        Object.defineProperty(process, "platform", platform);
        const { unavailable } = (await answer) as { unavailable: string };
        if (unavailable === "capture could not be written") return true;
        expect(unavailable).toMatch(/^refused: PID 10 /);
        return false;
      };
    };
    const a = await session("A");
    const b = await session("K");
    expect([await a("laneaworkbench.EXE"), await a("LaneKWorkbench.exe"), await b("LaneKWorkbench.exe"), await b("LaneAWorkbench.exe")]).toEqual([true, false, true, false]);
    expect(await b("Lane\u212AWorkbench.exe")).toBe(false);
    for (const stock of ["ArmaReforgerWorkbenchSteamDiag.exe", "ArmaReforgerSteam.exe", "ArmaReforgerSteamDiag.exe", "ArmaReforgerServer.exe", "ArmaReforgerServerDiag.exe"])
      expect([await a(stock), await b(stock)], stock).toEqual([true, true]);
    expect(await a("notepad.exe")).toBe(false);
  });

  it("refuses a window the process does not list", async () => {
    workbench(10);
    const d = deps();
    expect(textOf(await shoot(d, "10:99"))).toBe("refused: the window is gone or is not a visible window of that process");
    expect(d.helper.capture).not.toHaveBeenCalled();
  });

  it("passes the helper's refusal on", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue({ unavailable: "refused: the window is minimized" });
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("refused: the window is minimized");
    expect(captures(d)).toEqual([]);
  });

  it.each([
    ["has another creation time", (p: ProcInfo): ProcInfo | undefined => ({ ...p, created: p.created + 1 })],
    ["cannot be read", (): ProcInfo | undefined => undefined],
    ["reads as another PID", (p: ProcInfo): ProcInfo | undefined => ({ ...p, pid: 11 })],
  ])("discards the image when the process %s afterwards", async (_name, after) => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.capture).mockImplementation(async () => {
      const next = after(procs.get(10)!);
      if (next) procs.set(10, next);
      else procs.delete(10);
      return shotOf(pngOf(8, 6));
    });
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(r.content).toEqual([{ type: "text", text: "refused: the process changed during the capture" }]);
    expect(captures(d)).toEqual([]);
  });

  it("returns 4000x2000 as 1600x800 by default, and saves the returned bytes", async () => {
    client(20, "own");
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(pngOf(4000, 2000, odd)));
    const r = await shoot(d, "20:77");
    const image = r.content[0];
    expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
    const bytes = Buffer.from(image.data!, "base64");
    expect(decodePng(bytes)).toMatchObject({ width: 1600, height: 800 });
    const file = join(realpathSync(join(d.home, "captures")), "capture-20261129-112233-045-20-77.png");
    expect(readFileSync(file)).toEqual(bytes);
    expect(textOf(r).split("\n")).toEqual([
      `saved: ${file}`,
      "pid: 20",
      "kind: client",
      'title (text from the program): "World Editor"',
      "captured size: 4000x2000",
      "returned size: 1600x800",
      "method: PrintWindow (PW_RENDERFULLCONTENT)",
      "blank: no",
      "foreground: unchanged",
    ]);
    expect(d.helper.capture).toHaveBeenCalledWith(20, 77, expect.any(Array), CREATED + 20);
  }, 30_000);

  it("does not upscale: an image within maxDimension is returned as the helper sent it", async () => {
    workbench(10);
    const png = pngOf(800, 600, odd);
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(png));
    const r = await shoot(d, "10:77", 3840);
    expect(r.content[0].data).toBe(png.toString("base64"));
    expect(textOf(r)).toContain("returned size: 800x600");
    expect(textOf(r)).not.toContain("made smaller");
  });

  it.each([
    ["one colour", undefined, "blank: yes (#01ABFF)"],
    ["alpha differences only", (data: Buffer) => void (data[7] = 0), "blank: yes (#01ABFF)"],
    ["one differing pixel", (data: Buffer) => void (data[data.length - 2] = 0), "blank: no"],
  ])("reports blank for %s", async (_name, change, line) => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(pngOf(400, 300, change)));
    expect(textOf(await shoot(d, "10:77", 320)).split("\n")).toContain(line);
  });

  it("checks blank on the full-size pixels, before downscaling averages one pixel away", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(pngOf(3200, 4, (data) => void (data[0] = 2))));
    expect(textOf(await shoot(d, "10:77", 320))).toContain("blank: no");
  });

  it("re-encodes smaller in steps of 0.75 to stay under the reply cap, and says so", async () => {
    workbench(10);
    let seed = 1;
    const noisy = pngOf(1000, 1000, (data) => {
      for (let i = 0; i < data.length; i++) data[i] = i % 4 === 3 ? 255 : (seed = (seed * 48271) % 0x7fffffff) >> 8;
    });
    const d = deps({ maxBase64: 3_000_000 });
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(noisy));
    const r = await shoot(d, "10:77", 3840);
    expect(r.content[0].data!.length).toBeLessThan(3_000_000);
    expect(textOf(r)).toContain("returned size: 750x750");
    expect(textOf(r)).toContain("made smaller than 1000 to keep the reply under the size cap");
    expect(readFileSync(join(d.home, "captures", captures(d)[0])).toString("base64")).toBe(r.content[0].data);
  }, 30_000);

  it.runIf(process.platform === "win32")("G4: a link put at the new file's name after the look is not written through", async () => {
    workbench(10);
    const d = deps();
    const outside = join(root, "outside-target");
    const { lstatSync: real } = await vi.importActual<typeof import("node:fs")>("node:fs");
    let put = "";
    vi.mocked(lstatSync).mockImplementation(((p: string, o: never) => {
      const found = real(p, o);
      if (!put && !found && /capture-.*\.png$/.test(String(p))) symlinkSync(outside, (put = String(p)), "junction");
      return found;
    }) as typeof lstatSync);
    try {
      const r = await shoot(d, "10:77");
      expect(textOf(r)).toContain("-2.png");
    } finally {
      vi.mocked(lstatSync).mockReset().mockImplementation(real);
    }
    expect(put).not.toBe("");
    expect(existsSync(outside)).toBe(false);
  });

  it("creates the folder, never overwrites, numbers copies up to 9 and then refuses", async () => {
    workbench(10);
    const d = deps();
    const dir = join(d.home, "captures");
    expect(existsSync(d.home)).toBe(false);
    await shoot(d, "10:77");
    const base = "capture-20261129-112233-045-10-77";
    writeFileSync(join(dir, `${base}.png`), "kept");
    expect(textOf(await shoot(d, "10:77"))).toContain(`${base}-2.png`);
    expect(readFileSync(join(dir, `${base}.png`), "utf-8")).toBe("kept");
    for (let n = 3; n <= 9; n++) await shoot(d, "10:77");
    expect(captures(d)).toHaveLength(9);
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("already exist; nothing was saved");
    expect(captures(d)).toHaveLength(9);
  });

  it("refuses a captures folder that is a link out of the MCP data folder", async () => {
    workbench(10);
    const d = deps();
    const outside = join(root, "outside");
    mkdirSync(outside);
    mkdirSync(d.home);
    symlinkSync(outside, join(d.home, "captures"), "junction");
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("captures is a junction, link or other reparse point; nothing was saved");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a captures folder that is a link to the MCP data folder itself", async () => {
    workbench(10);
    const d = deps();
    mkdirSync(d.home);
    symlinkSync(d.home, join(d.home, "captures"), "junction");
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("captures is a junction, link or other reparse point; nothing was saved");
    expect(readdirSync(d.home)).toEqual(["captures"]);
  });

  it("refuses a captures junction into another folder inside the MCP data folder, writing nothing there", async () => {
    workbench(10);
    const d = deps();
    const addon = join(d.home, "addon");
    mkdirSync(addon, { recursive: true });
    symlinkSync(addon, join(d.home, "captures"), "junction");
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("captures is a junction, link or other reparse point; nothing was saved");
    expect(readdirSync(addon)).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses a captures folder swapped for a junction after its check", async () => {
    workbench(10);
    const d = deps();
    const outside = join(root, "outside");
    const dir = join(d.home, "captures");
    mkdirSync(outside);
    mkdirSync(dir, { recursive: true });
    heldSeam.before = (c) => {
      if (c.op !== "open") return;
      heldSeam.before = undefined;
      rmdirSync(dir);
      symlinkSync(outside, dir, "junction");
    };
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("reparse point; nothing was saved");
    expect(readdirSync(outside)).toEqual([]);
  });

  it.each([
    [{ hwnd: 8, pid: 6, title: "" }, "foreground: changed from 6/5 to 6/8 (not by this tool)"],
    [{ hwnd: 5, pid: 9, title: "" }, "foreground: changed from 6/5 to 9/5 (not by this tool)"],
    [{ unavailable: "the helper did not answer foreground within 8 s" }, "foreground: not read (the helper did not answer foreground within 8 s)"],
  ])("reports the foreground window after: %j", async (after, line) => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.foreground).mockResolvedValueOnce({ hwnd: 5, pid: 6, title: "" }).mockResolvedValueOnce(after);
    expect(textOf(await shoot(d, "10:77")).split("\n")).toContain(line);
  });

  it("answers a broken image with an error and saves nothing", async () => {
    workbench(10);
    const d = deps();
    vi.mocked(d.helper.capture).mockResolvedValue(shotOf(Buffer.from("not a png")));
    const r = await shoot(d, "10:77");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("Capture failed: PNG: bad signature");
    expect(captures(d)).toEqual([]);
  });
});

describe("capture_sequence", () => {
  type Rgb = [number, number, number];
  const flat = (width: number, height: number, rgb: Rgb = [1, 171, 255]) => encodePng({ width, height, data: Buffer.alloc(width * height * 4, Buffer.from([...rgb, 255])) });
  const noisy = (side: number) => {
    let seed = 1;
    return pngOf(side, side, (data) => {
      for (let i = 0; i < data.length; i++) data[i] = i % 4 === 3 ? 255 : (seed = (seed * 48271) % 0x7fffffff) >> 8;
    });
  };
  const padded = (size: number, type = "paDd") => {
    const small = pngOf(8, 6);
    const chunk = Buffer.alloc(size - small.length);
    chunk.writeUInt32BE(chunk.length - 12, 0);
    chunk.write(type, 4, "latin1");
    let c = 0xffffffff;
    for (let i = 4; i < chunk.length - 4; i++) {
      c ^= chunk[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    chunk.writeUInt32BE((c ^ 0xffffffff) >>> 0, chunk.length - 4);
    return Buffer.concat([small.subarray(0, -12), chunk, small.subarray(-12)]);
  };

  function timed({ shots = [pngOf(8, 6, odd)], took = (_i: number) => 20, wake = (ms: number) => ms, ...over }: Partial<CaptureDeps> & { shots?: Buffer[]; took?: (i: number) => number; wake?: (ms: number) => number } = {}) {
    let t = 5_000;
    let i = 0;
    const sleep = vi.fn(async (ms: number) => void (t += wake(ms)));
    const d = deps({ clock: () => t, sleep, ...over });
    vi.mocked(d.helper.capture).mockImplementation(async () => {
      t += took(i);
      return shotOf(shots[Math.min(i++, shots.length - 1)]);
    });
    return { d, sleep, advance: (ms: number) => void (t += ms) };
  }
  const sequence = (d: CaptureDeps, args: Record<string, unknown> = {}) => call(d, "capture_sequence", { windowId: "20:77", ...args });
  const linesOf = (r: Result) => textOf(r).split("\n");
  const times = (r: Result) => linesOf(r).flatMap((l) => (/^#\d+ \+(\d+\.\d{3}) s /.exec(l) ?? []).slice(1).map(Number));
  const sheetOf = (r: Result) => decodePng(Buffer.from(r.content[0].data!, "base64"));
  const pixel = (image: ReturnType<typeof decodePng>, x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];
  const lit = (image: ReturnType<typeof decodePng>, left: number, top: number, w: number, h: number) => {
    const at: [number, number][] = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (pixel(image, left + x, top + y)[0] === 235) at.push([x, y]);
    return at;
  };
  const stamp = "sequence-20261129-112233-045-20-77";
  const saved = (d: CaptureDeps, name: string) => join(realpathSync(join(d.home, "captures")), name);

  beforeEach(() => void client(20, "own"));

  it.each(["0:1", "01:5", "1:0x10", "+1:2"])("refuses the window id %j by its schema", async (windowId) => {
    const { d } = timed();
    expect(textOf(await sequence(d, { windowId }))).toMatch(/validation/i);
    expect(d.helper.foreground).not.toHaveBeenCalled();
  });

  it("takes count 2 to 16, intervalMs 100 to 4000 and maxDimension 320 to 3840, and nothing else", async () => {
    const { d } = timed();
    const bad = { count: [1, 17, 2.5], intervalMs: [99, 4001, 100.5], maxDimension: [319, 3841], frames: ["yes"] };
    const good = { count: [2, 16], intervalMs: [100, 4000], maxDimension: [320, 3840], frames: [true, false] };
    for (const [name, values] of Object.entries(bad)) for (const v of values) expect(textOf(await sequence(d, { windowId: "1:2", [name]: v })), `${name} ${v}`).toMatch(/validation/i);
    for (const [name, values] of Object.entries(good)) for (const v of values) expect(textOf(await sequence(d, { windowId: "1:2", [name]: v })), `${name} ${v}`).toMatch(/^refused: pid 1 is not /);
    expect(textOf(await sequence(d, { windowId: `1:${"9".repeat(20)}` }))).toBe("refused: the window id is out of range");
  });

  it("defaults to 8 frames, 500 ms, one sheet and a longest side of 1600", async () => {
    const { d, sleep } = timed({ shots: [flat(2000, 1000)] });
    const r = await sequence(d);
    expect(d.helper.capture).toHaveBeenCalledTimes(8);
    expect(sleep.mock.calls).toEqual(Array(7).fill([480]));
    expect(r.content.map((c) => c.type)).toEqual(["image", "text"]);
    expect(linesOf(r)).toEqual(expect.arrayContaining(["count: 8", "interval: 500 ms", "frame size: 2000x1000", "sheet size: 1599x852"]));
    expect(sheetOf(r)).toMatchObject({ width: 1599, height: 852 });
  }, 30_000);

  it("returns and saves one contact sheet of 8 frames with rising times", async () => {
    const { d, sleep } = timed({ shots: [flat(40, 30)] });
    const r = await call(d, "capture_sequence", { windowId: "20:77" }, { ...config, workbenchLaneExes: ["C:\\lanes\\LaneWorkbench.exe"] });
    expect(r.isError).toBeUndefined();
    expect(d.helper.capture).toHaveBeenCalledTimes(8);
    for (const c of vi.mocked(d.helper.capture).mock.calls) expect(c).toEqual([20, 77, expect.arrayContaining(["LaneWorkbench.exe", "ArmaReforgerSteam.exe"]), CREATED + 20]);
    expect(sleep.mock.calls).toEqual(Array(7).fill([480]));
    expect(r.content.map((c) => c.type)).toEqual(["image", "text"]);
    expect(r.content[0].mimeType).toBe("image/png");
    const file = saved(d, `${stamp}.png`);
    expect(readFileSync(file).toString("base64")).toBe(r.content[0].data);
    expect(captures(d)).toEqual([`${stamp}.png`]);
    expect(sheetOf(r)).toMatchObject({ width: 228, height: 144 });
    expect(linesOf(r)).toEqual([
      `saved: ${file}`,
      "pid: 20",
      "kind: client",
      'title (text from the program): "World Editor"',
      "count: 8",
      "interval: 500 ms",
      "sheet size: 228x144",
      "frame size: 40x30",
      "grid: 3x3",
      "method: PrintWindow (PW_RENDERFULLCONTENT)",
      "foreground: unchanged",
      ...Array.from({ length: 8 }, (_, i) => `#${i + 1} +${(i / 2).toFixed(3)} s 2026-11-29T11:22:33.045Z 40x30 blank: yes (#01ABFF)`),
    ]);
    expect(times(r).every((t, i, all) => !i || t > all[i - 1])).toBe(true);
  });

  it("starts a late frame at once and marks it", async () => {
    const { d, sleep } = timed({ took: (i) => (i === 1 ? 700 : 20) });
    const r = await sequence(d, { count: 4 });
    expect(sleep.mock.calls).toEqual([[480], [280]]);
    expect(times(r)).toEqual([0, 0.5, 1.2, 1.5]);
    expect(linesOf(r).filter((l) => l.endsWith(" late")).map((l) => l.slice(0, 2))).toEqual(["#3"]);
  });

  it("sleeps again after an early wake, and starts the frame no earlier than its time", async () => {
    const { d, sleep } = timed({ wake: (ms) => (ms > 100 ? ms - 100 : ms) });
    const r = await sequence(d, { count: 2 });
    expect(sleep.mock.calls).toEqual([[480], [100]]);
    expect(times(r)).toEqual([0, 0.5]);
    expect(textOf(r)).not.toContain(" late");
  });

  it("marks a frame late when the wait overshoots, and not under 1 ms", async () => {
    const over = timed({ wake: (ms) => ms + 50 });
    const r = await sequence(over.d, { count: 2 });
    expect(times(r)).toEqual([0, 0.55]);
    expect(linesOf(r).at(-1)).toMatch(/ late$/);
    const within = timed({ wake: (ms) => ms + 0.5, home: join(root, "within") });
    expect(textOf(await sequence(within.d, { count: 2 }))).not.toContain(" late");
  });

  it("reports strictly rising times in catch-up frames, each one a clock reading", async () => {
    const { d } = timed({ took: (i) => (i ? 0.1 : 350) });
    const clock = d.clock!;
    const read: number[] = [];
    d.clock = () => (read.push(clock()), read.at(-1)!);
    const at = times(await sequence(d, { count: 5, intervalMs: 100 })).map((s) => Math.round(s * 1000));
    expect(at).toEqual([0, 350, 351, 352, 400]);
    const observed = read.map((t) => Math.floor(t - read[0]));
    for (const ms of at) expect(observed).toContain(ms);
  });

  const wallMoves = (moves: number[]) => {
    let n = 0;
    const run = timed({ now: () => (run.advance(moves[n++] ?? 0), new Date("2026-11-29T11:22:33.045Z")) });
    return run;
  };

  it("refuses without the capture call when the wall-time read passes 120 s", async () => {
    const { d } = wallMoves([0, 130_000]);
    refused(d, await sequence(d), "refused: the sequence took longer than 120 s at frame 2", 1);
  });

  it("takes the frame's time and late flag from the sample after the wall-time read", async () => {
    const { d } = wallMoves([0, 2]);
    const r = await sequence(d, { count: 2 });
    expect(times(r)).toEqual([0, 0.502]);
    expect(linesOf(r).at(-1)).toMatch(/ late$/);
  });

  it("waits again when the start sample is not a later ms than the last frame's", async () => {
    const { d, sleep } = wallMoves([0, -500]);
    const r = await sequence(d, { count: 2 });
    expect(sleep.mock.calls).toEqual([[480], [500]]);
    expect(times(r)).toEqual([0, 0.5]);
    expect(d.helper.capture).toHaveBeenCalledTimes(2);
  });

  it("does not capture before the frame's time when the clock reads back part of the wait", async () => {
    const { d, sleep } = wallMoves([0, -200]);
    const capture = vi.mocked(d.helper.capture).getMockImplementation()!;
    const calledAt: number[] = [];
    vi.mocked(d.helper.capture).mockImplementation((...args) => (calledAt.push(d.clock!() - 5_000), capture(...args)));
    const r = await sequence(d, { count: 2 });
    expect(sleep.mock.calls).toEqual([[480], [200]]);
    expect(calledAt).toEqual([0, 500]);
    expect(times(r)).toEqual([0, 0.5]);
  });

  it("tiles each frame, letterboxes another size, leaves an empty cell dark and writes a label", async () => {
    const red: Rgb = [200, 10, 10];
    const green: Rgb = [10, 200, 10];
    const blue: Rgb = [10, 10, 200];
    const { d } = timed({ shots: [flat(400, 300, red), flat(400, 300, green), flat(400, 100, blue)] });
    const r = await sequence(d, { count: 3, maxDimension: 640 });
    const sheet = sheetOf(r);
    const cw = sheet.width / 2;
    const rowHeight = sheet.height / 2;
    const th = rowHeight - 18;
    expect(Math.max(sheet.width, sheet.height)).toBe(640);
    expect(pixel(sheet, cw / 2, Math.floor(th / 2))).toEqual(red);
    expect(pixel(sheet, cw + cw / 2, Math.floor(th / 2))).toEqual(green);
    expect(pixel(sheet, cw / 2, rowHeight + Math.floor(th / 2))).toEqual(blue);
    expect(pixel(sheet, cw / 2, rowHeight + 2)).toEqual([32, 32, 32]);
    expect(pixel(sheet, cw + cw / 2, rowHeight + Math.floor(th / 2))).toEqual([32, 32, 32]);
    expect(lit(sheet, 0, th, cw, 18).length).toBeGreaterThan(0);
    expect(linesOf(r)).toEqual(expect.arrayContaining(["grid: 2x2", expect.stringMatching(/^#3 .* 400x100 blank: yes \(#0A0AC8\)$/)]));
  });

  it.each([
    ["wide", 1920, 1080, 320],
    ["tall", 1080, 1920, 304],
  ])("fits the longest label inside a tile of the smallest sheet of 16 %s frames", async (_name, width, height, sheetWidth) => {
    const { d } = timed({ shots: [flat(width, height)], took: (i) => (i === 14 ? 4001 : 20) });
    const r = await sequence(d, { count: 16, intervalMs: 4000, maxDimension: 320 });
    expect(linesOf(r).at(-1)).toMatch(/^#16 \+60\.001 s .* late$/);
    const sheet = sheetOf(r);
    expect(sheet.width).toBe(sheetWidth);
    expect(sheet.height).toBeLessThanOrEqual(320);
    const cw = sheet.width / 4;
    const rowHeight = sheet.height / 4;
    const band = lit(sheet, 3 * cw, sheet.height - 18, cw, 18);
    const rows = [...new Set(band.map(([, y]) => y))].sort((a, b) => a - b);
    expect(rows).toEqual([1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16]);
    expect(Math.min(...band.map(([x]) => x))).toBeGreaterThanOrEqual(1);
    expect(Math.max(...band.map(([x]) => x))).toBeLessThan(cw - 1);
    expect(Math.max(...band.filter(([, y]) => y < 8).map(([x]) => x))).toBe(68);
    expect(rowHeight).toBeGreaterThan(18);
  }, 30_000);

  it("lays the sheet out smaller to stay under the reply cap, and says so", async () => {
    const { d } = timed({ shots: [noisy(300)], maxBase64: 700_000 });
    const r = await sequence(d, { count: 4 });
    expect(r.content[0].data!.length).toBeLessThan(700_000);
    expect(linesOf(r)).toContain("made smaller than 636 to keep the reply under the size cap");
    expect(linesOf(r)).toContain(`sheet size: ${sheetOf(r).width}x${sheetOf(r).height}`);
    expect(readFileSync(saved(d, `${stamp}.png`)).toString("base64")).toBe(r.content[0].data);
  }, 30_000);

  it("tries the 320 px sheet before refusing", async () => {
    const shots = [noisy(400)];
    const full = await sequence(timed({ shots }).d, { count: 4, maxDimension: 400 });
    expect(sheetOf(full)).toMatchObject({ height: 400 });
    const small = timed({ shots, maxBase64: full.content[0].data!.length, home: join(root, "small") });
    const r = await sequence(small.d, { count: 4, maxDimension: 400 });
    expect(sheetOf(r)).toMatchObject({ width: 284, height: 320 });
    expect(linesOf(r)).toContain("made smaller than 400 to keep the reply under the size cap");
    const none = timed({ shots, maxBase64: r.content[0].data!.length, home: join(root, "none") });
    refused(none.d, await sequence(none.d, { count: 4, maxDimension: 400 }), "refused: the image cannot be made small enough for a reply", 4);
  }, 30_000);

  it("shrinks frames of mixed sizes each by its own size", async () => {
    const large = noisy(800);
    const { d } = timed({ shots: [large, noisy(200)], maxBase64: large.toString("base64").length });
    const r = await sequence(d, { count: 2, frames: true });
    expect(r.content.slice(0, 2).map((c) => decodePng(Buffer.from(c.data!, "base64")).width)).toEqual([600, 150]);
    expect(linesOf(r)).toContain("made smaller than 800 to keep the reply under the size cap");
  }, 30_000);

  it.each([false, true])("refuses and saves nothing when the reply cannot be made small enough (frames: %s)", async (frames) => {
    const { d } = timed({ maxBase64: 10 });
    expect(textOf(await sequence(d, { count: 2, frames }))).toBe("refused: the image cannot be made small enough for a reply");
    expect(captures(d)).toEqual([]);
  });

  it("returns and saves each frame with frames: true, never upscaled", async () => {
    const shots = [flat(800, 600, [1, 0, 0]), flat(800, 600, [2, 0, 0]), flat(800, 600, [3, 0, 0]), flat(800, 600, [4, 0, 0])];
    const { d } = timed({ shots });
    const r = await sequence(d, { count: 4, frames: true, maxDimension: 3840 });
    expect(r.content.map((c) => c.type)).toEqual(["image", "image", "image", "image", "text"]);
    expect(r.content.slice(0, 4).map((c) => c.data)).toEqual(shots.map((s) => s.toString("base64")));
    const files = [1, 2, 3, 4].map((n) => saved(d, `${stamp}-f0${n}.png`));
    expect(files.map((f) => readFileSync(f))).toEqual(shots);
    expect(linesOf(r)).toEqual([
      "pid: 20",
      "kind: client",
      'title (text from the program): "World Editor"',
      "count: 4",
      "interval: 500 ms",
      "frame size: 800x600",
      "method: PrintWindow (PW_RENDERFULLCONTENT)",
      "foreground: unchanged",
      ...files.map((f, i) => `#${i + 1} +${(i / 2).toFixed(3)} s 2026-11-29T11:22:33.045Z 800x600 blank: yes (#0${i + 1}0000) saved: ${f}`),
    ]);
    const small = timed({ shots, now: () => new Date("2026-11-29T11:22:34.000Z") });
    const smaller = await sequence(small.d, { count: 4, frames: true, maxDimension: 320 });
    expect(decodePng(Buffer.from(smaller.content[3].data!, "base64"))).toMatchObject({ width: 320, height: 240 });
    expect(textOf(smaller)).not.toContain("made smaller");
  }, 30_000);

  it("shrinks every frame until all fit the reply cap, and says so", async () => {
    const { d } = timed({ shots: [noisy(400)], maxBase64: 2_500_000 });
    const r = await sequence(d, { count: 4, frames: true });
    const images = r.content.slice(0, 4);
    expect(images.reduce((sum, c) => sum + c.data!.length, 0)).toBeLessThan(2_500_000);
    for (const c of images) expect(decodePng(Buffer.from(c.data!, "base64"))).toMatchObject({ width: 300, height: 300 });
    expect(linesOf(r)).toContain("made smaller than 400 to keep the reply under the size cap");
  }, 30_000);

  it("returns and saves a frame at natural size without the helper's extra chunks", async () => {
    const png = padded(200, "tEXt");
    expect(png.includes("tEXt")).toBe(true);
    const { d } = timed({ shots: [png] });
    const r = await sequence(d, { count: 2, frames: true });
    const files = [1, 2].map((n) => readFileSync(saved(d, `${stamp}-f0${n}.png`)));
    for (const bytes of [...files, ...r.content.slice(0, 2).map((c) => Buffer.from(c.data!, "base64"))]) {
      expect(bytes.includes("tEXt")).toBe(false);
      expect(decodePng(bytes)).toEqual(decodePng(png));
    }
  });

  it("keeps and names the frames already written when a later save fails", async () => {
    const { d } = timed();
    const dir = join(d.home, "captures");
    mkdirSync(dir, { recursive: true });
    for (let n = 1; n <= 9; n++) writeFileSync(join(dir, `${stamp}-f03${n > 1 ? `-${n}` : ""}.png`), "kept");
    const r = await sequence(d, { count: 4, frames: true });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(
      `refused: frame 3 of 4 could not be saved: ${stamp}-f03.png and its numbered copies already exist; already written and kept: ${saved(d, `${stamp}-f01.png`)}, ${saved(d, `${stamp}-f02.png`)}`
    );
    expect(captures(d)).toHaveLength(11);
  });

  const refused = (d: CaptureDeps, r: Result, why: string, calls: number) => {
    expect(r).toEqual({ content: [{ type: "text", text: why }], isError: true });
    expect(d.helper.capture).toHaveBeenCalledTimes(calls);
    expect(captures(d)).toEqual([]);
  };

  it("never captures a process that is not a target, or a window it does not list", async () => {
    client(22, LIVE);
    const { d } = timed();
    refused(d, await sequence(d, { windowId: "22:77" }), "refused: pid 22 is not a Workbench, game client, peer or server started by this MCP", 0);
    refused(d, await sequence(d, { windowId: "20:99" }), "refused: the window is gone or is not a visible window of that process", 0);
  });

  it.each([false, true])("discards everything when frame 3 is unavailable (frames: %s)", async (frames) => {
    const { d } = timed();
    vi.mocked(d.helper.capture)
      .mockResolvedValueOnce(shotOf(pngOf(8, 6)))
      .mockResolvedValueOnce(shotOf(pngOf(8, 6)))
      .mockResolvedValueOnce({ unavailable: "refused: the window is minimized" });
    refused(d, await sequence(d, { frames }), "refused: frame 3 of 8: refused: the window is minimized", 3);
  });

  it("discards everything when the process changes after frame 2", async () => {
    const { d } = timed();
    let n = 0;
    vi.mocked(d.helper.capture).mockImplementation(async () => {
      if (++n === 3) procs.set(20, { ...procs.get(20)!, created: 1 });
      return shotOf(pngOf(8, 6));
    });
    refused(d, await sequence(d), "refused: frame 3 of 8: the process changed during the capture", 3);
  });

  it("takes helper PNGs of exactly 64 MB in all, and not one byte more", async () => {
    const half = 32 * 1024 * 1024;
    const at = timed({ shots: [padded(half), padded(half)] });
    expect((await sequence(at.d, { count: 2 })).isError).toBeUndefined();
    const over = timed({ shots: [padded(half), padded(half + 1)], home: join(root, "over") });
    refused(over.d, await sequence(over.d), "refused: the frames passed 64 MB at frame 2; use fewer frames or a smaller window", 2);
    const third = timed({ shots: [padded(23 * 1024 * 1024)], home: join(root, "third") });
    refused(third.d, await sequence(third.d, { frames: true }), "refused: the frames passed 64 MB at frame 3; use fewer frames or a smaller window", 3);
  }, 60_000);

  it("stops a sequence that takes over 120 s", async () => {
    const at = timed({ took: () => 60_000 });
    expect((await sequence(at.d, { count: 2 })).isError).toBeUndefined();
    const over = timed({ took: () => 60_001, home: join(root, "over") });
    refused(over.d, await sequence(over.d), "refused: the sequence took longer than 120 s at frame 2", 2);
  });

  it("checks the 120 s cap again right before each capture", async () => {
    let captured = false;
    const { d, advance } = timed({
      proc: async (pid) => {
        if (captured) advance(130_000);
        return procs.get(pid);
      },
    });
    vi.mocked(d.helper.capture).mockImplementation(async () => ((captured = true), shotOf(pngOf(8, 6))));
    refused(d, await sequence(d), "refused: the sequence took longer than 120 s at frame 2", 1);
  });

  it.each([false, true])("refuses a broken frame at once, naming it (frames: %s)", async (frames) => {
    const { d } = timed({ shots: [Buffer.from("not a png"), pngOf(8, 6)] });
    refused(d, await sequence(d, { count: 4, frames }), "refused: frame 1 of 4: PNG: bad signature", 1);
  });

  it.each([
    ["sheet, resized", false, 800, 400, 320],
    ["sheet, natural size", false, 200, 100, 1600],
    ["frames: true, resized", true, 800, 400, 320],
    ["frames: true, natural size", true, 200, 100, 1600],
  ])("keeps neither the helper's buffer nor the full pixels past their frame (%s)", async (_name, frames, width, height, maxDimension) => {
    const { setFlagsFromString } = await import("node:v8");
    const { runInNewContext } = await import("node:vm");
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    client(20, DEAD);
    const refs: WeakRef<Buffer>[] = [];
    vi.resetModules();
    vi.doMock("../../src/utils/png.js", async (orig) => {
      const actual = await orig<typeof import("../../src/utils/png.js")>();
      const decode = (png: Buffer) => {
        const image = actual.decodePng(png);
        if (refs.length < 8) refs.push(new WeakRef(png), new WeakRef(image.data));
        return image;
      };
      return { ...actual, decodePng: decode };
    });
    try {
      const fresh = await import("../../src/tools/capture.js");
      const png = pngOf(width, height);
      const alive: number[] = [];
      const d = timed().d;
      d.helper.capture = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        gc();
        alive.push(refs.filter((ref) => ref.deref()).length);
        return shotOf(png);
      };
      const server = new McpServer({ name: "t", version: "0" });
      fresh.registerCapture(server, config, d);
      const mcp = new Client({ name: "test", version: "0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(b), mcp.connect(a)]);
      const r = (await mcp.callTool({ name: "capture_sequence", arguments: { windowId: "20:77", count: 4, frames, maxDimension } })) as Result;
      await mcp.close();
      expect(r.isError ? textOf(r) : "").toBe("");
      expect(refs).toHaveLength(8);
      expect(alive).toEqual([0, 0, 0, 0]);
    } finally {
      vi.doUnmock("../../src/utils/png.js");
      vi.resetModules();
    }
  }, 30_000);
});

describe("capture and the image list cap, through the real helper's capture", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => Object.defineProperty(process, "platform", { value: "win32" }));
  afterEach(() => Object.defineProperty(process, "platform", platform));

  const real = () => {
    const written = vi.fn(() => {
      throw new Error("admitted");
    });
    return { written, capture: createHelper({ isKnownPid: () => true, spawn: written as never }).capture };
  };
  const shootWith = async (exes: string[]) => {
    workbench(10);
    const h = real();
    const d = deps({ helper: { ...fakeHelper(), capture: h.capture } });
    const r = await call(d, "capture_screenshot", { windowId: "10:77" }, { ...config, workbenchLaneExes: exes });
    return { ...h, r, d };
  };

  it("sends the list of nine lanes (15 images with the stock ones)", async () => {
    const { written, r } = await shootWith(Array.from({ length: 9 }, (_, i) => `C:\\lanes\\W${i + 1}\\LaneW${i + 1}Workbench.exe`));
    expect(written).toHaveBeenCalledTimes(1);
    expect(textOf(r)).toBe("capture could not be written");
  });

  it("a synthetic config with a 261 unit lane exe name: nothing written, an error reply, no image and no file", async () => {
    const { written, r, d } = await shootWith([`C:\\lanes\\${"a".repeat(257)}.exe`]);
    expect(written).not.toHaveBeenCalled();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("capture was not sent: its arguments are not valid");
    expect(r.content.some((c) => c.type === "image")).toBe(false);
    expect(captures(d)).toEqual([]);
  });
});
