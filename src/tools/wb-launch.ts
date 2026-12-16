import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Config } from "../config.js";
import { ADDONS_DIRS_NOT_APPLIED, WorkbenchError, WORLD_STALE_TOOLS, handlerGitState, type CleanupOutcome, type LaunchResult, type WorkbenchClient } from "../workbench/client.js";
import { addonsDirsError } from "../workbench/cli.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { answerInTime, dropLate, keptOther, readyRefusal, stillLoading, withCause } from "../workbench/launch-cause.js";
import { sleep } from "../utils/process.js";
import { sameRealPath } from "../utils/safe-path.js";
import { NO_COUNT, readWorld, saveWorld, saveMode, type SaveResult } from "./wb-editor.js";
import { authorizingRecord, grantMatches, launchGrant, pidsOn, type Instance, type LaunchGrant } from "../utils/instances.js";
import type { RunHolder, KillReport, RunState, PinnedAuthority, Pinned } from "../workbench/client.js";
import { flag } from "../workbench/protocol.js";
import { actionArg } from "../utils/action-arg.js";
import { LANE_TOOLS, LANE_GUIDANCE, isLiftedLane, laneActingRefusal, profileLaneCloseRefusal } from "../utils/lane-acting.js";

const heldLane = (config: Config, act: string) => (isLiftedLane(config) ? undefined : laneActingRefusal(config, act));

function profileGrant(grant?: string): { proof?: string; refusal?: undefined } | { refusal: string } {
  const trusted = process.env.ENFUSION_WORKBENCH_GRANT;
  const required = process.env.ENFUSION_WORKBENCH_GRANT_REQUIRED?.trim();
  if (required && required !== "0" && required !== "1") {
    return { refusal: "Set ENFUSION_WORKBENCH_GRANT_REQUIRED to 0 or 1, or leave it empty." };
  }
  if (required !== "1") return { proof: grant ?? trusted };
  if (!trusted) return { refusal: "Set the server's Workbench grant before using this tool in a profile." };
  if (grant !== undefined && !grantMatches(launchGrant(trusted), grant)) {
    return { refusal: "The booking proof does not match the server's grant." };
  }
  return { proof: trusted };
}

export const PLAY_SETTLE_MS = 5000;

type Run = { pid: number; created: number };
const NOTHING_SENT = "Could not tell what is running; nothing sent.";

function recordRefusal(config: Config, client: WorkbenchClient, run: Run): string | undefined {
  const id = authorizingRecord(run, { ...client.ownership(), lane: config.lane });
  return id.why ?? (id.record.port === client.port ? undefined : `the launch record is not for port ${client.port}`);
}

async function closeTargets(config: Config, client: WorkbenchClient): Promise<{ runs: Run[]; others: number[] } | { text: string; isError?: true }> {
  try {
    const pids = client.closePids(config);
    if (!pids.length) {
      const listeners = pidsOn(await client.ownerProbe.listeners(), client.port);
      if (Array.isArray(listeners) && !listeners.length) return { text: "Workbench is not running." };
      return { text: "**Not closed.** The port could not be shown free of another listener.", isError: true };
    }
    const mine = await client.closeCandidates(config, pids);
    const runs = [...mine].map(([pid, created]) => ({ pid, created })).filter((r) => recordRefusal(config, client, r) === undefined);
    const others = pids.filter((pid) => !runs.some((r) => r.pid === pid));
    return runs.length ? { runs, others } : { text: `**Not closed.** No Workbench here was started by wb_launch, or its ownership record does not match.${notTouched(others)}`, isError: true };
  } catch {
    return { text: NOTHING_SENT, isError: true };
  }
}

const notTouched = (pids: number[]) =>
  pids.length ? `\nNot touched: Workbench pid ${pids.join(", ")}; close it in Workbench or ask whoever uses it.` : "";

interface Outcome {
  heading: string;
  detail: string[];
  isError: boolean;
  gone: boolean;
}

const ended = (heading: string, isError: boolean, ...detail: string[]): Outcome => ({ heading, isError, detail, gone: true });
const left = (heading: string, ...detail: string[]): Outcome => ({ heading, isError: true, detail, gone: false });
const alreadyExited = (...detail: string[]) => ended("Workbench had already exited", false, ...detail);

async function settleClose(client: WorkbenchClient, run: Run): Promise<{ note?: string; dialog?: string }> {
  const ms = client.playEndedAt === undefined ? 0 : Math.min(PLAY_SETTLE_MS, Math.max(0, client.playEndedAt + PLAY_SETTLE_MS - performance.now()));
  if (ms <= 0) return {};
  for (let left = ms; left > 0; left -= 1000) {
    const d = await client.blockingDialog(false, { ...run, owned: true });
    if (d) return { dialog: `A dialog blocks Workbench.\n${d.text}` };
    await sleep(Math.min(1000, left));
  }
  return { note: `Waited ${Math.round(ms / 100) / 10} s after Play ended before closing.` };
}

type Seen = { worldPath?: string; absPath?: string; entityCount?: unknown; generation: number };
type CleanWorld = { kind: "clean" | "no-world" } & Seen;
type UnsavedWorld = { kind: "dirty" | "pending"; why: string } & Seen;
type WorldCheck = CleanWorld | UnsavedWorld | { kind: "unknown" | "unreached" | "read-unknown"; why: string };
type CloseRead = (api: string, params: Record<string, unknown>) => Promise<Pinned>;
const ok = (r: Pinned) => r.kind === "answered" && r.result && typeof r.result === "object" && !Array.isArray(r.result) && r.result.status === "ok" ? r.result : undefined;
const noWorld = (r: Pinned) => {
  const mode = ok(r)?.mode;
  return mode === "no_world" || mode === "no_world_editor";
};

async function classifyWorld(client: WorkbenchClient, run: PinnedAuthority, read: CloseRead): Promise<WorldCheck> {
  const unknown = { kind: "unknown", why: "the world state is unknown" } as const;
  const failed = (r: Pinned) => r.kind === "write-failed" ? { kind: "read-unknown" as const, why: r.why } :
    r.kind === "refused" ? { kind: "unknown" as const, why: r.why } :
    r.kind === "lost" && r.timeout ? { kind: "unknown" as const, why: `${unknown.why}: ${r.why}` } : unknown;
  const mode = await read("EMCP_WB_GetState", {});
  if (mode.kind === "refused") return { kind: "unreached", why: mode.why };
  if (noWorld(mode)) {
    const again = await read("EMCP_WB_GetState", {});
    if (!noWorld(again)) return failed(again);
    const info = await read("EMCP_WB_EditorControl", { action: "worldInfo" });
    const n = ok(info);
    if (!n || n.worldPath !== "" || flag(n.prefabEditMode) !== false || flag(n.gameMode) !== false) return failed(info);
    if (!Number.isInteger(n.entityCount)) return { kind: "unknown", why: NO_COUNT };
    return { kind: "no-world", generation: client.layerGeneration };
  }
  const m = ok(mode);
  if (m?.mode !== "edit" || flag(m.isPrefabEditMode) !== false) return failed(mode);
  const reply = await read("EMCP_WB_EditorControl", { action: "worldInfo" });
  const w = ok(reply);
  if (!w || flag(w.prefabEditMode) !== false || flag(w.gameMode) !== false ||
      typeof w.worldPath !== "string" || !w.worldPath || typeof w.absPath !== "string" || !w.absPath) return failed(reply);
  const title = await client.worldTitle(run.pid, { created: run.created, desktop: run.desktop });
  if (title.state === "unknown") return unknown;
  const seen = { worldPath: w.worldPath, absPath: w.absPath, entityCount: w.entityCount, generation: client.layerGeneration };
  if (title.state === "dirty") return { kind: "dirty", why: "the world title shows unsaved changes", ...seen };
  if (!Number.isInteger(w.entityCount)) return { kind: "unknown", why: NO_COUNT };
  if (client.layerPending) return { kind: "pending", why: "a layer made by this MCP is pending", ...seen };
  return { kind: "clean", worldPath: w.worldPath, absPath: w.absPath, entityCount: w.entityCount, generation: client.layerGeneration };
}

