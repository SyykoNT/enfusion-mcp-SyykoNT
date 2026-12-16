import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns/promises";
import { Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { freemem } from "node:os";
import { encodeRequest, decodeResponse } from "./protocol.js";
import { logger } from "../utils/logger.js";
import { findGproj, findWorkbenchExe, holds, isProtectedAddon, myGamesDir, protectedAddonOf, UNLISTED } from "../utils/game-paths.js";
import { fullyQualified } from "../http/profiles.js";
import { FORBIDDEN_HINT, forbiddenReason, forbiddenRoot, sameRealPath } from "../utils/safe-path.js";
import { argValue, fullImage, listProcesses, netstat, probeProcess, processInfoAsync, processVerdict, readProcessIdentity, sameProcessImage, sleep, steamInSession, validCreation, type ProcInfo, type ProcessIdentity } from "../utils/process.js";
import { OWNER, WORKBENCH_INSTANCES, authorizingRecord, connectionPid, createdOf, diagnosticRecordAllows, ownCreated, pidInstanceFile, pidsOn, readInstance, readLaunchRecord, readListeners, workbenchOwnership, writeInstance, type Instance, type LaunchGrant, type OwnershipDeps } from "../utils/instances.js";
import { laneWorkbenchLogs, parseScriptIssues, workbenchProfileDir } from "./cli.js";
import { LaunchWatchdogError, sharedLaunchLog, watchLaunch } from "../watchdog/launch.js";
import { untilPopup } from "../watchdog/popups.js";
import { pinLog } from "./own-log.js";
import { duplicateAddonError, readInfo } from "../pak/stack.js";
import { newEventCursor, recordedLogs, stamp, startWatcher, sweepForStart, watcherAnswers, watcherBase, type EventCursor } from "../watchdog/wb-watch.js";
import { LOCAL_HOSTS, attachDeps, ensureWatched, type AttachResult } from "../watchdog/auto-attach.js";
import { probeDialogs, probeMainTitles, probeTitles, type TitleProbe } from "../watchdog/probe.js";
import { formatDialogs, portOwner, unsavedWorld, type DialogProbe, type WinInfo } from "../watchdog/signals.js";
import { checkLaneLogs, type Config } from "../config.js";
import { logCandidates } from "./reload-log.js";
import { checkNetApi, checkable, classifyNoAnswer, leftoverHoldsPort, noAnswerText, portPids, preflight, probe as preflightDefaults, runLog, witnessedReporters, type PreflightInput } from "./launch-preflight.js";
import { generateGproj } from "../templates/gproj.js";
import { STOCK_WORKBENCH_EXE, findWorkbenchPids, isStockImage, isWorkbenchCmd, workbenchImages } from "../utils/workbench-image.js";
import { git, gitOrNull } from "../release/git.js";
import { isLiftedLane, isRead, LANE_BIND_RECOVERY, laneActingRefusal, netRefusal } from "../utils/lane-acting.js";
import { HeldError, assertHeldWrites, hold, holdByLooks, type Held } from "../utils/held-files.js";
import { addonsDirsOfCmd, answerText, fileId, closeCandidates, closeSocket, holdCloseRun, type RunHolder, holdRun, holdStart, laneBoundPeer, lanePin, laneProcess, launchExe, loadedConflict, pinOfPeer, profileProjectOfCmd, workbenchRuns, type LanePin, type LaneProcess, type SpawnReport, type StartHolder, type WorkbenchRun } from "../utils/lane-process.js";
import { holdLaunchEvidence, type EvidenceHold } from "./native.js";
import { absentHandlers, handlerEvidenceLine, handlerProject, inspectHandlerDisk, netstatConnection, UNKNOWN_HANDLERS, type HandlerEvidence } from "./handler-presence.js";

const DEFAULT_CLIENT_ID = "EnfusionMCP";
const DEFAULT_TIMEOUT_MS = 10_000;
const DIALOG_CHECK_MS = 1000;
const WATCHER_ANSWER_MS = 20_000;
const BOUND_CHECK_MS = 20_000;
const MAX_RESPONSE_SIZE = 10 * 1024 * 1024;
const WORKBENCH_SUBDIR = "Workbench";
const HANDLER_FOLDER = "EnfusionMCP";
const HANDLER_PATH = `Scripts/WorkbenchGame/${HANDLER_FOLDER}/`;
const BUNDLED_HANDLERS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "mod", "Scripts", "WorkbenchGame", HANDLER_FOLDER);
const LAUNCH_POLL_INTERVAL_MS = 3_000;
const SCRIPTS_FAILED_WAIT_MS = 4_000;
type PopupWatch = ReturnType<typeof watchLaunch> & { popup: ReturnType<typeof untilPopup>["popup"] };
const LAUNCH_TIMEOUT_MS = 90_000;
const WORLD_LAUNCH_TIMEOUT_MS = 300_000;
const MIN_FREE_GB = 4;
const WARN_FREE_GB = 9;
const START_GAP_MS = 2_000;
const MAX_START_WAIT_MS = 4_000;
const PIN_CHECK_MS = 20_000;

const SENT_UNCONFIRMED = ". The request was sent, and its outcome could not be confirmed";

interface PinSlot {
  readonly binding: Readonly<Instance> | undefined;
  taken?: Promise<string | undefined>;
  pin?: LanePin;
  peer?: BoundPeer;
  invocationAuthority?: ReturnType<WorkbenchClient["issuePinned"]>;
  acted?: boolean;
  deliveryUnknown?: boolean;
  refused?: string;
}
const invocations = new AsyncLocalStorage<Map<object, PinSlot>>();

export const inInvocation = <T>(run: () => T, client?: WorkbenchClient): T =>
  client ? client.inInvocation(run) : invocations.run(new Map(), run);

export const laneGate = async (client: WorkbenchClient): Promise<string | undefined> =>
  isLiftedLane(client) ? client.takePin() : laneActingRefusal(client);

export const pinnedBy = (client: object): LanePin | undefined => invocations.getStore()?.get(client)?.pin;

export const pinRefusal = (client: object): string | undefined => invocations.getStore()?.get(client)?.refused;

const LIVE_TOOL = /^(wb_|runtime_|scenario_create|capture_viewport$|game_duplicate$|script_check$|mission_preflight$)/;

async function withPending(client: WorkbenchClient, reply: unknown): Promise<unknown> {
  const result = (await reply) as { content?: { type: string; text?: string }[] };
  const shown = result.content?.some((c) => c.text?.includes("`Pending: "));
  const note = shown ? "" : client.pendingNote();
  return note ? { ...result, content: [...(result.content ?? []), { type: "text", text: `\`Pending: ${note}\`` }] } : result;
}

export function invocationTools(server: McpServer, client?: WorkbenchClient): McpServer {
  return new Proxy(server, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "registerTool") return value.bind(target);
      return (name: string, def: unknown, handler: (...a: unknown[]) => unknown) =>
        value.call(target, name, def, (...a: unknown[]) => inInvocation(() => (client?.hasPending && LIVE_TOOL.test(name) ? withPending(client, handler(...a)) : handler(...a)), client));
    },
  });
}

export const ADDONS_DIRS_NOT_APPLIED = (why: string) =>
  `addonsDirs was not applied: ${why}, and a running Workbench keeps the -addonsDir it started with. Close it and launch again to use these folders.`;

export function buildLaunchArgs(opts: { gproj?: string | null; addonsDir?: string; unattended?: boolean; worldPath?: string; logsDir?: string }): string[] {
  const { gproj, addonsDir, unattended, worldPath } = opts;
  if (worldPath && !gproj) {
    throw new WorkbenchError(`Refused: worldPath needs a project to open it in; pass gprojPath (or set ENFUSION_DEFAULT_MOD).`, "LAUNCH_FAILED");
  }
  if (worldPath && (worldPath.includes('"') || !worldPath.toLowerCase().endsWith(".ent"))) {
    throw new WorkbenchError(`Refused: worldPath must be a world (.ent) file with no quote characters: ${worldPath}`, "LAUNCH_FAILED");
  }
  const args: string[] = [];
  if (gproj) args.push("-gproj", gproj);
  if (addonsDir) args.push("-addonsDir", addonsDir);
  if (unattended) args.push("-noThrow");
  if (worldPath) args.push("-wbModule=WorldEditor", "-run", "-load", worldPath.replace(/^\{[0-9A-Fa-f]{16}\}/, ""));
  if (opts.logsDir) args.push("-logsDir", opts.logsDir);
  return args;
}

function excludeNeeded(addonDir: string): { place: GitPlace; line: string; note?: undefined } | { note: string; place?: undefined } | undefined {
  let state: ReturnType<typeof handlerGitState>;
  try {
    state = handlerGitState(addonDir);
  } catch {
    return { note: `git was not found on PATH, so the MCP could not check whether ${addonDir} is a git repo; if it is, keep ${HANDLER_PATH} out of your commits.` };
  }
  if (!state) return undefined;
  if (state.tracked.length) {
    throw new WorkbenchError(
      `Refused: handler files are committed in this repo (${state.tracked.length}, e.g. ${state.tracked[0]}); an exclude cannot hide tracked files. ` +
        `Remove them from git first (git rm -r --cached ${HANDLER_PATH}, then commit), then try again. Nothing was copied.`,
      "LAUNCH_FAILED"
    );
  }
  if (state.ignored) return undefined;
  const place = gitPlace(addonDir);
  if (!place) throw new WorkbenchError(`Refused: git did not name the exclude file of ${addonDir}. Nothing was copied.`, "LAUNCH_FAILED");
  return { place, line: `${place.prefix}${HANDLER_PATH}` };
}

const EXCLUDE_COMMENT = "# enfusion-mcp: keep the MCP Workbench handler scripts out of commits";

const excludeRefusal = (exclude: string, line: string, why: string) =>
  new WorkbenchError(
    `Refused: could not write ${exclude} (${why}), so the MCP handlers would show up in your commits. ` +
      `Add the line ${line} to that file (or to the repo's .gitignore) by hand, then try again. Nothing was copied.`,
    "LAUNCH_FAILED"
  );

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refusedWrite = (why: string) => new WorkbenchError(`Refused: ${why}. Nothing was written.`, "LAUNCH_FAILED");

async function holdDeepest(path: string): Promise<{ dir: string; held: Held }> {
  for (let dir = path; ; dir = dirname(dir)) {
    const held = await hold(dir);
    if (held) return { dir, held };
    if (dirname(dir) === dir) throw new HeldError(`${dir} is not there`);
  }
}

interface ExcludePlan {
  exclude: string;
  line: string;
  chain: string;
  file: string;
}

async function planExclude(addonDir: string, need: { place: GitPlace; line: string }): Promise<ExcludePlan> {
  const problem = excludeProblem(addonDir, need.place);
  if (problem) throw refusedWrite(problem);
  const { exclude } = need.place;
  try {
    const { dir, held } = await holdDeepest(dirname(exclude));
    try {
      const entry = dir === dirname(exclude) ? await held.look(basename(exclude)) : undefined;
      if (entry?.kind === "other" || (entry?.kind === "file" && entry.links !== 1)) throw new HeldError("it is a link, a folder or has a second hard link");
      return { exclude, line: need.line, chain: held.id, file: entry?.kind === "file" ? entry.id : "" };
    } finally {
      await held.release();
    }
  } catch (e) {
    throw excludeRefusal(exclude, need.line, reasonOf(e));
  }
}

async function writeExclude(addonDir: string, { exclude, line, chain, file }: ExcludePlan, effects: string[] = []): Promise<string> {
  let result: "added" | "present";
  try {
    assertHeldWrites();
    const folder = (await hold(dirname(exclude), { create: true, pin: true, expect: chain }))!;
    try {
      result = await folder.append(basename(exclude), line, EXCLUDE_COMMENT, file);
    } finally {
      await folder.release();
    }
  } catch (e) {
    if (e instanceof HeldError && e.unsure) {
      effects.push(`whether the git exclude ${exclude} was written is not known`);
      throw new WorkbenchError(
        `Refused: whether the line ${line} was added to ${exclude} is not known (${e.message}). Look in that file, then try again. Nothing was copied.`,
        "LAUNCH_FAILED"
      );
    }
    throw excludeRefusal(exclude, line, reasonOf(e));
  }
  const added = result === "added";
  if (added) effects.push("the git exclude was written");
  if (gitOrNull(addonDir, ["check-ignore", "-q", `${HANDLER_PATH}EMCP_WB_Ping.c`]) === null) {
    throw new WorkbenchError(
      `Refused: ${added ? `added ${line} to` : `${line} is already in`} ${exclude}, but git still does not ignore ${HANDLER_PATH}EMCP_WB_Ping.c (a .gitignore rule may re-include it). ` +
        `Fix the ignore rules so that folder is ignored, then try again. Nothing was copied.`,
      "LAUNCH_FAILED"
    );
  }
  return added
    ? `Added ${line} to ${exclude} (local, not committed) so the MCP handlers stay out of your commits.`
    : `${line} is already in ${exclude} (local, not committed).`;
}

export async function excludeHandlersFromGit(addonDir: string): Promise<string | undefined> {
  const need = excludeNeeded(addonDir);
  if (!need?.place) return need?.note;
  return writeExclude(addonDir, await planExclude(addonDir, need));
}

const HANDLER_FILE = /^EMCP_.*\.c(\.meta)?$/i;

export interface HandlerFolder {
  modDir: string;
  handlerDir: string;
  id: string;
  files: { name: string; id: string }[];
  kept: string[];
}

