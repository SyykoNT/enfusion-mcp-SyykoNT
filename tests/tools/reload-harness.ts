import { vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, WorkbenchError, type WorkbenchCallOptions } from "../../src/workbench/client.js";
import { decodeResponse, encodePascalString } from "../../src/workbench/protocol.js";
import { registerWbReload } from "../../src/tools/wb-reload.js";
import { registerWbEditorTools } from "../../src/tools/wb-editor.js";
import type { Config } from "../../src/config.js";
import { OWN_CMD, ownWorkbench } from "../helpers/own-workbench.js";

export type Reply = { content: { text: string }[]; isError?: boolean };

export const PID = 4242;
export const FOLDER = "logs_2026-11-29_14-42-14";
const SECOND = new Date(2026, 10, 29, 14, 42, 14).getTime();
export const OWNER_CREATED = SECOND + 200;

export const HEADER = ["----------------------------------------------", `Log C:\\logs\\console.log started at 2026-11-29 14:42:14 (${new Date(SECOND).toISOString().slice(0, 19).replace("T", " ")} UTC)`];
export const MARK = (name: string) => `14:45:01.389 NETWORK   (E): Failed to call not existing Net API function '${name}'`;
export const START1 = "14:45:01.837  SCRIPT       : SCRIPT       : Reloading game scripts";
export const START2 = "14:45:02.409 SCRIPT       : Reloading game scripts";
export const TOOK = "14:45:04.345  PROFILING    : Reloading game scripts took: 2506.951300 ms";
export const CANT = '14:45:03.000 SCRIPT    (E): Can\'t compile "Game" script module!';
export const FATAL = "14:45:05.000 ENGINE    (F): Crashed";
export const INTERLEAVED = '14:45:03.100 SCRIPT       : some text 14:45:03.101 SCRIPT    (E): Can\'t compile "Game" script module!';
export const RUN = [START1, START2, TOOK];

export const listening = (...pids: number[]) => JSON.stringify(pids.map((p) => ({ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: p })).concat({ LocalAddress: "0.0.0.0", LocalPort: 80, OwningProcess: 4 }));

export function apiError(message: string, status?: "bare" | "bare-empty") {
  if (status) {
    try {
      decodeResponse(Buffer.concat([encodePascalString("Ok"), ...(status === "bare-empty" ? [encodePascalString("")] : [])]));
    } catch (e) {
      return Object.assign(new WorkbenchError((e as Error).message, "API_ERROR"), { bareOk: true });
    }
  }
  return new WorkbenchError(message, "API_ERROR");
}

export interface HarnessOptions {
  root?: string;
  folder?: string;
  config?: Config | ((root: string) => Config);
  pid?: number;
  marker?: "api" | "bare" | "bare-empty" | "payload" | "lost" | "lost-unwritten" | "refused";
  markerIn?: string[];
  before?: string[];
  others?: string[];
  reloadNotSent?: boolean;
}

