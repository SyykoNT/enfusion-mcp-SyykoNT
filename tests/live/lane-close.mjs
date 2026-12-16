import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { loadConfig } from "../../dist/config.js";
import { authorizingRecord, pidInstanceFile, readInstance, WORKBENCH_INSTANCES } from "../../dist/utils/instances.js";
import { argValue, crashReporters, processInfo } from "../../dist/utils/process.js";
import { closeSocket, holdCloseRun, RUN_HOLDER } from "../../dist/utils/workbench-proc.js";
import { witnessReporters } from "../../dist/watchdog/wb-watch.js";
import { WorkbenchClient } from "../../dist/workbench/client.js";
import { probe } from "../../dist/workbench/launch-preflight.js";
import { decodeResponse, encodeRequest } from "../../dist/workbench/protocol.js";

const [command, ...args] = process.argv.slice(2);
const projects = ["LaneCloseTestA", "LaneCloseTestB"];
const testAddons = () => {
  const root = process.env.ENFUSION_LANE_CLOSE_TEST_ADDONS;
  assert(root && isAbsolute(root), "Set ENFUSION_LANE_CLOSE_TEST_ADDONS to the absolute root of the two disposable test addons");
  return resolve(root);
};
const bundled = new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/", import.meta.url);
const print = (o) => console.log(JSON.stringify(o));
const hash = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const snapshot = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
  const file = join(e.parentPath, e.name);
  assert(!e.isSymbolicLink(), `Link in test addon: ${file}`);
  return [file, e.isFile() ? hash(file) : "directory"];
}).sort(([a], [b]) => a.localeCompare(b));

