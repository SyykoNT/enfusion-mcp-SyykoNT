import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig, plainLogTree } from "../../src/config.js";
import { registerTools } from "../../src/server.js";
import { pidInstanceFile, type Instance } from "../../src/utils/instances.js";
import { stamp } from "../../src/watchdog/wb-watch.js";
import { STOCK_WORKBENCH_EXE } from "../../src/utils/workbench-image.js";

vi.mock("../../src/config.js", async original => ({
  ...await original<typeof import("../../src/config.js")>(),
  plainLogTree: vi.fn(),
}));

const created = new Date(2026, 0, 5, 12).getTime();
const owner = { pid: process.pid, created: created - 10_000 };
const run = (profile: string, pid: number, port: number, offset: number) => ({
  profile, port, pid, created: created + offset, ppid: owner.pid, cmd: "", exe: STOCK_WORKBENCH_EXE,
});
const a = run("alpha-private", 71000101, 54101, 0);
const b = run("beta-private", 71000202, 54202, 1000);
const logName = (t: number) => `logs_${stamp(t)}`;
const readers = [
  { name: "log_read", args: { source: "workbench", from: "start" }, missing: "No console.log there" },
  { name: "log_watch", args: { source: "workbench", action: "scan" }, missing: "No console.log yet" },
  { name: "log_watch", args: { source: "workbench", action: "wait", from: "start", timeoutSec: 1, patterns: [{ name: "hit", regex: "OWN" }] }, missing: "No console.log yet" },
  { name: "script_errors", args: { source: "workbench" }, missing: "No error.log or console.log" },
] as const;

let root: string, logs: string, live: ReturnType<typeof run>[], listeners: { OwningProcess: number; LocalPort: number }[];
const clients: Client[] = [];
const addon = (r: typeof a) => join(root, r.profile, "private-addon.gproj");
const folder = (t: number) => join(logs, logName(t));
const text = (reply: unknown) => (reply as { content: { text: string }[] }).content[0].text;
const record = (r: typeof a, extra: Partial<Instance> = {}) => {
  const file = pidInstanceFile(root, r.pid);
  writeFileSync(file, JSON.stringify({
    ...r, kind: "workbench", lane: "W1", startedAt: r.created, gproj: addon(r), logsDir: folder(r.created),
    ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created, ...extra,
  }));
  return file;
};
const put = (t: number, line?: string) => {
  mkdirSync(folder(t), { recursive: true });
  if (line) writeFileSync(join(folder(t), "console.log"), line + "\n");
};
const omit = (reply: unknown, r = b) => {
  const whole = JSON.stringify(reply).replace(/[\\/]+/g, "/");
  for (const value of [r.pid, r.port, r.created, r.profile, addon(r), folder(r.created)]) {
    expect(whole).not.toContain(String(value).replace(/[\\/]+/g, "/"));
  }
};
async function session(r = a, profile: string | undefined = r.profile) {
  const server = new McpServer({ name: "log-reader-test", version: "1" });
  registerTools(server, { ...loadConfig(), profile: profile || undefined, lane: "W1", workbenchHost: "127.0.0.1",
    workbenchPort: r.port, projectPath: join(root, "projects"), autoWatch: false, logRoots: [logs] });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "log-reader-test", version: "1" });
  clients.push(client);
  await server.connect(far);
  await client.connect(near);
  return client;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "profile-log-readers-"));
  logs = join(root, "logs");
  for (const key of Object.keys(process.env)) if (key.startsWith("ENFUSION_")) vi.stubEnv(key, undefined);
  vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", root);
  vi.mocked(plainLogTree).mockReset();
  live = [a, b];
  listeners = live.map(r => ({ OwningProcess: r.pid, LocalPort: r.port }));
  record(a); record(b);
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

vi.mock("../../src/workbench/client.js", async original => {
  const actual = await original<typeof import("../../src/workbench/client.js")>();
  return { ...actual, WorkbenchClient: class extends actual.WorkbenchClient {
    constructor(...args: ConstructorParameters<typeof actual.WorkbenchClient>) {
      super(...args);
      const ownership = this.ownership;
      this.ownership = () => ({
        ...ownership(), platform: "win32", root, owner,
        listeners: async () => JSON.stringify(listeners.length ? listeners : [{ OwningProcess: 1, LocalPort: 80 }]),
        proc: async pid => live.find(r => r.pid === pid),
      });
      this.reloadProbe.processes = async () => live;
      this.reloadProbe.proc = async pid => {
        const r = live.find(r => r.pid === pid);
        return r ? { state: "alive", created: r.created } : { state: "absent" };
      };
    }
  } };
});

