import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CONTROL_ACTIONS } from "../../src/controls/actions.js";
import { registerWbControlAction } from "../../src/tools/wb-control-action.js";

const spies = vi.hoisted(() => ({ ownership: vi.fn(), policy: vi.fn(), held: vi.fn(), windows: vi.fn(), tree: vi.fn(), act: vi.fn() }));
vi.mock("../../src/utils/instances.js", async (orig) => ({ ...(await orig<object>()), workbenchOwnership: spies.ownership }));
vi.mock("../../src/dialogs/policy.js", async (orig) => ({ ...(await orig<object>()), loadPolicy: spies.policy }));
vi.mock("../../src/controls/model.js", async (orig) => ({ ...(await orig<object>()), controlIdHeld: spies.held }));
vi.mock("../../src/watchdog/win-helper.js", async (orig) => ({ ...(await orig<object>()), helper: { windows: spies.windows, tree: spies.tree, act: spies.act } }));

const OFF = "Acting on Workbench controls is turned off in this version: wb_control_action refuses every action. Use wb_controls to see the controls and their verdicts. Nothing was changed.";
const SENTINEL = "sentinel-7f3a9c";

let client: Client;
const logged: unknown[] = [];
beforeAll(async () => {
  for (const m of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a));
  const server = new McpServer({ name: "t", version: "0" });
  registerWbControlAction(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterAll(async () => {
  await client.close();
  vi.restoreAllMocks();
});

const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "wb_control_action", arguments: args })) as { content: { text: string }[]; isError?: boolean };
const nothingTouched = () => {
  for (const [name, spy] of Object.entries(spies)) expect(spy, name).not.toHaveBeenCalled();
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
};

describe("R-17: wb_control_action refuses every action", () => {
  it("any id, any action: the fixed text, with no ownership check, id lookup, policy access or helper call", async () => {
    for (const id of ["ctl-0123456789ab", "made-up", "", "ctl-expired"]) {
      for (const action of CONTROL_ACTIONS) {
        const r = await call({ id, action, ...(action === "set_text" ? { value: SENTINEL } : {}) });
        expect(r).toMatchObject({ isError: true });
        expect(r.content).toEqual([{ type: "text", text: OFF }]);
      }
    }
    nothingTouched();
  });

  it("F-6: value with another action, and set_text without value, are SDK input errors, never echoing the value", async () => {
    const cases = [...CONTROL_ACTIONS.filter((a) => a !== "set_text").flatMap((action) => [SENTINEL, ""].map((value) => ({ id: "x", action, value }))), { id: "x", action: "set_text" }];
    for (const args of cases) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0].text).toMatch(/Input validation error: Invalid arguments for tool wb_control_action/);
      expect(r.content[0].text).toContain("is required with set_text and not allowed with any other action");
      expect(r.content[0].text).not.toContain("turned off");
      expect(r.content[0].text).not.toContain(SENTINEL);
    }
    expect((await call({ id: "x", action: "set_text", value: "" })).content[0].text).toBe(OFF);
    nothingTouched();
  });

  it("the listed schema still names the three arguments, value optional", async () => {
    const schema = (await client.listTools()).tools[0].inputSchema as { properties: object; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(["id", "action", "value"]);
    expect(schema.required).toEqual(["id", "action"]);
  });

  it("a bad shape is the SDK error, without the value", async () => {
    for (const args of [{ action: "toggle" }, { id: 1, action: "toggle" }, { id: "x" }, { id: "x", action: "press", value: SENTINEL }, { id: "x", action: "set_text", value: SENTINEL.repeat(100) }, { id: "x", action: "set_text", value: 1 }]) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0].text).toMatch(/Input validation error|Invalid arguments/);
      expect(r.content[0].text).not.toContain(SENTINEL);
    }
    expect((await call({ id: "x", action: "set_text", value: "y".repeat(1024) })).content[0].text).toBe(OFF);
    nothingTouched();
  });
});

describe("D-P1: no code path changes a control", () => {
  const sources = [...readdirSync("src/controls").map((f) => `src/controls/${f}`), "src/tools/wb-controls.ts", "src/tools/wb-control-action.ts"];

  it("no act, actPath, pattern call, focus or input call in src/controls and the two tools", () => {
    for (const f of sources) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(
        /\.act\b|\bact\(|actPath|["'`]act["'`]|GetCurrentPattern|SetValue|\.Invoke\(|\.Toggle\(|\.Expand\(|\.Collapse\(|\.Select\(|SetFocus|SetForegroundWindow|SendInput|SendKeys|keybd_event|mouse_event|PostMessage|SendMessage|BM_CLICK|WM_CLOSE|\.capture\(/
      );
    }
  });

  it("the helper verbs these files reach are the reads identity, windows and tree only", () => {
    const reached = sources.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/helper\.([a-z]+)\(/g)].map((m) => m[1]));
    expect(new Set(reached)).toEqual(new Set(["identity", "windows", "tree"]));
    expect([...readFileSync("src/tools/wb-control-action.ts", "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1])).toEqual(["@modelcontextprotocol/sdk/server/mcp.js", "zod", "../controls/actions.js"]);
  });
});
