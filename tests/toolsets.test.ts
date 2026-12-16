import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { TOOL_TABLE, toolsetTools } from "../src/http/allowlist.js";
import { startupRefusal } from "../src/startup-refusal.js";
import { resolveToolset, TOOLSETS, toolsetsRefusal } from "../src/toolsets.js";

it.each([
  {}, { ENFUSION_TOOLSET: "" }, { ENFUSION_TOOLSET: "   " }, { ENFUSION_TOOLSET: "all" },
  { ENFUSION_TOOLSET: "ALL" }, { ENFUSION_TOOLSET: " all " },
  { ENFUSION_TOOLSET: "all", ENFUSION_TOOLS: "" }, { ENFUSION_TOOLSET: "all", ENFUSION_TOOLS: "," },
] as NodeJS.ProcessEnv[])("A1 leaves the server identical for %j", (env) => {
  const s = new McpServer({ name: "test", version: "0" });
  const toolset = resolveToolset(env);
  expect(toolset).toEqual({ name: "all", tools: undefined });
  expect(toolsetTools(s, { toolset })).toBe(s);
});

it.each([
  ["+wb_close,-wb_close", false, false],
  ["-wb_close,+wb_close", true, false],
  ["-wb_close,-wb_close,+capture_screenshot,+capture_screenshot", false, true],
  [", ,", true, false],
  [" , -WB_CLOSE , +CAPTURE_SCREENSHOT ", false, true],
] as const)("A6 applies %j from left to right", (entries, close, capture) => {
  const resolved = resolveToolset({ ENFUSION_TOOLSET: " CoRe ", ENFUSION_TOOLS: entries });
  const expected = TOOLSETS.core.filter((name) => close || name !== "wb_close");
  expect(resolved.name).toBe("core");
  expect([...resolved.tools!].sort()).toEqual([...expected, ...(capture ? ["capture_screenshot"] : [])].sort());
});

const PRESET = "ENFUSION_TOOLSET is not all, core, modding, missions or coalition. The server did not start: fix ENFUSION_TOOLSET in this server's MCP config and restart it.";
const entry = (n: number) => `ENFUSION_TOOLS entry ${n} is not +name or -name of a known tool. The server did not start: fix that entry in this server's MCP config and restart it.`;

it.each<[NodeJS.ProcessEnv, string]>([
  ...["other", "SA1-TEST-MARKER-7f3a", "constructor", "__proto__"].map((name): [NodeJS.ProcessEnv, string] => [{ ENFUSION_TOOLSET: name }, PRESET]),
  ...["wb_close", "+wb_clsoe", "+constructor", "-__proto__", "+zz_unclassified", "+ wb_close", "+"].map((value): [NodeJS.ProcessEnv, string] => [{ ENFUSION_TOOLS: value }, entry(1)]),
  [{ ENFUSION_TOOLS: "-wb_close,,+SA1-TEST-MARKER-7f3a" }, entry(3)],
  [{ ENFUSION_TOOLSET: "other", ENFUSION_TOOLS: "invalid" }, PRESET],
  [{ ENFUSION_TOOLS: ",invalid,invalid" }, entry(2)],
  [{ ENFUSION_TOOLS: "invalid", ENFUSION_WORKBENCH_LANE: "W0" }, entry(1)],
])("A10/A19b gives only the fixed refusal for %j", (env, line) => {
  expect(toolsetsRefusal(env)).toBe(line);
  expect(startupRefusal(env)).toBe(line);
  expect(() => resolveToolset(env)).toThrow(new Error(line));
});

it("A10 refuses the toolset entry before a bad lane in loadConfig", () => {
  vi.stubEnv("ENFUSION_TOOLSET", "all");
  vi.stubEnv("ENFUSION_TOOLS", "invalid");
  vi.stubEnv("ENFUSION_WORKBENCH_LANE", "W0");
  try {
    expect(() => loadConfig()).toThrow(new Error(entry(1)));
  } finally {
    vi.unstubAllEnvs();
  }
});

it("A21 freezes sorted unique presets of known names with the five companion tools", () => {
  expect(Object.isFrozen(TOOLSETS)).toBe(true);
  expect(Object.keys(TOOLSETS).sort()).toEqual(["coalition", "core", "missions", "modding"]);
  expect(TOOLSETS.core).toHaveLength(33);
  const known = new Set(TOOL_TABLE.map(({ name }) => name));
  for (const [name, tools] of Object.entries(TOOLSETS)) {
    expect(name).toMatch(/^[a-z]+$/);
    expect(name).not.toBe("all");
    expect(Object.isFrozen(tools)).toBe(true);
    expect(tools).toEqual([...new Set(tools)].sort());
    expect(tools.every((tool) => known.has(tool))).toBe(true);
    expect(tools).toEqual(expect.arrayContaining(["wb_diagnose", "wb_dialogs", "wb_watch", "wb_launch", "wb_close"]));
  }
});
