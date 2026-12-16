import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Config } from "../../src/config.js";
import { rmSync } from "../helpers/rm-tree.js";
import { writeRecord } from "../helpers/write-record.js";
import { laneSpawn } from "../helpers/launch.js";
import { fileURLToPath } from "node:url";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-wire-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const signals = vi.hoisted(() => [] as unknown[][]);
const timing = vi.hoisted(() => ({ fast: false }));
vi.mock("../../src/utils/process.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/process.js")>();
  return { ...real, sleep: (ms: number) => real.sleep(timing.fast && ms === 500 ? 25 : ms),
    killPids: (...a: unknown[]) => void signals.push(a) };
});

const root = mkdtempSync(join(tmpdir(), "emcp-wire-"));
const ent = join(root, "W.ent");
const NOW = { status: "ok", mode: "no_world" };
const EDIT = { status: "ok", mode: "edit", isPrefabEditMode: false };
const WORLD = { status: "ok", worldPath: "$T:W.ent", absPath: ent, prefabEditMode: false, gameMode: false, entityCount: 3 };
const NONE = { ...WORLD, worldPath: "", absPath: "", entityCount: 0 };
const OK = { status: "ok" };
const ERROR = { status: "error", message: "test error" };
const UNKNOWN = "the world state is unknown";
const PENDING = "a layer made by this MCP is pending";
const DIRTY = "the world title shows unsaved changes";
const CHANGED = "the world changed during the close";
const DISCARDED = "unsaved edits were discarded (force=true)";
const FINAL_UNKNOWN = "the final check did not confirm the world";
const SENT = "exit request was sent and the run is still present";
const LOST = "no usable reply came back; the run is no longer present (cause not verified)";
const WRONG = "the reply received did not confirm the exit";
const UNCERTAIN = "a read-only check was attempted, but its delivery is unknown";
const world = [EDIT, WORLD];
const none = [NOW, NOW, NONE];

function hashTree(path: string) {
  return readdirSync(path, { recursive: true, withFileTypes: true }).map((e) => {
    const file = join(e.parentPath, e.name);
    return [file, e.isFile() ? createHash("sha256").update(readFileSync(file)).digest("hex") : "dir"];
  });
}

const loopbackSocket: typeof closeSocket = (port, request, ms, _limit, verify, authorize) =>
  new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let wrote = false;
    const reply: Buffer[] = [];
    const finish = (r: Awaited<ReturnType<typeof closeSocket>>) => {
      clearTimeout(timer);
      done(r);
      socket.destroy();
    };
    const timer = setTimeout(() => finish({ kind: wrote ? "lost" : "refused", why: "test deadline" }), ms);
    socket.once("connect", async () => {
      try {
        const why = await verify(socket) ?? authorize();
        if (socket.destroyed) return;
        if (why) return finish({ kind: "refused", why });
        socket.end(request, () => { wrote = true; });
      } catch (e) {
        finish({ kind: "refused", why: String(e) });
      }
    });
    socket.on("data", (b) => reply.push(b));
    socket.once("end", () => finish({ kind: "reply", bytes: Buffer.concat(reply) }));
    socket.once("error", (e) => finish({ kind: wrote ? "lost" : "refused", why: e.message }));
  });

function laneRecord(run: Server, lane: string | undefined, extra = {}) {
  writeRecord(pidInstanceFile(WORKBENCH_INSTANCES, run.pid), {
    kind: "workbench", name: "test", exe: process.execPath, pid: run.pid, created: run.created, startedAt: run.created,
    port: run.port, lane, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: ownCreated(), ...extra,
  });
}

async function launchFixture(config: Config, client: InstanceType<typeof WorkbenchClient>) {
  const server = new McpServer({ name: "close-tests", version: "0" });
  const conn = new Client({ name: "close-tests", version: "0" });
  const routed = invocationTools(laneTools(profileTools(server, config), config), client);
  routed.registerTool("wb_diagnose", {}, () => ({ content: [] }));
  registerWbLaunch(routed, config, client);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), conn.connect(near)]);
  return {
    async close(args: { save?: boolean; force?: boolean }) {
      const r = await conn.callTool({ name: "wb_close", arguments: args });
      return { text: (r.content as { text: string }[])[0].text, error: !!r.isError };
    },
    stop: () => server.close(),
  };
}

type LaneCase = {
  id: string; replies?: unknown[]; text: string; sent: number; exits?: number; end?: boolean; force?: boolean;
  save?: boolean | "omit"; change?: "pending" | "generation" | "prek-generation" | "dirty" | "later-dirty" | "prek-dirty" | "prek-dirty-exit" | "title-unread" | "desktop-missing";
  cut?: number; writeFailure?: number; real?: boolean; kill?: "gone" | "error-gone" | "error-stayed" | "issued-stayed" | "handle";
  unknown?: boolean; lane?: string; warned?: boolean;
};
const cases: LaneCase[] = [
  { id: "B1", replies: [...none, ...none, OK], text: "no world open; exit answered", sent: 7, exits: 1, end: true },
  { id: "B2", replies: [...world, ...world, OK], text: "world was clean; exit answered", sent: 5, exits: 1, end: true },
  { id: "B2 numeric flags", replies: [...[0, 1].flatMap((): unknown[] => [{ ...EDIT, isPrefabEditMode: 0 }, { ...WORLD, prefabEditMode: 0, gameMode: 0 }]), OK], text: "world was clean; exit answered", sent: 5, exits: 1, end: true },
  { id: "B3 numeric flags", replies: [{ ...EDIT, isPrefabEditMode: 0 }, { ...WORLD, prefabEditMode: 0, gameMode: 0 }], text: DIRTY, sent: 2, change: "dirty" },
  { id: "B3", replies: world, text: DIRTY, sent: 2, change: "dirty" },
  { id: "B4", replies: world, text: PENDING, sent: 2, change: "pending" },
  { id: "B5a/B39i", cut: 1, text: "Nothing was sent to it", sent: 0 },
  { id: "B5a2", replies: [ERROR], text: UNKNOWN, sent: 1 },
  { id: "B5b", replies: world, text: UNKNOWN, sent: 2, change: "title-unread" },
  { id: "B5b older record", replies: world, text: UNKNOWN, sent: 2, change: "desktop-missing" },
  { id: "B5c", replies: [EDIT, {}], text: UNKNOWN, sent: 2 },
  ...[undefined, 0].map((absPath): LaneCase => ({ id: `B5d ${absPath}`, replies: [EDIT, { ...WORLD, absPath }], text: UNKNOWN, sent: 2 })),
  { id: "B5e", replies: [{ ...EDIT, mode: "game" }], text: UNKNOWN, sent: 1 },
  { id: "B5f", replies: [NOW, EDIT], text: UNKNOWN, sent: 2 },
  { id: "B5g", replies: [{ ...EDIT, isPrefabEditMode: true }], text: UNKNOWN, sent: 1 },
  ...[undefined, "false"].map((isPrefabEditMode): LaneCase => ({ id: `B5h ${isPrefabEditMode}`, replies: [{ ...EDIT, isPrefabEditMode }], text: UNKNOWN, sent: 1 })),
  { id: "B5i", replies: [...world, { ...EDIT, isPrefabEditMode: true }], text: FINAL_UNKNOWN, sent: 3 },
  { id: "B5j", replies: [...world, ...world, OK, { ...EDIT, isPrefabEditMode: true }], text: `${SENT}; no kill was attempted because ${UNKNOWN}`, sent: 6, exits: 1, force: true },
  { id: "B5k", replies: [...Array(2).fill([{ ...NOW, mode: "no_world_editor" }, { ...NOW, mode: "no_world_editor" }, NONE]).flat(), OK], text: "no world open; exit answered", sent: 7, exits: 1, end: true },
  ...[undefined, "error"].map((status): LaneCase => ({ id: `B5l ${status}`, replies: [{ ...NOW, status }], text: UNKNOWN, sent: 1 })),
  { id: "B5m", replies: [NOW, { mode: "no_world" }], text: UNKNOWN, sent: 2 },
  { id: "B5m numeric flags", replies: [...[0, 1].flatMap(() => [NOW, NOW, { ...NONE, prefabEditMode: 0, gameMode: 0 }]), OK], text: "no world open; exit answered", sent: 7, exits: 1, end: true },
  { id: "B5m old handlers", replies: [NOW, NOW, { ...NONE, entityCount: undefined }], text: "do not report the entity count", sent: 3 },
  { id: "B5m world", replies: [NOW, NOW, { ...NONE, worldPath: "$T:W.ent" }], text: UNKNOWN, sent: 3 },
  { id: "B5m play", replies: [NOW, NOW, { ...NONE, gameMode: true }], text: UNKNOWN, sent: 3 },
  { id: "B5n", replies: [...none, ...none, OK, { ...NOW, ...ERROR }], text: UNKNOWN, sent: 8, exits: 1, force: true },
  { id: "B5o", replies: [...world, EDIT, { ...WORLD, prefabEditMode: true }], text: FINAL_UNKNOWN, sent: 4 },
  { id: "B5p", replies: [...world, ...world, OK, EDIT, { ...WORLD, gameMode: true }], text: UNKNOWN, sent: 7, exits: 1, force: true },
  ...(["prefabEditMode", "gameMode"] as const).flatMap((key) => ["false", undefined].map((v): LaneCase =>
    ({ id: `B5q ${key}/${v}`, replies: [EDIT, { ...WORLD, [key]: v }], text: UNKNOWN, sent: 2 }))),
  { id: "B5q no status", replies: [EDIT, { ...WORLD, status: undefined }], text: UNKNOWN, sent: 2 },
  { id: "B7a", replies: [...world, ...world], text: CHANGED, sent: 4, change: "later-dirty" },
  { id: "B7b", replies: [...world, EDIT, { ...WORLD, absPath: ent + ".other" }], text: CHANGED, sent: 4 },
  { id: "B7c", replies: [...world, ...world], text: CHANGED, sent: 4, change: "generation" },
  { id: "B8", replies: [...world, EDIT, { ...WORLD, worldPath: "$T:Different.ent" }], text: CHANGED, sent: 4 },
  { id: "B8b/B39j", replies: [...world, ...world], cut: 5, text: "the exit request was not sent", sent: 4 },
  { id: "B9/B39h", replies: [...world, ...world, OK], text: "world was clean; exit answered", sent: 5, exits: 1, force: true, end: true },
  ...([
    ["B10", "handle", "ended through its process handle", false],
    ["B10b", "gone", "the run was gone before the kill (cause not verified)", false],
    ["B10c", "error-gone", "the kill failed (test error); the run is no longer present (cause not verified)", true],
    ["B10d/FS1", "issued-stayed", "a kill was issued through its process handle, but the run is still present", true],
    ["B10e", "error-stayed", "a kill through its process handle was attempted but failed (test error)", true],
  ] as const).map(([id, kill, text, warned]): LaneCase => ({ id, kill, text, warned, replies: [...world, ...world, OK, ...world], sent: 7, exits: 1, force: true })),
  { id: "B11a", replies: [...world, ...world, OK, ...world], change: "prek-dirty", kill: "handle", text: `${DISCARDED}; ended through its process handle`, sent: 7, exits: 1, force: true },
  { id: "B11b", replies: [...world, ...world, OK, ...world], change: "prek-generation", text: CHANGED, sent: 7, exits: 1, force: true },
  { id: "B11c", replies: [...world, ...world, OK, EDIT, { ...WORLD, entityCount: 4 }], text: CHANGED, sent: 7, exits: 1, force: true },
  { id: "B8c", replies: [...world, EDIT, { ...WORLD, entityCount: 4 }], text: CHANGED, sent: 4 },
  { id: "B12", replies: [...world, ...world, OK, "drop"], text: UNKNOWN, sent: 6, exits: 1, force: true },
  { id: "B13", replies: [...world, ...world, OK], text: `${DISCARDED}; exit answered`, sent: 5, exits: 1, end: true, change: "dirty", force: true },
  { id: "B13b", replies: [...world, ...world, OK], text: `${DISCARDED}; exit answered`, sent: 5, exits: 1, end: true, change: "pending", force: true },
  { id: "B13c", replies: [...world, ...world, OK, ...world], text: `${DISCARDED}; ended through its process handle`, sent: 7, exits: 1, kill: "handle", change: "dirty", force: true },
  { id: "B13d", replies: world, text: UNKNOWN, sent: 2, change: "title-unread", force: true },
  { id: "B13f", replies: [...world, ...world, OK, ...world], change: "prek-dirty", kill: "gone", text: "the run was gone before the kill (cause not verified). Unsaved edits were discarded (force=true)", sent: 7, exits: 1, force: true, warned: false },
  { id: "B13g", replies: [...world, ...world, "drop", ...world], change: "prek-dirty-exit", text: `${LOST}. Unsaved edits were discarded (force=true)`, sent: 7, exits: 1, force: true, warned: false },
  { id: "B13e", replies: [...world, ...world, "drop"], text: `${LOST}. Unsaved edits were discarded (force=true)`, sent: 5, exits: 1, end: true, warned: false, change: "dirty", force: true },
  { id: "B14a", save: "omit", text: "wb_close with save=true", sent: 0, force: true },
  { id: "B14b", save: true, text: "wb_close with save=true", sent: 0 },
  { id: "B22b", lane: "W9", replies: [...none, ...none, OK], text: "no world open; exit answered", sent: 7, exits: 1, end: true, real: true },
  { id: "B39b", replies: [...world, ...world, OK, ...world], text: "Workbench state unknown: read-only checks and the exit request were written", sent: 7, exits: 1, unknown: true, force: true },
  { id: "B39c", replies: [...world, ...world, "drop"], text: LOST, sent: 5, exits: 1, end: true, warned: false },
  { id: "B39d", replies: [...world, ...world, "drop"], text: SENT, sent: 5, exits: 1 },
  { id: "B39e", replies: [...world, ...world, "drop", EDIT, WORLD], text: "Workbench state unknown", sent: 7, exits: 1, unknown: true, force: true },
  { id: "B39f", replies: [...world, ...world], writeFailure: 5, text: "exit request was attempted, but its delivery is unknown", sent: 4, force: true, real: true },
  { id: "B39g", replies: [...world, ...world, ERROR], text: "exited after an error reply: test error", sent: 5, exits: 1, end: true, warned: true },
  { id: "B39k", writeFailure: 1, text: UNCERTAIN, sent: 0, real: true },
  { id: "B39l", replies: world, writeFailure: 3, text: UNCERTAIN, sent: 2, real: true },
  { id: "B39m", replies: [...world, ...world, OK], writeFailure: 6, text: `${SENT}; no kill was attempted. Not closed: ${UNCERTAIN}`, sent: 5, exits: 1, force: true, real: true },
  ...[{}, null, "bad", "bare", "partial", "oversized"].map((reply, i): LaneCase => ({
    id: ["B39n object", "B39n null", "B39n invalid", "B39n bare", "B39n3", "B39n4"][i], replies: [...world, ...world, reply],
    text: i < 4 ? WRONG : LOST, sent: 5, exits: 1, end: true, real: true, warned: i < 4,
  })),
  { id: "B39n2", replies: [...world, ...world, {}], text: SENT, sent: 5, exits: 1 },
  { id: "B39o", replies: world, cut: 3, text: FINAL_UNKNOWN, sent: 2 },
  { id: "B39p", replies: [...world, ...world, OK], cut: 6, text: `${SENT}; no kill was attempted because test connection refusal`, sent: 5, exits: 1, force: true },
  { id: "FS2", replies: [...world, ...world, OK], text: SENT, sent: 5, exits: 1 },
];

