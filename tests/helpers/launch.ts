import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaneProcess, StartHolder, StartRequest } from "../../src/utils/lane-process.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";

const gameDir = mkdtempSync(join(tmpdir(), "emcp-game-"));
mkdirSync(join(gameDir, "addons"));

export const nobody: LaneProcess = { answer: "none", noneReason: "no-listener", reason: "nothing listens" };
export const owned = (pid: number, created = 1, more: { cmd?: string } = {}): LaneProcess => ({
  answer: "owned", pid, exe: "C:\\w.exe", cmd: more.cmd ?? "", created,
});

export function fakeClock(start = 100_000) {
  const clock = { at: start, now: () => clock.at, mono: () => clock.at, sleep: async (ms: number) => void (clock.at += ms) };
  return clock;
}
export const noWait = () => ({ now: () => Date.now(), mono: (() => { let t = 0; return () => (t += 1_000); })(), sleep: async () => {} });

export function laneSpawn(c: WorkbenchClient, run: { pid: number; created: number; exe: string }, report?: Awaited<ReturnType<StartHolder["spawn"]>>, onSpawn?: () => void) {
  const laneState = c.laneState;
  let started = false;
  if (!onSpawn) c.laneState = () => started ? laneState() : Promise.resolve(nobody);
  c.runs = async () => [];
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.launchClock = noWait();
  c.preflightProbe = { ...c.preflightProbe, platform: "linux" };
  c.launchEvidence = async () => undefined;
  c.launchIdentity = async (pid) => pid === run.pid ? { state: "present", identity: run } : { state: "unknown" };
  c.startLock = async () => ({
    alive: () => true,
    close: () => {},
    spawn: async () => {
      started = true;
      onSpawn?.();
      return report ?? { kind: "spawned", pid: run.pid, created: run.created, image: run.exe };
    },
  });
  return async <T>(launch: () => Promise<T>): Promise<T> => {
    const now = Date.now;
    Date.now = () => run.created;
    try {
      return await launch();
    } finally {
      Date.now = now;
      c.laneState = laneState;
    }
  };
}

export const fakePingRun = async (c: WorkbenchClient): Promise<void> => {
  await (c as unknown as { rawCall: (f: string, p: object, o: object) => Promise<unknown> }).rawCall("EMCP_WB_Ping", {}, { timeout: 3000 });
};

export function stubHolder(onSpawned: (pid: number) => void = () => {}, read: "now" | "process" = "now"): StartHolder {
  return {
    alive: () => true,
    close: () => {},
    async spawn({ exe, args, cwd }: StartRequest) {
      const { spawn } = await import("node:child_process");
      const { workbenchEnv } = await import("../../src/workbench/cli.js");
      const child = spawn(exe, args, { cwd, detached: true, stdio: "ignore", env: workbenchEnv() });
      child.on("error", () => {});
      if (!child.pid) return { kind: "failed" as const, why: "the start returned no PID" };
      const { processInfoAsync } = await import("../../src/utils/process.js");
      const info = read === "process" ? await processInfoAsync(child.pid) : { pid: child.pid, created: Date.now() };
      onSpawned(child.pid);
      return { kind: "spawned" as const, pid: child.pid, ...(info?.pid === child.pid && Number.isFinite(info.created) ? { created: info.created } : {}) };
    },
  };
}

export function stubLaunch(c: WorkbenchClient, read: "now" | "process" = "now", exe = "C:\\Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe") {
  let run: number | undefined;
  let created: number | undefined;
  c.ownExe = () => ({ exe, id: "stub" });
  (c as unknown as { findGameDir: () => string }).findGameDir = () => gameDir;
  c.probeMode = async () => "edit";
  c.runs = async () => [];
  c.launchClock = noWait();
  c.startLock = async () => {
    const holder = stubHolder((pid) => (run = pid), read);
    return { ...holder, spawn: async (req) => {
      const result = await holder.spawn(req);
      if (result.kind === "spawned") created = result.created;
      return result;
    } };
  };
  c.launchIdentity = async (pid) => {
    const { isAlive } = await import("../../src/utils/process.js");
    if (pid !== run || (read === "process" && !isAlive(pid))) return { state: "absent" };
    return created === undefined ? { state: "unknown" } : { state: "present", identity: { pid, created, exe } };
  };
  c.launchEvidence = async () => undefined;
  c.pingRun = () => fakePingRun(c);
  const ping = c.ping.bind(c);
  c.ping = async () => (run !== undefined || (await c.laneState()).answer !== "none") && ping();
  c.laneState = async () => {
    const { isAlive } = await import("../../src/utils/process.js");
    if (run === undefined || (read === "process" && !isAlive(run))) return nobody;
    const { WORKBENCH_INSTANCES, pidInstanceFile, readInstance } = await import("../../src/utils/instances.js");
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, run));
    return record?.created !== undefined && record.ownerCreated !== undefined
      ? { ...owned(run, record.created), exe }
      : { answer: "foreign", pid: run, reason: `port ${c.port} is held by PID ${run}: no launch record` };
  };
  return c;
}
export function installFixture(root: string): { exe: string; gameDir: string } {
  const exe = join(root, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe");
  mkdirSync(join(root, "Tools", "Workbench"), { recursive: true });
  if (!existsSync(exe)) writeFileSync(exe, "x");
  const gameDir = join(root, "Arma Reforger");
  mkdirSync(join(gameDir, "addons"), { recursive: true });
  return { exe, gameDir };
}
