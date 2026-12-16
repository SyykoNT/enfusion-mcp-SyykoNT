import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerLogRead } from "../../src/tools/log-read.js";
import { logRoots, registerLogWatch } from "../../src/tools/log-watch.js";

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (p: Record<string, unknown>) => Promise<Result>;

let root: string;
let config: Config;
const handlers: Record<string, Handler> = {};
const envBefore = process.env.ENFUSION_WORKBENCH_PROFILE;
const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  return join(root, rel);
};
const read = (p: Record<string, unknown>) => handlers.log_read({ file: "console", from: "reload", caseSensitive: false, limit: 200, ...p });
const json = (r: Result) => JSON.parse(r.content[0].text.split("```json\n").at(-1)!.split("\n```")[0]);
const shown = (r: Result) => [...r.content[0].text.matchAll(/^(\d+): /gm)].map((m) => Number(m[1]));

function laneFixture() {
  const lane = mkdtempSync(join(root, "lane-"));
  const s = lstatSync(lane, { bigint: true });
  const selected = { ...config, lane: "W2", laneLogs: { root: lane, id: `${s.dev}:${s.ino}` } };
  const tools: Record<string, Handler> = {};
  const server = { registerTool: (n: string, _d: unknown, h: Handler) => void (tools[n] = h) } as unknown as McpServer;
  registerLogRead(server, selected);
  registerLogWatch(server, selected);
  const dir = join(lane, "logs_2026-11-03_09-00-00");
  const file = join(dir, "console.log");
  const custom = join(dir, "custom.log");
  mkdirSync(dir);
  writeFileSync(join(lane, ".emcp-lane"), "W2 logsDir\n");
  writeFileSync(file, "LANE_CONSOLE\n");
  writeFileSync(custom, "LANE_CUSTOM\n");
  return {
    lane, dir, file, custom, selected,
    read: (a: Record<string, unknown>) => tools.log_read({ from: "start", ...a }),
    list: async () => (json(await tools.log_sessions({})) as Array<{ root: string; exists: boolean; sessions: unknown[] }>),
    watch: (action: "scan" | "wait", path: string, a = {}) => tools.log_watch({
      action, source: "path", path, file: "console", timeoutSec: 2, from: "start",
      patterns: [{ name: "hit", regex: "LANE_|SUBSTITUTE" }], assert: { mustNotMatch: ["NOT_PRESENT"] }, harnessTag: "T", ...a,
    }),
  };
}