describe.each(readers)("$name ($args.action)", reader => {
  const call = (client: Client, extra = {}) => client.callTool({ name: reader.name, arguments: { ...reader.args, ...extra } });
  it("I1 and I2 isolate close starts in two profiles on the same lane", async () => {
    put(a.created);
    const [alpha, beta] = await Promise.all([session(a), session(b)]);
    for (const [client, own, other] of [[alpha, a, b], [beta, b, a]] as const) {
      const reply = await call(client);
      expect(reply.isError).toBe(true);
      expect(text(reply)).toContain(`ambiguous start times: PIDs ${own.pid}; 1 other Workbench process not shown`);
      expect(text(reply)).toContain("Candidates: none");
      omit(reply, other);
    }
  });
  it.each(["no record", "no profile", "wrong creation time"])("I3 counts a close start with %s", async kind => {
    if (kind === "no record") rmSync(pidInstanceFile(root, b.pid));
    else if (kind === "no profile") record(b, { profile: undefined });
    else record(b, { profile: a.profile, created: b.created + 60_000 });
    put(a.created);
    const reply = await call(await session());
    expect(text(reply)).toContain(`PIDs ${a.pid}; 1 other Workbench process not shown`);
    omit(reply);
  });
  it("I4 matches the complete stdio fixtures", async () => {
    put(a.created);
    const client = await session(a, "");
    for (const reason of [`started by profile "${a.profile}"`, `ambiguous start times: PIDs ${a.pid}, ${b.pid}`]) {
      const expected = { content: [{ type: "text", text: `Workbench log not decided: ${reason}. Candidates: ${folder(a.created)}` }], isError: true };
      expect(JSON.stringify(await call(client))).toBe(JSON.stringify(expected));
      record(a, { profile: undefined }); record(b, { profile: undefined });
    }
  });
  it("I5 names the decided live log and omits the foreign folder and contents", async () => {
    live[1] = { ...b, created: b.created + 20_000 };
    record(live[1]);
    put(a.created, "10:00:00.000 SCRIPT    (E): OWN");
    put(live[1].created, "10:00:00.000 SCRIPT    (E): FOREIGN");
    const reply = await call(await session());
    expect(reply.isError).not.toBe(true);
    expect(text(reply)).toContain(`Workbench log: ${folder(a.created)} (start-time match,`);
    expect(text(reply)).not.toContain("FOREIGN");
    omit(reply, live[1]);
  });
  it("I5 names only the decided folder if the log file is missing", async () => {
    live.pop();
    record(b, { created: b.created + 20_000 });
    put(a.created);
    put(b.created + 20_000);
    const reply = await call(await session());
    expect(text(reply)).toContain(`Workbench log: ${folder(a.created)} (start-time match,`);
    expect(text(reply)).toContain(reader.missing);
    omit(reply, { ...b, created: b.created + 20_000 });
  });
  it.each([0, 2])("I5 reports %i matching folders without listing them", async matches => {
    put(b.created + 20_000);
    if (matches) { put(a.created); put(b.created); }
    const reply = await call(await session());
    expect(text(reply)).toContain(`found ${matches} matching folders: PIDs ${a.pid}; 1 other Workbench process not shown`);
    if (!matches && "patterns" in reader.args) expect(text(reply)).toContain('"status": "no-log"');
    expect(text(reply)).toContain("Candidates: none");
    expect(text(reply)).not.toContain(folder(b.created + 20_000));
    omit(reply);
  });
  it("I5 counts undated and live foreign starts once each", async () => {
    const file = record(b, { created: undefined });
    utimesSync(file, new Date(created), new Date(created));
    const orphan = pidInstanceFile(root, 71000303);
    writeFileSync(orphan, "{");
    utimesSync(orphan, new Date(created), new Date(created));
    put(a.created);
    const reply = await call(await session());
    expect(text(reply)).toContain(`undated launch records: PIDs ${a.pid}; 2 other Workbench processes not shown`);
    expect(text(reply)).not.toContain(basename(orphan));
    omit(reply);
  });
  it("I5 counts ambiguous same-port listeners and omits the foreign PID", async () => {
    listeners[1].LocalPort = a.port;
    put(b.created);
    const reply = await call(await session());
    expect(text(reply)).toContain(`ambiguous Workbench listeners: PIDs ${a.pid}; 1 other Workbench process not shown`);
    omit(reply);
  });
  it("I5 refuses a foreign listener without naming its profile, PID or folders", async () => {
    listeners[0].OwningProcess = b.pid;
    put(b.created);
    const reply = await call(await session());
    expect(text(reply)).toContain("the listener is not an owned Workbench; 1 other Workbench process not shown");
    omit(reply);
  });
  it("I5 withholds raw listener rows and filesystem errors", async () => {
    const client = await session();
    const original = listeners[0];
    listeners[0] = { OwningProcess: b.pid, LocalPort: b.profile as unknown as number };
    const unreadable = await call(client);
    expect(text(unreadable)).toContain("listener could not be verified");
    omit(unreadable);
    listeners[0] = original;
    live.pop();
    record(b, { created: b.created + 20_000 });
    put(a.created);
    vi.mocked(plainLogTree).mockImplementationOnce(() => { throw new Error(addon(b)); });
    const failed = await call(client);
    expect(text(failed)).toContain("log evidence could not be read");
    omit(failed);
  });
  it("I5 does not name a rejected log file or its hard-link target", async () => {
    live.pop();
    const other = { ...b, created: b.created + 20_000 };
    record(other);
    put(a.created);
    put(other.created, "FOREIGN");
    linkSync(join(folder(other.created), "console.log"), join(folder(a.created), "console.log"));
    const reply = await call(await session());
    expect(reply.isError).toBe(true);
    expect(text(reply)).toContain(`${reader.name} failed:`);
    expect(text(reply)).not.toContain(folder(a.created));
    expect(text(reply)).not.toContain("FOREIGN");
    omit(reply, other);
  });
  it("I5 counts same-port foreign history when there is no own run", async () => {
    listeners = [];
    live = [];
    rmSync(pidInstanceFile(root, a.pid));
    record(b, { port: a.port });
    put(b.created, "FOREIGN");
    const reply = await call(await session());
    expect(text(reply)).toContain("no recorded Workbench run; 1 other Workbench process not shown");
    omit(reply);
  });
  it("I5 does not let explicit selections bypass launch ownership", async () => {
    put(b.created, "FOREIGN");
    const client = await session();
    const file = join(folder(b.created), "console.log");
    const overrides = reader.name === "log_read" ? [{ path: file }, { session: logName(b.created) }, { source: logs }]
      : reader.name === "log_watch" ? [{ source: "path", path: file }]
      : [{ logPath: file }, { source: "server", logPath: file }];
    for (const args of overrides) {
      const reply = await call(client, args);
      expect(reply.isError).toBe(true);
      expect(text(reply)).toContain("not available under a profile");
      expect(text(reply)).not.toContain("FOREIGN");
      omit(reply);
    }
  });
});

