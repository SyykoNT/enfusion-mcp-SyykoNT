import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INSTANCE_FILE,
  OWNER,
  RecordPathRefused,
  classify,
  createdOf,
  confirmStarted,
  endEntry,
  entryGone,
  signalPlanned,
  readInstance,
  recordOrReport,
  startedNote,
  pidInstanceFile,
  isOwned,
  workbenchOwnership,
  planStop,
  leftAloneLine,
  notEndedLine,
  scan,
  writeInstance,
  writeJsonReplacing,
  type Entry,
  type Instance,
} from "../../src/utils/instances.js";
import type { ProcInfo } from "../../src/utils/process.js";

const MINE = vi.hoisted(() => 1_761_880_000_000);
const owners = vi.hoisted(() => new Map<number, number | undefined>());
const rowPids = vi.hoisted(() => new Map<number, unknown>());
const cmds = vi.hoisted(() => new Map<number, string>());
const held = vi.hoisted(() => ({ map: new Map<number, number | undefined>(), signals: [] as unknown[][], sends: true, sleeps: 0, onRead: undefined as undefined | (() => void), onSleep: undefined as undefined | (() => void) }));
vi.mock("../../src/utils/process.js", async (orig) => {
  const mocks = {
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  sleep: async () => held.onSleep?.(),
  processInfo: (pid: number) => {
    held.onRead?.();
    return owners.get(pid) === undefined ? undefined : { pid: (rowPids.get(pid) ?? pid) as number, ppid: 1, cmd: cmds.get(pid) ?? "node.exe", created: owners.get(pid)! };
  },
  isHeld: (pid: number, created?: number) => held.map.has(pid) && (created === undefined || held.map.get(pid) === created),
  signalHeld: (pid: number, created: number, force: boolean) => {
    held.signals.push([pid, created, force]);
    if (!held.map.has(pid) || held.map.get(pid) !== created || !held.sends) return false;
    if (force) held.map.delete(pid);
    return true;
  },
  };
  return mocks;
});
const fixedHex = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:crypto", async (orig) => {
  const actual = await orig<typeof import("node:crypto")>();
  const randomBytes = ((n: number) => (fixedHex.value ? Buffer.from(fixedHex.value, "hex") : actual.randomBytes(n))) as typeof actual.randomBytes;
  return { ...actual, randomBytes, default: { ...actual, randomBytes } };
});
const ends = vi.hoisted(() => ({ takes: true, taskkill: [] as string[][] }));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  const execFileSync = ((cmd: string, args: string[]) => {
    if (cmd !== "taskkill") throw new Error(`unexpected ${cmd}`);
    ends.taskkill.push(args);
    if (ends.takes) owners.delete(Number(args[1]));
  }) as unknown as typeof actual.execFileSync;
  return { ...actual, execFileSync, default: { ...actual, execFileSync } };
});
const rmFails = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const rmSync = ((path: string, opts?: unknown) => {
    if (rmFails.on && String(path).endsWith(".tmp")) throw Object.assign(new Error("EBUSY: cleanup"), { code: "EBUSY" });
    return (actual.rmSync as (p: string, o?: unknown) => void)(path, opts);
  }) as typeof actual.rmSync;
  return { ...actual, rmSync, default: { ...actual, rmSync } };
});
const killError = (code?: string) => Object.assign(new Error("kill"), code ? { code } : {});
const sent = vi.hoisted(() => [] as [number, string | number | undefined][]);
vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
  if (signal !== 0) sent.push([pid, signal]);
  if (!owners.has(pid)) throw killError("ESRCH");
  if (signal === "SIGKILL" && ends.takes) owners.delete(pid);
  return true;
});
const TEMP = "aabbccddeeff";

const T = 1_761_890_000_000;
const AFTER_OWNER = OWNER.startedAt + 1000;
const proc = (pid: number, cmd = "", created = T): ProcInfo => ({ pid, ppid: 1, cmd, created });
const inst = (pid: number, over: Partial<Instance> = {}): Instance => ({
  kind: "server", name: "default", pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: T, created: T, exe: "x.exe", ...over,
});

describe("classify", () => {
  it("own: this MCP started it and the PID still matches", () => {
    expect(classify(inst(10), proc(10))).toBe("own");
  });

  it("stale: the PID was reused (creation time far from startedAt)", () => {
    expect(classify(inst(10), proc(10, "", T + 60_000))).toBe("stale");
  });

  it("stale: a missing, string or NaN startedAt never reads as own", () => {
    for (const startedAt of [undefined, String(T), NaN]) {
      expect(classify(inst(10, { startedAt: startedAt as unknown as number }), proc(10))).toBe("stale");
    }
  });

  it("orphan: the owner MCP is gone, or its PID now belongs to a newer process", () => {
    const other = { ownerPid: 999_999, ownerStartedAt: T - 1000 };
    expect(classify(inst(10, other), proc(10), undefined)).toBe("orphan");
    expect(classify(inst(10, other), proc(10), T + 3_600_000)).toBe("orphan");
  });

  it("foreign: another live MCP, or no instance file at all", () => {
    expect(classify(inst(10, { ownerPid: 999_999, ownerStartedAt: T - 1000 }), proc(10), T - 1200)).toBe("foreign");
    expect(classify(undefined, proc(10))).toBe("foreign");
  });
});

describe("classify and soundRecord: the exact creation time", () => {
  const MCP = { ownerPid: 999_999, ownerStartedAt: T - 1000 };
  it.each([["5 s after", 5000], ["1 ms after", 1], ["1 ms before", -1], ["an hour after", 3_600_000]])("a process created %s the record's creation time is stale, own and orphan records alike", (_what, delta) => {
    expect(classify(inst(10), proc(10, "", T + delta))).toBe("stale");
    expect(classify(inst(10, MCP), proc(10, "", T + delta), undefined)).toBe("stale");
  });

  it("a record whose startedAt is within 10 s of the process but whose created is not the process's reads stale (the old window is gone)", () => {
    expect(classify(inst(10, { startedAt: T + 2000 }), proc(10, "", T + 5000))).toBe("stale");
  });

  it("the exact creation time reads own, or orphan when the owner ended", () => {
    expect(classify(inst(10), proc(10))).toBe("own");
    expect(classify(inst(10, MCP), proc(10), undefined)).toBe("orphan");
  });

  it.each([["missing", undefined], ["a string", String(T)], ["NaN", NaN]])("a record whose created is %s never reads own", (_what, created) => {
    expect(classify(inst(10, { created: created as unknown as number }), proc(10))).toBe("stale");
  });

  it.each([["missing", undefined], ["a string", String(T)], ["zero", 0], ["negative", -T], ["fractional", T + 0.5], ["NaN", NaN]])("scan flags a client or server record with created %s as stale and incomplete, however well the process fits", (_what, created) => {
    for (const kind of ["client", "server"] as const) {
      const root = mkdtempSync(join(tmpdir(), "emcp-cr-"));
      writeFileSync(pidInstanceFile(root, 10), JSON.stringify(inst(10, { kind, startedAt: AFTER_OWNER, created: created as unknown as number })));
      const [e] = scan([proc(10, "", AFTER_OWNER)], { clientRoot: root, kind });
      expect([e.cls, e.incomplete]).toEqual(["stale", true]);
    }
  });
});

