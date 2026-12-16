import { afterEach, describe, it, expect, vi } from "vitest";
import { argValue, clientProcesses, isHeld, parseProcJson, processInfo, serverProcesses, signalHeld, spawnDetached, type SpawnIdentity } from "../../src/utils/process.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

const fake = vi.hoisted(() => ({
  child: undefined as undefined | { pid: number; exitCode: number | null; signalCode: string | null; kill: (s?: string) => boolean; emit: (e: string, ...a: unknown[]) => boolean },
  created: 1_761_890_123_456,
  taskkill: [] as string[][],
  taskkillThrows: false,
  identityTimeout: false,
  identityLimit: undefined as number | undefined,
  scripts: undefined as string[] | undefined,
}));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  const spawn = ((...a: Parameters<typeof actual.spawn>) => fake.child ?? actual.spawn(...a)) as typeof actual.spawn;
  const execFileSync = ((cmd: string, args: string[], opts: never) => {
    if (cmd === "taskkill") {
      fake.taskkill.push(args);
      if (fake.taskkillThrows) throw new Error("taskkill: process not found");
      return Buffer.alloc(0);
    }
    if (cmd === "powershell" && fake.scripts) {
      fake.scripts.push(Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le"));
      return "[]";
    }
    if (cmd === "powershell" && fake.child) {
      fake.identityLimit = (opts as { timeout?: number }).timeout;
      if (fake.identityTimeout) throw Object.assign(new Error("identity read timed out"), { code: "ETIMEDOUT" });
      return JSON.stringify({ ProcessId: fake.child.pid, ParentProcessId: 1, CommandLine: "x.exe", Created: fake.created });
    }
    return (actual.execFileSync as (c: string, a: string[], o: never) => unknown)(cmd, args, opts);
  }) as unknown as typeof actual.execFileSync;
  return { ...actual, spawn, execFileSync, default: { ...actual, spawn, execFileSync } };
});

const ONE = '{"ProcessId":41236,"ParentProcessId":1200,"CommandLine":"\\"C:\\\\S\\\\ArmaReforgerServerDiag.exe\\" -profile \\"C:\\\\Users\\\\me\\\\.enfusion-mcp\\\\server-profile\\" -bindPort 2001","Created":1761890000000}';

describe.skipIf(process.platform !== "win32")("process list reads", () => {
  it("ask PowerShell for UTF-8 output, so a non-ASCII profile path survives", () => {
    fake.scripts = [];
    try {
      serverProcesses();
      clientProcesses();
      processInfo(1);
      expect(fake.scripts).toHaveLength(3);
      for (const s of fake.scripts) expect(s).toContain("[Console]::OutputEncoding=[Text.Encoding]::UTF8;");
    } finally {
      fake.scripts = undefined;
    }
  });
});

describe("parseProcJson", () => {
  it("reads a single object", () => {
    expect(parseProcJson(ONE)).toEqual([
      { pid: 41236, ppid: 1200, cmd: '"C:\\S\\ArmaReforgerServerDiag.exe" -profile "C:\\Users\\me\\.enfusion-mcp\\server-profile" -bindPort 2001', created: 1761890000000 },
    ]);
  });

  it("reads an array", () => {
    expect(parseProcJson(`[${ONE},${ONE.replace("41236", "41237")}]`).map((p) => p.pid)).toEqual([41236, 41237]);
  });

  it("reads empty output as no processes", () => {
    expect(parseProcJson("")).toEqual([]);
    expect(parseProcJson("  \r\n")).toEqual([]);
  });

  it("turns a null CommandLine (access denied) into an empty string", () => {
    expect(parseProcJson('{"ProcessId":4,"ParentProcessId":0,"CommandLine":null,"Created":0}')[0].cmd).toBe("");
  });
});

describe("argValue", () => {
  const cmd = '"C:\\Program Files\\S\\ArmaReforgerServerDiag.exe" -server worlds/x.ent -profile "C:\\My Dir\\p" -addr 127.0.0.1:2502 -noThrow';

  it("reads a quoted value with spaces", () => {
    expect(argValue(cmd, "-profile")).toBe("C:\\My Dir\\p");
  });

  it("reads a bare value", () => {
    expect(argValue(cmd, "-addr")).toBe("127.0.0.1:2502");
  });

  it("is case-insensitive and returns undefined when the flag is absent", () => {
    expect(argValue("x.exe -PROFILE C:\\p", "-profile")).toBe("C:\\p");
    expect(argValue(cmd, "-bindPort")).toBeUndefined();
  });
});

describe("spawnDetached", () => {
  it("throws for an exe that cannot start, without an uncaught error event", async () => {
    expect(() => spawnDetached(join(tmpdir(), "emcp-no-such.exe"), [], tmpdir())).toThrow(/Failed to start/);
    await new Promise((r) => setTimeout(r, 50));
  });
});

const waitUntil = async (done: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
};