it("I5 script_errors names only verified history in a multi-session summary", async () => {
  const ended = { ...a, pid: 71000100, created: a.created - 20_000 };
  live = [a];
  record(ended);
  record(b, { port: a.port, created: a.created - 10_000 });
  put(a.created, "10:00:00.000 SCRIPT    (E): OWN");
  put(ended.created, "10:00:00.000 SCRIPT    (E): OLD OWN");
  put(a.created - 10_000, "10:00:00.000 SCRIPT    (E): FOREIGN");
  const reply = await (await session()).callTool({ name: "script_errors", arguments: { sessions: 3 } });
  expect(reply.isError).not.toBe(true);
  expect(text(reply)).toContain("2 of 3 requested sessions found");
  expect(text(reply)).toContain("1 other Workbench process not shown");
  expect(text(reply)).toContain(folder(ended.created));
  expect(text(reply)).not.toContain("FOREIGN");
  omit(reply, { ...b, created: a.created - 10_000 });
});

it("I5 log_watch does not name competing folders when newerThan rejects the own run", async () => {
  live = [a];
  record(b, { created: b.created + 20_000 });
  put(a.created);
  put(b.created + 20_000);
  const reply = await (await session()).callTool({ name: "log_watch", arguments: { source: "workbench", newerThan: a.created + 1 } });
  expect(text(reply)).toBe(`Workbench log not decided: run before newerThan. Candidates: ${folder(a.created)}`);
  omit(reply, { ...b, created: b.created + 20_000 });
});