describe("writeInstance", () => {
  it("a file already at the temporary name is left unchanged when the exclusive create fails with EEXIST", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-wi-"));
    const file = join(dir, "rec.json");
    const tmp = `${file}.aabbccddeeff.tmp`;
    writeFileSync(tmp, "not this call's file");
    fixedHex.value = "aabbccddeeff";
    try {
      expect(() => writeInstance(file, inst(1))).toThrow(/EEXIST/);
    } finally {
      fixedHex.value = undefined;
    }
    expect(readFileSync(tmp, "utf-8")).toBe("not this call's file");
    expect(readdirSync(dir)).toEqual(["rec.json.aabbccddeeff.tmp"]);
  });

  it("writes the record and leaves no temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-wi-"));
    const file = join(dir, "rec.json");
    writeInstance(file, inst(2));
    expect(JSON.parse(readFileSync(file, "utf-8"))).toMatchObject({ pid: 2 });
    expect(readdirSync(dir)).toEqual(["rec.json"]);
  });
});

describe("writeJsonReplacing", () => {
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-wj-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it("(a) a hard link to the file made before the write keeps its bytes: the write replaces the entry", () => {
    const dir = scratch();
    const file = join(dir, "run.json");
    const other = join(dir, "other-name.json");
    writeFileSync(file, '{"old":true}');
    linkSync(file, other);
    writeJsonReplacing(file, { fresh: 1 }, { what: "run.json" });
    expect(readFileSync(other, "utf-8")).toBe('{"old":true}');
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ fresh: 1 });
    expect(readdirSync(dir).sort()).toEqual(["other-name.json", "run.json"]);
  });

  it("(c) keepTimes gives the new file the modified time of the one it replaces; without it the time is new", () => {
    const dir = scratch();
    const file = join(dir, "run.json");
    writeFileSync(file, "{}");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(file, old, old);
    writeJsonReplacing(file, { n: 1 }, { keepTimes: true });
    expect(Math.round(statSync(file).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
    writeJsonReplacing(file, { n: 2 });
    expect(statSync(file).mtimeMs).toBeGreaterThan(old.getTime() + 3_000_000);
  });

  it("keepTimes on a file that does not exist is an update with nothing to update: refused, nothing is created, and without keepTimes the file is made", () => {
    const dir = scratch();
    const file = join(dir, "run.json");
    expect(() => writeJsonReplacing(file, { n: 1 }, { what: "run.json", keepTimes: true })).toThrow(`run.json is missing (${file}), so it is not recreated`);
    expect(() => writeJsonReplacing(file, { n: 1 }, { keepTimes: true })).toThrow(RecordPathRefused);
    expect(readdirSync(dir)).toEqual([]);
    writeJsonReplacing(file, { n: 1 });
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ n: 1 });
  });

  it("a file link at the path is refused with the name given: its target keeps its bytes and time", (ctx) => {
    const dir = scratch();
    const target = join(dir, "target.json");
    writeFileSync(target, "SENTINEL");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(target, old, old);
    const file = join(dir, "run.json");
    try {
      symlinkSync(target, file, "file");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`file links cannot be created by this account (${code})`);
      throw e;
    }
    expect(() => writeJsonReplacing(file, { n: 1 }, { what: "run.json" })).toThrow(RecordPathRefused);
    expect(() => writeJsonReplacing(file, { n: 1 }, { what: "run.json" })).toThrow(`${file} is a junction or symbolic link, so no run.json is written there`);
    expect(readFileSync(target, "utf-8")).toBe("SENTINEL");
    expect(Math.round(statSync(target).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
    rmSync(file, { force: true });
  });
});

describe("writeInstance: links", () => {
  const noLinks = (code: string) => ["EPERM", "EACCES"].includes(code);
  function rig() {
    const base = mkdtempSync(join(tmpdir(), "emcp-wl-"));
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const link = (ctx: { skip: (why: string) => void }, target: string, at: string, type: "file" | "dir" | "junction") => {
      try {
        symlinkSync(target, at, type);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        if (noLinks(code)) return ctx.skip(`${type} links cannot be created by this account (${code})`);
        throw e;
      }
      onTestFinished(() => {
        if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(at, { force: true });
      });
    };
    return { base, outside, link };
  }

  for (const where of ["the record folder", "a folder above it, with the folders below it missing"] as const) it(`Q2b: a link at ${where} refuses the write: nothing is created in its target`, (ctx) => {
    const { base, outside, link } = rig();
    const at = join(base, "via");
    link(ctx, outside, at, "junction");
    const file = where === "the record folder" ? join(at, INSTANCE_FILE) : join(at, "sub", "deep", INSTANCE_FILE);
    expect(() => writeInstance(file, inst(5))).toThrow(RecordPathRefused);
    expect(() => writeInstance(file, inst(5))).toThrow(`${at} is a junction or symbolic link`);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
  });

  for (const [what, type, exists] of [
    ["a dangling file link", "file", false],
    ["a file link to an existing file", "file", true],
    ["a folder junction", "junction", true],
  ] as const) it(`Q3: ${what} at the exact temporary name is never followed: nothing is created in its target and the write is refused`, (ctx) => {
    const { base, outside, link } = rig();
    const folder = join(base, "rec");
    mkdirSync(folder);
    const file = join(folder, "rec.json");
    const at = `${file}.${TEMP}.tmp`;
    const target = type === "junction" ? outside : join(outside, exists ? "keep.txt" : "created.txt");
    link(ctx, target, at, type);
    fixedHex.value = TEMP;
    onTestFinished(() => void (fixedHex.value = undefined));
    expect(() => writeInstance(file, inst(6))).toThrow(/EEXIST/);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    expect(readFileSync(join(outside, "keep.txt"), "utf-8")).toBe("keep");
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(readlinkSync(at).replace(/[\\/]+$/, "")).toBe(target);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(folder)).toEqual([`rec.json.${TEMP}.tmp`]);
  });
});