if (command === "driver") {
  const original = WorkbenchClient.prototype.callPinned;
  WorkbenchClient.prototype.callPinned = async function (api, params, authority, opts) {
    const start = performance.now();
    const result = await original.call(this, api, params, authority, opts);
    console.error(JSON.stringify({ api, port: this.port, pid: authority?.pid, created: authority?.created, kind: result.kind,
      written: result.kind === "write-failed" ? null : result.kind !== "refused", status: result.result?.status, elapsedMs: performance.now() - start }));
    return result;
  };
  await import("../../dist/index.js");
} else if (command === "preflight") {
  const [world] = args;
  const addons = testAddons();
  const ready = projects.map((addon) => {
    const dir = join(addons, addon);
    const handlers = join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP");
    const names = readdirSync(bundled).filter((f) => f.endsWith(".c"));
    const off = names.filter((f) => !existsSync(join(handlers, f)) || !readFileSync(join(handlers, f)).equals(readFileSync(new URL(f, bundled))));
    const gproj = readdirSync(dir).filter((f) => f.endsWith(".gproj"));
    const worldFile = addon === projects[0] && world ? resolve(dir, world) : undefined;
    if (worldFile) assert(worldFile.startsWith(dir + sep) && worldFile.endsWith(".ent"), "Expected a relative world path in the first test addon");
    const worldReady = !!worldFile && statSync(worldFile, { throwIfNoEntry: false })?.isFile() &&
      statSync(`${worldFile}.meta`, { throwIfNoEntry: false })?.isFile();
    return { addon, gproj, checked: names.length, off, world: worldFile, worldReady, files: snapshot(dir) };
  });
  print(ready);
  if (!ready[0].worldReady || ready.some((a) => !a.checked || a.off.length || a.gproj.length !== 1)) process.exitCode = 1;
} else if (command === "observe" || command === "cleanup") {
  const [pidText, createdText, evidenceDir, unrecorded] = args;
  const addons = testAddons();
  const run = { pid: Number(pidText), created: Number(createdText) };
  assert(Number.isSafeInteger(run.pid) && run.pid > 4 && Number.isSafeInteger(run.created) && run.created > 0);
  assert(evidenceDir && statSync(evidenceDir).isDirectory(), "Use a private existing evidence directory for the grant");
  const config = loadConfig();
  assert(["W2", "W3"].includes(config.lane) && config.workbenchHost === "127.0.0.1");
  assert(unrecorded === undefined || unrecorded === "--hand-started");
  const record = () => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, run.pid));
  const initial = record();
  const allowedProject = (path) => projects.some((a) => path && basename(path).endsWith(".gproj") && realpathSync(path).startsWith(join(addons, a) + sep));
  const checkProcess = () => {
    const p = processInfo(run.pid);
    return p?.created === run.created && p.exe && realpathSync(p.exe) === realpathSync(config.workbenchLaneExe) && allowedProject(argValue(p.cmd, "-gproj"));
  };
  const authorize = () => {
    if (!checkProcess()) return "the granted test process could not be verified";
    if (unrecorded) return record() ? "the hand start has a launch record" : undefined;
    const r = authorizingRecord(run, {
      lane: config.lane, owner: { pid: initial?.ownerPid, created: initial?.ownerCreated }, profile: undefined,
    });
    return r.record?.port === config.workbenchPort && r.record?.ownerPid === initial?.ownerPid &&
      r.record?.ownerCreated === initial?.ownerCreated ? undefined : "the recorded launch no longer matches the run";
  };
  const held = await holdCloseRun(run, RUN_HOLDER, command === "cleanup");
  try {
    if (command === "observe") {
      assert.equal(held.kind, "held");
      assert.equal(authorize(), undefined);
      await witnessReporters({ pid: run.pid, startTime: run.created },
        async () => (await held.holder.state()) === "running" && authorize() === undefined, crashReporters, evidenceDir);
      const client = new WorkbenchClient(config.workbenchHost, config.workbenchPort, config);
      const read = async (api, params) => {
        const wire = await closeSocket(config.workbenchPort, encodeRequest("LaneCloseProbe", api, params),
          15_000, 1024 * 1024, held.holder.check, authorize);
        return wire.kind === "reply" ? decodeResponse(wire.bytes) : wire;
      };
      const state = unrecorded ? undefined : await read("EMCP_WB_GetState", {});
      const world = state?.mode === "edit" ? await read("EMCP_WB_EditorControl", { action: "worldInfo" }) : undefined;
      print({ ...run, lane: config.lane, logsDir: initial?.logsDir, state, world, title: await client.worldTitle(run.pid),
        witnesses: readdirSync(evidenceDir).filter((f) => f.endsWith(".emcp-reporter.json")).map((f) => JSON.parse(readFileSync(join(evidenceDir, f), "utf8"))) });
    } else if (held.kind === "held") {
      assert.equal(authorize(), undefined);
      const kill = await held.holder.kill();
      const after = await held.holder.state();
      print({ ...run, kill, after });
      assert.equal(after, "exited");
    } else {
      assert.equal(held.kind, "gone");
      print({ ...run, after: "exited" });
    }
  } finally {
    if (held.kind === "held") held.holder.close();
  }
  if (command === "cleanup") {
    const witnesses = readdirSync(evidenceDir).filter((f) => f.endsWith(".emcp-reporter.json"))
      .map((f) => JSON.parse(readFileSync(join(evidenceDir, f), "utf8")))
      .filter((w) => w.parentPid === run.pid && w.parentCreated === run.created);
    const stillRunning = [];
    for (const p of crashReporters().filter((p) => p.ppid === run.pid)) {
      if (!witnesses.some((w) => w.pid === p.pid && w.created === p.created)) {
        stillRunning.push({ pid: p.pid, why: "no live parent witness" });
        continue;
      }
      const current = (await probe.processes([p.pid]).catch(() => [])).find((r) => r.pid === p.pid);
      const why = current?.name.toLowerCase() === "crashreporter.exe" && current.created === p.created
        ? await probe.kill(p.pid, 10_000, current, () => undefined)
        : "it could not be read again as the same process";
      if (why || processInfo(p.pid)?.created === p.created) stillRunning.push({ pid: p.pid, why: why ?? "still present" });
    }
    print({ stillRunning });
    if (stillRunning.length) process.exitCode = 1;
  }
} else {
  throw new Error("Expected driver, preflight <relative world>, or observe/cleanup <pid> <creation ms> <evidence directory> [--hand-started]");
}
