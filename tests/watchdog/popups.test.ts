import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-popups-"));
process.env.USERPROFILE = process.env.HOME = home;

vi.unmock("../../src/watchdog/popups.js");
const sys = vi.hoisted(() => ({
  rows: [] as { pid: number; image: string }[], wins: new Map<number, unknown[]>(), lists: 0, reads: 0,
  list: undefined as undefined | (() => Promise<never>), read: undefined as undefined | (() => Promise<unknown>),
  cmd: "", desktops: [] as (string | undefined)[], answers: (_: { text: string }[]): boolean => false,
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  clientProcesses: () => [], serverProcesses: () => [],
  processInfoAsync: async (pid: number) => ({ pid, ppid: 1, created: 1000, cmd: sys.cmd }),
  runningImages: async () => { sys.lists++; return sys.list ? sys.list() : sys.rows; },
}));
vi.mock("../../src/watchdog/win-helper.js", async (orig) => {
  const m = await orig<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...m, createHelper: () => ({ ...m.helper, launchWindows: async (runs: { pid: number }[], _headless: boolean, desktop?: string) => {
    sys.reads++;
    sys.desktops.push(desktop);
    if (sys.read) return sys.read();
    return { rows: runs.map(({ pid }) => ({ pid, created: created(pid), wins: sys.wins.get(pid) ?? [] })) };
  } }) };
});
vi.mock("../../src/watchdog/wb-watch.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/wb-watch.js")>()),
  watcherAnswers: (run: { created: number }, wins: { text: string }[]) => run.created === born && sys.answers(wins),
}));
let born = Date.now();
const created = (_pid: number) => born;

const { registerTools } = await import("../../src/server.js");
const { loadConfig } = await import("../../src/config.js");
const { TOOL_TABLE } = await import("../../src/http/allowlist.js");
const { LEAK_TEXT } = await import("../../src/watchdog/signals.js");
const { pidInstanceFile, WORKBENCH_INSTANCES } = await import("../../src/utils/instances.js");
const { registerLogWatch } = await import("../../src/tools/log-watch.js");
const { launchProcessSnapshot } = await import("../../src/utils/process.js");
const { myGamesDir } = await import("../../src/utils/game-paths.js");
const launch = await import("../../src/watchdog/launch.js");
const popups = await import("../../src/watchdog/popups.js").catch(() => undefined);

const SERVER = "ArmaReforgerServerDiag.exe", CLIENT = "ArmaReforgerSteamDiag.exe", WORKBENCH = "ArmaReforgerWorkbenchSteamDiag.exe";
const popup = { hwnd: 5, cls: "#32770", text: "Missing Addon", visible: true, children: [
  { hwnd: 6, cls: "Button", text: "OK" }, { hwnd: 7, cls: "Static", text: "Can't find 'DEADBEEFDEADBEEF' addon! Check setup guidelines!" }] };
const open = (image: string, ...wins: unknown[]) => {
  const pid = 4_000_000 + sys.rows.length;
  sys.rows.push({ pid, image });
  sys.wins.set(pid, wins);
  return pid;
};
type Reply = { content: { type: string; text: string }[]; isError?: boolean };
const closers: (() => Promise<void>)[] = [];
async function connect(register: (s: McpServer) => void) {
  const server = new McpServer({ name: "t", version: "0" });
  register(server);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => client.close());
  return (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<Reply>;
}
const real = () => connect((s) => registerTools(s, { ...loadConfig(), clientProfilesRoot: join(home, "clients"), profile: undefined }));
const stub = (config: object = {}, handler: () => Promise<Reply> = async () => ({ content: [{ type: "text", text: "{\"ok\":true}" }] })) => connect((s) => {
  popups!.popupNotices(s, config as Config);
  for (const name of ["server", "api_search"]) s.registerTool(name, { description: "x" }, handler as never);
});

beforeEach(() => {
  born = Date.now();
  Object.assign(sys, { rows: [], wins: new Map(), lists: 0, reads: 0, list: undefined, read: undefined, cmd: "", desktops: [], answers: () => false });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
  launch.launched?.clear();
});