describe("confirmStarted, startedNote and recordOrReport", () => {
  const PID = 4100;
  const CHILD = 4101;
  const CREATED = AFTER_OWNER + 500;
  const start = (over: Partial<Instance> = {}) => inst(PID, { startedAt: CREATED, ...over });
  function tree(created = CREATED) {
    owners.set(PID, created);
    owners.set(CHILD, created);
    cmds.set(PID, "x.exe -client 127.0.0.1");
    ends.takes = true;
    ends.taskkill = [];
    onTestFinished(() => {
      owners.delete(PID);
      owners.delete(CHILD);
      cmds.delete(PID);
    });
  }
  const nothingEnded = () => {
    expect(ends.taskkill).toEqual([]);
    expect(owners.has(PID)).toBe(true);
    expect(owners.has(CHILD)).toBe(true);
  };

  it("X1: the exact creation time read at the spawn is confirmed, and nothing is ended", () => {
    tree();
    expect(confirmStarted(start(), CREATED)).toBe(true);
    nothingEnded();
  });

  it.each([
    ["X2: 1 s after", 1000],
    ["X3: 1 ms after", 1],
    ["1 ms before", -1],
    ["a minute after", 60_000],
  ])("%s the recorded creation time is another process: not confirmed", (_what, delta) => {
    tree(CREATED + delta);
    expect(confirmStarted(start(), CREATED)).toBe(false);
    nothingEnded();
  });

  it.each([["undefined", undefined], ["NaN", NaN], ["a string", "1" as unknown as number]])("X4: a creation time that is %s is not confirmed", (_what, created) => {
    tree();
    expect(confirmStarted(start(), created)).toBe(false);
    nothingEnded();
  });

  const unconfirmed = `The process could not be confirmed as the one this call started, and it was not ended (PID ${PID}).`;
  const unconfirmedNoRecord = `${unconfirmed} Check that the process at that PID is the one you started before you end it by hand.`;

  it("startedNote words the three cases and ends nothing: recorded, not recorded, not confirmed", () => {
    tree();
    expect(startedNote(start(), CREATED, true, "game stop")).toBe(`The process was not ended (PID ${PID}). End it with \`game stop\`.`);
    expect(startedNote(start(), CREATED, false, "game stop")).toBe(`The process was not ended (PID ${PID}). It has no launch record, so it must be ended by hand.`);
    expect(startedNote(start(), undefined, true, "game stop")).toBe(unconfirmed);
    expect(startedNote(start(), undefined, false, "game stop")).toBe(unconfirmedNoRecord);
    nothingEnded();
  });

  it("X4: recordOrReport with no creation time names the failure and the PID, and ends nothing", () => {
    tree();
    const dir = mkdtempSync(join(tmpdir(), "emcp-wr-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "d");
    mkdirSync(file);
    expect(recordOrReport(file, start(), undefined)).toBe(`${file} is not a regular file, so no launch record is written there. ${unconfirmedNoRecord}`);
    nothingEnded();
  });

  it("the same PID and creation time with a command line that names another exe is not confirmed", () => {
    tree();
    cmds.set(PID, "C:\\Windows\\notepad.exe C:\\a.txt");
    expect(confirmStarted(start(), CREATED)).toBe(false);
    nothingEnded();
  });

  it("a quoted path with spaces that matches is confirmed, in any letter case on Windows", () => {
    tree();
    const exe = join(tmpdir(), "Arma Reforger", "ArmaReforgerSteam.exe");
    cmds.set(PID, `"${exe}" -client 127.0.0.1`);
    expect(confirmStarted(start({ exe }), CREATED)).toBe(true);
    if (process.platform === "win32") {
      cmds.set(PID, `"${exe.toUpperCase()}" -client`);
      expect(confirmStarted(start({ exe }), CREATED)).toBe(true);
    }
    nothingEnded();
  });

  it.each([["empty", ""], ["blank", "   "], ["an unclosed quote", '"'], ["an empty quote", '"" -x']])("a command line that is %s is not confirmed", (_what, cmd) => {
    tree();
    cmds.set(PID, cmd);
    expect(confirmStarted(start(), CREATED)).toBe(false);
    nothingEnded();
  });

  it("a PID that no longer runs, or whose read names another PID, is not confirmed", () => {
    tree();
    owners.delete(PID);
    expect(confirmStarted(start(), CREATED)).toBe(false);
    owners.set(PID, CREATED);
    rowPids.set(PID, CHILD);
    onTestFinished(() => void rowPids.delete(PID));
    expect(confirmStarted(start(), CREATED)).toBe(false);
    expect(ends.taskkill).toEqual([]);
  });

  it.each([
    ["no kind", { kind: undefined }],
    ["a workbench kind", { kind: "workbench" }],
    ["an owner that is the process itself", { ownerPid: PID }],
    ["an owner that started after the process", { ownerStartedAt: CREATED + 1000 }],
    ["another MCP as owner", { ownerPid: 999_999, ownerStartedAt: CREATED - 1000 }],
    ["no start time", { startedAt: undefined }],
  ] as const)("a record with %s is not confirmed", (_what, over) => {
    tree();
    expect(confirmStarted(start(over as Partial<Instance>), CREATED)).toBe(false);
    nothingEnded();
  });

  for (const [what, type, exists] of [
    ["a dangling file link", "file", false],
    ["a live file link", "file", true],
    ["a live folder junction", "junction", true],
  ] as const) it(`G2: recordOrReport with ${what} at the exact temporary name does not end the process and leaves the link and its target unchanged`, (ctx) => {
    const base = mkdtempSync(join(tmpdir(), "emcp-wr-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    const file = join(base, "rec.json");
    const at = `${file}.${TEMP}.tmp`;
    const target = type === "junction" ? outside : join(outside, exists ? "keep.txt" : "created.txt");
    try {
      symlinkSync(target, at, type);
    } catch (e) {
      if (["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) return ctx.skip(`${type} links cannot be created by this account`);
      throw e;
    }
    onTestFinished(() => {
      if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(at, { force: true });
    });
    tree();
    fixedHex.value = TEMP;
    onTestFinished(() => void (fixedHex.value = undefined));
    const why = recordOrReport(file, start(), CREATED);
    expect(why).toMatch(new RegExp(`^the launch record could not be written \\(EEXIST.*\\)\\. The process was not ended \\(PID ${PID}\\)\\. It has no launch record, so it must be ended by hand\\.$`));
    nothingEnded();
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(readlinkSync(at).replace(/[\\/]+$/, "")).toBe(target);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    expect(readFileSync(join(outside, "keep.txt"), "utf-8")).toBe("keep");
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(base).sort()).toEqual(["outside", `rec.json.${TEMP}.tmp`]);
  });

  it("recordOrReport: a failed removal of the temporary folder after the rename leaves the record and the normal reply", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-wr-"));
    onTestFinished(() => void (rmFails.on = false));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    tree();
    const file = join(dir, "rec.json");
    rmFails.on = true;
    expect(recordOrReport(file, start(), CREATED)).toBeUndefined();
    rmFails.on = false;
    expect(readInstance(file)?.pid).toBe(PID);
    nothingEnded();
  });

  it("recordOrReport: a recorded process gets no text and is not ended", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-wr-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    tree();
    expect(recordOrReport(join(dir, "rec.json"), start(), CREATED)).toBeUndefined();
    nothingEnded();
  });
});

describe("scan", () => {
  it("finds server files through -profile and treats a server without one as foreign", () => {
    const profile = mkdtempSync(join(tmpdir(), "emcp-srv-"));
    writeInstance(join(profile, INSTANCE_FILE), inst(10, { profileDir: profile, startedAt: AFTER_OWNER, created: AFTER_OWNER }));
    const entries = scan([proc(10, `x.exe -profile "${profile}"`, AFTER_OWNER), proc(11, "x.exe -profile C:\\elsewhere"), proc(12, "x.exe")], {
      ownerCreated: () => undefined,
    });
    expect(entries.map((e) => e.cls)).toEqual(["own", "foreign", "foreign"]);
  });

  it("finds client files by PID; the user's own game (no file) is foreign", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
    writeInstance(pidInstanceFile(root, 20), inst(20, { kind: "client", startedAt: AFTER_OWNER, created: AFTER_OWNER }));
    const entries = scan([proc(20, "ArmaReforgerSteamDiag.exe -client 127.0.0.1", AFTER_OWNER), proc(21, "ArmaReforgerSteam.exe")], { clientRoot: root });
    expect(entries.map((e) => e.cls)).toEqual(["own", "foreign"]);
  });

  it("P2: a record of this MCP that fails the shape rules is stale and incomplete, not own; a sound one is own", () => {
    const entry = (r: unknown) => {
      const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
      writeFileSync(pidInstanceFile(root, 20), JSON.stringify(r));
      const e = scan([proc(20, "", AFTER_OWNER)], { clientRoot: root, kind: "client" })[0];
      return [e.cls, e.incomplete];
    };
    const mine = (over: Partial<Instance> = {}) => inst(20, { kind: "client", startedAt: AFTER_OWNER, created: AFTER_OWNER, ...over });
    expect(entry(mine())).toEqual(["own", undefined]);
    for (const r of [mine({ kind: undefined }), mine({ kind: "server" }), mine({ pid: 21 }), mine({ startedAt: undefined }), mine({ created: undefined }), mine({ created: "1" as unknown as number }), mine({ created: 0 })]) {
      expect(entry(r)).toEqual(["stale", true]);
    }
  });

  it("looks up each other owner once", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
    const other = { kind: "client" as const, ownerPid: 999_999, ownerStartedAt: T - 1000 };
    writeInstance(pidInstanceFile(root, 30), inst(30, other));
    writeInstance(pidInstanceFile(root, 31), inst(31, other));
    let lookups = 0;
    const entries = scan([proc(30), proc(31)], { clientRoot: root, ownerCreated: () => (lookups++, T - 1200) });
    expect(entries.map((e) => e.cls)).toEqual(["foreign", "foreign"]);
    expect(lookups).toBe(1);
  });
});
describe("scan: an orphan needs a sound record and proof that its owner ended", () => {
  const record = (over: Partial<Instance> = {}) => inst(40, { kind: "client", ownerPid: 999_999, ownerStartedAt: T - 60_000, ...over });
  const scanOne = (r: unknown, kind?: Instance["kind"]) => {
    const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
    writeFileSync(pidInstanceFile(root, 40), JSON.stringify(r));
    return scan([proc(40)], { clientRoot: root, kind })[0].cls;
  };

  it("adopts a sound record whose owner no longer runs (no process row)", () => {
    expect(scanOne(record(), "client")).toBe("orphan");
  });

  it("reads a record of another kind, or one that fails a shape rule, as stale", () => {
    expect(scanOne(record({ kind: "server" }), "client")).toBe("stale");
    expect(scanOne(record(), "server")).toBe("stale");
    expect(scanOne(record({ kind: undefined }))).toBe("stale");
    expect(scanOne(record({ ownerPid: 40 }), "client")).toBe("stale");
    expect(scanOne(record({ ownerStartedAt: T + 1 }), "client")).toBe("stale");
    expect(scanOne(record({ ownerPid: 0 }), "client")).not.toBe("orphan");
  });

  it("T4: an incomplete or contradicting record is stale and flagged incomplete, whatever the owner lookup says; a sound record of a reused PID is stale without the flag", () => {
    const entry = (r: unknown, created = T) => {
      const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
      writeFileSync(pidInstanceFile(root, 40), JSON.stringify(r));
      return scan([proc(40, "", created)], { clientRoot: root, kind: "client" })[0];
    };
    for (const r of [record({ ownerPid: undefined }), record({ ownerPid: "999999" as unknown as number }), record({ ownerStartedAt: undefined }), record({ kind: undefined }), record({ pid: 41 }), record({ ownerPid: 40 })]) {
      const e = entry(r);
      expect([e.cls, e.incomplete]).toEqual(["stale", true]);
    }
    const reused = entry(record(), T + 3_600_000);
    expect([reused.cls, reused.incomplete]).toEqual(["stale", undefined]);
    const sound = entry(record());
    expect([sound.cls, sound.incomplete]).toEqual(["orphan", undefined]);
  });

  it("T4: planStop instance=<name> says incomplete launch record for such an entry, and not found for a reused PID", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-cli-"));
    writeFileSync(pidInstanceFile(root, 40), JSON.stringify(record({ ownerPid: undefined })));
    const bad = scan([proc(40)], { clientRoot: root, kind: "client" });
    expect(planStop(bad, { instance: "default", roots: [root], netApiPort: 5777 }).error).toBe('Instance "default" has an incomplete launch record, so it is not stopped.');
    writeFileSync(pidInstanceFile(root, 40), JSON.stringify(record()));
    const reused = scan([proc(40, "", T + 3_600_000)], { clientRoot: root, kind: "client" });
    expect(planStop(reused, { instance: "default", roots: [root], netApiPort: 5777 }).error).toBe('Instance "default" not found.');
  });

  it("The owner is read from the process list only: a row says it runs and when it started, no row says it ended, an unreadable row is not proof, and no signal of any kind reaches the owner PID", () => {
    const kill = vi.mocked(process.kill);
    kill.mockClear();
    const seen = (created: number | undefined, row?: unknown) => {
      owners.set(999_999, created);
      if (row !== undefined) rowPids.set(999_999, row);
      try {
        return scanOne(record(), "client");
      } finally {
        owners.delete(999_999);
        rowPids.delete(999_999);
      }
    };
    expect(seen(T - 120_000)).toBe("foreign");
    expect(seen(T)).toBe("orphan");
    expect(seen(NaN)).toBe("foreign");
    expect(seen(T, 80)).toBe("foreign");
    expect(scanOne(record({ ownerPid: 2 ** 53 }), "client")).not.toBe("orphan");
    expect(kill.mock.calls.filter(([p]) => p === 999_999 || p === 2 ** 53)).toEqual([]);
  });
});

