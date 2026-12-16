import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { plainLogTree, type Config } from "../../src/config.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerLogWatch } from "../../src/tools/log-watch.js";
import { pidInstanceFile, type Instance, type OwnershipDeps } from "../../src/utils/instances.js";
import { STOCK_WORKBENCH_EXE } from "../../src/utils/workbench-image.js";
import { recordedLogs, stamp } from "../../src/watchdog/wb-watch.js";
import { logLine, ownWorkbenchLog, pinLog } from "../../src/workbench/own-log.js";

const volume = vi.hoisted(() => ({ root: "", path: "" }));
const denied = vi.hoisted(() => ({ file: "" }));
vi.mock("../../src/config.js", async original => {
  const config = await original<typeof import("../../src/config.js")>();
  return { ...config, plainLogTree: process.platform === "win32" ? config.plainLogTree : () => {} };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const mapped = (p: unknown) => typeof p === "string" && volume.root && p.startsWith(volume.path) ? p.replace(volume.path, volume.root) : p;
  return { ...fs, lstatSync: (p: string, opts: object) => fs.lstatSync(mapped(p) as string, opts), openSync: (p: string, flags: string, mode?: number) => fs.openSync(mapped(p) as string, flags, mode),
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === denied.file) throw Object.assign(new Error("read denied"), { code: "EACCES" });
      return fs.readFileSync(...args);
    }
  };
});