const exitGuard = (worldPath = "", entityCount?: unknown) =>
  ({ guard: true, expectedWorld: worldPath, ...(Number.isInteger(entityCount) ? { expectedEntities: entityCount } : {}) });
const guardRefused = (exit: Pinned) => exit.kind === "error-reply" && exit.why.includes("Not exiting:") ? exit.why : undefined;

const clean = (v: WorldCheck): v is CleanWorld => v.kind === "clean" || v.kind === "no-world";
const unsaved = (v: WorldCheck): v is UnsavedWorld => (v.kind === "dirty" || v.kind === "pending") && Number.isInteger(v.entityCount);
const sameWorld = (a: CleanWorld | UnsavedWorld, b: WorldCheck, force = false) =>
  (clean(b) || (force && unsaved(b))) && (a.kind === b.kind || (force && a.kind !== "no-world" && b.kind !== "no-world")) && a.worldPath === b.worldPath && a.absPath === b.absPath && a.entityCount === b.entityCount && a.generation === b.generation;
const uncertainRead = "a read-only check was attempted, but its delivery is unknown; no save, exit or kill was sent by this check.";
const laneCloseFailure = (text: string) => ({ text: `${text} ${LANE_GUIDANCE}`, isError: true as const });

async function waitForClose(handle: RunHolder, exit?: Pinned): Promise<RunState> {
  let state = await handle.state();
  if (exit?.kind === "lost" && exit.dialog) return state;
  for (let i = 0; i < 20 && state === "running"; i++) {
    await sleep(500);
    state = await handle.state();
  }
  return state;
}

async function closeProfileRun(client: WorkbenchClient, run: Run, pin: Instance, readRecord: (run: Run) => Instance | undefined, force: boolean): Promise<Outcome> {
  const refused = (why: string) => left(`refused (${why})`, "Nothing was sent.");
  const identity = () => isDeepStrictEqual(readRecord(run), pin) ? undefined : "the launch record no longer matches";
  const initial = identity();
  if (initial) return refused(initial);
  const held = await client.holdCloseRun(run);
  if (held.kind === "gone") return ended("exited before acting", false);
  if (held.kind !== "held") return refused("the exact process could not be held");
  const handle = held.holder;
  try {
    const settled = await settleClose(client, run);
    if (settled.dialog && !force) return refused(settled.dialog);
    const notes = [settled.note ?? "", "No save was requested."];
    if (force) notes.push("force=true permits discarding unsaved changes.");
    if (identity()) return refused("the launch record no longer matches");
    if (!force) {
      const owners = pidsOn(await client.ownerProbe.listeners().catch(() => ""), client.port);
      if (!Array.isArray(owners) || owners.length !== 1 || owners[0] !== run.pid) {
        return refused("the pinned run is not the verified port owner");
      }
      if (identity()) return refused("the launch record no longer matches");
      const title = await client.worldTitle(run.pid, { created: run.created, desktop: pin.desktop });
      if (title.state !== "clean") {
        return refused(title.state === "dirty" ? "the World Editor title shows unsaved changes" : "the pinned window titles or desktop could not be read");
      }
      notes.push("The pinned World Editor title was clean.");
    }
    const before = identity();
    if (before) return refused(before);
    let lostIdentity: string | undefined;
    const authority = client.issueProfileClose(run, handle, () => (lostIdentity ??= identity()));
    let guard: ReturnType<typeof exitGuard> | undefined;
    if (!force) {
      const w = ok(await client.callPinned("EMCP_WB_EditorControl", { action: "worldInfo" }, authority, { timeout: 20_000 }));
      if (lostIdentity) return refused(lostIdentity);
      const why = !w || flag(w.prefabEditMode) !== false || flag(w.gameMode) !== false || typeof w.worldPath !== "string" ? "the open world could not be read"
        : !Number.isInteger(w.entityCount) ? NO_COUNT : undefined;
      if (why) return left(`refused (${why})`, "Only a read was sent.");
      const after = await client.worldTitle(run.pid, { created: run.created, desktop: pin.desktop });
      if (lostIdentity) return refused(lostIdentity);
      if (after.state !== "clean") {
        return left(`refused (${after.state === "dirty" ? "the World Editor title shows unsaved changes" : "the pinned window titles or desktop could not be read"})`, "Only a read was sent.");
      }
      guard = exitGuard(w!.worldPath as string, w!.entityCount);
    }
    const exit = await client.callPinned("EMCP_WB_Exit", { save: false, ...guard }, authority, { timeout: 20_000 });
    if (lostIdentity) return refused(lostIdentity);
    const refusedExit = guard && guardRefused(exit);
    if (refusedExit) return left(`refused (Workbench refused the exit: ${refusedExit})`, ...notes);
    if (exit.kind === "refused") return left("not sent", "The exit could not be sent on a verified connection.", ...notes);
    if (exit.kind === "write-failed") return left("sent, status unknown", "An exit write was attempted, but delivery could not be checked.", ...notes);
    let action = "NET API exit";
    let failedAfterSend = exit.kind === "error-reply" ? "Workbench denied the exit." : undefined;
    const state = await waitForClose(handle, exit);
    if (exit.kind === "lost" && exit.dialog) notes.push(exit.why);
    if (force && exit.kind === "answered" && state === "running") {
      if (identity()) failedAfterSend = "No kill was sent because the launch record no longer matches.";
      else {
        const kill = await handle.kill();
        if (kill.issued && kill.error) failedAfterSend = "The kill was denied.";
        else if (kill.issued) {
          action = "process handle termination";
          if (kill.state !== "exited") await waitForClose(handle);
        }
      }
    }
    if (failedAfterSend) notes.push(failedAfterSend);
    const runs = await client.runs().catch(() => undefined);
    if (!runs || runs.some((r) => !Number.isSafeInteger(r.created))) return left("sent, status unknown", `${action}: the process list could not be read completely.`, ...notes);
    if (runs.some((r) => r.pid === run.pid && r.created === run.created)) {
      return exit.kind === "lost" ? left("sent, status unknown", `${action}: the reply was lost.`, ...notes)
        : left("sent, still running", `${action}: the pinned run is still present.`, ...notes);
    }
    if (failedAfterSend) return left("sent, status unknown", `${action}: the pinned run is no longer listed, but completion was not verified.`, ...notes);
    if (await handle.state() === "running") return left("sent, status unknown", `${action}: the process list and the held process disagree.`, ...notes);
    return ended("closed", false, `${action}: the pinned run is gone.`, ...notes);
  } finally {
    if (await handle.state() === "exited") client.forgetPending(run.pid);
    handle.close();
  }
}

