import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { WORLD_STALE, WorkbenchError, laneGate, namesDialog, pinnedBy, type BoundPeer, type WorkbenchClient } from "../workbench/client.js";
import { compileRun, readGproj, resolveGproj, type WorkbenchRun } from "../workbench/cli.js";
import { ISSUE_CAP, ScriptIssues, engineMessage, parseRecord, sharedLog, type LoggedIssue } from "../workbench/reload-log.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { isLiftedLane, laneActingRefusal, liveWriteRefusal } from "../utils/lane-acting.js";
import { randomBytes } from "node:crypto";
import { sameRealPath } from "../utils/safe-path.js";
import { findGproj } from "../utils/game-paths.js";
import { dialogLine, headlessTarget, openWorkbenchRefusal } from "./mod.js";
import { RELOAD_LOCKED, runReload } from "./wb-reload.js";

type Owner = Awaited<ReturnType<WorkbenchClient["portOwnerInfo"]>>;
interface Result {
  text: string;
  isError?: boolean;
}

const notConfirmed = (reason: string, ...lines: string[]): Result => ({ text: [`not confirmed: ${reason}`, ...lines].join("\n\n"), isError: true });

const climbs = (file: string) => file.split(/[\\/]/).some((s) => /^\.\.[. ]*$/.test(s));
const unchecked = (file: string) => /^([\\/]|[A-Za-z]:)/.test(file) || climbs(file);

function there(path: string): "yes" | "no" | "unreadable" {
  try {
    statSync(path);
    return "yes";
  } catch (e) {
    return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "") ? "no" : "unreadable";
  }
}

function attributor(ownDir: string | undefined, roots: string[] | undefined): (file: string) => { own: boolean; label: string } {
  const others: { dir: string; id: string }[] = [];
  let unreadable: string | undefined;
  for (const root of roots ?? []) {
    let names: string[];
    try {
      if (!isAbsolute(root)) throw new Error("relative to a folder this MCP does not know");
      names = readdirSync(root);
    } catch {
      unreadable ??= root;
      continue;
    }
    for (const name of names) {
      const dir = join(root, name);
      const gproj = findGproj(dir) ?? join(dir, "addon.gproj");
      const found = there(gproj);
      if (found === "unreadable") unreadable ??= dir;
      if (found !== "yes" || [ownDir, ...others.map((o) => o.dir)].some((d) => d !== undefined && sameRealPath(d, dir, true))) continue;
      try {
        others.push({ dir, id: readGproj(gproj).id || name });
      } catch {
        unreadable ??= dir;
      }
    }
  }
  const other = (label: string) => ({ own: false, label });
  return (file) => {
    if (unchecked(file)) {
      const rel = ownDir && !climbs(file) && relative(ownDir, resolve(ownDir, file));
      return rel && !rel.startsWith("..") && !isAbsolute(rel) ? { own: true, label: "" } : other("unknown (path not checked)");
    }
    const own = ownDir ? there(join(ownDir, file)) : "no";
    if (own === "yes") return { own: true, label: "" };
    if (own === "unreadable") return other(`unknown (${ownDir} unreadable)`);
    if (!roots) return other("unknown (no addon roots)");
    const seen = others.map((o) => ({ ...o, file: there(join(o.dir, file)) }));
    const hits = seen.filter((o) => o.file === "yes");
    if (hits.length > 1) return other(`ambiguous: ${hits.map((h) => h.id).sort().join(", ")}`);
    const blind = seen.find((o) => o.file === "unreadable")?.dir ?? unreadable;
    if (blind) return other(`unknown (${blind} unreadable)`);
    return other(hits[0]?.id ?? (ownDir ? "not found on disk (game data or a packed addon)" : "unknown (own addon unknown)"));
  };
}

function addonId(gproj: string): string {
  try {
    return readGproj(gproj).id || basename(dirname(gproj));
  } catch {
    return basename(dirname(gproj));
  }
}

