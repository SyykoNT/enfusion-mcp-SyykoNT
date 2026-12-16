import { describe, it, expect, vi, afterEach } from "vitest";
import { PROFILE_TOOLS } from "../../src/http/allowlist.js";
import { PINNED_PROFILE_TOOLS, PINNED_WITHOUT_WRITE_ROOTS } from "../helpers/profile-tools.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startHttpServer } from "../../src/http/server.js";
import { initialize, send, tempDir } from "./helpers.js";

let running: Awaited<ReturnType<typeof startHttpServer>> | undefined;
const seen = vi.hoisted(() => ({ configs: new Map<unknown, unknown>(), tokenDir: "", http: undefined as unknown }));
vi.mock("../../src/server.js", async (o) => {
  const mod = await o<typeof import("../../src/server.js")>();
  return { registerTools: (...a: Parameters<typeof mod.registerTools>) => (seen.configs.set(a[0], a[1]), mod.registerTools(...a)) };
});
vi.mock("../../src/http/server.js", async (o) => {
  const mod = await o<typeof import("../../src/http/server.js")>();
  return {
    ...mod,
    startHttpServer: async (options: Parameters<typeof mod.startHttpServer>[0]) =>
      (seen.http = await mod.startHttpServer({ ...options, tokenDir: options.tokenDir ?? seen.tokenDir })),
  };
});
const children: { child: ChildProcess; exit: Promise<number | null> }[] = [];
afterEach(async () => {
  await running?.close();
  running = undefined;
  await Promise.all(children.splice(0).map(({ child, exit }) => (child.kill(), exit)));
});

async function start(profiles?: Map<string, unknown>) {
  const tokenDir = tempDir();
  const created = vi.fn((_profile?: string) => new McpServer({ name: "test", version: "0" }));
  const server = (running = await startHttpServer({ port: 0, createServer: created, tokenDir, profiles }));
  const token = readFileSync(join(tokenDir, "http-token"), "utf-8");
  const raw = (options?: Parameters<typeof send>[2]) => send(server.port, token, options);
  return { server, token, raw, created };
}
const two = () => new Map([["a", {}], ["b", {}]]);
const message = (body: string) => (JSON.parse(body) as { error: { message: string } }).error.message;
const ping = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });

describe("a start whose config did not load", () => {
  it("answers every request with the refusal, on any /mcp path, and makes no server or session", async () => {
    const tokenDir = tempDir();
    const created = vi.fn((_profile?: string) => new McpServer({ name: "test", version: "0" }));
    const server = (running = await startHttpServer({ port: 0, createServer: created, tokenDir, refusal: "why" }));
    const token = readFileSync(join(tokenDir, "http-token"), "utf-8");
    const call = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mod", arguments: {} } });
    for (const [path, body, id] of [["/mcp", initialize, 1], ["/mcp/any", call, 7], ["/mcp", "not json", null]] as const) {
      const res = await send(server.port, token, { path, body });
      expect([res.status, JSON.parse(res.body)]).toEqual([200, { jsonrpc: "2.0", error: { code: -32000, message: "why" }, id }]);
    }
    expect((await send(server.port, "wrong")).status).toBe(401);
    expect(created).not.toHaveBeenCalled();
    expect(server.sessions.size).toBe(0);
  });
});

