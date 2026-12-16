import { rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { laneTools, profileTools } from "../../src/http/allowlist.js";
import { registerWbLaunch } from "../../src/tools/wb-launch.js";
import { launchGrant } from "../../src/utils/instances.js";
import { LANE_GUIDANCE } from "../../src/utils/lane-acting.js";
import { findWorkbenchPids } from "../../src/utils/workbench-image.js";
import { HELPER_SCRIPT, psArgs } from "../../src/watchdog/win-helper.js";
import { bench, CLEAN, CREATED, DIRTY, row } from "../helpers/close.js";

vi.mock("../../src/utils/process.js", async (load) => ({
  ...await load<typeof import("../../src/utils/process.js")>(),
  sleep: async () => {},
}));
const inventory = vi.hoisted(() => ({ tasklist: "" }));
vi.mock("node:child_process", async (load) => {
  const cp = await load<typeof import("node:child_process")>();
  return { ...cp, execFileSync: (name: string, ...args: unknown[]) =>
    name === "tasklist" ? inventory.tasklist : Reflect.apply(cp.execFileSync, undefined, [name, ...args]) };
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function setup(pids = [500], lane = "W1") {
  vi.stubEnv("ENFUSION_WORKBENCH_GRANT_REQUIRED", undefined);
  vi.stubEnv("ENFUSION_WORKBENCH_GRANT", undefined);
  const b = await bench({ lane, pids });
  cleanups.push(() => rmSync(b.dir, { recursive: true, force: true }), b.stop);
  let titles = [CLEAN];
  const desktop = `Emcp-${"a".repeat(32)}`;
  const read = vi.fn(async (_pid: number, _created: number, _desktop: string) => ({ wins: titles }));
  b.client.closeTitles = read;
  const pin = (pid = 500, over: Record<string, unknown> = {}) => b.record(pid, { profile: "a", lane, desktop, ...launchGrant(), ...over });
  for (const pid of pids) pin(pid);
  const peers = await Promise.all(["a", "b", undefined].map(async (profile) => {
    const config = { ...b.config, profile };
    const server = new McpServer({ name: "test", version: "1" });
    registerWbLaunch(laneTools(profileTools(server, config), config), config, b.client);
    const client = new Client({ name: "test", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(near);
    await client.connect(far);
    cleanups.push(() => server.close(), () => client.close());
    return {
      call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }),
      list: () => client.listTools(),
      close: async (args: Record<string, unknown> = {}) => {
        const r = await client.callTool({ name: "wb_close", arguments: args });
        return { text: (r.content as { text: string }[])[0].text, isError: !!r.isError };
      },
    };
  }));
  return { b, pin, read, desktop, dirty: () => { titles = [DIRTY]; }, a: peers[0], other: peers[1], stdio: peers[2] };
}

const GUARDED = { save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 3 };
const untouched = (b: Awaited<ReturnType<typeof bench>>) => expect([b.sent, b.kills]).toEqual([[], []]);

it("only the launching profile closes its exact run with omitted save and positive title evidence", async () => {
  const { b, read, desktop, a, other, stdio } = await setup();
  const denied = await other.close({ force: true });
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("refused (") });
  expect(denied.text).not.toContain("500");
  expect((await stdio.close({ force: true })).isError).toBe(true);
  untouched(b);
  const r = await a.close();
  expect(r).toMatchObject({ isError: false, text: expect.stringContaining("**closed.** PID 500") });
  expect(r.text).toContain("The pinned World Editor title was clean.");
  expect(read.mock.calls).toEqual([[500, CREATED, desktop], [500, CREATED, desktop]]);
  expect(b.sent).toEqual(["EMCP_WB_EditorControl:worldInfo", "EMCP_WB_Exit"]);
  expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 3 }]);
  expect(b.alive.has(500)).toBe(false);
});

it.each([
  ["missing against a hash", "proof", undefined, false],
  ["wrong proof", "proof", "wrong", false],
  ["proof against none", undefined, "proof", false],
  ["none matches none", undefined, undefined, true],
  ["correct proof", "proof", "proof", true],
] as const)("booking proof: %s", async (_name, stored, proof, match) => {
  const { b, pin, a } = await setup();
  pin(500, launchGrant(stored));
  expect((await a.close({ grant: proof, force: true })).isError).toBe(!match);
  expect(b.exits).toEqual(match ? [{ save: false }] : []);
  expect(b.kills).toEqual([]);
});

