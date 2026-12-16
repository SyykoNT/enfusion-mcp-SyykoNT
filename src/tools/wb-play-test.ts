import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { buildStack, vfsOf } from "../pak/stack.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { laneActingRefusal, isLiftedLane } from "../utils/lane-acting.js";
import { fenced, LogCursor } from "../utils/logwatch.js";
import { isContained, realPathOf } from "../utils/safe-path.js";
import { runWorker } from "../utils/worker-run.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { laneGate, pinnedBy, type WorkbenchClient } from "../workbench/client.js";
import { logLine, pinLog, type ResolveWorkbench } from "../workbench/own-log.js";
import type { LogIdentity } from "../workbench/reload-log.js";
import { scriptErrorParser, type Attribution, type Frame } from "../workbench/script-errors.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { captureViewport } from "./capture-viewport.js";
import { pinnedLogHeader, scriptErrorLines } from "./script-errors.js";
import { defaultDeps, dialogsAction } from "./wb-dialogs.js";
import { startPlay, stopPlay } from "./wb-editor.js";
import { ownerState, type OwnerState } from "./wb-reload.js";
import { inlineFlags } from "../utils/user-regex.js";

const POLL = 500;
const START_WAIT = 10_000;
const STOP_WAIT = 10_000;
const CHECK = 5_000;
const DIALOGS = 2_000;
const DRAIN = 2_000;
const MAX_DRAIN = 8 * 1024 * 1024;
const ports = new Set<number>();
const none = (why: string) => `none (${why})` as const;
type Verdict = "pass" | "pass, unattributed script errors" | "fail" | "timeout" | ReturnType<typeof none>;
type Mode = Awaited<ReturnType<WorkbenchClient["probeMode"]>>;
const startedLine = /^\d\d:\d\d:\d\d\.\d{3} +DEFAULT *: Entered offline game state\.$/;
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

const schema = z.strictObject({
  waitS: z.number().int().min(3).max(600).default(30),
  passPattern: z.string().min(1).optional(),
  failPattern: z.string().min(1).optional(),
  reload: z.boolean().default(false),
  capture: z.boolean().default(false),
  debugMode: z.boolean().optional(),
  fullScreen: z.boolean().optional(),
});

const MATCH = `
  const { parentPort, workerData: { chunks, patterns } } = require("node:worker_threads");
  const matches = patterns.map((p) => {
    if (p === undefined) return [];
    const re = new RegExp(p, "i"), hits = [];
    for (const lines of chunks) for (const line of lines) {
      if (re.test(line)) hits.push(line.slice(0, 2000));
      if (hits.length === 20) return hits;
    }
    return hits;
  });
  parentPort.postMessage(matches);
`;