describe("configured Workbench log paths", () => {
  it("advertises and reads only the selected lane's dated direct sessions", async () => {
    const a = laneFixture(), b = laneFixture();
    b.selected.lane = "W3";
    writeFileSync(join(b.lane, ".emcp-lane"), "W3 logsDir\n");
    writeFileSync(b.file, "PEER_CONSOLE\n");
    const session = a.dir.split(/[/\\]/).at(-1);
    const nested = join(a.lane, "logs", "logs_2026-11-05_09-00-00");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "console.log"), "NESTED_SUBSTITUTE\n");
    mkdirSync(join(a.lane, "logs_zz"));
    const shared = join(root, "wb", "logs");
    expect(logRoots(a.selected)).toContain(a.lane);
    expect(logRoots(a.selected)).not.toContain(shared);
    expect(logRoots(a.selected)).not.toContain(b.lane);
    expect((await a.list()).find(r => r.root === a.lane)).toMatchObject({
      exists: true, sessions: [{ name: session, files: expect.arrayContaining([{ name: "console.log", size: 13 }, { name: "custom.log", size: 12 }]) }],
    });
    expect((await a.list()).some(r => r.root === shared || r.root === b.lane)).toBe(false);
    expect((await read({ source: "workbench", session })).content[0].text).toContain("World loaded");
    expect((await b.read({ source: "workbench", session })).content[0].text).toContain("PEER_CONSOLE");
    for (const args of [
      { source: "workbench", session }, { source: a.lane, session }, { source: a.lane }, { path: a.lane }, { path: a.dir }, { path: a.file },
    ]) expect((await a.read(args)).content[0].text).toContain("LANE_CONSOLE");
    expect((await a.read({ path: a.custom })).content[0].text).toContain("LANE_CUSTOM");
    expect(json(await a.watch("scan", a.custom))).toMatchObject({ file: a.custom, assertions: [{ pass: true }] });
    expect(json(await a.watch("wait", a.custom))).toMatchObject({ status: "matched", matched: [{ line: "LANE_CUSTOM" }] });
    expect((await a.read({ path: join(root, "runs", "open", "console.log") })).content[0].text).toContain("still going");
    expect(logRoots({ ...a.selected, logRoots: [shared] })).toContain(shared);
  });

  it("does not consult shared or nested logs when the lane is empty, missing or replaced", async () => {
    const a = laneFixture();
    const session = a.dir.split(/[/\\]/).at(-1);
    rmSync(a.dir, { recursive: true });
    const nested = join(a.lane, "logs", session!);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "console.log"), "[T] SUBSTITUTE\n");
    const refuse = async (r: Promise<Result>) => {
      const result = await r;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).not.toMatch(/\[T\] SUBSTITUTE|World loaded|"pass": true|"status": "matched"/);
    };
    expect((await a.list()).find(r => r.root === a.lane)).toMatchObject({ exists: true, sessions: [] });
    await refuse(a.read({ path: a.lane }));
    await refuse(a.read({ path: join(nested, "console.log") }));
    await refuse(a.watch("scan", a.lane));

    renameSync(a.lane, `${a.lane}-saved`);
    expect((await a.list()).find(r => r.root === a.lane)).toMatchObject({ exists: false, sessions: [] });
    await refuse(a.read({ source: "workbench", session }));
    mkdirSync(a.dir, { recursive: true });
    writeFileSync(a.file, "[T] SUBSTITUTE\n");
    writeFileSync(a.custom, "[T] SUBSTITUTE\n");
    expect((await a.list()).find(r => r.root === a.lane)).toMatchObject({ exists: false, sessions: [] });
    for (const args of [
      { source: "workbench", session }, { source: a.lane, session }, { source: a.lane }, { path: a.lane }, { path: a.dir }, { path: a.custom },
    ]) await refuse(a.read(args));
    await refuse(a.watch("scan", a.dir));
    await refuse(a.watch("wait", a.custom));
  });

  it("guards lane junctions and hard-linked custom logs even when the destination is an allowed root", async () => {
    const a = laneFixture();
    const other = join(root, "runs", "open");
    const foreign = join(other, "substitute.log");
    writeFileSync(foreign, "[T] SUBSTITUTE\n");
    const session = a.dir.split(/[/\\]/).at(-1);
    const alias = join(root, "runs", "alias-lane");
    symlinkSync(a.lane, alias, "junction");
    const refuse = async (r: Promise<Result>) => {
      const result = await r;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).not.toMatch(/\[T\] SUBSTITUTE|"pass": true|"status": "matched"/);
    };
    a.selected.laneLogs.root = alias;
    try {
      await refuse(a.read({ path: a.custom }));
      await refuse(a.read({ source: "workbench", session }));
    } finally { a.selected.laneLogs.root = a.lane; }
    rmSync(a.dir, { recursive: true });
    symlinkSync(other, a.dir, "junction");
    expect((await a.list()).find(r => r.root === a.lane)?.sessions).toEqual([]);
    for (const args of [
      { source: "workbench", session }, { source: a.lane, session }, { source: a.lane }, { path: a.lane }, { path: a.dir },
      { path: join(a.dir, "substitute.log") }, { path: join(alias, session!, "substitute.log") },
    ]) await refuse(a.read(args));
    await refuse(a.watch("scan", join(a.dir, "substitute.log")));
    await refuse(a.watch("wait", join(alias, session!, "substitute.log")));
    expect((await a.read({ path: foreign })).content[0].text).toContain("[T] SUBSTITUTE");
    expect(json(await a.watch("wait", foreign))).toMatchObject({ status: "matched" });

    rmSync(a.dir, { recursive: true });
    mkdirSync(a.dir);
    linkSync(foreign, a.custom);
    await refuse(a.read({ path: a.custom }));
    await refuse(a.watch("scan", a.custom));
    await refuse(a.watch("wait", a.custom));
    expect((await a.list()).find(r => r.root === a.lane)?.sessions).toMatchObject([{ files: [] }]);
  });

  it("pins a deferred explicit wait and never reads a replacement", async () => {
    const a = laneFixture();
    rmSync(a.custom);
    vi.useFakeTimers();
    try {
      const pending = a.watch("wait", a.custom);
      writeFileSync(a.custom, "first file\n");
      await vi.advanceTimersByTimeAsync(500);
      renameSync(a.custom, join(a.dir, "old.log"));
      writeFileSync(a.custom, "[T] SUBSTITUTE\n");
      await vi.advanceTimersByTimeAsync(500);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("replaced");
      expect(result.content[0].text).not.toMatch(/\[T\] SUBSTITUTE|"status": "matched"/);
    } finally { vi.useRealTimers(); }
  });

  it("holds the selected lane session while its file is still missing", async () => {
    const a = laneFixture();
    rmSync(a.file);
    vi.useFakeTimers();
    try {
      const pending = a.watch("wait", a.lane);
      const newer = join(a.lane, "logs_2026-11-04_09-00-00");
      mkdirSync(newer);
      writeFileSync(join(newer, "console.log"), "[T] SUBSTITUTE\n");
      await vi.advanceTimersByTimeAsync(500);
      writeFileSync(a.file, "LANE_SELECTED\n");
      await vi.advanceTimersByTimeAsync(500);
      expect(json(await pending)).toMatchObject({ status: "matched", file: a.file, matched: [{ line: "LANE_SELECTED" }] });
    } finally { vi.useRealTimers(); }
  });
});

