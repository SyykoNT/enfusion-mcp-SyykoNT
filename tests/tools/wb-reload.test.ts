import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { decodeResponse, encodePascalString } from "../../src/workbench/protocol.js";
import { notifyFailure, registerWbReload, reloadScripts } from "../../src/tools/wb-reload.js";

type Reply = { content: { text: string }[]; isError?: boolean };

function setup(answer: (apiFunc: string, params: Record<string, unknown>) => unknown) {
  const client = new WorkbenchClient("127.0.0.1", 1);
  const call = vi.fn(async (f: string, p: Record<string, unknown> = {}, _o?: unknown) => answer(f, p));
  client.call = call as unknown as WorkbenchClient["call"];
  let h!: (a: Record<string, unknown>) => Promise<Reply>;
  registerWbReload({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, client);
  return { call, run: (target: string) => h({ target }) };
}
const bareOk = (buf: Buffer) => () => {
  try { decodeResponse(buf); } catch (e) { throw new WorkbenchError((e as Error).message, "API_ERROR"); }
  throw new Error("decodeResponse accepted a bare Ok");
};
const okEmpty = bareOk(Buffer.concat([encodePascalString("Ok"), encodePascalString("")]));
const okNoPayload = bareOk(encodePascalString("Ok"));

describe("wb_reload", () => {
  it("plugins uses only the menu handler and keeps its not-confirmed reply", async () => {
    const t = setup(() => ({ status: "ok", message: "Plugins: reload triggered (ExecuteAction=false)" }));
    const r = await t.run("plugins");
    expect(t.call.mock.calls.map((c) => c[0])).toEqual(["EMCP_WB_Reload"]);
    expect(t.call.mock.calls[0][1]).toEqual({ target: "plugins" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Plugin reload not confirmed**");
    expect(r.content[0].text).toContain("Workbench did not confirm the menu action Plugins > Reload.");
    expect(r.content[0].text).not.toContain("ReloadScripts");
  });

  it("the description says the plugin reload tries one menu action, never several", () => {
    let description = "";
    registerWbReload({ registerTool: (_n: string, d: { description: string }) => { description = d.description; } } as unknown as McpServer, new WorkbenchClient("127.0.0.1", 1));
    expect(description).toContain("one menu action, Plugins > Reload,");
    expect(description).not.toMatch(/menu actions/);
  });

  it("plugins alone does not claim a scripts step it never ran", async () => {
    const r = await setup(() => { throw new WorkbenchError("Workbench error: handler missing", "API_ERROR"); }).run("plugins");
    expect(r.content[0].text).not.toMatch(/Plugins were not tried|ReloadScripts answered|Plugin reload failed/);
    expect(r.content[0].text).toContain("Error reloading: Workbench error: handler missing");
  });
});

describe("notifyFailure (the tuning server's reply when its post-write call throws)", () => {
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src/tuning-server/public/tuner.html"), "utf8");
  const reached = new Function("wb", `return ${html.match(/const reached = (.*);/)![1]}`) as (wb: string) => boolean;
  const warns = (s: string) => !reached(s);

  it("a Workbench API error says Workbench answered, not that it is unreachable, and still warns", () => {
    const s = notifyFailure(new WorkbenchError("Workbench error: Compilation failed", "API_ERROR"));
    expect(s).toContain("Workbench answered: Compilation failed.");
    expect(s).toContain("the tuner was not notified that Workbench loaded the change");
    expect(s).not.toContain("not reachable");
    expect(warns(s)).toBe(true);
  });

  it("an API error message that ends in a period does not get a second one", () => {
    const s = notifyFailure(new WorkbenchError("Workbench error: Compilation failed.", "API_ERROR"));
    expect(s).toContain("Workbench answered: Compilation failed. The file");
  });

  it("a timeout says Workbench may still be working and still warns", () => {
    const s = notifyFailure(new WorkbenchError('Workbench call "ReloadScripts" timed out after 180000ms', "TIMEOUT"));
    expect(s).toContain("Workbench may still be working on it; check console.log.");
    expect(s).toContain("the tuner was not notified that Workbench loaded the change");
    expect(s).not.toContain("not reachable");
    expect(s).not.toContain("reload it manually");
    expect(warns(s)).toBe(true);
  });

  it("a failed connection says not reachable and still warns", () => {
    const s = notifyFailure(new WorkbenchError("connect ECONNREFUSED 127.0.0.1:5775", "CONNECTION_REFUSED"));
    expect(s).toContain("Workbench not reachable (connect ECONNREFUSED 127.0.0.1:5775).");
    expect(warns(s)).toBe(true);
  });
});

describe("reloadScripts (shared with the tuning server's post-write reload)", () => {
  const stub = (answer: () => unknown) => {
    const call = vi.fn(async (f: string, _p?: unknown, _o?: unknown) => (f === "EMCP_WB_GetState" ? { status: "ok", mode: "no_world" } : answer()));
    return { call, client: { call, noteMode: () => "no_world", watcherAnswers: () => false, portOwnerInfo: async () => ({}) } as unknown as WorkbenchClient };
  };

  it("calls the built-in ReloadScripts with the long timeout and returns the console.log confirmation note", async () => {
    const s = stub(okEmpty);
    const note = await reloadScripts(s.client);
    expect(s.call.mock.calls).toEqual([["EMCP_WB_GetState", {}, { to: undefined }], ["ReloadScripts", {}, { timeout: 180_000, to: undefined }]]);
    expect(note).toContain('"Reloading game scripts took" line in Workbench\'s console.log');
  });

  it("accepts the no-payload Ok and rethrows every other failure", async () => {
    await expect(reloadScripts(stub(okNoPayload).client)).resolves.toBeTypeOf("string");
    await expect(reloadScripts(stub(() => { throw new WorkbenchError("Workbench error: Compilation failed", "API_ERROR"); }).client)).rejects.toThrow("Compilation failed");
  });
});