const { WorkbenchClient, invocationTools, laneGate, pinnedBy, pinRefusal } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerWbEntityTools } = await import("../../src/tools/wb-entities.js");
const { sendReload } = await import("../../src/tools/wb-reload.js");
const { laneTools, profileTools } = await import("../../src/http/allowlist.js");
const { LANE_GUIDANCE } = await import("../../src/utils/lane-acting.js");
const { holdCloseRun: holdRun, laneBoundPeer, lanePin } = await import("../../src/utils/lane-process.js");
const { RUN_HOLDER, holdCloseRun: holdRunWith, closeSocket, CLOSE_SOCKET } = await import("../../src/utils/workbench-proc.js");
const { WORKBENCH_INSTANCES, ownCreated, OWNER, pidInstanceFile, writeInstance } = await import("../../src/utils/instances.js");
const { readConnection } = await import("../../src/utils/instances.js");
const { processInfo, isAlive } = await import("../../src/utils/process.js");
const { encodeRequest } = await import("../../src/workbench/protocol.js");
const { registerRuntimeTools } = await import("../../src/tools/runtime.js");
const { ENTRY, fixture: runtimeFixture, list: tokenList } = await import("../workbench/runtime-fixture.js");

writeFileSync(ent, "x");
mkdirSync(join(root, "tools", "Workbench"), { recursive: true });
writeFileSync(join(root, "tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"), "x");

const SERVER = join(root, "server.cjs");
writeFileSync(
  SERVER,
  `const net = require("net"), fs = require("fs");
const [, , ent, flag] = process.argv;
const scenario = flag.startsWith("lane:") ? JSON.parse(Buffer.from(flag.slice(5), "base64")) : null;
let cursor = 0;
const str = (s) => { const b = Buffer.from(s), n = Buffer.alloc(4); n.writeInt32LE(b.length); return Buffer.concat([n, b]); };
const ok = (o) => Buffer.concat([str("Ok"), str(JSON.stringify(o))]);
const server = net.createServer({ allowHalfOpen: true }, (s) => {
  console.log("conn");
  s.on("error", () => {});
  if (flag === "early") s.write(ok({ status: "ok", mode: "no_world" }));
  if (flag === "eof") s.end();
  if (flag === "during" || flag === "last") {
    const tick = setInterval(() => {
      if (!fs.existsSync(ent + "." + flag)) return;
      clearInterval(tick);
      s.write(ok({ status: "ok", mode: "no_world" }), () => fs.writeFileSync(ent + ".early", "queued"));
    }, 5);
    s.on("close", () => clearInterval(tick));
  }
  const chunks = [];
  s.on("data", (c) => { chunks.push(c); console.log("got " + c.length); });
  if (flag === "fast") s.once("data", () => s.end(ok({ status: "ok", mode: "no_world" })));
  s.on("end", () => {
    if (!chunks.length || flag === "fast") return s.destroy();
    if (flag === "no-reply") return s.end();
    const b = Buffer.concat(chunks);
    let at = 4, text = "";
    for (let i = 0; i < 3; i++) { const n = b.readInt32LE(at); text = b.toString("utf-8", at + 4, at + 4 + n); at += 4 + n; }
    const q = JSON.parse(text);
    console.log("request " + text);
    if (scenario) {
      const reply = scenario.replies[cursor++];
      const gone = () => { if (q.APIFunc === "EMCP_WB_Exit" && scenario.end) setTimeout(() => process.exit(0), 40); };
      if (reply === "partial") {
        s.on("close", gone);
        return s.write(str("Ok").subarray(0, 3));
      }
      if (reply === "oversized") s.on("close", gone);
      if (reply === "oversized") return s.end(Buffer.alloc(10 * 1024 * 1024 + 1), gone);
      if (reply === "drop" || reply === undefined) return s.end(gone);
      if (reply === "bad") return s.end(Buffer.from([0xff]), gone);
      if (reply === "bare") return s.end(str("Ok"), gone);
      if (reply === "wait") return;
      return s.end(ok(reply && q.receipt ? { ...reply, receipt: q.receipt } : reply), gone);
    }
    if (q.APIFunc === "EMCP_WB_Exit") return s.end(ok({ status: "ok" }), () => setTimeout(() => process.exit(0), 100));
    if (q.APIFunc === "EMCP_WB_GetState") return s.end(ok({ status: "ok", mode: flag === "world" ? "edit" : "no_world" }));
    if (q.action === "save") { fs.writeFileSync(ent, "saved " + Date.now()); return s.end(ok({ status: "ok", saved: 1 })); }
    s.end(ok(flag === "world" ? { status: "ok", worldPath: "$T:W.ent", absPath: ent, entityCount: 3 } : { status: "ok", worldPath: "", absPath: "", prefabEditMode: false, gameMode: false, entityCount: 0 }));
  });
});
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const [word, port] = line.split(" ");
  if (word === "close") server.close(() => console.log("closed"));
  else if (word === "exit") process.exit(0);
  else server.listen(Number(port), "127.0.0.1", () => console.log("port " + server.address().port));
});
setTimeout(() => process.exit(1), 120000);
`
);

