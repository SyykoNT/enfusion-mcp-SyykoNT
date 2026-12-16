import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { WORLD_STALE, WorkbenchError, isUndefinedHandler, laneGate, namesDialog, pinRefusal, type WorkbenchClient } from "./client.js";
import { WATCH_DIR, alertLine, attributed, isAlert, readWatchDisplay, verifiedRun, type EventCursor } from "../watchdog/wb-watch.js";
import { isAlive } from "../utils/process.js";
import { diagnosticRecordAllows } from "../utils/instances.js";

export function formatConnectionStatus(client: WorkbenchClient, watchDir = WATCH_DIR): string {
  const scope = client.watchScope;
  if (!scope) return connectionLine(client);
  return connectionLine(client) + watchAlerts(scope, watchDir) + portOwnerLines(scope, watchDir) + watchEvents(client, watchDir);
}

type Scope = WorkbenchClient["watchScope"];

export function scopedWatchRun(states: ReturnType<typeof readWatchDisplay>, scope: Scope, run = verifiedRun(states, scope)) {
  if (scope.configuredPort !== undefined && scope.configuredPort !== scope.port) return undefined;
  if (!run || !scope.stockOnly) return run;
  return states.some((s) => attributed(s, scope, run) && s.stockImage === true) &&
    diagnosticRecordAllows(run.pid, run.started, scope.port, scope.recordRoot) ? run : undefined;
}

const sessionStates = (scope: Scope, dir: string) => {
  const states = readWatchDisplay(dir);
  const run = scopedWatchRun(states, scope);
  return states.filter((s) => attributed(s, scope, run)).map((s) => s.report()).filter((s) => s !== undefined);
};

export function portOwnerLines(scope: Scope, dir = WATCH_DIR, alive = isAlive): string {
  return sessionStates(scope, dir)
    .filter((s) => s.state !== "exited" && s.state !== "crashed" && s.portOwner && s.portOwner !== s.pid)
    .filter((s) => alive(s.watcherPid))
    .map((s) => `\n\`Watchdog: Workbench PID ${s.pid} does not hold NET API port ${scope.port}.\``)
    .join("");
}

export function watchEvents(client: Pick<WorkbenchClient, "events" | "watchScope">, dir = WATCH_DIR): string {
  const scope = client.watchScope;
  let read: { run: ReturnType<typeof scopedWatchRun> } | undefined;
  const mine = (e: object) => attributed(e, scope, (read ??= { run: scopedWatchRun(readWatchDisplay(dir), scope) }).run);
  return eventLines(dir, client.events, mine)
    .filter((l) => typeof l === "string" && !l.startsWith("CRASH "))
    .map((l) => `\n\`Watchdog: ${l}\``).join("");
}

