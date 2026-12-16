import { describe, it, expect, afterEach, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync, type PathLike } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { scriptsProbe, walkScripts } from "../../src/workbench/script-freshness.js";
import { CANT, FOLDER, MARK, OWNER_CREATED, PID, RUN, START1, START2, TOOK, harness, listening, type Harness, type HarnessOptions, type Reply } from "./reload-harness.js";

const beforeListing = vi.hoisted(() => ({ run: undefined as undefined | ((path: unknown) => void) }));
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  const readdir = (path: PathLike, options: { withFileTypes: true }) => {
    beforeListing.run?.(path);
    return fs.readdir(path, options);
  };
  return { ...fs, readdir };
});

afterEach(() => {
  beforeListing.run = undefined;
  vi.restoreAllMocks();
});

const at = (h: number, m: number, s: number, ms = 0, day = 29) => new Date(2026, 10, day, h, m, s, ms).getTime();
const MARKED = at(14, 45, 1, 389);
const STARTUP = "14:42:22.073   PROFILING    : Compiling Game scripts took: 1000.000000 ms";
const COMPILE_A = at(14, 42, 21, 73);
const COMPILE_RELOAD = at(14, 45, 4, 345) - 2506.9513;
const E = 2_000;

const pad = (n: number) => String(n).padStart(2, "0");
const fmt = (t: number, utc = false) => {
  const d = new Date(t);
  const [y, mo, da, h, mi, s] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    : [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
  return `${y}-${pad(mo + 1)}-${pad(da)} ${pad(h)}:${pad(mi)}:${pad(s)}`;
};

interface Setup {
  before?: string[];
  header?: number;
  utcShift?: number;
  files?: Record<string, number>;
  opts?: HarnessOptions;
}

function setup(o: Setup = {}) {
  const h = harness(o.opts);
  const header = o.header ?? at(14, 42, 14);
  const head = ["----------------------------------------------", `Log C:\\logs\\console.log started at ${fmt(header)} (${fmt(header + (o.utcShift ?? 0), true)} UTC)`];
  writeFileSync(h.logOf(FOLDER), [...head, ...(o.before ?? [STARTUP])].map((l) => `${l}\r\n`).join(""));

  const addon = mkdtempSync(join(tmpdir(), "emcp-fresh-"));
  mkdirSync(join(addon, "Scripts", "Game"), { recursive: true });
  const times = new Map<string, number>();
  const add = (name: string, time: number) => {
    writeFileSync(join(addon, "Scripts", "Game", name), "x");
    times.set(name, time);
  };
  for (const [name, time] of Object.entries(o.files ?? { "New.c": MARKED })) add(name, time);
  const env = { wall: MARKED, cmd: `x.exe -gproj "${join(addon, "addon.gproj")}"`, onStat: undefined as undefined | (() => void) };
  vi.spyOn(Date, "now").mockImplementation(() => env.wall);
  const stat = vi.spyOn(scriptsProbe, "stat").mockImplementation(async (p) => {
    env.onStat?.();
    return { mtimeMs: times.get(basename(p))!, birthtimeMs: 0 };
  });
  h.client.ownerProbe.proc = async (pid) => ({ pid, ppid: 1, cmd: env.cmd, created: h.state.created });
  return { h, env, addon, add, stat, plain: () => h.play(false) };
}

const body = (r: Reply) => r.content[0].text;
const listed = (name: string) => `Scripts/Game/${name}`;
const near = (name: string) => `${listed(name)} (edited within 2.000 s of the compile, may be included)`;
const lines = (r: Reply) => body(r).split("\n");
const NOT = "Script freshness not checked: ";
const FAILED = "Script freshness: the last script compile failed";

async function playsWith(s: { h: Harness; plain: () => Promise<Reply> }, line: string) {
  const r = await s.plain();
  expect(r.isError).toBeUndefined();
  expect(s.h.count("play")).toBe(1);
  expect(body(r)).toContain(line);
  return r;
}

describe("W1: plain Play sends one marker; without a trusted log or owner it says not checked and plays", () => {
  it("marker not found", async () => {
    const s = setup({ opts: { markerIn: [] } });
    await playsWith(s, `${NOT}the request marker was not found in one log`);
    expect(s.h.count("marker")).toBe(1);
    expect(s.h.count("ReloadScripts")).toBe(0);
  });

  it("a shared log (another Workbench created in the folder's second)", async () => {
    const s = setup();
    s.h.state.processes = async () => [{ pid: PID, created: OWNER_CREATED }, { pid: 77, created: OWNER_CREATED + 700 }];
    await playsWith(s, `${NOT}the log may be shared with Workbench PID 77`);
  });

  it("an unknown owner", async () => {
    const s = setup();
    s.h.state.listeners = listening(1, 2);
    await playsWith(s, `${NOT}Workbench owner unknown`);
  });

  it("an owner that changed during the walk", async () => {
    const s = setup();
    s.env.onStat = () => (s.h.state.listeners = listening(99));
    const r = await playsWith(s, `${NOT}the Workbench process check gave "changed"`);
    expect(body(r)).not.toContain(listed("New.c"));
    expect(s.h.count("marker")).toBe(1);
  });

  it("a -gproj that changed during the walk", async () => {
    const s = setup();
    s.env.onStat = () => (s.env.cmd = `x.exe -gproj "${join(s.addon, "other.gproj")}"`);
    await playsWith(s, `${NOT}the Workbench on the port changed during the check`);
  });

  it.each(["bare", "payload", "refused"] as const)("a marker answered %s", async (marker) => {
    const s = setup({ opts: { marker } });
    const r = await playsWith(s, NOT);
    expect(body(r)).not.toContain(listed("New.c"));
  });
});

describe("W2: anchor and calibration", () => {
  const rolled = [STARTUP.replace("14:42:22.073", "23:59:55.000"), "00:00:05.000 DEFAULT      : after midnight"];

  it("a header before midnight with records across it is a valid session", async () => {
    const compile = at(23, 59, 55, 0, 28) - 1_000;
    const s = setup({ header: at(23, 59, 50, 0, 28), before: rolled, files: { "Late.c": compile + 3_000, "Old.c": compile - 3_000 } });
    const r = await playsWith(s, listed("Late.c"));
    expect(body(r)).not.toContain(listed("Old.c"));
    expect(body(r)).toContain(`Play runs the scripts compiled at ${fmt(compile)}`);
  });

  it("a silent day (no rollover to see) is not checked", async () => {
    await playsWith(setup({ header: at(14, 42, 14, 0, 28) }), `${NOT}the log times do not match this PC's clock`);
  });

  it("a header written at another UTC offset is not checked", async () => {
    await playsWith(setup({ utcShift: 3_600_000 }), `${NOT}the local UTC offset differs from the log header's`);
  });

  it("a marker answered before it was written is not checked", async () => {
    const s = setup();
    s.h.state.onMarker = () => (s.env.wall = MARKED - 100);
    await playsWith(s, `${NOT}this PC's clock went back during the marker call`);
  });

  it("a record clock going back between the compile and the marker is not checked", async () => {
    const s = setup({ before: [STARTUP, "14:44:00.000 DEFAULT : forward", "14:43:00.000 DEFAULT : back"] });
    await playsWith(s, `${NOT}the log clock goes back between the compile and the request marker`);
  });

  it("a step back before the compile does not matter", async () => {
    const s = setup({ before: ["14:43:00.000 DEFAULT : x", "14:42:20.000 DEFAULT : y", STARTUP] });
    await playsWith(s, listed("New.c"));
  });

  it("accepts a shift inside the calibration window (no visible step) and refuses one outside it", async () => {
    const inside = setup();
    inside.env.wall = MARKED + 900;
    await playsWith(inside, listed("New.c"));
    vi.restoreAllMocks();
    const outside = setup();
    outside.env.wall = MARKED + 1_100;
    await playsWith(outside, `${NOT}the log times do not match this PC's clock`);
  });

  it("takes Ts and Ta from the marker call, not from when the line became visible", async () => {
    const s = setup({ opts: { markerIn: [] }, files: { "After.c": COMPILE_A + E + 500 } });
    let sleeps = 0;
    const sleep = s.h.client.reloadProbe.sleep;
    s.h.client.reloadProbe.sleep = async (ms) => {
      s.env.wall += ms;
      if (++sleeps === 8) s.h.append([MARK(s.h.state.markerName)]);
      await sleep(ms);
    };
    const r = await playsWith(s, listed("After.c"));
    expect(sleeps).toBe(8);
    expect(body(r)).not.toContain("may be included");
  });

  it("reload:true: a step back between the marker and the took is not checked, and Play stands", async () => {
    const s = setup();
    s.h.at(1_000, () => (s.h.append([START1, START2, "14:45:04.000 DEFAULT : a", "14:45:03.000 DEFAULT : b", TOOK]), s.h.ok()));
    const r = await s.h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain(`${NOT}the log clock goes back between`);
    expect(s.h.count("play")).toBe(1);
  });

  it("reload:true: a step back between run A's and run B's took is not checked", async () => {
    const s = setup();
    s.h.at(1_000, () => (s.h.append([...RUN, "14:45:03.000 DEFAULT : back", START1, TOOK.replace("04.345", "06.000")]), s.h.ok()));
    const r = await s.h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain(`${NOT}the log clock goes back between`);
    expect(body(r)).toContain("Reload started after this request: finished");
  });
});

describe("W3: which compile", () => {
  const damaged = "14:43:00.000 junk Can't compile";
  const good = [START1, START2, TOOK].map((l) => l.replace(/^14:45:0/, "14:43:3"));

  it("a failed startup (Can't compile before the Compiling took)", async () => {
    const s = setup({ before: [CANT.replace("14:45:03.000", "14:42:20.000"), STARTUP] });
    const r = await playsWith(s, FAILED);
    expect(body(r)).not.toContain(listed("New.c"));
    expect(s.stat).not.toHaveBeenCalled();
  });

  it("a damaged failure line, then a took: the last compile is unknown", async () => {
    await playsWith(setup({ before: [STARTUP, damaged, good[2]] }), `${NOT}last compile unknown`);
  });

  it("the same followed by a clean ok run is listed against that run", async () => {
    const compile = at(14, 43, 34, 345) - 2506.9513;
    const s = setup({ before: [STARTUP, damaged, good[2], ...good], files: { "Between.c": compile - 30_000, "After.c": compile + 30_000 } });
    const r = await playsWith(s, listed("After.c"));
    expect(body(r)).not.toContain(listed("Between.c"));
  });

  it.each([
    ["damage with no close before the marker", [STARTUP, damaged], "log state unknown at the request"],
    ["no compile record", [], "no compile in the log"],
    ["a run open at the marker", [STARTUP, START1], "a reload is running"],
  ])("%s", async (_n, before, why) => {
    await playsWith(setup({ before }), `${NOT}${why}`);
  });

  it("a failed run open at the marker is a failed compile", async () => {
    await playsWith(setup({ before: [STARTUP, START1, CANT] }), FAILED);
  });

  it("plain: a reload finishing after the marker does not replace the compile at the marker", async () => {
    const s = setup({ files: { "Edit.c": COMPILE_A + 60_000 } });
    s.h.state.onMarker = () => s.h.append(RUN);
    await playsWith(s, listed("Edit.c"));
  });

  it("reload:true: an edit after compile A and well before run B is not listed", async () => {
    const s = setup({ files: { "Edit.c": COMPILE_A + 60_000 } });
    s.h.finishes();
    const r = await s.h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).not.toContain(listed("Edit.c"));
    expect(body(r)).not.toContain("Script freshness");
  });

  it("reload:true: run A ok then run B failed says the compile failed, and Play stands", async () => {
    const s = setup();
    s.h.at(1_000, () => (s.h.append([...RUN, START1, CANT.replace("45:03", "45:05"), TOOK.replace("04.345", "06.000")]), s.h.ok()));
    const r = await s.h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain(FAILED);
    expect(s.h.count("play")).toBe(1);
  });

  it("reload:true: a failed run B in a chunk completed after the deadline is not counted", async () => {
    const s = setup({ files: { "Edit.c": COMPILE_RELOAD + 30_000 } });
    const { h } = s;
    let boundary = Infinity;
    h.state.processes = async () => {
      h.append(RUN);
      boundary = readFileSync(h.logOf(FOLDER)).length;
      h.append([START1, CANT, TOOK]);
      return [];
    };
    const probe = await open(h.logOf(FOLDER), "r");
    const proto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const read = proto.read as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(proto, "read").mockImplementation(function (this: FileHandle, buf: unknown, off: unknown, len: unknown, pos: unknown) {
      const size = (pos as number) < boundary ? Math.min(len as number, boundary - (pos as number)) : (len as number);
      return read.call(this, buf, off, size, pos).then(async (r) => {
        if (h.state.tw === undefined) return r;
        h.state.clock = h.state.tw + 300_000 + ((pos as number) < boundary ? 0 : 1);
        h.ok();
        await new Promise((done) => setImmediate(done));
        return r;
      });
    } as never);
    const r = await h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain("Reload started after this request: finished");
    expect(body(r)).toContain(listed("Edit.c"));
    expect(body(r)).not.toContain("compile failed");
  });
});