it.each([
  ["unprofiled run", { profile: undefined }],
  ["different lane", { lane: undefined }],
  ["different recorded port", { port: 4 }],
  ["another still running owner", { ownerPid: process.pid, ownerCreated: CREATED }],
  ["reused PID", { created: CREATED - 1 }],
] as const)("force refuses %s", async (_name, over) => {
  const { b, a, pin } = await setup();
  pin(500, over);
  if (_name === "another still running owner") {
    const deps = b.client.ownership();
    b.client.ownership = () => ({
      ...deps,
      owner: { pid: process.pid + 1, created: CREATED },
      seen: new Map([[process.pid, { pid: process.pid, created: CREATED, ppid: 1, cmd: "node.exe" }]]),
    });
  }
  expect((await a.close({ force: true })).text).toContain("refused (");
  expect(b.holds).toEqual([]);
  untouched(b);
});

it("stdio explicit save false still discards without a title check", async () => {
  const { b, stdio, pin, read } = await setup();
  pin(500, { profile: undefined });
  expect((await stdio.close({ save: false })).isError).toBe(false);
  expect(b.exits).toEqual([{ save: false }]);
  expect(read).not.toHaveBeenCalled();
});

it("a clean profile close accepts explicit false without force", async () => {
  const { a, b, read } = await setup();
  expect(await a.close({ save: false })).toMatchObject({ isError: false, text: expect.stringContaining("**closed.**") });
  expect(read).toHaveBeenCalledTimes(2);
  expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 3 }]);
  expect(b.kills).toEqual([]);
});

it("a profile close that Workbench refuses at the exit stays open", async () => {
  const { a, b } = await setup();
  b.exit = () => ({ status: "error", message: "Not exiting: an edit is running." });
  const r = await a.close({ save: false });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("Workbench refused the exit");
  expect(b.alive.has(500)).toBe(true);
  expect(b.kills).toEqual([]);
});

it("stdio omits grant from the close schema and rejects it before acting", async () => {
  const { b, stdio, pin } = await setup();
  pin(500, { profile: undefined });
  const tool = (await stdio.list()).tools.find((t) => t.name === "wb_close")!;
  expect(tool.inputSchema.properties).not.toHaveProperty("grant");
  const r = await stdio.close({ save: false, grant: "unexpected" });
  expect(r).toMatchObject({ isError: true, text: expect.stringMatching(/unrecognized|unknown/i) });
  expect(b.holds).toEqual([]);
  untouched(b);
});

it.each([
  [" 1 ", "server-proof", undefined, true],
  ["1", "server-proof", "server-proof", true],
  ["1", "server-proof", "wrong", false],
  ["1", undefined, "explicit", false],
  ["other", "server-proof", undefined, false],
  ["0", "server-proof", undefined, true],
  ["0", "server-proof", "explicit", true],
] as const)("launch and close choose the same proof: REQUIRED %j, server %j, argument %j", async (required, trusted, grant, accepted) => {
  const { a, b, pin } = await setup();
  vi.stubEnv("ENFUSION_WORKBENCH_GRANT_REQUIRED", required);
  vi.stubEnv("ENFUSION_WORKBENCH_GRANT", trusted);
  b.client.ensureRunning = vi.fn(async (_project, _unattended, _world, _dirs, _wait, booking) => {
    pin(500, booking);
    return { outcome: "launched" as const, run: { pid: 500, created: CREATED } };
  });
  const launched = await a.call("wb_launch", { grant });
  expect(!!launched.isError).toBe(!accepted);
  const pids = vi.spyOn(b.client, "closePids");
  const closed = await a.close({ grant });
  expect(closed.isError).toBe(!accepted);
  if (accepted) {
    expect(b.exits).toEqual([GUARDED]);
  } else {
    expect(b.client.ensureRunning).not.toHaveBeenCalled();
    expect(pids).not.toHaveBeenCalled();
    untouched(b);
  }
});

it("an unrecorded desktop is unknown and does not fall back to Default", async () => {
  const { a, b, pin, read } = await setup();
  pin(500, { desktop: undefined });
  expect(await a.close()).toMatchObject({ isError: true, text: expect.stringContaining("window titles or desktop could not be read") });
  expect(read).not.toHaveBeenCalled();
  untouched(b);
});