function listing(issues: ScriptIssues, gproj: string | undefined, roots: string[] | undefined, filter: string | undefined, failed: boolean, mine: (i: LoggedIssue) => boolean, allErrors = false): string[] {
  const ownDir = gproj && isAbsolute(gproj) ? dirname(gproj) : undefined;
  const where = attributor(ownDir, roots);
  const ownId = ownDir ? addonId(gproj!) : undefined;
  const groups = new Map<string, { own: boolean; label: string; errors: LoggedIssue[]; warnings: LoggedIssue[] }>();
  for (const kind of ["errors", "warnings"] as const) {
    for (const issue of issues[kind]) {
      const w = where(issue.file);
      const label = w.own ? ownId! : w.label;
      const key = `${w.own}:${label}`;
      if (!groups.has(key)) groups.set(key, { own: w.own, label, errors: [], warnings: [] });
      groups.get(key)![kind].push(issue);
    }
  }
  const out = [`Errors: ${issues.errors.length}, warnings: ${issues.warnings.length}.`];
  if (!ownDir) out.push("own addon unknown (no absolute -gproj)");
  if (!roots) out.push("no -addonsDir on the Workbench command line: other addons not looked up");
  for (const kind of ["errors", "warnings"] as const) {
    if (issues.capped[kind]) out.push(`Only the first ${ISSUE_CAP} ${kind} are kept; the log holds more.`);
  }
  if (failed && ownId && ![...groups.values()].some((g) => g.own && g.errors.length)) {
    out.push(`no errors in ${ownId}${issues.capped.errors ? ` among the first ${ISSUE_CAP} errors` : ""}`);
  }
  const prefix = filter?.replace(/\\/g, "/").toLowerCase();
  const line = (i: LoggedIssue, kind: string) => `- ${kind} \`${i.file}:${i.line}\` ${i.message}`;
  for (const g of [...groups.values()].sort((a, b) => Number(b.own) - Number(a.own) || a.label.localeCompare(b.label))) {
    const shown = g.warnings.filter((w) => mine(w) || (prefix !== undefined && w.file.replace(/\\/g, "/").toLowerCase().startsWith(prefix)));
    out.push(
      [`### ${g.label}${g.own ? " (this addon)" : ""}: errors ${g.errors.length}, warnings ${g.warnings.length}`,
        ...g.errors.filter((e) => allErrors || mine(e)).map((e) => line(e, "error")), ...shown.map((w) => line(w, "warning"))].join("\n")
    );
  }
  return out;
}

const folders = (list: string | undefined) => (list ?? "").split(",").map((d) => d.trim()).filter(Boolean);

type Validated = { configuration: string; errors: LoggedIssue[]; warnings: LoggedIssue[] };

async function validate(client: WorkbenchClient, to: BoundPeer, configurations: string[]): Promise<{ done: Validated[]; failed?: string; unchecked?: string } | { refused: string } | { timeout: WorkbenchError } | undefined> {
  const out: Validated[] = [];
  let unread: string | undefined;
  for (const configuration of configurations) {
    let r: { Errors?: unknown; Warnings?: unknown } | undefined;
    try {
      r = await client.rawCall<typeof r>("ValidateScripts", { Configuration: configuration }, { timeout: 120_000, to });
    } catch (e) {
      const unknown = e instanceof WorkbenchError && e.code === "API_ERROR" && e.message.includes("unknown configuration");
      if (unknown && out.length) return { done: out, unchecked: configuration, failed: unread };
      if (out.length || unknown) return { done: out, failed: `${configuration} was not validated: ${e instanceof Error ? e.message : String(e)}` };
      if (e instanceof WorkbenchError && e.boundRefused) return { refused: e.message };
      if (e instanceof WorkbenchError && e.code === "TIMEOUT") return { timeout: e };
      return undefined;
    }
    const { Errors, Warnings = [] } = r ?? {};
    if (!Array.isArray(Errors) || !Array.isArray(Warnings)) return out.length ? { done: out, failed: `${configuration} was not validated: no Errors and Warnings lists came back` } : undefined;
    const issues = (list: unknown[]) => list.flatMap((i) => {
      const { error, file, line } = (i ?? {}) as Record<string, unknown>;
      if (typeof file === "string" && typeof error === "string") return [{ file, line: Number(line) || 0, message: error }];
      unread ??= `${configuration} returned an entry without a file or a message: ${JSON.stringify(i)?.slice(0, 200)}`;
      return [];
    });
    out.push({ configuration, errors: issues(Errors), warnings: issues(Warnings) });
  }
  return { done: out, failed: unread };
}

