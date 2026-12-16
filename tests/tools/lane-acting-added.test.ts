import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { pidInstanceFile } from "../../src/utils/instances.js";
import { laneTools } from "../../src/http/allowlist.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { holdDialog } from "../../src/dialogs/model.js";
import { actionDeps, registerWbDialogAction, type ActionDeps } from "../../src/tools/wb-dialog-action.js";
import { registerRuntimeTools } from "../../src/tools/runtime.js";
import { WorkbenchClient, invocationTools } from "../../src/workbench/client.js";
import { LANE_GUIDANCE } from "../../src/utils/lane-acting.js";
import { ENTRY, fixture, list, snapshot } from "../workbench/runtime-fixture.js";

type Reply = { content: { text: string }[]; isError?: boolean };
type Handler = (a: Record<string, unknown>) => Promise<Reply>;

function collect() {
  const tools: Record<string, Handler> = {};
  const server = { registerTool: (n: string, _d: unknown, h: Handler) => (tools[n] = h), server: { connect: async () => {} } } as unknown as McpServer;
  return { tools, server };
}

const REFUSED = `Refused on lane W3: this action is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. ${LANE_GUIDANCE}`;

afterEach(() => {
  delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
});

function dialog(lane: string | undefined, pressing: boolean) {
  const helper = { windows: vi.fn(), tree: vi.fn(), sample: vi.fn(), act: vi.fn() };
  const ownership = vi.fn(async () => ({ state: "none" as const, why: "nothing listens" }));
  const config = { lane, workbenchPort: 5777 };
  const { tools, server } = collect();
  registerWbDialogAction(server, config, { ...actionDeps(config), helper, ownership, pressing } as unknown as ActionDeps);
  const id = holdDialog({ pid: 4100, hwnd: 5, title: "Notice", windowClass: "Qt", bodyHash: "x", process: "workbench" });
  const run = () => tools.wb_dialog_action({ id, button: "OK" });
  return { run, ownership, helper };
}

describe("wb_dialog_action and lanes", () => {
  it.each([false, true])("is refused on W3 with nothing read or pressed (pressing %s)", async (pressing) => {
    const d = dialog("W3", pressing);
    expect(await d.run()).toEqual({ content: [{ type: "text", text: REFUSED }], isError: true });
    expect(d.ownership).not.toHaveBeenCalled();
    for (const f of Object.values(d.helper)) expect(f).not.toHaveBeenCalled();
  });

  it.each([undefined, "W1"])("answers as before on lane %j", async (lane) => {
    const off = await dialog(lane, false).run();
    expect(off.isError).toBe(true);
    expect(off.content[0].text).toMatch(/^Pressing dialog buttons is turned off in this version/);
    const on = dialog(lane, true);
    expect((await on.run()).content[0].text).toContain("No Workbench answers on port 5777 (nothing listens).");
    expect(on.ownership).toHaveBeenCalledWith(5777);
  });
});

const RUNTIME: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
  ["runtime_inspect", { entityName: "E" }, "EMCP_WB_RuntimeInspect", { status: "ok", entityName: "E", inPlayMode: 1, components: [] }],
  ["runtime_call", { entityName: "E", componentClass: ENTRY.componentClass, method: ENTRY.method, args: [] }, "EMCP_WB_RuntimeCall", { status: "ok", inPlayMode: 1, called: 1, returnType: "int", returnValue: "1" }],
];

