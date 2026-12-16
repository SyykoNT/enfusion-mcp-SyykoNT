import { createServer, type Socket } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerWbLaunch } from "../../src/tools/wb-launch.js";
import { pidInstanceFile, writeInstance } from "../../src/utils/instances.js";
import type { HeldRun, KillReport, RunHolder } from "../../src/utils/lane-process.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";

export const CREATED = 1_761_890_000_000;
export const CLEAN = { cls: "Qt683QWindowIcon", text: "World Editor - Test/Worlds/W.ent" };
export const DIRTY = { cls: "Qt683QWindowIcon", text: "World Editor - Test/Worlds/W.ent*" };

export type Answer = Record<string, unknown> | "drop" | "silent" | { apiError: string };

export function decodeRequest(buf: Buffer): { func: string; params: Record<string, unknown> } {
  let at = decodeInt32LE(buf, 0).bytesRead;
  at += decodePascalString(buf, at).bytesRead;
  at += decodePascalString(buf, at).bytesRead;
  const { APIFunc, ...params } = JSON.parse(decodePascalString(buf, at).value);
  return { func: APIFunc, params };
}

export function ok(payload: Record<string, unknown>): Buffer {
  return Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify(payload))]);
}

async function netApi(handle: (func: string, params: Record<string, unknown>) => Answer) {
  const open = new Set<Socket>();
  const seen = { connections: 0, bytes: 0 };
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    seen.connections++;
    open.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => open.delete(socket));
    const chunks: Buffer[] = [];
    socket.on("data", (c) => (chunks.push(c), (seen.bytes += c.length)));
    socket.on("end", () => {
      if (!chunks.length) return void socket.destroy();
      const { func, params } = decodeRequest(Buffer.concat(chunks));
      const answer = handle(func, params);
      if (answer === "silent") return;
      if (answer === "drop") return void socket.end();
      if (typeof answer.apiError === "string") return void socket.end(encodePascalString(answer.apiError));
      socket.end(ok(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as { port: number }).port,
    seen,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        for (const s of open) s.destroy();
      }),
  };
}

export interface Bench {
  sent: string[];
  exits: Record<string, unknown>[];
  alive: Set<number>;
  kills: number[];
  holds: number[];
  mode: Answer;
  world: Answer;
  save: () => Answer;
  exit: () => Answer;
  titles: { cls: string; text: string }[] | string;
  rows?: (serverPort: number, clientPort: number) => TcpRow[] | Promise<TcpRow[]>;
  listener: number;
  killReport?: (pid: number) => KillReport;
  held: Map<number, HeldRun>;
  dir: string;
  ent: string;
  layer: string;
  records: string;
  port: number;
  seen: { connections: number; bytes: number };
  client: WorkbenchClient;
  config: Config;
  description: string;
  record: (pid: number, over?: Record<string, unknown>) => void;
  write: (file: string) => void;
  close: (args?: { save?: boolean; force?: boolean }) => Promise<{ text: string; isError: boolean }>;
  stop: () => Promise<void>;
}

type TcpRow = { state: number; localAddress: string; localPort: number; remoteAddress: string; remotePort: number; pid: number };
export const row = (serverPort: number, clientPort: number, pid: number): TcpRow => ({
  state: 5, localAddress: "127.0.0.1", localPort: serverPort, remoteAddress: "127.0.0.1", remotePort: clientPort, pid,
});

export interface BenchOptions {
  lane?: string;
  profile?: string;
  pids?: number[];
}

