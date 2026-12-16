import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerLogRead } from "../../src/tools/log-read.js";
import { logRoots, registerLogWatch } from "../../src/tools/log-watch.js";
import { registerScriptErrors } from "../../src/tools/script-errors.js";
import type { Chosen, ResolveWorkbench } from "../../src/workbench/own-log.js";

let root: string, folder: string, c: Chosen, config: Config;
const home = vi.hoisted(() => ({ root: "" }));
vi.mock("../../src/utils/game-paths.js", async original => ({
  ...await original<typeof import("../../src/utils/game-paths.js")>(), myGamesDir: () => home.root
}));
const resolver = vi.fn<ResolveWorkbench>();
const handlers: Record<string, (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
const server = { registerTool: (name: string, _: unknown, h: typeof handlers[string]) => { handlers[name] = h; } } as unknown as McpServer;
const call = async (tool: string, args = {}) => (await handlers[tool]({ source: "workbench", file: "console", action: "scan", sessions: 1, limit: 20, frames: 5, from: undefined, timeoutSec: 6, ...args })).content[0].text;
const wait = (args = {}) => call("log_watch", { action: "wait", patterns: [{ name: "target", regex: "MATCH" }], ...args });
const put = (txt: string, file = "console.log") => writeFileSync(join(folder, file), txt);
const notYet = { undecided: "no run", pending: true, candidates: [] };
beforeEach(() => {
  root = home.root = mkdtempSync(join(tmpdir(), "own-read-")); folder = join(root, "lane", "logs_2026-12-01_10-00-00");
  mkdirSync(folder, { recursive: true }); put("10:00:01.000 SCRIPT    (E): MATCH own\n");
  c = { folder, why: "launch record", valid: () => true, pid: 1, created: 1000 };
  resolver.mockReset().mockImplementation(async () => [c]);
  const lane = join(root, "lane"), id = lstatSync(lane, { bigint: true });
  config = { projectPath: join(root, "projects"), serverProfilePath: join(root, "server"), clientProfilesRoot: join(root, "clients"), laneLogs: { root: lane, id: `${id.dev}:${id.ino}` } } as Config;
  for (const register of [registerLogWatch, registerLogRead, registerScriptErrors]) register(server, config, resolver);
});
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

it.each(["start-time match", "no launch record; matched this listener's start time, start-time match", "finished run, start-time match", "launch record", "finished run (launch record)"])("labels %s in each automatic reader", async why => {
  c = { ...c, why, ...(why.includes("start-time") && { bestEffort: true as const }) };
  for (const tool of ["log_read", "script_errors", "log_watch"]) {
    const t = await call(tool);
    expect(t).toContain(`Workbench log: ${folder} (${c.bestEffort ? "start-time match" : why}`);
    expect(t).toContain(why);
    expect(t.includes("shared log root:")).toBe(!!c.bestEffort);
    expect(t.includes("cannot be ruled out; lines may also be missing")).toBe(!!c.bestEffort);
    if (tool === "log_watch") {
      const json = JSON.parse(t.split("```json\n")[1].split("\n```")[0]);
      expect(json.workbenchLog).toEqual({ folder, why, ...(c.bestEffort && { bestEffort: true }) });
    }
  }
});
it("advertises the configured root without calling the run resolver for explicit sources", async () => {
  expect(logRoots(config)).toContain(config.laneLogs!.root);
  expect(await call("log_read", { path: join(folder, "console.log") })).toContain("MATCH own");
  expect(await call("script_errors", { logPath: folder })).toContain(`${folder} (explicit)`);
  await call("log_watch", { source: "path", path: folder });
  for (const source of ["server", "game", root]) await call("log_read", { source });
  for (const source of ["server", "client", "dstPeers", "dstServer"]) await call("log_watch", { source });
  for (const source of ["server", "game", "dstPeers", "dstServer"]) await call("script_errors", { source });
  expect(resolver).not.toHaveBeenCalled();
});
it("does not select a newer lane log or claim success when the run is undecided", async () => {
  const newer = join(config.laneLogs!.root, "logs_2026-12-01_10-01-00");
  mkdirSync(newer);
  writeFileSync(join(newer, "console.log"), "10:01:01.000 SCRIPT    (E): MATCH NEWER\n");
  for (const tool of ["log_read", "log_watch", "script_errors"]) {
    const result = await call(tool);
    expect(result).toContain(folder);
    expect(result).not.toContain("MATCH NEWER");
  }
  expect(await wait({ from: "start" })).toContain("MATCH own");
  expect(await call("script_errors", { logPath: newer })).toContain("MATCH NEWER");
  resolver.mockResolvedValue([{ ...notYet, pending: false }]);
  expect(await wait({ from: "start" })).not.toContain('"status": "matched"');
  expect(await call("log_watch", { assert: { mustNotMatch: ["ABSENT"] } })).not.toContain('"pass": true');
});
it("reports only supplied history and names a shortage", async () => {
  const foreign = join(config.laneLogs!.root, "logs_2026-01-01_10-00-00");
  mkdirSync(foreign); writeFileSync(join(foreign, "error.log"), "10:00:02.000 SCRIPT    (E): other lane\n");
  const t = await call("script_errors", { sessions: 2 });
  expect(t).toContain("1 of 2"); expect(t).not.toContain("other lane");
});
it.each(["log_read", "script_errors"])("refuses a file replaced before %s opens it", async tool => {
  put("original\n", "error.log");
  let checks = 0;
  c.valid = () => {
    if (++checks === 2) {
      const name = tool === "log_read" ? "console.log" : "error.log";
      renameSync(join(folder, name), join(folder, "old.log")); put("10:00:00.000 SCRIPT    (E): private line\n", name);
    }
    return true;
  };
  const t = await call(tool);
  expect(t).toContain("replaced"); expect(t).not.toContain("private line");
});
it("refuses a different file between reload pre-scan and the page worker", async () => {
  let checks = 0;
  c.valid = () => {
    if (++checks === 3) { renameSync(join(folder, "console.log"), join(folder, "old.log")); put("private page\n"); }
    return true;
  };
  const t = await call("log_read");
  expect(t).toContain("replaced"); expect(t).not.toContain("private page");
});
it("reads a file appearing after resolution from its start and honors newerThan", async () => {
  vi.useFakeTimers();
  resolver.mockResolvedValueOnce([notYet]).mockResolvedValueOnce([{ ...c, created: 0 }]);
  const result = wait({ newerThan: 999 });
  await vi.advanceTimersByTimeAsync(6000);
  const t = await result;
  expect(t).toContain('"status": "matched"'); expect(t).toContain('"elapsedSec": 4'); expect(resolver).toHaveBeenCalledTimes(3);
});
it("keeps the selected folder through a restart and ignores nested logs", async () => {
  vi.useFakeTimers();
  rmSync(join(folder, "console.log")); mkdirSync(join(folder, "nested")); writeFileSync(join(folder, "nested", "console.log"), "MATCH foreign\n");
  const result = wait();
  await vi.advanceTimersByTimeAsync(1000);
  resolver.mockResolvedValue([{ ...c, folder: join(folder, "nested") }]);
  put("MATCH own\n"); await vi.advanceTimersByTimeAsync(1000);
  const t = await result;
  expect(t).toContain("MATCH own"); expect(t).not.toContain("MATCH foreign"); expect(resolver).toHaveBeenCalledTimes(1);
});
it("ends on replacement after a watch cursor exists", async () => {
  vi.useFakeTimers(); put("original\n");
  const result = wait(); await vi.advanceTimersByTimeAsync(200);
  renameSync(join(folder, "console.log"), join(folder, "saved.log")); put("MATCH foreign\n");
  await vi.advanceTimersByTimeAsync(400);
  const t = await result;
  expect(t).toContain("replaced"); expect(t).not.toContain("MATCH foreign");
});
it("returns terminal refusals, undecided scans and pending PID exits immediately", async () => {
  vi.useFakeTimers();
  resolver.mockResolvedValueOnce([{ ...notYet, pending: false, undecided: "bad marker" }]);
  expect(await wait()).toContain("bad marker");
  resolver.mockResolvedValue([notYet]);
  expect(await call("log_watch")).toContain("not decided");
  expect(await wait({ pid: 2147483646 })).toContain('"status": "exited"');
  expect(vi.getTimerCount()).toBe(0);
});

it("charges a slow listener probe to the wait deadline", async () => {
  vi.useFakeTimers(); resolver.mockImplementation(() => new Promise(() => {}));
  const result = wait({ timeoutSec: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toContain('"elapsedSec": 1');
});

it.each(["log_watch", "log_read", "script_errors"])("%s reports a starting run without waiting", async tool => {
  vi.useFakeTimers();
  resolver.mockResolvedValue([{ undecided: "a Workbench of this lane is starting", candidates: [folder], pending: "starting" }]);
  expect(await call(tool)).toContain("not decided: a Workbench of this lane is starting");
  expect(resolver).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
