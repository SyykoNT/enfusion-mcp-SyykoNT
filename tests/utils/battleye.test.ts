import { describe, it, expect, vi } from "vitest";

const sys = vi.hoisted(() => ({ platform: "win32" }));
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, platform: () => sys.platform };
});
const exec = vi.hoisted(() => ({ fake: undefined as undefined | ((cmd: string, args: string[]) => string) }));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return { ...actual, execFileSync: ((cmd: string, args: string[], o: never) => (exec.fake ? exec.fake(cmd, args) : (actual.execFileSync as Function)(cmd, args, o))) as typeof actual.execFileSync };
});
const { BE_MODULE, beAfter, beBefore, beOff, realProbe } = await import("../../src/utils/battleye.js");
import type { Probe } from "../../src/utils/battleye.js";

const clean: Probe = { services: () => [], processes: () => [], modules: () => ["ntdll.dll"], alive: () => true };

describe("beBefore", () => {
  it("names every BattlEye service and process that is running", () => {
    expect(beBefore(clean)).toBeUndefined();
    expect(beBefore({ ...clean, services: () => ["BEService", "BEService_x64"], processes: () => ["BEService.exe"] })).toBe(
      "BattlEye is running (service BEService, service BEService_x64, process BEService.exe)"
    );
  });

  it("F2: refuses with the reason when the tasklist call behind the process query throws (the real probe)", () => {
    exec.fake = (cmd) => {
      if (cmd === "tasklist") throw new Error("tasklist: access denied");
      return "";
    };
    try {
      expect(beBefore({ ...realProbe, services: () => [] })).toBe("The BattlEye check could not run (tasklist: access denied)");
      exec.fake = () => ['"System","4","Services","0","1 K"', '"BEService_x64.exe","812","Services","0","9 K"'].join("\n");
      expect(beBefore({ ...realProbe, services: () => [] })).toBe("BattlEye is running (process BEService_x64.exe)");
    } finally {
      exec.fake = undefined;
    }
  });

  it("R1: refuses when the tasklist output yields no process rows (empty, or not CSV)", () => {
    const refusal = "The BattlEye check could not run (tasklist gave no process list)";
    try {
      for (const out of ["", "INFO: this is not a process list"]) {
        exec.fake = () => out;
        expect(() => realProbe.processes()).toThrow("tasklist gave no process list");
        expect(beBefore({ ...realProbe, services: () => [] })).toBe(refusal);
      }
      exec.fake = () => '"System","4","Services","0","1 K"';
      expect(beBefore({ ...realProbe, services: () => [] })).toBeUndefined();
    } finally {
      exec.fake = undefined;
    }
  });

  it("refuses with the reason when a query fails, and is not applicable off Windows", () => {
    const broken: Probe = { ...clean, processes: () => { throw new Error("tasklist missing"); } };
    expect(beBefore(broken)).toBe("The BattlEye check could not run (tasklist missing)");
    sys.platform = "linux";
    expect(beBefore(broken)).toBeUndefined();
    expect(beAfter([1], broken)).toEqual({ ok: true, n: 0 });
    expect(beOff(0)).toBe("BattlEye: not checked (Windows only)");
    sys.platform = "win32";
  });
});

describe("beAfter", () => {
  it("matches BEClient and BEServer modules by file name", () => {
    for (const m of ["BEClient_x64.dll", "BEClient.dll", "beserver_x64.dll", "BEServer.dll"]) expect(BE_MODULE.test(m)).toBe(true);
    for (const m of ["BEService.exe", "BELL.dll", "xBEClient.dll", "BEClient_x64.dll.bak", "kernel32.dll"]) expect(BE_MODULE.test(m)).toBe(false);
  });

  it("counts the processes it listed and skips one that is gone", () => {
    const p: Probe = { ...clean, modules: (pid) => (pid === 2 ? undefined : ["ntdll.dll"]), alive: (pid) => pid !== 2 };
    expect(beAfter([1, 2, 3], p)).toEqual({ ok: true, n: 2 });
    expect(beOff(2)).toBe("BattlEye: off (service not running; no BattlEye module in 2 processes)");
    expect(beOff(1)).toBe("BattlEye: off (service not running; no BattlEye module in 1 process)");
  });

  it("F3: a module list that is undefined stops the call when the process is alive, and skips it only when it is gone", () => {
    const p: Probe = { ...clean, modules: () => undefined, alive: () => true };
    expect(beAfter([5], p)).toEqual({ ok: false, why: "could not list the modules of PID 5" });
    expect(beAfter([5], { ...p, alive: () => false })).toEqual({ ok: true, n: 0 });
    expect(beOff(0, "the client was not running")).toBe("BattlEye: not checked (the client was not running at the check)");
  });

  it("fails on the first BattlEye module, and when a list cannot be read", () => {
    const hit: Probe = { ...clean, modules: (pid) => (pid === 7 ? ["ntdll.dll", "BEClient_x64.dll"] : ["ntdll.dll"]) };
    expect(beAfter([5, 7, 9], hit)).toEqual({ ok: false, why: "BattlEye module loaded in PID 7 (BEClient_x64.dll)" });
    const unreadable: Probe = { ...clean, modules: () => { throw new Error("Windows would not list its modules"); } };
    expect(beAfter([5], unreadable)).toEqual({ ok: false, why: "The BattlEye check could not list the modules of PID 5 (Windows would not list its modules)" });
  });

  it("G2: the real module list counts only when it holds ntdll.dll (N/A in any language and an empty field stop the call)", () => {
    try {
      for (const field of ["N/A", "Nicht zutreffend", ""]) {
        exec.fake = () => `"x.exe","5","${field}"`;
        expect(() => realProbe.modules(5)).toThrow("Windows would not list its modules");
        expect(beAfter([5], { ...realProbe, alive: () => true })).toEqual({
          ok: false,
          why: "The BattlEye check could not list the modules of PID 5 (Windows would not list its modules)",
        });
      }
      exec.fake = () => '"x.exe","5","ntdll.dll,KERNEL32.DLL"';
      expect(realProbe.modules(5)).toEqual(["ntdll.dll", "KERNEL32.DLL"]);
      exec.fake = () => '"x.exe","5","NTDLL.DLL"';
      expect(realProbe.modules(5)).toEqual(["NTDLL.DLL"]);
    } finally {
      exec.fake = undefined;
    }
  });
});

describe.skipIf(process.platform !== "win32")("real BattlEye queries (read only)", () => {
  it("run, and report off on a PC without BattlEye", () => {
    expect(Array.isArray(realProbe.services())).toBe(true);
    const mods = realProbe.modules(process.pid);
    expect(mods).toBeDefined();
    expect(mods!.some((m) => /^ntdll\.dll$/i.test(m))).toBe(true);
    expect(realProbe.modules(2 ** 22 - 4)).toBeUndefined();
    const before = beBefore(realProbe);
    const after = beAfter([process.pid], realProbe);
    console.log(`real check: before=${before ?? "clean"} after=${JSON.stringify(after)} line=${beOff(after.ok ? after.n : 0)}`);
    expect(before === undefined || before.startsWith("BattlEye is running")).toBe(true);
    expect(after).toEqual({ ok: true, n: 1 });
  });
});