describe("W4: error bound and listing", () => {
  it("lists by compileStart and e", async () => {
    const s = setup({
      files: {
        "AtLow.c": COMPILE_A - E,
        "JustAbove.c": COMPILE_A - E + 1,
        "Half.c": COMPILE_A + E / 2,
        "AtHigh.c": COMPILE_A + E,
        "Above.c": COMPILE_A + E + 1,
      },
    });
    const r = await s.plain();
    expect(lines(r)).toContain(near("JustAbove.c"));
    expect(lines(r)).toContain(near("Half.c"));
    expect(lines(r)).toContain(near("AtHigh.c"));
    expect(lines(r)).toContain(listed("Above.c"));
    expect(body(r)).not.toContain("AtLow.c");
  });

  it("e includes the marker round trip", async () => {
    const s = setup({ files: { "Slow.c": COMPILE_A + E + 1 } });
    s.env.wall = MARKED - 500;
    s.h.state.onMarker = () => (s.env.wall = MARKED);
    const r = await s.plain();
    expect(body(r)).toContain(`${listed("Slow.c")} (edited within 2.500 s of the compile, may be included)`);
  });
});

describe("W5: the script walk", () => {
  it("does not follow a junction under Scripts and names it", async () => {
    const s = setup();
    const elsewhere = mkdtempSync(join(tmpdir(), "emcp-linked-"));
    writeFileSync(join(elsewhere, "Hidden.c"), "x");
    symlinkSync(elsewhere, join(s.addon, "Scripts", "Linked"), "junction");
    const r = await playsWith(s, "Links under Scripts that were not checked:\nScripts/Linked");
    expect(body(r)).toContain(listed("New.c"));
    expect(body(r)).not.toContain("Hidden.c");
  });

  it("a linked Scripts root is not checked", async () => {
    const s = setup();
    const addon = mkdtempSync(join(tmpdir(), "emcp-linkroot-"));
    symlinkSync(join(s.addon, "Scripts"), join(addon, "Scripts"), "junction");
    s.env.cmd = `x.exe -gproj "${join(addon, "addon.gproj")}"`;
    await playsWith(s, `${NOT}the Scripts folder is a link`);
  });

  it.each(["ENOENT", "EACCES"])("a stat failing with %s is not checked", async (code) => {
    const s = setup({ files: { "A.c": MARKED, "B.c": MARKED } });
    s.stat.mockImplementation(async (p) => {
      if (basename(p) === "B.c") throw Object.assign(new Error(`${code} ${dirname(p)}`), { code });
      return { mtimeMs: MARKED, birthtimeMs: 0 };
    });
    const r = await playsWith(s, `${NOT}could not read the scripts (${code})`);
    expect(body(r)).not.toContain(listed("A.c"));
    expect(body(r)).not.toContain(s.addon);
  });

  it("non-finite file times are not checked", async () => {
    const s = setup({ files: { "A.c": NaN } });
    await playsWith(s, `${NOT}could not read the scripts (no file time)`);
  });

  it("no Scripts folder, and no absolute -gproj", async () => {
    const empty = mkdtempSync(join(tmpdir(), "emcp-noscripts-"));
    const s = setup();
    s.env.cmd = `x.exe -gproj "${join(empty, "addon.gproj")}"`;
    await playsWith(s, `${NOT}no Scripts folder`);
    expect(await walkScripts("addon.gproj")).toEqual({ unchecked: "the Workbench has no absolute -gproj" });
    expect(await walkScripts(undefined)).toEqual({ unchecked: "the Workbench has no absolute -gproj" });
  });
});