const RELOADS = [
  "10:00:00.000  ENGINE       : Engine started",
  "10:00:01.000  SCRIPT       : SCRIPT       : Reloading game scripts",
  "10:00:01.100  SCRIPT    (E): @\"Scripts/Game/Old.c,5\": Undefined type 'OldThing'",
  "10:00:01.200 PROFILING    : Reloading game scripts took: 200.000000 ms",
  "10:05:00.000  SCRIPT       : SCRIPT       : Reloading game scripts",
  "10:05:00.100  SCRIPT    (E): @\"Scripts/Game/New.c,9\": Undefined type 'NewThing'",
  "10:05:00.150  SCRIPT    (W): Scripts/Game/New.c(12): warning: Variable 'x' is not used",
  "10:05:00.200  SCRIPT    (E): Can't compile \"Game\" script module!",
  "10:05:00.300 PROFILING    : Reloading game scripts took: 300.000000 ms",
  "10:05:01.000  ENGINE       : World loaded",
].join("\r\n") + "\r\n";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-lrd-"));
  process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "wb");
  put("wb/logs/logs_2026-11-01_09-00-00/console.log", "09:00:00.000  ENGINE       : old\n");
  put("wb/logs/logs_2026-11-02_09-00-00/console.log", "09:00:00.000  ENGINE       : middle\n");
  put("wb/logs/logs_2026-11-03_09-00-00/console.log", RELOADS);
  put("wb/logs/logs_2026-11-03_09-00-00/script.log", "x\n");
  put("runs/logs_2026-11-04_08-00-00/console.log", "08:00:00.000  ENGINE       : no reload here\n08:00:01.000  ENGINE       : second\n");
  put("runs/logs_2026-11-04_08-00-00/notes.txt", "x\n");
  put("runs/open/console.log", "10:00:00.000  SCRIPT       : SCRIPT       : Reloading game scripts\n10:00:00.500  ENGINE       : still going\n");
  put("runs/paged/console.log", Array.from({ length: 25 }, (_, i) => `10:00:00.000  ENGINE       : row ${i + 1}${i % 5 === 0 ? " (E)" : ""}`).join("\r\n") + "\r\n");
  put("outside/console.log", "x\n");
  config = { serverProfilePath: join(root, "server"), clientProfilesRoot: join(root, "clients"), projectPath: join(root, "projects"), logRoots: [join(root, "runs")] } as Config;
  registerLogRead({ registerTool: (n: string, _d: unknown, h: Handler) => void (handlers[n] = h) } as unknown as McpServer, config,
    async () => [{ folder: join(root, "wb/logs/logs_2026-11-03_09-00-00"), why: "launch record", pid: 1, created: 1, valid: () => true }]);
});
afterAll(() => {
  if (envBefore === undefined) delete process.env.ENFUSION_WORKBENCH_PROFILE;
  else process.env.ENFUSION_WORKBENCH_PROFILE = envBefore;
  rmSync(root, { recursive: true, force: true });
});