const children: ChildProcess[] = [];
afterEach(async () => {
  timing.fast = false;
  await Promise.all(children.splice(0).map(async (c) => {
    if (c.exitCode !== null || c.signalCode !== null) return;
    const exited = once(c, "exit");
    c.kill();
    await exited;
  }));
  vi.restoreAllMocks();
  expect(signals).toEqual([]);
});
afterAll(() => {
  for (const d of [root, home]) rmSync(d, { recursive: true, force: true });
});

interface Server {
  pid: number;
  created: number;
  child: ChildProcess;
  lines: string[];
  port: number;
  bytes: () => number;
  requests: () => Record<string, unknown>[];
  stopListening: () => Promise<void>;
  listen: (port: number) => Promise<void>;
}

async function server(flag = "", listen: number | null = 0, args: string[] = []): Promise<Server> {
  const child = spawn(process.execPath, [SERVER, ent, flag, ...args], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  children.push(child);
  const lines: string[] = [];
  let rest = "";
  child.stdout!.on("data", (d) => {
    const parts = (rest + d).split(/\r?\n/);
    rest = parts.pop()!;
    lines.push(...parts);
  });
  const until = async (found: (l: string) => boolean) => {
    await vi.waitFor(() => expect(lines.some(found)).toBe(true), { timeout: 20_000, interval: 20 });
  };
  const s: Server = {
    pid: child.pid!,
    created: processInfo(child.pid!)!.created,
    child,
    lines,
    port: 0,
    bytes: () => lines.filter((l) => l.startsWith("got ")).reduce((n, l) => n + Number(l.slice(4)), 0),
    requests: () => lines.filter((l) => l.startsWith("request ")).map((l) => JSON.parse(l.slice(8))),
    async stopListening() {
      lines.splice(0, lines.length, ...lines.filter((l) => l !== "closed"));
      child.stdin!.write("close\n");
      await until((l) => l === "closed");
    },
    async listen(port) {
      child.stdin!.write(`listen ${port}\n`);
      await until((l) => l.startsWith("port "));
      s.port = Number(lines.find((l) => l.startsWith("port "))!.slice(5));
    },
  };
  if (listen !== null) await s.listen(listen);
  return s;
}

function record(s: { pid: number; created: number }, port: number) {
  return writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, s.pid), {
    kind: "workbench", name: "default", pid: s.pid, port, created: s.created, startedAt: s.created, exe: process.execPath,
    ownerPid: 2_147_483_000, ownerStartedAt: s.created - 1000, ownerCreated: s.created - 900,
  });
}