function ownIssues(gproj: string | undefined, roots: string[] | undefined): (i: LoggedIssue) => boolean {
  const ownDir = gproj && isAbsolute(gproj) ? dirname(gproj) : undefined;
  const where = attributor(ownDir, roots);
  return (i) => {
    const w = where(i.file);
    return w.own || !ownDir || w.label === `unknown (${ownDir} unreadable)`;
  };
}

function ownFirst(all: { kind: "errors" | "warnings"; issue: LoggedIssue }[], mine: (i: LoggedIssue) => boolean): ScriptIssues {
  const issues = new ScriptIssues();
  for (const own of [true, false]) for (const { kind, issue } of all) if (mine(issue) === own) issues.put(kind, issue);
  return issues;
}

async function live(client: WorkbenchClient, o: Owner & { pid: number }, filter: string | undefined, configurations: string[]): Promise<Result> {
  if (!o.owned || o.created === undefined) {
    return notConfirmed(`Workbench PID ${o.pid} on port ${client.port} is not owned: ${o.why ?? "its creation time could not be read"}`);
  }
  const to = { pid: o.pid, created: o.created, refuse: () => undefined, owned: true, deps: client.ownerProbe };
  const changed = (send: string) => notConfirmed(`the Workbench on the port changed before ${send} was sent; nothing was sent to it`);
  const validated = await validate(client, to, configurations);
  if (validated && "refused" in validated) return changed("ValidateScripts");
  if (validated && "timeout" in validated) {
    if (namesDialog(validated.timeout)) return notConfirmed("a dialog blocks Workbench", validated.timeout.message);
    const trouble = await client.troubleNote(to);
    return notConfirmed("Workbench did not answer ValidateScripts in time, most likely because a dialog is open in it. Ask the user to check Workbench and answer it.", ...(trouble ? [trouble] : []));
  }
  const roots = folders(o.addonsDir);
  const mine = ownIssues(o.gproj, roots.length ? roots : undefined);
  if (validated) {
    const { done, failed: missed, unchecked } = validated;
    client.noteConnection(true);
    const issues = ownFirst(done.flatMap((v) => (["errors", "warnings"] as const).flatMap((kind) => v[kind].map((issue) => ({ kind, issue })))), mine);
    const list = listing(issues, o.gproj, roots.length ? roots : undefined, filter, issues.errors.length > 0, mine);
    const own = (kind: "errors" | "warnings") => done.some((v) => v[kind].some(mine));
    const failed = own("errors");
    const verdict = failed ? "compile failed" : missed ? `not confirmed: ${missed.split("\n")[0]}` : own("warnings") ? "not clean" : "compiled";
    return {
      text: [verdict, ...(missed ? [missed] : []), ...(unchecked ? [`Server scripts were not checked: this Workbench has no ${unchecked} configuration.`] : []), `ValidateScripts on Workbench PID ${o.pid} on port ${client.port}; nothing was reloaded. Only the addon's own lines are listed${filter === undefined ? "" : ", and every warning under the path asked for"}.`,
        done.map((v) => `${v.configuration}: errors ${v.errors.length}, warnings ${v.warnings.length}`).join("\n"), ...list].join("\n\n"),
      ...((failed || missed) && { isError: true }),
    };
  }
  let mode;
  try {
    mode = await client.probeMode(to);
  } catch (e) {
    if (e instanceof WorkbenchError && e.boundRefused) return changed("the mode probe");
    throw e;
  }
  switch (mode) {
    case "edit":
    case "no_world":
      break;
    case "play":
      return notConfirmed("Workbench is in play mode (read just now). Call wb_stop first, or wait for the play test to end.");
    case "timeout": {
      const trouble = await client.troubleNote(to);
      return notConfirmed("Workbench did not answer the mode probe in time, most likely because a dialog is open in it. Ask the user to check Workbench and answer it.", ...(trouble ? [trouble] : []));
    }
    case "no_handlers":
      return notConfirmed('could not read the Workbench mode (MCP handlers not loaded); mode: "headless" checks the files on disk');
    case "stale":
      return notConfirmed(WORLD_STALE);
    case "not_running":
      return notConfirmed(`Workbench is not running on ${client.endpoint}`);
    default:
      return notConfirmed("could not read the Workbench mode; run wb_diagnose");
  }

  const owner = { pid: o.pid, created: o.created, gproj: o.gproj };
  const r = await runReload(client, owner, to);
  if (r.unbound) return changed(r.unbound);
  if (r.row !== "8" && r.row !== "9") {
    const trouble = r.row === "2" || r.row === "10" || r.row === "10a" ? await client.troubleNote(to) : "";
    return notConfirmed(r.heading.replace(/^not confirmed: /i, ""), ...r.body, ...(trouble ? [trouble] : []));
  }
  const all = [...r.log!.issues.all.values()];
  const own = (kind: "errors" | "warnings") => all.some((a) => a.kind === kind && mine(a.issue));
  const failed = r.row === "8" || own("errors");
  const ownWarned = !failed && own("warnings");
  return {
    text: [failed ? "compile failed" : ownWarned ? "not clean" : "compiled", `Reload of Workbench PID ${o.pid} on port ${client.port}.`, ...listing(ownFirst(all, mine), o.gproj, roots.length ? roots : undefined, filter, failed, mine, r.row === "8")].join("\n\n"),
    isError: failed,
  };
}