describe("W6: the reply", () => {
  it("lists an edited existing script and a newly added one (old mtime, new birth time) in one call, and not an unchanged one", async () => {
    const s = setup({ files: { "Edited.c": 0, "Added.c": 0, "Same.c": 0 } });
    s.stat.mockImplementation(async (p) => {
      const old = COMPILE_A - 60_000;
      const name = basename(p);
      return { mtimeMs: name === "Edited.c" ? COMPILE_A + 60_000 : old, birthtimeMs: name === "Added.c" ? COMPILE_A + 60_000 : old };
    });
    const r = await playsWith(s, "**Scripts changed since the last compile:**");
    expect(lines(r)).toContain(listed("Edited.c"));
    expect(lines(r)).toContain(listed("Added.c"));
    expect(body(r)).not.toContain("Same.c");
    expect(body(r)).toContain(`Play runs the scripts compiled at ${fmt(COMPILE_A)}.`);
  });

  it("shows 10 of 12 newer files", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${String(i).padStart(2, "0")}.c`, MARKED]));
    const r = await setup({ files }).plain();
    expect(lines(r).filter((l) => l.startsWith("Scripts/Game/F"))).toHaveLength(10);
    expect(lines(r)).toContain("and 2 more");
    expect(body(r)).not.toContain("F10.c");
  });

  it("says nothing when no file is newer", async () => {
    const r = await setup({ files: { "Old.c": COMPILE_A - 60_000, "Notes.txt": MARKED } }).plain();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain("**Play Mode Started**\n\nWorkbench is now compiling");
    expect(body(r)).not.toMatch(/Script freshness|Scripts changed/);
  });
});

describe("W7: reload:true", () => {
  it("checks after row 9 with the reload's one marker", async () => {
    const s = setup({ files: { "Edit.c": COMPILE_RELOAD + 30_000 } });
    s.h.finishes();
    const r = await s.h.play();
    expect(r.isError).toBeUndefined();
    expect(body(r)).toContain(listed("Edit.c"));
    expect(s.h.count("marker")).toBe(1);
    expect(s.h.sent.slice(-3)).toEqual(["worldInfo", "play", "EMCP_WB_GetState"]);
  });

  it("a world switch during the walk still gives no Play", async () => {
    const s = setup({ files: { "Edit.c": COMPILE_RELOAD + 30_000 } });
    s.h.finishes();
    s.env.onStat = () => (s.h.state.world = { ...s.h.state.world, worldPath: "$Test:Worlds/Other.ent" });
    const r = await s.h.play();
    expect(body(r)).toContain("Play was not started: the open world is not the one checked before the reload.");
    expect(s.stat).toHaveBeenCalled();
    expect(s.h.count("play")).toBe(0);
  });
});

describe("W8: the description", () => {
  it("names the freshness line, the marker for plain Play and the two limits", () => {
    const d = harness().descriptions.wb_play;
    for (const part of [
      "Script freshness not checked: <reason>",
      "Play runs the scripts compiled at <local time>",
      "Without reload: true it sends one marker call of its own",
      "a clock shift that leaves no visible step",
      "exited before the request can make the check compare against its compile",
    ]) expect(d).toContain(part);
  });
});

async function handles(path: string) {
  const probe = await open(path, "r");
  const proto = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  return proto;
}

describe("V1: plain Play reads the mode and the world again right before Play", () => {
  it.each([
    ["a switch to another writable world", (h: Harness) => (h.state.world = { ...h.state.world, worldPath: "$Test:Worlds/Other.ent" }), "the open world is not the one checked before."],
    ["a mode change", (h: Harness) => (h.state.mode = "game"), "Cannot start play mode"],
  ])("%s during the walk gives no Play", async (_n, change, why) => {
    const s = setup();
    s.env.onStat = () => void change(s.h);
    const r = await s.plain();
    expect(r.isError).toBe(true);
    expect(body(r)).toContain(`Play was not started: ${why}`);
    expect(s.stat).toHaveBeenCalled();
    expect(s.h.count("play")).toBe(0);
  });

  it("the description says so for every Play", () => {
    expect(harness().descriptions.wb_play).toContain("Right before Play it reads the mode and the world again, with reload: true also the Workbench process");
  });
});

describe("V2: plain Play keeps the compile at the marker", () => {
  const damaged = '14:45:01.500 junk Can\'t compile "Game" script module!';

  it.each([
    ["a damaged failure line", [damaged]],
    ["a failed reload", [START1, CANT, TOOK]],
  ])("%s after the marker does not override it", async (_n, after) => {
    const s = setup({ files: { "Edit.c": COMPILE_A + 60_000 } });
    s.h.state.onMarker = () => s.h.append(after);
    const r = await playsWith(s, listed("Edit.c"));
    expect(body(r)).toContain(`Play runs the scripts compiled at ${fmt(COMPILE_A)}.`);
  });

  it("a log that stops being readable after a damaged line is still not checked", async () => {
    const s = setup();
    s.h.state.onMarker = () => s.h.append([damaged, "14:45:01.600 DEFAULT : x"]);
    const proto = await handles(s.h.logOf(FOLDER));
    const read = proto.read as (...a: unknown[]) => Promise<unknown>;
    s.h.state.processes = async () => {
      let reads = 0;
      vi.spyOn(proto, "read").mockImplementation(function (this: FileHandle, buf: unknown, off: unknown, len: unknown, pos: unknown) {
        return reads++ ? Promise.resolve({ bytesRead: 0, buffer: buf }) : read.call(this, buf, off, (len as number) - 1, pos);
      } as never);
      return [];
    };
    await playsWith(s, `${NOT}log replaced or shortened`);
  });
});

describe("V3: calibration is checked before a failed compile is reported", () => {
  const before = [CANT.replace("14:45:03.000", "14:42:20.000"), STARTUP];

  it("failed startup with Ta before Ts is not checked", async () => {
    const s = setup({ before });
    s.h.state.onMarker = () => (s.env.wall = MARKED - 5);
    const r = await playsWith(s, `${NOT}this PC's clock went back during the marker call`);
    expect(body(r)).not.toContain(FAILED);
  });

  it.each([
    ["the marker outside the window", { header: at(14, 42, 14, 0, 28) }, "the log times do not match this PC's clock"],
    ["another UTC offset", { utcShift: 3_600_000 }, "the local UTC offset differs"],
  ])("failed startup with %s is not checked", async (_n, o, why) => {
    await playsWith(setup({ before, ...o }), `${NOT}${why}`);
  });
});

