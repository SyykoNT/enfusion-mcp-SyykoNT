import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WorkbenchError, laneGate, namesDialog, pinnedBy, type BoundPeer, type WorkbenchClient } from "../workbench/client.js";
import { portPids } from "../workbench/launch-preflight.js";
import { LEAK_TEXT, portOwner } from "../watchdog/signals.js";
import { ReloadLog, findMarker, pinnedCandidate, sharedLog, type Marked } from "../workbench/reload-log.js";
import type { LogPin } from "../workbench/own-log.js";
import type { MarkTimes } from "../workbench/script-freshness.js";
import { formatConnectionStatus } from "../workbench/status.js";

const RELOAD_TIMEOUT_MS = 180_000;

const RELOAD_NOTE =
  "Workbench accepted the reload. A new \"Reloading game scripts took\" line in Workbench's console.log confirms it ran; " +
  "if there is none, do not assume it ran.";

export const WORLD_OPEN = "Reload not sent: a world is open in Workbench, and a script reload with a world open waits on Workbench's \"Resources are leaking!\" assert, which nothing here can answer";
const WORLD_OPEN_NEXT = "Check the scripts without a reload with script_check, or run wb_save, then wb_close and wb_launch without worldPath, and reload.";
const LEAK_WINDOW = { hwnd: -1, cls: "#32770", text: "Enfusion engine", visible: true, children: [{ hwnd: -2, cls: "Static", text: `Assertion failed\n\nReason: ${LEAK_TEXT}` }, { hwnd: -3, cls: "Button", text: "&Ignore" }] };
const leakAnswered = (client: Pick<WorkbenchClient, "watcherAnswers">, run?: { pid: number; created: number }) => !!run && client.watcherAnswers(run, [LEAK_WINDOW]);
const NO_WATCHER = "no watcher on this Workbench can answer it";

const noWorld = async (client: Pick<WorkbenchClient, "probeMode">, to?: BoundPeer) => (await client.probeMode(to)) === "no_world";

export const boundTo = (client: Pick<WorkbenchClient, "ownerProbe">, o?: ReloadOwner): BoundPeer | undefined =>
  o && { pid: o.pid, created: o.created, refuse: () => undefined, owned: o.owned, deps: client.ownerProbe };

export async function reloadScripts(client: WorkbenchClient): Promise<string> {
  const owner = await reloadOwner(client);
  const to = boundTo(client, owner);
  if (!leakAnswered(client, owner) && client.noteMode(await client.call("EMCP_WB_GetState", {}, { to })) !== "no_world") {
    throw new WorkbenchError(`${WORLD_OPEN} (${NO_WATCHER}). ${WORLD_OPEN_NEXT}`, "API_ERROR");
  }
  try {
    await client.call("ReloadScripts", {}, { timeout: RELOAD_TIMEOUT_MS, to });
  } catch (e) {
    if (!(e instanceof Error && /Ok status with (empty|no) payload/.test(e.message))) throw e;
  }
  return RELOAD_NOTE;
}

export function notifyFailure(e: unknown): string {
  const reason = e instanceof Error ? e.message : String(e);
  const code = e instanceof WorkbenchError ? e.code : undefined;
  if (code === "REFUSED") {
    return `${reason.replace(/\.$/, "")}. The file was still written; Workbench was not notified, so reload it manually.`;
  }
  if (code === "API_ERROR") {
    return `Workbench answered: ${reason.replace(/^Workbench error: /, "").replace(/\.$/, "")}. The file was still written; the tuner was not notified that Workbench loaded the change, so reload it manually once the error is fixed.`;
  }
  if (code === "TIMEOUT") {
    return `Workbench did not answer in time (${reason}). Workbench may still be working on it; check console.log. The file was still written; the tuner was not notified that Workbench loaded the change.`;
  }
  if (code === "DELIVERY_UNKNOWN") {
    return `Workbench notification: delivery unknown (${reason}). The file was still written; check Workbench before trying again.`;
  }
  return `Workbench not reachable (${reason}). The file was still written -- reload it manually.`;
}

