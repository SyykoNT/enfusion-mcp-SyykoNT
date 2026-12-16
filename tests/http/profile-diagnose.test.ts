import { afterAll, afterEach, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PINNED_PROFILE_TOOLS, PINNED_WITHOUT_WRITE_ROOTS } from "../helpers/profile-tools.js";
import { encodePascalString } from "../../src/workbench/protocol.js";
import type { OwnershipDeps } from "../../src/utils/instances.js";
import type { WorkbenchClient as ClientType } from "../../src/workbench/client.js";

const probes = vi.hoisted(() => ({
  ownership: undefined as OwnershipDeps | undefined,
  processes: undefined as ClientType["reloadProbe"]["processes"] | undefined,
}));
vi.mock("../../src/workbench/client.js", async (orig) => {
  const actual = await orig<typeof import("../../src/workbench/client.js")>();
  return {
    ...actual,
    WorkbenchClient: class extends actual.WorkbenchClient {
      constructor(...args: ConstructorParameters<typeof actual.WorkbenchClient>) {
        super(...args);
        const ownership = this.ownership;
        this.ownership = () => ({ ...ownership(), ...probes.ownership });
        if (probes.processes) this.reloadProbe.processes = probes.processes;
      }
    },
  };
});

const child = vi.hoisted(() => vi.fn((...args: unknown[]) => {
  const done = args.at(-1);
  if (typeof done === "function") return done(null, "");
  if (args[0] === "tasklist") return '"ArmaReforgerWorkbenchSteamDiag.exe","42"';
  if (args[0] === "pgrep") return "42";
  if (args[0] === "powershell" || args[0] === "ps") return "";
  if (/[\\/]powershell\.exe$/.test(String(args[0])) && (args[2] as { env?: NodeJS.ProcessEnv })?.env?.EMCP_LOG_CHECK)
    return "";
  if (args[0] === "reg") return "";
  throw Error(`unexpected child: ${args[0]}`);
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  exec: child, execSync: child, execFile: child, execFileSync: child, spawn: child, spawnSync: child, fork: child,
}));

const attach = vi.hoisted(() => vi.fn(async () => ({ ok: true, text: "fixture attach" })));
const windows = vi.hoisted(() => vi.fn(async () => []));
const press = vi.hoisted(() => vi.fn());
const cleanupWatch = vi.hoisted(() => vi.fn());
vi.mock("../../src/watchdog/auto-attach.js", async (orig) => ({ ...await orig<typeof import("../../src/watchdog/auto-attach.js")>(), ensureWatched: attach }));
vi.mock("../../src/watchdog/probe.js", async (orig) => ({ ...await orig<typeof import("../../src/watchdog/probe.js")>(), probeDialogs: windows, answerDialog: press, dismissLeakAssert: press }));
vi.mock("../../src/utils/held-files.js", async (orig) => ({ ...await orig<typeof import("../../src/utils/held-files.js")>(), homeRemove: cleanupWatch }));
const watchEffects = [attach, windows, press, cleanupWatch];

const home = mkdtempSync(join(tmpdir(), "emcp-profile-diag-"));
for (const k of Object.keys(process.env)) if (k.startsWith("ENFUSION_")) vi.stubEnv(k, undefined);
vi.stubEnv("HOME", home);
vi.stubEnv("USERPROFILE", home);
const { loadConfig } = await import("../../src/config.js");
const { registerTools } = await import("../../src/server.js");
const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { stamp, WATCH_DIR } = await import("../../src/watchdog/wb-watch.js");
const { pidInstanceFile, WORKBENCH_INSTANCES } = await import("../../src/utils/instances.js");
const { STOCK_WORKBENCH_EXE } = await import("../../src/utils/workbench-image.js");
mkdirSync(WATCH_DIR, { recursive: true });
const watchState = (port: number) => writeFileSync(join(WATCH_DIR, "42.json"), JSON.stringify({
  pid: 42, watcherPid: 43, state: "blocked_dialog", since: 1000, updated: 1000, lastLines: [], actions: ["foreign watch action"],
  dialog: { title: "foreign dialog title", text: "foreign dialog text" }, owned: true, dismiss: "never", autoRecover: false,
  host: "127.0.0.1", port, started: 1, stockImage: true,
}));
watchState(1);
writeFileSync(join(WATCH_DIR, "77.json"), "not JSON");
const withheld = "- Watch details are withheld under a profile. Use a stdio session to see them. On W1, wb_launch can start a profile-mode watcher after a verified start.";

