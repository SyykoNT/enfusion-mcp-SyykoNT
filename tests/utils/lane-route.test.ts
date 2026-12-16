import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../../src/config.js";
import type { ProcInfo } from "../../src/utils/process.js";

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  const fs = await import("node:fs");
  const dir = fs.mkdtempSync(`${actual.tmpdir()}/emcp-route-home-`);
  return { ...actual, homedir: () => dir };
});
const reads = vi.hoisted(() => ({ listeners: "", rows: [] as ProcInfo[] }));
vi.mock("../../src/utils/instances.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/instances.js")>()), readListeners: async () => reads.listeners }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "", created: 20 }),
}));
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()),
  processInfoAsync: async (pid: number) => reads.rows.find((r) => r.pid === pid),
}));

const { laneProcess } = await import("../../src/utils/lane-process.js");
const { WORKBENCH_INSTANCES, pidInstanceFile } = await import("../../src/utils/instances.js");

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-route-")));
const file = (...parts: string[]) => {
  const path = join(dir, ...parts);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
};
const stock = file("tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe");
const w3 = file("lanes", "W3", "LaneW3Workbench.exe");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const config = { lane: "W3", workbenchHost: "127.0.0.1", workbenchPort: 5777, workbenchPath: join(dir, "tools"), workbenchLaneExe: w3, workbenchLaneExes: [w3] };
const listen = (...pids: number[]) => JSON.stringify(pids.map((OwningProcess) => ({ LocalPort: 5777, OwningProcess })));
const row = (exe: string, pid = 30): ProcInfo => ({ pid, ppid: 1, cmd: `"${exe}" -gproj "C:\\addons\\A\\addon.gproj"`, created: 1000, exe });

function record(over: object | null = {}) {
  rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
  if (over === null) return;
  mkdirSync(WORKBENCH_INSTANCES, { recursive: true });
  const r = { kind: "workbench", name: "wb", pid: 30, ownerPid: process.pid, ownerStartedAt: 1, ownerCreated: 20, startedAt: 1000, created: 1000, exe: w3, port: 5777, lane: "W3" };
  writeFileSync(pidInstanceFile(WORKBENCH_INSTANCES, 30), JSON.stringify({ ...r, ...over }));
}

describe.skipIf(process.platform !== "win32")("the lane route's answer", () => {
  it.each<[string, string, ProcInfo[], object | null, object]>([
    ["owned", listen(30), [row(w3)], {}, { answer: "owned", pid: 30, created: 1000 }],
    ["no launch record", listen(30), [row(w3)], null, { answer: "foreign" }],
    ["a rejected record", listen(30), [row(w3)], { created: 5 }, { answer: "foreign" }],
    ["a record of an HTTP profile, asked without one", listen(30), [row(w3)], { profile: "p" }, { answer: "foreign" }],
    ["a record of another lane", listen(30), [row(w3)], { lane: "W4" }, { answer: "foreign" }],
    ["a record naming no lane", listen(30), [row(w3)], { lane: undefined }, { answer: "foreign" }],
    ["a record for another port", listen(30), [row(w3)], { port: 5778 }, { answer: "foreign" }],
    ["another image", listen(30), [row(stock)], {}, { answer: "foreign" }],
    ["two listeners", listen(30, 31), [], {}, { answer: "ambiguous", pids: [30, 31] }],
    ["a failed listener read", "", [], {}, { answer: "ambiguous" }],
    ["nobody", JSON.stringify([{ LocalPort: 1, OwningProcess: 4 }]), [], {}, { answer: "none", noneReason: "no-listener" }],
  ])("answers %s", async (_name, listeners, rows, over, expected) => {
    Object.assign(reads, { listeners, rows });
    record(over);
    expect(await laneProcess(config)).toMatchObject(expected);
  });

  it("owns a profile's Workbench only for that profile", async () => {
    Object.assign(reads, { listeners: listen(30), rows: [row(w3)] });
    record({ profile: "p" });
    expect(await laneProcess({ ...config, profile: "p" })).toMatchObject({ answer: "owned" });
    expect(await laneProcess({ ...config, profile: "q" })).toMatchObject({ answer: "foreign" });
    record();
    expect(await laneProcess({ ...config, profile: "p" })).toMatchObject({ answer: "foreign" });
  });

  it("reads nothing it cannot place: no lane exe entry, a remote host", async () => {
    expect(await laneProcess({ ...config, workbenchLaneExe: undefined as unknown as string })).toMatchObject({ answer: "none", noneReason: "own-exe-undeterminable" });
    expect(await laneProcess({ ...config, workbenchHost: "10.0.0.1" })).toMatchObject({ answer: "none", noneReason: "non-local-host" });
  });

});