function tool(run: { pid: number; created: number }, port: number, lane?: "W1", host = "127.0.0.1") {
  const config = {
    workbenchHost: host, workbenchPort: port, projectPath: root, workbenchPath: join(root, "tools"),
    ...(lane ? { lane, workbenchLaneExe: process.execPath, workbenchLaneExes: [process.execPath] } : {}),
  } as Config;
  const client = new WorkbenchClient(host, port, config);
  client.closePids = () => [run.pid];
  client.closeCandidates = async () => new Map([[run.pid, run.created]]);
  client.worldProbe = { netstat: async () => "", titles: async () => ({ wins: [{ cls: "Qt", text: "World Editor - T/W.ent" }] }) };
  let handler!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: typeof handler) => { if (n === "wb_close") handler = h; } } as unknown as McpServer, config, client);
  const close = async (args: { save?: boolean; force?: boolean } = {}) => {
    const r = await handler({ save: true, force: false, ...args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  const tcp = (wrap: (real: () => Promise<Rows>) => Promise<Rows>) => {
    client.holdCloseRun = (run) => holdRunWith(run, RUN_HOLDER, true, async (c) => JSON.stringify(await wrap(async () => [JSON.parse(await readConnection(c))].flat())));
  };
  return { client, close, tcp };
}
type Held = Extract<Awaited<ReturnType<typeof holdRun>>, { kind: "held" }>["holder"];
type Rows = Record<string, unknown>[];

async function held(run: { pid: number; created: number }): Promise<Held> {
  const h = await holdRun(run);
  if (h.kind !== "held") throw new Error(`not held: ${h.kind}`);
  return h.holder;
}

describe.skipIf(process.platform !== "win32")("wb_close over real processes", { timeout: 120_000 }, () => {
  it.each([undefined, "W1" as const])("an owned run (lane %s): it receives the request bytes, and its reply closes it", async (lane) => {
    const wb = await server(lane ? "world" : "");
    await record(wb, wb.port);
    const r = await tool(wb, wb.port, lane).close();
    expect(r.text).toContain(`**Workbench closed.** PID ${wb.pid}: exit answered.`);
    expect(r.text).toContain(lane ? "World saved" : "Nothing to save: no world is open");
    expect(r.isError).toBe(false);
    expect(wb.requests().map((q) => q.APIFunc)).toEqual(lane ? ["EMCP_WB_GetState", "EMCP_WB_EditorControl", "EMCP_WB_EditorControl", "EMCP_WB_EditorControl", "EMCP_WB_Exit"] : ["EMCP_WB_GetState", "EMCP_WB_GetState", "EMCP_WB_EditorControl", "EMCP_WB_Exit"]);
    expect(wb.requests().at(-1)).toEqual({ APIFunc: "EMCP_WB_Exit", save: false, guard: true, expectedWorld: lane ? "$T:W.ent" : "", ...(lane ? { expectedEntities: 3 } : {}) });
    expect(wb.bytes()).toBeGreaterThan(0);
  });

  it("the listener is replaced between the ownership read and the connect: no byte reaches the new one", async () => {
    const wb = await server();
    const wrong = await server("", null);
    await record(wb, wb.port);
    const t = tool(wb, wb.port);
    const hold = t.client.holdCloseRun;
    t.client.holdCloseRun = async (run) => {
      const h = await hold(run);
      await wb.stopListening();
      await wrong.listen(wb.port);
      return h;
    };
    const r = await t.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`**Not closed.** PID ${wb.pid}: PID ${wrong.pid} serves this connection, not PID ${wb.pid}.`);
    expect([wrong.bytes(), wb.bytes()]).toEqual([0, 0]);
    expect(isAlive(wb.pid)).toBe(true);
  });

  it("the listener is replaced between the confirmed save and the exit: saved, exit not sent, no byte at the new one", async () => {
    const wb = await server("world");
    const wrong = await server("", null);
    await record(wb, wb.port);
    const t = tool(wb, wb.port);
    const real = t.client.callPinned.bind(t.client);
    t.client.callPinned = (async (func: string, ...rest: [never, never, never]) => {
      if (func === "EMCP_WB_Exit") {
        await wb.stopListening();
        await wrong.listen(wb.port);
      }
      return real(func, ...rest);
    }) as never;
    const r = await t.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`PID ${wrong.pid} serves this connection, not PID ${wb.pid}. World saved (1 file(s)). No exit bytes were written on the refused connection.`);
    expect(wrong.bytes()).toBe(0);
    expect(wb.requests().map((q) => q.APIFunc)).not.toContain("EMCP_WB_Exit");
  });

  it.each<[string, (real: Rows) => Rows, string]>([
    ["no matching row", () => [], "who serves this connection could not be read"],
    ["two matching rows", (r) => [...r, ...r], "who serves this connection could not be read"],
    ["the right ports and a wrong address", (r) => r.map((x) => ({ ...x, RemoteAddress: "10.0.0.1" })), "who serves this connection could not be read"],
    ["another owner", (r) => r.map((x) => ({ ...x, OwningProcess: 4 })), "PID 4 serves this connection"],
  ])("%s: zero bytes", async (_n, change, why) => {
    const wb = await server();
    await record(wb, wb.port);
    const t = tool(wb, wb.port);
    t.tcp(async (real) => change(await real()));
    const r = await t.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(why);
    expect(wb.lines).toContain("conn");
    expect(wb.bytes()).toBe(0);
  });

  it("an unreadable table: zero bytes, refusal", async () => {
    const wb = await server();
    await record(wb, wb.port);
    const t = tool(wb, wb.port);
    t.tcp(async () => { throw new Error("GetExtendedTcpTable failed (5)"); });
    const r = await t.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.**");
    expect(r.text).toContain("who serves this connection could not be read");
    expect(wb.bytes()).toBe(0);
  });

  it("another creation time, or a process gone before the handle opens: nothing sent", async () => {
    const wb = await server();
    await record({ pid: wb.pid, created: wb.created - 60_000 }, wb.port);
    const r = await tool({ pid: wb.pid, created: wb.created - 60_000 }, wb.port).close({ force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("The process at this PID has another creation time than the owned run. Nothing was sent.");
    expect(isAlive(wb.pid)).toBe(true);

    await record(wb, wb.port);
    const gone = new Promise((done) => wb.child.once("exit", done));
    wb.child.kill();
    await gone;
    const after = await tool(wb, wb.port).close({ force: true });
    expect(after.text).toContain("**Workbench had already exited.**");
    expect(wb.lines).not.toContain("conn");
  });

  async function pinned(flag = "") {
    const wb = await server(flag);
    const client = new WorkbenchClient("127.0.0.1", wb.port);
    await record(wb, wb.port);
    const { authority, why } = client.issuePinned("stock-close", wb);
    if (!authority) throw new Error(why);
    const h = await client.holdPinnedClose(authority);
    if (h.kind !== "held") throw new Error(h.kind);
    return { wb, handle: h.holder, client, authority };
  }

  const stateRequest = () => encodeRequest("EnfusionMCP", "EMCP_WB_GetState", {});

  it.each([["X11: an early reply", "early"], ["EOF", "eof"]])("%s while the gate is held open: refused, zero bytes", async (_name, flag) => {
    const { wb, handle } = await pinned(flag);
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const r = await closeSocket(wb.port, stateRequest(), 10_000, 1024, async (s) => (await gate, handle.check(s)), () => undefined);
    expect(r).toEqual({ kind: "refused", why: "bytes or EOF arrived before the request was written" });
    release();
    await new Promise((done) => setTimeout(done, 500));
    expect(wb.bytes()).toBe(0);
    handle.close();
  });

  it("rejects bytes queued while the synchronous record check blocks JavaScript", async () => {
    const { wb, handle } = await pinned("during");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    try {
      const r = await closeSocket(wb.port, stateRequest(), 10_000, 1024, handle.check, () => {
        writeFileSync(ent + ".during", "checking");
        const until = Date.now() + 2000;
        while (!existsSync(ent + ".early") && Date.now() < until) Atomics.wait(wait, 0, 0, 5);
        expect(existsSync(ent + ".early")).toBe(true);
        return undefined;
      });
      expect(r).toMatchObject({ kind: "refused", why: expect.stringContaining("before the request was written") });
      expect(wb.bytes()).toBe(0);
    } finally { handle.close(); }
  });

  const preWrite = "if ($c.Poll(0, [Net.Sockets.SelectMode]::SelectRead))";
  const write = "$stream.EndWrite($stream.BeginWrite($buf, 0, $buf.Length, $null, $null))";
  const waitForBytes = "if (-not $c.Poll(5000000, [Net.Sockets.SelectMode]::SelectRead) -or $c.Available -eq 0) { throw 'test reply not queued' }";

  it("rejects bytes queued at the last check after the gate approves", async () => {
    const { wb, client, handle, authority } = await pinned("last");
    const script = CLOSE_SOCKET.replace(preWrite, `[IO.File]::WriteAllText('${(ent + ".last").replaceAll("'", "''")}', 'approved')
  ${waitForBytes}
  ${preWrite}`);
    expect(script).not.toBe(CLOSE_SOCKET);
    client.closeSocket = (p, b, ms, l, v, a) => closeSocket(p, b, ms, l, v, a, script);
    try {
      const r = await client.callPinned("EMCP_WB_GetState", {}, authority);
      expect(r).toEqual({ kind: "refused", why: "bytes or EOF arrived before the request was written" });
      expect(wb.bytes()).toBe(0);
    } finally { handle.close(); }
  });

  it.each([["before", "fast"], ["after", ""]])("decodes the reply arriving %s write completion", async (when, flag) => {
    const { wb, client, handle, authority } = await pinned(flag);
    if (when === "before") {
      const script = CLOSE_SOCKET.replace(write, `$pending = $stream.BeginWrite($buf, 0, $buf.Length, $null, $null)
  ${waitForBytes}
  $stream.EndWrite($pending)`);
      expect(script).not.toBe(CLOSE_SOCKET);
      client.closeSocket = (p, b, ms, l, v, a) => closeSocket(p, b, ms, l, v, a, script);
    }
    try {
      const r = await client.callPinned("EMCP_WB_GetState", {}, authority);
      expect(r).toEqual({ kind: "answered", result: { status: "ok", mode: "no_world" } });
      await vi.waitFor(() => expect(wb.bytes()).toBeGreaterThan(0));
    } finally { handle.close(); }
  });

  it("EOF after the write without a reply is not an answer", async () => {
    const { wb, client, handle, authority } = await pinned("no-reply");
    try {
      const r = await client.callPinned("EMCP_WB_GetState", {}, authority);
      expect(r.kind).toBe("lost");
      await vi.waitFor(() => expect(wb.bytes()).toBeGreaterThan(0));
    } finally { handle.close(); }
  });

  it("a gate that times out, or loses its helper: refused, zero bytes", async () => {
    const { wb, handle, client, authority } = await pinned();
    const slow = await closeSocket(wb.port, stateRequest(), 300, 1024, () => new Promise(() => {}), () => undefined);
    expect(slow.kind).toBe("refused");
    handle.close();
    const lost = await client.callPinned("EMCP_WB_GetState", {}, authority);
    expect(lost).toMatchObject({ kind: "refused" });

    expect(wb.bytes()).toBe(0);
  });

  it("refuses an unissued transport authority without contacting the receiver", async () => {
    const { wb, handle, client } = await pinned();
    try {
      const r = await client.callPinned("EMCP_WB_GetState", {}, { check: handle.check, refuse: () => undefined });
      expect(r).toMatchObject({ kind: "refused", why: expect.stringContaining("no issued authority") });
      expect(wb.bytes()).toBe(0);
      expect(wb.lines).not.toContain("conn");
    } finally { handle.close(); }
  });

  it.each([false, true])("a failed exit write, force=%s: never a success heading", async (force) => {
    const wb = await server(), t = tool(wb, wb.port);
    await record(wb, wb.port);
    const bad = CLOSE_SOCKET.replace(write, "throw 'write EPIPE'");
    expect(bad).not.toBe(CLOSE_SOCKET);
    let attempts = 0;
    t.client.closeSocket = (p, b, ms, l, v, a) => { attempts++; return closeSocket(p, b, ms, l, v, a, bad); };
    const r = await t.close({ save: false, force });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.**");
    expect(r.text).toContain("write attempted, delivery unknown");
    expect(r.text).toContain(force ? "Kill issued through the process handle" : "The run is still there");
    expect(attempts).toBe(1);
    expect(wb.bytes()).toBe(0);
  });

  it("a written request that gets no answer says it timed out, without a check deadline too", async () => {
    const silent = createServer({ allowHalfOpen: true }, (s) => void s.on("error", () => {}).resume());
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    try {
      const r = await closeSocket((silent.address() as { port: number }).port, stateRequest(), 4000, 1024, async () => undefined, () => undefined);
      expect(r).toMatchObject({ kind: "lost", timeout: true });
    } finally {
      silent.close();
    }
  });

  it.each(["192.0.2.1", "::1", "0.0.0.0"])("the configured host %s is refused before connecting, with a listener on the same port", async (host) => {
    let connections = 0;
    const local = createServer((s) => (connections++, s.destroy()));
    await new Promise<void>((done) => local.listen(0, "127.0.0.1", done));
    const port = (local.address() as { port: number }).port;
    const wb = await server("", null);
    try {
      await record(wb, port);
      for (const force of [false, true]) {
        const r = await tool(wb, port, undefined, host).close({ force });
        expect(r.isError).toBe(true);
        expect(r.text).toContain(`**Not closed.** Refused: the NET API host ${host} is not 127.0.0.1`);
      }
      const client = new WorkbenchClient(host, port);
      const { authority, why } = client.issuePinned("stock-close", wb);
      if (!authority) throw new Error(why);
      const direct = await client.callPinned("EMCP_WB_Exit", { save: false }, authority);
      expect(direct).toMatchObject({ kind: "refused" });
      expect(connections).toBe(0);
      expect(isAlive(wb.pid)).toBe(true);
    } finally {
      local.close();
    }
  });

  it("localhost resolving to 127.0.0.1 is the supported spelling", async () => {
    expect(await new WorkbenchClient("localhost", 1).pinnedEndpoint()).toEqual({ address: "127.0.0.1" });
  });

  it("the handle ends exactly its process, and reports a kill apart from the state seen", async () => {
    const mine = await server("", null);
    const other = await server("", null);
    expect(await holdRun({ pid: mine.pid, created: mine.created + 1 })).toEqual({ kind: "other" });
    const handle = await held(mine);
    expect(await handle.state()).toBe("running");
    expect(await handle.kill()).toEqual({ issued: true, state: "exited" });
    expect(await handle.state()).toBe("exited");
    expect(await handle.kill()).toEqual({ issued: false });
    handle.close();
    expect(isAlive(other.pid)).toBe(true);
  });

  it("a kill call that fails is never 'terminated', also when the process then ends", async () => {
    const failing = RUN_HOLDER.replace("[Emcp]::TerminateProcess($p, 1)", "$false").replace("$code = [Emcp]::LastError()", "$code = 0");
    expect(failing).not.toBe(RUN_HOLDER);
    const wb = await server("", null);
    const h = await holdRunWith(wb, failing);
    if (h.kind !== "held") throw new Error(h.kind);
    expect(await h.holder.kill()).toMatchObject({ issued: true, error: "Windows error 0", state: "running" });
    const gone = new Promise((done) => wb.child.once("exit", done));
    wb.child.kill();
    await gone;
    expect(await h.holder.state()).toBe("exited");
    h.holder.close();
  });

  it("force on a run that does not listen ends it through its handle, and nothing else", async () => {
    const wb = await server("", null);
    const other = await server();
    await record(wb, other.port);
    const r = await tool(wb, other.port).close({ force: true });
    expect(r.text).toContain("**Workbench closed.**");
    expect(r.text).toContain("ended through its process handle.");
    await vi.waitFor(() => expect(wb.child.exitCode ?? wb.child.signalCode).not.toBeNull());
    expect(other.bytes()).toBe(0);
    expect(isAlive(other.pid)).toBe(true);
    expect(existsSync(ent)).toBe(true);
  });
});

const dirDefault = join(root, "Defaults");
const dirA = join(dirDefault, "ProjectA");
const dirB = join(root, "ProjectB");
const dep = join(dirDefault, "ProjectD");
for (const [dir, name, guid, deps] of [
  [dirA, "A", "1111111111111111", ""], [dirB, "B", "2222222222222222", 'Dependencies { "1111111111111111" }'],
  [dep, "D", "3333333333333333", ""],
]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${guid}"\n ${deps}\n}\n`);
  writeFileSync(join(dir, "W.ent"), name);
}
const trees = () => [hashTree(dirA), hashTree(dirB), hashTree(dep), readFileSync(ent, "utf8")];
const scenario = (replies: unknown[] = [], end = false, args: string[] = []) =>
  server(`lane:${Buffer.from(JSON.stringify({ replies, end })).toString("base64")}`, 0, args);
const laneConfig = (run: Server, lane = "W2", more: Partial<Config> = {}): Config => ({
  lane, workbenchHost: "127.0.0.1", workbenchPort: run.port, workbenchPath: join(root, "tools"),
  workbenchLaneExe: process.execPath, workbenchLaneExes: [process.execPath], projectPath: dirA, ...more,
} as Config);
const spawnAddon = join(home, "SpawnProject");
const spawnProject = join(spawnAddon, "addon.gproj");
mkdirSync(join(root, "Arma Reforger", "addons"), { recursive: true });
mkdirSync(spawnAddon);
writeFileSync(spawnProject, 'GameProject {\n ID "Spawn"\n GUID "4444444444444444"\n}\n');
cpSync(fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url)),
  join(spawnAddon, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });

async function establishBinding(client: InstanceType<typeof WorkbenchClient>, wb: Server, desktop?: string) {
  const exe = realpathSync.native(process.execPath);
  const previous = process.env.ENFUSION_WORKBENCH_DESKTOP;
  process.env.ENFUSION_WORKBENCH_DESKTOP = "hidden";
  const original = client.pingRun;
  client.pingRun = async () => {};
  try {
    const launch = laneSpawn(client, { ...wb, exe }, { kind: "spawned", pid: wb.pid, created: wb.created, image: exe, desktop });
    const result = await launch(() => client.ensureRunning(spawnProject));
    expect(result.outcome).toBe("launched");
  } finally {
    client.pingRun = original;
    if (previous === undefined) delete process.env.ENFUSION_WORKBENCH_DESKTOP;
    else process.env.ENFUSION_WORKBENCH_DESKTOP = previous;
  }
}
const exitRequest = { APIFunc: "EMCP_WB_Exit", save: false };
const laneExit = (worldPath = "") => ({ ...exitRequest, guard: true, expectedWorld: worldPath, ...(worldPath ? { expectedEntities: 3 } : {}) });
const stateRequest = { APIFunc: "EMCP_WB_GetState" };
const worldRequest = { APIFunc: "EMCP_WB_EditorControl", action: "worldInfo" };
const endChild = async (wb: Server) => {
  wb.child.stdin!.write("exit\n");
  await vi.waitFor(() => expect(wb.child.exitCode).toBe(0), { timeout: 3000 });
};

describe.skipIf(process.platform !== "win32")("lane close through registration", { timeout: 120_000 }, () => {
  it.each(cases)("$id: $text", async (row) => {
    timing.fast = true;
    const wb = await scenario(row.replies, row.end, ["-gproj", join(dirA, "addon.gproj")]);
    const w3 = await scenario([], false, ["-gproj", join(dirB, "addon.gproj")]);
    const desktop = `Emcp-${"a".repeat(32)}`;
    laneRecord(w3, "W3");
    const cfg = laneConfig(wb, row.lane);
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    await establishBinding(client, wb, row.change === "desktop-missing" ? undefined : desktop);
    const seen: { api: string; params?: Record<string, unknown>; phase: string; result?: string }[] = [];
    const kill = vi.fn();
    let titles = 0;
    const ambientTitles = vi.spyOn(client.worldProbe, "titles").mockResolvedValue({ wins: [] });
    client.closeTitles = vi.fn(async () => {
      titles++;
      if (row.change === "title-unread") return { unavailable: "test title could not be read" };
      const dirty = row.change === "dirty" || (row.change === "later-dirty" && titles === 2) || ((row.change === "prek-dirty" || row.change === "prek-dirty-exit") && titles === 3);
      if (row.change === "prek-dirty-exit" && titles === 3) await endChild(wb);
      if ((row.change === "generation" && titles === 2) || (row.change === "prek-generation" && titles === 3)) client.layerGeneration++;
      return { wins: [{ cls: "Qt", text: `World Editor - T/W.ent${dirty ? "*" : ""}` }] };
    });
    if (row.change === "pending") vi.spyOn(client, "layerPending", "get").mockReturnValue(true);
    const realHolder = row.real || row.kill === "handle" || row.kill === "issued-stayed";
    client.holdCloseRun = async (run) => {
      expect(run).toMatchObject({ pid: wb.pid, created: wb.created });
      const h = realHolder
        ? await holdRunWith(run, row.kill === "issued-stayed" ? RUN_HOLDER.replace("[Emcp]::TerminateProcess($p, 1)", "$true").replace("state 10000", "state 0") : RUN_HOLDER)
        : { kind: "held" as const, holder: {
            check: async () => undefined,
            state: async (): Promise<"running" | "exited" | "unknown"> => row.unknown && seen.length >= 7 ? "unknown" : (wb.child.exitCode === null ? "running" : "exited"),
            kill: async (): Promise<never> => { throw new Error("unexpected kill at fixture boundary"); },
            close: () => {},
          } };
      if (h.kind !== "held") return h;
      const actualKill = h.holder.kill;
      h.holder.kill = async () => {
        kill();
        if (row.kill === "gone" || row.kill === "error-gone") await endChild(wb);
        if (row.kill === "gone") return { issued: false };
        if (row.kill === "error-gone" || row.kill === "error-stayed") return { issued: true, error: "test error", state: row.kill === "error-gone" ? "exited" : "running" };
        return actualKill();
      };
      return h;
    };
    client.closeSocket = async (p, b, ms, l, v, a) => {
      const n = seen.length;
      const verify: typeof v = (s) => row.cut === n ? Promise.resolve("test connection refusal") : v(s);
      if (row.writeFailure === n) return closeSocket(p, b, ms, l, verify, a, CLOSE_SOCKET.replace(
        "$stream.EndWrite($stream.BeginWrite($buf, 0, $buf.Length, $null, $null))", "throw 'test write EPIPE'"
      ));
      if (row.real) {
        const partial = row.id === "B39n3" && n === 5;
        const res = await closeSocket(p, b, partial ? 4500 : ms, l, verify, a);
        if (partial) await endChild(wb);
        return res;
      }
      return loopbackSocket(p, b, ms, l, verify, a);
    };
    const pinned = client.callPinned.bind(client);
    client.callPinned = async (api, params, authority, opts) => {
      const phase = api === exitRequest.APIFunc ? "exit" : seen.some((q) => q.phase === "exit") ? "pre-kill" : seen.length < 2 ? "first" : "final";
      const point = { api, params, phase, result: "" };
      seen.push(point);
      const out = await pinned(api, params, authority, opts);
      point.result = out.kind;
      return out as never;
    };
    const before = trees();
    const api = await launchFixture(cfg, client);
    try {
      const got = await api.close({ ...(row.save === "omit" ? {} : { save: row.save ?? false }), force: row.force });
      expect(got.text).toContain(row.text);
      const r8 = row.end && row.replies?.at(-1) === OK || row.kill === "handle";
      expect(got.text.startsWith("Workbench closed:")).toBe(!!r8);
      expect(got.text.endsWith(LANE_GUIDANCE)).toBe(!r8);
      expect(got.error).toBe(row.warned ?? !r8);
      if (row.id !== "B5a/B39i" && row.save === undefined) expect(got.text).not.toContain("Nothing was sent");
      if (row.id.startsWith("B39")) expect(got.text).not.toContain("no reply arrived");
      await vi.waitFor(() => expect(wb.requests()).toHaveLength(row.sent));
      const checked = String((row.replies?.[0] as { mode?: unknown } | undefined)?.mode).startsWith("no_world") ? "" : "$T:W.ent";
      expect(wb.requests().filter((q) => q.APIFunc === exitRequest.APIFunc)).toEqual(Array(row.exits ?? 0).fill(laneExit(checked)));
      for (const q of wb.requests().filter((q) => q.APIFunc !== exitRequest.APIFunc)) {
        expect(q).toEqual(q.APIFunc === stateRequest.APIFunc ? stateRequest : worldRequest);
      }
      if (!row.sent) expect(wb.bytes()).toBe(0);
      if (row.end || row.change === "prek-dirty-exit" || ["handle", "gone", "error-gone"].includes(row.kill ?? "")) {
        await vi.waitFor(() => expect(isAlive(wb.pid)).toBe(false));
      } else expect(isAlive(wb.pid)).toBe(true);
      expect(isAlive(w3.pid)).toBe(true);
      expect(w3.bytes()).toBe(0);
      expect(trees()).toEqual(before);
      expect(kill).toHaveBeenCalledTimes(row.kill ? 1 : 0);
      expect(ambientTitles).not.toHaveBeenCalled();
      if (["B2", "B5b"].includes(row.id)) {
        expect(client.closeTitles).toHaveBeenCalledTimes(row.id === "B2" ? 2 : 1);
        expect(client.closeTitles).toHaveBeenCalledWith(wb.pid, wb.created, desktop);
      }
      if (row.change === "desktop-missing") expect(client.closeTitles).not.toHaveBeenCalled();
      if (["B1", "B2", "B9/B39h", "B10"].includes(row.id)) {
        const pair = row.id === "B1" ? [stateRequest, stateRequest, worldRequest] : [stateRequest, worldRequest];
        expect(seen.map((q) => q.phase)).toEqual(["first", "first", ...(row.id === "B1" ? ["final", "final"] : []), "final", "final", "exit", ...(row.kill ? ["pre-kill", "pre-kill"] : [])]);
        expect(wb.requests()).toEqual([...pair, ...pair, laneExit(checked), ...(row.kill ? pair : [])]);
      }
      if (["B39n3", "B39n4"].includes(row.id)) expect(seen.at(-1)?.result).toBe("lost");
    } finally { await api.stop(); }
  });

  it.each([
    ["B15", dirA, dirDefault], ["B16", dirB, dirDefault], ["B17", dirB, undefined],
  ] as const)("%s: a second run using the same project files is not touched", async (_id, projectB, addons) => {
    timing.fast = true;
    const w2 = await scenario([...none, ...none, OK], true, ["-gproj", join(dirA, "addon.gproj")]);
    const w3 = await scenario([], false, ["-gproj", join(projectB, "addon.gproj"), ...(addons ? ["-addonsDir", addons] : [])]);
    laneRecord(w3, "W3");
    const cfg = laneConfig(w2);
    const client = new WorkbenchClient(cfg.workbenchHost, w2.port, cfg);
    await establishBinding(client, w2);
    client.closeSocket = loopbackSocket;
    const before = trees();
    const api = await launchFixture(cfg, client);
    try {
      expect(await api.close({ save: false })).toEqual({ text: "Workbench closed: no world open; exit answered.", error: false });
      expect(w2.requests()).toEqual([stateRequest, stateRequest, worldRequest, stateRequest, stateRequest, worldRequest, laneExit()]);
      expect(isAlive(w2.pid)).toBe(false);
      expect(isAlive(w3.pid)).toBe(true);
      expect(w3.bytes()).toBe(0);
      expect(trees()).toEqual(before);
    } finally { await api.stop(); }
  });

  it.each([
    ["B18a", "W3"], ["B18b", "W3"], ["B18c", "W2"],
    ["B18d", "W2"], ["B18e", "W2"], ["B18f", "W1"],
    ["B19", ""], ["B20", ""], ["B22", undefined],
  ])("%s: no handle, server bytes or kill when the pin cannot authorize the run", async (id, lane) => {
    const wb = await server("", id === "B20" ? null : 0);
    const other = await server();
    if (id === "B20") { wb.port = other.port; await other.stopListening(); }
    if (lane !== "") laneRecord(wb, lane, id === "B18c" ? { ownerPid: 2147483000 } :
      ["B18b", "B18e"].includes(id) ? { ownerPid: other.pid, ownerCreated: other.created } : {});
    const cfg = laneConfig(wb);
    if (id === "B18d") {
      const f = join(root, "alias");
      symlinkSync(dirname(process.execPath), f, "junction");
      const exe = basename(process.execPath);
      cfg.workbenchLaneExe = join(f, exe);
      cfg.workbenchLaneExes = [cfg.workbenchLaneExe];
      rmSync(f);
      symlinkSync(dirB, f, "junction");
      writeFileSync(join(dirB, exe), "not the image");
    }
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    const heldSpy = vi.spyOn(client, "holdCloseRun");
    const before = trees();
    const api = await launchFixture(cfg, client);
    try {
      const r = await api.close({ save: false, force: true });
      expect(r.error).toBe(true);
      expect(r.text).toContain("PIN_UNBOUND");
      expect(r.text.endsWith(LANE_GUIDANCE)).toBe(true);
      expect(heldSpy).not.toHaveBeenCalled();
      expect([wb.bytes(), other.bytes()]).toEqual([0, 0]);
      expect(isAlive(wb.pid)).toBe(true);
      expect(trees()).toEqual(before);
    } finally { await api.stop(); }
  });

  it("B21: after the real handle opens, a changed lane cannot authorize a write or kill", async () => {
    const wb = await scenario();
    const cfg = laneConfig(wb);
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    await establishBinding(client, wb);
    const real = client.holdCloseRun;
    const kill = vi.fn();
    client.holdCloseRun = async (run) => {
      const h = await real(run);
      if (h.kind !== "held") throw new Error(h.kind);
      expect(await h.holder.state()).toBe("running");
      const oldKill = h.holder.kill;
      h.holder.kill = () => (kill(), oldKill());
      laneRecord(wb, "W3");
      return h;
    };
    const w3 = await scenario();
    const before = trees();
    const api = await launchFixture(cfg, client);
    try {
      const r = await api.close({ save: false, force: true });
      expect(r).toEqual({ text: expect.stringContaining("the launch record no longer matches"), error: true });
      expect(r.text.endsWith(LANE_GUIDANCE)).toBe(true);
      expect(kill).not.toHaveBeenCalled();
      expect([wb.bytes(), w3.bytes()]).toEqual([0, 0]);
      expect(isAlive(wb.pid)).toBe(true);
      expect(trees()).toEqual(before);
    } finally { await api.stop(); }
  });

  it("B22c: profile close on a lane copy returns R0 before requests or handles", async () => {
    const wb = await scenario();
    const cfg = laneConfig(wb, "W2", { profile: "test" });
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    const heldSpy = vi.spyOn(client, "holdCloseRun");
    const before = trees();
    const api = await launchFixture(cfg, client);
    try {
      const r = await api.close({ save: false, force: true });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/^Refused on lane W2: wb_close under a profile is not available on lane copies in this version\. Nothing was sent to Workbench\. Nothing was written\./);
      expect(r.text.endsWith(LANE_GUIDANCE)).toBe(true);
      expect(r.text).not.toContain("W1");
      expect(wb.bytes()).toBe(0);
      expect(heldSpy).not.toHaveBeenCalled();
      expect(trees()).toEqual(before);
    } finally { await api.stop(); }
  });

  it.each([["B24b", "W1", undefined], ["B24c", undefined, "W1"], ["B24d", "W1", "W2"]])(
    "%s: production stock close checks the stock record compatibility rule",
    async (_id, lane, recordLane) => {
      timing.fast = true;
      const wb = await scenario([OK], true);
      laneRecord(wb, recordLane);
      const r = await tool(wb, wb.port, lane as "W1" | undefined).close({ save: false });
      if (recordLane === "W2") {
        expect(r.isError).toBe(true);
        expect(wb.bytes()).toBe(0);
        expect(isAlive(wb.pid)).toBe(true);
      } else {
        expect(r.text).toContain("Workbench closed");
        expect(r.isError).toBe(false);
        expect(wb.requests()).toEqual([exitRequest]);
        expect(isAlive(wb.pid)).toBe(false);
      }
    });
});

