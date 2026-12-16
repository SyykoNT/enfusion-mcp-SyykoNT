import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { pidInstanceFile } from "../../src/utils/instances.js";
import { eventLines, formatConnectionStatus, ensureMode, portOwnerLines } from "../../src/workbench/status.js";
import type { Config } from "../../src/config.js";
import { ownWorkbench } from "../helpers/own-workbench.js";
import { encodePascalString, decodePascalString, decodeInt32LE } from "../../src/workbench/protocol.js";

function createMockWorkbench(
  handler: (apiFunc: string, params: Record<string, unknown>) => unknown
): { server: Server; port: number; close: () => Promise<void> } {
  const server = createServer((socket: Socket) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      try {
        const buf = Buffer.concat(chunks);
        let offset = 0;
        const { bytesRead: b0 } = decodeInt32LE(buf, offset);
        offset += b0;
        const { bytesRead: b1 } = decodePascalString(buf, offset);
        offset += b1;
        const { bytesRead: b2 } = decodePascalString(buf, offset);
        offset += b2;
        const { value: payload } = decodePascalString(buf, offset);
        const parsed = JSON.parse(payload);
        const { APIFunc, ...params } = parsed;
        const response = handler(APIFunc, params);
        const statusBuf = encodePascalString("Ok");
        const payloadBuf = encodePascalString(JSON.stringify(response));
        socket.end(Buffer.concat([statusBuf, payloadBuf]));
      } catch (e) {
        const errBuf = encodePascalString(`Error: ${String(e)}`);
        socket.end(errBuf);
      }
    });
  });

  let resolvedPort = 0;
  server.listen(0);
  const addr = server.address();
  if (addr && typeof addr !== "string") {
    resolvedPort = addr.port;
  }

  return {
    server,
    port: resolvedPort,
    close: () => new Promise((res) => server.close(() => res())),
  };
}

