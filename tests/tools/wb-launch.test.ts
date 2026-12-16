import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-wbl-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const killed = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  killPids: vi.fn(() => { killed.calls++; }),
}));

const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { pidInstanceFile, writeInstance } = await import("../../src/utils/instances.js");

type Reply = { isError?: boolean; content: { text: string }[] };
function launchTool(config: Config, client: InstanceType<typeof WorkbenchClient>) {
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, config, client);
  return tools.wb_launch;
}

describe("wb_launch", () => {
  it("names the actions available after a lane launch", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.ping = async () => false;
    client.ensureRunning = async () => ({ outcome: "launched" });
    client.probeMode = async () => "edit";
    const r = await launchTool({ lane: "W2" } as Config, client)({ gprojPath: join(home, "A", "addon.gproj") });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("wb_close with save=false and a clean world or no world, runtime inspection and calls, and pinned NET API tools can act only on the run this session started with wb_launch.");
    expect(r.content[0].text).not.toContain("All `wb_*` tools");
  });

  it("leaves defaultMod alone when the launch is refused", async () => {
    const config = { defaultMod: "TestAddon" } as Config;
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.ping = async () => false;
    client.ensureRunning = async () => { throw new WorkbenchError("Refused: protected", "LAUNCH_FAILED"); };
    const tools: Record<string, (a: Record<string, unknown>) => Promise<{ isError?: boolean }>> = {};
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, config, client);
    const r = await tools.wb_launch({ gprojPath: "C:\projects\Coalition-Reforger-Framework\addon.gproj" });
    expect(r.isError).toBe(true);
    expect(config.defaultMod).toBe("TestAddon");
  });
});

describe("wb_launch reply after handlers were refreshed", () => {
  it("carries the line that names the replaced and added files", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.ping = async () => false;
    const note = "Handler scripts in X refreshed from this MCP version: replaced EMCP_WB_Clipboard.c; added EMCP_WB_Components.c.";
    client.ensureRunning = async () => ({ outcome: "launched", note });
    client.probeMode = async () => "edit";
    const r = await launchTool({} as Config, client)({ gprojPath: join(home, "A", "addon.gproj") });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(note);
  });
});