describe("log_sessions", () => {
  it("lists every root in logRoots order with newest-first sessions, files and sizes; a missing root is listed as missing (D1)", async () => {
    const r = await handlers.log_sessions({ limit: 2 });
    expect(r.isError).toBeUndefined();
    const out = json(r) as { source: string; root: string; exists: boolean; sessionsTotal: number; sessions: { name: string; start?: string; files: { name: string; size: number }[] }[] }[];
    expect(out.map((x) => x.root)).toEqual(logRoots(config));
    const wb = out.find((x) => x.root === join(root, "wb", "logs"))!;
    expect(wb).toMatchObject({ source: "workbench", exists: true, sessionsTotal: 3 });
    expect(wb.sessions.map((s) => s.name)).toEqual(["logs_2026-11-03_09-00-00", "logs_2026-11-02_09-00-00"]);
    expect(wb.sessions[0].start).toBe("2026-11-03 09:00:00");
    expect(wb.sessions[0].files).toEqual([{ name: "console.log", size: Buffer.byteLength(RELOADS) }, { name: "script.log", size: 2 }]);
    expect(out.find((x) => x.root === join(root, "server"))).toMatchObject({ source: "server", exists: false, sessions: [] });
    const runs = out.find((x) => x.root === join(root, "runs"))!;
    expect(runs).toMatchObject({ source: "root", exists: true });
    expect(r.content[0].text).toMatch(/^\d+ log sources, \d+ exist, \d+ missing/);
  });
});

