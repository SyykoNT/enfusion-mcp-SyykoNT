import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "./helpers/rm-tree.js";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const made: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "emcp-startup-"));
  made.push(dir);
  return dir;
};
const file = (text: string) => {
  const path = join(temp(), "settings.json");
  writeFileSync(path, text);
  return path;
};
function env(extra: Record<string, string>, home = temp()): Record<string, string> {
  const own = Object.entries(process.env).filter((e): e is [string, string] => !e[0].startsWith("ENFUSION_") && e[1] !== undefined);
  return { ...Object.fromEntries(own), USERPROFILE: home, HOME: home, ENFUSION_WB_AUTOWATCH: "off", ...extra };
}

async function stdio(extra: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/index.ts"], cwd: root, env: env(extra), stderr: "pipe" });
  let stderr = "";
  transport.stderr!.on("data", (d) => (stderr += d));
  const ended = new Promise<void>((done) => transport.stderr!.on("end", () => done()));
  const client = new Client({ name: "test", version: "0" });
  try {
    await client.connect(transport);
  } catch (e) {
    await ended;
    return { error: (e as Error).message, stderr, client: undefined };
  }
  clients.push(client);
  return { error: undefined, stderr, client };
}

const MARKER = "SA1-TEST-MARKER-7f3a";
const refused = (...set: string[]) =>
  "The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. " +
  `Set in the environment: ${set.map((s) => `ENFUSION_${s}`).join(", ")}. ` +
  "For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, " +
  'give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.';

type Case = [string, Record<string, string>, Record<string, string>, string[]];
const MARKED_PATH = `C:\\none": EACCES ${MARKER}`;
const LANE_CASES: Case[] = [
  ["lane W2 with no port", { ENFUSION_WORKBENCH_LANE: "W2" }, {}, ["WORKBENCH_LANE"]],
  ["a bad lane value", { ENFUSION_WORKBENCH_LANE: "W0" }, {}, ["WORKBENCH_LANE"]],
  ["a real lane name with more after it", { ENFUSION_WORKBENCH_LANE: "W2X" }, {}, ["WORKBENCH_LANE"]],
  ["a bad lane value holding a secret", { ENFUSION_WORKBENCH_LANE: MARKER }, {}, ["WORKBENCH_LANE"]],
  ["a port holding a secret", { ENFUSION_WORKBENCH_LANE: "W2", ENFUSION_WORKBENCH_PORT: MARKER }, {}, ["WORKBENCH_LANE", "WORKBENCH_PORT"]],
  ["a bad lanes file", { ENFUSION_WORKBENCH_LANE: "W2" }, { ENFUSION_LANES_FILE: "[]" }, ["WORKBENCH_LANE", "LANES_FILE"]],
  ["a malformed lanes entry", { ENFUSION_WORKBENCH_LANE: "W2" }, { ENFUSION_LANES_FILE: `{ "W2": { "exe": "two.exe", "netApiPort": "${MARKER}" } }` }, ["WORKBENCH_LANE", "LANES_FILE"]],
  ["a lanes file that does not parse", { ENFUSION_WORKBENCH_LANE: "W2" }, { ENFUSION_LANES_FILE: `{"W2": ${MARKER}}` }, ["WORKBENCH_LANE", "LANES_FILE"]],
  ["a lanes file path holding a diagnostic", { ENFUSION_WORKBENCH_LANE: "W2", ENFUSION_LANES_FILE: MARKED_PATH }, {}, ["WORKBENCH_LANE", "LANES_FILE"]],
];
const PROFILE_CASES: Case[] = [
  ["a malformed profile value", {}, { ENFUSION_PROFILES_FILE: `{ "mymod": { "lane": "W1", "scriptAuth": "${MARKER}" } }` }, ["PROFILES_FILE"]],
  ["an unknown profile key", {}, { ENFUSION_PROFILES_FILE: `{ "mymod": { "lane": "W1", "${MARKER}": "${MARKER}" } }` }, ["PROFILES_FILE"]],
  ["a profiles file that does not parse", {}, { ENFUSION_PROFILES_FILE: `{"a": ${MARKER}}` }, ["PROFILES_FILE"]],
  ["a profiles file path holding a diagnostic", { ENFUSION_PROFILES_FILE: MARKED_PATH }, {}, ["PROFILES_FILE"]],
  ["a profile lane with no port", {}, { ENFUSION_PROFILES_FILE: '{ "mymod": { "lane": "W2" } }' }, ["PROFILES_FILE"]],
];
const settings = (extra: Record<string, string>, files: Record<string, string>) => ({
  ...extra,
  ...Object.fromEntries(Object.entries(files).map(([name, content]) => [name, file(content)])),
});

