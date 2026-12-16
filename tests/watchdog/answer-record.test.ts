import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-ap-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const sys = vi.hoisted(() => ({ pressed: 0, created: 7000 as number | undefined }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  isAlive: () => true,
  processInfo: (pid: number) => (sys.created === undefined ? undefined : { pid, ppid: 1, cmd: "wb.exe", created: sys.created }),
}));
vi.mock("../../src/watchdog/probe.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/probe.js")>()),
  probeDialogs: async (pids: number[]) => [{
    pid: pids[0],
    dialogs: [{ hwnd: 5, cls: "Qt", text: "Script Authorization Required", visible: true, children: [{ hwnd: 0, cls: "Text", text: "Allow script 'a.c:1'\nto access potentially dangerous\nmethod 'FileIO.OpenFile'?" }] }],
  }],
  answerDialog: async () => (sys.pressed++, "answered Yes"),
}));

const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { WATCH_DIR } = await import("../../src/watchdog/wb-watch.js");
const { WORKBENCH_INSTANCES, pidInstanceFile } = await import("../../src/utils/instances.js");
const { writeRecord: writeInstance } = await import("../helpers/write-record.js");

afterAll(() => rmSync(home, { recursive: true, force: true }));

const record = (over: { created?: number; lane?: string; profile?: string; ownerPid?: number; ownerCreated?: number } = {}) =>
  writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242), {
    kind: "workbench", name: "wb", pid: 4242, port: 5775, created: 7000, startedAt: 7000, exe: "wb.exe",
    ownerPid: 2_147_483_000, ownerStartedAt: 100, ownerCreated: 200, ...over,
  });

async function answer(lane?: string) {
  let handler: (a: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> = async () => ({ content: [] });
  registerWbWatch({ registerTool: (_n: string, _s: unknown, h: typeof handler) => (handler = h) } as never, { lane, projectPath: join(home, "projects") } as Config);
  mkdirSync(WATCH_DIR, { recursive: true });
  writeFileSync(join(WATCH_DIR, "4242.lock"), "600");
  const r = await handler({ action: "answer", pid: 4242, choice: "yes", reason: "a rule" });
  return { text: r.content[0].text, isError: r.isError };
}

beforeEach(() => {
  rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
  sys.pressed = 0;
  sys.created = 7000;
});

describe("wb_watch answer needs the launch record of the process now at the PID", () => {
  it("positive control: its own record presses", async () => {
    record();
    expect((await answer()).isError).toBeUndefined();
    expect(sys.pressed).toBe(1);
  });

  it.each([undefined, "W1"])("lane %j, a report-only watch on a W3 run no record names: zero presses", async (lane) => {
    expect(await answer(lane)).toEqual({ isError: true, text: "Nothing was pressed: no launch record (not started by wb_launch)." });
    expect(sys.pressed).toBe(0);
  });

  it("a stale record for a reused PID: zero presses", async () => {
    record();
    sys.created = 9000;
    expect((await answer()).text).toContain("PID reused");
    expect(sys.pressed).toBe(0);
  });

  it.each<[string, () => void]>([
    ["a process that cannot be read", () => (record(), (sys.created = undefined))],
    ["another lane's record", () => record({ lane: "W3" })],
    ["another profile's record", () => record({ profile: "b" })],
    ["the record of an MCP not shown to have ended", () => record({ ownerPid: process.ppid, ownerCreated: 7000 })],
  ])("%s: zero presses", async (_n, setup) => {
    setup();
    expect((await answer()).text).toMatch(/^Nothing was pressed: /);
    expect(sys.pressed).toBe(0);
  });
});
