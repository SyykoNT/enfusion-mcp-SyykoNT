import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import { watchAction, type WatchToolDeps } from "../../src/tools/wb-watch-tool.js";
import { pidInstanceFile, readLaunchRecord } from "../../src/utils/instances.js";
import { readWatchState, readWatchLock } from "../../src/watchdog/wb-watch.js";
import { processVerdict, readProcessIdentity, type IdentityRead } from "../../src/utils/process.js";
import { holdProcess } from "../../src/watchdog/probe.js";

const failed = vi.hoisted(() => new Map<string, string | undefined>());
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: ((file: string, ...args: unknown[]) => {
      if (failed.has(file)) throw Object.assign(new Error("fixture read failed"), { code: failed.get(file) });
      return Reflect.apply(fs.readFileSync, fs, [file, ...args]);
    }) as typeof fs.readFileSync,
  };
});

const dirs: string[] = [];
afterEach(() => {
  failed.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const dir = () => {
  const root = mkdtempSync(join(tmpdir(), "emcp-watch-state-"));
  dirs.push(root);
  return root;
};
const workbench = { pid: 19524, created: 42, exe: "C:\\ArmaReforgerWorkbenchSteamDiag.exe" };
const watcher = { pid: 600, created: 33, exe: "C:\\node.exe" };

function watching(change: (file: string) => void, verdict: IdentityRead = { state: "absent" }) {
  const stateDir = dir();
  const file = join(stateDir, `${workbench.pid}.json`);
  const lock = join(stateDir, `${workbench.pid}.lock`);
  let holder = watcher.pid;
  writeFileSync(lock, `${holder}`);
  writeFileSync(file, JSON.stringify({
    auto: true, pid: workbench.pid, watcherPid: watcher.pid, owned: false, since: 1, updated: 1, actions: [],
    lastLines: [], dismiss: "never", autoRecover: false, state: "ok",
  }));
  const d: WatchToolDeps = {
    stateDir, owned: () => false, alive: (p) => p === holder, settleMs: 0,
    base: { host: "127.0.0.1", port: 5775 },
    proc: (pid) => pid === watcher.pid ? { ...watcher, ppid: 1, cmd: `wb-watch --pid ${workbench.pid}` }
      : pid === workbench.pid ? { ...workbench, ppid: 1, cmd: workbench.exe } : undefined,
    identity: async () => verdict,
    kill: vi.fn(() => { change(file); }),
    start: vi.fn(() => {
      holder = 700;
      writeFileSync(lock, String(holder));
      return holder;
    }),
  };
  return { d, file, lock };
}

const cases: [string, string, (file: string) => void, IdentityRead?][] = [
  ["malformed", "unknown", (f) => writeFileSync(f, "{")],
  ["EPERM", "unknown", (f) => failed.set(f, "EPERM")],
  ["EIO", "unknown", (f) => failed.set(f, "EIO")],
  ["unproved end", "not confirmed", () => {}, { state: "unknown" }],
  ["image mismatch", "not confirmed", () => {}, { state: "present", identity: { ...watcher, exe: "C:\\other.exe" } }],
];
describe.each(["stop", "start"] as const)("%s keeps both files", (action) => {
  it.each(cases)("when post-request evidence is %s", async (_case, reason, change, verdict) => {
    const { d, file, lock } = watching(change, verdict);
    const reply = await watchAction({ action, pid: workbench.pid }, d);
    expect({ state: existsSync(file), holder: existsSync(lock) && readFileSync(lock, "utf8") })
      .toEqual({ state: true, holder: String(watcher.pid) });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain(reason);
    expect(d.kill).toHaveBeenCalledOnce();
    expect(d.start).not.toHaveBeenCalled();
  });
});

it.each(["stop", "start"] as const)("keeps the %s removal path when state is absent after the confirmed end", async (action) => {
  const { d, file, lock } = watching((p) => unlinkSync(p));
  expect((await watchAction({ action, pid: workbench.pid }, d)).isError).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(lock)).toBe(action === "start");
});

it("distinguishes typed launch, state and PID-lock reads from malformed or unreadable input", () => {
  const { d, file, lock } = watching(() => {});
  const launch = pidInstanceFile(d.stateDir, workbench.pid);
  const read = () => readLaunchRecord(launch, workbench.pid).kind;
  expect(read()).toBe("absent");
  mkdirSync(launch);
  expect(read()).toBe("malformed");
  rmSync(launch, { recursive: true });
  expect(read()).toBe("absent");
  writeFileSync(launch, "{}");
  expect(read()).toBe("malformed");
  writeFileSync(launch, JSON.stringify({
    ...workbench, ownerPid: 3, ownerCreated: 2, ownerStartedAt: 2, kind: "workbench", name: "x", port: 5775, startedAt: 41,
  }));
  expect(read()).toBe("record");
  for (const code of ["EPERM", "EIO", undefined]) {
    for (const p of [launch, file, lock]) failed.set(p, code);
    expect(read()).toBe("unreadable");
    expect(readWatchState(d.stateDir, workbench.pid).kind).toBe("unreadable");
    expect(readWatchLock(lock).kind).toBe("unreadable");
  }
});

it("requires a successful exact PID query and distinguishes absence and image mismatch from replacement", async () => {
  const result = async (value: unknown) => processVerdict(workbench, await readProcessIdentity(workbench.pid, async () => JSON.stringify(value)));
  const row = { ProcessId: workbench.pid, NativeCreated: workbench.created, ExecutablePath: workbench.exe };
  await expect(result([row])).resolves.toBe("live");
  await expect(result([])).resolves.toBe("absent");
  await expect(result([{ ...row, NativeCreated: row.NativeCreated + 1 }])).resolves.toBe("replaced");
  await expect(result([{ ...row, ExecutablePath: "C:\\different.exe" }])).resolves.toBe("image-mismatch");
  for (const data of [null, [{}], [{ ...row, NativeCreated: 1.5 }], [{ ...row, ProcessId: 1 }], [{ ...row, ExecutablePath: null }],
    [{ ProcessId: row.ProcessId, Created: row.NativeCreated + 1, ExecutablePath: row.ExecutablePath }], [row, row]]) {
    await expect(result(data)).resolves.toBe("unknown");
  }
  for (const code of ["EIO", "ETIMEDOUT", "EPERM", undefined]) {
    await expect(readProcessIdentity(workbench.pid, async () => { throw Object.assign(new Error("failed"), { code }); }))
      .resolves.toEqual({ state: "unknown" });
  }
});

it.runIf(process.platform === "win32")("uses the same creation clock and image as the held handle on the test runner", async () => {
  const held = holdProcess(process.pid);
  try {
    const run = await held.read();
    expect(run?.image).toBeTruthy();
    await expect(readProcessIdentity(process.pid)).resolves.toEqual({
      state: "present", identity: { pid: process.pid, created: run?.created, exe: run?.image },
    });
  } finally {
    held.close();
  }
}, 15_000);