describe("Workbench ownership record", () => {
  const root = mkdtempSync(join(tmpdir(), "emcp-wb-"));
  const ENDED = { ownerPid: 999_996, ownerStartedAt: T - 1000, ownerCreated: T - 900 };
  const record = (over: Record<string, unknown> = {}, pid = 70) =>
    writeInstance(pidInstanceFile(root, pid), { ...inst(pid, { kind: "workbench", port: 5775, created: T + 7, ownerCreated: MINE }), ...over } as Instance);
  const live = (pid = 70, created = T + 7) => proc(pid, "wb.exe", created);
  const listening = (...rows: [pid: unknown, port?: unknown, address?: string][]) =>
    JSON.stringify(rows.map(([OwningProcess, LocalPort = 5775, LocalAddress = "0.0.0.0"]) => ({ LocalAddress, LocalPort, OwningProcess })));
  const LISTEN = listening([70]);
  const ask = (deps: Parameters<typeof workbenchOwnership>[1] = {}) =>
    workbenchOwnership(5775, { platform: "win32", root, listeners: async () => LISTEN, proc: async () => live(), ...deps });
  const both = async (owned: boolean, p = live()) => {
    expect(isOwned(70, root, p)).toBe(owned);
    expect(await ask({ proc: async () => p })).toMatchObject({ state: owned ? "owned" : "foreign", pid: 70 });
  };
  beforeEach(() => {
    owners.clear();
    rowPids.clear();
    owners.set(process.pid, MINE);
  });

  it("owned: a Workbench this MCP spawned", async () => {
    record();
    await both(true);
  });

  it("owned after an MCP restart: the owner has ended", async () => {
    record(ENDED);
    await both(true);
  });

  it.each([1, -1, 60_000, -60_000])("owned: the owner PID was reused, its creation time off by %i ms", async (off) => {
    record(ENDED);
    owners.set(ENDED.ownerPid, ENDED.ownerCreated + off);
    await both(true);
    record({ ownerCreated: MINE + off });
    await both(true);
  });

  it("foreign: another MCP that is still running, or an owner PID that runs but cannot be read", async () => {
    record(ENDED);
    owners.set(ENDED.ownerPid, ENDED.ownerCreated);
    await both(false);
    owners.set(ENDED.ownerPid, undefined);
    await both(false);
  });

  it.each(["EPERM", "EIO", "UNKNOWN", undefined])("foreign: the owner signal check fails with %s, even with a later creation time", async (code) => {
    record(ENDED);
    owners.set(ENDED.ownerPid, ENDED.ownerCreated + 3_600_000);
    const fail = () => {
      throw killError(code);
    };
    vi.mocked(process.kill).mockImplementationOnce(fail).mockImplementationOnce(fail);
    await both(false);
  });

  it.each([80, String(ENDED.ownerPid)])("foreign: the owner read returns PID %j with another creation time", async (row) => {
    record(ENDED);
    owners.set(ENDED.ownerPid, ENDED.ownerCreated + 60_000);
    rowPids.set(ENDED.ownerPid, row);
    await both(false);
  });

  it.each(["10000", NaN, null, undefined])("foreign: a live owner whose creation time reads %j", async (created) => {
    record(ENDED);
    owners.set(ENDED.ownerPid, created as unknown as number);
    await both(false);
  });

  it.each([undefined, null, String(MINE), NaN])("foreign: record ownerCreated is %j, even when the owner has ended", async (ownerCreated) => {
    record({ ...ENDED, ownerCreated });
    await both(false);
    expect((await ask()).why).toContain('"ownerCreated"');
    record({ ownerCreated });
    await both(false);
  });

  it.each([2 ** 53, 2 ** 32, 0, -1, 1.5])("foreign: PID %d, even when the record, the process and the question agree", async (pid) => {
    record({}, pid);
    expect(isOwned(pid, root, live(pid))).toBe(false);
  });

  it.each([1.5, 2 ** 32, 2 ** 53, 0, -1])("no creation time from a read of PID %d, even when the row names it", (pid) => {
    expect(createdOf(proc(pid), pid)).toBeUndefined();
  });

  it.each([2 ** 32, 2 ** 40, 0, -1, 1.5])("foreign: record ownerPid %d is damaged", async (ownerPid) => {
    record({ ...ENDED, ownerPid });
    await both(false);
    expect((await ask()).why).toContain('"ownerPid"');
  });

  it("foreign: no record (a Workbench started outside the tool)", async () => {
    expect(isOwned(71, root, live(71))).toBe(false);
    expect(await ask({ listeners: async () => listening([71]), proc: async () => live(71) })).toMatchObject({ state: "foreign", pid: 71 });
  });

  it.each(["", "{", "null", "5", '"x"', "[]"])("foreign: record file holds %j", async (text) => {
    writeFileSync(pidInstanceFile(root, 70), text);
    await both(false);
  });

  it.each([undefined, "server", "client", "Workbench", 5])("foreign: record kind is %j", async (kind) => {
    record({ kind });
    await both(false);
    expect((await ask()).why).toContain('"kind"');
  });

  it.each(["0.0.0.0", "127.0.0.1", "127.0.0.2", "192.168.1.20", "::", "::1"])("foreign: another PID also listens on %s, in both row orders", async (local) => {
    record();
    for (const out of [listening([70], [80, 5775, local]), listening([80, 5775, local], [70])]) {
      const r = await ask({ listeners: async () => out });
      expect(r).toMatchObject({ state: "foreign", listeners: "several", why: expect.stringContaining("ambiguous") });
      expect(r.pid).toBeUndefined();
    }
  });

  it("owned: several listener rows of one PID, IPv4 and IPv6", async () => {
    record();
    const out = listening(...["0.0.0.0", "127.0.0.1", "::", "::1"].map((a): [number, number, string] => [70, 5775, a]));
    expect(await ask({ listeners: async () => out })).toMatchObject({ state: "owned", pid: 70 });
  });

  it("owned: an IPv6-only listener, and one row that PowerShell writes as a bare object", async () => {
    record();
    for (const out of [listening([70, 5775, "::"]), '{"LocalAddress":"::1","LocalPort":5775,"OwningProcess":70}']) {
      expect(await ask({ listeners: async () => out })).toMatchObject({ state: "owned", pid: 70 });
    }
  });

  it.each(["", "  \r\n", "{", "TCP 0.0.0.0:5775", "5", '"x"', "null", "true", "[]"])("foreign: the listener read gives %j", async (out) => {
    record();
    expect(await ask({ listeners: async () => out })).toEqual({ state: "foreign", listeners: "unread", why: "the listener read failed" });
  });

  it("foreign: the listener read rejects", async () => {
    record();
    expect(await ask({ listeners: () => Promise.reject(new Error("timed out")) })).toEqual({ state: "foreign", listeners: "unread", why: "the listener read failed" });
  });

  it.each([
    ...[0, -1, 1.5, 2 ** 32, 2 ** 53, "70", null].map((pid) => ({ LocalPort: 5775, OwningProcess: pid })),
    { LocalPort: 5775 },
    ...["5775", 0, 65536, 5775.5, null].map((port) => ({ LocalPort: port, OwningProcess: 70 })),
    { OwningProcess: 70 },
    {},
    null,
    5,
  ])("foreign: a bad listener row %j beside a good one, in both orders", async (bad) => {
    record();
    const good = { LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 70 };
    for (const rows of [[good, bad], [bad, good]]) {
      const r = await ask({ listeners: async () => JSON.stringify(rows) });
      expect(r).toEqual({ state: "foreign", listeners: "unread", why: `the listener read has a bad row: ${JSON.stringify(bad)}` });
    }
  });

  it("a row of another port with an unreadable PID does not matter", async () => {
    record();
    expect(await ask({ listeners: async () => listening([0, 135], [70]) })).toMatchObject({ state: "owned", pid: 70 });
  });

  it("reads the process once, for the listening PID", async () => {
    record();
    const proc = vi.fn(async () => live());
    expect(await ask({ proc })).toMatchObject({ state: "owned", proc: live() });
    expect(proc.mock.calls).toEqual([[70]]);
  });

  it.each([0, 65536, 1.5])("foreign: %s is not a port, even when the record and a row name it", async (port) => {
    record({ port });
    expect(await workbenchOwnership(port, { platform: "win32", root, listeners: async () => listening([70, port]), proc: async () => live() }))
      .toEqual({ state: "foreign", why: `${port} is not a port` });
  });

  it.each([1, -1, 60_000, NaN])("foreign: reused PID, process start time off by %s ms", async (off) => {
    record();
    await both(false, live(70, T + 7 + off));
  });

  it.each([
    ["created", undefined], ["created", String(T + 7)], ["created", NaN], ["created", null],
    ["pid", "70"], ["pid", 71], ["pid", undefined],
    ["startedAt", undefined], ["startedAt", String(T)],
    ["ownerPid", undefined], ["ownerPid", "999996"], ["ownerPid", 0],
    ["ownerStartedAt", undefined], ["ownerStartedAt", String(T)],
    ["exe", undefined], ["exe", 5],
  ])("foreign: record field %s is %j", async (field, value) => {
    record({ ...ENDED, [field]: value });
    await both(false);
    expect((await ask()).why).toContain(`"${field}"`);
  });

  it("foreign: the live process read has another PID, or the process cannot be read", async () => {
    record();
    expect(isOwned(70, root, live(71))).toBe(false);
    expect(await ask({ proc: async () => undefined })).toMatchObject({ state: "foreign", pid: 70 });
  });

  it.each([undefined, 5776, "5775"])("foreign by port: the record says port %j", async (port) => {
    record({ port });
    expect(await ask()).toMatchObject({ state: "foreign", pid: 70, why: "the launch record is not for port 5775" });
  });

  describe("a named owner (the watcher's MCP)", () => {
    const theirs = () => {
      record({ ownerPid: 10, ownerCreated: 1000 });
      owners.set(10, 1000);
    };

    it("owned: the record was written by exactly that owner", async () => {
      theirs();
      expect(await ask({ owner: { pid: 10, created: 1000 } })).toMatchObject({ state: "owned", pid: 70 });
    });

    it.each([
      undefined,
      { pid: 10, created: 1001 },
      { pid: 11, created: 1000 },
      { pid: 10, created: NaN },
      { pid: 10, created: "1000" },
    ])("foreign: the owner runs and the named owner is %j", async (owner) => {
      theirs();
      expect(await ask({ owner: owner as { pid: number; created: number } })).toMatchObject({ state: "foreign", pid: 70 });
    });

    it.each([{ pid: 10, created: NaN }, { pid: 10.5, created: 1000 }, { pid: "10", created: 1000 }])("an owner %j is ignored: this process stays this MCP", async (owner) => {
      record();
      expect(await ask({ owner: owner as { pid: number; created: number } })).toMatchObject({ state: "owned", pid: 70 });
    });
  });

  it("none only when the listener read works and shows no listener", async () => {
    record();
    expect(await ask({ listeners: async () => listening([4, 135]) })).toEqual({ state: "none", why: "nothing listens on port 5775" });
    expect(await ask({ platform: "linux" })).toMatchObject({ state: "foreign" });
  });
});

