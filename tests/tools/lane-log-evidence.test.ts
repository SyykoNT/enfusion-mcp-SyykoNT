import { describe, expect, it } from "vitest";
import { linkSync, mkdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config } from "../../src/config.js";
import { ownCreated, pidInstanceFile, writeInstance, type Instance } from "../../src/utils/instances.js";
import { runReload } from "../../src/tools/wb-reload.js";
import { markedLog } from "../../src/tools/wb-editor.js";
import { createWatcher } from "../../src/watchdog/wb-watch.js";
import { FOLDER, MARK, OWNER_CREATED, PID, RUN, harness } from "./reload-harness.js";
import { tempDir } from "../http/helpers.js";

const sibling = "logs_2026-11-29_14-42-15";
function setup(markerIn = [FOLDER]) {
  const h = harness({ others: [sibling], markerIn, config: root => {
    const s = statSync(root, { bigint: true });
    writeFileSync(join(root, ".emcp-lane"), "W3 logsDir");
    return { lane: "W3", workbenchLaneExe: process.execPath, laneLogs: { root, id: `${s.dev}:${s.ino}` } } as Config;
  } });
  const run = { pid: PID, created: OWNER_CREATED };
  h.client.ownerProbe.root = join(h.root, "record");
  const file = pidInstanceFile(h.client.ownerProbe.root, PID);
  const dir = join(h.root, FOLDER);
  const record: Instance = { ...run, kind: "workbench", name: "project", lane: "W3", port: 5775, startedAt: OWNER_CREATED - 100,
    ownerPid: process.pid, ownerCreated: ownCreated(), ownerStartedAt: Date.now(), exe: process.execPath, runNonce: "a".repeat(32), logsDir: dir };
  return { h, run, file, record, dir };
}
describe.runIf(process.platform === "win32")("one launch record selects the log evidence", () => {
  it("reads the recorded folder for a witnessed crash, never the newer sibling", async () => {
    const { h, run, file, record, dir } = setup();
    const workbenchPath = join(h.root, "tools");
    mkdirSync(join(workbenchPath, "Workbench"), { recursive: true });
    writeFileSync(join(workbenchPath, "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"), "");
    Object.assign(h.client["config"]!, { workbenchPath });
    writeInstance(file, record);
    h.client["lastRecorded"] = run;
    h.client.preflightProbe = {
      ...h.client.preflightProbe,
      record: (pid) => pid === run.pid ? record : undefined,
      alive: () => false,
      processes: async () => [{ pid: 1234, ppid: run.pid, created: run.created + 1000, name: "CrashReporter.exe" }],
      witnessed: () => true,
    };
    expect(await h.client["crashNote"](undefined, run)).toContain(`crash logs are in ${dir}`);
    expect(await h.client["crashNote"](undefined, { ...run, pid: run.pid + 1 })).toBe("");
    h.client["lastRecorded"] = undefined;
    expect(await h.client["crashNote"](undefined, run)).toContain("log evidence unavailable");
  });
  it("confirms a post-send reload from the recorded folder", async () => {
    const { h, run, file, record, dir } = setup();
    writeInstance(file, record);
    h.finishes();
    const r = await runReload(h.client, run);
    try {
      expect(r.row).toBe("9");
      expect(r.log?.path).toBe(join(dir, "console.log"));
    } finally { await r.log?.close(); }
  });
  it("the editor marker uses the recorded folder", async () => {
    const { h, run, file, record, dir } = setup();
    writeInstance(file, record);
    const r = await markedLog(h.client, run);
    if (!("log" in r)) throw new Error(r.unchecked);
    try { expect(r.log.path).toBe(join(dir, "console.log")); } finally { await r.log.close(); }
  });
  it("the watcher tick and no-answer log use the record instead of a newer sibling", async () => {
    const { h, run, file, record, dir } = setup();
    writeInstance(file, record);
    h.append(["only this run"]);
    h.append(["convincing sibling evidence"], sibling);
    const s = statSync(h.root, { bigint: true });
    const stateDir = join(h.root, "watch");
    mkdirSync(stateDir);
    const watcher = createWatcher({ pid: run.pid, startTime: run.created, exe: record.exe, lane: "W3", owned: true, port: 5775,
      host: "localhost", logsRoot: h.root, logsId: `${s.dev}:${s.ino}`, stateDir, dismiss: "owned", autoRecover: false, recoverAfterMin: 5 },
      { sample: () => undefined, identity: async () => ({ state: "present", identity: { ...run, exe: record.exe } }), now: Date.now, dismiss: async () => "", instances: h.client.ownerProbe.root });
    const state = await watcher.tick();
    expect(state.logDir).toBe(dir);
    const log = h.client["launchLog"](PID, run.created, record.startedAt);
    expect(log.tail).toContain("only this run");
    expect(log.tail).not.toContain("convincing sibling evidence");
    expect(h.client["launchLog"](PID, undefined, record.startedAt)).toMatchObject({ logsRoot: undefined, tail: "Log evidence unavailable." });
    writeFileSync(file, "{}");
    expect((await watcher.tick()).logDir).toBeUndefined();
  });
  it.each(["missing", "write failed", "stale", "wrong lane", "malformed", "outside", "linked folder", "hard-linked log", "hard-linked record", "linked crash log", "sibling only", "other lane", "shared logs", "pre-send", "no new line"])("cannot confirm: %s", async mode => {
    const foreign = ["other lane", "shared logs"].includes(mode);
    const { h, run, file, record, dir } = setup(foreign ? [] : mode === "sibling only" ? [sibling] : [FOLDER]);
    if (mode === "stale") record.created = run.created - 1;
    if (mode === "wrong lane") record.lane = "W2";
    if (mode === "outside") record.logsDir = h.root;
    if (mode === "write failed") {
      mkdirSync(file, { recursive: true });
      expect(() => writeInstance(file, record)).toThrow();
    } else if (mode !== "missing") writeInstance(file, record);
    if (mode === "malformed") writeFileSync(file, "{");
    if (mode === "hard-linked record") linkSync(file, join(tempDir(), "record.json"));
    if (mode === "linked crash log") linkSync(h.logOf(sibling), join(dir, "crash.log"));
    if (mode === "linked folder") {
      renameSync(dir, dir + "-old");
      symlinkSync(dir + "-old", dir, "junction");
    }
    if (mode === "hard-linked log") {
      const other = join(h.root, "other");
      mkdirSync(other);
      linkSync(join(dir, "console.log"), join(other, "foreign.log"));
    }
    h.state.onMarker = () => {
      if (mode === "pre-send") h.append(RUN);
      if (foreign) {
        const elsewhere = join(tempDir(), mode, FOLDER);
        mkdirSync(elsewhere, { recursive: true });
        writeFileSync(join(elsewhere, "console.log"), [MARK(h.state.markerName), ...RUN, ""].join("\n"));
      }
    };
    h.at(1000, () => {
      if (!["pre-send", "no new line"].includes(mode)) h.append(RUN, mode === "sibling only" ? sibling : FOLDER);
      h.ok();
    });
    const r = await runReload(h.client, run);
    try { expect(r.row).not.toBe("9"); } finally { await r.log?.close(); }
  });
});