describe("wb_launch with a Workbench that already answers the port", () => {
  const mine = join(home, "A", "addon.gproj");
  const other = join(home, "B", "addon.gproj");
  const row = (OwningProcess: number, LocalAddress = "0.0.0.0") => ({ LocalAddress, LocalPort: 5775, OwningProcess });
  const LISTEN = JSON.stringify(row(4321));

  function recorded(port = 5775) {
    const root = mkdtempSync(join(tmpdir(), "emcp-wbl-rec-"));
    writeInstance(pidInstanceFile(root, 4321), {
      kind: "workbench", name: "wb", pid: 4321, ownerPid: 999_996, ownerStartedAt: 1, ownerCreated: 1, startedAt: 1, exe: "wb.exe", port, created: 1,
    });
    return root;
  }
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill"), { code: "ESRCH" });
  });

  function answering(opts: { host?: string; platform?: NodeJS.Platform; listeners?: string; proc?: string | null; owned?: boolean; recordPort?: number } = {}) {
    const client = new WorkbenchClient(opts.host ?? "127.0.0.1", 5775);
    client.ping = async () => true;
    const cmd = opts.proc === undefined ? `ArmaReforgerWorkbenchSteamDiag.exe -gproj "${other}" -addonsDir "x"` : opts.proc;
    const listeners = vi.fn(async () => opts.listeners ?? LISTEN);
    const proc = vi.fn(async () => (cmd === null ? undefined : { pid: 4321, ppid: 1, cmd, created: 1 }));
    client.ownerProbe = {
      platform: opts.platform ?? "win32",
      proc,
      listeners,
      root: opts.owned || opts.recordPort ? recorded(opts.recordPort) : mkdtempSync(join(tmpdir(), "emcp-wbl-none-")),
    };
    const ensureRunning = vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched" });
    return { client, listeners, proc, ensureRunning };
  }

  it("refuses a different project: names PID, project and who started it; starts, saves and kills nothing", async () => {
    killed.calls = 0;
    const config = { defaultMod: "TestAddon" } as Config;
    for (const owned of [false, true]) {
      const { client, ensureRunning } = answering({ owned });
      const r = await launchTool(config, client)({ gprojPath: mine });
      expect(r.isError).toBe(true);
      const text = r.content[0].text;
      for (const part of ["PID 4321", other, owned ? ", started by wb_launch." : ", not owned: no launch record (not started by wb_launch).", "close it or ask whoever uses it"]) expect(text).toContain(part);
      if (owned) expect(text).not.toContain("not owned");
      expect(ensureRunning).not.toHaveBeenCalled();
    }
    expect(config.defaultMod).toBe("TestAddon");
    expect(killed.calls).toBe(0);
  });

  it("takes PID, project and owned from one listener read and one process read", async () => {
    const one = answering({ owned: true });
    expect(await one.client.portOwnerInfo()).toEqual({ pid: 4321, created: 1, gproj: other, addonsDir: "x", owned: true });
    expect(one.listeners).toHaveBeenCalledTimes(1);
    expect(one.proc.mock.calls).toEqual([[4321]]);
  });

  it("reports an IPv6-only listener", async () => {
    const six = answering({ owned: true, listeners: JSON.stringify(row(4321, "::")) });
    expect(await six.client.portOwnerInfo()).toEqual({ pid: 4321, created: 1, gproj: other, addonsDir: "x", owned: true });
    expect((await six.client.answeringWorkbench()).line).toBe(`Workbench PID 4321 answers NET API port 5775: project ${other}, started by wb_launch.`);
  });

  it.each([
    ["several listeners, one order", JSON.stringify([row(4321), row(80, "::1")]), "Several processes listen on NET API port 5775."],
    ["several listeners, other order", JSON.stringify([row(80, "::1"), row(4321)]), "Several processes listen on NET API port 5775."],
    ["a failed read", "", "Who listens on NET API port 5775 could not be read."],
    ["a bad row", JSON.stringify([row(4321), row(0)]), "Who listens on NET API port 5775 could not be read."],
  ])("names no PID and no project for %s", async (_why, listeners, says) => {
    const c = answering({ owned: true, listeners });
    const o = await c.client.portOwnerInfo();
    expect([o.pid, o.gproj, o.owned]).toEqual([undefined, undefined, undefined]);
    const r = await c.client.answeringWorkbench(mine);
    expect(r).toEqual({ line: `A Workbench answers NET API port 5775: project unknown. ${says}` });
    expect(c.proc).not.toHaveBeenCalled();
  });

  it("a record for another port is not owned", async () => {
    const c = answering({ recordPort: 5776 });
    expect(await c.client.portOwnerInfo()).toEqual({ pid: 4321, created: 1, gproj: other, addonsDir: "x", owned: false, why: "the launch record is not for port 5775" });
    expect((await c.client.answeringWorkbench()).line).toContain("not owned: the launch record is not for port 5775.");
  });

  it("says why a recorded Workbench is not owned: its MCP may still be running", async () => {
    const c = answering({ owned: true });
    vi.mocked(process.kill).mockImplementationOnce(() => {
      throw Object.assign(new Error("kill"), { code: "EPERM" });
    });
    expect((await c.client.answeringWorkbench()).line).toBe(
      `Workbench PID 4321 answers NET API port 5775: project ${other}, not owned: started by another MCP that is still running, or whose end could not be shown.`
    );
  });

  it("shares the same project, or any project when none is asked for, with the identity line", async () => {
    const config = { defaultMod: "TestAddon" } as Config;
    const same = answering({ proc: `ArmaReforgerWorkbenchSteamDiag.exe -gproj "${mine}"` });
    const r = await launchTool(config, same.client)({ gprojPath: mine });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("Workbench Already Running");
    expect(r.content[0].text).toContain(`Workbench PID 4321 answers NET API port 5775: project ${mine}, not owned: no launch record (not started by wb_launch).`);
    expect(config.defaultMod).toBe("A");
    const none = answering();
    const r2 = await launchTool(config, none.client)({});
    expect(r2.isError).toBeUndefined();
    expect(r2.content[0].text).toContain(`project ${other}, not owned: no launch record (not started by wb_launch).`);
    expect(same.ensureRunning).not.toHaveBeenCalled();
    expect(none.ensureRunning).not.toHaveBeenCalled();
  });

  it("says 'project unknown' and does not refuse when the owner cannot be told", async () => {
    const cases: [string, ReturnType<typeof answering>, boolean][] = [
      ["no -gproj", answering({ proc: "ArmaReforgerWorkbenchSteamDiag.exe" }), true],
      ["listener read failed", answering({ listeners: "" }), true],
      ["process read failed", answering({ proc: null }), true],
      ["non-local host", answering({ host: "192.0.2.1" }), false],
      ["non-Windows", answering({ platform: "linux" }), false],
    ];
    for (const [why, { client, listeners }, reads] of cases) {
      const r = await launchTool({} as Config, client)({ gprojPath: mine });
      expect(r.isError, why).toBeUndefined();
      expect(r.content[0].text, why).toContain("project unknown");
      expect(listeners.mock.calls.length, why).toBe(reads ? 1 : 0);
    }
    const unread = "Workbench PID 4321 answers NET API port 5775: project unknown, not owned: the process could not be read.";
    expect((await answering({ proc: null }).client.answeringWorkbench(mine))).toEqual({ line: unread });
    const wrongRow = answering({ owned: true });
    wrongRow.client.ownerProbe.proc = async () => ({ pid: 80, ppid: 1, cmd: `wb.exe -gproj "${other}"`, created: 1 });
    expect(await wrongRow.client.answeringWorkbench(mine)).toEqual({ line: unread });
  });
});