describe("planStop", () => {
  const root = join(tmpdir(), "emcp-roots");
  const PORT = 5775;
  const base = { roots: [root], netApiPort: PORT };
  const own = { proc: proc(1), cls: "own" as const, inst: inst(1), file: join(root, "a", INSTANCE_FILE) };
  const foreign = { proc: proc(2), cls: "foreign" as const };
  const otherMcp = { proc: proc(3), cls: "foreign" as const, inst: inst(3, { name: "pbr50", ownerPid: 18820 }), file: join(tmpdir(), "x", INSTANCE_FILE) };
  const orphan = (pid: number, name: string, netApiPort?: unknown, dir = root) =>
    ({ proc: proc(pid), cls: "orphan" as const, inst: inst(pid, { name, netApiPort: netApiPort as number }), file: join(dir, name, INSTANCE_FILE) });
  const orphanInRoot = orphan(4, "old", PORT);
  const orphanOutside = orphan(5, "far", PORT, join(tmpdir(), "far-root"));

  it("stops nothing when no own instance runs", () => {
    expect(planStop([foreign, otherMcp], base).stop).toEqual([]);
  });

  it("stops own instances and leaves foreign ones alone", () => {
    expect(planStop([own, foreign, otherMcp], base).stop).toEqual([own]);
  });

  it("refuses a named instance owned by another live MCP", () => {
    const r = planStop([own, otherMcp], { ...base, instance: "pbr50" });
    expect(r.stop).toEqual([]);
    expect(r.error).toContain("another session (MCP pid 18820)");
  });

  it("L1, L8: names an orphan of this lane with or without adoptOrphans, only under the MCP's own roots, and never lists one to stop", () => {
    expect(planStop([orphanInRoot, orphanOutside], base)).toMatchObject({ stop: [], orphans: [orphanInRoot] });
    expect(planStop([orphanInRoot, orphanOutside], { ...base, adoptOrphans: false })).toMatchObject({ stop: [], orphans: [orphanInRoot] });
    expect(planStop([orphanInRoot, orphanOutside], { ...base, adoptOrphans: true })).toMatchObject({ stop: [], orphans: [orphanInRoot] });
    expect(planStop([orphan(18, "w3", 5777), orphan(19, "none")], base)).toMatchObject({ orphans: [] });
    expect(planStop([orphanInRoot], { ...base, instance: "old" }).error).toContain("adoptOrphans=true");
  });

  it("L8: own entries stop with or without the field, whatever port they name", () => {
    const noField = { ...own, inst: inst(6) };
    const elsewhere = { ...own, inst: inst(7, { netApiPort: 5777 }) };
    expect(planStop([own, noField, elsewhere], base).stop).toEqual([own, noField, elsewhere]);
  });

  it("L2: an orphan whose record names another lane is not stopped and is named as another lane", () => {
    const other = orphan(11, "w3", 5777);
    const r = planStop([other, orphanInRoot], { ...base, adoptOrphans: true });
    expect(r.stop).toEqual([]);
    expect(r.orphans).toEqual([orphanInRoot]);
    expect(r.otherLane).toEqual([other]);
    expect(r.noLane).toEqual([]);
  });

  it("L3, L4: an orphan with no port, or one that is not a safe integer, is not stopped and is named as no lane", () => {
    const bad = [orphan(12, "none"), orphan(13, "str", "5775"), orphan(14, "frac", 5775.5), orphan(15, "null", null), orphan(16, "nan", NaN)];
    const r = planStop([...bad, orphanInRoot], { ...base, adoptOrphans: true });
    expect(r.stop).toEqual([]);
    expect(r.orphans).toEqual([orphanInRoot]);
    expect(r.noLane).toEqual(bad);
    expect(r.otherLane).toEqual([]);
  });

  it("L2: orphans outside the roots, and every orphan without adoptOrphans, are not listed as left alone", () => {
    const far = orphan(17, "w3far", 5777, join(tmpdir(), "far-root"));
    expect(planStop([far, orphan(18, "w3", 5777)], { ...base, adoptOrphans: true }).otherLane.map((e) => e.proc.pid)).toEqual([18]);
    expect(planStop([orphan(18, "w3", 5777)], base)).toMatchObject({ stop: [], otherLane: [], noLane: [] });
  });

  it("L5: a named orphan of another lane is refused with or without adoptOrphans, and never gets the adoptOrphans hint", () => {
    const other = orphan(11, "w3", 5777);
    for (const adoptOrphans of [false, true]) {
      const r = planStop([other], { ...base, instance: "w3", adoptOrphans });
      expect(r.stop).toEqual([]);
      expect(r.error).toBe('Instance "w3" was started on another lane (NET API port 5777). Not stopped.');
    }
  });

  it("L6: a named orphan with no valid port is refused with the no-lane text", () => {
    for (const [name, port] of [["none", undefined], ["str", "5775"], ["frac", 5775.5]] as const) {
      const r = planStop([orphan(12, name, port)], { ...base, instance: name, adoptOrphans: true });
      expect(r.stop).toEqual([]);
      expect(r.error).toBe(`Instance "${name}" has no lane in its launch record (written before lane scoping). Not stopped.`);
    }
  });

  it("L7: a named orphan of this lane is named with adoptOrphans, never put in stop, and gets the hint without", () => {
    expect(planStop([orphanInRoot], { ...base, instance: "old", adoptOrphans: true })).toMatchObject({ stop: [], orphans: [orphanInRoot] });
    const r = planStop([orphanInRoot], { ...base, instance: "old" });
    expect(r).toMatchObject({ stop: [], orphans: [] });
    expect(r.error).toContain("Stop never ends it; pass adoptOrphans=true to have it named, and end it by hand.");
  });

  it("notEndedLine names each orphan with its PID, to be ended by hand; nothing for none", () => {
    expect(notEndedLine([], (e) => `pid ${e.proc.pid}`)).toBe("");
    expect(notEndedLine([orphanInRoot, orphan(6, "b", PORT)], (e) => `pid ${e.proc.pid}`)).toBe("\nNot ended (a process of an ended MCP session): pid 4, pid 6. End it by hand.");
  });

  it("names the orphans left alone in one reply line, only the parts that apply", () => {
    expect(leftAloneLine({ otherLane: [], noLane: [] })).toBe("");
    expect(leftAloneLine({ otherLane: [orphan(11, "a", 1), orphan(12, "b", 1)], noLane: [orphan(13, "c")] })).toBe(
      "\nLeft alone (adoptOrphans): orphan(s) from another lane (pid 11, 12); orphan(s) with no lane in the record (pid 13)."
    );
    expect(leftAloneLine({ otherLane: [], noLane: [orphan(13, "c")] })).toBe("\nLeft alone (adoptOrphans): orphan(s) with no lane in the record (pid 13).");
  });
});