async function closeProfile(config: Config, client: WorkbenchClient, force: boolean, grant?: string): Promise<{ text: string; isError?: boolean }> {
  const readRecord = (run: Run) => {
    const { record } = authorizingRecord(run, { ...client.ownership(), profile: config.profile, lane: config.lane, strictRecord: true });
    if (record && record.lane === config.lane && record.port === client.port && grantMatches(record, grant)) return record;
  };
  let pids: number[];
  let candidates: Map<number, number>;
  try {
    pids = client.closePids(config);
    candidates = pids.length ? await client.closeCandidates(config, pids) : new Map();
    if ([...candidates.values()].some((created) => !Number.isSafeInteger(created))) return { text: NOTHING_SENT, isError: true };
  } catch {
    return { text: NOTHING_SENT, isError: true };
  }
  const pinned = [...candidates].flatMap(([pid, created]) => {
    const run = { pid, created };
    const pin = readRecord(run);
    return pin ? [{ run, pin }] : [];
  });
  if (!pinned.length || (await client.pinnedEndpoint()).refused !== undefined) {
    return { text: "**refused (no matching owned run on a local endpoint).** Nothing was sent.", isError: true };
  }
  const outcomes = [];
  for (const { run, pin } of pinned) outcomes.push({ pid: run.pid, ...await closeProfileRun(client, run, pin, readRecord, force) });
  return {
    text: outcomes.map((o) => `**${o.heading}.** PID ${o.pid}: ${o.detail.filter(Boolean).join(" ")}`).join("\n"),
    isError: outcomes.some((o) => o.isError),
  };
}

async function closeLane(config: Config, client: WorkbenchClient, save: boolean, force: boolean): Promise<{ text: string; isError?: boolean }> {
  const refuse = (act: string) => ({ text: laneActingRefusal(config, act)!, isError: true });
  if (save) return refuse("wb_close with save=true");
  const { authority, why } = await client.takeCloseAuthority();
  if (!authority) return laneCloseFailure(why.startsWith("Refused:") ? why : `Not closed: ${why}. Nothing was sent.`);
  const held = await client.holdPinnedClose(authority);
  if (held.kind !== "held") return refuse(`wb_close (the owned run could not be held: ${held.kind === "failed" ? held.why : held.kind})`);
  try {
    return await closeLaneHeld(client, authority, held.holder, force);
  } finally {
    if (await held.holder.state() === "exited") client.forgetPending(authority.pid);
    held.holder.close();
  }
}

async function closeLaneHeld(client: WorkbenchClient, run: PinnedAuthority, handle: RunHolder, force: boolean): Promise<{ text: string; isError?: boolean }> {
  const call = (api: string, params: Record<string, unknown>, timeout?: number) => client.callPinned(api, params, run, { timeout });
  const fail = laneCloseFailure;
  const checksOnly = (why: string) => fail(`Not closed: ${why}. Only read-only checks were sent; no save and no exit request was sent. Save or close the world in this Workbench first.`);
  const settled = await settleClose(client, run);
  if (settled.dialog) return fail(`Not closed: ${settled.dialog}\nNothing was sent.`);
  const first = await classifyWorld(client, run, call);
  if (!clean(first) && !(force && unsaved(first))) {
    if (first.kind === "unreached") return fail(`Not closed: the read-only checks could not reach this lane's Workbench (${first.why}). Nothing was sent to it.`);
    if (first.kind === "read-unknown") return fail(`Not closed: ${uncertainRead}`);
    return checksOnly(first.why);
  }
  const final = await classifyWorld(client, run, call);
  if (final.kind === "read-unknown") return fail(`Not closed: ${uncertainRead}`);
  if (!sameWorld(first, final, force)) return checksOnly(final.kind === "unreached" || final.kind === "unknown"
    ? `the final check did not confirm the world (${final.why})` : "the world changed during the close");
  const exit = await call("EMCP_WB_Exit", { save: false, ...exitGuard((final as Seen).worldPath, (final as Seen).entityCount) }, 20_000);
  if (exit.kind === "refused") return fail(`Not closed: read-only checks were sent; the exit request was not sent (${exit.why}).`);
  const refusedExit = guardRefused(exit);
  if (refusedExit) return fail(`Not closed: Workbench refused the exit: ${refusedExit}.`);
  const state = await waitForClose(handle, exit);
  if (exit.kind === "write-failed") {
    return fail(`Not closed: the exit request was attempted, but its delivery is unknown. ${state === "running" ? "The run is still present." : state === "exited" ? "The run is no longer present." : "The process state could not be read."}`);
  }
  const evidence = first.kind === "clean" ? "world was clean" : first.kind === "no-world" ? "no world open" : (first as UnsavedWorld).why;
  let discarded = unsaved(first) || unsaved(final);
  const closed = (act: string) => ({ text: `Workbench closed: ${evidence}${discarded ? "; unsaved edits were discarded (force=true)" : ""}; ${act}.` });
  const unknown = () => fail("Workbench state unknown: read-only checks and the exit request were written.");
  const dropped = () => discarded ? " Unsaved edits were discarded (force=true)." : "";
  const exited = () => {
    if (ok(exit)) return closed("exit answered");
    if (exit.kind === "lost") return { text: `Workbench exited: the exit request was written and no usable reply came back; the run is no longer present (cause not verified).${dropped()} ${LANE_GUIDANCE}` };
    if (exit.kind === "error-reply") return fail(`Workbench exited after an error reply: ${exit.why}; the run is no longer present (cause not verified).${dropped()}`);
    return fail(`Workbench exited: the exit request was written and the reply received did not confirm the exit; the run is no longer present (cause not verified).${dropped()}`);
  };
  if (state === "unknown") return unknown();
  if (state === "exited") return exited();
  const notKilled = (why: string) => fail(`Workbench is still running: the exit request was sent and the run is still present; no kill was attempted because ${why}.${exit.kind === "lost" && exit.dialog ? ` ${exit.why}` : ""}`);
  if (!force) return notKilled("force was not requested");
  const beforeKill = await classifyWorld(client, run, call);
  discarded ||= unsaved(beforeKill);
  const before = await handle.state();
  if (before === "unknown") return unknown();
  if (before === "exited") return exited();
  if (beforeKill.kind === "read-unknown") return fail(`Workbench is still running: the exit request was sent and the run is still present; no kill was attempted. Not closed: ${uncertainRead}`);
  if (!sameWorld(first, beforeKill, force)) return notKilled(clean(beforeKill) || unsaved(beforeKill) ? "the world changed during the close" : beforeKill.why);
  const whyKill = client.pinnedRefusal(run);
  if (whyKill) return notKilled(whyKill);
  const killed = await handle.kill();
  const after = await waitForClose(handle);
  if (after === "unknown") return unknown();
  if (after === "exited") {
    if (!killed.issued) return { text: `Workbench exited: the run was gone before the kill (cause not verified).${dropped()} ${LANE_GUIDANCE}` };
    if (killed.error) return fail(`Workbench exited; the kill failed (${killed.error}); the run is no longer present (cause not verified).${dropped()}`);
    return closed("ended through its process handle");
  }
  if (!killed.issued) return notKilled("the held handle reported that the run had exited");
  if (killed.error) return fail(`Workbench is still running: the exit request was sent and a kill through its process handle was attempted but failed (${killed.error}).`);
  return fail("Workbench is still running: the exit request was sent and a kill was issued through its process handle, but the run is still present.");
}

async function closeRun(config: Config, client: WorkbenchClient, run: Run, save: boolean, force: boolean): Promise<Outcome> {
  const { authority, why: refusal } = client.issuePinned("stock-close", run);
  if (!authority) return left("Not closed", `${refusal}. Nothing was sent.`);
  const held = await client.holdPinnedClose(authority);
  if (held.kind === "gone") return alreadyExited("It was gone before this call acted on it.");
  if (held.kind !== "held") {
    const why = held.kind === "other" ? "The process at this PID has another creation time than the owned run" : `The process could not be held (${held.why})`;
    return left("Not closed", `${why}. Nothing was sent.`);
  }
  try {
    return await closeHeld(config, client, authority, held.holder, save, force);
  } finally {
    if (await held.holder.state() === "exited") client.forgetPending(authority.pid);
    held.holder.close();
  }
}