export function eventLines(dir: string, cursor: EventCursor, keep: (event: object) => boolean = () => true): string[] {
  const next = { ...cursor };
  let text = "";
  let timed: boolean;
  let torn: boolean | undefined;
  try {
    const fd = openSync(join(dir, "events.jsonl"), "r");
    try {
      const { dev, ino, size: big } = fstatSync(fd, { bigint: true });
      const size = Number(big);
      const file = `${dev}:${ino}`;
      const moved = next.file !== undefined && (file !== next.file || size < next.offset);
      const offset = moved ? 0 : next.offset;
      timed = moved || !next.positioned;
      torn = next.torn;
      const from = Math.max(offset, size - 262_144);
      const buf = Buffer.alloc(size - from);
      for (let got = 0; got < buf.length; ) {
        const n = readSync(fd, buf, got, buf.length - got, from + got);
        if (!n) return [];
        got += n;
      }
      const end = buf.lastIndexOf(10) + 1;
      Object.assign(next, { file, offset: from + end, positioned: true, torn: end < buf.length && (timed || (!!torn && !end)) });
      text = buf.toString("utf-8", 0, end);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  Object.assign(cursor, next);
  const lines: string[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    try {
      const e = JSON.parse(raw) as { t: number; kind?: string; action?: string };
      if (e.kind && ["auth", "crash", "dialog", "watch", "settings"].includes(e.kind) && e.action && (e.t > cursor.since || !(timed || (i === 0 && torn)))) {
        if (keep(e)) lines.push(e.action);
      }
    } catch {
    }
  }
  return lines;
}

export function watchAlerts(scope: Scope, dir = WATCH_DIR, now = Date.now()): string {
  const lines = sessionStates(scope, dir).filter((s) => s.state !== "crashed" && isAlert(s, now)).map((s) => alertLine(s, now));
  return lines.length ? `\n\`Watchdog: ${lines.join("; ")}. Run wb_watch status.\`` : "";
}

function connectionLine(client: WorkbenchClient): string {
  const pending = client.pendingNote?.();
  return modeLine(client) + (pending ? `\n\`Pending: ${pending}\`` : "");
}

function modeLine(client: WorkbenchClient): string {
  const { connected, mode } = client.state;
  if (!connected) return "\n\n---\n`Workbench: disconnected`";
  if (mode === "play") return "\n\n---\n`Workbench: play mode`";
  if (mode === "edit") return "\n\n---\n`Workbench: edit mode`";
  if (mode === "no_world") return "\n\n---\n`Workbench: no world open`";
  return "\n\n---\n`Workbench: connected (mode unknown)`";
}

export async function ensureMode(client: WorkbenchClient, want: "edit" | "play", action: string, allowNoWorld = false, staleWayOut = false): Promise<string | null> {
  const held = await laneGate(client);
  if (held) return held;
  let mode = await client.probeMode();
  if (mode === "stale" && staleWayOut) {
    const unverified = await client.pingUnverified();
    if (unverified) {
      return `Cannot ${action}: a refused open left the world unstable, so only Ping can read the mode, and ${unverified}. Restart Workbench instead. Nothing was sent.`;
    }
    mode = await client.probeMode(undefined, "EMCP_WB_Ping");
  }
  if (mode === want || (allowNoWorld && mode === "no_world")) return null;
  return modeRefusal(client, mode, action);
}

export const NO_HANDLERS = "the MCP handlers are not loaded in this Workbench";

export async function modeRefusal(
  client: WorkbenchClient,
  mode: Awaited<ReturnType<WorkbenchClient["probeMode"]>>,
  action: string
): Promise<string> {
  const refused = pinRefusal(client);
  if (refused) return refused;
  switch (mode) {
    case "not_running": {
      const d = await client.blockingDialog(true);
      if (d) return `Cannot ${action}: nothing listens on ${client.endpoint}. ${d.text}`;
      return `Cannot ${action}: Workbench is not running on ${client.endpoint}. Start it with wb_launch (gprojPath) after checking that nobody else is using Workbench.`;
    }
    case "timeout": {
      const dialog = client.recentDialog;
      if (dialog) return `Cannot ${action}: Workbench did not answer: ${dialog}`;
      const watch = await client.watchNote();
      return (
        `Cannot ${action}: Workbench did not answer within 3 s, most likely because a dialog is open in it.` +
        (watch ? `\n${watch}\n` : " ") +
        "If the dialog is still open and no watcher answers it, ask the user to check Workbench and answer it."
      );
    }
    case "no_handlers":
      return `Cannot ${action}: ${client.handlersHeld ?? `${NO_HANDLERS}; run wb_diagnose.`}`;
    case "stale":
      return WORLD_STALE;
    case "unknown":
      return `Cannot ${action}: could not read the Workbench mode; run wb_diagnose.`;
    case "no_world":
      return `Cannot ${action}: no world is open in the World Editor (read just now). Open one first (wb_open_resource with a .ent world).`;
    case "play":
      return `Cannot ${action}: Workbench is in play mode (read just now). Call wb_stop first, or wait for the play test to end.`;
    case "edit":
      return `Cannot ${action}: Workbench is in edit mode (read just now). Call wb_play first to enter play mode.`;
  }
}

export async function readBuiltinStatus(client: WorkbenchClient): Promise<{ base?: { compiled?: boolean; worldEditor?: boolean }; blocked?: string; refused?: string }> {
  try {
    return { base: await client.builtinStatus() };
  } catch (e) {
    if (namesDialog(e)) return { blocked: e.message };
    return e instanceof WorkbenchError && e.code === "CONNECTION_REFUSED" ? { refused: e.message } : {};
  }
}

export const handlersMissing = (e: unknown) => e instanceof WorkbenchError && (e.code === "HANDLERS_ABSENT" || isUndefinedHandler(e));

export function builtinStatusLines(base: { compiled?: boolean; worldEditor?: boolean } | undefined): string[] {
  return [
    ...(base?.compiled !== undefined ? [`- **Scripts compiled:** ${base.compiled ? "yes" : "no"}`] : []),
    ...(base?.worldEditor !== undefined ? [`- **World Editor:** ${base.worldEditor ? "running" : "not running"}`] : []),
  ];
}