describe.skipIf(process.platform !== "win32")("the child handle spawnDetached keeps", () => {
  afterEach(() => {
    fake.child = undefined;
    fake.taskkill = [];
    fake.taskkillThrows = false;
    fake.identityTimeout = false;
  });

  it("caps startup identity at five seconds and leaves the identity unset on timeout", () => {
    const fakeChild = fake.child = Object.assign(new EventEmitter(), { pid: 61002, exitCode: null, signalCode: null, kill: () => true, unref: () => {} });
    fake.identityTimeout = true;
    const id: SpawnIdentity = {};
    try {
      expect(spawnDetached("stand-in.exe", [], tmpdir(), undefined, id)).toBe(fakeChild.pid);
      expect(fake.identityLimit).toBeGreaterThan(0);
      expect(fake.identityLimit).toBeLessThanOrEqual(5000);
      expect(id.created).toBeUndefined();
    } finally {
      fakeChild.emit("exit");
    }
  });

  it("a real harmless node child: the forced end makes it exit within 5 s, after which it reads as not held and a second call sends nothing", async () => {
    const id: SpawnIdentity = {};
    const pid = spawnDetached(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], tmpdir(), undefined, id);
    try {
      expect(Number.isFinite(id.created)).toBe(true);
      expect(isHeld(pid)).toBe(true);
      expect(isHeld(pid, id.created)).toBe(true);
      expect(isHeld(pid, id.created! + 1)).toBe(false);
      expect(signalHeld(pid, id.created! + 1, true)).toBe(false);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(signalHeld(pid, id.created!, true)).toBe(true);
      await waitUntil(() => !isHeld(pid), 5000);
      expect(isHeld(pid)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(signalHeld(pid, id.created!, true)).toBe(false);
      expect(fake.taskkill).toEqual([]);
    } finally {
      if (isHeld(pid)) process.kill(pid, "SIGKILL");
      await waitUntil(() => !isHeld(pid), 5000);
    }
  });

  it("a PID this process never held sends nothing, not even a close request", () => {
    expect(isHeld(2_000_000_001)).toBe(false);
    expect(signalHeld(2_000_000_001, fake.created, true)).toBe(false);
    expect(signalHeld(2_000_000_001, fake.created, false)).toBe(false);
    expect(fake.taskkill).toEqual([]);
  });

  async function held(pid: number) {
    const { EventEmitter } = await import("node:events");
    const child = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null as string | null, kill: vi.fn(() => true), unref: vi.fn() });
    fake.child = child as unknown as typeof fake.child;
    const id: SpawnIdentity = {};
    expect(spawnDetached("x.exe", [], tmpdir(), undefined, id)).toBe(pid);
    expect(id.created).toBe(fake.created);
    return child;
  }

  it("a forced end goes through the handle only (kill SIGKILL), with no taskkill", async () => {
    const child = await held(4301);
    expect(signalHeld(4301, fake.created, true)).toBe(true);
    expect(child.kill.mock.calls).toEqual([["SIGKILL"]]);
    expect(fake.taskkill).toEqual([]);
  });

  it("the close request runs taskkill with exactly /PID and the number: no /T and no /F", async () => {
    const child = await held(4302);
    expect(signalHeld(4302, fake.created, false)).toBe(true);
    expect(fake.taskkill).toEqual([["/PID", "4302"]]);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("I18: a kill that returns false and a taskkill that throws are reported as not sent", async () => {
    const child = await held(4303);
    child.kill.mockReturnValue(false);
    expect(signalHeld(4303, fake.created, true)).toBe(false);
    fake.taskkillThrows = true;
    expect(signalHeld(4303, fake.created, false)).toBe(false);
    expect(fake.taskkill).toEqual([["/PID", "4303"]]);
  });

  it("a child that has exited, by exit code or by signal, is not held and gets no signal, also before its exit event has run", async () => {
    const a = await held(4304);
    a.exitCode = 0;
    expect(isHeld(4304)).toBe(false);
    expect(signalHeld(4304, fake.created, true)).toBe(false);
    expect(signalHeld(4304, fake.created, false)).toBe(false);
    const b = await held(4305);
    b.signalCode = "SIGKILL";
    expect(isHeld(4305)).toBe(false);
    expect(signalHeld(4305, fake.created, true)).toBe(false);
    expect(a.kill).not.toHaveBeenCalled();
    expect(b.kill).not.toHaveBeenCalled();
    expect(fake.taskkill).toEqual([]);
  });

  it("a held child with another creation time, or none, gets no signal", async () => {
    const child = await held(4306);
    expect(signalHeld(4306, fake.created + 1, true)).toBe(false);
    expect(signalHeld(4306, fake.created - 1, false)).toBe(false);
    expect(signalHeld(4306, undefined as unknown as number, true)).toBe(false);
    expect(signalHeld(4306, NaN, false)).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(fake.taskkill).toEqual([]);
  });

  it("a held child spawned without an identity has no creation time and gets no signal", async () => {
    const { EventEmitter } = await import("node:events");
    const child = Object.assign(new EventEmitter(), { pid: 4307, exitCode: null, signalCode: null, kill: vi.fn(() => true), unref: vi.fn() });
    fake.child = child as unknown as typeof fake.child;
    expect(spawnDetached("x.exe", [], tmpdir())).toBe(4307);
    expect(isHeld(4307)).toBe(true);
    expect(signalHeld(4307, fake.created, true)).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("the entry goes when the child exits, and an exit of an earlier child at a reused PID does not drop the later one", async () => {
    const first = await held(4308);
    first.exitCode = 0;
    const second = await held(4308);
    first.emit("exit", 0, null);
    expect(isHeld(4308)).toBe(true);
    second.exitCode = 0;
    second.emit("exit", 0, null);
    expect(isHeld(4308)).toBe(false);
  });
});