describe.skipIf(process.platform !== "win32")("strict authority at the socket boundary", { timeout: 120_000 }, () => {
  it("a real runtime authority cannot authorize exit; a foreign lane peer or authority cannot be reused", async () => {
    const wb = await scenario(), another = await scenario();
    laneRecord(another, "W3");
    const c2 = laneConfig(wb), c3 = laneConfig(another, "W3");
    const client = new WorkbenchClient(c2.workbenchHost, wb.port, c2);
    const other = new WorkbenchClient(c3.workbenchHost, another.port, c3);
    await establishBinding(client, wb);
    await establishBinding(other, another);
    const p3 = await lanePin(c3);
    if (!p3.pin) throw new Error(p3.refusal);
    const issued = await other.inInvocation(() => other.takeCloseAuthority());
    if (!issued.authority) throw new Error(issued.why);
    for (const value of [undefined, laneBoundPeer(p3.pin), issued.authority]) {
      expect(await client.callPinned("EMCP_WB_Exit", { save: false }, value)).toMatchObject({ kind: "refused" });
    }
    await client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      const p = pinnedBy(client)!;
      const { record } = (await import("../../src/utils/instances.js")).authorizingRecord(p, { lane: "W2" });
      const rt = client.issuePinned("lane-runtime", p, { record, last: () => undefined });
      if (!rt.authority) throw new Error(rt.why);
      expect(await client.callPinned("EMCP_WB_Exit", { save: false }, rt.authority)).toMatchObject({ kind: "refused" });
    });
    expect([wb.bytes(), another.bytes()]).toEqual([0, 0]);
  });

  it("a genuine lane authority authorizes only its own narrow request set and socket", async () => {
    const wb = await scenario();
    const cfg = laneConfig(wb);
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    await establishBinding(client, wb);
    await client.inInvocation(async () => {
      const issued = await client.takeCloseAuthority();
      if (!issued.authority) throw new Error(issued.why);
      for (const [fn, args, authority] of [
        ["EMCP_WB_RuntimeCall", {}, issued.authority],
        ["EMCP_WB_EditorControl", { action: "save" }, issued.authority],
        ["EMCP_WB_Exit", { save: true }, issued.authority],
        ["EMCP_WB_Exit", {}, issued.authority],
        ["EMCP_WB_Exit", { save: false }, { ...issued.authority }],
      ] as const) {
        expect(await client.callPinned(fn, args, authority)).toMatchObject({ kind: "refused" });
      }
      expect(wb.lines).not.toContain("conn");
      const native = client.closeSocket;
      client.closeSocket = (port, req, ms, max, verify, authorize) => native(port, req, ms, max,
        (s) => verify({ ...s, remotePort: (s.remotePort ?? 0) + 1 }), authorize);
      expect(await client.callPinned("EMCP_WB_Exit", { save: false }, issued.authority)).toMatchObject({ kind: "refused", why: expect.stringContaining("authority's port") });
      client.closeSocket = (port, req, ms, max, verify, authorize) => native(port, req, ms, max, async (s) => {
        const why = await verify(s);
        if (!why) rmSync(pidInstanceFile(WORKBENCH_INSTANCES, wb.pid));
        return why;
      }, authorize);
      expect(await client.callPinned("EMCP_WB_Exit", { save: false }, issued.authority)).toMatchObject({ kind: "refused", why: expect.stringContaining("launch record is absent") });
      expect(wb.bytes()).toBe(0);
      expect(isAlive(wb.pid)).toBe(true);
    });
  });
});

const inspectArgs = { entityName: "E" };
const callArgs = { ...inspectArgs, componentClass: ENTRY.componentClass, method: ENTRY.method };
const diagArgs = { action: "get", enumType: "SCR_DebugMenuID", name: "DEBUGUI_GAME_CURSOR_TARGET_PREFAB" };
const inspectReply = { status: "ok", entityName: "E", inPlayMode: 1, components: [] };
const runtimeReply = { status: "ok", inPlayMode: 1, called: 1, returnType: "int", returnValue: "1" };
const diagReply = { ...diagArgs, status: "ok", inPlayMode: 1, before: "1", after: "1", written: 0 };
const writeError = CLOSE_SOCKET.replace("$stream.EndWrite($stream.BeginWrite($buf, 0, $buf.Length, $null, $null))", "throw 'test write EPIPE'");