const DEADLINE_MS = 300_000;
const AFTER_OK_MS = 30_000;
const POLL_MS = 1_000;

export const RELOAD_LOCKED = "Reload refused: a reload sent by this MCP is still waiting for its outcome";

export const RELOAD_EVIDENCE =
  "Before the reload it calls a NET API function that does not exist (EMCP_Mark_<16 hex>), which puts one marker line, " +
  "'(E): Failed to call not existing Net API function', in Workbench's console.log; only lines after it count. " +
  "'Reload started after this request' does not mean the reload this call sent: it may be another client's or Workbench's own reload on save. " +
  "Workbenches started in the same second can share one console.log. To prevent this, start Workbenches at least 1 s apart. " +
  "If another running Workbench started in the same second as the log folder or the second before, the reply is 'Not confirmed' " +
  "because the log may be shared, even if their logs differ. A Workbench that already exited cannot be seen.";

export interface ReloadOwner {
  pid: number;
  created: number;
  gproj?: string;
  owned?: boolean;
}

export async function reloadOwner(client: WorkbenchClient): Promise<ReloadOwner | undefined> {
  const o = await client.portOwnerInfo();
  const pin = pinnedBy(client);
  if (pin && (o.pid !== pin.pid || o.created !== pin.created)) return undefined;
  return o.pid !== undefined && o.created !== undefined ? { pid: o.pid, created: o.created, gproj: o.gproj, owned: o.owned } : undefined;
}

export type OwnerState = "same" | "exited" | "changed" | "unreadable";

export interface PinnedReload {
  pin: LogPin;
  observe: (state: OwnerState) => OwnerState;
  signal?: AbortSignal;
}

export async function ownerState(client: WorkbenchClient, owner: ReloadOwner): Promise<OwnerState> {
  const probe = await client.reloadProbe.proc(owner.pid).catch(() => ({ state: "error" as const }));
  if (probe.state === "absent") return "exited";
  if (probe.state === "error") return "unreadable";
  let pids: number[];
  try {
    pids = portPids(await client.ownerProbe.listeners(), client.port);
  } catch {
    return "unreadable";
  }
  return probe.created === owner.created && pids.length === 1 && pids[0] === owner.pid ? "same" : "changed";
}

export type ReloadAnswer =
  | { cls: "ok"; bare: boolean }
  | { cls: "notSent" | "compileFailedAnswer" | "rejected" | "lost" | "deliveryUnknown"; message: string; refused?: boolean; dialog?: boolean };

export function sendReload(client: Pick<WorkbenchClient, "rawCall">, onSend: () => void, to?: BoundPeer): Promise<ReloadAnswer> {
  let written = false;
  return client
    .rawCall("ReloadScripts", {}, { timeout: RELOAD_TIMEOUT_MS, onSend: () => ((written = true), onSend()), ...(to && { to }) })
    .then(
      (): ReloadAnswer => ({ cls: "ok", bare: false }),
      (e: unknown): ReloadAnswer => {
        if (e instanceof WorkbenchError && e.bareOk) return { cls: "ok", bare: true };
        const message = e instanceof Error ? e.message : String(e);
        if (e instanceof WorkbenchError && e.code === "DELIVERY_UNKNOWN") return { cls: "deliveryUnknown", message };
        if (!written && e instanceof WorkbenchError && e.maybeSent) return { cls: "deliveryUnknown", message };
        if (!written) return { cls: "notSent", message, ...(e instanceof WorkbenchError && e.boundRefused && { refused: true }) };
        if (!(e instanceof WorkbenchError && e.code === "API_ERROR")) return { cls: "lost", message, ...(namesDialog(e) && { dialog: true }) };
        return { cls: message.includes("Compilation failed") ? "compileFailedAnswer" : "rejected", message };
      }
    );
}

type Row = "2" | "2a" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "10a" | "11";

export interface ReloadOutcome {
  row: Row;
  text: string;
  heading: string;
  body: string[];
  unbound?: "marker" | "ReloadScripts";
  footer?: string;
  log?: ReloadLog;
  mark?: MarkTimes;
}