describe("routing by profile", () => {
  it("gives each session the profile its path names", async () => {
    const { server, raw, created } = await start(two());
    expect((await raw({ path: "/mcp/a" })).status).toBe(200);
    expect((await raw({ path: "/mcp/b?x=1" })).status).toBe(200);
    expect(created.mock.calls).toEqual([["a"], ["b"]]);
    expect([...server.sessions.values()].map((s) => s.path)).toEqual(["/mcp/a", "/mcp/b"]);
  });

  it.each([
    ["/mcp", "Pick a profile: /mcp/<name>"],
    ["/mcp?profile=a", "Pick a profile: /mcp/<name>"],
    ["/mcp/zzz", "Unknown profile"],
    ["/mcp/A", "Unknown profile"],
    ["/mcp/%61", "Unknown profile"],
    ["/mcp/constructor", "Unknown profile"],
    ["/mcp/", "Not found"],
    ["/mcp/a/", "Not found"],
    ["/mcp/a/b", "Not found"],
    ["/mcpa", "Not found"],
    ["/x/mcp/a", "Not found"],
  ])("with profiles, %s is 404 and creates no session", async (path, why) => {
    const { server, raw, created } = await start(two());
    const res = await raw({ path });
    expect([res.status, message(res.body)]).toEqual([404, why]);
    expect(created).not.toHaveBeenCalled();
    expect(server.sessions.size).toBe(0);
  });

  it("checks the token and the Host before the path", async () => {
    const { raw } = await start(two());
    expect((await raw({ path: "/mcp/zzz", headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await raw({ path: "/mcp/zzz", headers: { Host: "example.com" } })).status).toBe(403);
  });

  it("without profiles, /mcp works as before and /mcp/<name> is 404", async () => {
    const { server, raw, created } = await start();
    for (const path of ["/mcp/a", "/mcp/", "/mcp/zzz"]) {
      const res = await raw({ path });
      expect([res.status, message(res.body)]).toEqual([404, "Not found"]);
    }
    expect(created).not.toHaveBeenCalled();
    expect((await raw()).status).toBe(200);
    expect(created.mock.calls).toEqual([[undefined]]);
    expect(server.sessions.size).toBe(1);
  });

  it("a session id used on another path is not found and does not reach the transport", async () => {
    const { server, raw } = await start(two());
    const id = (await raw({ path: "/mcp/a" })).headers["mcp-session-id"] as string;
    const handled = vi.spyOn(server.sessions.get(id)!.transport, "handleRequest");
    const headers = { "mcp-session-id": id };
    for (const path of ["/mcp/b", "/mcp"]) {
      for (const method of ["POST", "GET", "DELETE"]) {
        const res = await raw({ path, method, headers, body: ping });
        expect([path, method, res.status, message(res.body)]).toEqual([path, method, 404, "Session not found"]);
      }
    }
    expect(handled).not.toHaveBeenCalled();
    expect((await raw({ path: "/mcp/a", headers, body: ping })).status).toBe(200);
    expect(handled).toHaveBeenCalledTimes(1);
  });
});

const root = fileURLToPath(new URL("../..", import.meta.url));

function run(extra: Record<string, string>, home = tempDir()) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ENFUSION_")));
  Object.assign(env, { USERPROFILE: home, HOME: home, ENFUSION_WB_AUTOWATCH: "off", ...extra });
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: root, env });
  const out = { stderr: "", stdout: "" };
  child.stderr!.on("data", (d) => (out.stderr += d));
  child.stdout!.on("data", (d) => (out.stdout += d));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  children.push({ child, exit });
  return { out, exit, tokenFile: join(home, ".enfusion-mcp", "http-token") };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const file = (name: string, value: unknown) => {
  const path = join(tempDir(), name);
  writeFileSync(path, JSON.stringify(value));
  return path;
};

