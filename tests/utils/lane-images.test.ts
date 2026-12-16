import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFixture } from "../helpers/launch.js";
import { buildHarmlessExe, copyExe, setSleep } from "../helpers/harmless-exe.js";

const { fileId, workbenchRuns } = await import("../../src/utils/lane-process.js");
const { ROWS_SCRIPT, parseRows, processInfoAsync, readImageRows } = await import("../../src/utils/workbench-proc.js");

const win = process.platform === "win32";
const dir = mkdtempSync(join(tmpdir(), "emcp-img-"));
const started: ChildProcess[] = [];
let template = "";

function start(exe: string): number {
  const child = spawn(exe, [], { stdio: "ignore", windowsHide: true });
  started.push(child);
  return child.pid!;
}
function exe(name: string, folder = "a"): string {
  mkdirSync(join(dir, folder), { recursive: true });
  const to = copyExe(template, join(dir, folder, name));
  setSleep(to, 60_000);
  return to;
}

beforeAll(() => {
  if (win) template = buildHarmlessExe(join(dir, "harmless.exe"));
}, 60_000);
afterAll(async () => {
  started.forEach((c) => c.kill());
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 30_000);

describe.skipIf(!win)("the running Workbenches of any lane", { timeout: 120_000 }, () => {
  it("are found by their exe, whatever its file name is made of, with their creation time", async () => {
    const mine = exe("LaneW2.exe");
    const odd = [exe("-Lane.exe"), exe("Lane [3] 'x' $y.exe"), exe("LäneK4.exe")];
    const pids = odd.map(start);
    const alias = join(dir, "a", "Alias.exe");
    linkSync(odd[0], alias);
    setSleep(alias, 60_000);
    pids.push(start(alias));
    const unrelated = start(exe("Unrelated.exe", "b"));

    const runs = await workbenchRuns({ lane: "W2", workbenchPath: (installFixture(dir), join(dir, "Tools")), workbenchLaneExe: mine, workbenchLaneExes: [mine, ...odd] });

    for (const pid of pids) {
      const run = runs.find((r) => r.pid === pid);
      expect(run, String(pid)).toBeDefined();
      expect(run!.own).toBe(false);
      expect(Number.isFinite(run!.created)).toBe(true);
    }
    expect(runs.map((r) => r.pid)).not.toContain(unrelated);
  });

  it("every running process has an image that can be identified, or cannot be opened and has its snapshot name", async () => {
    const rows = await readImageRows(() => true);
    const unidentified = rows.filter((r) => r.exe !== undefined && !statSync(r.exe, { bigint: true, throwIfNoEntry: false }));
    expect(unidentified.map((r) => `${r.pid} ${r.name} ${r.exe}`)).toEqual([]);
    const closed = rows.filter((r) => r.exe === undefined);
    expect(closed.some((r) => r.name.toLowerCase() === "svchost.exe")).toBe(true);
    expect(closed.filter((r) => !r.name)).toEqual([]);
    expect(rows.find((r) => r.pid === process.pid)?.exe).toBeDefined();
    const session = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}').SessionId`], { encoding: "utf-8", windowsHide: true }).trim();
    expect(session).toMatch(/^\d+$/);
    expect(rows.find((r) => r.pid === process.pid)?.session).toBe(Number(session));
  });

  it("a read of given PIDs opens and returns only those", async () => {
    expect((await readImageRows(() => true, [process.pid])).map((r) => r.pid)).toEqual([process.pid]);
  });

  it("a process that opens and gives no image is marked unread, one that cannot be opened keeps the name only", () => {
    const call = "if (QueryFullProcessImageNameW(process, 0, path, ref length)) return";
    expect(ROWS_SCRIPT).toContain(call);
    const script = ROWS_SCRIPT.replace(call, "if (QueryFullProcessImageNameW(process, 0, path, ref length) && path.Length < 0) return");
    const rows = parseRows(execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf-8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 }));
    const cim = JSON.parse(execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}' | Select-Object ParentProcessId,SessionId | ConvertTo-Json`], { encoding: "utf-8", windowsHide: true }));
    expect(rows.find((r) => r.pid === process.pid)).toMatchObject({ unread: true, parent: cim.ParentProcessId, session: cim.SessionId, sameProcess: true });
    expect(rows.find((r) => r.pid === process.pid)!.exe).toBeUndefined();
    const closed = rows.filter((r) => r.name.toLowerCase() === "svchost.exe" && !r.unread);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed.filter((r) => r.exe !== undefined)).toEqual([]);
  });

  it("does not use malformed ancestry or same-process evidence", () => {
    for (const bad of [undefined, null, -1, 0.5, "4", "0", Number.MAX_SAFE_INTEGER + 1, false, "true", 1]) {
      const [row] = parseRows(JSON.stringify([{ ProcessId: 336, Unread: true, Created: 1, ParentProcessId: bad, SessionId: bad, SameProcess: bad }]));
      expect(row.sameProcess).toBeUndefined();
      if (bad !== 1) {
        expect(row.parent).toBeUndefined();
        expect(row.session).toBeUndefined();
        for (const ExecutablePath of ["node.exe", null]) {
          expect(parseRows(JSON.stringify([{ ProcessId: 336, ExecutablePath, SessionId: bad }]))[0].session).toBeUndefined();
        }
      }
    }
  });

  it("reads the running process's own image: an alias it was started through, pointed elsewhere since, changes nothing", async () => {
    const real = exe("LaneW4.exe", "w4");
    const other = exe("LaneW4.exe", "w4-other");
    const link = join(dir, "w4-link");
    symlinkSync(join(dir, "w4"), link, "junction");
    const pid = start(join(link, "LaneW4.exe"));
    rmSync(link);
    symlinkSync(join(dir, "w4-other"), link, "junction");
    const row = (await readImageRows((r) => r.pid === pid))[0];
    expect(fileId(row.exe!)).toBe(fileId(real));
    expect(fileId(row.exe!)).not.toBe(fileId(other));
    expect(fileId((await processInfoAsync(pid))!.exe!)).toBe(fileId(real));
  });

  it("refuses to answer while a configured exe cannot be resolved, or a process named like one runs another file", async () => {
    const real = exe("LaneW3.exe", "w3");
    start(real);
    const link = join(dir, "w3-link");
    symlinkSync(join(dir, "w3"), link, "junction");
    start(join(link, "LaneW3.exe"));
    const mine = exe("LaneW2.exe", "w2");
    const config = (theirs: string) => ({ lane: "W2", workbenchPath: (installFixture(dir), join(dir, "Tools")), workbenchLaneExe: mine, workbenchLaneExes: [mine, theirs] });
    rmSync(link);
    await expect(workbenchRuns(config(join(link, "LaneW3.exe")))).rejects.toThrow("cannot be resolved");
    started.at(-1)!.kill();
    await new Promise((r) => setTimeout(r, 1_000));
    const other = exe("LaneW3.exe", "w3-other");
    await expect(workbenchRuns(config(other))).rejects.toThrow("is named like a Workbench exe but runs a file that is none of the configured ones");
  });
});
