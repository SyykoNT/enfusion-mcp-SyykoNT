import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, readdirSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { WorkbenchError, gprojOpenRefusal, isUndefinedHandler, laneGate, namesDialog, isProjectPath, isWorldPath, pinnedBy, type WorkbenchClient } from "../workbench/client.js";
import { NO_HANDLERS, formatConnectionStatus, ensureMode, modeRefusal } from "../workbench/status.js";
import { diffSnapshots, snapshotDir } from "../workbench/files.js";
import { flag } from "../workbench/protocol.js";
import { forbiddenRoot, isContained, realPathOf } from "../utils/safe-path.js";
import { protectedAddonOf } from "../utils/game-paths.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { dialogKind } from "../watchdog/signals.js";
import type { Config } from "../config.js";
import { authorizingRecord } from "../utils/instances.js";
import { isLiftedLane, LANE_GUIDANCE } from "../utils/lane-acting.js";
import { readHistory, type HistoryStatus } from "../controls/history.js";
import { controlsDeps, type ControlsDeps } from "./wb-controls.js";
import { ReloadLog, findMarker, pinnedCandidate, sameLog, sharedLog, type LogIdentity } from "../workbench/reload-log.js";
import { compiledAt, staleLines, walkScripts, type MarkTimes } from "../workbench/script-freshness.js";
import { RELOAD_EVIDENCE, RELOAD_LOCKED, boundTo, ownerState, reloadOwner, runReload, unsavedRefusal, type PinnedReload, type ReloadOutcome, type ReloadOwner } from "./wb-reload.js";

export const NO_COUNT = "the handler scripts do not report the entity count; update them with wb_handlers";

export async function readWorld(client: Pick<WorkbenchClient, "call">, nothing: string): Promise<{ info: Record<string, unknown> } | { error: string }> {
  try {
    const info = await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", { action: "worldInfo" });
    return info && typeof info === "object" && !Array.isArray(info) ? { info } : { error: `Could not read the open world. ${nothing}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("Unknown action")) return { error: `EMCP_WB_EditorControl is out of date; refresh the handlers (see CHANGELOG). ${nothing}` };
    return { error: `Could not read the open world: ${msg}. ${nothing}` };
  }
}

function worldPathParts(path: string): { scope?: string; rel: string } {
  let rest = path.trim().replace(/\\/g, "/");
  let scope: string | undefined;
  const prefix = /^(\{[0-9a-f]+\})/i.exec(rest) ?? /^(\$[^:/]+:)/.exec(rest);
  if (prefix) {
    scope = prefix[1].toLowerCase();
    rest = rest.slice(prefix[1].length);
  }
  return { scope, rel: rest.replace(/^\/+/, "").toLowerCase() };
}

export function sameWorld(requested: string, reported: string, absPath: string): boolean {
  const want = worldPathParts(requested);
  const got = worldPathParts(reported);
  if (want.scope && got.scope && want.scope[0] === got.scope[0] && want.scope !== got.scope) return false;
  if (want.rel === got.rel) return true;
  if (!/^([a-z]:|\/)/i.test(requested.trim().replace(/\\/g, "/"))) return false;
  const abs = worldPathParts(absPath).rel;
  return abs ? want.rel === abs : want.rel.endsWith(`/${got.rel}`);
}

async function confirmOpenedWorld(client: WorkbenchClient, requested: string): Promise<{ lines: string[] } | { error: string }> {
  const unconfirmed = "The open was sent to Workbench but the world could not be confirmed; the open was not repeated. Check with wb_state before relying on it.";
  const world = await readWorld(client, unconfirmed);
  if ("error" in world) return { error: world.error };
  const reported = typeof world.info.worldPath === "string" ? world.info.worldPath : "";
  const absPath = typeof world.info.absPath === "string" ? world.info.absPath : "";
  if (!reported) return { error: `Workbench answered the open but reports no world path, so nothing is loaded. Requested: ${requested}.` };
  if (!sameWorld(requested, reported, absPath)) {
    return { error: `The requested world is not the one open. Requested: ${requested}. Workbench reports: ${reported}${absPath ? ` (${absPath})` : ""}.` };
  }
  let state: Record<string, unknown>;
  try {
    state = await client.call<Record<string, unknown>>("EMCP_WB_GetState");
  } catch (e) {
    return { error: `Could not read the world state: ${e instanceof Error ? e.message : String(e)}. ${unconfirmed}` };
  }
  return {
    lines: [
      `- **World path:** ${reported}`,
      ...(absPath ? [`- **Absolute path:** ${absPath}`] : []),
      `- **Entity count:** ${state.entityCount ?? "not reported"}`,
      `- **Sub-scene:** ${state.currentSubScene ?? "not reported"}`,
    ],
  };
}

export function saveRefusal(info: Record<string, unknown>, config: Config): { text: string; otherWorld: boolean } | null {
  if (info.prefabEditMode) return { text: "Prefab edit mode: wb_save saves worlds. Use wb_prefabs save for the prefab, or leave prefab edit mode to work on the world.", otherWorld: false };
  if (info.gameMode) return { text: "Play mode: stop it with wb_stop before saving.", otherWorld: false };
  const worldPath = typeof info.worldPath === "string" ? info.worldPath : "";
  if (!worldPath) {
    return {
      text:
        "No world file: the open world is unnamed. Saving would open Workbench's \"Save world as\" dialog and block every MCP call. " +
        "Save it once in Workbench (File > Save World As) or open a world from a file.",
      otherWorld: true,
    };
  }
  const absPath = typeof info.absPath === "string" ? info.absPath : "";
  const copy = "Save a copy in your own addon by hand (File > Save World As) and work on that.";
  if (!absPath) return { text: `World ${worldPath} has no file on disk that Workbench could resolve (packed addon?). ${copy}`, otherWorld: true };
  const root = forbiddenRoot(config, absPath);
  if (root) {
    return { text: `World ${worldPath} is inside ${root} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS): a save would write there. ${copy}`, otherWorld: true };
  }
  const owner = protectedAddonOf(config, absPath);
  if (owner) return { text: `World ${worldPath} is in ${owner}, a protected addon (ENFUSION_PROTECTED_ADDONS): a save would write there. ${copy}`, otherWorld: true };
  const layers = join(dirname(absPath), `${basename(absPath).replace(/\.ent$/i, "")}_Layers`);
  const layerRoot = forbiddenRoot(config, layers) ?? deniedInside(layers);
  if (layerRoot) {
    return { text: `The layer folder ${layers} of world ${worldPath} is inside or holds ${layerRoot} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS): a save would write its layers there. ${copy}`, otherWorld: true };
  }
  const layerOwner = protectedAddonOf(config, existsSync(layers) ? join(realPathOf(layers), "_") : layers);
  if (layerOwner) return { text: `The layer folder ${layers} of world ${worldPath} is in ${layerOwner}, a protected addon (ENFUSION_PROTECTED_ADDONS): a save would write there. ${copy}`, otherWorld: true };
  const below = linkedBelow(config, layers);
  if (below) return { text: `The layer folder ${layers} of world ${worldPath} ${below}: a save would write its layers there. ${copy}`, otherWorld: true };
  return null;
}

function linkedBelow(config: Config, dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch (e) {
    return `could not be listed in full (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const path = join(e.parentPath, e.name);
    const hit = forbiddenRoot(config, path);
    if (hit) return `holds ${path}, which is inside ${hit} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS)`;
    const owner = protectedAddonOf(config, join(realPathOf(path), "_"));
    if (owner) return `holds ${path}, which is in ${owner}, a protected addon (ENFUSION_PROTECTED_ADDONS)`;
  }
  return undefined;
}

