import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchClient, WorkbenchError, buildLaunchArgs } from "../../src/workbench/client.js";
import { OWN_CMD, ownWorkbench } from "../helpers/own-workbench.js";
import type { Config } from "../../src/config.js";
import { ensureWatched } from "../../src/watchdog/auto-attach.js";
import { logger } from "../../src/utils/logger.js";
import {
  decodePascalString,
  decodeInt32LE,
  encodePascalString,
} from "../../src/workbench/protocol.js";

vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldWhereItCan(orig));

vi.mock("../../src/utils/process.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  findPids: vi.fn(() => []),
  netstat: async () => "",
}));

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

describe("WorkbenchClient", () => {
  let mockServer: ReturnType<typeof createMockWorkbench>;
  let client: WorkbenchClient;

  beforeEach(() => {
    mockServer = createMockWorkbench((apiFunc, params) => {
      if (apiFunc === "EMCP_WB_Ping") {
        return { status: "ok", mode: "edit", message: "EnfusionMCP Workbench bridge active" };
      }
      if (apiFunc === "GetLoadedProjects") {
        return { "Loaded Projects": ["ArmaReforger", "TestMod"] };
      }
      if (apiFunc === "ReloadScripts") {
        return { status: "ok" };
      }
      if (apiFunc === "EMCP_WB_ListEntities") {
        return {
          count: 2,
          entities: [
            { name: "Tree_01", className: "SCR_DestructibleEntity" },
            { name: "House_02", className: "BuildingEntity" },
          ],
        };
      }
      return { error: `Unknown function: ${apiFunc}` };
    });
    client = new WorkbenchClient("127.0.0.1", mockServer.port);
  });

  afterEach(async () => {
    await mockServer.close();
  });

  it("calls a built-in function", async () => {
    const result = await client.call<{ status: string }>("ReloadScripts");
    expect(result.status).toBe("ok");
  });

  it("calls a custom handler with params", async () => {
    const result = await client.call<{
      count: number;
      entities: Array<{ name: string; className: string }>;
    }>("EMCP_WB_ListEntities", { offset: 0, limit: 50 });
    expect(result.count).toBe(2);
    expect(result.entities).toHaveLength(2);
    expect(result.entities[0].name).toBe("Tree_01");
  });

  it("ping returns true when server is running", async () => {
    const ok = await client.ping();
    expect(ok).toBe(true);
  });

  it("ping returns false when server is down", async () => {
    await mockServer.close();
    const deadClient = new WorkbenchClient("127.0.0.1", 1);
    const ok = await deadClient.ping();
    expect(ok).toBe(false);
  });

  it("throws CONNECTION_REFUSED on bad port", async () => {
    const badClient = new WorkbenchClient("127.0.0.1", 1);
    await expect(
      badClient.call("ReloadScripts", {})
    ).rejects.toThrow(WorkbenchError);
    try {
      await badClient.call("ReloadScripts", {});
    } catch (e) {
      expect(e).toBeInstanceOf(WorkbenchError);
      expect((e as WorkbenchError).code).toBe("CONNECTION_REFUSED");
    }
  });

  describe("on a slow response", () => {
    const openSockets: Socket[] = [];
    let slowServer: Server;
    let slowClient: WorkbenchClient;
    beforeEach(() => {
      slowServer = createServer({ allowHalfOpen: true }, (socket) => {
        openSockets.push(socket);
        socket.on("data", () => {});
      });
      slowServer.listen(0);
      const addr = slowServer.address();
      slowClient = new WorkbenchClient("127.0.0.1", addr && typeof addr !== "string" ? addr.port : 0);
      slowClient.dialogProbe = async () => [];
      ownWorkbench(slowClient, 7);
    });
    afterEach(async () => {
      for (const s of openSockets.splice(0)) s.destroy();
      await new Promise<void>((res) => slowServer.close(() => res()));
    });

    it("throws TIMEOUT", async () => {
      await expect(slowClient.call("ReloadScripts", {}, { timeout: 200 })).rejects.toThrow("timed out");
    });

    it("names the open dialog, keeps TIMEOUT and carries the dialogs", async () => {
      const modal = { hwnd: 5, cls: "Qt683QWindowIcon", text: "Validating $A:Worlds/B.ent", visible: true, children: [{ hwnd: 0, cls: "Text", text: "File data structure of the world is obsolete" }], buttons: ["Yes", "No"] };
      slowClient.dialogProbe = async () => [{ pid: 7, dialogs: [modal] }];
      const err = await slowClient.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkbenchError);
      expect(err.code).toBe("TIMEOUT");
      expect(err.message).toContain("timed out");
      expect(err.message).toContain("[obsolete_world]");
      expect(err.message).toContain("may still run");
      expect(err.dialogs).toHaveLength(1);
    });

    it("still throws TIMEOUT, saying the check is unavailable, when the dialog check throws", async () => {
      slowClient.dialogProbe = async () => { throw new Error("no powershell"); };
      const err = await slowClient.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
      expect(err.code).toBe("TIMEOUT");
      expect(err.message).toContain("dialog check unavailable: no powershell");
    });

    it("never runs the dialog check for ping()", async () => {
      const probe = vi.fn(async () => []);
      const c = new WorkbenchClient("127.0.0.1", 1);
      c.dialogProbe = probe;
      expect(await c.ping()).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    });
  });

  it("toString shows host and port", () => {
    expect(client.toString()).toContain("127.0.0.1");
    expect(client.toString()).toContain(String(mockServer.port));
  });

  it("state starts as disconnected/unknown", () => {
    const freshClient = new WorkbenchClient("127.0.0.1", 1);
    expect(freshClient.state.connected).toBe(false);
    expect(freshClient.state.mode).toBe("unknown");
    expect(freshClient.state.lastUpdated).toBe(0);
  });

  it("state.connected becomes true after successful call", async () => {
    expect(client.state.connected).toBe(false);
    await client.call("ReloadScripts");
    expect(client.state.connected).toBe(true);
    expect(client.state.lastUpdated).toBeGreaterThan(0);
  });

  it("state.mode is extracted from response with mode field", async () => {
    await client.call("EMCP_WB_Ping");
    expect(client.state.mode).toBe("edit");
    expect(client.state.connected).toBe(true);
  });

  it("state.mode stays unknown for responses without mode field", async () => {
    await client.call("ReloadScripts");
    expect(client.state.mode).toBe("unknown");
    expect(client.state.connected).toBe(true);
  });

  it("state.connected becomes false on connection refused", async () => {
    await client.call("ReloadScripts");
    expect(client.state.connected).toBe(true);

    const badClient = new WorkbenchClient("127.0.0.1", 1);
    try {
      await badClient.call("ReloadScripts", {});
    } catch {}
    expect(badClient.state.connected).toBe(false);
    expect(badClient.state.mode).toBe("unknown");
  });

  it("state tracks mode changes across calls", async () => {
    await mockServer.close();
    mockServer = createMockWorkbench((apiFunc) => {
      if (apiFunc === "EMCP_WB_EditorControl") {
        return { status: "ok", mode: "play" };
      }
      if (apiFunc === "EMCP_WB_GetState") {
        return { mode: "edit", entityCount: 5 };
      }
      return { status: "ok" };
    });
    const stateClient = new WorkbenchClient("127.0.0.1", mockServer.port);

    await stateClient.call("EMCP_WB_EditorControl", { action: "play" });
    expect(stateClient.state.mode).toBe("play");

    await stateClient.call("EMCP_WB_GetState");
    expect(stateClient.state.mode).toBe("edit");
  });

  it("refreshState updates cached state", async () => {
    await mockServer.close();
    mockServer = createMockWorkbench((apiFunc) => {
      if (apiFunc === "EMCP_WB_GetState") {
        return { mode: "play", entityCount: 10 };
      }
      return { status: "ok" };
    });
    const stateClient = new WorkbenchClient("127.0.0.1", mockServer.port);

    expect(stateClient.state.mode).toBe("unknown");
    const state = await stateClient.refreshState();
    expect(state.mode).toBe("play");
    expect(state.connected).toBe(true);
    expect(stateClient.state.mode).toBe("play");
  });

  it("refreshState returns disconnected on failure", async () => {
    const badClient = new WorkbenchClient("127.0.0.1", 1);
    const state = await badClient.refreshState();
    expect(state.connected).toBe(false);
    expect(state.mode).toBe("unknown");
  });
});