async function closeHeld(config: Config, client: WorkbenchClient, run: PinnedAuthority, handle: RunHolder, save: boolean, force: boolean): Promise<Outcome> {
  const lost = client.pinnedRefusal(run);
  if (lost) return left("Not closed", `${lost}. Nothing was sent.`);

  const notes: string[] = [];
  let cut: string | undefined;
  let uncertainWrite: string | undefined;
  let dialog: string | undefined;
  const call = async <T>(apiFunc: string, params: Record<string, unknown> = {}, options: { timeout?: number } = {}): Promise<T> => {
    const r = await client.callPinned<T>(apiFunc, params, run, options);
    if (r.kind === "answered") return r.result;
    if (r.kind === "refused") cut = r.why;
    if (r.kind === "write-failed") uncertainWrite = r.why;
    if (r.kind === "lost" && r.dialog) dialog = r.why;
    const code = r.kind === "refused" ? "CONNECTION_REFUSED" : r.kind === "error-reply" ? "API_ERROR" : r.kind === "lost" && r.timeout ? "TIMEOUT" : "PROTOCOL_ERROR";
    throw new WorkbenchError(r.why, code);
  };
  const mode = async () => {
    try {
      return client.noteMode(await call("EMCP_WB_GetState"));
    } catch {
      return "unknown" as const;
    }
  };
  const settle = async () => {
    const settled = await settleClose(client, run);
    if (settled.note) notes.push(settled.note);
    dialog ??= settled.dialog;
  };
  const isGone = async () => (await handle.state()) === "exited";
  const kill = async (): Promise<{ refused: string } | (KillReport & { after: RunState; refused?: undefined })> => {
    const refused = client.pinnedRefusal(run);
    if (refused) return { refused };
    const report = await handle.kill();
    const seen = report.issued ? report.state : "exited";
    return { ...report, after: seen === "exited" ? seen : await waitForClose(handle) };
  };
  const afterKill = (k: KillReport & { after: RunState }, ...detail: string[]): Outcome => {
    const failed = k.issued && k.error ? [`The kill failed: ${k.error}.`] : [];
    if (k.after === "unknown") return left("Workbench state unknown", ...failed, ...detail);
    if (k.after === "running") return left("Workbench is still running", ...(failed.length ? failed : ["It was told to terminate through its process handle."]), ...detail);
    if (!k.issued) return alreadyExited("It was gone before this call killed it.", ...detail);
    return failed.length
      ? ended("Workbench exited; the kill failed", true, ...failed, ...detail)
      : ended("Workbench closed", false, "ended through its process handle.", ...detail);
  };

  const generation = client.layerGeneration;
  let verdict: SaveResult | undefined;
  let saveAsked = false;
  if (save) {
    await settle();
    if (dialog && !force) return left("Not closed", dialog, "Nothing was sent.");
    const stale = await client.worldStaleLine("EMCP_WB_GetState", {});
    verdict = stale
      ? { kind: "refused", text: "A refused open left the world in this Workbench unstable, so saving it could crash Workbench." }
      : await saveWorld(client, config, {
          pid: run.pid,
          call: <T>(apiFunc: string, params: Record<string, unknown> = {}, options: { timeout?: number } = {}) => {
            if (params.action === "save") saveAsked = true;
            return call<T>(apiFunc, params, options);
          },
          mode: async () => saveMode(client, await mode()),
          title: () => client.worldTitle(run.pid),
        });
  }
  const confirmed = verdict?.kind === "saved" || verdict?.kind === "clean" || verdict?.kind === "no-world";
  const saveNote = !verdict ? "No save was asked for."
    : verdict.kind === "saved" ? `World saved (${verdict.written.files.length} file(s)).`
    : verdict.kind === "clean" ? "Nothing to save: no file was written and the World Editor title shows no unsaved change."
    : verdict.kind === "no-world" ? "Nothing to save: no world is open."
    : `${saveAsked && !cut ? "The save was attempted but not confirmed" : "Saving was refused"}: ${verdict.text}`;

  const refusedConnection = async (): Promise<Outcome> => {
    if (await isGone()) return alreadyExited(saveNote, ...notes);
    const why = `${cut}.`;
    const unsent = "No exit bytes were written on the refused connection.";
    if (!force) {
      return left("Not closed", why, saveNote, unsent, "force=true may end this run through its process handle if its ownership can still be proved.", ...notes);
    }
    await settle();
    if (!confirmed) notes.push(await client.layerWarning(run.pid));
    const k = await kill();
    if (k.refused !== undefined) return left("Not closed", why, saveNote, unsent, `Not killed: ${k.refused}.`, ...notes);
    return afterKill(k, why, saveNote, unsent, ...notes);
  };
  if (uncertainWrite) return left("Not closed", uncertainWrite, saveNote, "No exit was sent.");
  if (cut) return refusedConnection();
  if (dialog && !force) return left("Not closed", dialog, saveNote, "No exit was sent.", ...notes);
  if (save && !confirmed && !force) {
    if (await isGone()) return alreadyExited(saveNote, ...notes);
    return left("Not closed", "The world was not saved.", saveNote, "No exit was sent. Save it by hand, or close with force=true to discard the unsaved changes.", ...notes);
  }

  await settle();
  if (dialog && !force) return left("Not closed", dialog, saveNote, "No exit was sent.", ...notes);
  if (!confirmed) notes.push(await client.layerWarning(run.pid));

  let guard: ReturnType<typeof exitGuard> | undefined;
  if (verdict && confirmed) {
    let changed = false;
    let unread: string | undefined;
    let checked = exitGuard();
    if (verdict.kind === "no-world") {
      const now = await mode();
      if (now === "unknown") unread = "the mode could not be read";
      else if (now !== "no_world") changed = true;
      else {
        const world = await readWorld({ call }, "");
        if ("error" in world) unread = world.error.trim();
        else if (world.info.worldPath !== "" || flag(world.info.gameMode) !== false || flag(world.info.prefabEditMode) !== false) changed = true;
        else if (!Number.isInteger(world.info.entityCount)) unread = NO_COUNT;
      }
    } else {
      const world = await readWorld({ call }, "");
      if ("error" in world) unread = world.error.trim();
      else if (world.info.worldPath !== verdict.written!.worldPath || world.info.absPath !== verdict.written!.absPath) changed = true;
      else if (!Number.isInteger(world.info.entityCount)) unread = NO_COUNT;
      else {
        checked = exitGuard(verdict.written!.worldPath, world.info.entityCount);
        const title = await client.worldTitle(run.pid);
        if (title.state === "unknown") unread = title.why;
        else changed = title.state === "dirty";
      }
    }
    if (uncertainWrite) return left("Not closed", uncertainWrite, saveNote, "No exit was sent.");
    if (cut) return refusedConnection();
    if (generation !== client.layerGeneration || (verdict.kind !== "no-world" && client.layerPending)) changed = true;
    if (changed || unread !== undefined) {
      if (!force) {
        if (await isGone()) return alreadyExited(saveNote, ...notes);
        return changed
          ? left("Not closed: the world changed during the close", saveNote, "No exit was sent.", ...notes)
          : left("Not closed", `The final check failed: ${unread}.`, saveNote, "No exit was sent.", ...notes);
      }
      notes.push(`${changed ? "The world changed during the close" : `The final check failed (${unread})`}; force=true discards what is not saved.`);
    } else guard = checked;
  }

  const exit = await client.callPinned("EMCP_WB_Exit", { save: false, ...guard }, run, { timeout: 20_000 });
  if (exit.kind === "refused") {
    cut = exit.why;
    return refusedConnection();
  }
  const refusedExit = guard && guardRefused(exit);
  if (refusedExit) return left("Not closed", `Workbench refused the exit: ${refusedExit}.`, saveNote, ...notes);
  if (exit.kind === "answered" && flag(exit.result?.saved) === undefined) notes.push("Exit save result unread.");
  const said = [save ? saveNote : "Closed without saving.", ...notes];
  let state = await waitForClose(handle, exit);
  let killed: Awaited<ReturnType<typeof kill>> | undefined;
  if (force && state !== "exited") {
    killed = await kill();
    if (killed.refused === undefined) state = killed.after;
  }
  const failure = exit.kind === "write-failed" || exit.kind === "error-reply" ? `${exit.why}.` : undefined;
  const refusedKill = killed?.refused !== undefined ? [`Not killed: ${killed.refused}.`] : [];
  if (exit.kind === "write-failed") {
    const k = killed && killed.refused === undefined && killed.issued ? (killed.error ? `Kill failed: ${killed.error}.` : "Kill issued through the process handle.") : "";
    return { ...left(state === "unknown" ? "Workbench state unknown" : "Not closed", failure!, k, state === "exited" ? "The run is no longer present." : state === "running" ? "The run is still there." : "The final state could not be read.", saveNote, ...refusedKill, ...notes), gone: state === "exited" };
  }
  if (killed && killed.refused === undefined && killed.issued) return afterKill(killed, ...(failure ? [failure] : []), ...said);
  if (state === "unknown") return left("Workbench state unknown", ...(failure ? [failure] : []), ...refusedKill, ...said);
  if (state === "running") {
    return left(
      "Workbench is still running",
      ...(failure ? [`The exit was answered with an error: ${failure}`] : []),
      ...(exit.kind === "lost" && exit.timeout ? [exit.why] : []),
      ...refusedKill,
      ...said,
      ...(force ? [] : ["It may be showing a dialog. Retry with force=true to kill it."])
    );
  }
  if (exit.kind === "error-reply") {
    return ended("Workbench exited after an error reply", true, `${failure} The run ended afterwards, cause not verified.`, ...said);
  }
  return ended("Workbench closed", false, exit.kind === "answered" ? "exit answered." : "exit sent, reply lost, run no longer present.", ...said);
}

