import { describe, it, expect, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbScriptEditor } from "../../src/tools/wb-script-editor.js";

type Result = { content: { text: string }[]; isError?: boolean };

function editor(answer: Record<string, unknown> | Error) {
  const call = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  let run: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
  registerWbScriptEditor({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, client as unknown as WorkbenchClient);
  return { call, run: (a: Record<string, unknown>) => run(a) };
}

describe("wb_script_editor reads the handler's fields", () => {
  it("getCurrentFile prints currentFile", async () => {
    const text = (await editor({ status: "ok", currentFile: "scripts/Game/MyScript.c", currentLine: 0, linesCount: 81 }).run({ action: "getCurrentFile" })).content[0].text;
    expect(text).toContain("**Current Script File:** scripts/Game/MyScript.c");
  });

  it("getCurrentFile says no file when the engine reports none", async () => {
    const text = (await editor({ status: "ok", message: "No file currently open in script editor" }).run({ action: "getCurrentFile" })).content[0].text;
    expect(text).toContain("**Current Script File:** (no file open)");
  });

  it("getLine sends the engine's 0-based index for the 1-based line and prints lineText", async () => {
    const t = editor({ status: "ok", lineText: "class EMCP_Example" });
    const text = (await t.run({ action: "getLine", line: 1 })).content[0].text;
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_ScriptEditor", { action: "getLine", line: 0 });
    expect(text).toContain("**Line 1:**\n```\nclass EMCP_Example\n```");
  });

  it("setLine, insertLine and removeLine send the 0-based index too", async () => {
    for (const action of ["setLine", "insertLine", "removeLine"]) {
      const t = editor({ status: "ok" });
      await t.run({ action, line: 5, text: "x" });
      expect(t.call).toHaveBeenCalledWith("EMCP_WB_ScriptEditor", expect.objectContaining({ action, line: 4 }));
    }
  });

  it("an open the engine refused is an error result, not Opened", async () => {
    const r = await editor(new Error("SetOpenedResource returned false for: scripts/Game/Missing.c")).run({ action: "openFile", path: "scripts/Game/Missing.c" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("SetOpenedResource returned false");
    expect(r.content[0].text).not.toContain("**Opened:**");
  });

  it("an open the engine accepted but did not do (missing file, 1.9 returns true) is an error result", async () => {
    const r = await editor(new Error("File not opened: scripts/Game/Missing.c (the Script Editor shows 'scripts/Game/Other.c')")).run({ action: "openFile", path: "scripts/Game/Missing.c" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("File not opened: scripts/Game/Missing.c");
    expect(r.content[0].text).not.toContain("**Opened:**");
  });

  it("the two suffix false-ok cases come back as errors naming the current file", async () => {
    for (const [path, current] of [
      ["Foo.c", "scripts/Game/MyFoo.c"],
      ["Missing/scripts/Game/Foo.c", "scripts/Game/Foo.c"],
    ]) {
      const r = await editor(new Error(`File not opened: ${path} (the Script Editor shows '${current}')`)).run({ action: "openFile", path });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`the Script Editor shows '${current}'`);
      expect(r.content[0].text).not.toContain("**Opened:**");
    }
  });

  it("a relative and an $addon: open the handler confirmed print Opened", async () => {
    for (const path of ["scripts/Game/MyScript.c", "$MyAddon:scripts/Game/MyScript.c"]) {
      const r = await editor({ status: "ok", message: `Opened file: ${path}`, currentFile: "scripts/Game/MyScript.c" }).run({ action: "openFile", path });
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain(`**Opened:** ${path}`);
    }
  });

  it("an open the handler confirmed prints Opened", async () => {
    const r = await editor({ status: "ok", message: "Opened file: scripts/Game/MyScript.c", currentFile: "scripts/Game/MyScript.c" }).run({ action: "openFile", path: "scripts/Game/MyScript.c" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Opened:** scripts/Game/MyScript.c");
  });
});