describe("WorkbenchClient in-band error status", () => {
  let mock: ReturnType<typeof createMockWorkbench>;

  afterEach(async () => {
    if (mock) await mock.close();
  });

  it("throws WorkbenchError carrying the handler's message", async () => {
    mock = createMockWorkbench(() => ({ status: "error", message: "Entity not found: Foo" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    await expect(
      client.call("EMCP_WB_ModifyEntity", { name: "Foo" })
    ).rejects.toThrow("Entity not found: Foo");
  });

  it("throws a WorkbenchError specifically, so tool catch blocks handle it", async () => {
    mock = createMockWorkbench(() => ({ status: "error", message: "boom" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    await expect(
      client.call("EMCP_WB_Anything", {})
    ).rejects.toBeInstanceOf(WorkbenchError);
  });

  it("still throws when the handler omits a message", async () => {
    mock = createMockWorkbench(() => ({ status: "error" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    await expect(
      client.call("EMCP_WB_Anything", {})
    ).rejects.toThrow(/without a message/);
  });

  it("returns the response untouched when tolerateErrorStatus is set", async () => {
    mock = createMockWorkbench(() => ({ status: "error", message: "registration failed" }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    const result = await client.call<{ status: string; message: string }>(
      "EMCP_WB_Resources",
      { action: "register" },
      { tolerateErrorStatus: true }
    );
    expect(result.status).toBe("error");
    expect(result.message).toBe("registration failed");
  });

  it("passes a successful response through unchanged", async () => {
    mock = createMockWorkbench(() => ({ status: "ok", mode: "edit", value: 42 }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    const result = await client.call<{ status: string; value: number }>(
      "EMCP_WB_GetState",
      {}
    );
    expect(result.status).toBe("ok");
    expect(result.value).toBe(42);
    expect(client.state.mode).toBe("edit");
  });

  it("does not treat a response without a status field as an error", async () => {
    mock = createMockWorkbench(() => ({ entities: [], entityCount: 0 }));
    const client = new WorkbenchClient("127.0.0.1", mock.port);

    const result = await client.call<{ entityCount: number }>(
      "EMCP_WB_ListEntities",
      {}
    );
    expect(result.entityCount).toBe(0);
  });
});

describe("cleanupHandlerScripts", () => {
  it("removes the handler file, keeps the folders, and reports it", async () => {
    const mod = mkdtempSync(join(tmpdir(), "emcp-"));
    const handlers = join(mod, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(handlers, { recursive: true });
    writeFileSync(join(handlers, "EMCP_WB_Ping.c"), "");
    expect((await new WorkbenchClient("127.0.0.1", 1).cleanupHandlers([mod])).deleted).toHaveLength(1);
    expect(existsSync(handlers)).toBe(true);
    expect(existsSync(join(handlers, "EMCP_WB_Ping.c"))).toBe(false);
  });

  it("keeps other scripts in the handler folder", async () => {
    const mod = mkdtempSync(join(tmpdir(), "emcp-"));
    const handlers = join(mod, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(handlers, { recursive: true });
    writeFileSync(join(handlers, "EMCP_WB_Ping.c"), "");
    writeFileSync(join(handlers, "MY_Probe.c"), "");
    expect((await new WorkbenchClient("127.0.0.1", 1).cleanupHandlers([mod])).deleted).toHaveLength(1);
    expect(existsSync(join(handlers, "EMCP_WB_Ping.c"))).toBe(false);
    expect(existsSync(join(handlers, "MY_Probe.c"))).toBe(true);
  });
});

describe("probeMode", () => {
  let mock: ReturnType<typeof createMockWorkbench> | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it.each([
    ["edit", "edit"],
    ["game", "play"],
    ["no_world", "no_world"],
    ["no_world_editor", "no_world"],
  ])("maps GetState mode %s to %s", async (reply, want) => {
    mock = createMockWorkbench((apiFunc) => (apiFunc === "EMCP_WB_GetState" ? { status: "ok", mode: reply } : {}));
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    expect(await client.probeMode()).toBe(want);
    expect(client.state.connected).toBe(true);
  });

  it("reports no_handlers when Workbench does not know the handler", async () => {
    mock = createMockWorkbench(() => { throw new Error("Undefined API func"); });
    expect(await new WorkbenchClient("127.0.0.1", mock.port).probeMode()).toBe("no_handlers");
  });

  it("reports not_running on a refused port and never launches", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1, {} as Config);
    const launch = vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched" });
    expect(await client.probeMode()).toBe("not_running");
    expect(launch).not.toHaveBeenCalled();
    expect(client.state.connected).toBe(false);
  });

  it("reports timeout when Workbench does not answer within 3 s", async () => {
    const openSockets: Socket[] = [];
    const slow = createServer({ allowHalfOpen: true }, (socket) => {
      openSockets.push(socket);
      socket.on("data", () => {});
    });
    slow.listen(0);
    const addr = slow.address();
    const client = new WorkbenchClient("127.0.0.1", addr && typeof addr !== "string" ? addr.port : 0);
    expect(await client.probeMode()).toBe("timeout");
    for (const s of openSockets) s.destroy();
    await new Promise<void>((res) => slow.close(() => res()));
  }, 6000);
});

describe("handler gate", () => {
  let mock: ReturnType<typeof createMockWorkbench> | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it("after one Undefined API func reply, sends no handler call until the built-in status shows compiled scripts", async () => {
    const seen: string[] = [];
    let loaded = false;
    mock = createMockWorkbench((apiFunc) => {
      seen.push(apiFunc);
      if (apiFunc === "IsWorkbenchRunning") return { IsRunning: true, ScriptsCompiled: true };
      if (apiFunc === "IsWorldEditorRunning") return { IsRunning: true, ScriptsCompiled: true };
      if (!loaded) throw new Error("Undefined API func");
      return { status: "ok", mode: "edit" };
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    await expect(client.rawCall("EMCP_WB_GetState")).rejects.toThrow("Undefined API func");
    const t0 = Date.now();
    await expect(client.rawCall("EMCP_WB_GetState")).rejects.toMatchObject({ code: "HANDLERS_ABSENT", message: expect.stringContaining("handlers not loaded") });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(seen).toEqual(["EMCP_WB_GetState"]);
    loaded = true;
    expect(await client.builtinStatus()).toEqual({ compiled: true, worldEditor: true });
    expect(await client.rawCall("EMCP_WB_GetState")).toMatchObject({ mode: "edit" });
  });

  it("shuts on ScriptsCompiled false and names the ValidateScripts errors", async () => {
    const seen: string[] = [];
    mock = createMockWorkbench((apiFunc) => {
      seen.push(apiFunc);
      if (apiFunc === "IsWorkbenchRunning") return { IsRunning: true, ScriptsCompiled: false };
      if (apiFunc === "IsWorldEditorRunning") return { IsRunning: false, ScriptsCompiled: false };
      if (apiFunc === "ValidateScripts") return { Errors: [{ error: "Undefined variable 'x'", file: "Scripts/Game/My.c", line: 12 }], Warnings: [] };
      return { status: "ok" };
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    expect(await client.builtinStatus()).toEqual({ compiled: false, worldEditor: false });
    await expect(client.rawCall("EMCP_WB_Ping")).rejects.toThrow(/handlers not loaded.*Scripts\/Game\/My\.c:12 Undefined variable 'x'/);
    await expect(client.probeMode()).resolves.toBe("no_handlers");
    expect(seen).not.toContain("EMCP_WB_Ping");
    expect(seen).not.toContain("EMCP_WB_GetState");
  });

  it("shuts on ScriptsCompiled false even when the second status call fails", async () => {
    mock = createMockWorkbench((apiFunc) => {
      if (apiFunc === "IsWorkbenchRunning") return { IsRunning: true, ScriptsCompiled: false };
      throw new Error("protocol trouble");
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    await client.builtinStatus().catch(() => undefined);
    expect(client.handlersHeld).toMatch(/scripts did not compile/);
  });

  it("holds only for the process it was shut for: another PID on the port opens it", async () => {
    mock = createMockWorkbench(() => { throw new Error("Undefined API func"); });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    client.ownerProbe = { ...client.ownerProbe, platform: "win32" };
    const row = (pid: number) => `  TCP    0.0.0.0:${mock!.port}    0.0.0.0:0    LISTENING    ${pid}\r\n`;
    client.worldProbe.netstat = async () => row(42);
    await expect(client.rawCall("EMCP_WB_GetState")).rejects.toThrow("Undefined API func");
    await expect(client.rawCall("EMCP_WB_GetState")).rejects.toMatchObject({ code: "HANDLERS_ABSENT" });
    client.worldProbe.netstat = async () => row(43);
    await expect(client.rawCall("EMCP_WB_GetState")).rejects.toThrow("Undefined API func");
  });

  it("the second status reply shuts it too, and a wb_state after an undefined handler reply is not an error", async () => {
    let second = false;
    mock = createMockWorkbench((apiFunc) => {
      if (apiFunc === "IsWorkbenchRunning") return { IsRunning: true, ScriptsCompiled: true };
      if (apiFunc === "IsWorldEditorRunning") return { IsRunning: true, ScriptsCompiled: second };
      throw new Error("Undefined API func");
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    expect(await client.builtinStatus()).toMatchObject({ compiled: false });
    expect(client.handlersHeld).toMatch(/scripts did not compile/);
    second = true;
    const { registerWbState } = await import("../../src/tools/wb-state.js");
    let tool!: () => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbState({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as never, client);
    const r = await tool();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("- **Scripts compiled:** yes");
  });

  it("a call whose connection is still being checked when the gate shuts is not written", async () => {
    const seen: string[] = [];
    mock = createMockWorkbench((apiFunc) => { seen.push(apiFunc); return { status: "ok" }; });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    client.ownerProbe = { ...client.ownerProbe, platform: "win32" };
    client.handlerConnection = async () => { await new Promise((r) => setTimeout(r, 300)); return undefined as never; };
    const call = client.rawCall("EMCP_WB_ModifyEntity", { action: "rotate" }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 100));
    Object.assign(client, { handlerGate: { why: "handlers not loaded (test)" } });
    expect(await call).toMatchObject({ code: "HANDLERS_ABSENT" });
    expect(seen).toEqual([]);
  });

  it("wb_connect names a dialog that opens after the built-in status", async () => {
    const client = new WorkbenchClient("127.0.0.1", 5775);
    client.builtinStatus = async () => ({ compiled: true, worldEditor: true });
    client.rawCall = async () => { throw new WorkbenchError('a dialog blocks Workbench: "Reload world"', "TIMEOUT", [{ pid: 1, dialogs: [{ hwnd: 1, cls: "Qt", text: "Reload world" } as never] }]); };
    const { registerWbConnect } = await import("../../src/tools/wb-connect.js");
    let tool!: () => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbConnect({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as never, client);
    const r = await tool();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('"Reload world"');
  });

  it("holds the process it was shut for after another one had the port, and through a client made from this one", async () => {
    let listener = 42;
    mock = createMockWorkbench(() => { throw new Error("Undefined API func"); });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    client.ownerProbe = { ...client.ownerProbe, platform: "win32" };
    client.worldProbe.netstat = async () => `  TCP    0.0.0.0:${mock!.port}    0.0.0.0:0    LISTENING    ${listener}\r\n`;
    const quiet: WorkbenchClient = Object.create(client, { config: { value: undefined } });
    await expect(quiet.rawCall("EMCP_WB_LayoutPreview")).rejects.toThrow("Undefined API func");
    await expect(client.rawCall("EMCP_WB_ModifyEntity")).rejects.toMatchObject({ code: "HANDLERS_ABSENT" });
    listener = 43;
    expect(await (client as unknown as { heldGate(): Promise<string | undefined> }).heldGate()).toBeUndefined();
    listener = 42;
    await expect(client.rawCall("EMCP_WB_ModifyEntity")).rejects.toMatchObject({ code: "HANDLERS_ABSENT" });
  });

  it("keeps the compile errors when the second status call fails", async () => {
    mock = createMockWorkbench((apiFunc) => {
      if (apiFunc === "IsWorkbenchRunning") return { IsRunning: true, ScriptsCompiled: false };
      if (apiFunc === "ValidateScripts") return { Errors: [{ error: "bad", file: "My.c", line: 7 }], Warnings: [] };
      throw new Error("protocol trouble");
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    expect(await client.builtinStatus()).toEqual({ compiled: false });
    expect(client.handlersHeld).toContain("My.c:7 bad");
  });

  it("wb_connect under a profile shows a Workbench without handlers as connected", async () => {
    mock = createMockWorkbench((apiFunc) => {
      if (apiFunc.startsWith("IsW")) return { IsRunning: true, ScriptsCompiled: true };
      throw new Error("Undefined API func");
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port, { profile: "p" } as never);
    const { registerWbConnect } = await import("../../src/tools/wb-connect.js");
    let tool!: () => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbConnect({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as never, client);
    const r = await tool();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Workbench Connected**");
  });

  it("refuses a pinned handler call while shut, unsent", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    Object.assign(client, { handlerGate: { why: "handlers not loaded (test)" } });
    expect(await client.callPinned("EMCP_WB_Exit", { save: true }, {})).toEqual({ kind: "refused", why: "handlers not loaded (test)" });
  });
});

describe("a modal dialog costs one fast, named failure", () => {
  const RELOAD = { hwnd: 1, cls: "Qt683QWindowIcon", text: "Reload world", visible: true, buttons: ["Yes", "No", "Cancel"], children: [{ hwnd: 2, cls: "Text", text: "Do you want to save changes?" }] };
  const STEAM = { hwnd: 3, cls: "#32770", text: "Arma Reforger Workbench", visible: true, buttons: ["OK"], children: [{ hwnd: 4, cls: "Static", text: "Could not initialize Steam platform." }] };
  const silent: Socket[] = [];
  let server: Server | undefined;
  afterEach(async () => {
    for (const s of silent.splice(0)) s.destroy();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = undefined;
  });
  async function blocked() {
    server = createServer({ allowHalfOpen: true }, (socket) => { silent.push(socket); socket.resume(); });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return (server.address() as { port: number }).port;
  }
  function client(port: number, win: object) {
    const c = new WorkbenchClient("127.0.0.1", port);
    c.ownerProbe = { ...c.ownerProbe, platform: "win32" };
    c.ownRun = async () => ({ run: { pid: 4242, created: 7, cmd: "" } });
    c.dialogProbe = async (pids) => pids.map((pid) => ({ pid, dialogs: [win as never] }));
    return c;
  }

  it.each(["EMCP_WB_GetState", "EMCP_WB_ModifyEntity"])("%s fails within 3 s naming the title, text and buttons", async (api) => {
    const c = client(await blocked(), RELOAD);
    const t0 = Date.now();
    const e = await c.call(api, { action: "rotate" }).catch((x: unknown) => x);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(e).toBeInstanceOf(WorkbenchError);
    expect((e as WorkbenchError).message).toContain('"Reload world"');
    expect((e as WorkbenchError).message).toContain("Do you want to save changes?");
    expect((e as WorkbenchError).message).toContain("buttons: Yes, No, Cancel");
  });

  it("the mode probe of a tool names the dialog within 3 s", async () => {
    const { ensureMode } = await import("../../src/workbench/status.js");
    const c = client(await blocked(), RELOAD);
    const t0 = Date.now();
    const why = await ensureMode(c, "edit", "rotate");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(why).toContain('"Reload world"');
  });

  const LEAK = { hwnd: 7, cls: "#32770", text: "Assertion Failed", visible: true, children: [{ hwnd: 8, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 9, cls: "Button", text: "&Ignore" }] };

  it("a dialog the watcher clears costs the call nothing", async () => {
    server = createServer({ allowHalfOpen: true }, (socket) => {
      silent.push(socket);
      socket.resume();
      setTimeout(() => socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')])), 3500);
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const c = client((server.address() as { port: number }).port, LEAK);
    const asked = vi.fn(() => true);
    c.watcherAnswers = asked;
    await expect(c.rawCall("EMCP_WB_Ping")).resolves.toEqual({ status: "ok" });
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ pid: 4242, created: 7 }), [LEAK]);
  });

  it("a dialog the watcher should answer is reported once it had 20 s, a new one gets its own 20 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const c = client(1, LEAK);
      c.watcherAnswers = () => true;
      const t0 = Date.now();
      expect(await c.blockingDialog()).toBeUndefined();
      expect(c.recentDialog).toContain("Resources are leaking");
      vi.setSystemTime(t0 + 19_000);
      expect(await c.blockingDialog()).toBeUndefined();
      c.dialogProbe = async (pids) => pids.map((pid) => ({ pid, unavailable: "timeout" }));
      expect(await c.blockingDialog()).toBeUndefined();
      c.dialogProbe = async (pids) => pids.map((pid) => ({ pid, dialogs: [LEAK as never] }));
      vi.setSystemTime(t0 + 20_000);
      expect((await c.blockingDialog())?.text).toContain("Resources are leaking");
      c.dialogProbe = async (pids) => pids.map((pid) => ({ pid, dialogs: [] }));
      expect(await c.blockingDialog()).toBeUndefined();
      expect(c.recentDialog).toBeUndefined();
      c.dialogProbe = async (pids) => pids.map((pid) => ({ pid, dialogs: [LEAK as never] }));
      expect(await c.blockingDialog()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not named any more by a look that began before Workbench answered", async () => {
    server = createServer({ allowHalfOpen: true }, (socket) => {
      silent.push(socket);
      socket.resume();
      socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok"}')]));
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const c = client((server.address() as { port: number }).port, LEAK);
    c.watcherAnswers = () => true;
    let look!: () => void;
    let looking!: () => void;
    const started = new Promise<void>((done) => { looking = done; });
    c.dialogProbe = (pids) => new Promise((done) => {
      look = () => done(pids.map((pid) => ({ pid, dialogs: [LEAK as never] })));
      looking();
    });
    c.watcherAnswers = () => false;
    const early = c.blockingDialog();
    await started;
    await c.rawCall("EMCP_WB_Ping");
    look();
    expect(await early).toBeUndefined();
    expect(c.recentDialog).toBeUndefined();
  });

  it("is reported at once without a watcher that answers it, and after a refused connection", async () => {
    const c = client(1, LEAK);
    expect((await c.blockingDialog())?.text).toContain("Resources are leaking");
    c.watcherAnswers = () => true;
    Object.assign(c, { lastRecorded: { pid: 4242, created: 7 } });
    c.ownerProbe = { ...c.ownerProbe, proc: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: 7 }) };
    expect((await c.blockingDialog(true))?.text).toContain("Resources are leaking");
  });

  it("a request not yet written when the dialog is named is never written, and is not reported pending", async () => {
    const bytes: number[] = [];
    server = createServer({ allowHalfOpen: true }, (socket) => { silent.push(socket); socket.on("data", (d) => bytes.push(d.length)); });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const c = client((server.address() as { port: number }).port, RELOAD);
    c.handlerConnection = async () => { await new Promise((r) => setTimeout(r, 2500)); return undefined as never; };
    const e = await c.call("EMCP_WB_ModifyEntity", { action: "rotate" }).catch((x: unknown) => x);
    expect((e as WorkbenchError).message).toContain("Nothing was sent.");
    await new Promise((r) => setTimeout(r, 2000));
    expect(bytes).toEqual([]);
    const { formatConnectionStatus } = await import("../../src/workbench/status.js");
    expect(formatConnectionStatus(c)).not.toMatch(/pending/);
  });

  it("a dialog of the run this server started is not named while another process owns the port", async () => {
    const c = client(await blocked(), RELOAD);
    c.ownRun = async () => ({ listed: 999 });
    Object.assign(c, { lastRecorded: { pid: 4242, created: 7 } });
    c.ownerProbe = { ...c.ownerProbe, proc: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: 7 }) };
    expect(await c.blockingDialog()).toBeUndefined();
  });

  it("an unknown-handler answer that comes after the dialog failure still shuts the gate", async () => {
    server = createServer({ allowHalfOpen: true }, (socket) => {
      silent.push(socket);
      socket.resume();
      setTimeout(() => socket.end(Buffer.concat([encodePascalString("Undefined API func"), encodePascalString("{}")])), 1600);
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const c = client((server.address() as { port: number }).port, RELOAD);
    c.worldProbe.netstat = async () => "";
    const e = await c.rawCall("EMCP_WB_Ping").catch((x: unknown) => x);
    expect((e as WorkbenchError).message).toContain('"Reload world"');
    expect((e as WorkbenchError).maybeSent).toBe(true);
    await vi.waitFor(() => expect(c.handlersHeld).toMatch(/Undefined API func/), { timeout: 4000 });
  });

  it("a request bound to one process never names another one's dialog, and a profile reads only the bound one", async () => {
    const alive = async (pid: number) => ({ pid, ppid: 1, cmd: "", created: 7 });
    const c = client(await blocked(), RELOAD);
    c.ownerProbe = { ...c.ownerProbe, proc: alive };
    c.ownRun = async () => ({ run: { pid: 43, created: 9, cmd: "" } });
    const probe = vi.spyOn(c, "dialogProbe");
    expect(await c.blockingDialog(false, { pid: 4242, created: 7 })).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect((await c.blockingDialog(false, { pid: 4242, created: 7, owned: true }))?.dialogs[0].pid).toBe(4242);
    expect(probe.mock.calls).toEqual([[[4242]]]);
    expect(await c.blockingDialog(false, { pid: 4242, created: 8, owned: true })).toBeUndefined();
    const p = client(1, RELOAD);
    p.ownerProbe = { ...p.ownerProbe, proc: alive };
    Object.defineProperty(p, "config", { value: { profile: "p" } });
    const ownRun = vi.spyOn(p, "ownRun");
    expect(await p.blockingDialog()).toBeUndefined();
    expect((await p.blockingDialog(false, { pid: 4242, created: 7 }))?.text).toContain('"Reload world"');
    expect(ownRun).not.toHaveBeenCalled();
  });

  it("a live tool without a footer shows the pending mutation, a tool that reads no Workbench does not", async () => {
    const { invocationTools } = await import("../../src/workbench/client.js");
    const c = client(await blocked(), RELOAD);
    await c.call("EMCP_WB_ModifyEntity", { action: "rotate" }).catch(() => undefined);
    const tools: Record<string, () => Promise<{ content: { text: string }[] }>> = {};
    const server = invocationTools({ registerTool: (n: string, _d: unknown, h: never) => { tools[n] = h; } } as never, c);
    for (const n of ["wb_undo_redo", "capture_viewport", "game_duplicate", "scenario_create", "api_search"]) server.registerTool(n, {} as never, (async () => ({ content: [{ type: "text", text: "done" }] })) as never);
    expect((await tools.wb_undo_redo()).content.map((x) => x.text).join("\n")).toMatch(/Pending: EMCP_WB_ModifyEntity rotate timed out/);
    for (const n of ["capture_viewport", "game_duplicate", "scenario_create"]) expect((await tools[n]()).content).toHaveLength(2);
    expect((await tools.api_search()).content).toHaveLength(1);
    c.forgetPending();
    expect((await tools.wb_undo_redo()).content).toHaveLength(1);
  });

  it("names the buttons of a native box, which it reads as Button children", async () => {
    const { formatDialogs } = await import("../../src/watchdog/signals.js");
    const text = formatDialogs([{ pid: 1, dialogs: [{ hwnd: 3, cls: "#32770", text: "Arma Reforger Workbench", visible: true,
      children: [{ hwnd: 4, cls: "Static", text: "Could not initialize Steam platform." }, { hwnd: 5, cls: "Button", text: "OK" }] } as never] }]);
    expect(text).toContain('"Arma Reforger Workbench" (#32770): "Could not initialize Steam platform." buttons: OK');
  });

  it("a Workbench this server started that never listens (Steam dialog) is named, not called not running", async () => {
    const c = client(1, STEAM);
    c.ownRun = async () => ({});
    Object.assign(c, { lastRecorded: { pid: 4242, created: 7 } });
    c.ownerProbe = { ...c.ownerProbe, proc: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: 7 }) };
    const e = await c.call("EMCP_WB_GetState").catch((x: unknown) => x);
    expect((e as WorkbenchError).message).toContain("Could not initialize Steam platform.");
    const { ensureMode } = await import("../../src/workbench/status.js");
    expect(await ensureMode(c, "edit", "rotate")).toContain("Could not initialize Steam platform.");
  });
});

describe("a timed-out mutation is reported pending", () => {
  it("names it in the footer until a later call answers, then once as processed", async () => {
    const { formatConnectionStatus } = await import("../../src/workbench/status.js");
    let answer = false;
    const silent: Socket[] = [];
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      if (!answer) { silent.push(socket); socket.resume(); return; }
      socket.resume();
      socket.on("end", () => socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok","mode":"edit"}')])));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const c = new WorkbenchClient("127.0.0.1", (server.address() as { port: number }).port);
    try {
      await expect(c.call("EMCP_WB_ModifyEntity", { action: "rotate" }, { timeout: 200, noDiagnose: true })).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(formatConnectionStatus(c)).toMatch(/EMCP_WB_ModifyEntity rotate.*timed out.*pending/);
      expect(formatConnectionStatus(c)).toMatch(/pending/);
      answer = true;
      await c.call("EMCP_WB_GetState");
      expect(formatConnectionStatus(c)).toMatch(/EMCP_WB_ModifyEntity rotate.*answered another call since.*Whether it ran is unknown/);
      expect(formatConnectionStatus(c)).not.toMatch(/EMCP_WB_ModifyEntity/);
      answer = false;
      await expect(c.call("EMCP_WB_GetState", {}, { timeout: 200, noDiagnose: true })).rejects.toMatchObject({ code: "TIMEOUT" });
      await expect(c.call("EMCP_WB_Prefabs", { action: "listArrayItems" }, { timeout: 200, noDiagnose: true })).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(formatConnectionStatus(c)).not.toMatch(/pending/);
      await expect(c.call("EMCP_WB_Exit", { save: false }, { timeout: 200, noDiagnose: true })).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(formatConnectionStatus(c)).toMatch(/EMCP_WB_Exit timed out.*pending/);
    } finally {
      for (const s of silent) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe("missing handlers in a running Workbench", () => {
  it("fails at once and writes no handler files", async () => {
    const project = mkdtempSync(join(tmpdir(), "emcp-"));
    mkdirSync(join(project, "MCPParity"));
    writeFileSync(join(project, "MCPParity", "addon.gproj"), 'GameProject {\n ID "MCPParity"\n}\n');
    const mock = createMockWorkbench(() => { throw new Error("Undefined API func"); });
    const client = new WorkbenchClient("127.0.0.1", mock.port, { projectPath: project, defaultMod: "MCPParity" } as Config);
    const started = Date.now();
    await expect(client.call("EMCP_WB_ListEntities")).rejects.toThrow("registers NET API handlers only when it starts");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(existsSync(join(project, "MCPParity", "Scripts"))).toBe(false);
    expect(existsSync(join(project, "EnfusionMCP"))).toBe(false);
    await mock.close();
  });
});

describe("buildLaunchArgs", () => {
  it("keeps the old command line without worldPath", () => {
    expect(buildLaunchArgs({ gproj: "C:\p\A\addon.gproj", addonsDir: "C:\p", unattended: true })).toEqual([
      "-gproj", "C:\p\A\addon.gproj", "-addonsDir", "C:\p", "-noThrow",
    ]);
    expect(buildLaunchArgs({})).toEqual([]);
  });

  it("adds the World Editor flags after -gproj and -addonsDir, the world as one argument", () => {
    expect(buildLaunchArgs({ gproj: "C:\p\A\addon.gproj", addonsDir: "C:\p", worldPath: "worlds/My Map/Map.ent" })).toEqual([
      "-gproj", "C:\p\A\addon.gproj", "-addonsDir", "C:\p", "-wbModule=WorldEditor", "-run", "-load", "worlds/My Map/Map.ent",
    ]);
    expect(buildLaunchArgs({ gproj: "a.gproj", worldPath: "{0123456789ABCDEF}worlds/Map.ent" }).slice(-1)).toEqual(["worlds/Map.ent"]);
  });

  it("refuses worldPath without a project, that is not a .ent, or that holds a quote", () => {
    expect(() => buildLaunchArgs({ worldPath: "worlds/Map.ent" })).toThrow(/needs a project/);
    expect(() => buildLaunchArgs({ gproj: "a.gproj", worldPath: "worlds/Map.layer" })).toThrow(/\.ent/);
    expect(() => buildLaunchArgs({ gproj: "a.gproj", worldPath: 'x" -scriptAuthorizeAll "y.ent' })).toThrow(/quote/);
  });
});

describe("automatic watch check", () => {
  const AUTO = { autoWatch: true } as Config;
  const T = new Date("2026-11-08T18:00:00").getTime();
  const flush = () => new Promise((r) => setImmediate(r));
  const attached = async () => ({ ok: true, text: "Attached watcher PID 700 to Workbench PID 19524." });
  let mock: ReturnType<typeof createMockWorkbench>;
  beforeEach(() => {
    mock = createMockWorkbench(() => ({ status: "ok", mode: "edit" }));
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await mock.close();
  });

  it("starts at the request and never delays it: a check whose deps never settle", async () => {
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    const never = () => new Promise<never>(() => {});
    const netstat = vi.fn(never);
    c.watchCheck = () =>
      ensureWatched(mock.port, "127.0.0.1", {
        stateDir: mkdtempSync(join(tmpdir(), "emcp-cw-")), platform: "win32", netstat, proc: never, owned: () => false, alive: () => false, start: vi.fn(() => 1), base: {},
      });
    const started = Date.now();
    expect(await c.call("EMCP_WB_Ping")).toMatchObject({ status: "ok" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(netstat).toHaveBeenCalledOnce();
  });

  it("after attached or already watched, no new check for 60 s; 61 s later a new one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    const check = vi.fn(attached);
    c.watchCheck = check;
    await c.call("EMCP_WB_Ping");
    await flush();
    vi.setSystemTime(T + 59_000);
    await c.call("EMCP_WB_Ping");
    await flush();
    expect(check).toHaveBeenCalledOnce();
    vi.setSystemTime(T + 61_000);
    await c.call("EMCP_WB_Ping");
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("after any other result (no listener) the next request checks again", async () => {
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    const check = vi.fn(async () => ({ ok: false, text: "Workbench not watched: no process listens on port 5775." }));
    c.watchCheck = check;
    await c.call("EMCP_WB_Ping");
    await flush();
    await c.call("EMCP_WB_Ping");
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("a call that ends in CONNECTION_REFUSED ends the pause: the next call after a Workbench restart checks at once", async () => {
    const c = new WorkbenchClient("127.0.0.1", 1, AUTO);
    const check = vi.fn(attached);
    c.watchCheck = check;
    await c.call("ReloadScripts", {}).catch(() => {});
    await flush();
    expect(check).toHaveBeenCalledOnce();
    await c.call("ReloadScripts", {}).catch(() => {});
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("a refused path that does not go through call() (probeMode) also ends the pause", async () => {
    const c = new WorkbenchClient("127.0.0.1", 1, AUTO);
    const check = vi.fn(attached);
    c.watchCheck = check;
    await c.probeMode();
    await flush();
    expect(check).toHaveBeenCalledOnce();
    await c.probeMode();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("a check that started before a refusal cannot set a new 60 s pause afterwards", async () => {
    const c = new WorkbenchClient("127.0.0.1", 1, AUTO);
    let release: (r: { ok: boolean; text: string }) => void = () => {};
    const check = vi.fn(() => new Promise<{ ok: boolean; text: string }>((r) => (release = r)));
    c.watchCheck = check;
    await c.call("ReloadScripts", {}).catch(() => {});
    release({ ok: true, text: "Workbench PID 19524 is watched by watcher PID 600." });
    await flush();
    await c.call("ReloadScripts", {}).catch(() => {});
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("a watcher that never claims the lock is started once, not on every call within 60 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    const wb = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe -gproj x";
    const start = vi.fn(() => 700);
    c.watchCheck = () =>
      ensureWatched(mock.port, "127.0.0.1", {
        stateDir: mkdtempSync(join(tmpdir(), "emcp-cw-")), platform: "win32", settleMs: 0, owned: () => false, alive: () => false, start, base: {},
        netstat: async () => `  TCP    0.0.0.0:${mock.port}           0.0.0.0:0              LISTENING       19524\r\n`,
        proc: async (pid) => ({ pid, ppid: 1, cmd: wb, created: T }),
      });
    for (const s of [0, 5, 30, 59]) {
      vi.setSystemTime(T + s * 1000);
      await c.call("EMCP_WB_Ping");
      await flush();
    }
    expect(start).toHaveBeenCalledOnce();
  });

  it("runs only when config.autoWatch is true: none for {} as config or no config", async () => {
    for (const c of [new WorkbenchClient("127.0.0.1", mock.port, {} as Config), new WorkbenchClient("127.0.0.1", mock.port)]) {
      const check = vi.fn(attached);
      c.watchCheck = check;
      await c.call("EMCP_WB_Ping");
      await flush();
      expect(check).not.toHaveBeenCalled();
      expect(await c.watchNote()).toBe("");
    }
  });

  it("a throwing check never fails the call and is logged at debug level", async () => {
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    c.watchCheck = () => {
      throw new Error("boom");
    };
    expect(await c.call("EMCP_WB_Ping")).toMatchObject({ status: "ok" });
    c.watchCheck = async () => {
      throw new Error("late boom");
    };
    expect(await c.call("EMCP_WB_Ping")).toMatchObject({ status: "ok" });
    await flush();
    expect(debug.mock.calls.map((x) => x[0])).toEqual(
      expect.arrayContaining(["Automatic watch check failed: boom", "Automatic watch check failed: late boom"])
    );
  });

  it("three parallel requests while a check runs start no second check", async () => {
    const c = new WorkbenchClient("127.0.0.1", mock.port, AUTO);
    let release: (r: { ok: boolean; text: string }) => void = () => {};
    const check = vi.fn(() => new Promise<{ ok: boolean; text: string }>((r) => (release = r)));
    c.watchCheck = check;
    await Promise.all([c.call("EMCP_WB_Ping"), c.call("EMCP_WB_Ping"), c.call("EMCP_WB_Ping")]);
    expect(check).toHaveBeenCalledOnce();
    release({ ok: false, text: "x" });
    await flush();
    await c.call("EMCP_WB_Ping");
    expect(check).toHaveBeenCalledTimes(2);
  });

  describe("on a TIMEOUT", () => {
    const openSockets: Socket[] = [];
    let slow: Server;
    let c: WorkbenchClient;
    beforeEach(() => {
      slow = createServer({ allowHalfOpen: true }, (socket) => {
        openSockets.push(socket);
        socket.on("data", () => {});
      });
      slow.listen(0);
      const addr = slow.address();
      c = new WorkbenchClient("127.0.0.1", addr && typeof addr !== "string" ? addr.port : 0, AUTO);
      c.dialogProbe = async () => [];
      c.worldProbe.netstat = async () => "";
      ownWorkbench(c, 19524, OWN_CMD, T);
    });
    afterEach(async () => {
      for (const s of openSockets.splice(0)) s.destroy();
      await new Promise<void>((res) => slow.close(() => res()));
    });

    it("the error carries the check's line; the 60 s pause set by the request-start check is honoured, not rerun", async () => {
      const check = vi.fn(async () => ({ ok: true, text: "Workbench PID 19524 is watched by watcher PID 600.", run: { pid: 19524, created: T } }));
      c.watchCheck = check;
      const err = await c.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkbenchError);
      expect(err.code).toBe("TIMEOUT");
      expect(err.message).toContain("timed out after 200ms");
      expect(err.message).toContain("Watchdog: Workbench PID 19524 is watched by watcher PID 600.");
      expect(check).toHaveBeenCalledTimes(1);
    });

    it.each<["call" | "callBound", boolean]>([["call", false], ["call", true], ["callBound", true]])("%s with noWatch and noDiagnose %s: a timeout probes only without the option", async (via, noDiagnose) => {
      const probes = { watch: vi.fn(async () => ({ ok: true, text: "watched" })), dialog: vi.fn(async () => []), reporters: vi.fn(async () => []), listeners: vi.fn(c.ownerProbe.listeners) };
      c.watchCheck = probes.watch;
      c.dialogProbe = probes.dialog;
      c.preflightProbe.processes = probes.reporters;
      c.ownerProbe.listeners = probes.listeners;
      const options = { timeout: 100, ...(noDiagnose ? { noWatch: true, noDiagnose } : {}) };
      const peer = {
        pid: 70, created: 1000, refuse: () => undefined,
        deps: {
          connection: async (s: { address: string; port: number; peerAddress: string; peerPort: number }) =>
            JSON.stringify({ LocalAddress: s.address, LocalPort: s.port, RemoteAddress: s.peerAddress, RemotePort: s.peerPort, OwningProcess: 70 }),
          proc: async () => ({ pid: 70, ppid: 1, cmd: "", created: 1000 }),
        },
      };
      const err = await (via === "call" ? c.call("ReloadScripts", {}, options) : c.callBound("ReloadScripts", {}, peer, options)).catch((e) => e);
      expect(err.code).toBe("TIMEOUT");
      if (noDiagnose) {
        expect(err.message).toBe('Workbench call "ReloadScripts" timed out after 100ms');
        for (const probe of Object.values(probes)) expect(probe).not.toHaveBeenCalled();
      } else {
        for (const probe of Object.values(probes)) expect(probe).toHaveBeenCalled();
      }
    });

    it.each([false, true])("noDiagnose %s: a connection reset runs the crash check only without it", async (noDiagnose) => {
      const reset = createServer((socket) => socket.on("data", () => socket.resetAndDestroy()));
      reset.listen(0);
      const addr = reset.address();
      const r = new WorkbenchClient("127.0.0.1", addr && typeof addr !== "string" ? addr.port : 0, { ...AUTO, autoWatch: false });
      ownWorkbench(r);
      const reporters = vi.fn(async () => []);
      r.preflightProbe.processes = reporters;
      const err = await r.call("ReloadScripts", {}, { noDiagnose }).catch((e) => e);
      await new Promise<void>((res) => reset.close(() => res()));
      expect(err.message).toContain("ECONNRESET");
      expect(reporters).toHaveBeenCalledTimes(noDiagnose ? 0 : 1);
    });

    it("a result that is not ok is checked again for the reply", async () => {
      const check = vi.fn(async () => ({ ok: false, text: "Workbench not watched: no process listens on port 5775." }));
      c.watchCheck = check;
      const err = await c.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
      expect(err.message).toContain("Watchdog: Workbench not watched: no process listens on port 5775.");
      expect(check).toHaveBeenCalledTimes(2);
    });

    it("a watcher that never claims: five timed-out calls within 60 s start exactly one watcher", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(T);
      const wb = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe -gproj x";
      const start = vi.fn(() => 700);
      c.watchCheck = () =>
        ensureWatched(5775, "127.0.0.1", {
          stateDir: mkdtempSync(join(tmpdir(), "emcp-cw-")), platform: "win32", settleMs: 0, owned: () => false, alive: () => false, start, base: {},
          netstat: async () => "  TCP    0.0.0.0:5775           0.0.0.0:0              LISTENING       19524\r\n",
          proc: async (pid) => ({ pid, ppid: 1, cmd: wb, created: T }),
        });
      for (const s of [0, 5, 20, 40, 59]) {
        vi.setSystemTime(T + s * 1000);
        const err = await c.call("ReloadScripts", {}, { timeout: 100 }).catch((e) => e);
        expect(err.message).toContain("did not take Workbench PID 19524");
      }
      expect(start).toHaveBeenCalledOnce();
    });

    it("a check that never settles adds that line after the wait, and the error still arrives", async () => {
      expect(c.watchWaitMs).toBe(5_000);
      c.watchWaitMs = 50;
      c.watchCheck = () => new Promise(() => {});
      const err = await c.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
      expect(err.code).toBe("TIMEOUT");
      expect(err.message).toContain("Watchdog: the watch check did not finish in 0.05 s");
    });
  });
});