async function closeWorkbench(config: Config, client: WorkbenchClient, save: boolean, force: boolean): Promise<{ text: string; isError?: boolean }> {
  const targets = await closeTargets(config, client);
  if (!("runs" in targets)) return targets;
  const endpoint = await client.pinnedEndpoint();
  if (endpoint.refused !== undefined) {
    return { text: `**Not closed.** Refused: ${endpoint.refused}. Nothing was sent.${notTouched(targets.others)}`, isError: true };
  }
  const done: (Outcome & { pid: number })[] = [];
  for (const run of targets.runs) done.push({ pid: run.pid, ...(await closeRun(config, client, run, save, force)) });
  const line = (o: Outcome) => o.detail.filter(Boolean).join(" ");
  const others = notTouched(targets.others);
  if (done.length === 1) {
    const [o] = done;
    return { text: `**${o.heading}.** PID ${o.pid}: ${line(o)}${others}`, isError: o.isError };
  }
  const open = done.filter((o) => !o.gone);
  const partly = open.length > 0 && done.some((o) => o.heading === "Workbench closed");
  const worst = done.find((o) => o.isError) ?? done.find((o) => o.heading === "Workbench closed") ?? done[0];
  const heading = partly ? "Workbench partly closed" : worst.heading;
  const named = partly ? ` Left untouched or still open: PID ${open.map((o) => o.pid).join(", ")}.` : "";
  const lines = done.map((o) => `PID ${o.pid}: ${o.heading}. ${line(o)}`);
  return { text: [`**${heading}.**${named}`, ...lines].join("\n") + others, isError: partly || done.some((o) => o.isError) };
}