describe("an open popup in an Arma process", () => {
  it.each([[SERVER, "server"], [CLIENT, "client"]])("is named first in a status reply: %s", async (image) => {
    const pid = open(image, popup);
    const r = await (await real())("game", { action: "status" });
    expect(r.content[0].text).toContain(`Open popup in ${image} (PID ${pid}), not started by this MCP.`);
    expect(r.content[0].text).toContain(`"Missing Addon": Can't find 'DEADBEEFDEADBEEF' addon! Check setup guidelines! Buttons: OK.`);
    expect(r.content[0].text).toContain("Addon DEADBEEFDEADBEEF is missing: add the folder that holds it to addonsDirs, or download the mod, then start again.");
    expect(r.content[0].text).toContain("ask whoever started that process");
    expect(r.content[1].text).toContain("Game: not running");
  });

  it("comes first on a usage reply and on a later page of a long reply too", async () => {
    const dir = join(home, "clients", "game", "20261215-000000", "logs", "logs_2026-12-15_00-00-00");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "console.log"), "a long log line of one run\n".repeat(4000));
    const call = await real();
    const first = await call("log_read", { path: join(dir, "console.log"), lines: 2000 });
    const cursor = /cursor[^\w]+([\w.:-]+)/.exec(first.content.map((c) => c.text).join("\n").slice(-600))?.[1];
    expect(cursor).toBeDefined();
    open(SERVER, popup);
    expect((await call("log_read", { cursor })).content[0].text).toContain("Open popup in");
    expect((await call("mod")).content[0].text).toContain("Open popup in");
  });

  it("comes first on a lane refusal too", async () => {
    open(SERVER, popup);
    const call = await connect((s) => registerTools(s, { ...loadConfig(), clientProfilesRoot: join(home, "clients"), profile: undefined, lane: "W2" }));
    const r = await call("wb_watch", { action: "status" });
    expect(r.content[0].text).toContain("Missing Addon");
    expect(r.content.map((c) => c.text).join("\n")).toContain("Refused on lane W2");
  });

  it("names the stop action for a process this MCP started, and the game folder for the base game's addon", async () => {
    const pid = open(WORKBENCH, { ...popup, children: [{ hwnd: 7, cls: "Static", text: "Can't find '58D0FB3206B6F859' game addon! Check setup guidelines!" }] });
    launch.launched.set(pid, born);
    const [server, client] = [open(SERVER, popup), open(CLIENT, popup)];
    launch.launched.set(server, born);
    launch.launched.set(client, born + 1);
    const { text } = (await (await stub())("server")).content[0];
    expect(text).toContain(`Open popup in ${WORKBENCH} (PID ${pid}), started by this MCP.`);
    expect(text).toContain("end it with `wb_close`. 58D0FB3206B6F859 is the base game's own addon: start the program from the game folder");
    expect(text).toContain("end it with `server stop` or `mission_server stop`, whichever started it.");
    expect(text).toContain(`Open popup in ${CLIENT} (PID ${client}), not started by this MCP.`);
  });

  it("reads a Workbench on its own private desktop there", async () => {
    const pid = open(WORKBENCH, popup);
    const desktop = `Emcp-${"a".repeat(32)}`;
    mkdirSync(WORKBENCH_INSTANCES, { recursive: true });
    writeFileSync(pidInstanceFile(WORKBENCH_INSTANCES, pid), JSON.stringify({ kind: "workbench", pid, created: born, desktop }));
    try {
      await (await stub())("server");
      expect(sys.desktops).toContain(desktop);
    } finally {
      rmSync(pidInstanceFile(WORKBENCH_INSTANCES, pid), { force: true });
    }
  });

  it("is carried by every tool that can touch an Arma process", () => {
    const touching = TOOL_TABLE.map((t) => t.name).filter((n) => (/^(wb|runtime|capture)_/.test(n) && n !== "wb_knowledge") ||
      ["server", "game", "mission_server", "log_watch", "log_read", "script_errors", "script_check", "mod", "env_check", "mission_preflight", "scenario_create", "scenario_create_conflict", "game_duplicate"].includes(n));
    expect([...popups!.PROCESS_TOOLS].sort()).toEqual(touching.sort());
  });
});