describe.skipIf(process.platform !== "win32")("invocation sends with the native helpers", { timeout: 120_000 }, () => {
  async function setup(wb: Server, lane = "W2") {
    const cfg = laneConfig(wb, lane);
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    await establishBinding(client, wb);
    const held = vi.spyOn(client, "holdRun");
    const wire = vi.spyOn(client, "closeSocket");
    const send = vi.spyOn(client, "callPinned");
    const nodeGate = vi.spyOn(client as unknown as { sendGate: () => unknown }, "sendGate");
    const hasPin = <T>(fn: () => Promise<T>) => client.inInvocation(async () => {
      expect(await laneGate(client)).toBeUndefined();
      return fn();
    });
    return { client, held, wire, send, nodeGate, hasPin };
  }

  const createApi = "EMCP_WB_CreateEntity";
  const beforeWrite = "  if ($c.Poll(0,";
  const afterWrite = "  [Console]::Out.WriteLine('sent')";
  const request = (q: Record<string, unknown>) => {
    const { APIFunc, ...p } = q;
    return encodeRequest("EnfusionMCP", String(APIFunc), p).length;
  };
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  it("registered entity create uses one authority and two native helper pairs, never the Node gate", async () => {
    const wb = await scenario([EDIT, OK]);
    const t = await setup(wb);
    const tools: Record<string, (a: object) => Promise<{ isError?: boolean; content: { text: string }[] }>> = {};
    registerWbEntityTools(invocationTools({ registerTool: (name: string, _d: unknown, h: (typeof tools)[string]) => { tools[name] = h; } } as unknown as McpServer, t.client), t.client);
    const issue = vi.spyOn(t.client, "issuePinned");
    expect(await tools.wb_entity_create({ prefab: "{3333333333333333}Prefabs/X.et" })).not.toHaveProperty("isError", true);
    expect(wb.requests().map((q) => q.APIFunc)).toEqual(["EMCP_WB_GetState", createApi]);
    expect(wb.bytes()).toBe(wb.requests().reduce((sum, q) => sum + request(q), 0));
    expect(t.send.mock.calls[0][2]).toBe(t.send.mock.calls[1][2]);
    expect(issue.mock.calls.map(([kind]) => kind)).toEqual(["lane-invocation"]);
    expect(t.held).toHaveBeenCalledTimes(2);
    expect(t.wire).toHaveBeenCalledTimes(2);
    expect(t.nodeGate).not.toHaveBeenCalled();
  });

  it.each(["EMCP_WB_GetState", createApi])("refuses queued data at the last pre-write poll for %s", async (api) => {
    const wb = await server("last");
    const t = await setup(wb);
    const gate = ent + ".last";
    const queued = ent + ".early";
    rmSync(gate, { force: true });
    rmSync(queued, { force: true });
    const script = CLOSE_SOCKET.replace(beforeWrite, [
      `  [IO.File]::WriteAllText('${gate.replaceAll("'", "''")}', 'poll')`,
      "  $until = [DateTime]::UtcNow.AddSeconds(4)",
      `  while ((-not [IO.File]::Exists('${queued.replaceAll("'", "''")}')) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 5 }`,
      beforeWrite,
    ].join("\n"));
    t.wire.mockImplementation((p, b, ms, limit, verify, authorize, _, opts) => closeSocket(p, b, ms, limit, verify, authorize, script, opts));
    const onSend = vi.fn();
    await t.hasPin(async () => {
      await expect(t.client.rawCall(api, {}, { onSend })).rejects.toMatchObject({ code: "REFUSED", message: expect.stringContaining("before the request was written") });
      expect(pinRefusal(t.client)).toContain("Nothing was sent.");
    });
    expect(existsSync(queued)).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(t.held).toHaveBeenCalledTimes(1);
    expect(t.wire).toHaveBeenCalledTimes(1);
    expect(wb.bytes()).toBe(0);
  });

  it("refuses a reply already queued during approval, without writing", async () => {
    const wb = await server("early");
    const t = await setup(wb);
    t.wire.mockImplementation((p, b, ms, limit, verify, authorize, script, opts) =>
      closeSocket(p, b, ms, limit, async (s) => { await wait(250); return verify(s); }, authorize, script, opts));
    await expect(t.hasPin(() => t.client.rawCall("EMCP_WB_GetState"))).rejects.toMatchObject({ code: "REFUSED", message: expect.stringContaining("bytes or EOF") });
    expect(wb.bytes()).toBe(0);
    expect(t.held).toHaveBeenCalledTimes(1);
    expect(t.wire).toHaveBeenCalledTimes(1);
  });

  it.each(["W2", "W3"])("the held W2 run refuses the %s process that takes its port", async (lane) => {
    const wb = await scenario([OK]), other = await server("", null);
    const t = await setup(wb);
    const onSend = vi.fn();
    await t.hasPin(async () => {
      await t.client.rawCall(createApi, {}, { onSend });
      await wb.stopListening();
      await other.listen(wb.port);
      laneRecord(other, lane);
      await expect(t.client.rawCall("EMCP_WB_GetState")).rejects.toMatchObject({ code: "REFUSED", message: expect.stringContaining(`PID ${other.pid} serves this connection`) });
      expect(pinRefusal(t.client)).toContain("This request was not sent.");
    });
    expect(wb.bytes()).toBe(request({ APIFunc: createApi }));
    expect(other.bytes()).toBe(0);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(t.held).toHaveBeenCalledTimes(2);
    expect(t.wire).toHaveBeenCalledTimes(2);
    expect(t.nodeGate).not.toHaveBeenCalled();
  });

  it.each([
    ["empty reply", "drop", "PROTOCOL_ERROR", false],
    ["handler error reply", ERROR, "API_ERROR", false],
    ["malformed reply", "bad", "PROTOCOL_ERROR", false],
    ["encoded bare Ok", "bare", "PROTOCOL_ERROR", true],
    ["error between EndWrite and sent", "drop", "DELIVERY_UNKNOWN", false],
  ] as const)("an acting request with %s is not confirmed", async (_what, reply, code, bareOk) => {
    const wb = await scenario([reply]);
    const t = await setup(wb);
    const onSend = vi.fn();
    const unknown = code === "DELIVERY_UNKNOWN";
    if (unknown) {
      const script = CLOSE_SOCKET.replace(afterWrite, "  throw 'test write completion'");
      t.wire.mockImplementation((p, b, ms, limit, verify, authorize, _, opts) => closeSocket(p, b, ms, limit, verify, authorize, script, opts));
    }
    await t.hasPin(async () => {
      const e = await t.client.rawCall(createApi, {}, { onSend }).catch((e: Error & { code?: string; bareOk?: boolean }) => e);
      expect(e).toMatchObject({ code });
      expect(!!e.bareOk).toBe(bareOk);
      if (unknown) {
        expect(e.message).toMatch(/delivery unknown/);
        expect(e.message).not.toMatch(/\bsent\b/i);
      } else expect(e.message).toContain("The request was sent, and its outcome could not be confirmed");
      await expect(t.client.rawCall("Unknown")).rejects.toThrow("This request was not sent.");
    });
    await vi.waitFor(() => expect(wb.bytes()).toBe(request({ APIFunc: createApi })));
    expect(onSend).toHaveBeenCalledTimes(unknown ? 0 : 1);
    expect(t.held).toHaveBeenCalledTimes(1);
    expect(t.wire).toHaveBeenCalledTimes(1);
  });

  it.each(["EMCP_WB_GetState", createApi])("reports the completed %s write once, before the reply deadline", async (api) => {
    const wb = await scenario(["wait"]);
    const t = await setup(wb);
    await t.hasPin(async () => {
      const onSend = vi.fn();
      const r = t.client.rawCall(api, {}, { timeout: 500, onSend });
      const failure = expect(r).rejects.toMatchObject({
        code: "TIMEOUT",
        message: expect.stringContaining(api === createApi ? "The request was sent" : "No usable reply"),
      });
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1), { timeout: 22_000 });
      await expect(t.client.rawCall("Unknown")).rejects.toThrow(api === createApi ? "This request was not sent." : "Nothing was sent.");
      await failure;
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(wb.bytes()).toBe(request({ APIFunc: api }));
    expect(t.held).toHaveBeenCalledTimes(1);
    expect(t.wire).toHaveBeenCalledTimes(1);
  });

  it("ReloadScripts accepts encoded bare Ok but not an error reply with message Ok", async () => {
    const wb = await scenario(["bare", { status: "error", message: "Ok" }]);
    const t = await setup(wb);
    await t.hasPin(async () => {
      expect(await sendReload(t.client, () => {})).toEqual({ cls: "ok", bare: true });
      expect(await sendReload(t.client, () => {})).toMatchObject({ cls: "rejected", message: expect.stringContaining("Ok") });
    });
    expect(wb.requests()).toEqual(Array(2).fill({ APIFunc: "ReloadScripts" }));
    expect(t.wire).toHaveBeenCalledTimes(2);
  });

  it("the reply budget starts after sent, not during a slow check", async () => {
    const wb = await scenario([OK]);
    const t = await setup(wb);
    t.wire.mockImplementation((p, b, ms, limit, verify, authorize, script, opts) => {
      expect(opts!.checkUntil! - Date.now()).toBeGreaterThan(5_000);
      const checkUntil = Date.now() + 9000;
      return closeSocket(p, b, ms, limit, async (s) => {
        const result = await verify(s);
        await wait(Math.max(0, checkUntil - Date.now() - 300));
        return result;
      }, authorize, script, { ...opts, checkUntil });
    });
    await expect(t.hasPin(() => t.client.rawCall("EMCP_WB_GetState", {}, { timeout: 500 }))).resolves.toEqual(OK);
    expect(wb.bytes()).toBe(request(stateRequest));
    expect(t.wire).toHaveBeenCalledTimes(1);
  });

  it("an authorization that finishes after its check budget writes nothing", async () => {
    const wb = await scenario([OK]);
    const t = await setup(wb);
    const checked = vi.fn();
    t.wire.mockImplementation((p, b, ms, limit, verify, authorize, script, opts) => {
      const checkUntil = Date.now() + 8000;
      return closeSocket(p, b, ms, limit, verify, () => {
        checked();
        const why = authorize();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, checkUntil - Date.now() + 50));
        return why;
      }, script, { ...opts, checkUntil });
    });
    await expect(t.hasPin(() => t.client.rawCall(createApi))).rejects.toMatchObject({ code: "REFUSED" });
    expect(checked).toHaveBeenCalledTimes(1);
    expect(wb.bytes()).toBe(0);
    expect(wb.lines).toContain("conn");
    expect(t.wire).toHaveBeenCalledTimes(1);
  });

  it("a reply arriving during the write is accepted, but a launch ping does not start the socket helper", async () => {
    const wb = await server("fast");
    const t = await setup(wb);
    const script = CLOSE_SOCKET.replace(afterWrite, `  Start-Sleep -Milliseconds 150\n${afterWrite}`);
    t.wire.mockImplementation((p, b, ms, limit, verify, authorize, _, opts) => closeSocket(p, b, ms, limit, verify, authorize, script, opts));
    await t.hasPin(async () => {
      await expect(t.client.rawCall("EMCP_WB_GetState")).resolves.toEqual(NOW);
      await t.client.pingRun(wb);
    });
    expect(wb.bytes()).toBe(request(stateRequest) + request({ APIFunc: "EMCP_WB_Ping" }));
    expect(t.wire).toHaveBeenCalledTimes(1);
    expect(t.held).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(process.platform !== "win32")("runtime tools through a loopback receiver", { timeout: 120_000 }, () => {
  it.each([
    ["B25", "W2", "runtime_call", runtimeReply, "", "", "ok: called"],
    ["B25b", "W2", "runtime_inspect", inspectReply, "", "", "ok (untrusted game data)"],
    ["B26", "W2", "runtime_call", runtimeReply, "", "replace", "No request was sent to Workbench."],
    ["B27", "W2", "runtime_inspect", inspectReply, "", "token", "No request was sent to Workbench."],
    ["B27b/B39a", "W2", "runtime_inspect", inspectReply, "", "nonce", "No request was sent to Workbench."],
    ["B28a", "W2", "runtime_inspect", inspectReply, "early", "", "No request was sent to Workbench."],
    ["B28b", "W2", "runtime_inspect", inspectReply, "last", "buffered", "No request was sent to Workbench."],
    ["B29", "W2", "runtime_call", ERROR, "", "", "handler error after the request was sent: test error"],
    ["B30", "W2", "runtime_call", runtimeReply, "", "write", "write attempted, delivery unknown"],
    ["B31a", "W1", "wb_diag_menu", diagReply, "", "", "ok: SCR_DebugMenuID"],
    ["B31b", undefined, "wb_diag_menu", diagReply, "", "", "ok: SCR_DebugMenuID"],
    ["B32", undefined, "wb_diag_menu", diagReply, "early", "", "nothing was sent"],
    ["B33c", "W2", "wb_diag_menu", diagReply, "", "registration", "Refused on lane W2: wb_diag_menu"],
  ] as const)("%s: %s %s", async (_id, lane, name, reply, flag, change, text) => {
    if (change === "buffered") rmSync(ent + ".last", { force: true });
    const wb = flag ? await server(flag) : await scenario([reply]);
    const f = runtimeFixture();
    const cfg = { ...laneConfig(wb), lane, projectPath: f.config.projectPath };
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    if (lane === "W2") await establishBinding(client, wb);
    else laneRecord(wb, lane, { runNonce: "a".repeat(32), exe: join(root, "LaneTest.exe") });
    const tool = new McpServer({ name: "runtime-tests", version: "0" });
    const mcp = new Client({ name: "runtime-tests", version: "0" });
    const prior = process.env.ENFUSION_RUNTIME_ALLOWLIST;
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const check = client.closeSocket;
    client.closeSocket = (port, body, ms, max, verify, authorize) => check(port, body, ms, max, async (s) => {
      const why = await verify(s);
      if (change === "replace") laneRecord(wb, "W4", { runNonce: "a".repeat(32), exe: join(root, "LaneTest.exe") });
      if (change === "nonce") laneRecord(wb, lane, { runNonce: "b".repeat(32), exe: join(root, "LaneTest.exe") });
      if (change === "token") rmSync(join(f.tokenDir, readdirSync(f.tokenDir)[0]));
      return why;
    }, authorize, change === "write" ? writeError : change === "buffered" ? CLOSE_SOCKET.replace(
      "if ($c.Poll(0, [Net.Sockets.SelectMode]::SelectRead))",
      `[IO.File]::WriteAllText('${(ent + ".last").replaceAll("'", "''")}', 'approved')
      if (-not $c.Poll(5000000, [Net.Sockets.SelectMode]::SelectRead) -or $c.Available -eq 0) { throw 'test reply not queued' }
      if ($c.Poll(0, [Net.Sockets.SelectMode]::SelectRead))`
    ) : undefined);
    registerRuntimeTools(invocationTools(laneTools(tool, cfg), client), cfg, client, { profileRoot: () => f.profileRoot });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([tool.connect(far), mcp.connect(near)]);
    try {
      const got = await mcp.callTool({ name, arguments: name === "runtime_call" ? callArgs : name === "runtime_inspect" ? inspectArgs : diagArgs });
      const message = (got.content as { text: string }[])[0].text;
      expect(message).toContain(text);
      expect(!!got.isError).toBe(!text.startsWith("ok"));
      if (lane === "W2" && got.isError) expect(message.endsWith(LANE_GUIDANCE)).toBe(true);
      if (change === "token" || change === "nonce") {
        expect(message).not.toContain("Nothing was written");
        expect(tokenList(f.tokenDir)).toHaveLength(change === "token" ? 0 : 1);
      }
      if (change === "write") expect(message).not.toContain("was sent");
      const sent = !change && !flag;
      if (sent) {
        expect(wb.bytes()).toBeGreaterThan(0);
        expect(wb.requests()).toHaveLength(1);
      } else expect(wb.bytes()).toBe(0);
    } finally {
      if (prior === undefined) delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
      else process.env.ENFUSION_RUNTIME_ALLOWLIST = prior;
      await tool.close();
    }
  });

  it.each([["B33a", "W1"], ["B33b", undefined]])("%s: the two unbound stock runtime routes still use the plain send", async (_id, lane) => {
    const wb = await scenario([inspectReply, runtimeReply]);
    laneRecord(wb, lane);
    const f = runtimeFixture();
    const cfg = { ...laneConfig(wb), lane, projectPath: f.config.projectPath, autoWatch: false };
    const client = new WorkbenchClient(cfg.workbenchHost, wb.port, cfg);
    const strict = vi.spyOn(client, "callPinned");
    const tool = new McpServer({ name: "runtime-tests", version: "0" });
    const mcp = new Client({ name: "runtime-tests", version: "0" });
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    registerRuntimeTools(tool, cfg, client, { profileRoot: () => f.profileRoot });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([tool.connect(far), mcp.connect(near)]);
    try {
      expect((await mcp.callTool({ name: "runtime_inspect", arguments: inspectArgs })).isError).toBeFalsy();
      expect((await mcp.callTool({ name: "runtime_call", arguments: callArgs })).isError).toBeFalsy();
      expect(wb.requests().map((q) => q.APIFunc)).toEqual(["EMCP_WB_RuntimeInspect", "EMCP_WB_RuntimeCall"]);
      expect(strict).not.toHaveBeenCalled();
    } finally {
      delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
      await tool.close();
    }
  });
});

describe.skipIf(process.platform !== "win32")("direct recovery transport through the strict socket", { timeout: 120_000 }, () => {
  it.each([
    ["B34a", "W1", "", "", "answered"],
    ["B34b", undefined, "", "", "answered"],
    ["B34c", "W1", "", "write", "write-failed"],
    ["B35a", undefined, "early", "", "refused"],
    ["B35b", undefined, "", "remote", "refused"],
    ["B35c", undefined, "", "profile", "refused"],
    ["R7", undefined, "", "unissued", "refused"],
  ] as const)("%s: %s", async (_id, lane, flag, change, kind) => {
    const wb = flag ? await server(flag) : await scenario([OK]);
    laneRecord(wb, lane);
    const host = change === "remote" ? "192.0.2.1" : "127.0.0.1";
    const client = new WorkbenchClient(host, wb.port, { ...laneConfig(wb), workbenchHost: host, lane });
    const transport = vi.spyOn(client, "closeSocket").mockImplementation((p, body, ms, max, verify, authorize) =>
      closeSocket(p, body, ms, max, async (sock) => {
        const why = await verify(sock);
        if (!why && change === "profile") laneRecord(wb, lane, { profile: "switched-during-connect" });
        return why;
      }, authorize, change === "write" ? writeError : undefined));
    const run = { pid: wb.pid, created: wb.created };
    const issued = change === "unissued" ? undefined : client.issuePinned("recovery", run);
    if (issued) expect(issued.authority).toBeDefined();
    const result = await client.callPinned("EMCP_WB_Exit", { save: false }, issued ? issued.authority : run);
    expect(result.kind).toBe(kind);
    if (change === "unissued" || change === "remote") {
      expect(result).toMatchObject({ why: expect.stringContaining(change === "unissued" ? "no issued authority" : "not 127.0.0.1") });
      expect(transport).not.toHaveBeenCalled();
      expect(wb.lines.filter((line) => line.startsWith("conn"))).toEqual([]);
    }
    if (kind === "answered") {
      expect(wb.requests()).toEqual([exitRequest]);
    } else {
      expect(wb.bytes()).toBe(0);
    }
    expect(isAlive(wb.pid)).toBe(true);
    expect(signals).toEqual([]);
  });
});