function ownLogs(run: WorkbenchRun): { dir: string; text: string; mixed: boolean }[] {
  const params = `CLI Params: ${run.args.join(" ").replace(/"/g, "")}`.trimEnd();
  return run.newLogs.flatMap((dir) => {
    let text: string;
    try {
      text = readFileSync(join(dir, "console.log"), "utf-8");
    } catch {
      return [];
    }
    const headers = text.split(/\r?\n/).map((line) => engineMessage(line)?.trimEnd()).filter((m) => m?.startsWith("CLI Params:"));
    return headers.includes(params) ? [{ dir, text, mixed: headers.length !== 1 }] : [];
  });
}

async function headless(
  config: Config,
  client: WorkbenchClient,
  args: { addonName?: string; gprojPath?: string; addonsDirs?: string[]; path?: string },
  known?: Owner
): Promise<Result> {
  const target = headlessTarget(config, "compile", args.addonName, args.gprojPath, args.addonsDirs);
  if ("error" in target) return notConfirmed(target.error);
  const lifted = isLiftedLane(config);
  const anyway = "mod compile with force: true runs anyway.";
  if (lifted) {
    const conflict = liveWriteRefusal(config, dirname(target.gproj));
    if (conflict) return notConfirmed(conflict);
    let runs;
    try {
      runs = await client.reloadProbe.processes();
    } catch {
      return notConfirmed("the running Workbenches could not be read; nothing was started");
    }
    if (runs.length) return notConfirmed(openWorkbenchRefusal(config, anyway) ?? `Workbench is open: ${runs.map(({ pid }) => `PID ${pid}`).join(", ")}; nothing was started`);
  }
  const open = openWorkbenchRefusal(config, anyway);
  if (open) return notConfirmed(open);
  const o = known ?? (await client.portOwnerInfo());
  const port = client.port;
  const peer = o.pid !== undefined ? `Workbench PID ${o.pid} on port ${port} was not reloaded` : o.none ? `no Workbench is on port ${port}` : `any Workbench on port ${port} (not checked) was not reloaded`;
  const note = `Headless run on the files on disk; ${peer}.`;
  const run = await compileRun(config, target.gproj, undefined, args.addonsDirs, { identify: lifted ? client.ownExe : undefined, nonce: randomBytes(8).toString("hex") });
  const [log, second] = ownLogs(run);
  const tail = [...(log && !second ? [`Log: ${join(log.dir, "console.log")}`] : []), ...(run.savedCrashes ? [run.savedCrashes] : [])];
  const unsure = (reason: string) => notConfirmed(reason, note, ...tail);

  if (run.dialog) return unsure(dialogLine(run));
  if (run.timedOut) return unsure("the run timed out");
  if (!log) return unsure("the run's log could not be identified");
  if (second || log.mixed) return unsure("the log may be shared");
  const shared = await sharedLog(join(log.dir, "console.log"), 0, client.reloadProbe.processes);
  if (shared) return unsure(shared);
  const issues = new ScriptIssues();
  const kinds = new Set(
    log.text.split(/\r?\n/).map((line) => {
      issues.add(line);
      return parseRecord(line, "")?.kind;
    })
  );
  const roots = args.addonsDirs?.length ? args.addonsDirs : folders(config.addonsDir);
  const mine = ownIssues(target.gproj, roots.length ? roots : undefined);
  const all = [...issues.all.values()];
  const complete =
    kinds.has("workbenchGameModule") && kinds.has("gameModule") && kinds.has("startupEnd") && (run.exitCode === 0 || !!run.leakAssertEnded);
  const own = (kind: "errors" | "warnings") => all.some((a) => a.kind === kind && mine(a.issue));
  const failed = kinds.has("compileFailed") || own("errors") || (issues.errors.length > 0 && !complete);
  const ownWarned = !failed && own("warnings");
  if (!failed && !complete) return unsure("the compile did not complete in the log");
  return {
    text: [failed ? "compile failed" : ownWarned ? "not clean" : "compiled", note, ...listing(ownFirst(all, mine), target.gproj, roots.length ? roots : undefined, args.path, failed, mine, failed), ...tail].join("\n\n"),
    isError: failed,
  };
}