export function harness(o: HarnessOptions = {}) {
  const root = o.root ?? mkdtempSync(join(tmpdir(), "emcp-reload-"));
  const main = o.folder ?? FOLDER;
  const pid = o.pid ?? PID;
  const config = typeof o.config === "function" ? o.config(root) : o.config;
  const port = config?.workbenchPort ?? 5775;
  const logOf = (folder: string) => join(root, folder, "console.log");
  for (const folder of [main, ...(o.others ?? [])]) {
    mkdirSync(join(root, folder));
    writeFileSync(logOf(folder), [...HEADER, ...(folder === main ? (o.before ?? []) : [])].join("\r\n") + "\r\n");
  }
  const world = mkdtempSync(join(tmpdir(), "emcp-reload-world-"));
  writeFileSync(join(world, "W.ent"), "x");

  const state = {
    clock: 1_000,
    tw: undefined as number | undefined,
    listeners: listening(pid).replace("5775", String(port)),
    created: OWNER_CREATED,
    probe: undefined as undefined | "absent" | "error",
    processes: async (): Promise<{ pid: number; created: number }[]> => [{ pid, created: OWNER_CREATED }],
    world: { worldPath: "$Test:Worlds/W.ent", absPath: join(world, "W.ent") } as Record<string, unknown>,
    mode: "edit",
    events: [] as { at: number; run: () => void }[],
    onWorldInfo: undefined as undefined | ((n: number) => unknown),
    markerName: "",
    onMarker: undefined as undefined | (() => void),
    afterPlay: "game",
  };
  const sent: string[] = [];
  let worldInfos = 0;
  let resolveReload!: (v: unknown) => void;
  let rejectReload!: (e: unknown) => void;
  const reloadReply = new Promise((res, rej) => ((resolveReload = res), (rejectReload = rej)));
  reloadReply.catch(() => {});

  const client = new WorkbenchClient("127.0.0.1", port, config);
  client.worldProbe = { netstat: async () => `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    ${PID}\r\n`, titles: async () => ({ wins: [{ cls: "Qt683QWindowIcon", text: "World Editor - A/Worlds/W.ent" }] }) };
  client.ownerProbe = {
    platform: "win32",
    proc: async (pid) => ({ pid, ppid: 1, cmd: "x.exe", created: state.created }),
    listeners: async () => state.listeners,
    root: join(root, "no-records"),
  };
  client.troubleNote = async () => "";
  client.blockingDialog = async () => undefined;
  client.watcherAnswers = () => true;
  client.reloadProbe = {
    logsRoot: () => root,
    processes: () => state.processes(),
    proc: async () => (state.probe ? { state: state.probe } : { state: "alive", created: state.created }),
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
      const due = state.events.filter((e) => state.tw !== undefined && state.tw + e.at <= state.clock);
      state.events = state.events.filter((e) => !due.includes(e));
      for (const e of due.sort((a, b) => a.at - b.at)) e.run();
      await new Promise((r) => setImmediate(r));
    },
  };

  const append = (lines: string[], folder = main) => appendFileSync(logOf(folder), lines.map((l) => `${l}\r\n`).join(""));
  vi.spyOn(client, "rawCall").mockImplementation((async (f: string, p: Record<string, unknown> = {}, options: WorkbenchCallOptions = {}) => {
    if (f === "ValidateScripts") throw apiError("Workbench error: Undefined API func");
    sent.push(f.startsWith("EMCP_Mark_") ? "marker" : f === "EMCP_WB_EditorControl" ? String(p.action) : f);
    if (f.startsWith("EMCP_Mark_")) {
      state.markerName = f;
      const kind = o.marker ?? "api";
      if (kind !== "refused" && kind !== "lost-unwritten") options.onSend?.();
      if (kind === "api" || kind === "lost") for (const folder of o.markerIn ?? [main]) append([MARK(f)], folder);
      state.onMarker?.();
      if (kind === "api") throw apiError("Workbench error: Undefined API func");
      if (kind === "bare") throw apiError("", "bare");
      if (kind === "bare-empty") throw apiError("", "bare-empty");
      if (kind === "payload") return {};
      if (kind === "refused") throw new WorkbenchError("Cannot connect", "CONNECTION_REFUSED");
      throw new WorkbenchError("Connection error: read ECONNRESET", "PROTOCOL_ERROR");
    }
    if (f === "ReloadScripts") {
      if (o.reloadNotSent) {
        throw new WorkbenchError("Cannot connect", "CONNECTION_REFUSED");
      }
      state.tw = state.clock;
      options.onSend?.();
      return reloadReply;
    }
    if (f === "EMCP_WB_GetState") return { status: "ok", mode: state.mode };
    if (p.action === "worldInfo") {
      state.onWorldInfo?.(++worldInfos);
      return { status: "ok", ...state.world };
    }
    if (p.action === "play") state.mode = state.afterPlay;
    return { status: "ok", message: "done" };
  }) as never);

  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  const descriptions: Record<string, string> = {};
  const server = { registerTool: (n: string, d: { description: string }, h: (a: Record<string, unknown>) => Promise<Reply>) => ((tools[n] = h), (descriptions[n] = d.description)) } as unknown as McpServer;
  registerWbReload(server, client);
  registerWbEditorTools(server, client, {} as Config);

  const h = {
    client,
    state,
    sent,
    root,
    logOf,
    append,
    descriptions,
    at(ms: number, fn: () => void) {
      state.events.push({ at: ms, run: fn });
      return h;
    },
    ok: (payload: unknown = {}) => resolveReload(payload),
    fail: (e: unknown) => rejectReload(e),
    finishes() {
      return h.at(1_000, () => (append(RUN), h.ok()));
    },
    reload: (target = "scripts", force?: boolean) => tools.wb_reload({ target, force }),
    play: (reload = true) => tools.wb_play({ reload }),
    count: (what: string) => sent.filter((s) => s === what).length,
  };
  return h;
}

export type Harness = ReturnType<typeof harness>;

export function realTrouble(client: WorkbenchClient) {
  delete (client as { troubleNote?: unknown }).troubleNote;
  ownWorkbench(client, PID, OWN_CMD, OWNER_CREATED);
  const probed: number[] = [];
  client.dialogProbe = async (pids) => (probed.push(...pids), pids.map((pid) => ({ pid, dialogs: [{ hwnd: 1, cls: "Qt683QWindowIcon", text: "OWN-DIALOG", visible: true, children: [], buttons: ["OK"] }] })));
  return probed;
}