export async function bench(options: BenchOptions = {}): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), "emcp-bench-"));
  const records = join(dir, "records");
  mkdirSync(join(dir, "world", "W_Layers"), { recursive: true });
  const ent = join(dir, "world", "W.ent");
  const layer = join(dir, "world", "W_Layers", "default.layer");
  writeFileSync(ent, "x");
  writeFileSync(layer, "x");
  const pids = options.pids ?? [500];

  let writes = 0;
  const b = {
    sent: [], exits: [], alive: new Set(pids), kills: [], holds: [], held: new Map(), listener: pids[0] ?? 0,
    mode: { status: "ok", mode: "edit" },
    world: { status: "ok", worldPath: "$Test:Worlds/W.ent", absPath: ent, prefabEditMode: false, gameMode: false, entityCount: 3 },
    save: () => (b.write(ent), { status: "ok", saved: true }),
    exit: () => (b.alive.delete(b.listener), { status: "ok", saved: 0 }),
    titles: [CLEAN],
    dir, ent, layer, records, description: "",
  } as unknown as Bench;
  b.write = (file) => writeFileSync(file, `written ${++writes}`);

  const answer = (func: string, params: Record<string, unknown>): Answer => {
    b.sent.push(params.action ? `${func}:${params.action}` : func);
    if (func === "EMCP_WB_GetState") return b.mode;
    if (func === "EMCP_WB_Exit") return b.exits.push(params), b.exit();
    if (params.action === "worldInfo") return b.world;
    if (params.action === "save") return b.save();
    if (func === "EMCP_WB_Layers") return { status: "ok", layerPath: "L1", activeLayer: "default" };
    return { status: "ok" };
  };
  const api = await netApi(answer);
  b.port = api.port;
  b.seen = api.seen;
  let stopped = false;
  b.stop = () => { stopped = true; return api.close(); };

  b.config = {
    ...(options.lane ? { lane: options.lane } : {}), ...(options.profile ? { profile: options.profile } : {}),
    projectPath: join(dir, "world"), workbenchPath: join(dir, "tools"), workbenchHost: "127.0.0.1", workbenchPort: api.port,
  } as Config;
  b.record = (pid, over = {}) =>
    writeInstance(pidInstanceFile(records, pid), {
      kind: "workbench", name: "default", pid, port: api.port, created: CREATED, startedAt: CREATED, exe: "wb.exe",
      ownerPid: 2_147_483_000, ownerStartedAt: CREATED - 1000, ownerCreated: CREATED - 900,
      ...over,
    });
  for (const pid of pids) b.record(pid);

  const client = new WorkbenchClient("127.0.0.1", api.port, b.config);
  b.client = client;
  client.ownerProbe = {
    platform: "win32", root: records, proc: async (pid) => ({ pid, ppid: 1, cmd: "wb.exe", created: CREATED }),
    listeners: async () => JSON.stringify([{ LocalAddress: "0.0.0.0", LocalPort: 135, OwningProcess: 4 }, ...(b.alive.has(b.listener) ? [{ LocalAddress: "127.0.0.1", LocalPort: api.port, OwningProcess: b.listener }] : [])]),
  };
  client.worldProbe = {
    netstat: async () => `  TCP    0.0.0.0:${api.port}    0.0.0.0:0    LISTENING    ${b.listener}\r\n`,
    titles: async () => (typeof b.titles === "string" ? { unavailable: b.titles } : { wins: b.titles }),
  };
  client.runs = async () => [...b.alive].map((pid) => ({ pid, created: CREATED, own: true }));
  client.laneState = async () =>
    b.alive.has(b.listener)
      ? { answer: "owned", pid: b.listener, created: CREATED, exe: "wb.exe", cmd: "wb.exe" }
      : { answer: "none", noneReason: "no-listener", reason: "nothing listens" };
  client.closePids = () => [...b.alive];
  client.closeCandidates = async (_config, pids) => new Map(pids.map((pid) => [pid, CREATED]));
  client.closeSocket = async (port, bytes, _timeout, _limit, verify, auth) => {
    if (stopped) return { kind: "refused", why: "nothing listening" };
    try {
      const why = await verify({ localPort: 3456, remotePort: port, localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" }) ?? auth();
      if (why !== undefined) return { kind: "refused", why };
      const q = decodeRequest(bytes);
      const r = answer(q.func, q.params);
      if (r === "drop" || r === "silent") return { kind: "lost", why: "no answer" };
      return { kind: "reply", bytes: typeof r?.apiError === "string" ? encodePascalString(r.apiError) : ok(r) };
    } catch (e) { return { kind: "refused", why: String(e) }; }
  };
  client.holdCloseRun = async (run) => {
    b.holds.push(run.pid);
    const other = b.held.get(run.pid);
    if (other) return other;
    if (!b.alive.has(run.pid)) return { kind: "gone" };
    const holder: RunHolder = {
      state: async () => (b.alive.has(run.pid) ? "running" : "exited"),
      check: async ({remotePort: sp, localPort: cp}) => {
        const rows = b.rows ? await b.rows(sp!, cp!) : [row(sp!, cp!, b.listener)];
        if (rows.length !== 1 || !b.alive.has(run.pid)) return "connection owner not verified";
        return rows[0].pid === run.pid ? undefined : `PID ${rows[0].pid} serves this connection, not PID ${run.pid}`;
      },
      kill: async () => {
        if (!b.alive.has(run.pid)) return { issued: false };
        b.kills.push(run.pid);
        if (b.killReport) return b.killReport(run.pid);
        b.alive.delete(run.pid);
        return { issued: true, state: "exited" };
      },
      close: () => {},
    };
    return { kind: "held", holder };
  };

  let handler!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  registerWbLaunch(
    { registerTool: (n: string, d: { description: string }, h: typeof handler) => { if (n === "wb_close") { handler = h; b.description = d.description; } } } as unknown as McpServer,
    b.config,
    client
  );
  b.close = async (args = {}) => {
    const r = await handler({ save: true, force: false, ...args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return b;
}