describe("profiles through the real entry point", () => {
  it("two clients at once each list the profile tools, and each session has its own profile, default addon, lane and port", async () => {
    const [port, one, other] = [await freePort(), await freePort(), await freePort()];
    seen.tokenDir = tempDir();
    for (const k of Object.keys(process.env)) if (k.startsWith("ENFUSION_")) vi.stubEnv(k, undefined);
    const home = tempDir();
    for (const [k, v] of Object.entries({
      USERPROFILE: home,
      HOME: home,
      ENFUSION_WB_AUTOWATCH: "off",
      ENFUSION_HTTP_PORT: String(port),
      ENFUSION_DEFAULT_MOD: "HostMod",
      ENFUSION_LANES_FILE: file("lanes.json", { W2: { exe: "lane-two.exe", netApiPort: one }, W3: { exe: "lane-three.exe", netApiPort: other } }),
      ENFUSION_PROFILES_FILE: file("profiles.json", { a: { lane: "W2", defaultMod: "ModA" }, b: { lane: "W3", defaultMod: "ModB" } }),
    })) vi.stubEnv(k, v);
    try {
      await import("../../src/index.js");
      const server = (running = seen.http as NonNullable<typeof running>);
      const token = readFileSync(join(seen.tokenDir, "http-token"), "utf-8");
      const connect = async (name: string) => {
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${name}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
        const client = new Client({ name: "test", version: "0" });
        await client.connect(transport);
        expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(PROFILE_TOOLS.filter(t => !t.reason.includes("writeRoots")).map((t) => t.name));
        expect(client.getInstructions()).toContain("profile tool list");
        const config = seen.configs.get(server.sessions.get(transport.sessionId!)!.server);
        return { client, config };
      };
      expect(PROFILE_TOOLS).toHaveLength(PINNED_PROFILE_TOOLS.length);
      expect(PROFILE_TOOLS.filter(t => !t.reason.includes("writeRoots")).map((t) => t.name)).toEqual(PINNED_WITHOUT_WRITE_ROOTS);
      const [a, b] = await Promise.all([connect("a"), connect("b")]);
      expect(a.config).toMatchObject({ profile: "a", defaultMod: "ModA", lane: "W2", workbenchPort: one, workbenchLaneExe: "lane-two.exe" });
      expect(b.config).toMatchObject({ profile: "b", defaultMod: "ModB", lane: "W3", workbenchPort: other, workbenchLaneExe: "lane-three.exe" });
      await Promise.all([a.client.close(), b.client.close()]);
      expect((await send(port, token, { path: "/mcp/zzz", body: initialize })).status).toBe(404);
      expect((await send(port, token, { path: "/mcp" })).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  async function refusedStart(extra: Record<string, string>) {
    const port = await freePort();
    const { out, tokenFile } = run({ ENFUSION_HTTP_PORT: String(port), ...extra });
    await vi.waitFor(() => expect(out.stderr).toContain("\n"), { timeout: 20_000 });
    const res = await send(port, readFileSync(tokenFile, "utf-8"));
    expect(res.status).toBe(200);
    expect(res.headers["mcp-session-id"]).toBeUndefined();
    expect((await send(port, "wrong")).status).toBe(401);
    expect(out.stdout).toBe("");
    const lines = out.stderr.trim().split(/\r?\n/);
    expect(lines).toEqual([`[enfusion-mcp] ERROR: ${message(res.body)}`]);
    return lines[0];
  }

  const refusedLine = (...set: string[]) =>
    "[enfusion-mcp] ERROR: The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. " +
    `Set in the environment: ${set.join(", ")}. ` +
    "For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, " +
    'give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.';
  const ALL = ["ENFUSION_WORKBENCH_LANE", "ENFUSION_LANES_FILE", "ENFUSION_PROFILES_FILE"];

  it("a bad profiles file is refused with one fixed line", async () => {
    const bad = file("profiles.json", { a: { lane: "W1", extra: 1 } });
    expect(await refusedStart({ ENFUSION_PROFILES_FILE: bad })).toBe(refusedLine("ENFUSION_PROFILES_FILE"));
  }, 30_000);

  it("an unreadable lanes file behind a profile is refused with the fixed line", async () => {
    const profiles = file("profiles.json", { p: { lane: "W2" } });
    const line = await refusedStart({ ENFUSION_WORKBENCH_LANE: "W1", ENFUSION_LANES_FILE: tempDir(), ENFUSION_PROFILES_FILE: profiles });
    expect(line).toBe(refusedLine(...ALL));
  }, 30_000);

  it("a missing profiles file with debug logging on prints the refusal alone", async () => {
    const missing = join(tempDir(), "none.json");
    const line = await refusedStart({ ENFUSION_MCP_DEBUG: "1", ENFUSION_PROFILES_FILE: missing });
    expect(line).toBe(refusedLine("ENFUSION_PROFILES_FILE"));
  }, 30_000);

  it("a host config that does not load is refused at start, also with good profiles", async () => {
    const line = await refusedStart({
      ENFUSION_WORKBENCH_LANE: "W3",
      ENFUSION_LANES_FILE: file("lanes.json", { W2: { exe: "two.exe", netApiPort: 5801 } }),
      ENFUSION_PROFILES_FILE: file("profiles.json", { p: { lane: "W2" } }),
    });
    expect(line).toBe(refusedLine(...ALL));
  }, 30_000);

  it("a host config error that quotes a file over several lines is still one line", async () => {
    const lanes = join(tempDir(), "lanes.json");
    writeFileSync(lanes, '{\n"a":\nnope}\n');
    const line = await refusedStart({ ENFUSION_WORKBENCH_LANE: "W1", ENFUSION_LANES_FILE: lanes });
    expect(line).toBe(refusedLine("ENFUSION_WORKBENCH_LANE", "ENFUSION_LANES_FILE"));
  }, 30_000);

  it("stdio mode warns once that the setting is ignored and starts", async () => {
    const { out } = run({ ENFUSION_PROFILES_FILE: join(tempDir(), "never-read.json") });
    await vi.waitFor(() => expect(out.stderr).toContain("enfusion-mcp server started"), { timeout: 20_000 });
    expect(out.stderr.split(/\r?\n/).filter((l) => l.includes("ENFUSION_PROFILES_FILE"))).toEqual([
      "[enfusion-mcp] WARN: ENFUSION_PROFILES_FILE is ignored outside HTTP mode (ENFUSION_HTTP_PORT).",
    ]);
    expect(out.stdout).toBe("");
  }, 30_000);
});