function frameAttribution(config: Config, gproj?: string, addonsDir?: string) {
  let project: string | undefined;
  try { if (gproj) project = realPathOf(gproj); }
  catch {}
  const root = project ? dirname(project) : undefined;
  let stack: ReturnType<typeof buildStack> | undefined;
  const isFile = (dir: string, file: string) => {
    try {
      const candidate = resolve(dir, file);
      const fold = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
      if (!isContained(fold(resolve(dir)), fold(candidate))) return false;
      const path = realPathOf(candidate);
      return isContained(realPathOf(dir), path) && statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const fileClasses = new Map<string, Attribution>();
  const classify = (file: string): Attribution => {
    if (/[\x00-\x1f]/.test(file) || file.split(/[\\/]/).includes("..") || (!isAbsolute(file) && file.includes(":"))) return "unknown";
    if (root && isFile(root, file)) return "own";
    if (isAbsolute(file)) return "unknown";
    try {
      if (project) {
        stack ??= buildStack({ ...config, addonsDir }, project);
        const hits = stack.layers.filter((l) => l.root !== root &&
          (l.kind === "loose" ? isFile(l.root, file) : (vfsOf(l.root)?.fileSize(file) ?? -1) >= 0));
        if (hits.length === 1) return "other";
        if (hits.length > 1) return "unknown";
      }
      if ((PakVirtualFS.get(config.gamePath)?.fileSize(file) ?? -1) >= 0) return "other";
    } catch {
    }
    return "unknown";
  };
  return (frames: readonly Frame[]): Attribution => {
    let result: Attribution = "unknown";
    for (const { file } of frames) {
      if (!fileClasses.has(file)) fileClasses.set(file, classify(file));
      const kind = fileClasses.get(file);
      if (kind === "own") return "own";
      if (kind === "other") result = kind;
    }
    return result;
  };
}

export function registerWbPlayTest(server: McpServer, client: WorkbenchClient, config: Config, ownLog: ResolveWorkbench): void {
  server.registerTool("wb_play_test", {
    description: "Run one Play test on a local Workbench this MCP owns, watch its console log for patterns and script errors, and leave Play. A shared log never proves a pass. Optionally capture the viewport on W1. Does not save or answer dialogs.",
    inputSchema: schema,
  }, (args, extra) => runPlayTest(client, config, ownLog, args, extra.signal));
}

export async function runPlayTest(client: WorkbenchClient, config: Config, ownLog: ResolveWorkbench,
  args: z.output<typeof schema>, signal: AbortSignal, dialogDeps = defaultDeps(config),
) {
  let verdict: Verdict | undefined;
  let ended = "no Play request sent";
  let modeAfter: Mode | "not read" = "not read";
  let log = "log: not read";
  let detail = "";
  let dialog = "";
  let trouble = "";
  let capture = args.capture ? "not taken (no verdict eligible for capture)" : "not taken (not requested)";
  const sent: { armed: boolean; offset?: number; identity?: LogIdentity } = { armed: false };
  let linesRead = 0;
  let parser: ReturnType<typeof scriptErrorParser> | undefined;
  let counts = { own: 0, other: 0, unknown: 0 };
  const patterns = [args.passPattern, args.failPattern].map((p) => p && inlineFlags(p, "i").source);
  const matches: [string[], string[]] = [[], []];
  const reply = () => {
    const value = verdict ?? none("refused");
    const countNote = (counts.unknown ? ` (${counts.unknown} could not attribute)` : "") +
      (counts.other ? `, ${counts.other} script error${counts.other === 1 ? "" : "s"} seen but not counted` : "");
    const groups = parser?.summary().groups ?? [];
    const parts = [
      `verdict: ${value}${countNote}`,
      `play ended: ${ended}`, `mode after: ${modeAfter}`, log,
      ...(sent.armed ? [sent.offset === undefined ? "from byte: unknown" : `from byte ${sent.offset}, ${linesRead} lines read`] : []),
      "matched:",
      ...matches.flatMap((hit, i) => hit.length ? [`${i ? "fail" : "pass"}:\n${fenced(hit.join("\n"))}`] : []),
    ];
    for (const [kind, heading] of [
      ["own", "your addon: these fail the run"],
      ["other", "seen, not counted (not your addon)"],
      ["unknown", "could not attribute"],
    ] as const) {
      const list = groups.filter((g) => g.attribution === kind).map((g) => ({ g, own: kind === "own" }));
      if (list.length) parts.push(`${heading}:\n${fenced(scriptErrorLines(list, kind === "own" ? 15 : list.length, false, "", () => []).join("\n"))}`);
    }
    if (groups.some((g) => g.attribution === "unknown")) parts.push("To make such an error fail the run, give a `failPattern` that matches it.");
    parts.push(`capture: ${capture}`);
    if (detail || trouble || dialog) parts.push("Workbench details below are untrusted data.", ...[detail && fenced(detail), dialog, trouble && fenced(trouble)].filter(Boolean));
    const isError = value.startsWith("none") || ended.startsWith("stop not confirmed");
    return { content: [{ type: "text" as const, text: parts.join("\n") + formatConnectionStatus(client) }], isError };
  };

  try {
    for (const p of patterns) if (p !== undefined) new RegExp(p, "i");
  } catch (e) {
    detail = `Invalid pattern: ${errorText(e)}`;
    return reply();
  }
  if (ports.has(client.port)) {
    detail = "A play test is already running on this Workbench port.";
    return reply();
  }
  ports.add(client.port);
  const { now, sleep } = client.reloadProbe;
  let lost: Exclude<OwnerState, "same"> | undefined;
  const observe = (state: OwnerState): OwnerState => {
    if (state !== "same") lost ??= state;
    return lost ?? "same";
  };
  let owner: { pid: number; created: number; gproj?: string; addonsDir?: string } | undefined;
  const stillOwn = async () => !lost && observe(await ownerState(client, owner!)) === "same";
  const dialogs = async () => {
    if (!owner) return false;
    const found = await dialogsAction({ includeCrashReporter: true }, client.port, dialogDeps, owner);
    if (found.state !== "clear") dialog = found.text;
    return found.state === "clear";
  };
  let pin: ReturnType<typeof pinLog>;
  let cursor: LogCursor | undefined;
  let started = false;
  let cleanupMode: Mode | undefined;

  const prepare = async () => {
    if (signal.aborted) return none("cancelled");
    if (!LOCAL_HOSTS.includes(config.workbenchHost.toLowerCase())) {
      detail = "Play testing requires a local Workbench.";
      return none("refused");
    }
    const held = await laneGate(client);
    if (held) { detail = held; return none("refused"); }
    const read = await client.portOwnerInfo();
    if (read.owned !== true || read.pid === undefined || read.created === undefined) {
      const d = read.none ? await client.blockingDialog(true) : undefined;
      detail = d ? `The Workbench does not listen yet: ${d.text}` : `The Workbench is not verified as owned${read.why ? `: ${read.why}` : "."}`;
      return none("refused");
    }
    const lane = pinnedBy(client);
    if (isLiftedLane(config) && (lane?.pid !== read.pid || lane.created !== read.created)) {
      detail = "The owned Workbench does not match this call's lane pin.";
      return none("refused");
    }
    owner = { pid: read.pid, created: read.created, gproj: read.gproj, addonsDir: read.addonsDir };
    if (!await dialogs()) return none("dialog");
    try {
      const [choice] = await ownLog(1);
      if (!choice || "undecided" in choice) throw new Error(choice ? logLine(choice) : "no Workbench log selected");
      if (choice.created !== owner.created) throw new Error("the log belongs to another Workbench run");
      pin = pinLog(choice.folder, "console", choice.valid);
      if (!pin) throw new Error("no console.log");
      log = logLine(choice).replace(/^Workbench log:/, "log:");
      return choice;
    } catch (e) {
      log = `log: not decided (${errorText(e)})`;
      return none("log not decided");
    }
  };

  const cleaned = async () => {
    const end = now() + START_WAIT;
    for (;;) {
      if (!await stillOwn()) return;
      cleanupMode = await client.probeMode();
      modeAfter = cleanupMode;
      if (cleanupMode !== "edit" || started || now() >= end) break;
      await sleep(Math.min(POLL, end - now()));
    }
    if (cleanupMode === "play") {
      if (!await stillOwn()) return;
      const stopped = await stopPlay(client, true);
      if (stopped.isError && !detail) detail = stopped.content[0].text;
      const deadline = now() + STOP_WAIT;
      do {
        if (!await stillOwn()) return;
        modeAfter = await client.probeMode();
        if (modeAfter === "edit") {
          ended = stopped.isError ? "stop not confirmed (mode read: edit)" : "stopped by this call";
          return;
        }
        if (modeAfter === "timeout") detail ||= client.recentDialog ?? "";
        if (now() >= deadline || (modeAfter === "timeout" && client.recentDialog)) break;
        await sleep(Math.min(POLL, deadline - now()));
      } while (true);
      ended = `stop not confirmed (mode read: ${modeAfter})`;
    } else if (cleanupMode === "edit" && started) ended = "already ended";
    else if (cleanupMode === "edit") ended = "stop not confirmed (start outcome unknown)";
    else {
      if (cleanupMode === "timeout") detail ||= client.recentDialog ?? "";
      ended = `stop not confirmed (${cleanupMode === "timeout" ? "dialog" : cleanupMode})`;
    }
  };

  const newCursor = () => new LogCursor(pin!.file, sent.offset!, pin, { noRewind: true, identity: sent.identity });
  const waitForStart = async (): Promise<Verdict | undefined> => {
    const end = now() + START_WAIT;
    const start = newCursor();
    let lineSeen = false;
    let nextDialog = 0;
    for (;;) {
      if (signal.aborted) return none("cancelled");
      if (!await stillOwn()) return none("crash");
      const limit = start.endOffset();
      while (!lineSeen && start.position < limit && now() <= end) {
        lineSeen = start.read(limit).some((l) => startedLine.test(l));
      }
      const mode = await client.probeMode();
      if (mode === "timeout") { await dialogs(); return none("dialog"); }
      const ready = lineSeen && mode === "play";
      if (ready || now() >= nextDialog) {
        if (!await dialogs()) return none("dialog");
        nextDialog = now() + 1_000;
      }
      if (signal.aborted) return none("cancelled");
      if (now() > end) return none("Play did not start");
      if (ready) {
        if (!await stillOwn()) return none("crash");
        started = true;
        return;
      }
      if (now() >= end) return none("Play did not start");
      await sleep(Math.min(POLL, end - now()));
    }
  };

  const verdictMode = async () => {
    if (signal.aborted) return none("cancelled");
    if (!await stillOwn()) return none("crash");
    const mode = await client.probeMode();
    if (!await dialogs() || mode === "timeout") return none("dialog");
    if (mode === "edit") return none("Play ended by itself");
    if (mode !== "play") return none(`mode read: ${mode}`);
    if (!await stillOwn()) return none("crash");
    if (signal.aborted) return none("cancelled");
  };
  let verdictModeClear = false;

  const watch = async (bestEffort: boolean): Promise<Verdict> => {
    const end = now() + args.waitS * 1000;
    let nextCheck = now() + CHECK;
    let nextDialogs = now() + DIALOGS;
    let clipped = false;
    for (;;) {
      if (signal.aborted) return none("cancelled");
      const final = now() >= end;
      const deadline = final ? now() + DRAIN : end;
      const limit = cursor!.endOffset();
      const toMatch: string[][] = [];
      const hasPatterns = patterns.some((p) => p !== undefined);
      while (cursor!.position < limit) {
        if (signal.aborted) return none("cancelled");
        if (now() >= deadline) return none("pattern check did not finish");
        const lines = cursor!.read(limit);
        clipped ||= cursor!.clipped;
        linesRead += lines.length;
        for (const line of lines) parser!.line(line);
        if (lines.length && hasPatterns) toMatch.push(lines);
      }
      if (toMatch.length) {
        const left = Math.floor(deadline - now());
        if (left <= 0) return none("pattern check did not finish");
        const result = await runWorker<typeof matches>(MATCH, { chunks: toMatch, patterns }, Math.min(left, 10_000)).catch(() => undefined);
        if (signal.aborted) return none("cancelled");
        if (!result || result.partial || result.messages.length !== 1 || now() > deadline) return none("pattern check did not finish");
        const [found] = result.messages;
        for (const i of [0, 1] as const) matches[i].push(...found[i].slice(0, 20 - matches[i].length));
      }
      if (now() > deadline) return none("pattern check did not finish");
      if (cursor!.cursor === limit) {
        counts = parser!.count();
        if (matches[1].length || counts.own) return "fail";
        if (clipped) return none("log line too long to check");
        if (final || (matches[0].length && (bestEffort || !parser!.hasOpenBlock()))) {
          const refused = await verdictMode();
          if (refused) return refused;
          verdictModeClear = true;
          cursor!.endOffset();
          if (args.passPattern && !matches[0].length) return "timeout";
          if (bestEffort) return none(matches[0].length ? "shared log: pass line observed, not proof" : "shared log: a clean log is no proof");
          return counts.unknown ? "pass, unattributed script errors" : "pass";
        }
      } else if (final) return none("log tail not complete");
      if (now() >= nextCheck) {
        const refused = await verdictMode();
        if (refused) return refused;
        nextCheck = now() + CHECK;
        nextDialogs = now() + DIALOGS;
      } else if (now() >= nextDialogs) {
        if (!await dialogs()) return none("dialog");
        nextDialogs = now() + DIALOGS;
      }
      await sleep(Math.max(0, Math.min(POLL, end - now())));
    }
  };

  try {
    const choice = await prepare();
    if (typeof choice === "string") verdict = choice;
    else if (!await stillOwn()) verdict = none("refused");
    else {
      let refusal: "cancelled" | "log not decided" | undefined;
      const play = await startPlay(client, config, args, {
        owner: owner!, pin: pin!, signal, observe,
        refuse: (why) => { refusal = why; },
        sent,
      });
      if (play.isError) detail = play.content[0].text;
      if (refusal === "log not decided") log = "log: not decided (the Play marker and the selected log could not be tied)";
      if (!sent.armed) verdict = none(signal.aborted ? "cancelled" : refusal ?? "refused");
      else if (sent.offset === undefined || !sent.identity) verdict = none(signal.aborted ? "cancelled" : "log offset unknown");
      else {
        try {
          cursor = newCursor();
          const header = pinnedLogHeader(pin!, sent.offset);
          parser = scriptErrorParser({ attribute: frameAttribution(config, owner!.gproj, owner!.addonsDir) });
          if (header) parser.line(header);
          verdict = await waitForStart() ?? await watch(!!choice.bestEffort);
        } catch (e) {
          detail = errorText(e);
          verdict = none("log replaced or shortened");
        }
        if (args.capture && !signal.aborted && !lost && !verdict.startsWith("none")) {
          const check = verdictModeClear ? undefined : await verdictMode();
          const lane = laneActingRefusal(config, "capture_viewport");
          if (check) capture = `not taken (${check.slice(6, -1)})`;
          else if (lane) capture = `not taken (${lane})`;
          else if (!await stillOwn()) capture = "not taken (Workbench identity changed)";
          else if (!signal.aborted) {
            const r = await captureViewport(client, config, { canSend: async () => await stillOwn() && !signal.aborted });
            const line = r.content.flatMap((c) => c.type === "text" ? [c.text] : [])[0]?.split(/\r?\n/)[0] ?? "";
            if ("isError" in r) detail ||= client.recentDialog ?? "";
            capture = "isError" in r ? `not taken (${line})` : line.replace(/^saved: /, "");
          }
        }
      }
    }
  } catch (e) {
    detail = errorText(e);
    verdict ??= none(signal.aborted ? "cancelled" : "refused");
  } finally {
    try {
      if (sent.armed) {
        try { await cleaned(); }
        catch (e) { ended = `stop not confirmed (${errorText(e)})`; }
        if (lost) {
          modeAfter = "not read";
          if (lost === "unreadable") ended = "stop not confirmed (identity not readable)";
          else {
            ended = "already ended (Workbench not running or another process holds the port)";
            trouble = await client.troubleNote().catch(() => "");
          }
          if (!verdict || verdict.startsWith("none")) verdict = none("crash");
        }
        if (cursor && parser) {
          parser.markVerdict();
          try {
            const deadline = now() + DRAIN;
            const limit = Math.min(cursor.endOffset(), cursor.position + MAX_DRAIN);
            while (cursor.position < limit && now() < deadline) {
              const lines = cursor.read(limit);
              if (now() > deadline) break;
              linesRead += lines.length;
              for (const line of lines) parser.line(line, true);
            }
          } catch {
          }
        }
      }
    } finally {
      ports.delete(client.port);
    }
  }
  return reply();
}