function nativeTitles(pid: number, unread: boolean) {
  const titles = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("public static List<string> MainTitles"), HELPER_SCRIPT.indexOf("public static List<IntPtr> Top"));
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using H = System.IntPtr;
public static class Fixture {
  delegate bool P(H h,H l);
  static H OpenDesktop(string name,uint flags,bool inherit,uint access) { return new H(99); }
  static void CloseDesktop(H desktop) {}
  static bool EnumDesktopWindows(H d,P visit,H l) { return visit(new H(1),l) && visit(new H(2),l) && visit(new H(3),l); }
  static uint OwnerPid(H h) { return h.ToInt32()==2 ? ${unread ? 0 : 999}u : ${pid}u; }
  static bool IsWindowVisible(H h) { return h.ToInt32()!=3; }
  public static bool OwnerUnread = false;
  public static H Owner(H h) { return new H(77); }
  static void Reset(int e) {}
  static int GetWindowText(H h,StringBuilder s,int n) {
    s.Append(h.ToInt32()==1 ? "World Editor - Test/Worlds/W.ent" : "World Editor - Test/Worlds/W.ent*");
    return s.Length;
  }
${titles}
}
'@
try {
  $wins = @(foreach ($title in [Fixture]::MainTitles(${pid}, 'Emcp-fixture')) { @{ cls = ''; text = $title } })
  ConvertTo-Json -Compress @{ wins = $wins }
} catch {
  ConvertTo-Json -Compress @{ unavailable = $_.Exception.Message }
}`;
  return JSON.parse(execFileSync("powershell", psArgs(script), { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
}

it.skipIf(process.platform !== "win32").each([
  ["owned editor window", false, false],
  ["unreadable window PID", true, true],
] as const)("native clean read includes an %s in its decision", async (_name, unread, isError) => {
  const { a, b } = await setup();
  const titles = nativeTitles(500, unread);
  expect(titles).toMatchObject(unread ? { unavailable: expect.stringContaining("window titles could not be read") } : { wins: [{ cls: "", text: CLEAN.text }] });
  b.client.closeTitles = async () => titles;
  expect(await a.close()).toMatchObject({ isError, text: expect.stringContaining(isError ? "window titles or desktop could not be read" : "**closed.**") });
  expect(b.exits).toEqual(isError ? [] : [GUARDED]);
});

it.each(["W2", "W3", "W4", "W9"])("%s answers the lane refusal before considering the profile", async (lane) => {
  const { b, a } = await setup([500], lane);
  const pids = vi.spyOn(b.client, "closePids");
  expect(await a.close({ save: true, force: true })).toEqual({
    text: `Refused on lane ${lane}: wb_close under a profile is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. Close it in Workbench, or use wb_close with save=false from a stdio session on this lane if that session owns the run. ${LANE_GUIDANCE}`,
    isError: true,
  });
  expect(pids).not.toHaveBeenCalled();
  untouched(b);
});

it.each(["dirty", "unreadable title", "unreadable desktop", "no owner", "another owner"])(
  "a %s refuses, with omitted and explicit false save, unless forced",
  async (mode) => {
    const { b, a, dirty, read } = await setup();
    if (mode === "dirty") dirty();
    if (mode === "unreadable title") read.mockResolvedValue({ wins: [] });
    if (mode === "unreadable desktop") read.mockRejectedValue(new Error("desktop missing"));
    if (mode === "no owner") b.client.ownerProbe.listeners = async () => '[{"LocalPort":135,"OwningProcess":4}]';
    if (mode === "another owner") b.client.ownerProbe.listeners = async () => JSON.stringify([{ LocalPort: b.port, OwningProcess: 777 }]);
    for (const args of [{}, { save: false }]) {
      expect(await a.close(args)).toMatchObject({ isError: true, text: expect.stringContaining("refused (") });
    }
    if (mode.endsWith("owner")) expect(read).not.toHaveBeenCalled();
    untouched(b);
    const r = await a.close({ save: false, force: true });
    expect(r).toMatchObject({ isError: false, text: expect.stringContaining("permits discarding unsaved changes") });
    expect(b.sent).toEqual(["EMCP_WB_Exit"]);
    expect(b.exits).toEqual([{ save: false }]);
  },
);

it("explicit save true refuses before any process read even if forced", async () => {
  const { b, a } = await setup();
  const pids = vi.spyOn(b.client, "closePids");
  expect((await a.close({ save: true, force: true })).text).toContain("Save in Workbench or from a stdio session first.");
  expect(pids).not.toHaveBeenCalled();
  untouched(b);
});

it.each(["before hold", "while holding", "during listener read", "at title", "at exit", "at kill"])("whole record change %s stops further acts", async (at) => {
  const { b, a, pin, read } = await setup();
  const different = () => pin(500, { gproj: "different" });
  const listeners = vi.spyOn(b.client.ownerProbe, "listeners");
  const dispatch = vi.spyOn(b.client, "callPinned");
  if (at === "before hold") {
    const endpoint = b.client.pinnedEndpoint.bind(b.client);
    b.client.pinnedEndpoint = async () => (different(), endpoint());
  }
  if (at === "while holding") {
    const hold = b.client.holdCloseRun;
    b.client.holdCloseRun = async (run) => (different(), hold(run));
  }
  if (at === "during listener read") {
    listeners.mockImplementation(async () => (different(), JSON.stringify([{ LocalPort: b.port, OwningProcess: 500 }])));
  }
  if (at === "at title") read.mockImplementation(async () => (different(), { wins: [CLEAN] }));
  if (at === "at exit") b.rows = (sp, cp) => (different(), [row(sp, cp, 500)]);
  if (at === "at kill") b.exit = () => (different(), { status: "ok" });
  const r = await a.close({ force: !["while holding", "during listener read", "at title"].includes(at) });
  expect(r.text).toContain(at === "at kill" ? "**sent, still running.**" : "refused (the launch record no longer matches)");
  if (at === "at kill") expect(r.text).toContain("No kill was sent because the launch record no longer matches.");
  if (at === "before hold") expect(b.holds).toEqual([]);
  if (at === "while holding") expect(listeners).not.toHaveBeenCalled();
  if (at === "during listener read") expect(read).not.toHaveBeenCalled();
  if (at === "at title") expect(dispatch).not.toHaveBeenCalled();
  expect(b.sent).toEqual(at === "at kill" ? ["EMCP_WB_Exit"] : []);
  expect(b.kills).toEqual([]);
});

it("an observed foreign record is final even if restored after the dispatch gate", async () => {
  const { b, a, pin } = await setup();
  const send = b.client.closeSocket;
  b.rows = (sp, cp) => (pin(500, { profile: "b" }), [row(sp, cp, 500)]);
  b.client.closeSocket = async (...args) => {
    const r = await send(...args);
    pin();
    return r;
  };
  expect((await a.close({ force: true })).text).toContain("refused (the launch record no longer matches)");
  untouched(b);
});

it.each([
  ["failed before write, then exited", "**not sent.**", true],
  ["wrong peer", "**not sent.**", true],
  ["denied exit", "**sent, still running.**", true],
  ["denied kill", "**sent, still running.**", true],
  ["denied kill then the run is gone", "**sent, status unknown.**", true],
  ["denied kill and inventory unreadable", "**sent, status unknown.**", true],
  ["identity lost after send and inventory unreadable", "**sent, status unknown.**", true],
  ["lost reply while alive", "**sent, status unknown.**", true],
  ["checked write, reply lost on exit", "**closed.**", false],
  ["alive after dispatch", "**sent, still running.**", true],
  ["failed final enumeration", "**sent, status unknown.**", true],
  ["partial final enumeration", "**sent, status unknown.**", true],
  ["inventory contradicts the retained handle", "**sent, status unknown.**", true],
  ["gone before hold", "**exited before acting.**", false],
  ["failed initial enumeration", "Could not tell what is running; nothing sent.", true],
  ["partial candidate enumeration", "Could not tell what is running; nothing sent.", true],
] as const)("outcome: %s", async (mode, heading, isError) => {
  const { b, a, pin } = await setup();
  if (mode === "failed before write, then exited") b.client.closeSocket = async () => (b.alive.clear(), { kind: "refused", why: "connect failed" });
  if (mode === "wrong peer") b.rows = (sp, cp) => [row(sp, cp, 501)];
  if (mode === "denied exit") b.exit = () => ({ status: "error" });
  if (mode.startsWith("denied kill")) {
    b.exit = () => ({ status: "ok" });
    b.killReport = () => ({ issued: true, error: "access denied", state: "running" });
  }
  if (mode === "denied kill then the run is gone") {
    b.killReport = () => (b.alive.clear(), { issued: true, error: "access denied", state: "exited" });
  }
  if (mode === "identity lost after send and inventory unreadable") b.exit = () => (pin(500, { gproj: "changed" }), { status: "ok" });
  if (mode.endsWith("inventory unreadable")) b.client.runs = async () => { throw new Error("unreadable"); };
  if (mode === "lost reply while alive") b.exit = () => "drop";
  if (mode === "checked write, reply lost on exit") b.exit = () => (b.alive.clear(), "drop");
  if (mode === "alive after dispatch") b.exit = () => ({ status: "ok" });
  if (mode === "failed final enumeration") b.client.runs = async () => { throw new Error("unreadable"); };
  if (mode === "partial final enumeration") b.client.runs = async () => [{ pid: 500, created: NaN, own: true }];
  if (mode === "inventory contradicts the retained handle") {
    b.exit = () => ({ status: "ok" });
    b.client.runs = async () => [];
  }
  if (mode === "gone before hold") b.held.set(500, { kind: "gone" });
  if (mode === "failed initial enumeration") b.client.closePids = () => { throw new Error("partial"); };
  if (mode === "partial candidate enumeration") b.client.closeCandidates = async () => new Map([[500, CREATED], [501, NaN]]);
  const r = await a.close({ force: !["alive after dispatch", "partial final enumeration", "inventory contradicts the retained handle"].includes(mode) });
  expect(r).toMatchObject({ text: expect.stringContaining(heading), isError });
  expect(b.kills).toEqual(mode.startsWith("denied kill") ? [500] : []);
  if (mode === "denied exit") expect(r.text).toContain("Workbench denied the exit.");
  if (mode.startsWith("denied kill")) expect(r.text).toContain("The kill was denied.");
  if (mode === "denied kill then the run is gone") {
    expect(r.text).not.toContain("**closed.**");
    expect(b.alive.size).toBe(0);
    expect(b.exits).toEqual([{ save: false }]);
  }
  if (mode.startsWith("identity lost")) expect(r.text).toContain("No kill was sent because the launch record no longer matches.");
  if (mode === "alive after dispatch") expect(r.text).toContain("NET API exit");
  if (["failed initial enumeration", "partial candidate enumeration", "wrong peer", "failed before write, then exited"].includes(mode)) untouched(b);
});

it("two runs get independent evidence", async () => {
  const { b, a, read } = await setup([500, 501]);
  const r = await a.close();
  expect(r).toMatchObject({ isError: true, text: expect.stringContaining("**closed.** PID 500") });
  expect(r.text).toContain("**refused (the pinned run is not the verified port owner).** PID 501");
  expect(read).toHaveBeenCalledTimes(2);
  expect(b.exits).toEqual([GUARDED]);
});

it("an own close succeeds without mentioning other runs", async () => {
  const { a, b, pin } = await setup([500, 501, 502]);
  pin(501, { profile: "b" });
  pin(502, { profile: undefined });
  const r = await a.close();
  expect(r).toMatchObject({ isError: false, text: expect.stringContaining("**closed.** PID 500") });
  expect(r.text).not.toMatch(/501|502|other runs/i);
  expect([...b.alive]).toEqual([501, 502]);
  expect(b.exits).toEqual([GUARDED]);
});

it.skipIf(process.platform !== "win32")("partial tasklist output is not an inventory, even with a valid first row", async () => {
  const { b, a } = await setup();
  inventory.tasklist = '"ArmaReforgerWorkbenchSteamDiag.exe","500","Console","1","1 K"\r\n"ArmaReforgerWorkbenchSteamDiag.exe","501"';
  b.client.closePids = (config) => findWorkbenchPids(config, true);
  expect(await a.close({ force: true })).toEqual({ text: "Could not tell what is running; nothing sent.", isError: true });
  untouched(b);
});

it.each(["wb_handlers", "wb_cleanup"])("%s still names the stdio route in a profile", async (name) => {
  const { a } = await setup();
  await expect(a.call(name)).rejects.toThrow(/use a stdio session/);
});

it("a title that turns dirty after the world read is refused, and only that read was sent", async () => {
  const { b, a, read } = await setup();
  read.mockResolvedValueOnce({ wins: [CLEAN] }).mockResolvedValue({ wins: [DIRTY] });
  const r = await a.close();
  expect(r).toMatchObject({ isError: true, text: expect.stringContaining("refused (the World Editor title shows unsaved changes)") });
  expect(b.sent).toEqual(["EMCP_WB_EditorControl:worldInfo"]);
  expect(b.exits).toEqual([]);
});

it("numeric wire flags still close the checked world", async () => {
  const { b, a } = await setup();
  b.world = { ...(b.world as object), prefabEditMode: 0, gameMode: 0 } as never;
  expect(await a.close()).toMatchObject({ isError: false, text: expect.stringContaining("**closed.** PID 500") });
  expect(b.exits).toEqual([GUARDED]);
});

it("with no world open, a world read without an entity count (old handler scripts) gets no exit", async () => {
  const { b, a } = await setup();
  b.world = { status: "ok", worldPath: "", absPath: "", prefabEditMode: false, gameMode: false } as never;
  expect(await a.close()).toMatchObject({ isError: true, text: expect.stringContaining("do not report the entity count") });
  expect(b.exits).toEqual([]);
});