describe("Workbench log ownership", () => {
  let root: string, shared: string, config: Config;
  const created = new Date(2026, 11, 1, 10).getTime();
  const row = (pid = 101, t = created) => ({ pid, ppid: 1, cmd: "", exe: STOCK_WORKBENCH_EXE, created: t });
  let live: ReturnType<typeof row>[], listeners: { LocalPort: number; OwningProcess: number }[];
  const owner = { pid: 100, created: created - 50_000 };
  const deps = { recordedLogs: () => undefined, plainLogTree: () => {} };
  const win = process.platform === "win32";
  const links = new Set<string>();
  function makeLink(target: string, path: string, type: "junction" | "file" = "junction") {
    symlinkSync(target, path, type);
    links.add(path);
  }
  function record(pid = 101, t = created, extra: Partial<Instance> = {}) {
    const file = pidInstanceFile(root, pid);
    writeFileSync(file, JSON.stringify({ kind: "workbench", pid, created: t, startedAt: t, ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created, exe: STOCK_WORKBENCH_EXE, port: 5775, ...extra }));
    return file;
  }
  function written(file: string, time: number) {
    utimesSync(file, new Date(time), new Date(time));
  }
  function folder(t = created) {
    const f = join(shared, `logs_${stamp(t)}`);
    mkdirSync(f, { recursive: true });
    writeFileSync(join(f, "console.log"), "foreign sentinel");
    return f;
  }
  const client = (port = 5775, extra: OwnershipDeps = {}) => ({ port, ownership: () => ({
    platform: "win32" as const, profile: config.profile, root, owner,
    listeners: async () => JSON.stringify([...listeners, { LocalPort: 80, OwningProcess: 5 }]),
    proc: async (pid: number) => live.find(p => p.pid === pid), ...extra
  }), reloadProbe: { processes: async () => live, proc: async (pid: number) => {
    const p = live.find(p => p.pid === pid);
    return p ? { state: "alive" as const, created: p.created } : { state: "absent" as const };
  } } });
  const decide = async (c = client(), count = 1) => (await ownWorkbenchLog(c, config, count, deps)).map(logLine);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wb-own-"));
    shared = join(root, "wb", "logs");
    mkdirSync(shared, { recursive: true });
    config = { workbenchHost: "127.0.0.1", projectPath: join(root, "wb", "projects") } as Config;
    live = [row()]; listeners = [{ LocalPort: 5775, OwningProcess: 101 }];
  });
  afterEach(() => {
    denied.file = "";
    for (const path of links) unlinkSync(path);
    links.clear();
    rmSync(root, { recursive: true, force: true });
  });
  it("selects the start rather than the newest folder", async () => {
    record(); const f = folder(); folder(created + 20_000);
    expect(await decide()).toEqual([expect.stringContaining(`${f} (start-time match, shared log root:`)]);
  });
  it("matches an own fieldless launch alongside a mix of dated and older undated records", async () => {
    config.lane = "W4";
    record(101, created, { lane: "W4" });
    const daysAgo = created - 2 * 86400_000;
    for (let i = 0; i < 260; i++) {
      const t = daysAgo - i * 60_000;
      written(record(1000 + i, t, { created: i < 170 ? undefined : t }), t + 500);
    }
    const f = folder();
    expect(await decide()).toEqual([expect.stringContaining(`${f} (start-time match, shared log root:`)]);
  });
  it.each([
    ["missing created", '{"kind":"workbench","pid":102}'],
    ["nonfinite created", '{"kind":"workbench","pid":102,"created":1e999}'],
    ["malformed JSON", "{"],
    ["an unreadable file", undefined],
    ["mismatched filename", JSON.stringify({ kind: "workbench", pid: 103, created: created - 86400_000 })],
  ])("uses the modification time of a record with %s", async (_, text) => {
    record();
    const stampTime = created + 2000, f = folder(stampTime), bad = pidInstanceFile(root, 102);
    writeFileSync(bad, text ?? "{}");
    if (text === undefined) denied.file = bad;
    written(bad, stampTime - 3001);
    expect(await decide()).toEqual([expect.stringContaining(`${f} (start-time match, shared log root:`)]);
    for (const time of [stampTime - 3000, stampTime + 20_000]) {
      written(bad, time);
      expect(await decide()).toEqual([`Workbench log not decided: possible competing starts in undated launch records: ${basename(bad)}. Candidates: ${f}`]);
    }
  });
  it("skips server and client records without dates before checking fields", async () => {
    record();
    const f = folder();
    for (const [pid, kind] of [[102, "server"], [103, "client"]] as const) {
      const file = pidInstanceFile(root, pid);
      writeFileSync(file, JSON.stringify({ kind }));
      written(file, created);
    }
    expect(await decide()).toEqual([expect.stringContaining(f + " (start-time match")]);
  });
  it("still refuses a record link, a hard link and a record under a linked path", async () => {
    record(); folder();
    const old = created - 86400_000;
    const target = join(root, "target");
    mkdirSync(target);
    const file = join(target, "record");
    writeFileSync(file, "{");
    written(file, old);
    const linked = pidInstanceFile(root, 102);
    linkSync(file, linked);
    expect(await decide()).toEqual([expect.stringContaining("unreadable launch record")]);
    rmSync(linked);
    makeLink(target, linked);
    expect(await decide()).toEqual([expect.stringContaining("unreadable launch record")]);
    writeFileSync(pidInstanceFile(target, 102), "{");
    written(pidInstanceFile(target, 102), old);
    expect(await decide(client(5775, { root: linked }))).toEqual([expect.stringContaining("unreadable launch record")]);
  });
  it("matches a hand start only without a profile and without a record", async () => {
    const old = created - 2 * 86400_000;
    written(record(102, old, { created: undefined }), old);
    folder();
    expect(await decide()).toEqual([expect.stringContaining("no launch record; matched")]);
    config.profile = "one";
    expect(await decide()).toEqual([expect.stringContaining("not decided")]);
    delete config.profile;
    writeFileSync(pidInstanceFile(root, 101), "{");
    expect(await decide()).toEqual([expect.stringContaining("malformed")]);
  });
  it("does not use another profile's record", async () => {
    config.profile = "other"; record(); folder();
    expect(await decide()).toEqual([expect.stringContaining("not decided")]);
  });
  it("counts ended starts within three seconds of the folder, not the target", async () => {
    record(); record(102, created + 4000, { port: 5776 }); folder(created + 2000);
    for (const active of [true, false]) {
      if (!active) { listeners = []; live = []; }
      expect(await decide()).toEqual([expect.stringContaining("PIDs 101, 102")]);
    }
  });
  it("reports both live starts and folders instead of reading the foreign line", async () => {
    record(); live.push(row(102, created + 1000)); listeners.push({ LocalPort: 5776, OwningProcess: 102 });
    const fb = folder(created + 1000);
    for (const port of [5775, 5776]) {
      const [why] = await decide(client(port));
      expect(why).toContain("not decided"); expect(why).toContain("101, 102"); expect(why).toContain(fb); expect(why).not.toContain("foreign sentinel");
    }
    const fa = folder(); expect((await decide())[0]).toContain(fa);
  });
  it("separates an ended record from a live run starting or a reused PID", async () => {
    record(); folder(); listeners = [];
    expect(await decide()).toEqual([expect.stringContaining("starting")]);
    live = [row(101, created + 50_000)];
    expect(await decide()).toEqual([expect.stringContaining("finished run, start-time match")]);
  });
  it.each([true, false])("waits for the starting listener (becomes ready: %s)", async ready => {
    vi.useFakeTimers();
    try {
      record(99, created - 20_000); folder(created - 20_000);
      record(); listeners = [];
      const resolve = vi.fn(() => ownWorkbenchLog(client(), config, 1, deps));
      let watch!: (a: object) => Promise<{ content: { text: string }[] }>;
      registerLogWatch({ registerTool: (_: string, __: unknown, h: typeof watch) => { watch = h; } } as unknown as McpServer, config, resolve);
      const result = watch({ action: "wait", source: "workbench", file: "console", timeoutSec: 5, patterns: [{ name: "ready", regex: "ready" }] });
      await vi.advanceTimersByTimeAsync(1999);
      expect(resolve).toHaveBeenCalledTimes(1);
      if (ready) {
        listeners.push({ LocalPort: 5775, OwningProcess: 101 });
        writeFileSync(join(folder(), "console.log"), "ready\n");
      }
      await vi.advanceTimersByTimeAsync(3001);
      const text = (await result).content[0].text;
      const reply = JSON.parse(text.split("```json\n")[1].split("\n```")[0]);
      if (ready) expect(reply).toMatchObject({ status: "matched", elapsedSec: 2, matched: [{ line: "ready" }] });
      else {
        expect(text).toContain("a Workbench of this lane is starting");
        expect(reply).toMatchObject({ status: "timeout", elapsedSec: 5, file: null, linesRead: 0 });
      }
      expect(resolve).toHaveBeenCalledTimes(ready ? 2 : 3);
    } finally { vi.useRealTimers(); }
  });
  it("selects by port across restarts and only includes surviving older records", async () => {
    const b = created + 15_000, c = b + 25_000;
    live.push(row(102, b)); listeners.push({ LocalPort: 5776, OwningProcess: 102 });
    record(); record(102, b, { port: 5776 });
    const fa = folder(), fb = folder(b);
    expect((await decide())[0]).toContain(fa);
    expect((await decide(client(5776)))[0]).toContain(fb);
    listeners[0].OwningProcess = 103; live = [row(103, c)];
    record(103, c); const fc = folder(c);
    expect(await decide(client(), 3)).toEqual([expect.stringContaining(fc), expect.stringContaining(fa)]);
    listeners = []; live = [];
    expect((await decide())[0]).toContain(fc);
    record(103, c + 5000, { port: 5777 });
    expect((await decide())[0]).toContain(fa);
  });
  it("does not include ambiguous ended pairs in history", async () => {
    record(); record(102, created + 2000, { port: 5776 }); folder(created + 2000);
    const c = created + 10_000;
    listeners[0].OwningProcess = 103; live = [row(103, c)]; record(103, c);
    const fc = folder(c);
    expect(await decide(client(), 3)).toEqual([expect.stringContaining(fc)]);
  });
  it("uses the surviving launch record of an ended owner", async () => {
    record(101, created, { ownerPid: 99 });
    const f = folder();
    expect((await decide(client(5775, { seen: new Map([[99, row(99, 2)]]) })))[0]).toContain(f);
  });
  it("requires a readable listener, process, image and matching tuple", async () => {
    const f = folder(); record();
    for (const c of [
      client(5775, { listeners: async () => "" }),
      client(5775, { listeners: async () => JSON.stringify([...listeners, { LocalPort: 5775, OwningProcess: 2 }]) }),
      client(5775, { proc: async () => undefined }),
      client(5775, { proc: async () => ({ ...row(), exe: "not-workbench.exe" }) }),
    ]) expect((await decide(c))[0]).toMatch(new RegExp(`not decided:.*Candidates:`));
    for (const extra of [{ port: 5779 }, { lane: "W3" }]) {
      record(101, created, extra);
      const [msg] = await decide();
      expect(msg).toContain(`Candidates: ${f}`); expect(msg).not.toContain("foreign sentinel");
    }
    listeners = []; live = []; rmSync(pidInstanceFile(root, 101));
    expect((await decide())[0]).toContain("no recorded Workbench run");
    record();
    const c = client();
    expect((await ownWorkbenchLog({ ...c, reloadProbe: { ...c.reloadProbe, proc: async () => ({ state: "error" }) } }, config, 1, deps)).map(logLine)[0]).toContain("could not be read");
  });
  it("refuses a record directory and a hand-start listener change", async () => {
    folder();
    const file = pidInstanceFile(root, 101); mkdirSync(file);
    expect((await decide())[0]).toContain("not decided");
    rmSync(file, { recursive: true });
    let n = 0;
    expect((await decide(client(5775, { listeners: async () => JSON.stringify({ LocalPort: 5775, OwningProcess: n++ ? 102 : 101 }) })))[0]).toContain("listener or launch record changed");
  });
  it("refuses linked shared folders", async () => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    makeLink(target, join(shared, `logs_${stamp(created)}`));
    expect(await ownWorkbenchLog(client(), config, 1, { ...deps, plainLogTree })).toMatchObject([{ undecided: "linked log folder" }]);
  });
  function linkedProfile() {
    config.lane = "W4";
    record(101, created, { lane: "W4" });
    const profile = join(root, "wb"), target = join(root, "profile-target");
    renameSync(profile, target);
    makeLink(target, profile);
    const f = folder();
    return { profile, target, f, resolve: () => ownWorkbenchLog(client(), config, 1, { ...deps, plainLogTree }) };
  }
  it("opens the shared log through a profile junction and reports the configured path", async () => {
    const { f, resolve } = linkedProfile();
    const [c] = await resolve();
    expect(logLine(c)).toContain(`${f} (start-time match, shared log root:`);
    if ("undecided" in c) throw Error(c.undecided);
    const pin = pinLog(c.folder, "console", c.valid)!;
    expect(pin.file).toBe(join(f, "console.log"));
    const fd = pin.open();
    try { expect(readFileSync(fd, "utf8")).toBe("foreign sentinel"); } finally { closeSync(fd); }
  });
  it("refuses a root retarget even when the pinned folder and file moved with it", async () => {
    const { profile, target, f, resolve } = linkedProfile();
    const [c] = await resolve();
    if ("undecided" in c) throw Error(c.undecided);
    const pin = pinLog(c.folder, "console", c.valid)!;
    const next = join(root, "next-profile"), name = basename(f);
    mkdirSync(join(next, "logs"), { recursive: true });
    renameSync(join(target, "logs", name), join(next, "logs", name));
    unlinkSync(profile);
    links.delete(profile);
    makeLink(next, profile);
    expect(() => closeSync(pin.open())).toThrow("the log file was replaced");
  });
  it("refuses a shared log file that is a hard link below a profile junction", async () => {
    const { target, f, resolve } = linkedProfile();
    const file = join(target, "logs", basename(f), "console.log"), other = join(root, "other.log");
    renameSync(file, other);
    linkSync(other, file);
    const [c] = await resolve();
    if ("undecided" in c) throw Error(c.undecided);
    expect(() => pinLog(c.folder, "console", c.valid)).toThrow("the log file was replaced");
  });
  it.skipIf(!win)("refuses a shared log file that is a reparse point below a profile junction", async () => {
    const { target, f, resolve } = linkedProfile();
    const file = join(target, "logs", basename(f), "console.log"), other = join(root, "other.log");
    renameSync(file, other);
    try { makeLink(other, file, "file"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      makeLink(elsewhere, file);
    }
    expect(await resolve()).toMatchObject([{ undecided: expect.any(String) }]);
  });
  it("uses only the recorded lane directory, including for a finished run", async () => {
    config.profile = "one"; config.lane = "W2";
    const lane = join(root, "lane"), exe = join(root, STOCK_WORKBENCH_EXE);
    mkdirSync(lane); writeFileSync(exe, "");
    const id = lstatSync(lane, { bigint: true }); config.laneLogs = { root: lane, id: `${id.dev}:${id.ino}` };
    config.workbenchLaneExe = exe;
    const dir = join(lane, `logs_${stamp(created)}`);
    mkdirSync(dir); writeFileSync(join(dir, "console.log"), "own");
    writeFileSync(join(lane, ".emcp-lane"), "W2 logsDir\n"); folder();
    record(101, created, { profile: "one", lane: "W2", exe, logsDir: dir, runNonce: "f".repeat(32) });
    const read = async () => (await ownWorkbenchLog(client(), config, 1, { ...deps, recordedLogs })).map(logLine)[0];
    expect(await read()).toBe(`Workbench log: ${dir} (launch record)`);
    rmSync(join(dir, "console.log"));
    expect(await ownWorkbenchLog(client(), config, 1, { ...deps, recordedLogs })).toMatchObject([{ pending: true }]);
    writeFileSync(join(lane, ".emcp-lane"), "wrong");
    expect(await ownWorkbenchLog(client(), config, 1, { ...deps, recordedLogs })).toMatchObject([{ pending: false }]);
    writeFileSync(join(lane, ".emcp-lane"), "W2 logsDir\n"); writeFileSync(join(dir, "console.log"), "own");
    listeners = []; live = [];
    const old = created - 2 * 86400_000;
    written(record(102, old, { created: undefined, profile: "one", lane: "W2", exe }), old);
    written(record(103, created + 1000, { created: undefined, profile: "one", lane: "W2", exe }), created + 2000);
    expect(await read()).toBe(`Workbench log: ${dir} (finished run (launch record))`);
    writeFileSync(join(lane, ".emcp-lane"), "W3 logsDir\n");
    expect(await read()).toContain("log evidence unavailable");
    config.profile = "two";
    expect(await read()).toContain("no recorded Workbench run");
    config.profile = "one";
    rmSync(pidInstanceFile(root, 101));
    expect(await read()).toContain("no recorded Workbench run");
  });
  it("still refuses a recorded lane root reached through a junction", async () => {
    const { profile, target } = linkedProfile();
    config.workbenchLaneExe = join(root, STOCK_WORKBENCH_EXE);
    writeFileSync(config.workbenchLaneExe, "");
    const lane = join(profile, "lane"), realLane = join(target, "lane");
    mkdirSync(realLane);
    const id = lstatSync(realLane, { bigint: true });
    config.laneLogs = { root: lane, id: `${id.dev}:${id.ino}` };
    const dir = `logs_${stamp(created)}`;
    mkdirSync(join(realLane, dir));
    writeFileSync(join(realLane, dir, "console.log"), "own");
    writeFileSync(join(realLane, ".emcp-lane"), "W4 logsDir\n");
    const read = async () => (await ownWorkbenchLog(client(), config, 1, { plainLogTree, recordedLogs })).map(logLine)[0];
    record(101, created, { lane: "W4", exe: config.workbenchLaneExe, logsDir: join(lane, dir), runNonce: "f".repeat(32) });
    expect(await read()).toContain("log evidence unavailable for the owned run");
  });
  it("preserves an absolute recorded folder from a separate volume", async () => {
    record(); folder();
    volume.path = win ? "Z:\\lane" : join(root, "other-volume");
    const dir = join(volume.path, "logs_2026-12-01_10-00-00");
    config.laneLogs = { id: "test", root: volume.path };
    volume.root = shared;
    try {
      const [c] = await ownWorkbenchLog(client(), config, 1, { ...deps, recordedLogs: () => dir });
      expect(logLine(c)).toBe(`Workbench log: ${dir} (launch record)`);
      if ("undecided" in c) throw Error(c.undecided);
      const fd = pinLog(c.folder, "console", c.valid)!.open();
      try { expect(readFileSync(fd, "utf8")).toBe("foreign sentinel"); } finally { closeSync(fd); }
    } finally { volume.root = volume.path = ""; }
  });
});