describe("signalPlanned, entryGone and endEntry: the re-read right before each signal", () => {
  const PID = 5200;
  const C = AFTER_OWNER + 700;
  const EXE = join(tmpdir(), "Arma Reforger", "ArmaReforgerSteamDiag.exe");
  const ORPHAN = { ownerPid: 999_999, ownerStartedAt: T - 1000 };
  function plan(cls: "own" | "orphan", over: Partial<Instance> = {}, opts: { held?: boolean; alive?: boolean } = {}): Entry {
    const dir = mkdtempSync(join(tmpdir(), "emcp-sp-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const record = inst(PID, { kind: "client", startedAt: C, created: C, exe: EXE, port: 2521, profileDir: join(dir, "p"), netApiPort: 5777, ...(cls === "orphan" ? ORPHAN : {}), ...over });
    const file = join(dir, "rec.json");
    writeInstance(file, record);
    if (opts.alive !== false) {
      owners.set(PID, C);
      cmds.set(PID, `"${EXE}" -client 127.0.0.1`);
    }
    if (cls === "own" && opts.held !== false) held.map.set(PID, C);
    return { proc: proc(PID, "", C), cls, inst: readInstance(file), file };
  }
  beforeEach(() => {
    owners.delete(PID);
    cmds.delete(PID);
    held.map.clear();
    held.signals = [];
    held.sends = true;
    held.onRead = undefined;
    held.onSleep = undefined;
    sent.length = 0;
    ends.takes = true;
    ends.taskkill = [];
  });
  const nothingSent = () => {
    expect(held.signals).toEqual([]);
    expect(sent).toEqual([]);
    expect(ends.taskkill).toEqual([]);
  };

  it("I1: an own entry is signalled through its handle with the record's creation time, forced or as a close request, and the record is not touched", () => {
    for (const force of [true, false]) {
      held.map.clear();
      const e = plan("own");
      const before = readFileSync(e.file!);
      expect(signalPlanned(e, force)).toBe("sent");
      expect(held.signals.at(-1)).toEqual([PID, C, force]);
      expect(readFileSync(e.file!).equals(before)).toBe(true);
    }
    expect(sent).toEqual([]);
    expect(ends.taskkill).toEqual([]);
  });

  it("I2, I3: an own entry whose child has exited gets no signal, whether the PID is free or another process holds it now", () => {
    for (const alive of [false, true]) {
      owners.delete(PID);
      const e = plan("own", {}, { held: false, alive });
      if (alive) owners.set(PID, C + 5000);
      expect(signalPlanned(e, true)).toBe("exited");
      expect(signalPlanned(e, false)).toBe("exited");
    }
    expect(sent).toEqual([]);
    expect(ends.taskkill).toEqual([]);
  });

  it("I18: a held child whose signal is not sent is 'not sent', never 'sent'", () => {
    const e = plan("own");
    held.sends = false;
    expect(signalPlanned(e, true)).toBe("not sent");
    expect(signalPlanned(e, false)).toBe("not sent");
  });

  it.each([
    ["another pid", { pid: PID + 1 }],
    ["another created", { created: C + 1 }],
    ["another startedAt", { startedAt: C + 1 }],
    ["another profileDir", { profileDir: "C:\\other" }],
    ["another port", { port: 2522 }],
    ["another netApiPort", { netApiPort: 5775 }],
    ["another name", { name: "other" }],
    ["a key more", { gproj: "x" }],
    ["a key less", { port: undefined }],
  ] as const)("I7: a record at the path that now has %s: nothing is signalled and the record is left as it is", (_what, change) => {
    for (const cls of ["own"] as const) {
      const e = plan(cls);
      writeFileSync(e.file!, JSON.stringify({ ...e.inst, ...change }));
      const rewritten = readFileSync(e.file!);
      expect(signalPlanned(e, true)).toBe("changed");
      expect(readFileSync(e.file!).equals(rewritten)).toBe(true);
    }
    nothingSent();
  });

  it("I7: two records that differ only in `profile` (another value, or none): nothing is signalled, so a profile compare is made without naming the key", () => {
    for (const cls of ["own"] as const) {
      for (const profile of ["b", undefined]) {
        const e = plan(cls, { profile: "a" } as Partial<Instance>);
        writeFileSync(e.file!, JSON.stringify({ ...e.inst, profile }));
        expect(signalPlanned(e, true)).toBe("changed");
      }
    }
    nothingSent();
  });

  it.each([["removed", () => null], ["unreadable", () => "{"], ["not an object", () => "5"], ["null", () => "null"]])("I7: a record that is %s: nothing is signalled", (_what, content) => {
    for (const cls of ["own"] as const) {
      const e = plan(cls);
      const text = content();
      if (text === null) rmSync(e.file!);
      else writeFileSync(e.file!, text);
      expect(signalPlanned(e, true)).toBe("changed");
    }
    nothingSent();
  });

  it("an own entry's signal never goes to the PID: no kill, no taskkill, force or not", () => {
    for (const force of [true, false]) signalPlanned(plan("own"), force);
    expect(sent).toEqual([]);
    expect(ends.taskkill).toEqual([]);
  });

  it("entryGone: an own entry is gone when its child is no longer held, whoever holds its PID now", () => {
    const own = plan("own");
    expect(entryGone(own)).toBe(false);
    held.map.delete(PID);
    expect(entryGone(own)).toBe(true);
    held.map.set(PID, C + 1);
    expect(entryGone(own)).toBe(true);
  });

  it("endEntry: a signal that was sent and a process that is gone is stopped; still there after the wait is running", async () => {
    expect(await endEntry(plan("own"), true)).toBe("stopped");
    expect(await endEntry(plan("own"), false)).toBe("running");
  });

  it("I18: a signal that was not sent is never 'stopped': gone by the end of the wait reads exited, still there reads running, and a child already gone gets no wait", async () => {
    held.sends = false;
    expect(await endEntry(plan("own"), true)).toBe("running");
    held.onSleep = () => void held.map.delete(PID);
    expect(await endEntry(plan("own"), true)).toBe("exited");
    held.onSleep = () => void (held.sleeps += 1);
    held.sleeps = 0;
    expect(await endEntry(plan("own", {}, { held: false }), true)).toBe("exited");
    expect(held.sleeps).toBe(0);
  });

  it("endEntry passes 'changed' through without waiting or signalling", async () => {
    const e = plan("own");
    writeFileSync(e.file!, JSON.stringify({ ...e.inst, port: 1 }));
    expect(await endEntry(e, true)).toBe("changed");
    nothingSent();
  });
});