describe("formatConnectionStatus", () => {
  const noWatch = mkdtempSync(join(tmpdir(), "emcp-status-watch-"));

  it("shows disconnected for fresh client", () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    const status = formatConnectionStatus(client, noWatch);
    expect(status).toContain("disconnected");
  });

  it("shows edit mode after call with mode=edit", async () => {
    const mock = createMockWorkbench(() => ({ mode: "edit" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    await client.call("EMCP_WB_Ping");
    const status = formatConnectionStatus(client, noWatch);
    expect(status).toContain("edit mode");
    await mock.close();
  });

  it("shows play mode after call with mode=play", async () => {
    const mock = createMockWorkbench(() => ({ mode: "play" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    await client.call("EMCP_WB_Ping");
    const status = formatConnectionStatus(client, noWatch);
    expect(status).toContain("play mode");
    await mock.close();
  });

  it("shows connected (mode unknown) when no mode in response", async () => {
    const mock = createMockWorkbench(() => ({ status: "ok" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    await client.call("ReloadScripts");
    const status = formatConnectionStatus(client, noWatch);
    expect(status).toContain("mode unknown");
    await mock.close();
  });
});

describe("ensureMode", () => {
  let mock: ReturnType<typeof createMockWorkbench> | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  function clientInMode(mode: string): WorkbenchClient {
    mock = createMockWorkbench((apiFunc) => (apiFunc === "EMCP_WB_GetState" ? { status: "ok", mode } : {}));
    return new WorkbenchClient("127.0.0.1", mock.port);
  }

  it("passes in edit mode without a prior wb_state", async () => {
    expect(await ensureMode(clientInMode("edit"), "edit", "create entity")).toBeNull();
  });

  it("reads the state itself: a fresh client knows no mode until the gate's own query, which records it", async () => {
    const client = clientInMode("edit");
    expect(client.state.mode).toBe("unknown");
    expect(await ensureMode(client, "edit", "create entity")).toBeNull();
    expect(client.state.mode).toBe("edit");
  });

  it("when the state query fails, the refusal says why", async () => {
    mock = createMockWorkbench(() => { throw new Error("Undefined API func"); });
    const noHandlers = await ensureMode(new WorkbenchClient("127.0.0.1", mock.port), "edit", "save");
    expect(noHandlers).toMatch(/^Cannot save: handlers not loaded in the Workbench on port \d+: it answered "Undefined API func" for EMCP_WB_GetState\./);
    await mock.close();
    mock = createMockWorkbench((apiFunc) => (apiFunc === "EMCP_WB_GetState" ? { status: "error", message: "boom" } : {}));
    const failed = await ensureMode(new WorkbenchClient("127.0.0.1", mock.port), "edit", "save");
    expect(failed).toBe("Cannot save: could not read the Workbench mode; run wb_diagnose.");
    expect(failed).not.toContain("wb_state");
  });

  it("refuses edit actions during play and names wb_stop", async () => {
    const result = await ensureMode(clientInMode("game"), "edit", "create entity");
    expect(result).toContain("play mode");
    expect(result).toContain("wb_stop");
  });

  it("refuses edit actions with no world open and names wb_open_resource", async () => {
    expect(await ensureMode(clientInMode("no_world"), "edit", "save")).toContain("wb_open_resource");
  });

  it("passes a play action during play", async () => {
    expect(await ensureMode(clientInMode("game"), "play", "stop play mode")).toBeNull();
  });

  it("refuses when Workbench is not running and never launches it", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1, {} as Config);
    const launch = vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched" });
    const result = await ensureMode(client, "edit", "save");
    expect(result).toContain("not running on 127.0.0.1:1");
    expect(launch).not.toHaveBeenCalled();
  });

  it("on a timeout, adds the automatic watch check's line", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1, { autoWatch: true } as Config);
    vi.spyOn(client, "probeMode").mockResolvedValue("timeout");
    client.watchCheck = async () => ({ ok: true, text: "Workbench PID 19524 is watched by watcher PID 600.", run: { pid: 19524, created: 1_000 } });
    ownWorkbench(client, 19524);
    const result = await ensureMode(client, "edit", "save");
    expect(result).toContain("Cannot save: Workbench did not answer within 3 s");
    expect(result).toContain("\nWatchdog: Workbench PID 19524 is watched by watcher PID 600.\n");
    expect(result).toContain("ask the user to check Workbench");
  });

  it("on a timeout, a check that never settles is named and the refusal still arrives; with the watch off there is no line", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1, { autoWatch: true } as Config);
    vi.spyOn(client, "probeMode").mockResolvedValue("timeout");
    client.watchCheck = () => new Promise(() => {});
    client.watchWaitMs = 50;
    expect(await ensureMode(client, "edit", "save")).toContain("Watchdog: the watch check did not finish in 0.05 s");
    const off = new WorkbenchClient("127.0.0.1", 1, { autoWatch: false } as Config);
    vi.spyOn(off, "probeMode").mockResolvedValue("timeout");
    expect(await ensureMode(off, "edit", "save")).not.toContain("Watchdog");
  });
});

describe("formatConnectionStatus: a Workbench that does not hold the NET API port", () => {
  const dir = mkdtempSync(join(tmpdir(), "emcp-status-owner-"));
  const state = (pid: number, extra: Record<string, unknown>) =>
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, watcherPid: process.pid, owned: false, state: "ok", since: 0, lastLines: [], actions: [], dismiss: "watched", autoRecover: false, updated: 0, host: "127.0.0.1", port: 5775, started: 1, stockImage: true, ...extra }));
  const footer = () => {
    const client = new WorkbenchClient("127.0.0.1", 5775);
    client.ownerProbe.root = dir;
    return formatConnectionStatus(client, dir);
  };

  it("says its own Workbench does not hold the port, naming no other process, only for a live state whose owner differs", () => {
    state(100, { portOwner: 200 });
    expect(footer()).toContain("Workbench PID 100 does not hold NET API port 5775.");
    expect(footer()).not.toContain("200");
    for (const extra of [{ portOwner: 100 }, { portOwner: null }, {}, { state: "exited", portOwner: 200 }]) {
      state(100, extra);
      expect(footer()).not.toContain("does not hold");
    }
  });

  it("gives no line when the watcher of the state is dead", () => {
    state(100, { portOwner: 200 });
    const here = { host: "127.0.0.1", port: 5775 };
    expect(portOwnerLines(here, dir, () => true)).toContain("does not hold");
    expect(portOwnerLines(here, dir, () => false)).toBe("");
  });

  it("F11: the W1 port-owner line requires a stock run with no conflicting launch record", () => {
    state(101, { portOwner: 200, stockImage: undefined, stock: true, started: 2 });
    expect(footer()).not.toContain("does not hold");
    state(101, { portOwner: 200, started: 2 });
    expect(footer()).toContain("Workbench PID 101 does not hold");
    writeFileSync(pidInstanceFile(dir, 101), JSON.stringify({ kind: "workbench", pid: 101, created: 2, port: 5775, ownerPid: 123 }));
    expect(footer()).not.toContain("does not hold");
  });
});

describe("eventLines: the settings kind", () => {
  it("shows a settings event in the footer line like the other watcher events, and still skips a kind it does not know", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-status-settings-"));
    const line = (kind: string, action: string, t: number) => JSON.stringify({ t, pid: 1, action, kind });
    writeFileSync(join(dir, "events.jsonl"), [line("settings", "SETTINGS 10:00:00 f.conf: blocks gone: CSI_X (restore from your own backup)", 5), line("other", "not shown", 6), ""].join("\n"));
    expect(eventLines(dir, { since: 0, offset: 0 })).toEqual(["SETTINGS 10:00:00 f.conf: blocks gone: CSI_X (restore from your own backup)"]);
    expect(eventLines(dir, { since: 5, offset: 0 })).toEqual([]);
  });
});