async function inspectHandlers(modDir: string, byLooks = false): Promise<HandlerFolder | undefined> {
  const handlerDir = resolve(modDir, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
  const held = byLooks ? holdByLooks(handlerDir, {}) : await hold(handlerDir);
  if (!held) return undefined;
  try {
    const files: HandlerFolder["files"] = [];
    const kept: string[] = [];
    for (const name of readdirSync(handlerDir)) {
      if (!HANDLER_FILE.test(name)) continue;
      const entry = await held.look(name);
      if (entry.kind === "file") files.push({ name, id: entry.id });
      else if (entry.kind === "other") kept.push(name);
    }
    return { modDir, handlerDir, id: held.id, files, kept };
  } finally {
    await held.release();
  }
}

export interface CleanupOutcome {
  deleted: { modDir: string; name: string }[];
  kept: string[];
  skipped: string[];
  failed?: { path: string; why: string; unknown: boolean; notTried: string[] };
}

interface HandlerFiles {
  bundledDir: string;
  handlerDir: string;
  missing: string[];
  stale: string[];
  current: string[];
  extra: string[];
}

interface Preflight {
  found: HandlerFiles;
  old: Map<string, string>;
  chain: string;
  exclude?: ExcludePlan;
}

async function preflightInstall(addonDir: string, git: () => ReturnType<typeof excludeNeeded>): Promise<Preflight> {
  const handlerDir = join(addonDir, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
  const bundled = readdirSync(BUNDLED_HANDLERS).filter((f) => f.endsWith(".c"));
  const found: HandlerFiles = { bundledDir: BUNDLED_HANDLERS, handlerDir, missing: [], stale: [], current: [], extra: [] };
  const old = new Map<string, string>();
  const { dir, held } = await holdDeepest(handlerDir).catch((e) => {
    throw refusedWrite(reasonOf(e));
  });
  try {
    if (dir !== handlerDir) found.missing = bundled;
    else {
      const installed = readdirSync(handlerDir).filter((n) => /^emcp_/i.test(n));
      found.extra = installed.filter((f) => f.startsWith("EMCP_") && !bundled.includes(f));
      for (const name of new Set([...bundled, ...installed])) {
        const ours = bundled.includes(name);
        const entry = await held.look(name, ours);
        if (entry.kind === "other") throw refusedWrite(`${join(handlerDir, name)} is a link or not a regular file`);
        if (!ours) continue;
        if (entry.kind === "missing") found.missing.push(name);
        else if (entry.data.equals(readFileSync(join(BUNDLED_HANDLERS, name)))) found.current.push(name);
        else {
          found.stale.push(name);
          old.set(name, entry.id);
        }
      }
    }
  } finally {
    await held.release();
  }
  const need = existsSync(addonDir) ? git() : undefined;
  if (need?.place || found.missing.length || found.stale.length) {
    try {
      assertHeldWrites();
    } catch (e) {
      throw refusedWrite(reasonOf(e));
    }
  }
  return { found, old, chain: held.id, exclude: need?.place ? await planExclude(addonDir, need) : undefined };
}

function inGitRepo(dir: string): boolean {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

function linked(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

const sameFile = (a: string, b: string) => {
  const id = fileId(a);
  return id !== undefined && id === fileId(b);
};

function gitdirOf(top: string, dotGit: string): string | undefined {
  const target = /^gitdir: (.+?)\s*$/m.exec(readFileSync(dotGit, "utf-8"))?.[1];
  return target ? resolve(top, target) : undefined;
}

function commonProblem(gitDir: string, common: string): string | undefined {
  if (sameFile(common, gitDir)) return undefined;
  const registered = join(common, "worktrees", basename(gitDir));
  if (!linked(join(common, "worktrees")) && !linked(registered) && sameFile(registered, gitDir)) return undefined;
  return `${gitDir} names ${common} as its repo, but that repo does not hold it as one of its worktrees, so the repo's exclude is not proven to be this addon's own`;
}

function pointerProblem(top: string, dotGit: string, gitDir: string | undefined): string | undefined {
  if (gitDir) {
    const back = existsSync(join(gitDir, "gitdir")) ? readFileSync(join(gitDir, "gitdir"), "utf-8").trim() : "";
    if (back && sameFile(resolve(gitDir, back), dotGit)) return undefined;
    const tree = existsSync(join(gitDir, "config")) ? gitOrNull(gitDir, ["config", "--file", join(gitDir, "config"), "--get", "core.worktree"]) : null;
    if (tree && sameFile(resolve(gitDir, tree), top)) return undefined;
  }
  return `${dotGit} points to a git folder that does not point back to it, so the repo it would write to is not proven to be this addon's own`;
}

interface GitPlace {
  top: string;
  common: string;
  exclude: string;
  prefix: string;
}

function gitPlace(addonDir: string): GitPlace | undefined {
  if (!inGitRepo(addonDir)) return undefined;
  let found: string | null;
  try {
    found = gitOrNull(addonDir, ["rev-parse", "--show-toplevel", "--git-common-dir", "--git-path", "info/exclude", "--show-prefix"]);
  } catch {
    return undefined;
  }
  if (found === null) return undefined;
  const lines = found.split(/\r?\n/);
  const [top, common, exclude] = lines.slice(0, 3).map((p) => resolve(addonDir, p));
  return { top, common, exclude, prefix: lines[3] ?? "" };
}

function excludeProblem(addonDir: string, place = gitPlace(addonDir)): string | undefined {
  if (!place) return undefined;
  const { top, common, exclude } = place;
  const dotGit = join(top, ".git");
  if (linked(dotGit)) return `${dotGit} is a junction or link`;
  const isDir = statSync(dotGit).isDirectory();
  const gitDir = isDir ? undefined : gitdirOf(top, dotGit);
  const pointer = isDir ? undefined : (pointerProblem(top, dotGit, gitDir) ?? commonProblem(gitDir!, common));
  if (pointer) return pointer;
  const entry = existsSync(exclude) ? lstatSync(exclude) : undefined;
  if (entry?.isFile() && entry.nlink > 1) return `the git exclude ${exclude} has a second hard link`;
  const own = isDir ? dotGit : common;
  for (let p = exclude; ; p = dirname(p)) {
    if (linked(p)) return `${p} (the git exclude or a folder above it) is a junction or link`;
    if (p !== exclude && sameFile(p, own)) return undefined;
    if (dirname(p) === p) return `the git exclude ${exclude} is not inside this addon's own repo (${own})`;
  }
}

function unsafeDestination(addonDir: string): string | undefined {
  let dir = addonDir;
  for (const part of ["Scripts", "WorkbenchGame", HANDLER_FOLDER]) {
    dir = join(dir, part);
    if (linked(dir)) return `${dir} is a junction or link`;
  }
  const bundled = existsSync(BUNDLED_HANDLERS) ? readdirSync(BUNDLED_HANDLERS) : [];
  const present = existsSync(dir) ? readdirSync(dir).filter((n) => /^emcp_/i.test(n)) : [];
  for (const f of new Set([...bundled, ...present])) {
    const file = join(dir, f);
    if (linked(file) || (existsSync(file) && lstatSync(file).nlink > 1)) return `${file} is a link or has a second hard link`;
  }
  return excludeProblem(addonDir);
}

function addonConflict(runs: WorkbenchRun[], dir: string): string | undefined {
  const id = fileId(dir);
  for (const r of runs) {
    const other = r.gproj ? fileId(dirname(r.gproj)) : undefined;
    if (other === undefined) return `the project of Workbench PID ${r.pid} cannot be read, so it cannot be ruled out that it has ${dir} open`;
    if (other === id) return `Workbench PID ${r.pid} has a project open in this addon folder (${dir})`;
  }
  return undefined;
}

function sharedExclude(runs: WorkbenchRun[], dir: string): string | undefined {
  const mine = gitPlace(dir);
  if (!mine || !runs.length || gitOrNull(dir, ["check-ignore", "-q", `${HANDLER_PATH}EMCP_WB_Ping.c`]) !== null) return undefined;
  for (const r of runs) {
    const other = r.gproj ? gitPlace(dirname(r.gproj)) : undefined;
    if (other && sameFile(other.common, mine.common)) {
      return `the git exclude of ${dir} needs a line, and it is also the exclude of the addon Workbench PID ${r.pid} has open (${mine.exclude}); add the line by hand`;
    }
  }
  return undefined;
}

export function handlerGitState(addonDir: string): { ignored: boolean; tracked: string[] } | null {
  if (gitOrNull(addonDir, ["rev-parse", "--is-inside-work-tree"]) !== "true") return null;
  return {
    ignored: gitOrNull(addonDir, ["check-ignore", "-q", `${HANDLER_PATH}EMCP_WB_Ping.c`]) !== null,
    tracked: (gitOrNull(addonDir, ["ls-files", "-z", "--", HANDLER_PATH]) ?? "").split("\0").filter((f) => /(^|\/)EMCP_[^/]*$/.test(f)),
  };
}

export type WorkbenchMode = "edit" | "play" | "no_world" | "unknown";

export interface DiagnosticReport {
  host: string;
  port: number;
  workbenchExe: { path: string; exists: boolean } | null;
  projectPath: { path: string; exists: boolean } | null;
  defaultMod: string | null;
  bundledScripts: { path: string; exists: boolean };
  standaloneAddon: { path: string; exists: boolean; fileCount: number };
  installedMods: Array<{ modDir: string; handlerDir: string; fileCount: number }>;
  handlerScanError?: string;
  netApi: "up_with_handlers" | "up_no_handlers" | "absent_on_disk" | "refused" | "timeout" | "error";
  netApiError?: string;
  dialogs?: DialogProbe[];
  trouble?: string;
  timeoutRun?: { pid: number; created: number; cmd: string };
}

export interface WorkbenchState {
  connected: boolean;
  mode: WorkbenchMode;
  lastUpdated: number;
}

export interface WorkbenchCallOptions {
  timeout?: number;
  noWatch?: boolean;
  noDiagnose?: boolean;
  tolerateErrorStatus?: boolean;
  onSend?: () => void;
  diagnose?: boolean;
  onHandlerEvidence?: (e: HandlerEvidence) => void;
  abort?: { aborted: boolean; written: boolean };
  to?: BoundPeer;
}

export interface BoundPeer {
  pid: number;
  created: number;
  refuse: (proc: ProcInfo) => string | undefined;
  owned?: boolean;
  deps?: Pick<OwnershipDeps, "connection" | "proc">;
}

export type Pinned<T = Record<string, unknown>> =
  | { kind: "answered"; result: T }
  | { kind: "error-reply"; why: string; result?: T }
  | { kind: "refused" | "write-failed"; why: string }
  | { kind: "malformed"; why: string; bareOk?: true }
  | { kind: "lost"; why: string; timeout?: true; dialog?: true };

export type PinnedAuthority = Readonly<{ pid: number; created: number; desktop?: string }>;
type PinKind = "profile-close" | "lane-close" | "stock-close" | "lane-runtime" | "stock-runtime" | "stock-coa" | "recovery" | "lane-invocation";
type PinnedParams = Record<string, unknown>;
const COA_API = "EMCP_WB_CoaPlace";
function coaRequest(api: string, p: PinnedParams): boolean {
  const n = Object.keys(p).length;
  if (api === COA_API) {
    return p.action === "capabilities" && n === 1 ||
      p.action === "context" && n === 4 && typeof p.names === "boolean" &&
      typeof p.lobbyGuid === "string" && /^[0-9A-F]{16}$/.test(p.lobbyGuid) &&
      typeof p.layer === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(p.layer);
  }
  return api === "EMCP_WB_GetCameraPos" && n === 0 ||
    api === "EMCP_WB_EditorControl" && n === 1 && p.action === "worldInfo";
}
const INVOCATION_ACTS: Readonly<Record<string, true | readonly string[]>> = {
  EMCP_WB_CreateEntity: true, EMCP_WB_DeleteEntity: true, TextureValidator: true, OpenResource: true,
  EMCP_WB_EditorControl: ["play", "stop", "undo", "redo", "openResource"],
  EMCP_WB_ModifyEntity: ["move", "rotate", "rename", "reparent", "setProperty", "clearProperty", "setObjectClass", "makeVisible"],
  EMCP_WB_SelectEntity: ["select", "deselect", "clear"],
  EMCP_WB_Components: ["add", "remove"],
  EMCP_WB_Layers: ["create", "setActive", "toggleLock"],
  EMCP_WB_Localization: ["insert", "delete", "modify"],
  EMCP_WB_ScriptEditor: ["setLine", "insertLine", "removeLine", "openFile"],
  EMCP_WB_Clipboard: ["copy", "cut", "paste", "pasteAtCursor", "duplicate"],
  EMCP_WB_Resources: ["open"],
};
function pinnedRequest(kind: PinKind, api: string, p: PinnedParams, config: Config | undefined): boolean {
  if (kind === "stock-coa") return coaRequest(api, p);
  if (api === COA_API) return kind === "lane-invocation" && isLiftedLane(config) && coaRequest(api, p);
  if (kind === "lane-invocation") {
    if (!isLiftedLane(config)) return false;
    if (api === "ReloadScripts" || /^EMCP_Mark_[0-9a-f]{16}$/.test(api)) return Object.keys(p).length === 0;
    if (api === "EMCP_WB_Reload") return p.target === "plugins";
    const actions = Object.hasOwn(INVOCATION_ACTS, api) ? INVOCATION_ACTS[api] : undefined;
    return actions === true || (typeof p.action === "string" && actions?.includes(p.action) === true) ||
      ((p.action === undefined || typeof p.action === "string") && netRefusal(config, api, p) === undefined);
  }
  if (kind === "stock-runtime") return api === "EMCP_WB_DiagMenu" || api === "EMCP_WB_RuntimeCall" || api === "EMCP_WB_RuntimeInspect";
  if (kind === "lane-runtime") return api === "EMCP_WB_RuntimeCall" || api === "EMCP_WB_RuntimeInspect";
  if (api === "EMCP_WB_Exit") return p.save === false;
  if (kind === "recovery") return false;
  if (kind === "profile-close") return api === "EMCP_WB_EditorControl" && p.action === "worldInfo";
  return api === "EMCP_WB_GetState" || (api === "EMCP_WB_EditorControl" && (p.action === "worldInfo" || (kind === "stock-close" && p.action === "save")));
}

type SendGate = (socket: Socket, observe?: (p: ProcInfo | undefined) => void) => Promise<() => string | undefined>;

const servedBy = (socket: Socket, read?: OwnershipDeps["connection"]) =>
  connectionPid(
    { address: socket.remoteAddress!, port: socket.remotePort!, peerAddress: socket.localAddress!, peerPort: socket.localPort! },
    read,
  );

async function checkPeer(socket: Socket, to: BoundPeer, observe?: (p: ProcInfo | undefined) => void): Promise<() => string | undefined> {
  const served = await servedBy(socket, to.deps?.connection);
  if (typeof served === "string") return () => served;
  if (served !== to.pid) return () => `PID ${served} serves this connection, not PID ${to.pid}`;
  const proc = await (to.deps?.proc ?? processInfoAsync)(to.pid);
  const created = createdOf(proc, to.pid);
  if (created === undefined) return () => `PID ${to.pid} could not be read`;
  if (created !== to.created) return () => `PID ${to.pid} is not the same process as before`;
  observe?.(proc);
  return () => to.refuse(proc!);
}

export interface SilentPeer {
  pid: number;
  created?: number;
}

export class WorkbenchError extends Error {
  peer?: SilentPeer;
  bareOk?: boolean;
  boundRefused?: boolean;
  maybeSent?: boolean;
  undefinedHandler?: boolean;

  constructor(
    message: string,
    public readonly code:
      | "CONNECTION_REFUSED"
      | "TIMEOUT"
      | "PROTOCOL_ERROR"
      | "API_ERROR"
      | "HANDLERS_ABSENT"
      | "LAUNCH_FAILED"
      | "DELIVERY_UNKNOWN"
      | "REFUSED" = "API_ERROR",
    public readonly dialogs?: DialogProbe[]
  ) {
    super(message);
    this.name = "WorkbenchError";
  }
}

function decodeFailure(apiFunc: string, err: unknown): WorkbenchError {
  const errMsg = err instanceof Error ? err.message : String(err);
  const isApiError = errMsg.startsWith("Workbench error:");
  const failure = new WorkbenchError(
    isApiError ? errMsg : `Failed to decode response for "${apiFunc}": ${errMsg}`,
    isApiError ? "API_ERROR" : "PROTOCOL_ERROR"
  );
  if ((err as { bareOk?: unknown } | null)?.bareOk === true) failure.bareOk = true;
  return failure;
}

function fileStamp(path: string): string | undefined {
  try {
    const s = statSync(path);
    return s.isFile() ? `${s.mtimeMs}:${s.size}` : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
}

export const isWorldPath = (path: string) => /\.ent$/i.test(path);

export const isProjectPath = (path: string) => /\.gproj$/i.test(path);

export const gprojOpenRefusal = (path: string, tool: string) =>
  `Refused: ${path} is a project file. Opening a .gproj with ${tool} does not load a project in Workbench 1.9: Workbench refuses it and leaves the world unstable, ` +
  "or opens the modal Project Settings window, which blocks every MCP call. Nothing was sent to Workbench. " +
  "To work on that project, start Workbench on it with wb_launch (gprojPath).";

interface WatchNote {
  text: string;
  run?: { pid: number; created: number };
}

function scopedWatchNote(note: WatchNote, own: { pid: number; created: number } | undefined): string {
  const named = [...note.text.matchAll(/(?:Workbench PID|held by PID|lock for PID) (\d+)/g)].map((m) => Number(m[1]));
  return !named.length || (named.every((n) => n === own?.pid) && note.run?.pid === own!.pid && note.run.created === own!.created) ? note.text : "";
}

const opensWorld = (params: Record<string, unknown>) =>
  (params.action === "openResource" || params.action === "open") && typeof params.path === "string" && (isWorldPath(params.path) || isProjectPath(params.path));

const WORLD_STATE_HANDLERS = new Set(
  ["Clipboard", "Components", "CreateEntity", "DeleteEntity", "EditorControl", "GetCameraPos", "GetEntity", "GetState", "Layers", "ListEntities", "ModifyEntity", "Prefabs", "Screenshot", "SelectEntity", "Terrain"].map((n) => `EMCP_WB_${n}`)
    .concat("IsWorldEditorRunning")
);

export const WORLD_STALE =
  "Refused: a refused open left the world in this Workbench in a state where this call can crash Workbench. " +
  "Open a world with wb_open_resource (a .ent) or restart Workbench first. Nothing was sent.";

export const WORLD_STALE_TOOLS =
  "Tools that read World Editor state are refused: a refused open left the world unstable. Open a world with wb_open_resource (a .ent) or restart Workbench.";

const LAYER_NOTE = "A layer this MCP created is not saved yet and is dropped unless wb_save runs first.";

export function isUndefinedHandler(err: unknown): boolean {
  return (
    err instanceof WorkbenchError &&
    err.code === "API_ERROR" &&
    (err.undefinedHandler === true || err.message.includes("Undefined API func") || err.message.includes("not existing Net API function"))
  );
}

export const namesDialog = (e: unknown): e is WorkbenchError =>
  e instanceof WorkbenchError && !!e.dialogs?.some((p) => "dialogs" in p && p.dialogs.length);

export const handlersNotLoaded = (port: number, why: string) =>
  `handlers not loaded in the Workbench on port ${port}: ${why}. Nothing was sent. Built-in calls still work: wb_state, wb_connect, script_check, wb_reload, ` +
  `and wb_open_resource for a resource that is not a world. After a reload or restart, wb_state checks again; handler calls resume when it shows compiled scripts.`;

export type LaunchResult =
  | { outcome: "launched"; note?: string; gproj?: string; addonsDirs?: string[]; run?: { pid: number; created: number }; protected?: boolean }
  | { outcome: "already-running"; line: string; note?: string }
  | { outcome: "identity-unproven"; note: string }
  | { outcome: "not-ready" | "exited-before-answering"; note: string }
  | { outcome: "spawn-unknown"; note?: string };

const refusal = (message: string) => new WorkbenchError(message, "LAUNCH_FAILED");
const notReady = (message: string) => Object.assign(refusal(message), { notReady: true });
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type { RunHolder, RunState, KillReport } from "../utils/lane-process.js";

export class WorkbenchClient {
  private lastRecorded?: { pid: number; created: number };
  private dialogSeen = new Map<string, number>();
  get separateLogs(): boolean { return !!this.config?.laneLogs; }
  private runFolder(run?: { pid: number; created: number }, checkAttributes = true, typedRead = false) {
    return run && this.config?.laneLogs ? recordedLogs(this.config.laneLogs, { ...run, port: this.port, lane: this.lane, exe: this.config.workbenchLaneExe, ownerProfile: this.config.profile }, this.ownerProbe.root, checkAttributes, typedRead) : undefined;
  }
  private launchLog(pid: number, created: number | undefined, launchedAt: number, own?: string) {
    const folder = created !== undefined ? this.runFolder({ pid, created }, true, true) : undefined;
    const logsRoot = this.separateLogs ? folder : laneWorkbenchLogs(this.config!);
    return { logsRoot, ...(logsRoot ? runLog(logsRoot, launchedAt, folder ?? (own && dirname(own))) : { lines: [], tail: "Log evidence unavailable." }) };
  }
  reloadCandidates(run?: { pid: number; created: number }) {
    if (!this.separateLogs) return logCandidates(this.reloadProbe.logsRoot());
    const dir = this.runFolder(run);
    if (dir) {
      const path = join(dir, "console.log");
      try {
        const s = lstatSync(path, { bigint: true });
        return [{ path, size: Number(s.size), valid: () => {
          if (this.runFolder(run, false) !== dir) return false;
          const now = lstatSync(path, { bigint: true });
          return now.isFile() && now.nlink === 1n && now.ino === s.ino && now.dev === s.dev && now.birthtimeNs === s.birthtimeNs;
        } }];
      } catch {}
    }
    return [];
  }
  private launching: { key: string; promise: Promise<LaunchResult> } | null = null;
  closePids = (config: Config) => findWorkbenchPids(config, true);
  closeCandidates: (config: Config, pids: number[]) => Promise<Map<number, number>> = (config, pids) => closeCandidates(config, this.port, pids);
  laneState: () => Promise<LaneProcess> = () => laneProcess(this.config!);
  holdRun: (run: { pid: number; created: number }) => ReturnType<typeof holdRun> = (run) => holdRun(run);
  holdCloseRun = holdCloseRun;
  closeSocket = closeSocket;
  ownExe: () => ReturnType<typeof launchExe> = () => launchExe(this.config!);
  runs: () => Promise<WorkbenchRun[]> = () => workbenchRuns(this.config ?? {});
  startLock: () => Promise<StartHolder | "busy"> = () => holdStart();
  launchEvidence: typeof holdLaunchEvidence = holdLaunchEvidence;
  launchClock = { now: (): number => Date.now(), mono: (): number => performance.now(), sleep: (ms: number): Promise<unknown> => sleep(ms) };
  private _state: WorkbenchState = { connected: false, mode: "unknown", lastUpdated: 0 };
  dialogProbe: (pids: number[]) => Promise<DialogProbe[]> = (pids) => probeDialogs(pids);
  worldProbe = {
    netstat: (): Promise<string> => (process.platform === "win32" ? netstat() : Promise.reject(new Error("only Windows can be checked"))),
    titles: (pid: number): Promise<TitleProbe> => probeTitles(pid),
  };
  closeTitles = probeMainTitles;
  ownerProbe: Required<Pick<OwnershipDeps, "platform" | "proc" | "listeners">> & Pick<OwnershipDeps, "root" | "connection" | "owner"> = {
    platform: process.platform,
    proc: (pid) => processInfoAsync(pid, true),
    listeners: () => readListeners(),
  };
  handlerConnection?: OwnershipDeps["connection"];
  private readonly gates = new WeakMap<WorkbenchCallOptions, { to?: BoundPeer; gate?: SendGate; served?: { pid: number; created: number } }>();
  private readonly strictPins = new WeakMap<object, { kind: PinKind; refuse: () => string | undefined; bindingCheck?: () => string | undefined; peer?: BoundPeer; holder?: RunHolder; proc?: OwnershipDeps["proc"]; platform?: NodeJS.Platform }>();
  private launchBinding?: Readonly<Instance>;
  private replacedBinding?: Readonly<Instance>;
  private readonly diagnosed = new WeakSet<WorkbenchCallOptions>();
  private silent?: SilentPeer;
  ownership = (): OwnershipDeps => ({ ...this.ownerProbe, profile: this.config?.profile });
  freeMemory: () => number = () => freemem();
  steamRunning: () => Promise<boolean> = () => steamInSession();
  preflightProbe: PreflightInput["probe"] = { ...preflightDefaults };
  launchIdentity = readProcessIdentity;
  laneLogsProbe = checkLaneLogs;
  reloadProbe = {
    logsRoot: (): string | undefined => (this.config ? laneWorkbenchLogs(this.config) : undefined),
    processes: () => listProcesses(workbenchImages(this.config)),
    proc: (pid: number) => probeProcess(pid),
    now: (): number => performance.now(),
    sleep: (ms: number): Promise<unknown> => sleep(ms),
  };
  private reloadHeld = false;
  watchCheck: () => Promise<AttachResult> = async () => {
    const held = laneActingRefusal(this.config);
    return held ? { ok: true, text: `Workbench not watched: ${held}` } : ensureWatched(this.port, this.host, attachDeps(this.config!));
  };
  watchWaitMs = 5_000;
  private watchRun: Promise<AttachResult> | null = null;
  private watchQuietUntil = 0;
  private watchGen = 0;
  private watchLast = "";
  private watchLastRun?: { pid: number; created: number };
  layerGeneration = 0;
  private layerMark?: { pid: number; layers: { file?: string; before?: string }[] };
  private worldStale?: number;
  playEndedAt?: number;
  private seenMode?: WorkbenchMode;

  readonly events: EventCursor = newEventCursor();

  get watchScope(): { host: string; port: number; profile?: string; stockOnly?: boolean; recordRoot?: string; configuredPort?: number } {
    const { lane, profile, workbenchPort } = this.config ?? {};
    return { host: this.host, port: this.port, profile, stockOnly: profile === undefined && (!lane || lane === "W1"), recordRoot: this.ownerProbe.root, configuredPort: workbenchPort };
  }

  get lane(): string | undefined {
    return this.config?.lane;
  }

  get state(): Readonly<WorkbenchState> {
    return this._state;
  }

  constructor(
    private readonly host: string,
    readonly port: number,
    private readonly config?: Config,
    private readonly clientId: string = DEFAULT_CLIENT_ID
  ) {}

  inInvocation<T>(run: () => T): T {
    return invocations.run(new Map([[this, { binding: this.launchBinding }]]), run);
  }

  private bindingRefusal(slot: PinSlot | undefined): string | undefined {
    if (slot && slot.binding !== this.launchBinding) return "PIN_STALE: this invocation started before the current launch. Start a fresh invocation.";
    if (!slot?.binding) return `PIN_UNBOUND: this session did not launch the run. ${LANE_BIND_RECOVERY}`;
    if (this.replacedBinding === slot.binding) return `PIN_REPLACED: another process was observed listening in place of this session's run. ${LANE_BIND_RECOVERY}`;
    return undefined;
  }

  private bindingRecordRefusal(binding: Readonly<Instance>): string | undefined {
    const fresh = readLaunchRecord(pidInstanceFile(WORKBENCH_INSTANCES, binding.pid), binding.pid);
    if (fresh.kind !== "record") return `the launch record is ${fresh.kind}`;
    const r = fresh.record;
    if (r.created === binding.created && r.port === binding.port && r.lane === binding.lane && r.profile === binding.profile &&
        (r.ownerPid !== binding.ownerPid || r.ownerCreated !== binding.ownerCreated)) {
      return `the launch record names another owner. ${LANE_BIND_RECOVERY}`;
    }
    if (!isDeepStrictEqual(r, binding)) return "the launch record no longer matches this session's launch";
    return undefined;
  }

  private async observeBinding(slot: PinSlot): Promise<{ pin: LanePin; why?: undefined } | { pin?: undefined; why: string }> {
    const result = await lanePin(this.config!).catch(() => undefined);
    const stale = this.bindingRefusal(slot);
    if (stale) return { why: stale };
    if (!result) return { why: "this lane's Workbench could not be checked" };
    const binding = slot.binding!;
    const { pid, created, noListener, foreignOwner } = result.observation;
    if (pid !== undefined && (pid !== binding.pid || (created !== undefined && created !== binding.created))) {
      this.replacedBinding = binding;
      return { why: this.bindingRefusal(slot)! };
    }
    if (noListener) {
      const probe = await this.launchIdentity(binding.pid).catch(() => undefined);
      const changed = this.bindingRefusal(slot);
      if (changed) return { why: changed };
      if (probe?.state === "absent" || (probe?.state === "present" && probe.identity.pid === binding.pid && validCreation(probe.identity.created) &&
          probe.identity.created !== binding.created)) {
        return { why: "PIN_ENDED: this session's Workbench run ended. Use wb_launch." };
      }
      return { why: "PIN_NO_LISTENER: no process listens on this lane's port; the bound run was not shown to have ended." };
    }
    if (foreignOwner) return { why: `the launch record names another owner. ${LANE_BIND_RECOVERY}` };
    const pin = result.pin;
    if (!pin) return { why: result.refusal };
    if (pin.port !== this.port || pin.port !== binding.port || pin.profile !== binding.profile || pin.lane !== binding.lane ||
        pin.ownerPid !== binding.ownerPid || pin.ownerCreated !== binding.ownerCreated || pin.ownerStartedAt !== binding.ownerStartedAt) {
      return { why: "the observed lane pin does not match this session's launch" };
    }
    const record = this.bindingRecordRefusal(binding);
    return record ? { why: record } : { pin };
  }

  private pinRefusalText(why: string, slot?: PinSlot): string {
    return `Refused: lane ${this.lane}: ${why.replace(/\.$/, "")}. ${slot?.acted || slot?.deliveryUnknown ? "This request was not sent" : "Nothing was sent"}.`;
  }

  async takePin(): Promise<string | undefined> {
    const slot = invocations.getStore()?.get(this);
    const denied = this.bindingRefusal(slot);
    if (denied) return this.pinRefusalText(denied, slot);
    const s = slot!;
    s.taken ??= this.observeBinding(s).then(({ pin, why }) => {
      if (!pin) return why;
      const changed = this.bindingRefusal(s);
      if (changed) return changed;
      s.pin = pin;
      s.peer = laneBoundPeer(pin);
      return undefined;
    });
    const why = await s.taken;
    const refused = this.bindingRefusal(s) ?? why;
    return refused && this.pinRefusalText(refused, s);
  }

  async recheckLanePin(): Promise<string | undefined> {
    const slot = invocations.getStore()?.get(this);
    const denied = this.bindingRefusal(slot);
    if (denied || !slot?.pin) return denied ?? "the invocation has no lane pin";
    const checked = await this.observeBinding(slot);
    return this.bindingRefusal(slot) ?? checked.why;
  }

  private sendGate(to: BoundPeer, say: (why: string | undefined) => void): SendGate {
    return async (socket, observe) => {
      say("the connection closed or timed out before it was checked");
      const failed = (e: unknown) => `the connection could not be checked: ${reason(e)}`;
      const last = await checkPeer(socket, to, observe).catch((e: unknown) => () => failed(e));
      return () => {
        let why: string | undefined;
        try {
          why = last();
        } catch (e) {
          why = failed(e);
        }
        say(why);
        return why;
      };
    };
  }

  private handlerCache?: { key: string; evidence: HandlerEvidence };
  private readonly shared: { gate?: { why: string; pid?: number; away?: boolean } } = {};
  private get handlerGate() { return this.shared.gate; }
  private set handlerGate(gate) { this.shared.gate = gate; }
  private pending: { what: string; at: number; pid?: number; answered?: boolean }[] = [];
  private lastDialog?: { text: string; at: number };
  private answers = 0;

  private handlerEvidence(proc?: ProcInfo): HandlerEvidence {
    const created = proc && createdOf(proc, proc.pid);
    if (!proc || created === undefined || !isWorkbenchCmd(proc.cmd, this.config)) return UNKNOWN_HANDLERS;
    const project = handlerProject(profileProjectOfCmd(proc.cmd));
    const key = JSON.stringify([proc.pid, created, proc.cmd, project]);
    if (this.handlerCache?.key === key) return this.handlerCache.evidence;
    this.handlerCache = undefined;
    if (!project) return UNKNOWN_HANDLERS;
    const disk = inspectHandlerDisk(project, proc.cmd, HANDLER_FOLDER);
    const evidence = { project, disk };
    if (disk !== "unknown") this.handlerCache = { key, evidence };
    return evidence;
  }

  private checksHandlers(api: string, platform = this.ownerProbe.platform): boolean {
    return api.startsWith("EMCP_WB_") && this.config?.profile === undefined &&
      platform === "win32" && LOCAL_HOSTS.includes(this.host.toLowerCase());
  }

  async call<T = Record<string, unknown>>(
    apiFunc: string,
    params: Record<string, unknown> = {},
    options: WorkbenchCallOptions = {}
  ): Promise<T> {
    if (!this.gates.has(options) && isLiftedLane(this.config) && invocations.getStore() && netRefusal(this.config, apiFunc, params)) {
      const held = await this.takePin();
      if (held) throw new WorkbenchError(held, "REFUSED");
    }
    try {
      const stale = await this.worldStaleLine(apiFunc, params);
      if (stale) throw new WorkbenchError(stale, "API_ERROR");
      this.diagnosed.add(options);
      const raw = await this.rawCall<T>(apiFunc, params, options);
      let result: T;
      try {
        result = this.finishCall(raw, options);
      } catch (e) {
        if (e instanceof WorkbenchError && isLiftedLane(this.config) && netRefusal(this.config, apiFunc, params)) e.message += SENT_UNCONFIRMED;
        throw e;
      }
      if (opensWorld(params) && !/^SetOpenedResource returned false/.test(String((result as Record<string, unknown>)?.message ?? ""))) {
        this.layerMark = undefined;
        if (isWorldPath(String(params.path))) {
          this._state.mode = "edit";
          this.worldStale = undefined;
        }
      }
      return result;
    } catch (err) {
      if (err instanceof WorkbenchError) {
        const peer = err.peer;
        if (apiFunc === "EMCP_WB_EditorControl" && params.action === "openResource" && err.message.includes("Workbench could not open")) await this.markWorldStale();
        if (err.code === "CONNECTION_REFUSED" || err.code === "TIMEOUT" || err.code === "PROTOCOL_ERROR") {
          this._state = { connected: false, mode: "unknown", lastUpdated: Date.now() };
        }
        if (err.code === "HANDLERS_ABSENT") this._state = { connected: true, mode: "unknown", lastUpdated: Date.now() };
        if (isUndefinedHandler(err)) {
          const advice =
            `Workbench is running but does not expose "${apiFunc}": the MCP handlers are not loaded. ` +
            `Workbench registers NET API handlers only when it starts, so nothing is installed into a ` +
            `running Workbench. Restart Workbench (ask whoever uses it first); wb_launch installs the ` +
            `handlers before it starts Workbench.`;
          throw Object.assign(new WorkbenchError(err.message.endsWith(SENT_UNCONFIRMED) ? `${err.message}.\n${advice}` : advice, "API_ERROR"), { undefinedHandler: true });
        }
        if (err.code === "TIMEOUT" && !options.noDiagnose && !err.dialogs) {
          const gated = this.localGate() !== undefined;
          const [d, w] = await Promise.all([this.diagnoseOwn(true, peer), gated ? undefined : this.anyWatchNote()]);
          throw new WorkbenchError([err.message, d.text, w && scopedWatchNote(w, d.run)].filter(Boolean).join("\n"), "TIMEOUT", d.dialogs);
        }
        if (err.code === "PROTOCOL_ERROR" && err.message.includes("ECONNRESET") && !options.noDiagnose) {
          const d = await this.diagnoseOwn(false, peer);
          if (d.text) throw new WorkbenchError(`${err.message}\n${d.text}`, "PROTOCOL_ERROR");
        }
        if (err.code === "CONNECTION_REFUSED") {
          const d = options.noDiagnose ? undefined : await this.blockingDialog(true);
          throw new WorkbenchError(
            d ? `Nothing listens on ${this.endpoint}: ${d.text}` : `Workbench is not running on ${this.endpoint}. Tools do not start Workbench; start it with ` +
              `wb_launch after checking that nobody else is using Workbench.`,
            "CONNECTION_REFUSED",
            d?.dialogs
          );
        }
      }
      throw err;
    }
  }

  async callBound<T = Record<string, unknown>>(
    apiFunc: string,
    params: Record<string, unknown>,
    to: BoundPeer,
    options: WorkbenchCallOptions = {}
  ): Promise<{ refused: string } | { result: T }> {
    const lanePeer = pinOfPeer(to);
    if (lanePeer && isLiftedLane(this.config)) {
      const why = await this.takePin();
      if (why) return { refused: why };
    }
    let refused: string | undefined;
    const bound = { ...options };
    this.gates.set(bound, { to, gate: lanePeer ? undefined : this.sendGate(to, (why) => (refused = why)) });
    try {
      const result = await this.call<T>(apiFunc, params, bound);
      return refused === undefined ? { result } : { refused };
    } catch (e) {
      if (namesDialog(e)) throw e;
      if (refused !== undefined) return { refused };
      if (lanePeer && e instanceof WorkbenchError && e.code === "REFUSED") return { refused: e.message };
      throw e;
    }
  }

  async pingRun(run: { pid: number; created: number }, timeout = 15_000): Promise<void> {
    const unbound = (why: string) => Object.assign(new WorkbenchError(`the ping was not shown to come from PID ${run.pid}: ${why}`, "API_ERROR"), { notBound: true });
    const held = await this.holdRun(run);
    if (!held) throw unbound("that process could not be held");
    let why: string | undefined = "the connection closed or timed out before it was checked";
    try {
      const options: WorkbenchCallOptions = this.config?.profile === undefined ? { timeout } : { timeout, noWatch: true };
      this.gates.set(options, {
        served: run,
        gate: async (socket, observe) => {
          const found = await held.check(socket).catch((e: unknown) => `the connection could not be checked: ${reason(e)}`);
          if (!found && observe) {
            const p = await this.ownerProbe.proc(run.pid).catch(() => undefined);
            if (createdOf(p, run.pid) === run.created) observe(p);
          }
          return () => (why = found ?? (socket.bytesRead ? "bytes arrived before the request was written" : undefined));
        },
      });
      try {
        if (await this.heldGate()) {
          const status = await this.rawCall<{ ScriptsCompiled?: unknown }>("IsWorkbenchRunning", {}, options);
          if (why === undefined && status?.ScriptsCompiled === true) this.handlerGate = undefined;
        }
        const pong = await this.rawCall<{ mode?: unknown }>("EMCP_WB_Ping", {}, options);
        if (why === undefined) {
          this._state.mode = "unknown";
          this.extractMode(pong?.mode === "no_world_editor" ? { mode: "no_world" } : pong);
        }
      } catch (e) {
        if (why === undefined) throw e;
      }
      if (why !== undefined) throw unbound(why);
    } finally {
      held.release();
    }
  }

  async pinnedEndpoint(): Promise<{ address: string; refused?: undefined } | { refused: string; address?: undefined }> {
    if (this.host === "127.0.0.1") return { address: this.host };
    if (this.host.toLowerCase() === "localhost") {
      const found = await lookup("localhost", { family: 4 }).catch(() => undefined);
      if (found?.address === "127.0.0.1") return { address: found.address };
    }
    return { refused: `the NET API host ${this.host} is not 127.0.0.1 (or localhost resolving to it)` };
  }

  async takeCloseAuthority(): Promise<{ authority: PinnedAuthority; why?: undefined } | { authority?: undefined; why: string }> {
    const why = await this.takePin();
    const slot = invocations.getStore()?.get(this);
    if (why || !slot?.pin) return { why: why ?? "the invocation has no lane pin" };
    return this.issuePinned("lane-close", slot.pin);
  }

  private takeInvocationAuthority(slot: PinSlot | undefined): { authority: PinnedAuthority; why?: undefined } | { authority?: undefined; why: string } {
    const binding = this.bindingRefusal(slot);
    if (binding || !slot?.pin) return { why: binding ?? "the invocation has no lane pin" };
    return slot.invocationAuthority ??= this.issuePinned("lane-invocation", slot.pin);
  }

  async coalitionPreviewReader() {
    const issued: ReturnType<WorkbenchClient["issuePinned"]> = await (async () => {
      if (isLiftedLane(this.config)) {
        const why = await this.takePin();
        return why ? { why } : this.takeInvocationAuthority(invocations.getStore()?.get(this));
      }
      const { owned, pid, created } = await this.portOwnerInfo();
      if (!owned || pid === undefined || created === undefined) return { why: "the Workbench was not identified as owned by this MCP" };
      return this.issuePinned("stock-coa", { pid, created });
    })();
    if (!issued.authority) throw new WorkbenchError(issued.why, "REFUSED");
    const authority = issued.authority;
    const check = () => {
      const why = this.pinnedRefusal(authority);
      if (why) throw new WorkbenchError(why, "REFUSED");
    };
    return {
      check,
      read: async (api: string, params: PinnedParams) => {
        if (!coaRequest(api, params)) throw new WorkbenchError("Not a Coalition preview read.", "REFUSED");
        const reply = await this.callPinned<unknown>(api, params, authority);
        if (reply.kind !== "answered") throw new WorkbenchError(`Coalition preview read failed: ${reply.why}`, "REFUSED");
        check();
        return reply.result;
      },
    };
  }

  issueProfileClose(run: PinnedAuthority, holder: RunHolder, refuse: () => string | undefined): PinnedAuthority {
    const authority = Object.freeze({ pid: run.pid, created: run.created });
    this.strictPins.set(authority, { kind: "profile-close", refuse, holder });
    return authority;
  }

  issuePinned(kind: Exclude<PinKind, "profile-close">, run: PinnedAuthority, opts: {
    deps?: OwnershipDeps; record?: Instance; last?: () => string | undefined;
  } = {}): { authority: PinnedAuthority; why?: undefined } | { authority?: undefined; why: string } {
    const lane = this.config?.lane;
    const profile = this.config?.profile;
    const invocationKind = kind === "lane-close" || kind === "lane-invocation";
    const laneKind = invocationKind || kind === "lane-runtime";
    if (laneKind ? !isLiftedLane(this.config) : laneActingRefusal(this.config) !== undefined) return { why: "the authority is not for this session's lane" };
    const slot = laneKind ? invocations.getStore()?.get(this) : undefined;
    const bindingCheck = laneKind ? () => {
      const why = this.bindingRefusal(slot);
      if (why) return why;
      if (invocations.getStore()?.get(this) !== slot) return "PIN_STALE: the authority belongs to a different invocation";
      const binding = slot!.binding!;
      const p = slot!.pin;
      if (!p || p !== run || !slot!.peer || p.pid !== binding.pid || p.created !== binding.created ||
          p.lane !== lane || p.profile !== profile || p.port !== this.port) return "the invocation did not issue this lane pin";
      return undefined;
    } : undefined;
    const boundRecord = () => bindingCheck?.() ?? (slot?.binding && this.bindingRecordRefusal(slot.binding));
    const denied = boundRecord();
    if (denied) return { why: denied };
    const deps = { ...this.ownership(), ...(kind === "recovery" ? opts.deps : undefined), profile, lane, strictRecord: kind === "lane-runtime" };
    const initial = authorizingRecord(run, deps);
    const record = initial.record;
    if (!record) return { why: initial.why };
    if (slot?.binding && !isDeepStrictEqual(record, slot.binding)) return { why: "the launch record no longer matches this session's launch" };
    const authority = Object.freeze({ pid: run.pid, created: run.created, ...(kind === "lane-close" && { desktop: record.desktop }) });
    if (record.port !== this.port) return { why: `the launch record is not for port ${this.port}` };
    if (slot?.pin) {
      const p = slot.pin;
      if (p.port !== this.port || p.lane !== lane || p.profile !== profile || p.ownerPid !== process.pid || p.ownerCreated !== ownCreated() ||
          p.ownerPid !== record.ownerPid || p.ownerCreated !== record.ownerCreated || p.ownerStartedAt !== record.ownerStartedAt) {
        return { why: "the launch record does not name this MCP and its lane pin as the owner" };
      }
    }
    if (kind === "lane-runtime" && (!opts.last || !isDeepStrictEqual(record, opts.record))) return { why: "the runtime launch record changed" };
    const fields = ["pid", "created", "port", "profile", "ownerPid", "ownerCreated", "ownerStartedAt"] as const;
    const refuse = () => {
      const denied = boundRecord();
      if (denied) return denied;
      const now = authorizingRecord(authority, deps);
      const recovery = kind === "recovery" ? opts.last?.() : undefined;
      if (recovery) return recovery;
      const fresh = now.record;
      if (!fresh) return now.why;
      if (fields.some((k) => fresh[k] !== record[k]) || (laneKind && fresh.lane !== lane) ||
          (kind === "lane-close" && fresh.desktop !== record.desktop) ||
          (slot?.binding && !isDeepStrictEqual(fresh, slot.binding)) ||
          (kind === "lane-runtime" && !isDeepStrictEqual(record, fresh))) return "the launch record no longer matches the authority";
      return kind !== "recovery" ? opts.last?.() : undefined;
    };
    this.strictPins.set(authority, { kind, refuse, bindingCheck, peer: slot?.peer, proc: deps.proc, platform: deps.platform });
    return { authority };
  }

  pinnedRefusal(authority: PinnedAuthority): string | undefined {
    const pin = this.strictPins.get(authority);
    return pin ? pin.refuse() : "the request has no issued authority";
  }

  async holdPinnedClose(authority: PinnedAuthority): ReturnType<typeof holdCloseRun> {
    const pin = this.strictPins.get(authority);
    if (!pin || (pin.kind !== "lane-close" && pin.kind !== "stock-close")) return { kind: "failed", why: "the close has no authority" };
    const why = pin.refuse();
    if (why) return { kind: "failed", why };
    const held = await this.holdCloseRun(authority);
    const changed = pin.bindingCheck && pin.refuse();
    if (changed) {
      if (held.kind === "held") held.holder.close();
      return { kind: "failed", why: changed };
    }
    if (held.kind === "held") pin.holder = held.holder;
    return held;
  }

  async callPinned<T = Record<string, unknown>>(apiFunc: string, params: Record<string, unknown>,
    authority: object | undefined, options: { timeout?: number; onSent?: () => void; to?: BoundPeer; onHandlerEvidence?: WorkbenchCallOptions["onHandlerEvidence"];
      abort?: { aborted: boolean; written: boolean } } = {}): Promise<Pinned<T>> {
    const gated = apiFunc.startsWith("EMCP_WB_") ? await this.heldGate() : undefined;
    if (gated) return { kind: "refused", why: gated };
    const passed = this.handlerGate;
    const pin = authority && this.strictPins.get(authority);
    const snapshot = pin?.kind === "lane-invocation" || pin?.kind === "stock-coa";
    const request = snapshot ? { ...params } : params;
    if (!pin || (snapshot && Object.hasOwn(request, "toJSON")) || !pinnedRequest(pin.kind, apiFunc, request, this.config)) {
      return { kind: "refused", why: "the request has no issued authority for this operation" };
    }
    const checkUntil = pin.kind === "lane-invocation" ? Date.now() + PIN_CHECK_MS : undefined;
    const held = pin.kind === "lane-runtime" ? undefined : netRefusal(this.config, apiFunc, request, pin.peer);
    const denied = pin.bindingCheck?.();
    if (held || denied) return { kind: "refused", why: held || denied! };
    const endpoint = await this.pinnedEndpoint();
    const changed = pin.bindingCheck?.();
    if (changed || endpoint.refused) return { kind: "refused", why: changed || endpoint.refused! };
    const target = authority as PinnedAuthority;
    const to = options.to;
    const wrongTarget = () => to && (to.pid !== target.pid || to.created !== target.created) ? "the extra bound process is not the authorized run" : undefined;
    const wrong = wrongTarget();
    if (wrong) return { kind: "refused", why: wrong };
    const run = pin.holder ?? await this.holdRun(target);
    if (!run) return { kind: "refused", why: pin.bindingCheck?.() ?? "the authorized process could not be held" };
    let evidence = UNKNOWN_HANDLERS;
    let authorized = false;
    const abort = options.abort ?? { aborted: false, written: false };
    const direct = !options.abort;
    let wire;
    try {
      const changed = pin.bindingCheck?.();
      if (changed) return { kind: "refused", why: changed };
      if (checkUntil !== undefined && Date.now() >= checkUntil) return { kind: "refused", why: "the socket check timed out" };
      const authorize = to ? () => pin.bindingCheck?.() ?? wrongTarget() ?? to.refuse(proc!) ?? pin.refuse() : pin.refuse;
      let proc: ProcInfo | null | undefined;
      const sending = this.closeSocket(this.port, encodeRequest(this.clientId, apiFunc, request), options.timeout ?? DEFAULT_TIMEOUT_MS, MAX_RESPONSE_SIZE,
        async (socket) => {
          if (socket.remotePort !== this.port) return "the socket is not for the authority's port";
          const refused = await run.check(socket);
          if (refused) return pin.bindingCheck?.() ?? refused;
          if (to) {
            proc = await (to.deps?.proc ?? this.ownerProbe.proc)(target.pid);
            if (createdOf(proc ?? undefined, target.pid) !== target.created) {
              return pin.bindingCheck?.() ?? "the extra bound process could not be verified";
            }
          }
          if (this.checksHandlers(apiFunc, pin.platform)) {
            const p = proc ?? await (pin.proc ?? this.ownerProbe.proc)(target.pid).catch(() => undefined);
            if (createdOf(p, target.pid) === target.created) evidence = this.handlerEvidence(p);
          }
          return undefined;
        }, () => {
          const shut = apiFunc.startsWith("EMCP_WB_") && this.handlerGate !== passed ? this.handlerGate?.why : undefined;
          if (shut) return shut;
          if (abort.aborted) return "a dialog blocks Workbench, so the call already failed";
          const refused = authorize();
          if (refused !== undefined) return refused;
          authorized = true;
          if (evidence.disk === "absent") return absentHandlers(evidence);
          abort.written = true;
          return undefined;
        }, undefined, { checkUntil, onSent: () => {
          abort.written = true;
          options.onSent?.();
        } });
      wire = !direct ? await sending : await this.raceDialog(sending, apiFunc, abort, { ...target, owned: true }).catch((e: unknown) => {
        if (!(e instanceof WorkbenchError)) throw e;
        void sending.then((late) => {
          if (late.kind !== "reply") return;
          if (late.bytes.length) this.forgetDialog();
          decodeResponse(late.bytes);
        }).catch((why: unknown) => {
          if (apiFunc.startsWith("EMCP_WB_") && isUndefinedHandler(decodeFailure(apiFunc, why))) void this.shutGate(`it answered "Undefined API func" for ${apiFunc}`, target.pid);
        });
        return abort.written ? { kind: "lost" as const, why: e.message, timeout: true as const, dialog: true as const } : { kind: "refused" as const, why: e.message };
      });
    } finally {
      if ("release" in run) run.release();
    }
    if (authorized) options.onHandlerEvidence?.(evidence);
    if (direct && wire.kind === "lost" && abort.written) this.notePending(apiFunc, request, target.pid, "timeout" in wire);
    if (direct && wire.kind === "reply" && wire.bytes.length) this.noteAnswered(target.pid);
    if (wire.kind !== "reply") {
      return wire.kind === "lost" && evidence.project ? { ...wire, why: `${wire.why}\n${handlerEvidenceLine(evidence)}` } : wire;
    }
    if (!wire.bytes.length && pin.kind !== "profile-close") return { kind: "lost", why: "no usable reply came back" };
    try {
      const result = decodeResponse<T>(wire.bytes);
      const reply = result as { status?: unknown; message?: unknown } | null;
      if (reply?.status === "error") return { kind: "error-reply", why: String(reply.message || "the handler reported an error"), result };
      return { kind: "answered", result };
    } catch (e) {
      const fail = decodeFailure(apiFunc, e);
      if (apiFunc.startsWith("EMCP_WB_") && isUndefinedHandler(fail)) await this.shutGate(`it answered "Undefined API func" for ${apiFunc}`, target.pid);
      if (pin.kind === "lane-invocation" && fail.bareOk) return { kind: "malformed", why: fail.message, bareOk: true };
      return { kind: fail.code === "API_ERROR" && !fail.bareOk ? "error-reply" : pin.kind === "profile-close" ? "lost" : "malformed", why: fail.message };
    }
  }

  async portOwnerInfo(): Promise<{ pid?: number; created?: number; gproj?: string; addonsDir?: string; owned?: boolean; why?: string; unknown?: "several" | "unread"; none?: true }> {
    if (!LOCAL_HOSTS.includes(this.host.toLowerCase()) || this.ownerProbe.platform !== "win32") return {};
    try {
      const o = await workbenchOwnership(this.port, this.ownership());
      if (!o.pid) return o.state === "none" ? { none: true } : { unknown: o.listeners };
      if (o.proc?.pid !== o.pid) return { pid: o.pid, owned: false, why: o.why };
      const owned = o.state === "owned";
      return { pid: o.pid, created: createdOf(o.proc, o.pid), gproj: argValue(o.proc.cmd, "-gproj"), addonsDir: argValue(o.proc.cmd, "-addonsDir"), owned, ...(owned ? {} : { why: o.why }) };
    } catch {
      return { unknown: "unread" };
    }
  }

  async answeringWorkbench(gprojPath?: string): Promise<{ line: string; refuse?: string }> {
    const o = await this.portOwnerInfo();
    const by = o.owned === undefined ? "" : o.owned ? ", started by wb_launch" : `, not owned: ${o.why}`;
    const unknown =
      o.unknown === "several" ? ` Several processes listen on NET API port ${this.port}.`
      : o.unknown === "unread" ? ` Who listens on NET API port ${this.port} could not be read.`
      : "";
    const line = `${o.pid ? `Workbench PID ${o.pid}` : "A Workbench"} answers NET API port ${this.port}: project ${o.gproj ?? "unknown"}${by}.${unknown}`;
    if (!gprojPath || !o.gproj || !isAbsolute(o.gproj) || sameRealPath(gprojPath, o.gproj, true)) return { line };
    return {
      line,
      refuse:
        `Refused: ${line} You asked for ${gprojPath}. Nothing was started or written and that Workbench is left running: ` +
        `close it or ask whoever uses it, then call wb_launch again.`,
    };
  }

  noteConnection(connected: boolean): void {
    this._state.connected = connected;
    this._state.lastUpdated = Date.now();
  }

  lockReload(): (() => void) | undefined {
    if (this.reloadHeld) return undefined;
    this.reloadHeld = true;
    return () => {
      this.reloadHeld = false;
    };
  }

  async troubleNote(peer: SilentPeer | undefined = this.silent): Promise<string> {
    return (await this.diagnoseOwn(true, peer)).text;
  }

  localGate(): string | undefined {
    if (this.config?.profile !== undefined) return "this session has a profile";
    if (!LOCAL_HOSTS.includes(this.host.toLowerCase())) return "the NET API host is not this PC";
    return this.ownerProbe.platform !== "win32" ? "only Windows can be checked" : undefined;
  }

  async ownRun(): Promise<{ run?: { pid: number; created: number; cmd: string }; listed?: number; unread?: true }> {
    if (this.localGate() !== undefined) return { unread: true };
    try {
      if (isLiftedLane(this.config)) {
        const r = await this.laneState();
        const pin = pinnedBy(this);
        if (r.answer === "owned") {
          return !pin || (pin.pid === r.pid && pin.created === r.created) ? { run: { pid: r.pid, created: r.created, cmd: r.cmd } } : { listed: r.pid };
        }
        if (r.answer === "foreign") return { listed: r.pid };
        return r.answer === "none" && r.noneReason === "no-listener" ? {} : { unread: true };
      }
      if (this.config?.lane && this.config.lane !== "W1") return { unread: true };
      if (this.config?.workbenchPort !== undefined && this.config.workbenchPort !== this.port) return { unread: true };
      const { listeners = readListeners, proc = processInfoAsync, root } = this.ownerProbe;
      const pids = pidsOn(await listeners(), this.port);
      if (typeof pids === "string" || pids.length > 1) return { unread: true };
      const [pid] = pids;
      if (pid === undefined) return {};
      const row = await proc(pid);
      if (!row || (row.exe && !isStockImage(row.exe))) return { listed: pid };
      const created = createdOf(row, pid);
      if (!isStockImage(row.exe) || created === undefined || created <= 0 ||
          !diagnosticRecordAllows(pid, created, this.port, root, () => this.ownerProbe.owner?.created ?? ownCreated())) return { unread: true };
      return { run: { pid, created, cmd: row.cmd } };
    } catch {
      return { unread: true };
    }
  }

  private async diagnoseOwn(dialogs: boolean, peer: SilentPeer | undefined = pinnedBy(this)): Promise<{ text: string; dialogs?: DialogProbe[]; run?: DiagnosticReport["timeoutRun"] }> {
    const gate = this.localGate();
    if (gate !== undefined) return { text: `Workbench dialogs and processes not checked: ${gate}.` };
    const untold = `Could not tell which Workbench serves NET API port ${this.port}, so no dialog or process is named.`;
    const { run, listed, unread } = await this.ownRun();
    if (unread) return { text: untold };
    if (!run) return { text: (await this.crashNote(listed, peer)) || untold };
    if (!dialogs) return { text: "" };
    if (!peer || peer.pid !== run.pid || peer.created !== run.created) return { text: untold };
    const [r, reporters] = await Promise.all([
      this.dialogReport([run.pid]),
      this.preflightProbe.processes([]).then(
        (rows) => rows.filter((x) => x.name.toLowerCase() === "crashreporter.exe" && x.ppid === run.pid && x.created !== undefined && x.created >= run.created &&
          this.preflightProbe.witnessed({ pid: x.pid, created: x.created, parentPid: run.pid, parentCreated: run.created })).map((x) => x.pid),
        (): number[] => []
      ),
    ]);
    const own = reporters.length ? `CrashReporter PID ${reporters.join(", ")} is running under Workbench PID ${run.pid}.` : "";
    return { text: [own, r.text].filter(Boolean).join("\n"), dialogs: r.dialogs, run };
  }

  profileRefusal(gproj: string | undefined): string | undefined {
    const config = this.config;
    if (config?.profile === undefined) return undefined;
    const roots = config.writeRoots ?? [];
    if (!gproj) return "Pass gprojPath for a project inside the profile's writeRoots, or launch it from stdio.";
    try {
      if (fullyQualified(gproj) && /\.gproj$/i.test(gproj) && !/[:\p{Cc}]/u.test(gproj.slice(2))) {
        const real = realpathSync.native(gproj);
        if (real === resolve(gproj) && statSync(real).isFile() && roots.some((r) => holds(r, dirname(real)))) return undefined;
      }
    } catch {
    }
    return `Refused: ${gproj} is not a .gproj inside the writeRoots of profile "${config.profile}" by its real on-disk spelling. Use that spelling, or launch from stdio.`;
  }

  async markLayerCreated(file?: string): Promise<void> {
    if (!LOCAL_HOSTS.includes(this.host.toLowerCase())) return;
    let owner: number | undefined;
    try {
      owner = portOwner(await this.worldProbe.netstat(), this.port);
    } catch {
    }
    const pid = owner ?? this.layerMark?.pid;
    if (!pid) return;
    const layers = this.layerMark?.pid === pid ? this.layerMark.layers : [];
    this.layerGeneration++;
    this.layerMark = { pid, layers: [...layers, { file, before: file ? fileStamp(file) : undefined }] };
  }

  async layerPersisted(title: () => ReturnType<WorkbenchClient["worldTitle"]>, pid?: number): Promise<boolean> {
    const mark = this.layerMark;
    if (pid !== undefined && mark?.pid !== pid) return false;
    const written = (l: { file?: string; before?: string }) => {
      const now = l.file ? fileStamp(l.file) : undefined;
      return l.before !== undefined && now !== undefined && now !== "absent" && now !== l.before;
    };
    if (!mark?.layers.every(written) || (await title()).state !== "clean") return false;
    if (this.layerMark !== mark) return false;
    this.layerMark = undefined;
    return true;
  }

  private async markWorldStale(): Promise<void> {
    try {
      if (!LOCAL_HOSTS.includes(this.host.toLowerCase())) return;
      this.worldStale = portOwner(await this.worldProbe.netstat(), this.port) ?? this.worldStale;
    } catch {
    }
  }

  async worldStaleLine(apiFunc: string, params: Record<string, unknown>): Promise<string | undefined> {
    if (this.worldStale === undefined || !WORLD_STATE_HANDLERS.has(apiFunc) || params.action === "openResource") return undefined;
    try {
      const out = await this.worldProbe.netstat();
      if (out && portOwner(out, this.port) !== this.worldStale) {
        this.worldStale = undefined;
        return undefined;
      }
    } catch {
    }
    return WORLD_STALE;
  }

  clearLayerMark(generation: number, pid?: number): void {
    if (this.layerGeneration === generation && (pid === undefined || this.layerMark?.pid === pid)) this.layerMark = undefined;
  }

  async layerWarning(pinnedPid?: number): Promise<string> {
    if (pinnedPid !== undefined) {
      if (this.layerMark?.pid !== pinnedPid) return "";
      return await this.layerPersisted(() => this.worldTitle(pinnedPid)) ? "" : LAYER_NOTE;
    }
    if (this.layerMark === undefined) return "";
    try {
      const out = await this.worldProbe.netstat();
      if (out && portOwner(out, this.port) !== this.layerMark.pid) this.layerMark = undefined;
    } catch {
    }
    const pid = this.layerMark?.pid;
    if (pid !== undefined) await this.layerPersisted(() => this.worldTitle(pid));
    return this.layerMark === undefined ? "" : LAYER_NOTE;
  }

  async checkUnsaved(tail: string, warnTail: string, only?: number[], markRefusal?: string): Promise<{ refuse: string } | { warn: string } | undefined> {
    const cannot = (why: string) => ({ warn: `Could not check for unsaved changes (${why}); ${warnTail}` });
    if (!LOCAL_HOSTS.includes(this.host.toLowerCase())) return cannot(`the NET API host ${this.host} is not this PC`);
    try {
      const out = await this.worldProbe.netstat();
      if (!out) return cannot("the netstat query failed");
      const pid = portOwner(out, this.port);
      const pin = pinnedBy(this);
      if (pin && pid !== pin.pid) {
        return { refuse: `Refused: lane ${this.config?.lane}: ${pid ? `PID ${pid}` : "nothing"} listens on port ${this.port}, not this call's Workbench PID ${pin.pid}. Nothing was sent.` };
      }
      if (this.layerMark?.pid !== pid) this.layerMark = undefined;
      if (only && !(pid && only.includes(pid))) return cannot("another Workbench runs and may own the NET API port");
      if (!pid) return undefined;
      if (markRefusal && this.layerMark && !(await this.layerPersisted(() => this.worldTitle(pid)))) return { refuse: markRefusal };
      const probe = await this.worldProbe.titles(pid);
      if ("unavailable" in probe) return cannot(probe.unavailable);
      const w = unsavedWorld(probe.wins);
      if (w.state === "unknown") return cannot(`no window of Workbench PID ${pid} is visible to this MCP, for example because it runs in another Windows session`);
      if (w.state === "clean") return undefined;
      return { refuse: `Refused: the world open in Workbench (${w.world}) has unsaved changes (its World Editor title ends in *). ${tail}` };
    } catch (e) {
      return cannot(e instanceof Error ? e.message : String(e));
    }
  }

  async worldTitle(pid?: number, run?: { created: number; desktop?: string }): Promise<{ state: "clean" | "dirty" } | { state: "unknown"; why: string }> {
    const unknown = (why: string) => ({ state: "unknown" as const, why });
    if (!LOCAL_HOSTS.includes(this.host.toLowerCase())) return unknown(`the NET API host ${this.host} is not this PC`);
    try {
      const owner = pid ?? portOwner(await this.worldProbe.netstat(), this.port);
      if (!owner) return unknown(`no process was found on port ${this.port}`);
      const probe = run
        ? run.desktop && await this.closeTitles(owner, run.created, run.desktop)
        : await this.worldProbe.titles(owner);
      if (!probe) return unknown("the launch record does not name a desktop");
      if ("unavailable" in probe) return unknown(probe.unavailable);
      const editors = probe.wins.filter((w) => /^World Editor - \S.*\.ent\*?$/i.test(w.text));
      const w = unsavedWorld(editors);
      if (w.state === "unknown") return unknown(`no window of Workbench PID ${owner} is visible to this MCP`);
      return { state: w.state === "clean" ? "clean" : "dirty" };
    } catch (e) {
      return unknown(e instanceof Error ? e.message : String(e));
    }
  }

  get layerPending(): boolean {
    return this.layerMark !== undefined;
  }

  checkWorldOpen(path: string) {
    const now = `Opening ${path} now would show Workbench's "Loading world" save prompt, which blocks every MCP call until a person answers it.`;
    return this.checkUnsaved(
      `${now} Run wb_save first, or save or discard the changes in Workbench, then try again.`,
      'if the current world has unsaved edits, Workbench will show a blocking "Loading world" prompt.',
      undefined,
      "Refused: this MCP created a layer in the world open in Workbench that is not shown to be saved, so the world may have unsaved changes. " +
        `${now} Get a confirmed save with wb_save, or save the world in Workbench so that the new layer's .layer file is on disk and the World Editor title shows no *, then try again.`
    );
  }

  private runWatchCheck(): Promise<AttachResult> {
    const gen = this.watchGen;
    return (this.watchRun ??= Promise.resolve()
      .then(() => this.watchCheck())
      .then((r) => {
        if (r.ok && gen === this.watchGen) {
          this.watchQuietUntil = Date.now() + 60_000;
          this.watchLast = r.text;
          this.watchLastRun = r.run;
        }
        return r;
      })
      .catch((e) => {
        logger.debug(`Automatic watch check failed: ${e instanceof Error ? e.message : e}`);
        return { ok: false, text: `Workbench not watched: the watch check failed (${e instanceof Error ? e.message : e}).` };
      })
      .finally(() => {
        this.watchRun = null;
      }));
  }

  async watchNote(): Promise<string> {
    const note = await this.anyWatchNote();
    return scopedWatchNote(note, undefined) || scopedWatchNote(note, (await this.ownRun()).run);
  }

  private async anyWatchNote(): Promise<WatchNote> {
    if (this.config?.autoWatch !== true || this.config.profile !== undefined) return { text: "" };
    if (!this.watchRun && Date.now() < this.watchQuietUntil) return { text: `Watchdog: ${this.watchLast}`, run: this.watchLastRun };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<AttachResult>((done) => {
      timer = setTimeout(() => done({ ok: false, text: `the watch check did not finish in ${this.watchWaitMs / 1000} s` }), this.watchWaitMs);
    });
    const r = await Promise.race([this.runWatchCheck(), late]);
    clearTimeout(timer);
    return { text: `Watchdog: ${r.text}`, run: r.run };
  }

  private async crashNote(listed: number | undefined, peer: SilentPeer | undefined): Promise<string> {
    const config = this.config;
    if (!config) return "";
    try {
      const probe = this.preflightProbe;
      const admits = (r: Instance) =>
        (!peer || (r.pid === peer.pid && (peer.created === undefined || r.created === peer.created))) &&
        r.lane === config.lane && r.profile === config.profile &&
        r.ownerPid === (this.ownerProbe.owner?.pid ?? OWNER.pid) && Number.isFinite(r.ownerCreated) &&
        r.ownerCreated! > 0 && r.ownerCreated === (this.ownerProbe.owner?.created ?? ownCreated());
      const seen = await probe.processes([]).then((rows) => witnessedReporters({ config, port: this.port, probe }, rows, admits), () => []);
      const record = listed === undefined ? undefined : probe.record(listed);
      const dead =
        listed !== undefined && record?.kind === "workbench" && record.pid === listed && record.port === this.port &&
        admits(record) && !probe.alive(listed)
          ? record
          : undefined;
      const since = peer?.created ?? Math.max(...seen.map((x) => x.since), dead?.created ?? -Infinity);
      const left = seen.filter((x) => (!peer || x.reporter.ppid === peer.pid) && (peer && peer.created === undefined ? true : x.since === since));
      const gone = dead && (!peer || dead.pid === peer.pid) && (peer && peer.created === undefined ? true : dead.created === since) ? dead : undefined;
      if (!left.length && !gone) return "";
      const reporters = left.map((x) => x.reporter.pid);
      const held = listed !== undefined && (gone !== undefined || left.some((x) => x.reporter.pid === listed || x.reporter.ppid === listed));
      if (listed !== undefined && !held) return "";
      const still = held ? `port ${this.port} is still listed for PID ${listed}` : "";
      const who = reporters.length
        ? [`CrashReporter PID ${reporters.join(", ")} is running`, still].filter(Boolean).join("; ")
        : `${still}, which is no longer running`;
      const last = this.lastRecorded;
      const logs = last && left.some((x) => x.reporter.ppid === last.pid && x.since === last.created) ? this.runFolder(last) : undefined;
      return `Workbench appears to have crashed: ${who}${logs ? `; crash logs are in ${logs}` : this.separateLogs ? "; log evidence unavailable" : ""}. Tell the user before starting Workbench again.`;
    } catch {
      return "";
    }
  }

  private async dialogReport(pids: number[]): Promise<{ text: string; dialogs?: DialogProbe[] }> {
    try {
      const dialogs = await this.dialogProbe(pids);
      return { text: formatDialogs(dialogs), dialogs };
    } catch (e) {
      return { text: `(dialog check unavailable: ${e instanceof Error ? e.message : e})` };
    }
  }

  private finishCall<T>(result: T, options: WorkbenchCallOptions): T {
    this._state.connected = true;
    this._state.lastUpdated = Date.now();
    if ((result as { status?: unknown } | null)?.status !== "error") this.extractMode(result);

    if (!options.tolerateErrorStatus) {
      const record = result as unknown as Record<string, unknown> | null;
      if (record && record.status === "error") {
        const message =
          typeof record.message === "string" && record.message.trim() !== ""
            ? record.message
            : "Workbench handler reported an error without a message.";
        throw new WorkbenchError(message, "API_ERROR");
      }
    }

    return result;
  }

  async refreshState(): Promise<WorkbenchState> {
    try {
      await this.call<Record<string, unknown>>("EMCP_WB_GetState");
      return { ...this._state };
    } catch {
      this._state = { connected: false, mode: "unknown", lastUpdated: Date.now() };
      return { ...this._state };
    }
  }

  async probeMode(to?: BoundPeer, handler: "EMCP_WB_GetState" | "EMCP_WB_Ping" = "EMCP_WB_GetState"): Promise<WorkbenchMode | "not_running" | "no_handlers" | "timeout" | "stale"> {
    try {
      const stale = await this.worldStaleLine(handler, {});
      if (stale) throw new WorkbenchError(stale, "API_ERROR");
      const options: WorkbenchCallOptions = { timeout: to ? 3000 + BOUND_CHECK_MS : 3000, ...(to && { to }) };
      this.diagnosed.add(options);
      const result = await this.rawCall<Record<string, unknown>>(handler, {}, options);
      if (result?.status === "error") return "unknown";
      this._state = { connected: true, mode: "unknown", lastUpdated: Date.now() };
      this.extractMode(result?.mode === "no_world_editor" ? { mode: "no_world" } : result);
      if (result?.status === "ok" && this._state.mode !== "unknown") this.notePlayEnd(this._state.mode);
      return this._state.mode;
    } catch (err) {
      if (err instanceof WorkbenchError && err.boundRefused) throw err;
      const code = err instanceof WorkbenchError ? err.code : undefined;
      this._state = { connected: code === "API_ERROR" || code === "HANDLERS_ABSENT", mode: "unknown", lastUpdated: Date.now() };
      if (code === "HANDLERS_ABSENT" || isUndefinedHandler(err)) return "no_handlers";
      if (code === "API_ERROR" && err instanceof Error && err.message === WORLD_STALE) return "stale";
      if (code === "CONNECTION_REFUSED") return "not_running";
      if (code === "TIMEOUT") return "timeout";
      return "unknown";
    }
  }

  noteMode(reply: unknown): WorkbenchMode {
    const r = reply as { status?: unknown; mode?: unknown } | null;
    this._state = { connected: true, mode: "unknown", lastUpdated: Date.now() };
    if (r?.status !== "ok") return "unknown";
    this.extractMode(r.mode === "no_world_editor" ? { mode: "no_world" } : r);
    if (this._state.mode !== "unknown") this.notePlayEnd(this._state.mode);
    return this._state.mode;
  }

  setMode(mode: WorkbenchMode): void {
    this._state.mode = mode;
    if (mode === "edit") this.playEndedAt = performance.now();
    this.seenMode = mode;
  }

  async ensureRunning(gprojPath?: string, unattended = false, worldPath?: string, addonsDirs?: string[], waitSeconds?: number, booking?: LaunchGrant): Promise<LaunchResult> {
    if (!this.config) {
      throw new WorkbenchError("No config provided: cannot auto-launch Workbench.", "LAUNCH_FAILED");
    }
    const outside = this.profileRefusal(gprojPath);
    if (outside) throw refusal(outside);
    if (this.config.profile !== undefined && worldPath && /[\p{Cc}]|^(?:\{[0-9a-f]{16}\})?-/iu.test(worldPath)) {
      throw refusal("worldPath must name a world resource, not a Workbench option.");
    }

    const key = gprojPath ? resolve(gprojPath).toLowerCase() : "";
    const inFlight = this.launching;
    if (inFlight) {
      if (this.config.profile !== undefined) throw refusal("A launch is already in progress in this session. Call wb_launch again once it finishes.");
      if (inFlight.key !== key) {
        const again = () => this.ensureRunning(gprojPath, unattended, worldPath, addonsDirs, waitSeconds, booking);
        return inFlight.promise.then(again, again);
      }
      const note = addonsDirs?.length ? ADDONS_DIRS_NOT_APPLIED("this call joined a launch already in flight") : undefined;
      return inFlight.promise.then((r) => note ? { ...r, note: [r.note, note].filter(Boolean).join("\n\n") } : r);
    }

    const promise: Promise<LaunchResult> = this.launchWorkbench(gprojPath, unattended, worldPath, addonsDirs, waitSeconds, booking).finally(() => {
      if (this.launching?.promise === promise) {
        this.launching = null;
      }
    });

    this.launching = { key, promise };
    return promise;
  }

  async ping(reportAbsence = false): Promise<boolean> {
    try {
      await this.rawCall("EMCP_WB_Ping", {}, { timeout: 3000, noWatch: this.config?.profile !== undefined });
      return true;
    } catch (e) {
      const absent = e instanceof WorkbenchError && e.code === "HANDLERS_ABSENT";
      if (reportAbsence && (absent || namesDialog(e) || (this.config?.profile !== undefined && isUndefinedHandler(e)))) throw e;
      return this.config?.profile !== undefined && (absent || isUndefinedHandler(e));
    }
  }

  async listInstalledHandlerMods(): Promise<Array<{ modDir: string; handlerDir: string; fileCount: number; protected: boolean; problem?: string }>> {
    const installed: Array<{ modDir: string; handlerDir: string; fileCount: number; protected: boolean; problem?: string }> = [];
    for (const modDir of await this.projectAddons()) {
      const prot = this.isProtectedMod(modDir);
      try {
        const folder = await inspectHandlers(modDir, this.config?.profile !== undefined);
        if (folder?.files.length) {
          const fileCount = folder.files.filter((f) => /\.c$/i.test(f.name)).length || folder.files.length;
          installed.push({ modDir, handlerDir: folder.handlerDir, fileCount, protected: prot });
        }
      } catch (e) {
        if (!prot) throw e;
        installed.push({ modDir, handlerDir: join(modDir, "Scripts", "WorkbenchGame", HANDLER_FOLDER), fileCount: 0, protected: true, problem: reasonOf(e) });
      }
    }
    return installed;
  }

  async projectAddons(withGproj = false): Promise<string[]> {
    const configured = this.config?.projectPath;
    if (!configured) return [];
    const root = resolve(configured);
    const held = this.config?.profile !== undefined ? holdByLooks(root, {}) : await hold(root);
    if (!held) return [];
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name !== HANDLER_FOLDER)
        .map((e) => join(configured, e.name))
        .filter((d) => {
          if (!withGproj) return true;
          try {
            return readdirSync(d, { withFileTypes: true }).some((n) => n.isFile() && /\.gproj$/i.test(n.name));
          } catch {
            return false;
          }
        });
    } finally {
      await held.release();
    }
  }

  isProtectedMod(modDir: string): boolean {
    const prot = this.protectingAddon(modDir);
    return prot !== null && !prot.endsWith(UNLISTED);
  }

  private protectingAddon(modDir: string): string | null {
    return this.config ? protectedAddonOf(this.config, join(modDir, "addon.gproj")) : null;
  }

  async pingUnverified(): Promise<string | undefined> {
    try {
      const o = await this.portOwnerInfo();
      if (o.created === undefined || !o.gproj || !isAbsolute(o.gproj)) return "the project of the Workbench on the port could not be read";
      const pin = pinnedBy(this);
      if (pin && (pin.pid !== o.pid || pin.created !== o.created)) return "the Workbench on the port is not this call's";
      const f = this.handlerFiles(dirname(o.gproj));
      if (!f.current.includes("EMCP_WB_Ping.c")) return "the Ping handler in its project is not shown to be this MCP version's";
      const file = statSync(join(f.handlerDir, "EMCP_WB_Ping.c"));
      return Math.max(file.mtimeMs, file.ctimeMs) > o.created ? "the Ping handler in its project changed after that Workbench started" : undefined;
    } catch (e) {
      return `its Ping handler could not be read (${reason(e)})`;
    }
  }

  defaultAddonsDir = (): string => join(myGamesDir(), "ArmaReforgerWorkbench", "addons");

  async globalHandlerLines(own?: { run?: { cmd: string } }): Promise<string[]> {
    const skip = (why: string) => `Handler copies in other addons: not checked (${why}).`;
    const gate = this.localGate();
    if (gate !== undefined) return [skip(gate)];
    const lines: string[] = [];
    try {
      const { run } = own ?? (await this.ownRun());
      if (!run) return [skip(`could not tell which Workbench serves NET API port ${this.port}`)];
      const gproj = argValue(run.cmd, "-gproj");
      if (!gproj || !isAbsolute(gproj)) return [skip("the Workbench command line names no full -gproj path")];
      const dirs = addonsDirsOfCmd(run.cmd);
      if (!dirs) return [skip("an -addonsDir on the Workbench command line is not a full path")];
      const project = dirname(gproj);
      const handlers = (addon: string) => join(addon, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
      const projectId = fileId(project);
      const projectName = readInfo(gproj).id.toLowerCase();
      if (!projectId || !projectName) return [skip("the project of the Workbench cannot be read")];
      const projectHandlers = fileId(handlers(project));

      const fallback = this.defaultAddonsDir();
      const caches = [this.config?.workshopPath, this.config?.projectPath ? join(workbenchProfileDir(this.config), "addons") : undefined]
        .filter((c): c is string => !!c && fileId(c) !== fileId(fallback));
      const differing: { dir: string; name: string; counts: string }[] = [];
      const seen = new Set<string>([projectId]);
      for (const search of [fallback, ...dirs]) {
        if (caches.some((c) => holds(c, search))) continue;
        let entries;
        try {
          entries = readdirSync(search, { withFileTypes: true });
        } catch (e) {
          if (search !== fallback || (e as NodeJS.ErrnoException).code !== "ENOENT") lines.push(skip(`${search} cannot be read`));
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const dir = join(search, entry.name);
          try {
            const id = fileId(dir);
            if (!id) throw new Error("no identity");
            if (seen.has(id)) continue;
            seen.add(id);
            const found = findGproj(dir);
            const name = found ? readInfo(found).id.toLowerCase() : "";
            if (!statSync(handlers(dir), { throwIfNoEntry: false })) continue;
            if (projectHandlers !== undefined && fileId(handlers(dir)) === projectHandlers) continue;
            const f = this.handlerFiles(dir);
            const extra = f.extra.filter((n) => /\.c$/i.test(n));
            if (!(f.current.length + f.stale.length + extra.length) || !(f.stale.length + f.missing.length + extra.length)) continue;
            differing.push({ dir, name, counts: `${f.stale.length} stale, ${f.missing.length} missing, ${extra.length} extra` });
          } catch {
            lines.push(skip(`${dir} cannot be read`));
          }
        }
      }
      if (!differing.length) return lines;

      const reply = await this.call<Record<string, unknown>>("GetLoadedProjects", {}, { timeout: 3000 });
      const list = reply["Loaded Projects"];
      const loaded = new Set(Array.isArray(list) && list.every((n) => typeof n === "string") ? list.map((n: string) => n.toLowerCase()) : []);
      if (!loaded.has(projectName)) return [...lines, skip("the loaded projects of the Workbench could not be read")];
      for (const d of differing) {
        if (!d.name) lines.push(skip(`${d.dir} has no readable project ID`));
        else if (d.name === projectName || !loaded.has(d.name)) continue;
        else {
          const at = await this.call<Record<string, unknown>>("LocateProject", { path: `${d.dir.replace(/\\/g, "/")}/` }, { timeout: 3000 });
          const root = at.projectPath;
          const located = typeof root === "string" && isAbsolute(root) ? fileId(root) : undefined;
          const candidate = fileId(d.dir);
          const here =
            at.status === "OK" && String(at.projectName).toLowerCase() === d.name && located !== undefined && located === candidate;
          if (!here) lines.push(skip(`${d.dir} has the ID of a loaded addon, but Workbench does not show that it loaded that folder`));
          else lines.push(`MCP handler scripts in ${d.dir}, an addon this Workbench loaded, differ from this MCP version (${d.counts}) and can shadow the project's own: remove or update that copy.`);
        }
      }
      return lines;
    } catch (e) {
      return [...lines, skip(reason(e))];
    }
  }

  staleHandlers(modDir: string): string[] {
    const { missing, stale } = this.handlerFiles(modDir);
    return [...missing, ...stale];
  }

  handlerFiles(modDir: string): { bundledDir: string; handlerDir: string; missing: string[]; stale: string[]; current: string[]; extra: string[] } {
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const bundledDir = join(packageRoot, "mod", "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    const handlerDir = join(modDir, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    const bundled = existsSync(bundledDir) ? readdirSync(bundledDir).filter((f) => f.endsWith(".c")) : [];
    const installed = existsSync(handlerDir) ? readdirSync(handlerDir).filter((f) => f.startsWith("EMCP_")) : [];
    const r = { bundledDir, handlerDir, missing: [] as string[], stale: [] as string[], current: [] as string[], extra: installed.filter((f) => !bundled.includes(f)) };
    for (const f of bundled) {
      if (!installed.includes(f)) r.missing.push(f);
      else (readFileSync(join(handlerDir, f)).equals(readFileSync(join(bundledDir, f))) ? r.current : r.stale).push(f);
    }
    return r;
  }

  async writeHandlers(modDir: string): Promise<{ written: string[]; replaced: string[]; current: string[]; extra: string[]; gitNote?: string }> {
    this.refuseForbidden(modDir, ".", true);
    if (!existsSync(BUNDLED_HANDLERS)) throw new WorkbenchError("Bundled handler scripts not found in the MCP package.", "LAUNCH_FAILED");
    const prot = this.protectingAddon(modDir);
    if (prot !== null && inGitRepo(modDir)) {
      try {
        handlerGitState(modDir);
      } catch {
        throw new WorkbenchError(
          `Refused: ${modDir} ${prot.endsWith(UNLISTED) ? `may be a protected git repo (${prot})` : "is a protected git repo"}, but git was not found on PATH, so the MCP cannot keep the handlers out of its commits. ` +
            `Install git or put it on PATH, then try again; or add ${HANDLER_PATH} to the repo's .git/info/exclude by hand first. Nothing was copied.`,
          "LAUNCH_FAILED"
        );
      }
    }
    let need: ReturnType<typeof excludeNeeded>;
    const pre = await preflightInstall(modDir, () => (need = excludeNeeded(modDir)));
    this.refuseForbiddenExclude(pre.exclude?.exclude);
    const gitNote = pre.exclude ? await writeExclude(modDir, pre.exclude) : need?.note;
    await this.putHandlers(modDir, pre, { undo: false }).catch((e) => {
      throw new WorkbenchError([reasonOf(e), gitNote].filter(Boolean).join("\n\n"), "LAUNCH_FAILED");
    });
    const { missing, stale, current, extra } = pre.found;
    return { written: [...missing, ...stale], replaced: stale, current, extra, gitNote };
  }

  private async putHandlers(addonDir: string, { found: files, old, chain }: Preflight, o: { undo: boolean; gproj?: { name: string; content: string } }): Promise<void> {
    const names = [...files.missing, ...files.stale];
    if (!names.length) return;
    const held: Held[] = [];
    const written: string[] = [];
    try {
      const folder = (await hold(files.handlerDir, { create: true, pin: true, expect: chain }))!;
      held.push(folder);
      for (const f of names) {
        await folder.put(f, readFileSync(join(files.bundledDir, f)), old.get(f));
        written.push(f);
      }
      if (o.gproj) {
        const root = (await hold(addonDir, { pin: true }))!;
        held.push(root);
        await root.put(o.gproj.name, Buffer.from(o.gproj.content, "utf-8"));
      }
      for (const h of held) await this.tidy(h);
    } catch (e) {
      const unknown = e instanceof HeldError && e.unsure;
      const done = `${written.length} file(s) (${written.join(", ") || "none"})`;
      let after = `Handler install stopped after ${done}: ${reasonOf(e)}`;
      if (unknown) after += `\nWhether the last write happened is not known; look in ${files.handlerDir}.`;
      if (o.undo) {
        const left: string[] = [];
        for (const h of [...held].reverse()) left.push(...(await h.rollback().catch((x) => [`${files.handlerDir}: not undone (${reasonOf(x)})`])));
        after += left.length ? `\nNot undone: ${left.join("; ")}` : unknown ? "" : "\nWhat this call wrote was taken back.";
      } else {
        for (const h of held) await this.tidy(h).catch((x) => (after += `\n${reasonOf(x)}`));
      }
      throw new WorkbenchError(after, "LAUNCH_FAILED");
    } finally {
      for (const h of held.reverse()) await h.release();
    }
  }

  private async tidy(h: Held): Promise<void> {
    for (const left of await h.commit()) logger.warn(left);
  }

  private refuseForbidden(modDir: string, why = ".", target = false): void {
    const handlerDir = join(modDir, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    for (const p of target || existsSync(handlerDir) ? [modDir, handlerDir] : [modDir]) {
      const root = this.config && forbiddenRoot(this.config, p);
      if (root) throw new WorkbenchError(`Refused: ${p} ${forbiddenReason(p, root, FORBIDDEN_HINT)}${why}`, "LAUNCH_FAILED");
    }
  }

  private refuseForbiddenExclude(exclude: string | undefined): void {
    const root = exclude && this.config && forbiddenRoot(this.config, exclude);
    if (root) throw new WorkbenchError(`Refused: the git exclude file ${exclude} ${forbiddenReason(exclude!, root, FORBIDDEN_HINT)}. Nothing was copied.`, "LAUNCH_FAILED");
  }

  async cleanupHandlers(modDirs: string[], o: { allowProtected?: boolean; named?: boolean } = {}): Promise<CleanupOutcome> {
    const out: CleanupOutcome = { deleted: [], kept: [], skipped: [] };
    const folders: HandlerFolder[] = [];
    for (const modDir of modDirs) {
      if (o.named) this.refuseForbidden(modDir);
      const prot = o.allowProtected ? null : this.protectingAddon(modDir);
      if (prot?.endsWith(UNLISTED)) throw new WorkbenchError(`Refused: ${prot}, so whether ${modDir} is protected is unknown.`);
      if (prot) {
        if (o.named) throw new WorkbenchError(`Refused: ${modDir} is a protected addon (ENFUSION_PROTECTED_ADDONS); its handler scripts are kept.`);
        out.skipped.push(modDir);
        continue;
      }
      const folder = await inspectHandlers(modDir).catch((e) => {
        this.refuseForbidden(modDir);
        throw e;
      });
      if (!folder) continue;
      if (folder.files.length) this.refuseForbidden(modDir);
      folders.push(folder);
    }

    out.kept = folders.flatMap((f) => f.kept.map((n) => join(f.handlerDir, n)));
    const todo = folders.flatMap((f) => f.files.map((file) => join(f.handlerDir, file.name)));
    if (todo.length) assertHeldWrites();
    for (const folder of folders) {
      if (!folder.files.length) continue;
      let held: Held | undefined;
      let at = folder.handlerDir;
      try {
        held = await hold(folder.handlerDir, { expect: folder.id });
        if (!held) throw new HeldError("the handler folder is no longer there");
        for (const file of folder.files) {
          at = join(folder.handlerDir, file.name);
          await held.del(file.name, file.id);
          out.deleted.push({ modDir: folder.modDir, name: file.name });
          todo.shift();
        }
      } catch (e) {
        const unknown = !!held && e instanceof HeldError && e.unsure;
        if (at !== folder.handlerDir) todo.shift();
        out.failed = { path: at, why: reasonOf(e), unknown, notTried: todo };
        break;
      } finally {
        await held?.release();
      }
    }
    if (out.deleted.length) logger.info(`Removed ${out.deleted.length} handler files`);
    return out;
  }

  async diagnose(): Promise<DiagnosticReport> {
    const host = this.host;
    const port = this.port;
    const defaultMod = this.config?.defaultMod ?? null;

    let workbenchExe: DiagnosticReport["workbenchExe"] = null;
    if (this.config) {
      const exePath = findWorkbenchExe(this.config!.workbenchPath);
      const candidate =
        exePath ??
        join(this.config.workbenchPath, WORKBENCH_SUBDIR, STOCK_WORKBENCH_EXE);
      workbenchExe = { path: candidate, exists: existsSync(candidate) };
    }

    let projectPathInfo: DiagnosticReport["projectPath"] = null;
    if (this.config?.projectPath) {
      projectPathInfo = {
        path: this.config.projectPath,
        exists: existsSync(this.config.projectPath),
      };
    }

    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const bundledDir = join(packageRoot, "mod", "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    const bundledScripts = { path: bundledDir, exists: existsSync(bundledDir) };

    const standaloneBase = this.config?.projectPath
      ? join(this.config.projectPath, HANDLER_FOLDER)
      : join("<unknown>", HANDLER_FOLDER);
    const standaloneScriptsDir = join(standaloneBase, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    const standaloneFileCount = existsSync(standaloneScriptsDir)
      ? readdirSync(standaloneScriptsDir).filter((f) => f.endsWith(".c")).length
      : 0;
    const standaloneAddon = {
      path: standaloneBase,
      exists: existsSync(standaloneBase),
      fileCount: standaloneFileCount,
    };

    let handlerScanError: string | undefined;
    const installedMods: DiagnosticReport["installedMods"] = await this.listInstalledHandlerMods().catch((e) => {
      handlerScanError = reasonOf(e);
      return [];
    });

    let netApi: DiagnosticReport["netApi"] = "refused";
    let netApiError: string | undefined;
    let named: DialogProbe[] | undefined;
    let peer: SilentPeer | undefined;
    try {
      const options: WorkbenchCallOptions = { timeout: 3000, noWatch: this.config?.profile !== undefined };
      this.diagnosed.add(options);
      await this.rawCall("EMCP_WB_Ping", {}, options);
      netApi = "up_with_handlers";
    } catch (err) {
      peer = (err as WorkbenchError | undefined)?.peer;
      if (err instanceof WorkbenchError) {
        netApiError = err.message;
        if (namesDialog(err)) named = err.dialogs;
        if (err.code === "CONNECTION_REFUSED") {
          netApi = "refused";
        } else if (err.code === "TIMEOUT") {
          netApi = "timeout";
        } else if (err.code === "HANDLERS_ABSENT") {
          netApi = "absent_on_disk";
        } else if (isUndefinedHandler(err)) {
          netApi = "up_no_handlers";
        } else {
          netApi = "error";
        }
      } else {
        netApi = "error";
        netApiError = String(err);
      }
    }

    const trouble = netApi === "timeout" ? await this.diagnoseOwn(true, peer) : undefined;

    return {
      host,
      port,
      workbenchExe,
      projectPath: projectPathInfo,
      defaultMod,
      bundledScripts,
      standaloneAddon,
      installedMods,
      handlerScanError,
      netApi,
      netApiError,
      dialogs: named ?? trouble?.dialogs,
      trouble: named ? undefined : trouble?.text,
      timeoutRun: trouble?.run,
    };
  }

  private standaloneNote(target: string): string | undefined {
    const base = this.config?.projectPath;
    if (!base) return undefined;
    const dir = join(base, HANDLER_FOLDER);
    if (!existsSync(dir)) return undefined;
    const id = fileId(dir);
    if (id !== undefined && id === fileId(target)) return undefined;
    return `A leftover standalone addon is at ${dir}; it was not deleted. If Workbench reports duplicate EMCP class errors, remove that folder by hand.`;
  }

  toString(): string {
    return `WorkbenchClient(${this.host}:${this.port})`;
  }

  get endpoint(): string {
    return `${this.host}:${this.port}`;
  }

  private notePlayEnd(mode: WorkbenchMode): void {
    if (this.seenMode === "play" && mode === "edit") this.playEndedAt = performance.now();
    this.seenMode = mode;
  }

  private extractMode(result: unknown): void {
    if (result && typeof result === "object" && "mode" in result) {
      const mode = (result as Record<string, unknown>).mode;
      if (mode === "edit") {
        this._state.mode = "edit";
      } else if (mode === "play" || mode === "game") {
        this._state.mode = "play";
      } else if (mode === "no_world") {
        this._state.mode = "no_world";
      }
    }
  }

  private async readRuns(): Promise<WorkbenchRun[]> {
    try {
      return await this.runs();
    } catch (e) {
      throw refusal(`Not starting Workbench: the process list could not be read, so a running one cannot be ruled out (${reason(e)}).`);
    }
  }

  private preflightInput(): PreflightInput {
    return {
      config: this.config!, host: this.host, port: this.port, probe: this.preflightProbe,
      owner: (inTime) => {
        const read = this.ownerProbe.proc ?? processInfoAsync;
        return workbenchOwnership(this.port, { ...this.ownership(), proc: async (pid) => {
          const row = inTime() ? await read(pid) : undefined;
          return inTime() ? row : undefined;
        } });
      },
    };
  }

  private async requireFreePort(): Promise<void> {
    const lane = await this.laneState();
    if (!(lane.answer === "none" && lane.noneReason === "no-listener")) {
      if (this.config?.profile !== undefined) throw refusal("The lane's NET API port could not be verified free. Check the lane in stdio before trying again.");
      throw refusal(`Not starting Workbench: this lane's Workbench is ${answerText(lane)}.`);
    }
  }

  private async startDecision(): Promise<{ exe: string; id: string; image?: string; cwd: string; runs: WorkbenchRun[] }> {
    const own = this.ownExe();
    if (own.why !== undefined) {
      throw refusal(
        `Not starting Workbench: this lane's Workbench exe cannot be told: ${own.why}. Nothing was written or started.` +
          (this.config!.workbenchLaneExe || (this.config!.lane ?? "W1") !== "W1"
            ? ""
            : ` Install Arma Reforger Tools from Steam, or set ENFUSION_WORKBENCH_PATH (searched for ${STOCK_WORKBENCH_EXE}).`)
      );
    }
    const cwd = this.findGameDir();
    if (!cwd) throw refusal("Not starting Workbench: the Arma Reforger game folder was not found (set ENFUSION_GAME_PATH). Nothing was written or started.");
    const lane = await this.laneState();
    if (lane.answer !== "owned" && !(lane.answer === "none" && lane.noneReason === "no-listener")) {
      if (this.config?.profile !== undefined) throw refusal("The lane's NET API port could not be verified free. Check the lane in stdio before trying again.");
      if (lane.answer === "none" || !(await leftoverHoldsPort(this.preflightInput()))) {
        throw refusal(`Not starting Workbench: this lane's Workbench is ${answerText(lane)}. Nothing was written or started.`);
      }
    }
    const runs = await this.readRuns();
    const mine = runs.filter((r) => r.own !== false);
    if (mine.length) {
      if (this.config?.profile !== undefined) throw refusal("A Workbench may already be running on this lane. Check the lane in stdio before trying again.");
      const pids = mine.map((r) => r.pid);
      const unknown = mine.filter((r) => r.own === undefined).map((r) => r.pid);
      const d = await this.dialogReport(pids);
      throw new WorkbenchError(
        `Workbench is already running (PID ${pids.join(", ")}) but its NET API does not answer. ` +
          `It may still be loading, showing a dialog, or hung. Not starting another copy; ` +
          (isLiftedLane(this.config) ? "check the Workbench window and close it there if needed." : "check the Workbench window (wb_close closes it only if wb_launch started it and its ownership record matches).") +
          (unknown.length ? ` The image of PID ${unknown.join(", ")} could not be read, so it counts as possibly this lane's.` : "") +
          (d.text ? `\n${d.text}` : ""),
        "LAUNCH_FAILED",
        d.dialogs
      );
    }
    return { exe: own.exe, id: own.id, image: own.image, cwd, runs };
  }

  private addonRefusal(runs: WorkbenchRun[], gproj: string | null, writes: boolean): string | undefined {
    const no = (why: string) => `Not starting Workbench: ${why}. Nothing was copied into any addon by this check.`;
    if (!gproj && runs.length) {
      return no(`no project was found, and the standalone handler addon is not used while another Workbench runs (PID ${runs.map((r) => r.pid).join(", ")}); pass gprojPath`);
    }
    const dir = gproj ? dirname(gproj) : this.config?.projectPath ? join(this.config.projectPath, HANDLER_FOLDER) : undefined;
    const open = dir ? addonConflict(runs, dir) : undefined;
    if (open) return no(this.config?.profile !== undefined ? "another Workbench has the project open or could not be checked; check it in stdio" : open);
    if (!writes) return this.handlerRefusal(gproj);
    if (!dir) return undefined;
    this.refuseForbidden(dir, "; wb_launch would copy handler scripts into it. Pass the .gproj of an addon of your own.", true);
    const unsafe = unsafeDestination(dir) ?? sharedExclude(runs, dir);
    if (unsafe) return no(unsafe);
    let exclude: string | undefined;
    try {
      exclude = runs.length && existsSync(dir) ? excludeNeeded(dir)?.place?.exclude : undefined;
    } catch {
    }
    const loaded = runs.length ? this.loadedRefusal(runs, dir, exclude) : undefined;
    return loaded ? no(loaded) : undefined;
  }

  private loadedRefusal(runs: WorkbenchRun[], dir: string, exclude?: string): string | undefined {
    const why = loadedConflict(
      { projectPath: this.config?.projectPath ?? "" },
      runs,
      [dir, join(dir, "Scripts", "WorkbenchGame", HANDLER_FOLDER), ...(exclude ? [exclude] : [])]
    );
    return why?.replace(/\.$/, "");
  }

  private handlerRefusal(gproj: string | null): string | undefined {
    if (this.config?.profile === undefined && !isLiftedLane(this.config)) return undefined;
    let found = "no project was found";
    if (gproj) {
      const f = this.handlerFiles(dirname(gproj));
      const off = [...f.missing, ...f.stale];
      if (f.current.length && !off.length) return undefined;
      found = `${off.length ? `${off.length} handler file(s) are missing or differ (${off.slice(0, 3).join(", ")}${off.length > 3 ? ", ..." : ""})` : "the bundled handler scripts were not found"} in ${f.handlerDir}`;
    }
    return (
      `Not starting Workbench: on this lane wb_launch writes nothing, and ${found}. Install or update the handlers with wb_handlers install ` +
      `from a ${this.config?.profile !== undefined ? "stdio " : ""}W1 session while no other Workbench has that addon open, then call wb_launch again. Nothing was written or started.`
    );
  }

  private async stagger(acquired: number, runs: WorkbenchRun[]): Promise<string> {
    const unread = runs.filter((r) => !Number.isFinite(r.created)).map((r) => r.pid);
    if (unread.length) throw refusal(`Not starting Workbench: the start time of Workbench PID ${unread.join(", ")} could not be read.`);
    const clock = this.launchClock;
    const newest = [...runs].sort((a, b) => b.created - a.created)[0];
    const fixed = acquired + START_GAP_MS;
    const seen = newest ? clock.mono() + Math.min(newest.created + START_GAP_MS - clock.now(), MAX_START_WAIT_MS) : fixed;
    const until = Math.max(fixed, seen);
    while (clock.mono() < until) await clock.sleep(Math.ceil(until - clock.mono()));
    const why = seen > fixed ? `, because Workbench PID ${newest.pid} had started less than ${START_GAP_MS / 1000} s earlier` : "";
    return `Waited ${((until - acquired) / 1000).toFixed(1)} s with the start lock before starting Workbench${why}.`;
  }

  private async launchWorkbench(gprojPath?: string, unattended = false, worldPath?: string, addonsDirs?: string[], waitSeconds?: number, booking?: LaunchGrant): Promise<LaunchResult> {
    let watch: PopupWatch | undefined;
    let guard: ReturnType<typeof untilPopup> | undefined;
    try {
      const result = await this.launchWorkbenchInner(gprojPath, unattended, worldPath, addonsDirs, waitSeconds, booking, (run) => {
        this.handlerGate = undefined;
        this.forgetPending();
        const folder = () => this.runFolder(run, false, true);
        const shared = this.config && !this.config.laneLogs ? sharedLaunchLog(laneWorkbenchLogs(this.config), run.created, run.args) : undefined;
        guard ??= untilPopup(this.config ?? {}, (p) => p.pid === run.pid && p.created === run.created);
        return watch ??= Object.assign(watchLaunch(run, {
          headless: run.headless, workbench: true, desktop: run.desktop,
          log: shared ?? (() => {
            const dir = folder();
            return dir && pinLog(dir, "console", () => folder() === dir);
          }),
        }), { popup: guard.popup });
      });
      await watch?.finish();
      const warning = watch?.warning();
      return warning ? { ...result, note: [result.note, warning].filter(Boolean).join("\n") } : result;
    } catch (e) {
      try { await watch?.finish(); } catch (failure) { e = failure; }
      if (e instanceof LaunchWatchdogError) throw new WorkbenchError(e.message, "LAUNCH_FAILED");
      if (e instanceof WorkbenchError && watch?.warning()) e.message += `\n${watch.warning()}`;
      throw e;
    } finally {
      guard?.stop();
      watch?.stop();
    }
  }

  private async launchWorkbenchInner(gprojPath: string | undefined, unattended: boolean, worldPath: string | undefined, addonsDirs: string[] | undefined, waitSeconds: number | undefined, booking: LaunchGrant | undefined,
    startWatch: (run: { pid: number; created: number; exe: string; args: string[]; desktop?: string; headless: boolean }) => PopupWatch): Promise<LaunchResult> {
    const desktop = process.env.ENFUSION_WORKBENCH_DESKTOP?.trim() || "normal";
    if (desktop !== "normal" && desktop !== "hidden") throw new WorkbenchError("Set ENFUSION_WORKBENCH_DESKTOP to normal or hidden.", "LAUNCH_FAILED");
    const profile = this.config?.profile !== undefined;
    if (profile) {
      const lane = await this.laneState();
      if (lane.answer !== "none" || lane.noneReason !== "no-listener") {
        const cannotShare = () => refusal("This lane does not have a verified answering Workbench for this profile and exact project. Use its owning session or close it by hand before launching.");
        if (lane.answer !== "owned") throw cannotShare();
        const file = pidInstanceFile(WORKBENCH_INSTANCES, lane.pid);
        const record = readInstance(file);
        const project = profileProjectOfCmd(lane.cmd);
        if (record?.profile !== this.config!.profile || record?.created !== lane.created ||
            record?.pid !== lane.pid || record?.port !== this.port || record?.gproj !== resolve(gprojPath!) ||
            !project || resolve(project) !== resolve(gprojPath!) || this.profileRefusal(project)) throw cannotShare();
        const stale = this.handlerRefusal(project);
        if (stale) throw refusal(stale);
        await this.pingRun(lane).catch(() => { throw cannotShare(); });
        const after = await this.laneState();
        if (after.answer !== "owned" || after.pid !== lane.pid || after.created !== lane.created ||
            after.cmd !== lane.cmd || this.profileRefusal(project) || !isDeepStrictEqual(record, readInstance(file))) throw cannotShare();
        return { outcome: "already-running", line: `PID ${lane.pid}, creation time ${lane.created}. No ownership was granted and no launch record was written.`,
          note: addonsDirs?.length ? ADDONS_DIRS_NOT_APPLIED("Workbench is already running") : undefined };
      }
    }
    const answers = async () => {
      if (!isLiftedLane(this.config)) return this.ping();
      const lane = await this.laneState();
      return lane.answer === "owned" && this.pingRun(lane).then(() => true, () => false);
    };
    if (!profile && await answers()) {
      const who = await this.answeringWorkbench(gprojPath);
      if (who.refuse) throw new WorkbenchError(who.refuse, "LAUNCH_FAILED");
      logger.info(`Workbench is already running. ${who.line}`);
      return { outcome: "already-running", line: who.line, note: addonsDirs?.length ? ADDONS_DIRS_NOT_APPLIED("Workbench is already running") : undefined };
    }

    gprojPath = gprojPath ? resolve(gprojPath) : undefined;

    const first = await this.startDecision();

    if (gprojPath && !existsSync(gprojPath)) {
      throw new WorkbenchError(`Not found: ${gprojPath}. Pass the path of an addon's .gproj file.`, "LAUNCH_FAILED");
    }
    const isProtected = !!gprojPath && isProtectedAddon(this.config!, gprojPath);
    if (isProtected && !profile && !isLiftedLane(this.config) && !existsSync(join(dirname(gprojPath!), "Scripts", "WorkbenchGame", HANDLER_FOLDER, "EMCP_WB_Ping.c"))) {
      throw new WorkbenchError(
        `Refused: ${gprojPath} is a protected addon (ENFUSION_PROTECTED_ADDONS) without the MCP handler scripts, and wb_launch never writes into it. ` +
          `Copy the handlers into its Scripts/WorkbenchGame/EnfusionMCP/ by hand with the owner's OK, or pass a test addon's .gproj.`,
        "LAUNCH_FAILED"
      );
    }
    const found = gprojPath || this.findFallbackGproj();
    let resolvedGproj = found ? resolve(found) : null;
    const addonsDir = addonsDirs?.length ? addonsDirs.join(",") : this.config?.addonsDir;
    const effects: string[] = [];
    const invalidLogs = "Not starting Workbench: this lane's separate log folder could not be validated. Check it from a stdio session.";
    const checkLogs = (beforePreflight = false) => {
      if (!this.config?.laneLogs) return;
      const failed = (e: unknown): never => {
        if (!profile) throw refusal(`Not starting Workbench: ${reason(e)}${beforePreflight ? ". Nothing was written or started." : ""}`);
        logger.debug(`Could not validate lane logs: ${reason(e)}`);
        throw refusal(`${invalidLogs}${beforePreflight && !effects.length ? " Nothing was written or started." : ""}`);
      };
      const extra = [...(resolvedGproj ? [dirname(resolvedGproj)] : []), ...(addonsDir ?? "").split(",")];
      try {
        if (profile) return this.laneLogsProbe(this.config, extra, { profile: true }).catch(failed);
        this.laneLogsProbe(this.config, extra);
      } catch (e) { failed(e); }
    };
    if (profile) await checkLogs(true); else checkLogs(true);
    const dup = resolvedGproj ? duplicateAddonError([resolvedGproj], (addonsDir ?? "").split(","), { via: "addonsDirs" }) : null;
    if (dup) throw new WorkbenchError(dup, "LAUNCH_FAILED");
    let args = buildLaunchArgs({ gproj: resolvedGproj, addonsDir, unattended, worldPath });
    if (args.some((arg) => /^-emcpRun(?:=|$)/i.test(arg))) throw refusal("Not starting Workbench: -emcpRun is reserved for wb_launch.");
    const freeGb = this.freeMemory() / 2 ** 30;
    if (!(freeGb >= MIN_FREE_GB)) {
      throw new WorkbenchError(
        `Refused: ${freeGb.toFixed(1)} GB of memory free, under the ${MIN_FREE_GB} GB a GUI Workbench needs (it used up to about 9 GB on the PC this was measured on). ` +
          `Nothing was written or started. Close other programs and call wb_launch again.`,
        "LAUNCH_FAILED"
      );
    }
    if (checkable(this.preflightProbe, this.host) && (await this.steamRunning().catch(() => true)) === false) {
      throw new WorkbenchError(
        "Refused: Steam is not running in this Windows session. Without it Workbench stops at the dialog \"Could not initialize Steam platform.\" and never opens its NET API. " +
          "Nothing was written or started.",
        "LAUNCH_FAILED"
      );
    }
    const lowMemory = freeGb < WARN_FREE_GB
      ? `**Warning:** ${freeGb.toFixed(1)} GB of memory free; a GUI Workbench used up to about 9 GB on the PC this was measured on. It may run slowly, hang or crash.`
      : undefined;
    const lifted = isLiftedLane(this.config);
    const writes = !isProtected && !profile && !lifted;
    const beside = this.addonRefusal(first.runs, resolvedGproj, writes);
    if (beside) throw refusal(beside);

    let lock: StartHolder | "busy";
    try {
      lock = await this.startLock();
    } catch (e) {
      throw refusal(`Not starting Workbench: the start lock could not be taken (${reason(e)}). Nothing was written or started.`);
    }
    if (lock === "busy") {
      throw refusal("Not starting Workbench: another wb_launch is starting a Workbench. Nothing was written or started. Call wb_launch again once it is up.");
    }

    let standalone: string | undefined;
    let preNotes: string[] = [];
    let gitNote: string | undefined;
    let swept: string | undefined;
    let waited: string;
    let report: SpawnReport;
    let watch: PopupWatch | undefined;
    const guarded = <T>(wait: Promise<T>) => watch ? watch.race(wait) : wait;
    let selected: ProcessIdentity | undefined;
    let launchedAt: number;
    let logsDir: string | undefined;
    let exe = first.exe;
    let recorded = false;
    let expectedRecord: Instance | undefined;
    const recordStillMatches = (pid: number) => {
      const launch = readLaunchRecord(pidInstanceFile(WORKBENCH_INSTANCES, pid), pid);
      return launch.kind === "record" && isDeepStrictEqual(expectedRecord, launch.record);
    };
    let notOwned: string | undefined;
    let outside: string | undefined;
    let noWatch: string | undefined;
    let evidence: EvidenceHold | undefined;
    try {
      const acquired = this.launchClock.mono();
      waited = await this.stagger(acquired, await this.readRuns());

      const again = await this.startDecision();
      const besideNow = this.addonRefusal(again.runs, resolvedGproj, writes);
      if (besideNow) throw refusal(besideNow);
      if (profile) await checkLogs(true); else checkLogs(true);

      let cwd = again.cwd;
      exe = again.exe;
      try {
        const pre = await preflight(this.preflightInput());
        preNotes = pre.notes;
        effects.push(...(pre.effects ?? []));
        if (pre.refuse) throw Object.assign(new WorkbenchError(pre.refuse, "LAUNCH_FAILED"), { verbatim: true });

        await this.requireFreePort();
        const others = await this.readRuns().catch((e: unknown) => {
          if (!profile || !effects.length) throw e;
          throw refusal("Not starting Workbench: the Workbench process list could not be rechecked. Check the lane from a stdio session.");
        });
        if (profile) await checkLogs(); else checkLogs();
        const besideWrite = this.addonRefusal(others, resolvedGproj, writes);
        if (besideWrite) throw refusal(profile && effects.length
          ? "Not starting Workbench: the addon could not be rechecked. Check it from a stdio session."
          : besideWrite);
        if (profile) {
          try { this.refuseForbidden(dirname(resolvedGproj!), "; wb_launch does not open it."); }
          catch (e) {
            if (!effects.length) throw e;
            throw refusal("Not starting Workbench: the addon could not be rechecked. Check it from a stdio session.");
          }
        } else if (lifted) {
        } else if (resolvedGproj && !isProtected) {
          standalone = this.standaloneNote(dirname(resolvedGproj));
          gitNote = await this.installHandlerScripts(dirname(resolvedGproj), effects);
        } else if (!resolvedGproj) {
          gitNote = await this.installHandlerScripts(undefined, effects);
          const fallbackBase = this.config?.projectPath;
          if (fallbackBase) {
            const standaloneGproj = join(fallbackBase, HANDLER_FOLDER, `${HANDLER_FOLDER}.gproj`);
            if (existsSync(standaloneGproj)) {
              resolvedGproj = standaloneGproj;
              args = buildLaunchArgs({ gproj: resolvedGproj, addonsDir, unattended });
            }
          }
        }
        if (!lifted && !profile) {
          swept = await sweepForStart(this.config!);
          effects.push("the crash log sweep ran");
        }

        evidence = await this.launchEvidence(exe);

        for (let round = 0; ; round++) {
          const now = await this.startDecision().catch((e: unknown) => {
            if (!profile || !effects.length) throw e;
            if (reason(e) === "The lane's NET API port could not be verified free. Check the lane in stdio before trying again.") throw e;
            throw refusal("Not starting Workbench: this lane's readiness could not be rechecked. Check it from a stdio session.");
          });
          if (now.exe !== exe || now.id !== first.id) throw refusal("Not starting Workbench: this lane's Workbench exe changed during the launch.");
          cwd = now.cwd;
          await this.requireFreePort();
          if (!lock.alive()) throw refusal("Not starting Workbench: the start lock was lost during the launch.");
          if (!now.runs.some((r) => !(r.created + START_GAP_MS <= this.launchClock.now()))) break;
          if (round >= 3) throw refusal("Not starting Workbench: other Workbench starts keep landing. Call wb_launch again.");
          waited = await this.stagger(acquired, now.runs);
        }
        const staleNow = this.handlerRefusal(resolvedGproj);
        if (staleNow) throw refusal(profile && effects.length ? "Not starting Workbench: the addon's MCP handlers could not be rechecked. Check them from a stdio session." : staleNow);
        if (profile) await checkLogs(); else checkLogs();
        launchedAt = Date.now();
        if (this.config?.laneLogs) {
          logsDir = join(this.config.laneLogs.root, `logs_${stamp(launchedAt)}`);
          if (profile) {
            let collision: boolean;
            try { collision = !!lstatSync(logsDir, { throwIfNoEntry: false }); }
            catch (e) {
              logger.debug(`Could not check the lane log folder: ${reason(e)}`);
              throw refusal(invalidLogs);
            }
            if (collision) throw refusal("Not starting Workbench: a log folder for this second already exists; launch again.");
          } else {
            try {
              lstatSync(logsDir);
              throw refusal(`${logsDir}: a log folder for this second already exists; launch again`);
            } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
          }
          args = buildLaunchArgs({ gproj: resolvedGproj, addonsDir, unattended, worldPath, logsDir });
        }
      } catch (e) {
        if ((e as { verbatim?: boolean }).verbatim && !effects.length) throw e;
        const done = effects.length ? effects.join("; ") : "nothing";
        throw Object.assign(
          new WorkbenchError(
            [reason(e), `Done before this refusal: ${done}. No Workbench was started.`, standalone].filter(Boolean).join("\n\n"),
            "LAUNCH_FAILED",
            (e as WorkbenchError).dialogs
          ),
          { verbatim: (e as { verbatim?: boolean }).verbatim }
        );
      }

      const moved = profile && this.profileRefusal(resolvedGproj ?? undefined);
      if (moved) throw refusal(effects.length
        ? `Not starting Workbench: the project no longer passes this profile's launch checks.\n\nDone before this refusal: ${effects.join("; ")}. No Workbench was started.`
        : moved);
      logger.info(`Launching Workbench: ${exe}${args.length ? ` ${args.join(" ")}` : ""} (cwd: ${cwd})`);
      const runNonce = lifted ? randomBytes(16).toString("hex") : undefined;
      if (runNonce) args.push("-emcpRun", runNonce);
      this.lastRecorded = undefined;
      const headless = args.some(a => /^-(?:wbSilent|exitAfterInit|validate|buildData|packAddon)(?:=|$)/i.test(a));
      report = await lock.spawn({ exe, id: first.id, args, cwd, ...(desktop === "hidden" && { hidden: true as const }) }, (run) => {
        watch = startWatch({ ...run, exe: first.image ?? exe, args, headless });
        return watch.failed;
      });
      if (report.kind === "desktop-error") {
        if (!watch && validCreation(report.created)) watch = startWatch({ pid: report.pid, created: report.created, exe: first.image ?? exe, args, headless });
        const ended = await watch?.desktopError();
        throw new WorkbenchError([`Workbench ${ended ? "started, then ended" : "started; cleanup unresolved"}: could not verify its private desktop (PID ${report.pid}, creation time ${report.created ?? "unknown"}).`, ...(profile ? preNotes : [])].join("\n\n"), "LAUNCH_FAILED");
      }
      if (report.kind === "spawned") {
        const { pid } = report;
        const image = report.image ?? first.image ?? first.exe;
        const created = createdOf({ pid, ppid: 0, cmd: "", created: report.created ?? NaN }, pid);
        const verified = validCreation(created) && created >= launchedAt - 1000;
        if (verified && !watch) watch = startWatch({ pid, created, exe: image, args, desktop: report.desktop, headless });
        if (verified && fullImage(image)) selected = { pid, created, exe: image };
        if (verified) {
          try {
            const proof = await evidence?.confirm(pid, created);
            const ownerCreated = ownCreated();
            const record: Instance = {
              kind: "workbench", name: resolvedGproj ?? "workbench", pid,
              ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: launchedAt, exe: image,
              port: this.port, gproj: resolvedGproj ?? undefined, created, ownerCreated, profile: this.config?.profile, lane: this.config?.lane,
              ...(runNonce && { runNonce }),
              ...proof,
              ...(logsDir && { logsDir }),
              ...(profile && (booking ?? { grantHash: "none" })),
              ...(desktop === "normal" ? { desktop: "Default" } : report.desktop && { desktop: report.desktop }),
            };
            const file = pidInstanceFile(WORKBENCH_INSTANCES, pid);
            await writeInstance(file, record);
            recorded = ownerCreated !== undefined;
            if (profile || lifted) {
              expectedRecord = JSON.parse(JSON.stringify(record)) as Instance;
              recorded = recorded && recordStillMatches(pid);
            }
            if (recorded) this.lastRecorded = { pid, created };
          } catch (e) {
            logger.warn(`Could not record Workbench PID ${pid}: ${e}`);
          }
        }
        if (!recorded) {
          notOwned =
            `Ownership of Workbench PID ${pid} could not be recorded${report.created === undefined ? " (its creation time could not be read)" : ""}, ` +
            "so wb_close and the other tools that act on a Workbench will refuse it.";
          logger.warn(notOwned);
        }
        await watch?.check();
        if (laneActingRefusal(this.config)) {
          noWatch = "No watcher is started on this lane.";
        } else if (!profile && !verified) {
          noWatch = `No watcher is started: the creation time of Workbench PID ${pid} could not be verified.`;
        } else if (!profile && !selected) {
          noWatch = `No watcher is started: the full image of Workbench PID ${pid} could not be verified.`;
        } else if (!profile && selected) {
          try {
            await startWatcher({ pid: selected.pid, startTime: selected.created, exe: selected.exe, owned: recorded, ...watcherBase(this.config!), host: this.host, port: this.port });
          } catch (e) {
            logger.warn(`Could not start the watchdog for Workbench PID ${pid}: ${e}`);
          }
        }
        const runs = () => this.runs().catch((): WorkbenchRun[] => []);
        const near = profile ? [] : (await (watch ? watch.race(runs()) : runs())).filter(
          (r) => r.pid !== pid && Math.abs(r.created - (report as { created?: number }).created!) < START_GAP_MS
        );
        if (near.length) {
          outside = `**Warning:** Workbench PID ${near.map((r) => r.pid).join(", ")} was created within ${START_GAP_MS / 1000} s of this one, by a start outside the start lock; the two may share a log folder.`;
        }
      }
    } finally {
      evidence?.close();
      lock.close();
    }

    const notes = [waited, gitNote, swept, standalone, lowMemory, noWatch, outside];
    if (report.kind === "failed") {
      throw refusal([`Workbench did not start: ${report.why}.`, `Done before this: ${effects.join("; ") || "nothing"}.`, gitNote, standalone, ...preNotes].filter(Boolean).join("\n\n"));
    }
    if (report.kind === "unknown") {
      return {
        outcome: "spawn-unknown",
        note: [
          "The start lock holder took the start request and ended without saying what it did, so a Workbench may have started. Nothing was recorded and it is not retried. " +
            (profile ? "Check what is running from a stdio session before calling wb_launch again."
              : "Check the process list (or wb_diagnose) before calling wb_launch again."),
          ...notes, ...preNotes,
        ].filter(Boolean).join("\n\n"),
      };
    }

    const pid = report.pid;
    const spawned = recorded ? report.created : undefined;
    const profilePid = `PID ${pid}${report.created === undefined ? "" : `, creation time ${report.created}`}`;
    const profileOutcome = (line: string) => [line, ...preNotes].join("\n\n");
    const unproven = (why: string): LaunchResult => ({
      outcome: "identity-unproven", note: profileOutcome(`${profilePid}. ${why} The run is not reported as owned. Nothing was closed.`),
    });
    if (profile && (spawned === undefined || !selected)) return unproven("The process creation time, image or launch record could not be verified.");
    const failed = (msg: string, last?: string) => [msg, ...notes, notOwned, ...preNotes, last].filter(Boolean).join("\n\n");
    const observe = async () => {
      const row = await this.launchIdentity(pid);
      return selected ? processVerdict(selected, row) : row.state === "absent" ? "absent" : "unknown";
    };
    let observed: Awaited<ReturnType<typeof observe>> = "unknown";

    const timeoutMs = waitSeconds ? waitSeconds * 1000 : worldPath ? WORLD_LAUNCH_TIMEOUT_MS : LAUNCH_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let lastErrorCode: WorkbenchError["code"] | undefined;
    let seenListening = false;
    let heldAs: string | undefined;
    let unread: string | undefined;
    let recordUnreadable = false;
    let stoppedEarly = false;
    while (Date.now() < deadline) {
      stoppedEarly = !!watch?.popup() || Date.now() - (watch?.scriptsFailedAt() ?? Infinity) > SCRIPTS_FAILED_WAIT_MS;
      if (stoppedEarly) break;
      observed = await guarded(observe());
      if (observed === "absent" || observed === "replaced") break;
      if (spawned !== undefined && selected) {
        const launch = readLaunchRecord(pidInstanceFile(WORKBENCH_INSTANCES, pid), pid);
        recordUnreadable = launch.kind === "unreadable";
        if (recordUnreadable) {
          await sleep(LAUNCH_POLL_INTERVAL_MS);
          continue;
        }
        if (profile) {
          if (launch.kind !== "record" || !isDeepStrictEqual(expectedRecord, launch.record)) {
            return unproven("The launch record no longer matches the spawned run.");
          }
        } else if (launch.kind !== "record") {
          throw notReady(failed(`The launch record for Workbench PID ${pid} is ${launch.kind}. It was not reported ready and nothing was closed.`));
        } else if (launch.record.created !== spawned || !sameProcessImage(launch.record.exe, selected.exe) || launch.record.ownerPid !== OWNER.pid ||
            launch.record.ownerCreated !== ownCreated() || launch.record.port !== this.port || launch.record.profile !== this.config?.profile || launch.record.lane !== this.lane) {
          throw notReady(failed(`The launch record does not match Workbench PID ${pid}. It was not reported ready and nothing was closed.`));
        }
      }
      const holder: LaneProcess | undefined = await guarded(this.laneState().then(
        (r) => ((unread = undefined), r),
        (e) => ((unread = reason(e)), undefined)
      ));
      seenListening ||= holder?.answer === "owned" || holder?.answer === "foreign" || (holder?.answer === "ambiguous" && !!holder.pids);
      if (spawned !== undefined && selected && holder?.answer === "owned" && holder.pid === pid && holder.created === spawned && sameProcessImage(holder.exe, selected.exe)) {
        heldAs = undefined;
        if (observed === "live") try {
          await guarded(this.pingRun({ pid, created: spawned }));
          await watch?.finish();
          if (profile) {
            if (!lifted && !recordStillMatches(pid)) return unproven("The launch record no longer matches the spawned run.");
            if (!laneActingRefusal(this.config)) {
              try {
                await startWatcher({ pid: selected.pid, startTime: selected.created, exe: selected.exe, owned: true, ...watcherBase(this.config!), host: this.host, port: this.port });
              } catch (e) {
                logger.warn(`Could not start the watchdog for Workbench PID ${pid}: ${e}`);
              }
            }
          }
          if (lifted) {
            if (!expectedRecord || !recordStillMatches(pid)) return unproven("The launch record no longer matches the spawned run.");
            this.launchBinding = Object.freeze(expectedRecord);
            this.replacedBinding = undefined;
          }
          this._state.connected = true;
          this._state.lastUpdated = Date.now();
          logger.info("Workbench NET API is responding.");
          return { outcome: "launched", ...(resolvedGproj && { gproj: resolvedGproj }), ...(addonsDirs?.length && { addonsDirs }), ...(profile && { run: { pid, created: spawned } }), ...(isProtected && { protected: true }), note: [...notes, ...preNotes].filter(Boolean).join("\n\n") || undefined };
        } catch (err) {
          if (err instanceof LaunchWatchdogError) throw err;
          if (profile && (err as { notBound?: boolean }).notBound) return unproven("Readiness and ownership of the responding peer were not established.");
          if ((err as { notBound?: boolean }).notBound) heldAs = reason(err);
          else if (err instanceof WorkbenchError) lastErrorCode = err.code;
          logger.debug(`Workbench poll: ${reason(err)}`);
        }
      } else if (holder?.answer === "none") {
        if (holder.noneReason === "no-listener") lastErrorCode = "CONNECTION_REFUSED";
      } else if (holder) {
        if (profile) return unproven("Readiness and ownership of the responding peer were not established.");
        heldAs = answerText(holder);
        const another = (holder.answer === "owned" || holder.answer === "foreign") && holder.pid !== pid;
        if (spawned === undefined || another) {
          throw notReady(
            failed(
              `Port ${this.port} is held, but not by an owned Workbench of this launch (PID ${pid}): this lane's Workbench is ${heldAs}. ` +
                `It is not reported ready and nothing was closed; PID ${pid} is left running.`
            )
          );
        }
      }
      await guarded(sleep(LAUNCH_POLL_INTERVAL_MS));
    }
    if (observed !== "absent" && observed !== "replaced") observed = await guarded(observe());
    await watch?.finish();
    if (profile) {
      if (!recordStillMatches(pid)) return unproven("The launch record no longer matches the spawned run.");
      if (observed === "absent" || observed === "replaced") return { outcome: "exited-before-answering", note: profileOutcome(`${profilePid}. The spawned Workbench exited before a bound NET API answer.`) };
      if (observed !== "live") return unproven("The final process identity could not be verified. Exit is not confirmed.");
      return { outcome: "not-ready", note: profileOutcome(`${profilePid}. No bound NET API answer was received in time.`) };
    }

    if (observed === "unknown" || observed === "image-mismatch") {
      throw notReady(failed(`The final identity of Workbench PID ${pid} could not be confirmed (${observed === "image-mismatch" ? "image mismatch" : "unreadable process evidence"}). Its exit is not confirmed; no close was requested by the launch poll.`));
    }
    const alive = observed === "live";
    if (alive && recordUnreadable) {
      throw notReady(failed(`The launch record for Workbench PID ${pid} could not be read. It was not reported ready and nothing was closed.`));
    }
    if (alive && heldAs !== undefined) {
      throw notReady(failed(`Port ${this.port} was held, but never confirmed as the Workbench this launch started (PID ${pid}): ${heldAs.startsWith("the ping") ? heldAs : `this lane's Workbench is ${heldAs}`}. It was left running.`));
    }
    if (alive && unread !== undefined) {
      throw notReady(failed(`The final status of Workbench PID ${pid} could not be read (${unread}). It was left running.`));
    }
    const seconds = Math.round(alive && !stoppedEarly ? timeoutMs / 1000 : (Date.now() - launchedAt) / 1000);
    const log = this.launchLog(pid, spawned, launchedAt, watch?.logFile());
    const netApiProblem =
      alive && !seenListening && checkable(this.preflightProbe, this.host) ? (await checkNetApi(this.config!, this.port, this.preflightProbe)).problem : undefined;
    const why = classifyNoAnswer({ alive, lastCode: lastErrorCode, seenListening, netApiProblem, lines: log.lines });
    const held = why.cause === "still loading" && spawned !== undefined ? await this.blockingDialog(false, { pid, created: spawned, owned: true }) : undefined;
    const said = noAnswerText(why, { pid, seconds, logsRoot: log.logsRoot, netApiProblem, worldPath: !!worldPath, crash: "crash" in log ? log.crash : undefined });
    const errors = why.error?.module ? parseScriptIssues(log.lines.join("\n"), null).slice(0, 15).map((e) => `- ${e.file}:${e.line}: ${e.message}`) : [];
    const text = held ? `${said.replace("**No answer: still loading.**", "**No answer: a dialog is open.**")}\n${held.text}` : [said, ...(errors.length ? ["Script errors:", ...errors] : [])].join("\n");
    if (alive && spawned === undefined) throw notReady(failed(text, log.tail));
    throw Object.assign(new WorkbenchError(failed(text, log.tail), "LAUNCH_FAILED"), { verbatim: true });
  }

  private findFallbackGproj(): string | null {
    const findGprojInDir = (dir: string): string | null => {
      try {
        for (const f of readdirSync(dir, { withFileTypes: true })) {
          if (!f.isDirectory() && f.name.endsWith(".gproj")) {
            const g = join(dir, f.name);
            return isProtectedAddon(this.config!, g) || forbiddenRoot(this.config!, dir) ? null : g;
          }
        }
      } catch {}
      return null;
    };

    try {
      const addonsDir = this.config?.projectPath;
      if (!addonsDir || !existsSync(addonsDir)) return null;

      const preferred = this.config?.defaultMod;
      if (preferred) {
        const gprojPath = findGprojInDir(join(addonsDir, preferred));
        if (gprojPath) {
          logger.info(`Using defaultMod gproj to skip launcher: ${gprojPath}`);
          return gprojPath;
        }
      }

      for (const entry of readdirSync(addonsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const gprojPath = findGprojInDir(join(addonsDir, entry.name));
        if (gprojPath) {
          logger.info(`Using fallback gproj to skip launcher: ${gprojPath}`);
          return gprojPath;
        }
      }
    } catch {}
    return null;
  }

  private findGameDir(): string | null {
    const envGamePath = process.env.ENFUSION_GAME_PATH;
    if (envGamePath && existsSync(join(envGamePath, "addons"))) {
      logger.info(`Using game directory from ENFUSION_GAME_PATH: ${envGamePath}`);
      return envGamePath;
    }

    if (!this.config) return null;
    const toolsDir = this.config.workbenchPath;
    const candidates = [
      resolve(toolsDir, "..", "Arma Reforger"),
      resolve(toolsDir, "..", "ArmaReforger"),
      resolve(toolsDir, "..", "..", "Arma Reforger"),
      resolve(toolsDir, "..", "..", "ArmaReforger"),
    ];
    for (const candidate of candidates) {
      if (existsSync(join(candidate, "addons"))) {
        logger.info(`Using game directory as CWD: ${candidate}`);
        return candidate;
      }
    }
    logger.warn("Could not find Arma Reforger game directory. Workbench may fail to resolve base game addon.");
    return null;
  }

  private async installHandlerScripts(modDir?: string, effects: string[] = []): Promise<string | undefined> {
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const bundledDir = join(packageRoot, "mod", "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    if (!existsSync(bundledDir)) {
      logger.warn("Bundled handler scripts not found in package.");
      return;
    }

    const fallbackBase = this.config?.projectPath;
    if (!modDir && !fallbackBase) {
      logger.warn("No modDir or projectPath configured: cannot install handler scripts.");
      return;
    }
    const isFallback = !modDir;
    const targetBase = modDir || join(fallbackBase!, HANDLER_FOLDER);
    const targetScriptsDir = join(targetBase, "Scripts", "WorkbenchGame", HANDLER_FOLDER);
    this.refuseForbidden(targetBase, "; wb_launch would copy handler scripts into it. Pass the .gproj of an addon of your own.", true);
    const prot = isFallback ? this.protectingAddon(targetBase) : null;
    if (prot) {
      throw new WorkbenchError(`Refused: ${targetBase} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS). Nothing was written.`, "LAUNCH_FAILED");
    }

    const git = existsSync(targetBase) ? excludeNeeded(targetBase) : undefined;
    const before = this.handlerFiles(targetBase);
    if (!git?.place && !before.missing.length && !before.stale.length) return git?.note;

    const pre = await preflightInstall(targetBase, () => git);
    const gprojPath = join(targetBase, `${HANDLER_FOLDER}.gproj`);
    const gprojStat = isFallback ? lstatSync(gprojPath, { throwIfNoEntry: false }) : undefined;
    if (gprojStat && !gprojStat.isFile()) throw new WorkbenchError(`Refused: ${gprojPath} is a link or not a regular file. Nothing was written.`, "LAUNCH_FAILED");

    this.refuseForbiddenExclude(pre.exclude?.exclude);
    const gitNote = pre.exclude ? await writeExclude(targetBase, pre.exclude, effects) : git?.note;

    const { missing, stale, current } = pre.found;
    const files = [...missing, ...stale];
    if (!files.length) return gitNote;

    logger.info(`Installing handler scripts to ${targetScriptsDir}`);
    const gproj =
      isFallback && !gprojStat ? { name: `${HANDLER_FOLDER}.gproj`, content: generateGproj({ name: HANDLER_FOLDER, title: "EnfusionMCP Handlers" }) } : undefined;
    await this.putHandlers(targetBase, pre, { undo: true, gproj });

    logger.info(`Installed ${files.length} handler scripts.`);
    effects.push(`handler scripts were written to ${targetScriptsDir}`);
    const refreshed =
      current.length + stale.length > 0
        ? `Handler scripts in ${targetScriptsDir} refreshed from this MCP version: ` +
          [stale.length ? `replaced ${stale.join(", ")}` : "", missing.length ? `added ${missing.join(", ")}` : ""].filter(Boolean).join("; ") + "."
        : undefined;
    return [gitNote, refreshed].filter(Boolean).join("\n\n") || undefined;
  }

  private async servedBy(socket: Socket): Promise<SilentPeer | undefined> {
    if (!socket.remotePort || !socket.localPort) return undefined;
    const pid = await connectionPid(
      { address: socket.remoteAddress!, port: socket.remotePort, peerAddress: socket.localAddress!, peerPort: socket.localPort },
      this.ownerProbe.connection
    );
    if (typeof pid !== "number") return undefined;
    return { pid, created: createdOf(await this.ownerProbe.proc(pid), pid) };
  }

  async rawCall<T = Record<string, unknown>>(
    apiFunc: string,
    params: Record<string, unknown> = {},
    options: WorkbenchCallOptions = {}
  ): Promise<T> {
    const handler = apiFunc.startsWith("EMCP_WB_");
    const gated = handler ? await this.heldGate() : undefined;
    if (gated) throw new WorkbenchError(gated, "HANDLERS_ABSENT");
    const abort = options.abort ?? { aborted: false, written: false };
    const bound = this.gates.get(options);
    const served = bound?.to ?? bound?.served ?? options.to ?? pinnedBy(this);
    const sent = this.sendRaw<T>(apiFunc, params, options, abort).catch(async (e: unknown) => {
      if (handler && isUndefinedHandler(e)) await this.shutGate(`it answered "Undefined API func" for ${apiFunc}`, served?.pid);
      throw e;
    });
    void sent.then(() => this.forgetDialog(), (e: unknown) => {
      if (e instanceof WorkbenchError && e.code === "API_ERROR") this.forgetDialog();
    });
    try {
      const result = await this.raceDialog(sent, apiFunc, abort, served);
      this.noteAnswered(served?.pid);
      return result;
    } catch (e) {
      if (e instanceof WorkbenchError && e.code === "TIMEOUT" && abort.written) this.notePending(apiFunc, params, (e.peer ?? served)?.pid, true);
      throw e;
    }
  }

  async blockingDialog(refused = false, served?: { pid: number; created: number; owned?: boolean }): Promise<{ text: string; dialogs: DialogProbe[] } | undefined> {
    const profiled = this.config?.profile !== undefined && served && LOCAL_HOSTS.includes(this.host.toLowerCase()) && this.ownerProbe.platform === "win32";
    if ((this.localGate() !== undefined && !profiled) || (refused && !this.lastRecorded)) return undefined;
    try {
      const known = served && (profiled || served.owned);
      const own: { run?: { pid: number; created: number }; listed?: number; unread?: true } = known ? { run: served } : refused ? {} : await this.ownRun();
      let run = own.run;
      const last = this.lastRecorded;
      if (!run && !own.listed && !own.unread && last) {
        const row = await (this.ownerProbe.proc ?? processInfoAsync)(last.pid);
        if (row && createdOf(row, last.pid) === last.created) run = last;
      }
      if (!run || (served && (served.pid !== run.pid || served.created !== run.created))) return undefined;
      if (known && createdOf(await (this.ownerProbe.proc ?? processInfoAsync)(served.pid) ?? undefined, served.pid) !== served.created) return undefined;
      const answers = this.answers;
      const r = await this.dialogReport([run.pid]);
      if (answers !== this.answers) return undefined;
      const open = (r.dialogs ?? []).flatMap((p) => ("dialogs" in p ? p.dialogs : []));
      const since = this.dialogsSince(run, open, !!r.dialogs?.every((p) => "dialogs" in p && !p.unread));
      if (!r.dialogs || !open.length) return undefined;
      this.lastDialog = { text: r.text, at: Date.now() };
      if (!refused && Date.now() - since < WATCHER_ANSWER_MS && this.watcherAnswers(run, open)) return undefined;
      return { text: r.text, dialogs: r.dialogs };
    } catch {
      return undefined;
    }
  }

  watcherAnswers: (run: { pid: number; created: number }, dialogs: WinInfo[]) => boolean = watcherAnswers;

  private dialogsSince(run: { pid: number; created: number }, open: WinInfo[], complete: boolean): number {
    if (complete && !open.length) this.lastDialog = undefined;
    const of = `${run.pid}:${run.created}:`;
    const keys = open.map((w) => of + w.hwnd);
    if (complete) for (const key of this.dialogSeen.keys()) if (key.startsWith(of) && !keys.includes(key)) this.dialogSeen.delete(key);
    for (const key of keys) if (!this.dialogSeen.has(key)) this.dialogSeen.set(key, Date.now());
    return Math.min(...keys.map((key) => this.dialogSeen.get(key)!));
  }

  get recentDialog(): string | undefined {
    return this.lastDialog && Date.now() - this.lastDialog.at <= 10_000 ? this.lastDialog.text : undefined;
  }

  private raceDialog<T>(sent: Promise<T>, apiFunc: string, abort: { aborted: boolean; written: boolean }, served: { pid: number; created: number; owned?: boolean } | undefined): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const early = new Promise<never>((_, reject) => {
      const check = () => void this.blockingDialog(false, served).then((d) => {
        if (settled) return;
        if (!d) return void (timer = setTimeout(check, DIALOG_CHECK_MS));
        abort.aborted = true;
        const error = new WorkbenchError(`Workbench call "${apiFunc}" was not answered: a dialog blocks Workbench.` +
          `${abort.written ? "" : " Nothing was sent."}\n${d.text}`, "TIMEOUT", d.dialogs);
        error.maybeSent = abort.written;
        reject(error);
      });
      timer = setTimeout(check, DIALOG_CHECK_MS);
    });
    return Promise.race([sent, early]).finally(() => {
      settled = true;
      clearTimeout(timer);
    });
  }

  pendingNote(): string {
    const notes = this.pending.map((p) => {
      const when = new Date(p.at).toLocaleTimeString("en-GB");
      return p.answered
        ? `${p.what} timed out at ${when}; Workbench has answered another call since, so it is no longer blocked. Whether it ran is unknown: check the state before repeating it.`
        : `${p.what} timed out at ${when} and is still pending: it may run once Workbench answers. Check the state before repeating it.`;
    });
    this.pending = this.pending.filter((p) => !p.answered);
    return notes.join(" ");
  }

  async builtinStatus(): Promise<{ compiled?: boolean; worldEditor?: boolean }> {
    const flag = (v: unknown) => (typeof v === "boolean" ? v : undefined);
    const wb = await this.call<{ ScriptsCompiled?: unknown }>("IsWorkbenchRunning", {}, { timeout: 3000 });
    let compiled = flag(wb?.ScriptsCompiled);
    if (compiled === true) this.handlerGate = undefined;
    if (compiled === false) await this.shutGate("scripts did not compile");
    const we = await this.call<{ IsRunning?: unknown }>("IsWorldEditorRunning", {}, { timeout: 3000 }).catch((e) => {
      if (e instanceof WorkbenchError && e.message === WORLD_STALE) return undefined;
      if (compiled === undefined || namesDialog(e) || (e instanceof WorkbenchError && e.code === "CONNECTION_REFUSED")) throw e;
      return undefined;
    });
    if (compiled !== false && (we as { ScriptsCompiled?: unknown } | undefined)?.ScriptsCompiled === false) {
      compiled = false;
      await this.shutGate("scripts did not compile");
    }
    if (compiled === false) {
      let errors = "";
      try {
        const v = await this.call<{ Errors?: { error?: string; file?: string; line?: number }[] }>("ValidateScripts", { Configuration: "WORKBENCH" }, { timeout: 60_000 });
        errors = (Array.isArray(v?.Errors) ? v.Errors : []).slice(0, 3).map((e) => `${e.file}:${e.line} ${e.error}`).join("; ");
      } catch (e) {
        if (namesDialog(e)) throw e;
      }
      if (errors) await this.shutGate(`scripts did not compile (${errors})`);
    }
    return { ...(compiled !== undefined && { compiled }), ...(flag(we?.IsRunning) !== undefined && { worldEditor: flag(we?.IsRunning) }) };
  }

  private async shutGate(why: string, pid?: number): Promise<void> {
    const gate: { why: string; pid?: number } = (this.handlerGate = { why: handlersNotLoaded(this.port, why), pid });
    try {
      if (pid === undefined && this.localGate() === undefined) gate.pid = portOwner(await this.worldProbe.netstat(), this.port);
    } catch { }
  }

  private async heldGate(): Promise<string | undefined> {
    const gate = this.handlerGate;
    if (gate?.pid !== undefined) {
      const out = await this.worldProbe.netstat().catch(() => "");
      const now = out && portOwner(out, this.port);
      gate.away = !!now && now !== gate.pid;
    }
    return this.handlersHeld;
  }

  private notePending(apiFunc: string, params: Record<string, unknown>, pid: number | undefined, timedOut: boolean): void {
    if (isRead(apiFunc, params) || apiFunc.startsWith("EMCP_Mark_") || (apiFunc === "EMCP_WB_Exit" && !timedOut) || apiFunc === "LocatePrefabsFromPath" ||
        (apiFunc === "EMCP_WB_Prefabs" && ["listArrayItems", "resolvePrefabFile"].includes(String(params.action))) ||
        (apiFunc === "EMCP_WB_TextureImport" && params.action === "read") || apiFunc === "EMCP_WB_RuntimeInspect" ||
        (apiFunc === "EMCP_WB_DiagMenu" && params.action === "get")) return;
    this.pending.push({ what: `${apiFunc}${typeof params.action === "string" ? ` ${params.action}` : ""}`, at: Date.now(), pid });
  }

  private forgetDialog(): void {
    this.answers++;
    this.lastDialog = undefined;
  }

  private noteAnswered(pid: number | undefined): void {
    this.forgetDialog();
    for (const p of this.pending) if (p.pid === undefined || pid === undefined || p.pid === pid) p.answered = true;
  }

  forgetPending(pid?: number): void {
    this.pending = pid === undefined ? [] : this.pending.filter((p) => p.pid !== pid);
  }

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  get handlersHeld(): string | undefined {
    return this.handlerGate?.away ? undefined : this.handlerGate?.why;
  }

  private async sendRaw<T = Record<string, unknown>>(
    apiFunc: string,
    params: Record<string, unknown> = {},
    options: WorkbenchCallOptions = {},
    abort?: { aborted: boolean; written: boolean }
  ): Promise<T> {
    const passed = this.handlerGate;
    const explicit = this.gates.get(options);
    const slot = explicit && !explicit.to ? undefined : invocations.getStore()?.get(this);
    if (apiFunc === COA_API && (!slot?.peer || !coaRequest(apiFunc, params))) {
      throw new WorkbenchError("Coalition preview requires an issued pin and a supported read. Nothing was sent.", "REFUSED");
    }
    const held = netRefusal(this.config, apiFunc, params);
    const acting = held !== undefined;
    let evidence = UNKNOWN_HANDLERS;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    const guarded = slot?.peer || (explicit?.to && pinOfPeer(explicit.to)) || (options.to && pinOfPeer(options.to));
    if (!guarded && held) throw new WorkbenchError(held, "REFUSED");
    const diagnosed = !options.noDiagnose && (this.diagnosed.has(options) || options.diagnose === true);
    const quiet = options.noWatch || this.config?.profile !== undefined;
    if (this.config?.autoWatch === true && !quiet && Date.now() >= this.watchQuietUntil) void this.runWatchCheck();
    if (guarded) {
      const refuse = (why: string): never => {
        const text = this.pinRefusalText(why, slot);
        if (slot) slot.refused = text;
        throw Object.assign(new WorkbenchError(text, "REFUSED"), options.to && { boundRefused: true });
      };
      if ((explicit?.to && (!slot?.pin || pinOfPeer(explicit.to) !== slot.pin)) ||
          (options.to && pinOfPeer(options.to) && pinOfPeer(options.to) !== slot?.pin)) {
        refuse("that is not the Workbench this call is held to");
      }
      const issued = this.takeInvocationAuthority(slot);
      if (issued.why !== undefined) refuse(issued.why);
      const sent = await this.callPinned<T>(apiFunc, params, issued.authority, {
        timeout, to: options.to, abort,
        onHandlerEvidence: (observed) => { evidence = observed; options.onHandlerEvidence?.(observed); },
        onSent: () => {
          if (acting && slot) slot.acted = true;
          options.onSend?.();
        },
      });
      if (sent.kind === "answered" || (sent.kind === "error-reply" && sent.result !== undefined)) this.silent = undefined;
      if (sent.kind === "answered") return sent.result;
      if (sent.kind === "refused") {
        if (evidence.disk === "absent" && sent.why === absentHandlers(evidence)) throw new WorkbenchError(sent.why, "HANDLERS_ABSENT");
        return refuse(sent.why);
      }
      if (sent.kind === "write-failed") {
        if (slot) slot.deliveryUnknown = true;
        throw new WorkbenchError(sent.why, "DELIVERY_UNKNOWN");
      }
      if (sent.kind === "error-reply" && !acting && options.tolerateErrorStatus && sent.result !== undefined) return sent.result;
      const bareOk = sent.kind === "malformed" && sent.bareOk;
      const why = sent.kind === "lost" && !acting ? `No usable reply for "${apiFunc}": ${sent.why}` : sent.why;
      const failure = new WorkbenchError(why + (acting && !(bareOk && apiFunc === "ReloadScripts") ? SENT_UNCONFIRMED : ""),
        sent.kind === "error-reply" ? "API_ERROR" : sent.kind === "lost" && sent.timeout ? "TIMEOUT" : "PROTOCOL_ERROR");
      if (bareOk) failure.bareOk = true;
      if (diagnosed && (sent.kind === "lost" || sent.kind === "malformed")) {
        failure.peer = issued.authority;
        if (failure.code === "TIMEOUT") this.silent = failure.peer;
      }
      throw failure;
    }

    const bound = explicit?.to ?? options.to;
    const requestBuf = encodeRequest(this.clientId, apiFunc, params);
    return new Promise<T>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;
      let written = false;
      let inspect = false;
      let verified: SilentPeer | undefined;

      const socket = new Socket();

      const expire = () => {
        if (!settled) {
          settled = true;
          cleanup();
          const error = new WorkbenchError(
            `Workbench call "${apiFunc}" timed out after ${timeout}ms${inspect && !written ? " before sending the request" : ""}` +
              (apiFunc.startsWith("EMCP_WB_") ? `\n${handlerEvidenceLine(evidence)}` : ""),
            "TIMEOUT"
          );
          const give = (peer?: SilentPeer) => {
            socket.destroy();
            error.peer = peer;
            if (diagnosed) this.silent = peer;
            reject(error);
          };
          if (!diagnosed || bound || this.localGate() !== undefined) return give(verified);
          socket.on("error", () => {});
          void this.servedBy(socket).then(give, () => give());
        }
      };
      let timer = setTimeout(expire, timeout);

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeAllListeners();
      };

      socket.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ECONNREFUSED") {
          this.watchQuietUntil = 0;
          this.watchLast = "";
          this.watchLastRun = undefined;
          this.watchGen++;
          reject(
            new WorkbenchError(
              `Cannot connect to Workbench at ${this.host}:${this.port}.`,
              "CONNECTION_REFUSED"
            )
          );
        } else {
          const error = new WorkbenchError(`Connection error: ${err.message}`, "PROTOCOL_ERROR");
          error.peer = verified;
          reject(error);
        }
      });

      socket.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_SIZE) {
          if (!settled) {
            settled = true;
            cleanup();
            socket.destroy();
            reject(
              new WorkbenchError(
                `Response for "${apiFunc}" exceeded ${MAX_RESPONSE_SIZE} bytes: possible malformed data`,
                "PROTOCOL_ERROR"
              )
            );
          }
          return;
        }
        chunks.push(chunk);
      });

      const unasked = () => {
        if (written || !this.checksHandlers(apiFunc)) return false;
        reject(new WorkbenchError("The port closed or answered before this call's request was written", "PROTOCOL_ERROR"));
        return true;
      };

      socket.on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (unasked()) return;

        const responseBuf = Buffer.concat(chunks);
        if (responseBuf.length === 0) {
          reject(
            new WorkbenchError(
              `Empty response from Workbench for "${apiFunc}": connection closed without data`,
              "PROTOCOL_ERROR"
            )
          );
          return;
        }

        try {
          const result = decodeResponse<T>(responseBuf);
          if (apiFunc !== "EMCP_WB_RuntimeInspect" && apiFunc !== "EMCP_WB_RuntimeCall" && apiFunc !== "EMCP_WB_DiagMenu") logger.debug(`Workbench response for "${apiFunc}":`, result);
          this.silent = undefined;
          resolve(result);
        } catch (err) {
          reject(decodeFailure(apiFunc, err));
        }
      });

      socket.on("close", (hadError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (unasked()) return;

        if (hadError) {
          reject(
            new WorkbenchError(
              `Connection to Workbench closed with error for "${apiFunc}"`,
              "PROTOCOL_ERROR"
            )
          );
          return;
        }

        const responseBuf = Buffer.concat(chunks);
        if (responseBuf.length === 0) {
          reject(
            new WorkbenchError(
              `Connection closed without response for "${apiFunc}"`,
              "PROTOCOL_ERROR"
            )
          );
          return;
        }

        try {
          const result = decodeResponse<T>(responseBuf);
          this.silent = undefined;
          resolve(result);
        } catch (err) {
          reject(decodeFailure(apiFunc, err));
        }
      });

      const held = explicit?.gate;
      const extra = options.to && this.sendGate(options.to, () => {});
      const gate: SendGate | undefined =
        held && extra
          ? async (s, observe) => {
              const first = await held(s);
              const second = await extra(s, observe);
              return () => first() ?? second();
            }
          : (held ?? extra);
      const send = () => {
        if (abort?.aborted) {
          settled = true;
          cleanup();
          socket.destroy();
          return reject(new WorkbenchError(`"${apiFunc}" was not sent: a dialog blocks Workbench`, "TIMEOUT"));
        }
        const shut = apiFunc.startsWith("EMCP_WB_") && this.handlerGate !== passed ? this.handlerGate?.why : undefined;
        if (shut) {
          settled = true;
          cleanup();
          socket.destroy();
          return reject(new WorkbenchError(shut, "HANDLERS_ABSENT"));
        }
        if (abort) abort.written = true;
        if (diagnosed && bound) verified = { pid: bound.pid, created: bound.created };
        written = true;
        if (inspect) {
          clearTimeout(timer);
          timer = setTimeout(expire, timeout);
        }
        options.onSend?.();
        socket.end(requestBuf);
      };
      socket.connect(this.port, this.host, () => {
        logger.debug(
          `Connected to Workbench at ${this.host}:${this.port}, calling "${apiFunc}"`
        );
        const connectedAt = Date.now();
        inspect = this.checksHandlers(apiFunc) && [...LOCAL_HOSTS, "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "");
        if (!gate && !inspect) {
          send();
          return;
        }
        if (inspect && !gate) {
          clearTimeout(timer);
          timer = setTimeout(expire, timeout + BOUND_CHECK_MS);
        }
        const observe = (p: ProcInfo | undefined) => {
          if (!settled && p && p.created <= connectedAt) evidence = this.handlerEvidence(p);
        };
        const checked = gate ? gate(socket, inspect ? observe : undefined) : (async () => {
          try {
            const pid = await servedBy(socket, this.handlerConnection ?? (socket.remoteAddress === "::1" ? undefined : netstatConnection));
            if (typeof pid === "number" && !settled) {
              const p = await this.ownerProbe.proc(pid);
              if (p?.pid === pid) observe(p);
            }
          } catch {}
          return () => undefined;
        })();
        void checked.then((last) => {
          if (settled) return;
          const refused = last();
          if (refused === undefined) {
            if (evidence.disk === "absent") {
              settled = true;
              cleanup();
              socket.destroy();
              reject(new WorkbenchError(absentHandlers(evidence), "HANDLERS_ABSENT"));
            } else {
              send();
            }
            options.onHandlerEvidence?.(evidence);
            return;
          }
          settled = true;
          cleanup();
          socket.destroy();
          reject(Object.assign(new WorkbenchError(refused), { boundRefused: true }));
        });
      });
    });
  }
}