function deniedInside(dir: string): string | undefined {
  return (process.env.ENFUSION_FORBIDDEN_DIRS ?? "").split(",").map((d) => d.trim()).find((d) => {
    try {
      return !!d && isContained(realPathOf(dir), realPathOf(d));
    } catch {
      return false;
    }
  });
}

export interface SaveIo {
  pid?: number;
  call: WorkbenchClient["call"];
  mode: () => Promise<{ mode: Awaited<ReturnType<WorkbenchClient["probeMode"]>>; refusal: string | null }>;
  title: () => ReturnType<WorkbenchClient["worldTitle"]>;
}

export async function saveMode(client: WorkbenchClient, mode: Awaited<ReturnType<WorkbenchClient["probeMode"]>>): ReturnType<SaveIo["mode"]> {
  return { mode, refusal: mode === "edit" ? null : await modeRefusal(client, mode, "save") };
}

export interface Written {
  worldPath: string;
  absPath: string;
  folder: string;
  files: string[];
  removed: string[];
  unchanged: number;
  complete: boolean;
  returned: boolean | undefined;
}

export type SaveResult =
  | { kind: "saved" | "clean" | "not-saved" | "unknown"; written: Written; text: string }
  | { kind: "no-world" | "refused" | "unknown"; written?: undefined; text: string };

