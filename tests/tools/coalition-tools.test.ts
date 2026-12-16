import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";
import { serverInstructions } from "../../src/server-instructions.js";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  home.dir = `${actual.tmpdir()}/emcp-coalition-tools-home-${process.pid}`;
  return { ...actual, homedir: () => home.dir };
});

const COALITION = [
  "coalition_doctor", "coalition_pr_synopsis", "mission_border", "mission_inspect", "mission_validate", "gearscript_inspect", "mission_names",
  "mission_git", "mission_pr_draft", "mission_preflight", "mission_qa_lint", "mission_test_addon", "server_params",
];
const OFF_SENTENCE = "COALITION mission-making tools are off. If the user asks to enable them, set ENFUSION_COALITION_TOOLS=on";

async function connect(setting?: string): Promise<{ names: string[]; instructions: string }> {
  const saved = process.env.ENFUSION_COALITION_TOOLS;
  if (setting === undefined) delete process.env.ENFUSION_COALITION_TOOLS;
  else process.env.ENFUSION_COALITION_TOOLS = setting;
  try {
    const config = loadConfig();
    const server = new McpServer({ name: "t", version: "0" }, { instructions: serverInstructions(config) });
    registerTools(server, config);
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    const instructions = client.getInstructions() ?? "";
    await client.close();
    return { names, instructions };
  } finally {
    if (saved === undefined) delete process.env.ENFUSION_COALITION_TOOLS;
    else process.env.ENFUSION_COALITION_TOOLS = saved;
  }
}

describe("ENFUSION_COALITION_TOOLS", () => {
  it.each(["on", "ON", "1", "true"])("%s registers the COALITION tools", async (value) => {
    const { names } = await connect(value);
    for (const n of COALITION) expect(names, n).toContain(n);
  });

  it.each([undefined, "", "off", "0", "false", "yes"])("%s leaves the opt-in tools off and every other tool as it is", async (value) => {
    const on = (await connect("on")).names;
    const off = (await connect(value)).names;
    expect(off).toEqual(on.filter((n) => !COALITION.includes(n)));
    expect(off).toContain("log_watch");
    expect(off).toContain("script_errors");
    expect(off).toContain("mission_server");
  });

  it("tells the agent how to turn them on only while they are off", async () => {
    expect((await connect()).instructions).toContain(OFF_SENTENCE);
    expect((await connect("off")).instructions).toContain(OFF_SENTENCE);
    expect((await connect("on")).instructions).not.toContain("COALITION");
    expect((await connect()).instructions.length).toBeLessThan(4096);
  });
});

describe("coalitionTools in the config file", () => {
  const file = () => join(home.dir, ".enfusion-mcp", "config.json");
  const write = (value: unknown) => {
    mkdirSync(join(home.dir, ".enfusion-mcp"), { recursive: true });
    writeFileSync(file(), JSON.stringify({ coalitionTools: value }));
  };
  afterEach(() => { rmSync(file(), { force: true }); delete process.env.ENFUSION_COALITION_TOOLS; });

  it.each([["off", false], ["false", false], ["0", false], [false, false], ["on", true], ["True", true], [1, false], [true, true]])(
    "%j in the file gives %s", (value, expected) => {
      write(value);
      expect(loadConfig().coalitionTools).toBe(expected);
    });

  it("is overridden by the environment variable", () => {
    write(true);
    process.env.ENFUSION_COALITION_TOOLS = "off";
    expect(loadConfig().coalitionTools).toBe(false);
    write(false);
    process.env.ENFUSION_COALITION_TOOLS = "on";
    expect(loadConfig().coalitionTools).toBe(true);
  });
});

it("README states the registered tool counts", async () => {
  vi.stubEnv("ENFUSION_TOOLSET", "");
  vi.stubEnv("ENFUSION_TOOLS", "");
  vi.stubEnv("ENFUSION_RUNTIME_CALLS", "");
  try {
    const off = (await connect("off")).names;
    const on = (await connect("on")).names;
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    expect(readme).toContain(`| ${off.length}, plus ${on.length - off.length} optional COALITION tools |`);
  } finally {
    vi.unstubAllEnvs();
  }
});