describe("wb_launch after a refused open", () => {
  const STALE = "Tools that read World Editor state are refused: a refused open left the world unstable. Open a world with wb_open_resource (a .ent) or restart Workbench.";

  async function staleClient() {
    const client = new WorkbenchClient("127.0.0.1", 5775);
    client.worldProbe = { netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4321\r\n", titles: async () => ({ wins: [] }) };
    client.ownerProbe = { platform: "win32", proc: async () => undefined, listeners: async () => "" };
    vi.spyOn(client as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({ status: "error", message: "Workbench could not open: X.et" });
    await expect(client.call("EMCP_WB_EditorControl", { action: "openResource", path: "X.et" })).rejects.toThrow("Workbench could not open");
    vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched" });
    return client;
  }

  it.each([["Already Running", true], ["Ready", false]])("the %s reply says the stale line, not that all tools are available", async (title, answers) => {
    const client = await staleClient();
    client.ping = async () => answers;
    const text = (await launchTool({} as Config, client)({})).content[0].text;
    expect(text).toContain("**Workbench " + title + "**");
    expect(text).not.toContain("tools are available");
    expect(text).toContain(STALE);
  });

  it("a launch without a target records the addon the client opened", async () => {
    const config = { defaultMod: "Scratch", launchedGproj: "C:\\old\\Old\\addon.gproj" } as Config;
    const gproj = join(home, "Fallback", "addon.gproj");
    const client = new WorkbenchClient("127.0.0.1", 1);
    vi.spyOn(client, "ping").mockResolvedValue(false);
    vi.spyOn(client, "probeMode").mockResolvedValue("edit");
    vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched", gproj });
    await launchTool(config, client)({});
    expect([config.defaultMod, config.launchedGproj]).toEqual(["Fallback", gproj]);
  });

  it("keeps the folders the launch really used, also when a second call joined it", async () => {
    const config = {} as Config;
    const gproj = join(home, "Mission", "addon.gproj");
    const client = new WorkbenchClient("127.0.0.1", 1);
    vi.spyOn(client, "ping").mockResolvedValue(false);
    vi.spyOn(client, "probeMode").mockResolvedValue("edit");
    vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched", gproj, addonsDirs: [home] });
    await launchTool(config, client)({ gprojPath: gproj });
    expect(config.launchedAddonsDirs).toEqual([home]);
    vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "already-running", line: "PID 1" });
    await launchTool(config, client)({ gprojPath: process.platform === "win32" ? gproj.toUpperCase() : gproj });
    expect(config.launchedAddonsDirs).toEqual([home]);
    await launchTool(config, client)({ gprojPath: join(home, "Other", "addon.gproj") });
    expect(config.launchedAddonsDirs).toBeUndefined();
  });
});