export async function saveWorld(client: WorkbenchClient, config: Config, io: SaveIo): Promise<SaveResult> {
  const generation = client.layerGeneration;
  const { mode, refusal: modeText } = await io.mode();
  if (modeText !== null) {
    return { kind: mode === "no_world" ? "no-world" : mode === "play" || mode === "stale" ? "refused" : "unknown", text: modeText };
  }
  const world = await readWorld(io, "Nothing was saved.");
  if ("error" in world) return { kind: "unknown", text: world.error };
  const info = world.info;
  const refusal = saveRefusal(info, config);
  if (refusal) return { kind: "refused", text: `${refusal.text} Nothing was saved.` };
  if (!Number.isInteger(info.entityCount)) return { kind: "refused", text: `Not saved: ${NO_COUNT}. Nothing was saved.` };
  const worldPath = String(info.worldPath);
  const absPath = String(info.absPath);

  const folder = dirname(absPath);
  const before = await snapshotDir(folder);
  const written = async () => {
    const after = await snapshotDir(folder);
    const d = diffSnapshots(before.files, after.files);
    return {
      files: [...d.changed, ...d.added],
      removed: d.removed,
      unchanged: Object.keys(before.files).length - d.changed.length - d.removed.length,
      complete: before.complete && after.complete,
    };
  };
  let result: Record<string, unknown>;
  try {
    result = await io.call<Record<string, unknown>>("EMCP_WB_EditorControl", { action: "save", expectedWorld: worldPath }, { timeout: 30_000 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const w = await written();
    const so = `Files changed so far: ${w.files.length ? w.files.join(", ") : w.complete ? "none" : "none seen"}.${w.complete && w.removed.length ? ` Removed: ${w.removed.join(", ")}.` : ""}${w.complete ? "" : " The file list is incomplete."}`;
    if (e instanceof WorkbenchError && e.code === "TIMEOUT" && !namesDialog(e)) {
      return { kind: "unknown", text: `No answer from Workbench in 30 s. A dialog is probably open and blocks every MCP call until it is answered. ${so}` };
    }
    return { kind: "unknown", text: `Error saving: ${msg}. ${so}` };
  }

  const disk = await written();
  const { complete } = disk;
  const returned = flag(result?.saved);
  const wrote: Written = { worldPath, absPath, folder, ...disk, returned };
  const said = `Save() returned ${String(returned)} and ${disk.files.length ? `written under ${folder}: ${disk.files.join(", ")}` : disk.complete ? `no file under ${folder} changed` : `no change was seen under ${folder}`}.`;
  const is = (kind: "saved" | "clean" | "not-saved" | "unknown", why = ""): SaveResult => {
    if (kind === "saved") client.clearLayerMark(generation, io.pid);
    return { kind, written: wrote, text: why ? `${said} ${why}` : said };
  };
  if (!complete) return is("unknown", "The world folder could not be read completely.");
  if (returned === undefined) return is("unknown", "The reply does not say what Save() returned.");
  const ent = basename(absPath).toLowerCase();
  const layers = `${ent.replace(/\.ent$/, "")}_layers/`;
  const own = disk.files.map((f) => f.toLowerCase()).some((f) => f === ent || (f.startsWith(layers) && f.endsWith(".layer")));
  if (client.layerGeneration !== generation) return is("not-saved", "A layer was created during the save.");
  if (returned && own) return is("saved");
  if (!disk.files.length && disk.removed.length) return is("not-saved", "Files were removed but none was written.");
  if (disk.files.length && !own) return is("not-saved", "None of these is the world's .ent or one of its layer files.");
  const title = await io.title();
  if (client.layerGeneration !== generation) return is("not-saved", "A layer was created during the save.");
  if (title.state === "unknown") return is("unknown", `The World Editor title could not be read (${title.why}).`);
  if (title.state === "dirty") return is("not-saved", "The World Editor title still ends in *.");
  if (disk.files.length) return is("saved");
  const pending = client.layerPending && !(await client.layerPersisted(async () => title, io.pid));
  return pending ? is("not-saved", "A layer this MCP created is not saved.") : is("clean");
}

function playRefusal(info: Record<string, unknown>, config: Config): string | null {
  const worldPath = typeof info.worldPath === "string" ? info.worldPath : "";
  if (!worldPath) {
    return (
      "No world file: the open world is unnamed. Play may ask to save it, which opens Workbench's \"Save world as\" dialog and blocks every MCP call. " +
      "Save it once in Workbench (File > Save World As) or open a world from a file. Play was not started."
    );
  }
  const absPath = typeof info.absPath === "string" ? info.absPath : "";
  const root = absPath ? forbiddenRoot(config, absPath) : null;
  if (!absPath || root) {
    return (
      `Play is refused on a world without a writable file: ${worldPath} ${root ? `is inside ${root}` : "has no file on disk (inside a .pak, Workshop or vanilla)"}. ` +
      "Play may ask to save it, and Save would write into the game or Workshop folders. Play a sub-scene of it in your own test addon. Play was not started."
    );
  }
  return null;
}

const FRESHNESS =
  " Before Play it also compares the .c files under Scripts of the Workbench's -gproj addon with the last script compile in console.log. " +
  "This is advisory: Play still starts. Without reload: true it sends one marker call of its own (the same console.log line) to find the log; with reload: true it uses the reload's. " +
  "The reply lists up to 10 newer files and 'Play runs the scripts compiled at <local time>', or says 'the last script compile failed', " +
  "or 'Script freshness not checked: <reason>' (for example the marker not found, a shared log, an unknown or changed Workbench process, " +
  "a reload running, no compile or an unknown last compile in the log, log times that do not match the clock, no Scripts folder, or scripts that cannot be read). " +
  "Links under Scripts are named, not followed; scripts of dependencies are not checked. " +
  "Limits: a clock shift that leaves no visible step in the log is not detected; a Workbench that shared the log (started in the same second) " +
  "and exited before the request can make the check compare against its compile.";

export async function markedLog(client: WorkbenchClient, owner: ReloadOwner | undefined, pinned?: PinnedReload): Promise<{ log: ReloadLog; mark: MarkTimes } | { unchecked: string; dialog?: true }> {
  const probe = client.reloadProbe;
  const marker = `EMCP_Mark_${randomBytes(8).toString("hex")}`;
  const candidates = pinned ? [pinnedCandidate(pinned.pin)] : client.reloadCandidates(owner);
  if (pinned && (!owner || pinned.observe(await ownerState(client, owner)) !== "same" || pinned.signal?.aborted)) {
    return { unchecked: "the Workbench identity changed or the call was cancelled" };
  }
  let ts: number | undefined;
  let ta: number;
  try {
    await client.rawCall(marker, {}, { onSend: () => (ts = Date.now()) });
    return { unchecked: "Workbench answered the request marker as if it were a real call" };
  } catch (e) {
    ta = Date.now();
    if (!(e instanceof WorkbenchError && e.code === "API_ERROR" && !e.bareOk) || ts === undefined) {
      return { unchecked: `the request marker got no usable answer: ${e instanceof Error ? e.message : String(e)}`, ...(namesDialog(e) && { dialog: true as const }) };
    }
  }
  if (!owner) return { unchecked: "Workbench owner unknown" };
  const hit = await findMarker(candidates, marker, probe).catch(() => "unreadable" as const);
  if (hit === "unreadable") return { unchecked: "the marked log could not be read" };
  if (!hit) return { unchecked: "the request marker was not found in one log" };
  const shared = await sharedLog(hit.path, owner.pid, probe.processes);
  if (shared) {
    await hit.handle.close();
    return { unchecked: shared };
  }
  const log = new ReloadLog(hit, marker, probe.now);
  await log.poll(() => Infinity);
  return { log, mark: { ts, ta } };
}

async function freshness(client: WorkbenchClient, owner: ReloadOwner | undefined, reload?: ReloadOutcome, pinned?: PinnedReload, markIdentity?: (id: LogIdentity) => void, onDialog?: (why: string) => void): Promise<string> {
  const unchecked = (why: string) => `Script freshness not checked: ${why}`;
  try {
    if (!pinned && !client.reloadProbe.logsRoot()) return unchecked("no logs folder is configured");
    const read = reload ? { log: reload.log!, mark: reload.mark! } : await markedLog(client, owner, pinned);
    if ("dialog" in read && read.dialog) onDialog?.(read.unchecked);
    if (!owner) return unchecked("Workbench owner unknown");
    if ("unchecked" in read) return unchecked(read.unchecked);
    if (!read.log.broken) markIdentity?.(read.log.identity);
    let compiled: ReturnType<typeof compiledAt>;
    try {
      compiled = compiledAt(read.log, read.mark, reload !== undefined);
    } finally {
      if (!reload) await read.log.close();
    }
    if ("unchecked" in compiled) return unchecked(compiled.unchecked);
    let text = "Script freshness: the last script compile failed";
    if (!("failed" in compiled)) {
      const scripts = await walkScripts(owner.gproj);
      if ("unchecked" in scripts) return unchecked(scripts.unchecked);
      text = staleLines(scripts, compiled);
    }
    const state = await ownerState(client, owner);
    pinned?.observe(state);
    if (state !== "same") return unchecked(`the Workbench process check gave "${state}"`);
    const after = pinned ? await client.portOwnerInfo().catch(() => ({} as Awaited<ReturnType<WorkbenchClient["portOwnerInfo"]>>))
      : await reloadOwner(client);
    if (after?.pid !== owner.pid || after.created !== owner.created || after.gproj !== owner.gproj) {
      pinned?.observe(after?.pid !== undefined && after.created !== undefined ? "changed" : "unreadable");
      return unchecked("the Workbench on the port changed during the check");
    }
    return text;
  } catch (e) {
    return unchecked(e instanceof Error ? e.message : String(e));
  }
}

function historyLines(h: HistoryStatus): string {
  return [
    `canUndo: ${h.canUndo}`,
    `canRedo: ${h.canRedo}`,
    `source: ${h.source}`,
    ...(h.why ? [`why: ${h.why}`] : []),
    ...(h.canRedo === true ? ["note: After a world is reloaded, Workbench can keep Redo enabled although nothing can be redone."] : []),
  ].join("\n");
}

interface PinnedPlay extends PinnedReload {
  owner: ReloadOwner;
  sent: { armed: boolean; offset?: number; identity?: LogIdentity };
  refuse: (reason: "cancelled" | "log not decided") => void;
}

export async function startPlay(
  client: WorkbenchClient, config: Config,
  { debugMode, fullScreen, reload }: { debugMode?: boolean; fullScreen?: boolean; reload: boolean },
  pinned?: PinnedPlay,
) {
      const held = await laneGate(client);
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let footer = "";
      const content = (text: string) => [{ type: "text" as const, text: text + (pinned ? "" : formatConnectionStatus(client)) + footer }];
      const refuse = (text: string) => ({ content: content(text), isError: true });
      const blocked = (reason: "cancelled" | "log not decided", why?: string) => {
        pinned?.refuse(reason);
        return refuse(`Play was not started: ${reason}.${why ? `\n${why}` : ""}`);
      };
      const release = reload ? client.lockReload() : undefined;
      if (reload && !release) return refuse(`${RELOAD_LOCKED}\n\nPlay was not started.`);
      try {
        if (pinned?.signal?.aborted) return blocked("cancelled");
        const owner = pinned?.owner ?? (reload || client.reloadProbe.logsRoot() ? await reloadOwner(client) : undefined);
        const modeErr = await ensureMode(client, "edit", "start play mode");
        if (modeErr) return refuse(modeErr);
        const world = await readWorld(client, "Play was not started.");
        if ("error" in world) return refuse(world.error);
        const refusal = playRefusal(world.info, config);
        if (refusal) return refuse(refusal);
        if (pinned?.signal?.aborted) return blocked("cancelled");
        let reloaded = "";
        let finished: ReloadOutcome | undefined;
        if (reload) {
          const unsafe = await unsavedRefusal(client, true, "Nothing was sent.");
          if (unsafe) return refuse(`${unsafe}\n\nPlay was not started.`);
          const outcome = await runReload(client, owner, pinned || pinnedBy(client) ? undefined : boundTo(client, owner), pinned);
          footer = outcome.footer ? `\n\n${outcome.footer}` : "";
          if (pinned?.signal?.aborted) return blocked("cancelled");
          if (pinned && (outcome.heading.includes("log not decided") || outcome.heading.includes("log evidence unavailable at send") || outcome.log?.broken)) {
            return blocked("log not decided");
          }
          if (outcome.row !== "9") return refuse(`${outcome.text}\n\nPlay was not started.`);
          reloaded = `\n\n${outcome.text}`;
          finished = outcome;
        }
        const layer = await client.layerWarning();
        const warn = layer ? `\n\n${layer}` : "";
        let markerIdentity: LogIdentity | undefined;
        let dialog = "";
        const stale = await freshness(client, owner, finished, pinned, (id) => { markerIdentity = id; }, (why) => { dialog = why; });
        if (pinned?.signal?.aborted) return blocked("cancelled");
        if (pinned && !markerIdentity) return blocked("log not decided", dialog);
        if (dialog) return refuse(`Play was not started: ${dialog}`);
        const noted = stale ? `\n\n${stale}` : "";
        const stop = (why: string) => refuse(`Play was not started: ${why}${reloaded}${warn}${noted}`);
        const modeAfter = await ensureMode(client, "edit", "start play mode");
        if (modeAfter) return stop(modeAfter);
        const after = await readWorld(client, "");
        if ("error" in after) return stop(after.error);
        if (after.info.worldPath !== world.info.worldPath) return stop(`the open world is not the one checked before${reload ? " the reload" : ""}.`);
        const worldNow = playRefusal(after.info, config);
        if (worldNow) return stop(worldNow);
        if (reload || pinned) {
          if (!owner) return stop("the Workbench process could not be identified before the reload.");
          const read = await ownerState(client, owner);
          const state = pinned ? pinned.observe(read) : read;
          if (state !== "same") return stop(`the Workbench process check gave "${state}".`);
        }
        let fd: number | undefined;
        try {
          const params: Record<string, unknown> = { action: "play" };
          if (debugMode !== undefined) params.debugMode = debugMode;
          if (fullScreen !== undefined) params.fullScreen = fullScreen;

          if (pinned) {
            try {
              fd = pinned.pin.open();
              if (!sameLog(markerIdentity!, fstatSync(fd, { bigint: true }))) return blocked("log not decided");
            } catch {
              return blocked("log not decided");
            }
            if (pinned.signal?.aborted) return blocked("cancelled");
          }
          const result = !pinned
            ? await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", params)
            : await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", params, { onSend: () => {
              try {
                pinned.sent.armed = true;
                const st = fstatSync(fd!, { bigint: true });
                if (sameLog(markerIdentity!, st)) {
                  pinned.sent.offset = Number(st.size);
                  pinned.sent.identity = st;
                }
              } catch {
              }
            } });
          const confirmed = pinned ? "play" : await playConfirmed(client);
          if (confirmed !== "play") {
            return refuse(`**Play not confirmed**${noted}\n\nWorkbench accepted the Play request, but its mode read ${confirmed} for ${playConfirm.ms / 1000} s after it. Check with wb_state; if it is still not in Play, call wb_play again${reload ? " without reload" : ""} and read console.log for script errors.${result.message ? `\n${result.message}` : ""}${reloaded}${warn}`);
          }
          client.setMode("play");

          return {
            content: content(`**Play Mode Started**${noted}\n\nWorkbench is now compiling and entering game mode.${result.message ? `\n${result.message}` : ""}${reloaded}${warn}`),
          };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return refuse(`Error starting play mode: ${msg}${reloaded}${warn}${noted}`);
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      } finally {
        release?.();
      }
}