export function registerScriptCheck(server: McpServer, config: Config, client: WorkbenchClient, expected?: { pid: number; created: number }): void {
  server.registerTool(
    "script_check",
    {
      description:
        "Compile check of an addon's scripts with an error list (file, line, message, addon). The reply starts with 'compiled' (the only success), 'compile failed', 'not clean' (warnings in the addon's own files) or 'not confirmed: <reason>'. " +
        "Live route: first Workbench's built-in ValidateScripts, which needs no MCP handlers and reloads nothing, for each configuration (default WORKBENCH and the server's HEADLESS; the reply says so when this Workbench has no HEADLESS); clean means no error and no warning from the addon's own files, which are listed first; other warnings are counted, not listed. " +
        "Where Workbench does not answer ValidateScripts, the live route reloads the scripts of the Workbench that this MCP started on its port, as wb_reload does (a mode probe, one marker line in console.log, then ReloadScripts, each written only to that process), and reads the errors and warnings of that run from console.log. " +
        "Headless route: compiles the files on disk with a headless Workbench, as mod compile does; an open Workbench is not reloaded. " +
        "mode 'auto' takes the live route when something listens on the port and the headless route only when the port is read and empty. " +
        "On lanes W2 to W9, the live route reloads only this lane's owned Workbench and the headless route starts only this lane's exe. " +
        "Refused (no marker or reload is sent and nothing is started): a Workbench this MCP did not start, several or unread listeners, play mode, a Workbench that does not answer, missing handlers, a reload of this MCP still waiting, and a headless run while any Workbench is open. " +
        "It presses nothing and never starts the Workbench GUI. Warnings are counted per addon and listed only for 'path'.",
      inputSchema: {
        mode: z.enum(["auto", "live", "headless"]).default("auto").describe("auto, live (reload the running Workbench) or headless (compile the files on disk)"),
        path: z.string().optional().describe("List the warnings whose script path starts with this (case does not matter; / or \\)"),
        configuration: z.string().min(1).optional().describe("(live) Script configuration for ValidateScripts, e.g. WORKBENCH, PC, XBOX, PS4, PS5; default: WORKBENCH, and HEADLESS where Workbench has it"),
        addonName: z.string().min(1).optional().describe("(headless) Addon folder name under the project path; default as in mod compile"),
        gprojPath: z.string().optional().describe("(headless) Path to the .gproj instead of addonName"),
        addonsDirs: z.array(z.string()).optional().describe("(headless) Folders for -addonsDir on this run, as in mod compile"),
      },
    },
    async ({ mode = "auto", configuration, ...args }) => {
      const content = (r: Result, footer = "") => ({ content: [{ type: "text" as const, text: r.text + footer }], ...(r.isError && { isError: true }) });
      const held = laneActingRefusal(config);
      if (held && !isLiftedLane(config)) return content({ text: held, isError: true });
      const release = client.lockReload();
      if (!release) return content({ text: RELOAD_LOCKED, isError: true });
      try {
        const wrongRun = (run: NonNullable<typeof expected>) => content(notConfirmed(`the Workbench on this port is not run wb-${run.pid}-${run.created}`));
        if (expected && mode !== "live") return wrongRun(expected);
        if (mode === "headless") return content(await headless(config, client, args));
        let o = await client.portOwnerInfo();
        const port = client.port;
        if (o.pid !== undefined) {
          const initial = o;
          const refused = await laneGate(client);
          if (refused) return content({ text: refused, isError: true });
          if (isLiftedLane(config)) {
            const pin = pinnedBy(client)!;
            o = await client.portOwnerInfo();
            if (!o.owned || o.pid !== pin.pid || o.created !== pin.created) {
              return content(notConfirmed(`the Workbench on port ${port} is not this lane's pinned Workbench PID ${pin.pid}; nothing was sent to it`));
            }
          }
          if (expected && o.owned && o.created !== undefined && [initial, o].some(s => s.pid !== expected.pid || s.created !== expected.created)) return wrongRun(expected);
          if (o.owned && (args.addonName !== undefined || args.gprojPath !== undefined)) {
            const wanted = resolveGproj(config, args.addonName, args.gprojPath);
            if (!wanted || !o.gproj || !sameRealPath(wanted, o.gproj)) {
              return content(notConfirmed(`Workbench PID ${o.pid} on port ${port} runs ${o.gproj ?? "an unknown project"}, not ${wanted ?? args.gprojPath ?? args.addonName}; nothing was checked. Leave the target out to check the running project, or close that Workbench and use mode: "headless"`));
            }
          }
          const result = await live(client, { ...o, pid: o.pid }, args.path, configuration ? [configuration] : ["WORKBENCH", "HEADLESS"]);
          return content(result, formatConnectionStatus(client));
        }
        if (o.unknown === "several") return content(notConfirmed(`several processes listen on port ${port}`));
        if (o.unknown === "unread") return content(notConfirmed(`who listens on port ${port} could not be read`));
        if (!o.none) return content(notConfirmed(`who listens on port ${port} was not checked (not a local host, or not Windows)`));
        if (expected) return wrongRun(expected);
        const dialog = await client.blockingDialog(true);
        if (mode === "live" || dialog) return content(notConfirmed(`nothing listens on port ${port}; mode: "headless" checks the files on disk`, ...(dialog ? [dialog.text] : [])));
        return content(await headless(config, client, args, o));
      } catch (e) {
        return content(notConfirmed(e instanceof Error ? e.message : String(e)));
      } finally {
        release();
      }
    }
  );
}