describe("log_read", () => {
  it("starts at the last reload and names its line, time and end; a log without a reload starts at line 1 (D2)", async () => {
    const r = await read({ source: "workbench" });
    expect(r.content[0].text).toContain("from the last script reload at line 5 (10:05:00.000), ended at line 9");
    expect(shown(r)).toEqual([5, 6, 7, 8, 9, 10]);
    expect(json(r)).toMatchObject({ reload: { line: 5, time: "10:05:00.000", endLine: 9 }, end: true, partial: false });
    const none = await read({ source: join(root, "runs") });
    expect(none.content[0].text).toContain("no script reload in this log");
    expect(shown(none)).toEqual([1, 2]);
    const open = await read({ path: join(root, "runs", "open", "console.log") });
    expect(open.content[0].text).toContain("at line 1 (10:00:00.000), no end line after it");
  });

  it("shows only the last reload's compile errors, and level E keeps just them (D3)", async () => {
    const r = await read({ source: "workbench", session: "logs_2026-11-03_09-00-00" });
    expect(r.content[0].text).toContain("New.c");
    expect(r.content[0].text).not.toContain("Old.c");
    const e = await read({ source: "workbench", level: ["E"] });
    expect(shown(e)).toEqual([6, 8]);
    expect(e.content[0].text).toContain("2 lines matched the filter in this page");
    expect(shown(await read({ source: "workbench", level: ["e", "W"] }))).toEqual([6, 7, 8]);
    expect(shown(await read({ source: "workbench", from: "start", level: ["E"] }))).toEqual([3, 6, 8]);
  });

  it("pages with a cursor: no line lost or repeated, end of log at the end (D4)", async () => {
    const path = join(root, "runs", "paged", "console.log");
    for (const filter of [{}, { level: ["E"] }, { regex: "ROW 1" }, { regex: "(?i)ROW 1", caseSensitive: true }]) {
      const seen: number[] = [];
      let from = "start";
      let pages = 0;
      for (;;) {
        const r = await read({ path, from, limit: Object.keys(filter).length ? 3 : 10, ...filter });
        seen.push(...shown(r));
        pages++;
        const m = json(r);
        if (m.end) {
          expect(r.content[0].text).toContain("end of log");
          break;
        }
        from = m.cursor;
      }
      const all = Array.from({ length: 25 }, (_, i) => i + 1);
      const want = "level" in filter ? all.filter((n) => (n - 1) % 5 === 0) : "regex" in filter ? all.filter((n) => /^1/.test(String(n))) : all;
      expect(seen).toEqual(want);
      expect(pages).toBeGreaterThan(1);
    }
    const p1 = await read({ path, from: "start", limit: 10 });
    const p2 = await read({ path, from: json(p1).cursor, limit: 1 });
    expect(p2.content[0].text).toContain("11: 10:00:00.000  ENGINE       : row 11 (E)");
  });

  it("refuses before reading: outside the roots, a junction leading out, non-.log, bad regex, unknown source and session (D7)", async () => {
    const outside = await read({ path: join(root, "outside", "console.log") });
    expect(outside).toMatchObject({ isError: true, content: [{ text: `Path is not under an allowed log root: ${join(root, "outside", "console.log")}` }] });
    symlinkSync(join(root, "outside"), join(root, "runs", "jx"), "junction");
    const jx = await read({ path: join(root, "runs", "jx", "console.log") });
    expect(jx.isError).toBe(true);
    expect(jx.content[0].text).toMatch(/^Path is not under an allowed log root/);
    const jxDir = await read({ path: join(root, "runs", "jx") });
    expect(jxDir.content[0].text).toMatch(/^Path is not under an allowed log root/);
    expect((await read({ path: join(root, "runs", "logs_2026-11-04_08-00-00", "notes.txt") })).content[0].text).toMatch(/^Not a \.log file/);
    expect(await read({ source: "workbench", regex: "(unclosed" })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Invalid regex: .*Unterminated group/) }] });
    expect(await read({ source: "nowhere" })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Unknown source "nowhere"/) }] });
    expect(await read({ source: "workbench", session: "logs_1999-01-01_00-00-00" })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Unknown session "logs_1999-01-01_00-00-00"/) }] });
    expect((await read({ source: "workbench", from: "middle" })).isError).toBe(true);
  });

  it("cuts lines over 2,000 chars for display", async () => {
    const path = put("runs/long/console.log", `${"x".repeat(2500)}\n`);
    expect((await read({ path })).content[0].text).toContain(`${"x".repeat(2000)} [cut: 2500 chars]`);
  });

  it("stops a catastrophic regex at the 10 s limit with the matches so far, and the MCP stays responsive (D6)", async () => {
    const path = put("runs/evil/console.log", `aaa\nbb\naaaa\n${"a".repeat(5000)}!\naaa\n`);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 100);
    const t0 = Date.now();
    const r = await read({ path, regex: "(a+)+$", caseSensitive: true });
    const ms = Date.now() - t0;
    clearInterval(timer);
    expect(ms).toBeLessThan(11_000);
    expect(ms).toBeGreaterThanOrEqual(9_900);
    expect(ticks).toBeGreaterThan(50);
    expect(shown(r)).toEqual([1, 3]);
    expect(json(r)).toMatchObject({ partial: true, end: false, cursor: "12:4" });
    expect(r.content[0].text).toContain('partial: true, stopped at the 10 s limit while reading line 4; continue with from "12:4"');
  }, 20_000);

  it("pages a 100 MB log from the start and from a cursor near the end in under 2 s each, without holding the file (D5)", async () => {
    const LINE = 100;
    const N = 1_048_576;
    const path = join(root, "runs", "big", "console.log");
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(path, "w");
    const row = (i: number) => `10:00:00.000  ENGINE       : row ${String(i).padStart(9, "0")} `.padEnd(LINE - 1, ".") + "\n";
    for (let i = 1; i <= N; i += 10_000) writeSync(fd, Array.from({ length: Math.min(10_000, N - i + 1) }, (_, k) => row(i + k)).join(""));
    closeSync(fd);
    const rss0 = process.memoryUsage().rss;
    const time = async (p: Record<string, unknown>) => {
      const t0 = Date.now();
      const r = await read({ path, ...p });
      return { r, ms: Date.now() - t0 };
    };
    const a = await time({ from: "start" });
    const k = N - 300;
    const b = await time({ from: `${k * LINE}:${k + 1}` });
    const c = await time({});
    const grew = (process.memoryUsage().rss - rss0) / 1048576;
    console.log(`D5 100 MB: start ${a.ms} ms, cursor near end ${b.ms} ms, default (reload scan of the whole file) ${c.ms} ms, rss growth ${grew.toFixed(1)} MB`);
    expect(shown(a.r)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(a.r.content[0].text).toContain(`200: ${row(200).trimEnd()}`);
    expect(shown(b.r)).toEqual(Array.from({ length: 200 }, (_, i) => k + 1 + i));
    expect(b.r.content[0].text).toContain(`${k + 1}: ${row(k + 1).trimEnd()}`);
    expect(c.r.content[0].text).toContain("no script reload in this log");
    expect(a.ms).toBeLessThan(2000);
    expect(b.ms).toBeLessThan(2000);
    expect(c.ms).toBeLessThan(2000);
    expect(grew).toBeLessThan(64);
  }, 60_000);
});