describe("V4: header calendar fields", () => {
  it("2026-02-29 is rejected, not read as March 1", async () => {
    const march = (h: number, m: number, sec: number, ms = 0) => new Date(2026, 2, 1, h, m, sec, ms).getTime();
    const header = march(14, 42, 14);
    const s = setup({ files: { "New.c": march(14, 45, 1) } });
    const log = readFileSync(s.h.logOf(FOLDER), "utf-8").replace(/started at [^(]+\([^)]+\)/, `started at 2026-02-29 14:42:14 (${fmt(header, true)} UTC)`);
    writeFileSync(s.h.logOf(FOLDER), log);
    s.env.wall = march(14, 45, 1, 389);
    await playsWith(s, `${NOT}the log header could not be read`);
  });
});

describe("V5: the label shows e to the millisecond", () => {
  it.each([
    [40, "2.040"],
    [49, "2.049"],
  ])("a %i ms round trip", async (trip, shown) => {
    const s = setup({ files: { "Edge.c": COMPILE_A + E + trip } });
    s.env.wall = MARKED - trip;
    s.h.state.onMarker = () => (s.env.wall = MARKED);
    const r = await s.plain();
    expect(lines(r)).toContain(`${listed("Edge.c")} (edited within ${shown} s of the compile, may be included)`);
  });
});