function decide(answer: ReloadAnswer | undefined, owner: OwnerState, log: ReloadLog | undefined, problem: string | undefined, late: boolean): Row | undefined {
  if (log?.fatal) return "3";
  if (owner === "exited") return "4";
  if (owner !== "same") return "5";
  if (problem ?? log?.failure) return "6";
  if (!answer) return late ? "10a" : undefined;
  if (answer.cls === "rejected") return "7";
  const run = log?.counting?.state;
  if (run === "failed") return "8";
  if (answer.cls === "compileFailedAnswer") return late ? "7" : undefined;
  if (run === "ok") return "9";
  return late ? (run === "open" ? "10" : "11") : undefined;
}

export async function runReload(client: WorkbenchClient, owner: ReloadOwner | undefined, to?: BoundPeer, pinned?: PinnedReload): Promise<ReloadOutcome> {
  const pin = pinnedBy(client);
  if (pin && !owner) {
    const heading = `Reload not sent: this call's Workbench PID ${pin.pid} was not read as the one process on port ${client.port}. Nothing was sent.`;
    return { row: "2", heading, body: [], text: `**${heading}**` };
  }
  const probe = client.reloadProbe;
  const unknownOwner = owner ? [] : ["Workbench owner unknown, exit not checked."];
  const marker = `EMCP_Mark_${randomBytes(8).toString("hex")}`;
  const blocked = (heading: string): ReloadOutcome => ({ row: "2", heading, body: [], text: `**${heading}**` });
  let candidates;
  try {
    candidates = pinned ? [pinnedCandidate(pinned.pin)] : client.reloadCandidates(owner);
  } catch (e) {
    if (!pinned) throw e;
    return blocked("Reload not sent: log not decided");
  }
  if (pinned && (!owner || pinned.observe(await ownerState(client, owner)) !== "same" || pinned.signal?.aborted)) {
    return blocked("Reload not sent: Workbench identity changed or the call was cancelled");
  }
  const watched = leakAnswered(client, to ?? owner);
  if (!watched && !(await noWorld(client, to))) return blocked(`${WORLD_OPEN} (${NO_WATCHER}). ${WORLD_OPEN_NEXT}`);

  let written = false;
  let notSent: string | undefined = "Workbench answered the request marker as if it were a real call";
  let lost = false;
  let unbound: ReloadOutcome["unbound"];
  let ts = 0;
  let ta = 0;
  try {
    await client.rawCall(marker, {}, { onSend: () => ((written = true), (ts = Date.now())), ...(to && { to }) });
  } catch (e) {
    ta = Date.now();
    const err = e instanceof WorkbenchError ? e : undefined;
    if (err?.code === "DELIVERY_UNKNOWN") {
      const heading = "Request marker: delivery unknown. ReloadScripts was not sent.";
      return { row: "2", heading, body: unknownOwner, text: [`**${heading}**`, ...unknownOwner].join("\n\n") };
    }
    if (err?.boundRefused) {
      unbound = "marker";
      notSent = err.message;
    } else if (err?.code === "API_ERROR" && !err.bareOk) {
      notSent = undefined;
      client.noteConnection(true);
    } else {
      const steam = err?.code === "CONNECTION_REFUSED" ? await client.blockingDialog(true) : undefined;
      notSent = steam ? `nothing listens on ${client.endpoint}. ${steam.text}`
        : err?.code === "CONNECTION_REFUSED"
          ? `Workbench is not running on ${client.endpoint}. Tools do not start Workbench; start it with wb_launch after checking that nobody else is using Workbench.`
          : `the request marker got no usable answer: ${e instanceof Error ? e.message : String(e)}`;
      lost = written && (err?.code === "TIMEOUT" || err?.code === "PROTOCOL_ERROR") && !namesDialog(err);
    }
  }

  let log: ReloadLog | undefined;
  let problem: string | undefined;
  let folder = pinned ? dirname(pinned.pin.file) : client.separateLogs ? undefined : probe.logsRoot();
  if (!notSent || lost) {
    let hit: Marked | undefined;
    try {
      hit = await findMarker(candidates, marker, probe);
      if (!hit) problem = "the request marker was not found in one log; ReloadScripts was sent, its outcome could not be read";
    } catch {
      problem = "the marked log could not be read; ReloadScripts was sent, its outcome could not be read";
    }
    if (hit) {
      folder = dirname(hit.path);
      problem = await sharedLog(hit.path, owner?.pid, probe.processes);
      if (problem) await hit.handle.close();
      else log = new ReloadLog(hit, marker, probe.now);
    }
  }

  const reply = (row: Row, heading: string, lines: string[]): ReloadOutcome => {
    const body = [...lines, ...unknownOwner];
    return { row, log, heading, body, unbound, text: [`**${heading}**`, ...body].join("\n\n") };
  };
  const unsent = async (reason: string): Promise<ReloadOutcome> => {
    await log?.poll(() => Infinity);
    return log?.fatal
      ? reply("2a", `Workbench crashed: "${log.fatal}". ReloadScripts was not sent.`, [`Log folder: ${folder}`])
      : reply("2", `Reload not sent: ${reason}`, []);
  };

  try {
    if (notSent) return await unsent(notSent);
    if (pinned && !log) return blocked(`Reload not sent: log not decided (${problem?.split(";")[0]})`);
    if (pinned && (pinned.observe(await ownerState(client, owner!)) !== "same" || pinned.signal?.aborted)) {
      return blocked("Reload not sent: Workbench identity changed or the call was cancelled");
    }

    let tw: number | undefined;
    let answer: ReloadAnswer | undefined;
    let answeredAt = 0;
    let onSent!: () => void;
    const sent = new Promise<void>((done) => (onSent = done));
    if (watched && !leakAnswered(client, to ?? owner)) return await unsent(`the watcher on this Workbench stopped before ReloadScripts; ${WORLD_OPEN_NEXT}`);
    const done = sendReload(client, () => {
      if (pinned && log) {
        const size = log.pinnedSize();
        if (size === undefined) problem = "log evidence unavailable at send";
        else log.countFrom = size;
      } else if (client.separateLogs && log) {
        const atSend = client.reloadCandidates(owner)[0];
        if (atSend?.path === log.path) log.countFrom = atSend.size;
        else problem = "log evidence unavailable at send";
      }
      tw = probe.now();
      onSent();
    }, to).then((a) => {
      answer = a;
      answeredAt = probe.now();
    });
    await Promise.race([sent, done]);
    if (tw === undefined) {
      await done;
      const failed = answer as ReloadAnswer | undefined;
      if (failed?.cls === "deliveryUnknown") return reply("2", "ReloadScripts: delivery unknown", [failed.message]);
      if (failed && "refused" in failed && failed.refused) unbound = "ReloadScripts";
      return await unsent(failed && "message" in failed ? failed.message : "ReloadScripts was not written");
    }

    const start = tw;
    const deadline = () => (answer?.cls === "ok" && answer.bare ? Math.min(start + DEADLINE_MS, answeredAt + AFTER_OK_MS) : start + DEADLINE_MS);
    let state: OwnerState = "same";
    let row: Row | undefined;
    let held: Awaited<ReturnType<WorkbenchClient["blockingDialog"]>>;
    while (!row) {
      const seen = answer;
      const told = seen as ReloadAnswer | undefined;
      const blockedBy = told?.cls === "lost" && told.dialog ? told.message : held?.text;
      if (blockedBy) {
        await log?.poll(() => Infinity);
        const footer = log?.last.length ? `Last log lines:\n${log.last.join("\n")}` : "Last log lines: none available";
        return { ...reply("10a", "Not confirmed: ReloadScripts was sent, then a dialog blocked Workbench. It may finish once the dialog is answered.", [blockedBy]), mark: { ts, ta }, footer };
      }
      if (owner) {
        const now = await ownerState(client, owner);
        pinned?.observe(now);
        if (probe.now() <= deadline()) state = now;
      }
      await log?.poll(deadline);
      const late = probe.now() >= deadline();
      const arrived = answer !== seen && !late;
      row = decide(arrived || answeredAt > deadline() ? undefined : answer, state, log, problem, late);
      if (!row && !arrived) {
        const run = to ?? owner;
        if (!held && (answer as ReloadAnswer | undefined)?.cls === "ok" && run) held = await client.blockingDialog(false, run);
        if (held) continue;
        const wait = probe.sleep(Math.max(0, Math.min(POLL_MS, deadline() - probe.now())));
        await (answer ? wait : Promise.race([wait, done]));
      }
    }

    const seconds = Math.round((deadline() - start) / 1000);
    const quoted = (answer as { message?: string } | undefined)?.message;
    const heading: Record<Exclude<Row, "2" | "2a">, string> = {
      "3": `Workbench crashed: "${log?.fatal}"`,
      "4": `Workbench exited during the reload (PID ${owner?.pid})`,
      "5": state === "changed" ? "Not confirmed: the Workbench on the port changed" : "Not confirmed: could not read the Workbench process",
      "6": `Not confirmed: ${problem ?? log?.failure}`,
      "7": `Not confirmed: Workbench answered "${quoted}"`,
      "8": "Reload started after this request: compile failed",
      "9": "Reload started after this request: finished",
      "10": `Reload started after this request: not finished after ${seconds} s`,
      "10a": `Not confirmed: ReloadScripts answer still pending after ${seconds} s`,
      "11": `Not confirmed: no reload-start line after this request within ${seconds} s`,
    };
    const lines: string[] = [];
    if (row === "3" || row === "4") lines.push(folder ? `Log folder: ${folder}` : "Log evidence unavailable.");
    if (row === "8") lines.push(`"${log!.counting!.line}"`);
    if (row === "9") lines.push(`"${log!.counting!.line}"`, "It may not be the reload this call sent; it compiled scripts at least as new as those on disk when the request was made.");
    if (row === "11") {
      const trouble = await client.troubleNote(to ?? (owner && { pid: owner.pid, created: owner.created }));
      if (trouble) lines.push(trouble);
    }
    lines.push("ReloadScripts was sent.", ...unknownOwner);
    if (row === "4") client.noteConnection(false);
    const footer = log?.last.length ? `Last log lines:\n${log.last.join("\n")}` : "Last log lines: none available";
    const title = heading[row as keyof typeof heading];
    return { row, log, mark: { ts, ta }, footer, heading: title, body: lines, text: [`**${title}**`, ...lines].join("\n\n") };
  } finally {
    await log?.close();
  }
}