describe.each(RUNTIME)("%s cannot adopt a recorded launch", (name, args) => {
  it.each(["W2", "W3", "W4"])("refuses on %s before token work", async (lane) => {
    const f = fixture();
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const config = { ...f.config, lane };
    const pid = 510, port = 5776, nonce = "a".repeat(32);
    const record = { kind: "workbench", name: "test", lane, exe: `C:\\Lane${lane}Workbench.exe`, pid, port,
      ownerPid: process.pid, ownerCreated: 1, ownerStartedAt: 1, startedAt: 2, created: 2, runNonce: nonce };
    const file = pidInstanceFile(f.base, pid);
    writeFileSync(file, JSON.stringify(record));
    const proc = { pid, ppid: 1, cmd: "", created: 2 };
    const open = vi.fn(() => { throw new Error("unexpected token write"); });
    const unbound = vi.fn();
    const wb = new WorkbenchClient("127.0.0.1", port, config);
    wb.call = unbound;
    const probe = { root: f.base, owner: { pid: process.pid, created: 1 }, platform: "win32" as const, proc: async () => proc,
      listeners: vi.fn(async () => JSON.stringify([{ OwningProcess: pid, LocalPort: port }])) };
    wb.ownerProbe = probe;
    const sent = vi.spyOn(wb, "callPinned");
    const server = new McpServer({ name: "t", version: "0" });
    registerRuntimeTools(invocationTools(laneTools(server, config), wb), config, wb, { open, profileRoot: () => f.profileRoot });
    const client = new Client({ name: "t", version: "0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    try {
      const result = await client.callTool({ name, arguments: args });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("PIN_UNBOUND") }] });
      expect(unbound).not.toHaveBeenCalled();
      expect(probe.listeners).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });
});

function runtime(lane: string | undefined, reply: Record<string, unknown>) {
  const f = fixture();
  process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
  const call = vi.fn(async (_fn: string, params: Record<string, unknown>) => ({ ...reply, receipt: params.receipt }));
  const ownership = vi.fn(async () => ({ state: "owned" as const }));
  const { tools, server } = collect();
  const config = { ...f.config, lane };
  const client = new WorkbenchClient(config.workbenchHost, 5999, config);
  client.call = call as WorkbenchClient["call"];
  registerRuntimeTools(invocationTools(server, client), config, client, { profileRoot: () => f.profileRoot, ownership });
  return { f, tools, call, ownership };
}

describe.each(RUNTIME)("%s and lanes", (name, args, apiFunc, reply) => {
  it("is refused on W3 with no listener, token file or request", async () => {
    const h = runtime("W3", reply);
    const before = snapshot(h.f.base);
    expect(await h.tools[name](args)).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("PIN_UNBOUND") }], isError: true });
    expect(h.ownership).not.toHaveBeenCalled();
    expect(h.call).not.toHaveBeenCalled();
    expect(snapshot(h.f.base)).toEqual(before);
  });

  it.each([undefined, "W1"])("sends one request and answers ok on lane %j", async (lane) => {
    const h = runtime(lane, reply);
    const r = await h.tools[name](args);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/^ok/);
    expect(h.call).toHaveBeenCalledTimes(1);
    expect(h.call.mock.calls[0][0]).toBe(apiFunc);
    expect(list(h.f.tokenDir)).toHaveLength(1);
  });
});

describe.each(RUNTIME)("%s with an unexpected key, as a client call", (name, args, _apiFunc, reply) => {
  async function ask(lane: string | undefined) {
    const f = fixture();
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const call = vi.fn(async () => reply);
    const ownership = vi.fn(async () => ({ state: "owned" as const }));
    const server = new McpServer({ name: "t", version: "0" });
    registerRuntimeTools(server, { ...f.config, lane }, { call, port: 5999 } as unknown as WorkbenchClient, { profileRoot: () => f.profileRoot, ownership });
    const client = new Client({ name: "test", version: "0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const before = snapshot(f.base);
    const answer = await client.callTool({ name, arguments: { ...args, extra: 1 } });
    await server.close();
    expect(ownership).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(snapshot(f.base)).toEqual(before);
    return answer;
  }

  it("names the unexpected key on W3 with zero requests", async () => {
    expect(await ask("W3")).toEqual({ content: [{ type: "text", text: "arguments: unexpected key" }], isError: true });
  });

  it.each([undefined, "W1"])("names the unexpected key on lane %j", async (lane) => {
    expect(await ask(lane)).toEqual({ content: [{ type: "text", text: "arguments: unexpected key" }], isError: true });
  });
});