export function registerWbLaunch(
  server: McpServer,
  config: Config,
  client: WorkbenchClient
): void {
  server.registerTool(
    "wb_launch",
    {
      description: config.profile !== undefined
        ? "Start this lane's Workbench and wait for its NET API, or share an answering run recorded for this profile on the exact project. " +
          "Pass a .gproj inside the profile's writeRoots. The project must already hold the current handlers; nothing is installed or written into any addon. " +
          "Check that nobody else is using Workbench first."
        : "Start this lane's Workbench (its own exe from the lanes file; W1 or no lane: the stock one, never in place of another lane's) on one project and install the MCP handler scripts into that addon " +
          "(on lanes W2 to W9 nothing is installed or written: the project must already hold the current handlers, installed with wb_handlers from a W1 session) " +
        "(Scripts/WorkbenchGame/EnfusionMCP/), then wait for the NET API. It reports ready only once the port is owned by the Workbench it started. In a git repo it first adds that folder to the " +
        "repo's local exclude file (.git/info/exclude) and refuses if handler files are committed. Pass gprojPath; without it the server " +
        "picks ENFUSION_DEFAULT_MOD or the first .gproj under the project path, never one in ENFUSION_PROTECTED_ADDONS. " +
        "A protected gprojPath opens only when it already holds the handlers (nothing is written into it); otherwise it is refused. If a Workbench already answers on " +
        "the NET API, nothing is started or closed. When gprojPath is a different project than the one that Workbench has open, " +
        "wb_launch refuses and names it (PID, project, started by wb_launch or not). With the same project, or without gprojPath, " +
        "it shares that Workbench and says which one answers. If the project it has open cannot be read, it shares it and says " +
        "\"project unknown\". On lanes W2 to W9 only the lane's owned Workbench (this lane's exe, alone on the port, recorded by " +
        "wb_launch) is shared but sharing does not grant pinned sends; anything else on the port is refused by name. If one of this lane is running but not answering it refuses to start another (another lane's Workbench does not), and it starts only when nothing listens on the " +
        "lane's port and the lane's own exe and the game folder can be told. It refuses when another running Workbench has the addon folder open or its project cannot be read, " +
        "or when a handler or git exclude write would go through a link. Starts on this PC come one at a time and at least 2 s apart, so the reply names the wait. A launch is refused, before anything is written or started, when the " +
        "project or one of its dependencies exists as two copies with the same GUID in the -addonsDir folders (addonsDirs, else ENFUSION_ADDONS_DIR), " +
        "or when under 4 GB of memory is free; under 9 GB free it starts and the reply carries a warning. Check that nobody else is using Workbench first. When done, call wb_cleanup to remove the " +
        "handler scripts from the mod before the user publishes.",
      inputSchema: {
        grant: z.string().min(1).optional().describe("Opaque booking proof for a profile launch. Ignored on stdio."),
        gprojPath: z
          .string()
          .optional()
          .describe(config.profile !== undefined
            ? "Required in a profile session: absolute, on-disk path to a .gproj file inside its writeRoots. Install current handlers from a stdio W1 session first."
            : "Path to a .gproj file to open directly. Skips the Workbench launcher screen and goes straight " +
            "into the World Editor. Handler scripts are copied into the mod so all wb_* tools work; a protected addon " +
            "(ENFUSION_PROTECTED_ADDONS) is never written to and must already hold them. " +
            "If omitted, the server falls back to ENFUSION_DEFAULT_MOD or the first .gproj it finds that is not protected."
          ),
        unattended: z
          .boolean()
          .optional()
          .describe(
            "Start Workbench with -noThrow, which Bohemia documents as disabling error message dialogs (asserts, crashes). " +
            "Untested on a GUI Workbench and on Script Authorization prompts; use only for unattended runs."
          ),
        worldPath: z
          .string()
          .optional()
          .describe(
            "A world (.ent) of the opened project to load in the World Editor at start (-wbModule=WorldEditor -run -load). " +
            "Needs gprojPath or ENFUSION_DEFAULT_MOD. Only on a fresh start: a running Workbench does not switch worlds."
          ),
        addonsDirs: z
          .array(z.string())
          .optional()
          .describe(
            "Folders for -addonsDir on this launch (read only), in place of ENFUSION_ADDONS_DIR (an empty list [] counts as omitted: ENFUSION_ADDONS_DIR applies); each an existing absolute folder, not a drive root (on Windows with a drive letter, no UNC), with no quote or comma. " +
            "Use a mission folder that holds the addon and junctions to its dependencies to load that copy and no other. " +
            "Only on a fresh start: a running or starting Workbench keeps its own, and the reply says addonsDirs was not applied."
          ),
        waitSeconds: z
          .number()
          .int()
          .min(10)
          .max(600)
          .optional()
          .describe("How long to wait for the NET API after the start, in seconds (default 90, or 300 with worldPath). The reply comes within 80 s: a longer start answers still loading, and calling wb_launch again with the same arguments waits on the same start."),
        "-emcpRun": z.never().optional().describe("Reserved for wb_launch."),
      },
    },
    async (args) => (config.profile !== undefined ? await launch(args) : withCause(await launch(args)))
  );
  async function launch({ gprojPath, unattended, worldPath, addonsDirs, waitSeconds, grant }: { gprojPath?: string; unattended?: boolean; worldPath?: string; addonsDirs?: string[]; waitSeconds?: number; grant?: string }) {
      const held = heldLane(config, "wb_launch");
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      const profile = config.profile !== undefined;
      const reply = (label: string, text: string, isError = false) => ({
        content: [{ type: "text" as const, text: `**${label}**\n\n${text}` }],
        ...(isError && { isError: true }),
      });
      let booking: LaunchGrant | undefined;
      if (profile) {
        const selected = profileGrant(grant);
        if (selected.refusal !== undefined) return reply("Refused", `${selected.refusal} Nothing started.`, true);
        booking = launchGrant(selected.proof);
      }
      try {
        const badDirs = addonsDirs ? addonsDirsError(addonsDirs) : null;
        if (badDirs) return profile ? reply("Refused", badDirs, true) : { content: [{ type: "text" as const, text: badDirs }], isError: true };
        const who = !profile && !isLiftedLane(config) && (await client.ping()) ? await client.answeringWorkbench(gprojPath) : undefined;
        if (who?.refuse) {
          return { content: [{ type: "text" as const, text: `${who.refuse}${formatConnectionStatus(client)}` }], isError: true };
        }
        const extra = (booking ? [addonsDirs, waitSeconds, booking] : waitSeconds ? [addonsDirs, waitSeconds] : addonsDirs ? [addonsDirs] : []) as [string[]?, number?, LaunchGrant?];
        const key = gprojPath ? resolve(gprojPath).toLowerCase() : "";
        const args = JSON.stringify([worldPath ?? "", addonsDirs ?? [], unattended ?? false]);
        const owner = profile ? {} : client;
        if (who) dropLate(key, owner);
        else if (keptOther(key, args, owner)) {
          return reply("Launch refused", "A start of this addon with other worldPath, addonsDirs or unattended values is still running. Call wb_launch with the same arguments to wait for it. Nothing was written or started.", true);
        }
        let started = false;
        const start = async (): Promise<LaunchResult & { unready?: string }> => {
          started = true;
          const r = await client.ensureRunning(gprojPath, unattended, worldPath, ...extra);
          return !profile && r.outcome === "launched" ? { ...r, unready: await readyRefusal(client) } : r;
        };
        let result: LaunchResult & { unready?: string } = who ? { outcome: "already-running", line: who.line }
          : await answerInTime(key, start, undefined, owner, args) ?? await stillLoading(client);
        if (!who && !started && !profile && result.outcome === "launched") {
          const unready = await readyRefusal(client);
          if (unready && (await client.probeMode()) === "not_running") result = await answerInTime(key, start, undefined, owner, args) ?? await stillLoading(client);
          else result = { ...result, unready };
        }
        if (result.outcome === "identity-unproven") return reply("Spawned, identity unproven", result.note, true);
        if (result.outcome === "not-ready") return reply("Spawned, not ready", result.note, true);
        if (result.outcome === "exited-before-answering") return reply("Spawned, exited before answering", result.note, true);
        if (result.outcome === "spawn-unknown") {
          if (profile) return reply("Spawn outcome unknown", result.note ?? "", true);
          return { content: [{ type: "text" as const, text: `**Not ready: spawn outcome unknown**\n\n${result.note ?? ""}${formatConnectionStatus(client)}` }], isError: true };
        }
        const running = result.outcome === "already-running";
        if (result.unready) return reply("Spawned, not ready", result.unready, true);

        const opened = gprojPath ? resolve(gprojPath) : result.outcome === "launched" ? result.gproj : undefined;
        if (result.outcome === "launched") config.launchedAddonsDirs = result.addonsDirs;
        else if (opened && !(config.launchedGproj && sameRealPath(opened, config.launchedGproj))) config.launchedAddonsDirs = undefined;
        if (opened) {
          config.defaultMod = basename(dirname(opened));
          config.launchedGproj = opened;
        } else if (!running) {
          config.launchedGproj = undefined;
        }

        if (profile) {
          if (result.outcome === "already-running") {
            return reply("Shared", [result.line, worldPath && "worldPath was not opened: a running Workbench does not switch worlds here.", result.note].filter(Boolean).join("\n\n"));
          }
          if (result.outcome === "launched" && result.run) {
            return reply("Ready and owned", [
              `PID ${result.run.pid}, creation time ${result.run.created}. Nothing was written into any addon.`,
              worldPath && `World requested at start: ${worldPath}.`, result.note,
            ].filter(Boolean).join("\n\n"));
          }
          return reply("Spawned, identity unproven", "The launch did not return a verified process identity.", true);
        }
        const worldStale = await client.worldStaleLine("EMCP_WB_GetState", {});
        const tools = worldStale ? WORLD_STALE_TOOLS : isLiftedLane(config) ? LANE_TOOLS : "All `wb_*` tools are available.";
        if (result.outcome === "already-running") {
          const notOpened = worldPath
            ? "\n\nworldPath was not opened: a running Workbench does not switch worlds here. Open it with **wb_open_resource**, or close Workbench and launch again."
            : "";
          const applied = result.note ?? (addonsDirs?.length ? ADDONS_DIRS_NOT_APPLIED("Workbench is already running") : undefined);
          const notApplied = applied ? `\n\n${applied}` : "";
          return {
            content: [
              {
                type: "text" as const,
                text: `**Workbench Already Running**: NET API is responding. ${tools}\n\n${result.line}${notOpened}${notApplied}${formatConnectionStatus(client)}`,
              },
            ],
          };
        }

        const modDir = gprojPath ? dirname(resolve(gprojPath)) : null;
        const isProtected = result.outcome === "launched" && !!result.protected;
        let staleLine = "";
        if (isProtected) {
          try {
            const stale = client.staleHandlers(modDir!);
            if (stale.length) staleLine = `\n\n**Warning:** stale handlers, refresh by hand (missing or different from the bundled copy): ${stale.join(", ")}`;
          } catch (e) {
            staleLine = `\n\n**Warning:** the handlers could not be compared with the bundled copy: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        const note = isProtected
          ? `\n\nProtected addon: handlers already present, nothing written.${staleLine}`
          : modDir && !isLiftedLane(config)
          ? `\n\nNote: Handler scripts were copied to ${modDir}/Scripts/WorkbenchGame/EnfusionMCP/. ` +
            `Call **wb_cleanup** with the mod directory path when done to remove them before publishing.`
          : "";
        const world = worldPath ? `\n\nWorld requested at start: ${worldPath}. Confirm it loaded with **wb_state**.` : "";

        return {
          content: [
            {
              type: "text" as const,
              text: `**Workbench Ready**: launched, ${isProtected || isLiftedLane(config) ? "handler scripts present, " : "handler scripts installed, "}NET API responding. ${tools}${world}${note}${result.note ? `\n\n${result.note}` : ""}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (profile) {
          if (/^Workbench (?:started, then ended|started; cleanup unresolved):/.test(msg)) {
            return { content: [{ type: "text" as const, text: msg }], isError: true };
          }
          return reply("Refused", msg.replace(/^Refused: /, ""), true);
        }
        const verbatim = (e as { verbatim?: boolean } | null)?.verbatim;
        const heading = (e as { notReady?: boolean } | null)?.notReady ? "**Not ready**" : "**Launch Failed**";
        return {
          content: [
            {
              type: "text" as const,
              text: verbatim ? msg : `${heading}\n\n${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
  }

  server.registerTool(
    "wb_close",
    {
      description: config.profile !== undefined
        ? "Close only an owned Workbench recorded for this profile and lane, with the matching booking proof. W2 to W9 refuse every close. " +
          "Never saves. Omit save or pass false; without force, the pinned Workbench windows must show a clean world. " +
          "Force can discard changes. A connection that cannot be verified receives nothing and does not authorize a kill."
        : "Close a Workbench that wb_launch started (recorded with its PID and exact start time, so the record survives an MCP restart): " +
        "on W1 and with no lane each owned run of the stock executable recorded for this NET API port. " +
        "On lane copies, save=false is required and only a run started by wb_launch in this session may close. Read-only checks before the exit and any kill must show no world or the same clean world; with force=true the same world may show unsaved changes or an unsaved layer, which are discarded, and the reply says so. An unreadable title still refuses. " +
        "Any other Workbench, including one started by another MCP session that is still running, is refused and left running. " +
        "Every request goes only to that process: its handle is held, and each connection is checked to be served by it before any byte is written. No window message is sent. " +
        "On W1 and with no lane, by default saves the open world first and exits only when the save is confirmed: the world's .ent or a layer file was written and either Save() returned true or the World Editor title then shows no unsaved change, " +
        "nothing was written and that title is clean, or no world is open. The world is read again right before the exit. " +
        "Otherwise (an unnamed world, play mode, prefab edit mode, a packed world, a world file in the game or Tools folders or the Workshop cache, a world left unstable by a refused open, " +
        "an unreadable title, folder or reply, or a connection that cannot be verified) it does not close. " +
        "force=true then closes and discards the unsaved edits, and ends the process through its handle if it does not exit or its connection cannot be verified. " +
        "On W1 and with no lane, save=false closes without saving and without a check: Workbench asks nothing, and the unsaved edits are lost. " +
        "The exit request names the world the last check saw clean, and Workbench exits only while that world is open, no edit is running and the entity count is unchanged; " +
        "a property edit made between the last check and the exit is not detected. " +
        "When a layer made with wb_layers has not been saved, a close that does not save adds a line that the layer is dropped. " +
        `A close first waits until ${PLAY_SETTLE_MS / 1000} s have passed since a successful wb_stop, or since a mode check found edit mode after Play (made before wb_play, wb_stop, wb_save, scenario_create and the editing actions of wb_clipboard, wb_component, wb_entity_create, wb_entity_delete, wb_entity_duplicate, wb_entity_modify, wb_execute_action, wb_layers, wb_localization, wb_prefabs, wb_resources and wb_script_editor).`,
      inputSchema: z.object({
        save: config.profile !== undefined
          ? z.boolean().optional().describe("Omit or pass false to close without saving; a clean title is required unless forced")
          : z.boolean().default(true).describe(isLiftedLane(config)
            ? "Use false on lane copies, where the world is still checked."
            : "Save the open world and confirm it before exiting (default true); false discards unsaved changes without a check"),
        ...(config.profile !== undefined && { grant: z.string().min(1).optional().describe("Opaque booking proof used for the profile launch. Defaults to the server grant when set.") }),
        force: z
          .boolean()
          .default(false)
          .describe(config.profile === undefined && isLiftedLane(config)
            ? "Discard unsaved edits of the checked world and allow ending the owned process through its handle. On lane copies this still requires an exit request and fresh evidence of no world or the same readable world."
            : "Discard unsaved changes when the save is refused or unconfirmed, and end the owned process through its handle if it does not exit or its connection cannot be verified"),
      }).strict(),
    },
    async ({ save, force, grant }) => {
      const held = heldLane(config, "wb_close");
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      if (config.profile !== undefined) {
        const refusal = profileLaneCloseRefusal(config);
        if (refusal) return { content: [{ type: "text" as const, text: refusal }], isError: true };
        if (save === true) {
          return { content: [{ type: "text" as const, text: "**refused (saving is not available under a profile).** Save in Workbench or from a stdio session first. Nothing was sent." }], isError: true };
        }
        const selected = profileGrant(typeof grant === "string" ? grant : undefined);
        if (selected.refusal !== undefined) {
          return { content: [{ type: "text" as const, text: `**refused (booking proof).** ${selected.refusal} Nothing was sent.` }], isError: true };
        }
        const r = await closeProfile(config, client, force, selected.proof);
        return { content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true as const } : {}) };
      }
      const r = isLiftedLane(config)
        ? await closeLane(config, client, save ?? true, force)
        : await closeWorkbench(config, client, save ?? true, force);
      return { content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true as const } : {}) };
    }
  );

  server.registerTool(
    "wb_cleanup",
    {
      description:
        "Remove the temporary EnfusionMCP handler scripts from mod directories. " +
        "Removes the MCP's own EMCP_* handler files from addons; other scripts in that folder stay. " +
        "Call this after finishing Workbench work and before the user publishes their mod. " +
        "Handlers are injected into whichever mod is open at the time, so they accumulate across " +
        "unrelated addons over many sessions: call with NO arguments to list every addon that " +
        "currently has them (safe, read-only), then pass all=true to clear them all, or modDir to " +
        "clear just one. Safe to call even if scripts were never installed. Under an HTTP profile only the list runs; removal is refused.",
      inputSchema: {
        modDir: z
          .string()
          .optional()
          .describe("Path to a single mod's root directory (the folder containing the .gproj file). Omit to list, or use with all=true to clear everything."),
        all: z
          .boolean()
          .optional()
          .describe("Remove handler scripts from EVERY addon that has them. Run with no arguments first to see the list."),
      },
    },
    async ({ modDir, all }) => {
      const held = modDir || all ? laneActingRefusal(config, "wb_cleanup removal") : undefined;
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      if ((modDir || all) && config.profile !== undefined) {
        return { content: [{ type: "text" as const, text: "**Not done.** wb_cleanup does not remove handlers in profile mode (HTTP profiles); run it from a stdio session." }], isError: true };
      }
      const reply = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }],
        ...(isError ? { isError: true as const } : {}),
      });
      const clean = async (modDirs: string[], named: boolean) => {
        try {
          return await client.cleanupHandlers(modDirs, { named });
        } catch (e) {
          return refused(e);
        }
      };
      try {
        if (!modDir && !all) {
          const installed = await client.listInstalledHandlerMods();
          if (installed.length === 0) {
            return reply(`**No handler scripts installed** in any addon under the configured project path. Nothing to clean.`);
          }
          const lines = [
            `**Handler scripts are installed in ${installed.length} addon${installed.length === 1 ? "" : "s"}**`,
            ``,
            `These are injected automatically so Workbench compiles the NET API handlers. They are`,
            `harmless locally, but they ship with the mod if it is published.`,
            ``,
            ...installed.map((m) => `- \`${m.modDir}\` *(${m.problem ? `not inspected: ${m.problem}` : `${m.fileCount} files`}${m.protected ? ", protected: kept" : ""})*`),
            ``,
            `Pass \`all: true\` to remove them from all ${installed.length}, or \`modDir\` for a single one.`,
          ];
          return reply(lines.join("\n"));
        }

        if (all) {
          const o = await clean(await client.projectAddons(true), false);
          if ("refusal" in o) return reply(o.refusal, true);
          const r = cleanupReply(o, "**Nothing to clean**\n\nNo addon under the project path has handler scripts.", (n) =>
            `Handler files removed from ${n} addon${n === 1 ? "" : "s"}.`
          );
          return reply(r.text, r.isError);
        }

        const resolvedModDir = resolve(modDir!);
        if (!existsSync(resolvedModDir)) return reply(refusal(`**Error:** Directory not found: ${modDir}`), true);
        if (!readdirSync(resolvedModDir).some((f) => f.endsWith(".gproj"))) {
          return reply(refusal(`**Error:** "${resolvedModDir}" does not appear to be a mod directory (no .gproj file found). Provide the mod root directory containing the .gproj file.`), true);
        }
        if (client.isProtectedMod(resolvedModDir)) {
          return reply(refusal(`${resolvedModDir} is a protected addon (ENFUSION_PROTECTED_ADDONS); its handler scripts are kept.`), true);
        }
        const o = await clean([resolvedModDir], true);
        if ("refusal" in o) return reply(o.refusal, true);
        const r = cleanupReply(
          o,
          "**No Cleanup Needed**\n\nHandler scripts were not present in the mod directory.",
          () => `EnfusionMCP handler files removed from the mod. For a release check, run **release_audit**.`
        );
        return reply(r.text, r.isError);
      } catch (e) {
        return reply(refused(e).refusal, true);
      }
    }
  );

  server.registerTool(
    "wb_handlers",
    {
      description:
        "Default action: status. Install, remove or check the MCP handler scripts (EMCP_*.c in Scripts/WorkbenchGame/EnfusionMCP/) in one addon. " +
        "The only tool that may write them into a protected addon (ENFUSION_PROTECTED_ADDONS, e.g. a CRF clone); wb_launch " +
        "and wb_cleanup never do. Ask the user before install or remove. install: refuses game/Tools installs and Workshop " +
        "caches, and git repos where handler files are committed; adds the folder to the repo's local .git/info/exclude; " +
        "copies missing and stale handlers. remove: deletes only EMCP_* files. Other files in that folder are never touched. " +
        "status (read only): missing, stale and current handlers, exclude and tracked state. Under an HTTP profile install and remove are refused. Workbench registers handlers only " +
        "at start: restart it after install.",
      inputSchema: {
        action: actionArg(["install", "remove", "status"], "status"),
        gprojPath: z.string().describe("Path to the addon's .gproj file"),
      },
    },
    async ({ action, gprojPath }) => {
      const held = action === "status" ? undefined : laneActingRefusal(config, `wb_handlers ${action}`);
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      if (action !== "status" && config.profile !== undefined) {
        return { content: [{ type: "text" as const, text: `**Not done.** wb_handlers ${action} does not run in profile mode (HTTP profiles); run it from a stdio session.` }], isError: true };
      }
      const reply = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }],
        ...(isError ? { isError: true as const } : {}),
      });
      const gproj = resolve(gprojPath);
      if (!gproj.toLowerCase().endsWith(".gproj") || !existsSync(gproj)) {
        return reply(`**Error:** Not found or not a .gproj file: ${gprojPath}`, true);
      }
      const modDir = dirname(gproj);
      const prot = client.isProtectedMod(modDir) ? " (protected)" : "";
      const gitLine = () => {
        try {
          const g = handlerGitState(modDir);
          return !g ? "not a git repo" : `ignored by git: ${g.ignored ? "yes" : "no"}; tracked handler files: ${g.tracked.length ? g.tracked.join(", ") : "none"}`;
        } catch {
          return "git not found on PATH";
        }
      };
      try {
        if (action === "install") {
          const r = await client.writeHandlers(modDir);
          const lines = [
            `**Handlers installed** in ${modDir}${prot}: ${r.written.length} file(s) written` +
              (r.replaced.length ? `, ${r.replaced.length} stale replaced (${r.replaced.join(", ")})` : "") +
              `, ${r.current.length} already current.`,
            r.gitNote ?? `Git: ${gitLine()}.`,
            r.extra.length ? `Not touched: EMCP_* files not in this MCP version: ${r.extra.join(", ")}.` : "",
            r.written.length ? "Restart Workbench for new handlers to register." : "",
          ];
          return reply(lines.filter(Boolean).join("\n\n"));
        }
        if (action === "remove") {
          const o = await client.cleanupHandlers([modDir], { allowProtected: true, named: true }).catch(refused);
          if ("refusal" in o) return reply(o.refusal, true);
          const r = cleanupReply(
            o,
            `**No Cleanup Needed**\n\nNo handler files in ${modDir}${prot}.`,
            () => `**Handlers removed** from ${modDir}${prot}: ${o.deleted.length} EMCP_* file(s) deleted; other files and the exclude line are kept.`,
            false
          );
          return reply(r.text, r.isError);
        }
        const f = client.handlerFiles(modDir);
        return reply([
          `**Handler status** for ${modDir}${prot}`,
          `- current: ${f.current.length}`,
          `- stale (differs from this MCP version): ${f.stale.length ? f.stale.join(", ") : "none"}`,
          `- missing: ${f.missing.length ? f.missing.join(", ") : "none"}`,
          `- other EMCP_* files: ${f.extra.length ? f.extra.join(", ") : "none"}`,
          `- git: ${gitLine()}`,
        ].join("\n"));
      } catch (e) {
        return reply(`**${action} refused or failed**\n\n${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );
}

const refusal = (why: string) => `**Cleanup refused**\n\n${why}\n\nNothing was deleted.`;
const refused = (e: unknown) => ({ refusal: refusal(e instanceof Error ? e.message : String(e)) });

function cleanupReply(o: CleanupOutcome, nothing: string, complete: (addons: number) => string, perAddon = true): { text: string; isError: boolean } {
  const addons = new Map<string, string[]>();
  for (const d of o.deleted) addons.set(d.modDir, [...(addons.get(d.modDir) ?? []), d.name]);
  const notes = [
    o.kept.length ? `Left in place (not a regular file):\n${o.kept.map((k) => `- \`${k}\``).join("\n")}` : "",
    o.skipped.length ? `**Kept (protected, ENFUSION_PROTECTED_ADDONS):**\n${o.skipped.map((k) => `- \`${k}\``).join("\n")}` : "",
  ];
  const text = (...parts: string[]) => [...parts, ...notes].filter(Boolean).join("\n\n");
  const f = o.failed;
  if (!f) {
    if (!o.deleted.length) return { text: text(nothing), isError: false };
    const list = [...addons].map(([dir, names]) => `- \`${dir}\`: ${names.length} file(s)`).join("\n");
    return { text: text("**Cleanup Complete**", complete(addons.size), perAddon ? list : ""), isError: false };
  }
  const confirmed = [...addons].map(([dir, names]) => `- \`${dir}\`: ${names.join(", ")}`).join("\n");
  const done = o.deleted.length ? `Removed and confirmed:\n${confirmed}` : "";
  const rest = f.notTried.length ? `Not tried:\n${f.notTried.map((p) => `- ${p}`).join("\n")}` : "";
  if (f.unknown) {
    return { text: text("**Cleanup outcome unknown**", `${f.path}: ${f.why}. It may or may not have been removed.`, done, rest), isError: true };
  }
  if (o.deleted.length) return { text: text("**Cleanup partly done**", `${f.path}: ${f.why}.`, done, rest), isError: true };
  return { text: text(refusal(`${f.path}: ${f.why}.`), rest), isError: true };
}