export async function unsavedRefusal(client: WorkbenchClient, readTitle: boolean, tail: string): Promise<string | undefined> {
  const unsaved = await client.checkUnsaved(
    `A script reload now would show Workbench's "Reload world" save prompt, which blocks every MCP call until a person answers it. Run wb_save first. ${tail}`,
    'if the world has unsaved edits, Workbench will show a blocking "Reload world" prompt.',
    undefined,
    `Reload refused: a layer this MCP created is not saved yet, and a reload now would show Workbench's blocking "Reload world" prompt. Run wb_save first. ${tail}`
  );
  if (unsaved && "refuse" in unsaved) return unsaved.refuse.replace(/^Refused: /, "Reload refused: ");
  if (readTitle) {
    const title = await client.worldTitle(pinnedBy(client)?.pid);
    if (title.state !== "clean") return `Reload refused: a world is open and its World Editor title could not be read as saved (${title.state === "unknown" ? title.why : "unsaved"}), so unsaved edits cannot be ruled out. Run wb_save first. ${tail}`;
  }
  return undefined;
}

export async function reloadRefusal(client: WorkbenchClient, scripts = true): Promise<string | undefined> {
  const tail = "Nothing was sent. Pass force=true to reload anyway.";
  const mode = await client.probeMode();
  if (mode === "play") return `Reload refused: Workbench is in play mode (read just now), and a reload ends the Play session. Call wb_stop first. ${tail}`;
  const run = scripts && mode === "edit" ? await reloadOwner(client) : undefined;
  if (run && !leakAnswered(client, run)) return `${WORLD_OPEN} (${NO_WATCHER}). ${WORLD_OPEN_NEXT}`;
  if (mode === "timeout" || (mode === "unknown" && !pinnedBy(client))) return `Reload refused: Workbench gave no readable mode within 3 s, so a running Play session cannot be ruled out. Check with wb_state, or call wb_stop if it is in Play. ${tail}`;
  const unsaved = await unsavedRefusal(client, scripts && mode === "edit", tail);
  if (unsaved) return unsaved;
  try {
    const pid = portOwner(await client.worldProbe.netstat(), client.port);
    const wins = pid ? await client.worldProbe.titles(pid) : undefined;
    if (wins && "wins" in wins && wins.wins.some((w) => w.cls === "#32768")) {
      return `Reload refused: a menu is open in Workbench PID ${pid} (for example Plugins). Close the menu first. ${tail}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function registerWbReload(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_reload",
    {
      description:
        "Reloads game scripts with Workbench's built-in NET API call ReloadScripts and reads the outcome from Workbench's console.log (waits up to 300 s). " +
        "The reply starts with one of: 'Reload started after this request: finished' (the only success), '... compile failed', '... not finished after <n> s', " +
        "'Not confirmed: <reason>', 'Reload not sent: <reason>', 'Workbench crashed: <log line>', 'Workbench exited during the reload', " +
        "or 'Reload refused' while an earlier reload of this MCP is still waiting, or, unless force is set, in Play, with unsaved world edits or with a menu open in Workbench. " +
        RELOAD_EVIDENCE +
        " target 'plugins' (and 'both', after 'finished' only) also tries one menu action, Plugins > Reload, through a handler, which may report 'not confirmed'.",
      inputSchema: {
        target: z
          .enum(["scripts", "plugins", "both"])
          .default("scripts")
          .describe("What to reload: scripts, plugins, or both"),
        force: z.boolean().default(false).describe("Reload even in Play (which ends the Play session), with unsaved world edits, or with a menu open"),
      },
    },
    async ({ target, force }) => {
      const held = await laneGate(client);
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let footer = "";
      const content = (text: string) => [{ type: "text" as const, text: text + formatConnectionStatus(client) + footer }];
      const refuse = (text: string) => ({ content: content(text + (target === "both" ? "\n\nPlugins were not tried." : "")), isError: true });
      const release = client.lockReload();
      if (!release) return refuse(RELOAD_LOCKED);
      const parts: string[] = [];
      try {
        const refused = force ? undefined : await reloadRefusal(client, target !== "plugins");
        if (refused) return { content: content(refused), isError: true };
        let isError = false;

        if (target !== "plugins") {
          const owner = await reloadOwner(client);
          const reload = await runReload(client, owner, pinnedBy(client) ? undefined : boundTo(client, owner));
          footer = reload.footer ? `\n\n${reload.footer}` : "";
          if (reload.row !== "9") return refuse(reload.text + (reload.row === "8" ? "\n\nscript_check lists the errors with file and line." : ""));
          parts.push(reload.text);
        }

        if (target !== "scripts") {
          const result = await client.call<Record<string, unknown>>("EMCP_WB_Reload", { target: "plugins" });
          const msg = String(result.message ?? "");
          if (/ExecuteAction=false/.test(msg)) {
            isError = true;
            parts.push(`**Plugin reload not confirmed**: ${msg}\n\nWorkbench did not confirm the menu action Plugins > Reload.`);
          } else {
            parts.push(`**Plugin reload triggered**\n\n${msg || "Reload triggered."}`);
          }
        }

        return { content: content(parts.join("\n\n")), ...(isError && { isError }) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const hint = e instanceof WorkbenchError && e.code === "TIMEOUT" ? " The reload may still be running; check console.log." : "";
        const kept = parts.length ? parts.join("\n\n") + "\n\n" : "";
        const skipped = target === "both" && !parts.length ? "\n\nPlugins were not tried." : "";
        const label = parts.length ? "Plugin reload failed" : "Error reloading";
        return { content: content(`${kept}${label}: ${msg}${hint}${skipped}`), isError: true };
      } finally {
        release();
      }
    }
  );
}