describe("wb_launch failure causes", () => {
  it("names one cause and one next step under the heading", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.ping = async () => false;
    client.ensureRunning = async () => { throw new WorkbenchError("Refused: Steam is not running in this Windows session. Nothing was written or started.", "LAUNCH_FAILED"); };
    const r = await launchTool({} as Config, client)({ gprojPath: join(home, "A", "addon.gproj") });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*Launch Failed\*\*\n\nCause: Steam not running\. Next step: Start Steam/);
  });

  it("does not report ready while the mode cannot be read or the handlers are not loaded", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    client.ping = async () => false;
    client.ensureRunning = async () => ({ outcome: "launched" });
    client.probeMode = async () => "no_handlers";
    const r = await launchTool({} as Config, client)({ gprojPath: join(home, "A", "addon.gproj") });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*Spawned, not ready\*\*\n\nCause: handler compile error\./);
    client.probeMode = async () => "timeout";
    const t = await launchTool({} as Config, client)({ gprojPath: join(home, "A", "addon.gproj") });
    expect(t.content[0].text).toContain("Cause: still loading.");
    client.probeMode = async () => "no_world";
    expect((await launchTool({} as Config, client)({ gprojPath: join(home, "A", "addon.gproj") })).isError).toBeUndefined();
  });

  it("answers still loading at the request limit; the next call gets that launch's result", async () => {
    vi.useFakeTimers();
    try {
      const client = new WorkbenchClient("127.0.0.1", 1);
      client.ping = async () => false;
      client.blockingDialog = async () => undefined;
      client.probeMode = async () => "edit";
      let starts = 0;
      let done!: () => void;
      client.ensureRunning = () => (starts++, new Promise((r) => (done = () => r({ outcome: "launched" }))));
      const tool = launchTool({} as Config, client);
      const first = tool({ gprojPath: join(home, "L", "addon.gproj") });
      await vi.advanceTimersByTimeAsync(80_000);
      const r = await first;
      expect(r.content[0].text).toMatch(/^\*\*Spawned, not ready\*\*\n\nCause: still loading\./);
      done();
      const again = await tool({ gprojPath: join(home, "L", "addon.gproj") });
      expect(again.content[0].text).toMatch(/^\*\*Workbench Ready\*\*/);
      expect(starts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a finished earlier launch whose Workbench is gone does not answer Ready and starts again in the same call", async () => {
    vi.useFakeTimers();
    try {
      const client = new WorkbenchClient("127.0.0.1", 1);
      client.ping = async () => false;
      client.blockingDialog = async () => undefined;
      client.probeMode = async () => "edit";
      let starts = 0;
      let done!: () => void;
      client.ensureRunning = () => (starts++, new Promise((r) => (done = () => r({ outcome: "launched" }))));
      const tool = launchTool({} as Config, client);
      const first = tool({ gprojPath: join(home, "G", "addon.gproj") });
      await vi.advanceTimersByTimeAsync(80_000);
      await first;
      done();
      await vi.advanceTimersByTimeAsync(0);
      client.probeMode = async () => "not_running";
      client.ensureRunning = async () => (starts++, client.probeMode = async () => "edit", { outcome: "launched" });
      const again = await tool({ gprojPath: join(home, "G", "addon.gproj") });
      expect(starts).toBe(2);
      expect(again.content[0].text).toMatch(/^\*\*Workbench Ready\*\*/);
    } finally {
      vi.useRealTimers();
    }
  });
});