describe("a config that does not load, over stdio", () => {
  it.each(LANE_CASES)("%s: the client gets the fixed refusal, stderr the same line", async (_name, extra, files, set) => {
    const r = await stdio(settings(extra, files));
    expect(r.error).toBe(`MCP error -32000: ${refused(...set)}`);
    expect(r.stderr).toBe(`[enfusion-mcp] ERROR: ${refused(...set)}\n`);
    expect(r.error! + r.stderr).not.toContain("SA1-");
  }, 60_000);

  it.each(PROFILE_CASES)("%s: the server starts and does not print it", async (_name, extra, files) => {
    const r = await stdio(settings(extra, files));
    expect(r.error).toBeUndefined();
    expect(JSON.stringify(await r.client!.listTools())).not.toContain("SA1-");
    expect(r.stderr).not.toContain("SA1-");
  }, 60_000);

  it("Known issues quotes the refusal", () => {
    const known = readFileSync(join(root, "docs", "KNOWN-ISSUES.md"), "utf-8");
    expect(known).toContain(`\`${refused("WORKBENCH_LANE")}\``);
  });

  it("with no lane the server starts and lists its tools", async () => {
    const r = await stdio({});
    expect(r.error).toBeUndefined();
    const names = (await r.client!.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["mod", "wb_launch", "wb_diagnose", "env_check"]));
  }, 60_000);
});

const freePort = async () => {
  const holder = createServer();
  const port = await new Promise<number>((done) => holder.listen(0, "127.0.0.1", () => done((holder.address() as AddressInfo).port)));
  await new Promise((done) => holder.close(done));
  return port;
};

async function serve(extra: Record<string, string>) {
  const home = temp();
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: root, env: env({ ENFUSION_HTTP_PORT: String(port), ...extra }, home) });
  const out = { stderr: "" };
  child.stderr.on("data", (d) => (out.stderr += d));
  const exit = new Promise<number | null>((done) => child.on("close", done));
  const stop = () => (child.kill(), exit);
  const connect = (path: string, bearer = readFileSync(join(home, ".enfusion-mcp", "http-token"), "utf-8")) =>
    new Client({ name: "test", version: "0" })
      .connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }))
      .then(() => "connected", (e: Error) => e.message);
  return { out, exit, stop, connect };
}

describe("a config that does not load, in HTTP mode", () => {
  it.each([...LANE_CASES, ...PROFILE_CASES])("%s: the client gets the fixed refusal after the token check", async (_name, extra, files, set) => {
    const s = await serve(settings(extra, files));
    try {
      await expect.poll(() => s.out.stderr, { timeout: 30_000 }).toContain("\n");
      const error = await s.connect("/mcp/mymod");
      const unauthorized = await s.connect("/mcp/mymod", "wrong");
      expect(error).toBe(`MCP error -32000: ${refused(...set)}`);
      expect(unauthorized).not.toContain("ENFUSION_");
      expect(s.out.stderr).toBe(`[enfusion-mcp] ERROR: ${refused(...set)}\n`);
      expect(error + unauthorized + s.out.stderr).not.toContain("SA1-");
    } finally {
      await s.stop();
    }
  }, 60_000);

  const GOOD = '{ "W2": { "exe": "two.exe", "netApiPort": 5801 } }';
  it.each<[string, Record<string, string>, string, string[]]>([
    ["no longer parses", {}, `{"W2": ${MARKER}}`, ["WORKBENCH_LANE", "LANES_FILE"]],
    ["holds a bad entry", {}, `{ "W2": { "exe": "two.exe", "netApiPort": "${MARKER}" } }`, ["WORKBENCH_LANE", "LANES_FILE"]],
    ["loses the lane, with a port holding a secret", { ENFUSION_WORKBENCH_PORT: MARKER }, "{}", ["WORKBENCH_LANE", "LANES_FILE", "WORKBENCH_PORT"]],
  ])("a lanes file that %s after the start: the new session is refused, stderr gets a fixed line", async (_name, extra, content, set) => {
    const lanes = file(GOOD);
    const s = await serve({ ENFUSION_WORKBENCH_LANE: "W2", ENFUSION_LANES_FILE: lanes, ...extra });
    try {
      await expect.poll(() => s.out.stderr, { timeout: 30_000 }).toMatch(/HTTP server started on .*\n/);
      const before = s.out.stderr.length;
      writeFileSync(lanes, content);
      const error = await s.connect("/mcp");
      expect(error).toContain('"message":"Internal server error"');
      await expect.poll(() => s.out.stderr.slice(before), { timeout: 10_000 }).toContain("\n");
      expect(s.out.stderr.slice(before)).toBe(`[enfusion-mcp] ERROR: HTTP request failed: ${refused(...set)}\n`);
      expect(error).not.toContain("SA1-");
    } finally {
      await s.stop();
    }
  }, 60_000);

  it("an HTTP port holding a secret exits 1 without repeating it", async () => {
    const s = await serve({ ENFUSION_HTTP_PORT: MARKER });
    expect(await s.exit).toBe(1);
    expect(s.out.stderr).toBe("[enfusion-mcp] ERROR: ENFUSION_HTTP_PORT is not a port from 1 to 65535. Not starting; no stdio fallback runs.\n");
  }, 60_000);
});