describe("what is not a popup", () => {
  const editor = { hwnd: 1, cls: "Qt683QWindowIcon", text: "World Editor - CrashSite.ent*", visible: true, owner: 0 };
  it.each([
    ["no window yet", WORKBENCH, []],
    ["the main window", CLIENT, [{ hwnd: 1, cls: "Arma Reforger", text: "Arma Reforger", visible: true, owner: 0 }]],
    ["the input indicator", SERVER, [{ hwnd: 1, cls: "UAC_InputIndicatorOverlayWnd", text: "", visible: true }]],
    ["an editor window", WORKBENCH, [editor]],
    ["a hidden dialog", SERVER, [{ ...popup, visible: false }]],
    ["an unread window", SERVER, [{ ...popup, unread: true }]],
    ["a leak assert the watcher is about to answer", WORKBENCH, [{ ...popup, children: [{ hwnd: 6, cls: "Button", text: "&Ignore" }, { hwnd: 7, cls: "Static", text: LEAK_TEXT }] }]],
    ["a script authorization the watcher is about to answer", WORKBENCH, [{ ...editor, text: "Script Authorization Required" }]],
  ])("%s is not reported", async (name, image, wins) => {
    open(image, ...wins);
    sys.answers = () => name.includes("about to answer");
    const r = await (await stub())("server");
    expect(sys.reads).toBeGreaterThan(0);
    expect(r.content).toEqual([{ type: "text", text: "{\"ok\":true}" }]);
  });

  it("a script authorization gets one watcher tick before it is reported as unanswered", async () => {
    open(WORKBENCH, { ...editor, text: "Script Authorization Required" });
    const call = await stub({ autoWatch: true });
    expect((await call("server")).content).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6000 });
    expect((await call("server")).content[0].text).toContain("Script Authorization Required");
  });

  it.each([["no watcher is started", { autoWatch: false }], ["the lane has no watcher", { autoWatch: true, lane: "W2" }], ["the watcher leaves it open", { autoWatch: true, scriptAuth: "off" }]])("a script authorization is reported at once when %s", async (_, config) => {
    open(WORKBENCH, { ...editor, text: "Script Authorization Required" });
    expect((await (await stub(config))("server")).content[0].text).toContain("Script Authorization Required");
  });

  it("a dialog that comes back with the same window handle starts a new time", async () => {
    const pid = open(SERVER, popup);
    const call = await stub();
    await call("server");
    sys.wins.set(pid, []);
    await call("server");
    sys.wins.set(pid, [popup]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25_000 });
    expect((await call("server")).content[0].text).toContain("First seen now.");
  });

  it("a script authorization that nobody answered for 20 s is reported", async () => {
    const pid = open(WORKBENCH, { ...editor, text: "Script Authorization Required" });
    sys.answers = () => true;
    const call = await stub();
    await call("server");
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now + 25_000 });
    expect((await call("server")).content[0].text).toMatch(new RegExp(`PID ${pid}[\\s\\S]*Script Authorization Required[\\s\\S]*Open for at least 2[4-6] s`));
  });
});

describe("the check never breaks or delays a tool", () => {
  it("leaves a JSON block as it was, after the notice", async () => {
    open(SERVER, popup);
    const r = await (await stub())("server");
    expect(r.content).toHaveLength(2);
    expect(JSON.parse(r.content[1].text)).toEqual({ ok: true });
  });

  it("is skipped for a tool that touches no process", async () => {
    open(SERVER, popup);
    expect((await (await stub())("api_search")).content).toHaveLength(1);
    expect(sys.lists).toBe(0);
  });

  it("gives up after 0.5 s without a process list and 1.5 s without windows", async () => {
    const call = await stub();
    sys.list = () => new Promise(() => {});
    let start = performance.now();
    expect((await call("server")).content).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(1000);
    sys.list = undefined;
    open(SERVER, popup);
    sys.read = () => new Promise(() => {});
    start = performance.now();
    const other = await stub();
    expect((await other("server")).content).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(2500);
  });

  it.each([
    ["process list", () => { sys.list = async () => { throw new Error("no list"); }; }],
    ["window read", () => { sys.read = async () => { throw new Error("no windows"); }; }],
    ["window reply", () => { sys.read = async () => ({ unavailable: "busy" }); }],
  ])("returns the plain reply when the %s fails", async (_, breakIt) => {
    open(SERVER, popup);
    breakIt();
    expect((await (await stub())("server")).content).toEqual([{ type: "text", text: "{\"ok\":true}" }]);
  });

  it("does one check for parallel calls", async () => {
    open(SERVER);
    const call = await stub();
    const all = await Promise.all(Array.from({ length: 8 }, () => call("server")));
    expect(all.every((r) => r.content.length === 1)).toBe(true);
    expect(sys.lists).toBeLessThan(8);
  });

  it("drops a popup that the call itself ended, and reads again after a long call", async () => {
    const pid = open(SERVER, popup);
    const ended = await stub({}, async () => {
      await new Promise((r) => setTimeout(r, 100));
      sys.wins.set(pid, []);
      return { content: [{ type: "text", text: "stopped" }] };
    });
    expect((await ended("server")).content).toEqual([{ type: "text", text: "stopped" }]);
    const long = await stub({}, async () => {
      await new Promise((r) => setTimeout(r, 2100));
      sys.wins.set(pid, [popup]);
      return { content: [{ type: "text", text: "waited" }] };
    });
    expect((await long("server")).content).toHaveLength(2);
  }, 15_000);
});

it("an HTTP profile is told only about a Workbench recorded for that profile", async () => {
  const call = await stub({ profile: "one" });
  const pid = open(WORKBENCH, popup);
  open(SERVER, popup);
  expect((await call("server")).content).toHaveLength(1);
  expect(sys.lists).toBe(0);
  launch.launched.set(pid, born);
  mkdirSync(WORKBENCH_INSTANCES, { recursive: true });
  const record = (profile: string) => writeFileSync(pidInstanceFile(WORKBENCH_INSTANCES, pid), JSON.stringify({ kind: "workbench", pid, created: born, profile }));
  record("two");
  expect((await call("server")).content).toHaveLength(1);
  record("one");
  const { text } = (await call("server")).content[0];
  expect(text).toContain(`PID ${pid}`);
  expect(text).not.toContain(SERVER);
  rmSync(pidInstanceFile(WORKBENCH_INSTANCES, pid), { force: true });
});

