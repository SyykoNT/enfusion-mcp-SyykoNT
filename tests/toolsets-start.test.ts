import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { initialize, send, tempDir } from "./http/helpers.js";
import { TOOLSETS } from "../src/toolsets.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = ["--import", "tsx", "src/index.ts"];
function env(home: string, extra: Record<string, string>) {
  const own = Object.entries(process.env).filter((e): e is [string, string] => !e[0].startsWith("ENFUSION_") && e[1] !== undefined);
  return { ...Object.fromEntries(own), HOME: home, USERPROFILE: home, ENFUSION_WB_AUTOWATCH: "off", ...extra };
}
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});
async function stdio(extra: Record<string, string>, home = tempDir()) {
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd: root, env: env(home, extra), stderr: "pipe" });
  const stderr: Buffer[] = [];
  const pipe = transport.stderr!;
  pipe.on("data", (chunk: Buffer) => { stderr.push(chunk); });
  const ended = new Promise<void>((resolve) => pipe.once("end", resolve));
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  const error = await client.connect(transport).then(() => undefined, async (e: unknown) => {
    await ended;
    return e;
  });
  return { client, error, stderr: () => Buffer.concat(stderr).toString("utf8") };
}
const freePort = async () => {
  const listener = createServer();
  const port = await new Promise<number>((resolve, reject) =>
    listener.once("error", reject).listen(0, "127.0.0.1", () => resolve((listener.address() as AddressInfo).port)));
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
};
const MARKER = "SA1-TEST-MARKER-7f3a";
const cases: [string, Record<string, string>, string][] = [
  ["preset", { ENFUSION_TOOLSET: MARKER }, "ENFUSION_TOOLSET is not all, core, modding, missions or coalition. The server did not start: fix ENFUSION_TOOLSET in this server's MCP config and restart it."],
  ["entry", { ENFUSION_TOOLS: `,+${MARKER}` }, "ENFUSION_TOOLS entry 2 is not +name or -name of a known tool. The server did not start: fix that entry in this server's MCP config and restart it."],
];

it.each(cases)("A11 stdio refuses the bad %s without echoing it", async (_name, extra, line) => {
  const s = await stdio(extra);
  expect(s.error).toMatchObject({ code: -32000, message: `MCP error -32000: ${line}` });
  expect(s.stderr()).toBe(`[enfusion-mcp] ERROR: ${line}\n`);
  expect(String(s.error) + s.stderr()).not.toContain("SA1-TEST");
});
it.each(cases)("A11 authenticated HTTP refuses the bad %s without echoing it", async (_name, extra, line) => {
  const home = tempDir();
  const port = await freePort();
  const child = spawn(process.execPath, args, { cwd: root, env: env(home, { ENFUSION_HTTP_PORT: String(port), ...extra }) });
  let stderr = "", stdout = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await expect.poll(() => stderr, { timeout: 30_000 }).toContain("\n");
    const token = readFileSync(join(home, ".enfusion-mcp", "http-token"), "utf8");
    expect((await send(port, "wrong")).status).toBe(401);
    for (const [path, body, id] of [
      ["/mcp", initialize, 1],
      ["/mcp/other", JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 2 }), 2],
    ] as const) {
      const reply = await send(port, token, { path, body });
      expect(reply.status).toBe(200);
      expect(reply.headers["mcp-session-id"]).toBeUndefined();
      expect(JSON.parse(reply.body)).toEqual({ jsonrpc: "2.0", id, error: { code: -32000, message: line } });
      expect(reply.body).not.toContain("SA1-TEST");
    }
    expect(stderr.split(/\r?\n/).filter(Boolean)).toEqual([`[enfusion-mcp] ERROR: ${line}`]);
    expect(stderr + stdout).not.toContain("SA1-TEST");
  } finally {
    child.kill();
    await ended;
  }
});

const names = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();
function config(text: string) {
  const home = tempDir();
  const folder = join(home, ".enfusion-mcp");
  mkdirSync(folder);
  const file = join(folder, "config.json");
  writeFileSync(file, text);
  return { home, file };
}
const markedConfig = JSON.stringify({ toolset: { name: MARKER, tools: [MARKER] }, ENFUSION_TOOLSET: MARKER, ENFUSION_TOOLS: MARKER });

it("A19c prints only the canonical toolset label in the debug config", async () => {
  const { home } = config(markedConfig);
  const s = await stdio({ ENFUSION_MCP_DEBUG: "1", ENFUSION_TOOLSET: " CoRe ", ENFUSION_TOOLS: "-wb_close" }, home);
  expect(s.error).toBeUndefined();
  const tools = await names(s.client);
  expect(tools).toEqual(TOOLSETS.core.filter((name) => name !== "wb_close"));
  await expect.poll(s.stderr).toContain("server started");
  const stderr = s.stderr();
  expect(stderr).not.toContain("SA1-TEST");
  expect(stderr).not.toContain("-wb_close");
  expect(stderr).not.toContain(" CoRe ");
  const debug = stderr.match(/^\[enfusion-mcp\] DEBUG: Config loaded \{[\s\S]*?^\}/m)?.[0];
  expect(debug).toContain("toolset: 'core'");
  for (const name of tools) expect(debug).not.toContain(`'${name}'`);
});
it("A19c warns once about malformed home JSON without quoting its text", async () => {
  const { home, file } = config(`{"ENFUSION_TOOLS":${MARKER}}`);
  const baseline = await stdio({});
  const s = await stdio({}, home);
  expect(s.error).toBeUndefined();
  expect(await names(s.client)).toEqual(await names(baseline.client));
  expect(s.stderr().split(/\r?\n/).filter((line) => line.includes("WARN:"))).toEqual([
    `[enfusion-mcp] WARN: Failed to load config from ${file}: invalid JSON`,
  ]);
  expect(s.stderr()).not.toContain("SA1-TEST");
});
it("A20 ignores all three home config keys with the environment unset", async () => {
  const { home } = config(markedConfig);
  const baseline = await stdio({});
  const s = await stdio({}, home);
  expect(s.error).toBeUndefined();
  const expected = await names(baseline.client);
  expect(expected).toHaveLength(91);
  expect(await names(s.client)).toEqual(expected);
});
