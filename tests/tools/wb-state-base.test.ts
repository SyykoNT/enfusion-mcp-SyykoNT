import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { registerWbState } from "../../src/tools/wb-state.js";

type Reply = { isError?: boolean; content: { text: string }[] };

function state(call: WorkbenchClient["call"], status: WorkbenchClient["builtinStatus"]) {
  const client = new WorkbenchClient("127.0.0.1", 5775);
  client.call = call;
  client.builtinStatus = status;
  let tool!: () => Promise<Reply>;
  registerWbState({ registerTool: (_n: string, _d: unknown, h: () => Promise<Reply>) => { tool = h; } } as unknown as McpServer, client);
  return tool();
}

describe("wb_state base tier", () => {
  it("answers from the built-in status when the handlers are not loaded", async () => {
    const r = await state(
      (async () => { throw new WorkbenchError("handlers not loaded in the Workbench on port 5775: test", "HANDLERS_ABSENT"); }) as WorkbenchClient["call"],
      async () => ({ compiled: false, worldEditor: true })
    );
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("- **Scripts compiled:** no");
    expect(r.content[0].text).toContain("- **World Editor:** running");
    expect(r.content[0].text).toContain("handlers not loaded in the Workbench on port 5775: test");
  });

  it("keeps the old error when the built-in status did not answer either", async () => {
    let calls = 0;
    const r = await state(
      (async () => { calls++; throw new WorkbenchError("Workbench is not running", "CONNECTION_REFUSED"); }) as WorkbenchClient["call"],
      async () => { throw new WorkbenchError("Workbench is not running", "CONNECTION_REFUSED"); }
    );
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Error getting Workbench state: Workbench is not running");
    expect(calls).toBe(0);
  });

  it("a dialog that blocks the built-in status is the reply; no handler call follows", async () => {
    let calls = 0;
    const blocked = new WorkbenchError('Workbench call "IsWorkbenchRunning" was not answered: a dialog blocks Workbench.\n- "Reload world"', "TIMEOUT", [{ pid: 1, dialogs: [{ hwnd: 1, cls: "Qt", text: "Reload world" } as never] }]);
    const r = await state((async () => { calls++; return {}; }) as WorkbenchClient["call"], async () => { throw blocked; });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('"Reload world"');
    expect(calls).toBe(0);
  });

  it("a handler call that times out is an error even when the built-in status answered", async () => {
    const r = await state(
      (async () => { throw new WorkbenchError("Workbench call timed out", "TIMEOUT"); }) as WorkbenchClient["call"],
      async () => ({ compiled: true, worldEditor: true })
    );
    expect(r.isError).toBe(true);
  });
});