describe("log_watch wait", () => {
  const p = (n: number) => String(n).padStart(2, "0");
  const named = (ms: number) => {
    const d = new Date(ms);
    return `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  };
  const wait = (profile: string, extra = {}) => {
    let handler!: (a: Record<string, unknown>) => Promise<Reply>;
    registerLogWatch({ registerTool: (_n: string, _d: unknown, h: typeof handler) => { handler = h; } } as never,
      { serverProfilePath: profile, clientProfilesRoot: join(home, "clients"), projectPath: join(home, "projects"), logRoots: [home] } as Config);
    return handler({ action: "wait", source: "server", instance: "default", file: "console", match: "any", timeoutSec: 12, maxRows: 200, patterns: [{ name: "x", regex: "never" }], ...extra });
  };
  const status = (r: Reply) => JSON.parse(/```json\n([\s\S]*)\n```/.exec(r.content[0].text)![1]).status;
  const profileWith = (name: string) => {
    const profile = join(home, name);
    const dir = join(profile, "logs", named(born));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "console.log"), "start\n");
    return profile;
  };

  it("ends within 10 s on a popup in the process whose log it follows", { timeout: 20_000 }, async () => {
    const profile = profileWith("followed");
    open(SERVER, popup);
    sys.cmd = `"C:\\x\\${SERVER}" -profile ${profile}`;
    const start = Date.now();
    expect(status(await wait(profile))).toBe("popup");
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it.each(["-profile=", "-logsDir "])("ends on it when the command line has %s", { timeout: 20_000 }, async (arg) => {
    const profile = profileWith(`form${arg.trim().length}`);
    const plain = join(home, "plain-logs");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "console.log"), "start\n");
    open(SERVER, popup);
    sys.cmd = `"C:\\x\\${SERVER}" ${arg}${arg === "-profile=" ? profile : plain}`;
    expect(status(await (arg === "-profile=" ? wait(profile) : wait(plain, { source: "path", path: join(plain, "console.log") })))).toBe("popup");
  });

  it("ends on it when a client in its default profile has not written the file yet", { timeout: 20_000 }, async () => {
    const dir = join(myGamesDir(), "ArmaReforger", "logs", named(born));
    mkdirSync(dir, { recursive: true });
    open(CLIENT, popup);
    sys.cmd = `"C:\\x\\${CLIENT}" -addons A`;
    expect(status(await wait(join(home, "unused"), { source: "path", path: dir, file: "error" }))).toBe("popup");
  });

  it("does not end on it when the missing file belongs to an older run in the same profile", { timeout: 20_000 }, async () => {
    const profile = join(home, "older");
    const dir = join(profile, "logs", named(born - 86_400_000));
    mkdirSync(dir, { recursive: true });
    open(SERVER, popup);
    sys.cmd = `"C:\\x\\${SERVER}" -profile ${profile}`;
    expect(status(await wait(profile, { source: "path", path: dir, file: "error", timeoutSec: 6 }))).not.toBe("popup");
  });

  it("ends on it too when the followed file is not there yet", { timeout: 20_000 }, async () => {
    const profile = profileWith("no-script-log");
    open(SERVER, popup);
    sys.cmd = `"C:\\x\\${SERVER}" -profile ${profile}`;
    expect(status(await wait(profile, { file: "script" }))).toBe("popup");
  });

  it.each([
    ["another server's popup", SERVER, () => join(home, "elsewhere")],
    ["a client's popup", CLIENT, (profile: string) => profile],
  ])("waits its time out on %s, also when pid names it", { timeout: 20_000 }, async (_, image, at) => {
    const profile = profileWith(`other-${image}`);
    open(image, popup);
    sys.rows[0].pid = process.pid;
    sys.wins.set(process.pid, [popup]);
    sys.cmd = `"C:\\x\\${image}" -profile ${at(profile)}`;
    expect(status(await wait(profile, { timeoutSec: 6, pid: process.pid }))).toBe("timeout");
  });
});

it("a watched launch counts as started by this MCP", () => {
  const watch = launch.watchLaunch({ pid: 4_100_000, created: 1000 }, {}, { snapshot: (async () => []) as typeof launchProcessSnapshot, windows: (async () => ({ rows: [] })) as never, end: (async () => {}) as never });
  watch.stop();
  expect(launch.launched.get(4_100_000)).toBe(1000);
});