function seedWatchEvent(port = 1) {
  appendFileSync(join(WATCH_DIR, "events.jsonl"), `${JSON.stringify({ t: Date.now(), pid: 42, kind: "dialog", action: "foreign watch event", host: "127.0.0.1", port, started: 1 })}\n`);
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  probes.ownership = undefined;
  probes.processes = undefined;
  for (const close of cleanup.splice(0).reverse()) await close();
  child.mockClear();
  for (const effect of watchEffects) effect.mockClear();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function endpoint(reply: Buffer | "silent" | "absent") {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (s) => {
    sockets.add(s);
    s.once("data", () => { if (Buffer.isBuffer(reply)) s.end(reply); });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((ok) => { for (const s of sockets) s.destroy(); server.close(() => ok()); });
  if (reply === "absent") await close();
  else cleanup.push(close);
  return port;
}

async function connect(profile: string | undefined, lane: "W1" | "W2", port: number, projectPath = home, writeRoots?: string[]) {
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, { ...loadConfig(), profile, lane, writeRoots, workbenchHost: "127.0.0.1", workbenchPort: port, projectPath, workbenchPath: home, autoWatch: profile !== undefined });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await server.connect(far);
  await client.connect(near);
  cleanup.push(() => client.close());
  return client;
}

async function session(profile: string | undefined, lane: "W1" | "W2", port: number, writeRoots?: string[]) {
  const client = await connect(profile, lane, port, home, writeRoots);
  const tools = (await client.listTools()).tools.map(t => t.name);
  expect(tools).toContain("wb_diagnose");
  if (profile !== undefined) {
    expect(tools.sort()).toEqual(writeRoots?.length ? PINNED_PROFILE_TOOLS : PINNED_WITHOUT_WRITE_ROOTS);
    const launch = await client.callTool({ name: "wb_launch", arguments: {} });
    expect(launch.isError).toBe(true);
    expect((launch.content as { text: string }[])[0].text).toMatch(/^\*\*Refused\*\*/);
    for (const args of [{ action: "start", pid: 42 }, { action: "stop", pid: 42 }, { action: "answer", pid: 42, choice: "yes", reason: "fixture" }]) {
      await expect(client.callTool({ name: "wb_watch", arguments: args })).rejects.toThrow("Tool wb_watch is not available in profile sessions");
    }
    await expect(client.callTool({ name: "wb_dialog_action", arguments: {} })).rejects.toThrow("Tool wb_dialog_action is not available in profile sessions");
  }
  return async (name = "wb_diagnose") => {
    const reply = await client.callTool({ name, arguments: {} });
    expect(reply.isError).not.toBe(true);
    return (reply.content as { text: string }[])[0].text;
  };
}

it.each(["ambiguous", "decided"] as const)("keeps other profiles' Workbench identities out of %s replies", async (choice) => {
  const ok = Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]);
  const started = new Date(2026, 0, 5, 12).getTime();
  const owner = { pid: process.pid, created: started - 10_000 };
  const decided = choice === "decided";
  const fixture = join(home, choice);
  const root = join(WORKBENCH_INSTANCES, choice);
  mkdirSync(root, { recursive: true });
  const runs = await Promise.all((["alpha", "beta"] as const).map(async (profile, i) => {
    const lane: "W1" | "W2" = i ? "W2" : "W1";
    const logHome = decided ? join(fixture, lane) : fixture;
    const created = started + i * (decided ? 10_000 : 1);
    const logFolder = join(logHome, "logs", `logs_${stamp(created)}`);
    const marker = `private-log-marker-${i ? "cobalt" : "saffron"}`;
    mkdirSync(logFolder, { recursive: true });
    if (decided || i === 0) writeFileSync(join(logFolder, "console.log"), `12:00:01.000 SCRIPT    (E): ${marker}\n`);
    const projectPath = join(logHome, profile);
    const addon = join(projectPath, `${profile}-private-addon`);
    const pid = 71000101 + i, watcherPid = 81000101 + i;
    const port = await endpoint(ok);
    const proc = { pid, ppid: owner.pid, cmd: "", exe: STOCK_WORKBENCH_EXE, created };
    mkdirSync(addon, { recursive: true });
    const gproj = join(addon, "addon.gproj");
    writeFileSync(pidInstanceFile(root, pid), JSON.stringify({
      kind: "workbench", name: "Workbench", profile, lane, pid, port, gproj, exe: proc.exe,
      startedAt: created, created, logsDir: logFolder, ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created,
    }));
    writeFileSync(join(WATCH_DIR, `${pid}.json`), JSON.stringify({
      pid, watcherPid, state: i ? "blocked_dialog" : "healthy", updated: created, actions: [],
      lastLines: [`Workbench on ${port}, addon ${addon}`],
    }));
    return { profile, lane, projectPath, addon, pid, watcherPid, port, proc, logFolder, marker };
  }));
  probes.ownership = {
    platform: "win32", owner, root,
    listeners: async () => JSON.stringify(runs.map(r => ({ LocalPort: r.port, OwningProcess: r.pid }))),
    proc: async pid => runs.find(r => r.pid === pid)?.proc,
  };
  probes.processes = async () => runs.map(r => r.proc);
  const clients = await Promise.all(runs.map(r => connect(r.profile, r.lane, r.port, r.projectPath)));
  const tools = [
    ["wb_diagnose", {}],
    ["log_sessions", {}],
    ["log_read", { source: "workbench" }],
    ["log_watch", { source: "workbench", extract: ["(?<marker>private-log-marker-[a-z]+)"] }],
    ["script_errors", { source: "workbench" }],
  ] as const;
  for (const [i, client] of clients.entries()) {
    const own = runs[i], other = runs[1 - i];
    const listed = (await client.listTools()).tools.map(t => t.name);
    for (const [name, args] of tools) {
      expect(listed).toContain(name);
      const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 })
        .catch(error => { throw new Error(`${own.profile} / ${name}: ${error}`, { cause: error }); });
      const whole = JSON.stringify(reply).replace(/[\\/]+/g, "/");
      const context = `${own.profile} / ${name}`;
      if (name === "wb_diagnose") {
        expect(reply.isError).not.toBe(true);
        expect(whole).toContain(`127.0.0.1:${own.port}`);
      }
      if ("source" in args) {
        if (decided) {
          expect.soft(reply.isError, `${context}: ${whole}`).not.toBe(true);
          expect.soft(whole, context).toContain(`Workbench log: ${own.logFolder.replace(/[\\/]+/g, "/")}`);
          expect.soft(whole, context).toContain(own.marker);
        } else {
          expect.soft(reply.isError, context).toBe(true);
          expect.soft(whole, context).toContain("ambiguous start times");
          expect.soft(whole, context).not.toContain("private-log-marker-");
        }
      }
      const hidden = [
        other.pid, other.watcherPid, other.port, other.addon, other.proc.created, new Date(other.proc.created).toISOString(),
        other.profile, other.logFolder, ...(decided ? [other.marker] : []),
      ];
      for (const value of hidden) {
        expect.soft(whole, context).not.toContain(String(value).replace(/[\\/]+/g, "/"));
      }
    }
  }
});