describe("V6: unknown owner", () => {
  it("still sends the one marker, claims nothing from its log, and plays", async () => {
    const s = setup();
    s.h.state.listeners = listening(1, 2);
    const r = await playsWith(s, `${NOT}Workbench owner unknown`);
    expect(s.h.count("marker")).toBe(1);
    expect(s.stat).not.toHaveBeenCalled();
    expect(body(r)).not.toContain(listed("New.c"));
  });
});

describe("V7: both file times must be finite", () => {
  it.each([
    [-Infinity, 1_000],
    [1_000, -Infinity],
  ])("mtime %s, birthtime %s", async (mtimeMs, birthtimeMs) => {
    const s = setup();
    s.stat.mockImplementation(async () => ({ mtimeMs, birthtimeMs }));
    await playsWith(s, `${NOT}could not read the scripts (no file time)`);
  });
});

describe("R2: the script walk rechecks identities and directory entries", () => {
  const CHANGED = `${NOT}the Scripts folder changed during the check`;
  const elsewhere = () => mkdtempSync(join(tmpdir(), "emcp-swap-"));

  async function notChecked(s: ReturnType<typeof setup>) {
    const r = await playsWith(s, CHANGED);
    expect(lines(r)).toContain(CHANGED);
    expect(body(r)).not.toContain("Scripts changed since the last compile");
  }

  it.each(["a different regular file", "a link", "nothing"])("B.c replaced by %s while A.c is read", async (replacement) => {
    const s = setup({ files: { "A.c": MARKED, "B.c": MARKED } });
    const b = join(s.addon, "Scripts", "Game", "B.c");
    s.stat.mockImplementation(async (p) => {
      if (basename(p) === "A.c") {
        renameSync(b, join(s.addon, "Moved.c"));
        if (replacement === "a different regular file") writeFileSync(b, "y");
        if (replacement === "a link") symlinkSync(elsewhere(), b, "junction");
      }
      return { mtimeMs: MARKED, birthtimeMs: 0 };
    });
    await notChecked(s);
  });

  it("a new .c appearing in the directory while its files are read", async () => {
    const s = setup();
    s.env.onStat = () => s.add("Added.c", MARKED);
    await notChecked(s);
  });

  it("R3: a folder swapped for a junction at its listing gives no result from the target", async () => {
    const s = setup();
    const game = join(s.addon, "Scripts", "Game");
    let swapped = false;
    beforeListing.run = (p) => {
      if (!swapped && p === game) {
        swapped = true;
        const moved = join(elsewhere(), "Game");
        renameSync(game, moved);
        symlinkSync(moved, game, "junction");
      }
    };
    await notChecked(s);
    expect(swapped).toBe(true);
    expect(s.stat).toHaveBeenCalled();
  });

  it("a folder swapped for a junction after its subtree was walked", async () => {
    const s = setup();
    const root = join(s.addon, "Scripts");
    const first = join(root, "First");
    mkdirSync(first);
    writeFileSync(join(first, "First.c"), "x");
    let visited: string | undefined;
    s.stat.mockImplementation(async (p) => {
      if (!visited) visited = dirname(p);
      else if (dirname(p) !== visited) {
        const moved = join(elsewhere(), basename(visited));
        renameSync(visited, moved);
        symlinkSync(moved, visited, "junction");
      }
      return { mtimeMs: MARKED, birthtimeMs: 0 };
    });
    await notChecked(s);
  });

  it("an unchanged Scripts folder gives the normal result", async () => {
    const r = await playsWith(setup(), listed("New.c"));
    expect(body(r)).not.toContain(NOT);
  });

  it("a folder replaced by a junction between enumeration and its read", async () => {
    const s = setup();
    writeFileSync(join(s.addon, "Scripts", "A.c"), "x");
    const game = join(s.addon, "Scripts", "Game");
    s.stat.mockImplementation(async (p) => {
      if (basename(p) === "A.c") {
        const moved = join(elsewhere(), "Game");
        renameSync(game, moved);
        symlinkSync(moved, game, "junction");
      }
      return { mtimeMs: MARKED, birthtimeMs: 0 };
    });
    await notChecked(s);
  });

  it("a folder replaced by another folder while its files are read", async () => {
    const s = setup();
    const game = join(s.addon, "Scripts", "Game");
    s.stat.mockImplementation(async () => {
      renameSync(game, join(elsewhere(), "Game"));
      mkdirSync(game);
      return { mtimeMs: MARKED, birthtimeMs: 0 };
    });
    await notChecked(s);
  });
});