export const playConfirm = { ms: 15_000, step: 1_000, sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) };

async function playConfirmed(client: WorkbenchClient): Promise<string> {
  const end = Date.now() + playConfirm.ms;
  let mode: string = "unknown";
  for (;;) {
    mode = await client.probeMode();
    if (mode === "play" || Date.now() >= end) return mode;
    await playConfirm.sleep(Math.min(playConfirm.step, end - Date.now()));
  }
}

export async function stopPlay(client: WorkbenchClient, checked = false) {
      const modeErr = checked ? null : await ensureMode(client, "play", "stop play mode");
      if (modeErr) {
        return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
      }
      try {
        const result = await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", {
          action: "stop",
        });
        client.setMode("edit");

        return {
          content: [
            {
              type: "text" as const,
              text: `**Edit Mode Restored**\n\nWorkbench has returned to edit mode.${result.message ? `\n${result.message}` : ""}${checked ? "" : formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error stopping play mode: ${msg}${checked ? "" : formatConnectionStatus(client)}` }],
        isError: true,
        };
      }
}

export function registerWbEditorTools(server: McpServer, client: WorkbenchClient, config: Config, controls?: ControlsDeps): void {
  server.registerTool(
    "wb_play",
    {
      description:
        "Switch Workbench to game (play) mode. Compiles scripts and launches the world for testing. Equivalent to pressing Play in the World Editor. Requires edit mode. " +
        "Refuses, without playing, an unnamed world and a world with no writable file (inside a .pak, the game or Tools folders, or the Workshop cache): " +
        "play may ask to save it and Save would write into those folders. Play a sub-scene of it in your own test addon. " +
        "Plays a world with unsaved changes without asking to save (live check 1.9.0.37). When a layer created with wb_layers has not been saved yet, the reply adds a line that wb_save has to run first or the layer is dropped. " +
        "reload: true reloads the scripts first, as wb_reload does, and plays only after 'Reload started after this request: finished'; any other outcome is returned with 'Play was not started.' " +
        RELOAD_EVIDENCE +
        " Right before Play it reads the mode and the world again, with reload: true also the Workbench process; these are separate calls, not one atomic check." +
        FRESHNESS,
      inputSchema: {
        debugMode: z.boolean().optional().describe("Enable debug mode (script breakpoints, extra logging)"),
        fullScreen: z.boolean().optional().describe("Launch in full-screen mode instead of windowed"),
        reload: z.boolean().default(false).describe("Reload the game scripts first; play only if the reload finished"),
      },
    },
    (args) => startPlay(client, config, args)
  );
  server.registerTool(
    "wb_stop",
    {
      description:
        "Stop game mode and return to the World Editor. Equivalent to pressing Stop in the World Editor. Requires play mode.",
      inputSchema: {},
    },
    () => stopPlay(client)
  );

  server.registerTool(
    "wb_save",
    {
      description:
        "Save the open world in the World Editor (edit mode only) and list the files written under the world's folder. " +
        "Refuses, without saving, an unnamed world or prefab edit mode (both would open a blocking \"Save world as\" dialog), and a world file inside the game or Tools folders or the Workshop cache. " +
        "Save As is not reachable from the 1.8 script API, so a path is refused.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Not supported: Save As is not reachable from the 1.8 script API (live check 2026-11-02), so any path is refused"),
      },
    },
    async ({ path }) => {
      const reply = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }],
        ...(isError ? { isError: true as const } : {}),
      });
      if (path) return reply("Save As is not reachable from the 1.8 script API: GameWorldEditor (which has SaveWorldAs) is not a Workbench module, GetGame().GetWorldEditor() returns null in Workbench, and the World Editor module has only Save(). Save under a new name by hand (File > Save World As). Nothing was saved.", true);
      const held = await laneGate(client);
      if (held) return reply(held, true);

      const r = await saveWorld(client, config, {
        call: (...a) => client.call(...a),
        mode: async () => saveMode(client, await client.probeMode()),
        title: () => client.worldTitle(),
      });
      if (!r.written) return reply(r.text, true);
      const w = r.written;
      if (!w.complete) return reply(`${r.text} The file list is incomplete, so the save could not be verified.`, true);
      if (!w.files.length) {
        if (w.returned === undefined) return reply(`Save() result unread and no file under ${w.folder} changed.`, true);
        return w.returned
          ? reply(`Save() returned true but no file under ${w.folder} changed. Check terrain files and the world path.`, true)
          : reply("Save() returned false and no file changed. Workbench may have had nothing to save (unverified meaning of false).");
      }
      return reply(
        `**World saved**\nWorld: ${w.worldPath}\n` +
          `Written (${w.files.length}) under ${w.folder}: ${w.files.join(", ")}\n` +
          (w.removed.length ? `Removed (${w.removed.length}): ${w.removed.join(", ")}\n` : "") +
          `Not changed: ${w.unchanged} other files\n` +
          (w.returned === undefined ? "Save() result unread" : `Save() returned ${w.returned}`)
      );
    }
  );

  server.registerTool(
    "wb_undo_redo",
    {
      description:
        "Default action: status. Undo or redo the last action in the World Editor, or read whether either is possible. " +
        "status reports canUndo and canRedo (true, false or unknown) from the World Editor toolbar of a Workbench this MCP owns (started by this MCP, or by an MCP that has ended, same profile); nothing is pressed or opened. " +
        "undo and redo check Edit mode and an open world just before acting, then reply with the same status. No step names or history position.",
      inputSchema: {
        action: actionArg(["status", "undo", "redo"], "status")
          .describe("status (read only), undo or redo"),
      },
    },
    async ({ action }) => {
      const laneStatus = isLiftedLane(config);
      const authorize = laneStatus ? (to: { pid: number; created: number }) => {
        const pin = pinnedBy(client);
        if (!pin || to.pid !== pin.pid || to.created !== pin.created) return "the Workbench on the port is not this call's pinned run";
        const { record, why } = authorizingRecord(to, { lane: config.lane, profile: config.profile, root: client.ownerProbe.root });
        if (!record) return why;
        if (record.port !== pin.port) return "the launch record's port changed";
        if (record.ownerPid !== pin.ownerPid || record.ownerCreated !== pin.ownerCreated || record.ownerStartedAt !== pin.ownerStartedAt) return "the launch record's owner changed";
        return undefined;
      } : undefined;
      const world = async (to: { pid: number; created: number }) => {
        if (!LOCAL_HOSTS.includes(config.workbenchHost.toLowerCase())) return { error: "the NET API host is not this PC" };
        const options = { noWatch: true, noDiagnose: true };
        const params = { action: "worldInfo" };
        const sent = laneStatus
          ? await client.call("EMCP_WB_EditorControl", params, options).then((result) => ({ result }), (e: unknown) => {
            if (e instanceof WorkbenchError && e.code === "REFUSED") return { refused: e.message };
            throw e;
          })
          : await client.callBound("EMCP_WB_EditorControl", params, { ...to, deps: client.ownerProbe, refuse: () => undefined }, options);
        if ("refused" in sent) return { error: sent.refused, ...(laneStatus && { refused: true as const }) };
        const { gameMode, prefabEditMode } = sent.result;
        return { info: { ...sent.result, gameMode: flag(gameMode), prefabEditMode: flag(prefabEditMode) } };
      };
      const history = (bookedRead = false) => readHistory(config.workbenchPort, { ...(controls ?? controlsDeps(config)), profile: config.profile, world, authorize }, bookedRead);
      const refusal = (h: HistoryStatus, prefix = "wb_undo_redo status") => {
        const reason = h.worldRefused
          ? `The world read was refused: ${h.why?.replace(/\.$/, "")}. The toolbar was read but not reported.`
          : `${h.why}, so nothing was read.`;
        return `${prefix}: refused. ${reason}${laneStatus ? ` ${LANE_GUIDANCE}` : ""}`;
      };
      if (action === "status") {
        const held = laneStatus ? await laneGate(client) : undefined;
        if (held) {
          return { content: [{ type: "text" as const, text: `wb_undo_redo status: refused. ${held} No toolbar was read. ${LANE_GUIDANCE}` }], isError: true };
        }
        const h = await history(true);
        if (!h.refused && h.why?.startsWith("no Workbench on port") && await client.blockingDialog(true)) {
          return { content: [{ type: "text" as const, text: `${historyLines(h)}\nThe Workbench this MCP started is held by a dialog before it listens. Read it with wb_connect.` }], isError: true };
        }
        const text = h.refused ? refusal(h) : historyLines(h) + (h.dialog ? "\nRead it with wb_dialogs." : "");
        return { content: [{ type: "text" as const, text }], ...(h.refused || h.dialog ? { isError: true } : {}) };
      }
      try {
        const modeErr = await ensureMode(client, "edit", action);
        if (modeErr) return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };

        const result = await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", {
          action,
        });

        const label = action === "undo" ? "Undo" : "Redo";
        const footer = formatConnectionStatus(client);
        const h = await history();
        const refusedAfterSend = laneStatus && h.refused;
        const outcome = refusedAfterSend ? `${label} sent to this lane's Workbench.` : `${label} Complete`;
        const after = h.refused
          ? refusal(h, refusedAfterSend ? `Status read after ${action}` : undefined)
          : `Status after ${action}:\n${historyLines(h)}`;
        return {
          content: [
            {
              type: "text" as const,
              text: `**${outcome}**${result.message ? `\n\n${result.message}` : ""}\n\n${after}${footer}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error performing ${action}: ${msg}${formatConnectionStatus(client)}` }],
        isError: true,
        };
      }
    }
  );

  server.registerTool(
    "wb_open_resource",
    {
      description:
        "Open a resource file in the appropriate Workbench editor (e.g., a .et prefab in the Prefab Editor, a .c script in the Script Editor). " +
        "Reads the mode right before the open and refuses in Play mode, or when the mode cannot be read. " +
        "A project file (.gproj) is refused before anything is sent: opening one this way does not load a project in Workbench 1.9 (it is refused and leaves the world unstable, or opens the modal Project Settings window); start Workbench on that project with wb_launch instead. " +
        "Opening a world (.ent) while the current world has unsaved changes makes Workbench ask \"Loading world\" (Yes/No/Cancel); that dialog blocks every MCP call until a person answers it. " +
        "The tool refuses a .ent open when the World Editor title shows unsaved changes (local Workbench on Windows only) and opens with a warning when it cannot check. " +
        "A layer this MCP created with wb_layers counts as unsaved, and the open is refused, until a save is confirmed or the layer's .layer file is on disk and the title shows no *: Workbench shows the same prompt for it. " +
        "Run wb_save first, or let the user discard the changes in Workbench. " +
        "A .ent open that times out on the dialog \"File data structure of the world is obsolete\" is explained in the reply: the user must answer it in Workbench (No loads the world as it is, Yes converts it in memory and the next save may write the old layout again); wb_resources createWorld makes worlds in the layout that opens without it. " +
        "After a .ent opens, the reply names the world path Workbench reports (and its absolute path), the entity count and the sub-scene. " +
        "Without the MCP handlers, a resource that is not a world opens through Workbench's built-in OpenResource (the mode is not read); a world is refused. " +
        "It is an error when Workbench reports a different world than the one requested (the reply names both paths), when it reports no world path, or when the world could not be read back (the open was sent but is not confirmed; it is not repeated).",
      inputSchema: {
        path: z
          .string()
          .describe("Resource path to open (e.g., 'Prefabs/Weapons/AK47.et', 'Scripts/Game/MyScript.c')"),
      },
    },
    async ({ path }) => {
      const held = isWorldPath(path) ? await laneGate(client) : undefined;
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let warn = "";
      try {
        if (isProjectPath(path)) return { content: [{ type: "text" as const, text: gprojOpenRefusal(path, "wb_open_resource") }], isError: true };

        const guard = isWorldPath(path) ? await client.checkWorldOpen(path) : undefined;
        if (guard && "refuse" in guard) return { content: [{ type: "text" as const, text: guard.refuse }], isError: true };
        if (guard) warn = `\n\n${guard.warn}`;

        const modeErr = await ensureMode(client, "edit", "open resource", true, true);
        const builtin = async () => {
          const opened = await client.call<{ Opened?: unknown }>("OpenResource", { ResourceName: path });
          if (opened?.Opened !== true) return { content: [{ type: "text" as const, text: `Error opening resource: Workbench's OpenResource answered Opened: ${String(opened?.Opened)} for ${path}.${formatConnectionStatus(client)}` }], isError: true };
          return { content: [{ type: "text" as const, text: `**Resource Opened**\n\nOpened: ${path} with Workbench's built-in OpenResource; the MCP handlers are not loaded, so the mode was not read${formatConnectionStatus(client)}` }] };
        };
        if (modeErr && (client.handlersHeld || modeErr.includes(NO_HANDLERS)) && !isWorldPath(path)) return await builtin();
        if (modeErr) return { content: [{ type: "text" as const, text: modeErr + warn + formatConnectionStatus(client) }], isError: true };

        let result: Record<string, unknown>;
        try {
          result = await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", {
            action: "openResource",
            path,
          });
        } catch (e) {
          if (isUndefinedHandler(e) && !isWorldPath(path)) return await builtin();
          throw e;
        }

        let worldLines = "";
        if (isWorldPath(path)) {
          const confirmed = await confirmOpenedWorld(client, path);
          if ("error" in confirmed) return { content: [{ type: "text" as const, text: `Error opening resource: ${confirmed.error}${warn}${formatConnectionStatus(client)}` }], isError: true };
          worldLines = `\n\n${confirmed.lines.join("\n")}`;
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `**Resource Opened**\n\nOpened: ${path}${result.message ? `\n${result.message}` : ""}${worldLines}${warn}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const found = e instanceof WorkbenchError ? (e.dialogs ?? []).flatMap((p) => ("dialogs" in p ? p.dialogs : [])) : [];
        const timedOutWorld = e instanceof WorkbenchError && e.code === "TIMEOUT" && isWorldPath(path);
        const hint = timedOutWorld && found.some((w) => dialogKind(w) === "obsolete_world")
          ? "\n\nWorkbench is showing \"File data structure of the world is obsolete and needs to be changed\": it thinks the world's file layout is from an older version (a layer file beside the .ent, or none, where 1.9 opens a <Name>_Layers folder). The user must answer it in Workbench; until then every MCP call times out. No loads the world as it is, Yes converts it in memory, and the next save may write the old layout again. wb_resources createWorld makes worlds in the layout that opens without this prompt."
          : timedOutWorld && (found.length === 0 || found.some((w) => w.text === "Loading world"))
            ? "\n\nA timeout here usually means Workbench is showing the \"Loading world\" dialog (the current world has unsaved changes). Ask the user to answer it in Workbench; use wb_save before opening another world."
            : "";
        return {
          content: [{ type: "text" as const, text: `Error opening resource: ${msg}${hint}${warn}${formatConnectionStatus(client)}` }],
        isError: true,
        };
      }
    }
  );
}