it.each([false, true])("pings each profile and withholds watch details (write roots: %s)", async (writers) => {
  const ok = Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]);
  const ports = await Promise.all([endpoint(ok), endpoint(encodePascalString("not existing Net API function"))]);
  const writeRoots = writers ? [home] : undefined;
  const calls = await Promise.all([session("alpha", "W1", ports[0], writeRoots), session("beta", "W2", ports[1], writeRoots)]);
  seedWatchEvent();
  child.mockClear();
  const pidProbe = vi.spyOn(process, "kill").mockImplementation(() => true);
  const reports = await Promise.all(calls.map(call => call()));
  expect(child.mock.calls).toEqual([]);
  expect(pidProbe).not.toHaveBeenCalled();
  for (const effect of watchEffects) expect(effect).not.toHaveBeenCalled();
  for (const [i, name] of ["alpha", "beta"].entries()) {
    expect(reports[i]).toContain(`**Profile:** ${name}`);
    expect(reports[i]).toContain(`- **Toolset:** all, ${writers ? 26 : 18} tools`);
    expect(reports[i]).toContain(`**Lane:** W${i + 1} (port ${ports[i]} `);
    expect(reports[i]).toContain(`**NET API:** 127.0.0.1:${ports[i]}`);
    expect(reports[i]).toContain(i ? "HANDLERS NOT LOADED" : "CONNECTED. EMCP_WB_Ping responded.");
    expect(reports[i]).toContain("process probes not run under a profile");
    expect(reports[i].split("### Watchdog\n")[1]).toBe(withheld);
    expect(reports[i]).not.toContain("PID 42");
    expect(reports[i]).not.toMatch(/blocked_dialog|BLOCKED/);
    expect(reports[i]).not.toContain("77.json");
    expect(reports[i]).not.toMatch(/foreign (watch|dialog)/);
    expect(reports[i]).not.toMatch(/\n---\n|`Watchdog:/);
  }
});

it("W4: profile prefab array and entity reads reach NET API without starting a watch check or helper", async () => {
  const port = await endpoint(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]));
  const client = new WorkbenchClient("127.0.0.1", port, { ...loadConfig(), profile: "alpha", autoWatch: true, lane: "W1" });
  const watch = vi.spyOn(client, "watchCheck");
  child.mockClear();
  await expect(client.rawCall("EMCP_WB_Prefabs", { action: "listArrayItems" })).resolves.toEqual({ status: "ok" });
  await expect(client.rawCall("EMCP_WB_ListEntities")).resolves.toEqual({ status: "ok" });
  expect(watch).not.toHaveBeenCalled();
  expect(child).not.toHaveBeenCalled();
});

it("shows a stdio session the watch report of its port, and no unreadable state it cannot attribute", async () => {
  const ok = Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]);
  const port = await endpoint(ok);
  watchState(port);
  const call = await session(undefined, "W1", port);
  vi.spyOn(process, "kill").mockImplementation(() => true);
  seedWatchEvent(port);
  const watch = (await call()).split("### Watchdog\n")[1];
  expect(watch).toContain("PID 42");
  expect(watch).toContain("BLOCKED by dialog");
  expect(watch).not.toContain("77.json");
  expect(watch).toContain("foreign dialog text");
  expect(watch).toContain("foreign watch action");
  expect(watch).not.toContain("withheld");
  expect(await call("wb_state")).toContain("`Watchdog: foreign watch event`");
});

it.each(([
  ["absent", "CONNECTION REFUSED"], ["foreign", "Status:** ERROR"], ["silent", "Status:** TIMEOUT"],
] as const).flatMap(([kind, status]) => [false, true].map((writers) => [kind, status, writers] as const)))(
  "reports a %s endpoint (%s, writer roots: %s) without a process or dialog probe",
  async (kind, status, writers) => {
  const port = await endpoint(kind === "foreign" ? Buffer.from("not a NET API reply") : kind);
  const calls = await Promise.all([session("alpha", "W1", port, writers ? [home] : undefined), session("beta", "W2", port, writers ? [home] : undefined)]);
  child.mockClear();
  const pidProbe = vi.spyOn(process, "kill").mockImplementation(() => true);
  const texts = await Promise.all(calls.map((call) => call()));
  expect(child.mock.calls).toEqual([]);
  expect(pidProbe).not.toHaveBeenCalled();
  for (const text of texts) {
    expect(text).toContain(status);
    expect(text.split("### Watchdog\n")[1]).toBe(withheld);
    expect(text).not.toMatch(/foreign (watch|dialog)|PID 42/);
  }
});

it("lists installed handlers without a process and refuses a linked addon by name", async () => {
  const call = await session("alpha", "W1", await endpoint("absent"));
  const folder = join(home, "ModA", "Scripts", "WorkbenchGame", "EnfusionMCP");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "EMCP_WB_Ping.c"), "");
  child.mockClear();
  expect(await call()).toContain(join(home, "ModA"));
  const link = join(home, "ModB");
  symlinkSync(join(home, "ModA"), link, "junction");
  try {
    const text = await call();
    expect(text).toContain("**Installed in mods:** not checked:");
    expect(text).toContain(`${link} is a junction`);
  } finally {
    if (process.platform === "win32") rmdirSync(link);
    else rmSync(link);
    rmSync(join(home, "ModA"), { recursive: true });
  }
  expect(child.mock.calls).toEqual([]);
});
